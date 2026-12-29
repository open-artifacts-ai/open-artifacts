import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import { physicalVectorId, processedMutations } from "../multitenant/vector.js";
import { LIBRARY_ADAPTER } from "../services/library-search-adapters.js";
import { revisionSql } from "../services/user-word-recall.js";
import { sealedRaw } from "./sealed.js";

type Store = Pick<Env, "DB" | "RECALL_INDEX">;

// Include this in the existing trash listing. A soft-deleted page cannot
// acquire a new writer, so pages without vectors need no extra D1 call.
export const HAS_RECALL_VECTORS_SQL =
  "exists (select 1 from recall_vectors r where r.artifact_id=artifacts.id)";

type Write = {
  id: string;
  values: number[];
  metadata: { a: string; u: string; t: number } & (
    | { s: "page"; v: number }
    | { s: "word"; fa: string; ga: string }
  );
  word?: { comment: string; kind: string; rev: string; model: string };
};

// Longer than a scheduled Worker invocation. A lost writer is an ambiguous
// upsert: retire its ID before permitting the same ID to be used again.
export const LEASE_MS = 30 * 60 * 1000;
const CRON_BATCH = 20; // Bounded untargeted background cron pass.
// Cloudflare Vectorize Worker binding deleteByIds() has a hard cap of 100 IDs
// per call (VECTOR_DELETE_ERROR, code = 40007).
export const VECTORIZE_DELETE_MAX = 100;
// Lease/verify up to 500 vectors per targeted purge pass: keeps getByIds
// verification to <= 25 RPCs and deleteByIds to <= 5 RPCs per pass while
// purging 10,000+ vectors well under Cloudflare Workflows' 1,024-step limit.
export const DELETE_BATCH = 500;
const GET_BATCH = 20; // Vectorize getByIds limit.
// Tenant-scoped sentinel ID outside real logical prefixes (m:, w:, l:). Deleting
// it is a no-op on stored vectors while advancing Vectorize's watermark on an
// idle index whose processedUpToMutation was overwritten within the 60s window.
const RECALL_BARRIER_ID = "b:settle";
const RECALL_BARRIER_KEY = "recall:barrier_until";
export const UNFENCED =
  "not exists (select 1 from settings where key='recall:purge')";
export const OWNER_LIVE = "u.erased_at is null and u.erase_claimed_at is null";
const CURRENT = (r: string) =>
  `w.artifact_id=${r}.artifact_id and w.comment_id=${r}.comment_id and w.user_id=${r}.user_id and w.kind=${r}.kind`;

// Bind the IDs and revision keys only. Never copy text or embeddings to the
// ledger. Checking the live source in the INSERT closes the embedding race.
// page-read-ok: own-rows scheduled index maintenance, no content leaves SQL
const INPUT = `with input as (select
    value->>'$.id' as vector_id, value->>'$.physical' as physical_id,
    value->>'$.metadata.a' as artifact_id, value->>'$.metadata.u' as user_id,
    value->>'$.word.comment' as comment_id, value->>'$.word.kind' as kind,
    value->>'$.word.rev' as rev, value->>'$.word.model' as model,
    value->>'$.metadata.fa' as fa, value->>'$.metadata.ga' as ga,
    value->>'$.metadata.v' as version, value->>'$.metadata.t' as updated
    from json_each(?1))`;

const CLAIM = `${INPUT}
  insert into recall_vectors(vector_id,physical_id,artifact_id,user_id,comment_id,kind,lease,lease_until)
  select i.vector_id,i.physical_id,i.artifact_id,i.user_id,i.comment_id,i.kind,?2,?3
  from input i join artifacts a on a.id=i.artifact_id
  join users u on u.id=i.user_id
  left join memory_meta mm on mm.artifact_id=i.artifact_id
  where ${UNFENCED} and ${OWNER_LIVE} and a.deleted_at is null
    and (mm.expires_at is null or mm.expires_at>?4)
    and not exists (select 1 from user_word_vector_deletes d where d.vector_id=i.vector_id)
    and ((i.comment_id is null and ${sealedRaw("a")} and mm.user_id=i.user_id
       and a.space_id=i.user_id and a.current_version=i.version and a.updated_at=i.updated)
      or exists (select 1 from user_words w where ${CURRENT("i")} and ${revisionSql("w")}=i.rev))
  on conflict(vector_id) do update set
    physical_id=excluded.physical_id, lease=excluded.lease, lease_until=excluded.lease_until
  where recall_vectors.lease is null and recall_vectors.delete_at is null
    and (recall_vectors.physical_id is null or recall_vectors.physical_id=excluded.physical_id)
    and recall_vectors.artifact_id=excluded.artifact_id and recall_vectors.user_id=excluded.user_id
  returning vector_id`;

// Only the current revision can replace a mapping. The old ID and every
// losing write go to the deletion queue in the very same transaction.
const LIVE_WORDS = `${INPUT}
  , live as (select i.*,w.at from input i
    join recall_vectors r on r.vector_id=i.vector_id and r.lease=?2
    join user_words w on ${CURRENT("i")} and ${revisionSql("w")}=i.rev
    where not exists (select 1 from user_word_vector_deletes d where d.vector_id=i.vector_id)
      and ${UNFENCED})`;

/** Upsert vectors whose IDs this token has leased. Returns the receipt. */
export async function upsertLeased(
  DB: D1Database,
  index: Vectorize,
  token: string,
  vectors: VectorizeVector[],
): Promise<string> {
  try {
    const receipt = await index.upsert(vectors);
    if (!receipt?.mutationId) throw new Error("Missing upsert receipt");
    return receipt.mutationId;
  } catch (e) {
    // Even a transport error can follow a committed remote write. Hold
    // the writer lease just as we do after a crash. A retry must not delete
    // or reuse this ID before the outstanding invocation has ended.
    await DB.prepare(`insert or ignore into user_word_vector_deletes(vector_id)
        select vector_id from recall_vectors where lease=?`)
      .bind(token)
      .run();
    throw e;
  }
}

/** End the writer lease and record the receipt a later removal waits for. */
export const releaseWritten = (
  DB: D1Database,
  token: string,
  mutation: string,
  at: number,
) =>
  DB.prepare(`update recall_vectors set lease=null,lease_until=null,
    write_mutation=?1,write_at=?2 where lease=?3`).bind(mutation, at, token);

export async function writeRecallVectors(
  { DB }: Store,
  index: Vectorize,
  batch: Write[],
): Promise<boolean> {
  const token = `w:${crypto.randomUUID()}`;
  const data = JSON.stringify(
    batch.map(({ id, metadata, word }) => ({
      id,
      metadata,
      word,
      physical: physicalVectorId(index, id),
    })),
  );
  const { settleAfter } = await processedMutations(index);
  const now = Date.now();
  const rows = await DB.prepare(CLAIM)
    .bind(data, token, now + LEASE_MS, now)
    .all<{ vector_id: string }>();
  const claimed = new Set(rows.results.map((r) => r.vector_id));
  if (!claimed.size) return false;
  const mutation = await upsertLeased(
    DB,
    index,
    token,
    batch
      .filter((v) => claimed.has(v.id))
      .map(({ id, values, metadata }) => ({ id, values, metadata })),
  );
  await DB.batch([
    ...(batch[0]?.word
      ? [
          DB.prepare(`${LIVE_WORDS}
        insert or ignore into user_word_vector_deletes(vector_id)
        select v.vector_id from live i join user_word_vectors v using(artifact_id,comment_id,user_id,kind)
        where v.vector_id<>i.vector_id and v.at<=i.at`).bind(data, token),
          DB.prepare(`${LIVE_WORDS}
        insert into user_word_vectors(vector_id,artifact_id,comment_id,user_id,kind,at,model,fa,ga,rev)
        select vector_id,artifact_id,comment_id,user_id,kind,at,model,fa,ga,rev from live where true
        on conflict(artifact_id,comment_id,user_id,kind) do update
        set vector_id=excluded.vector_id,at=excluded.at,rev=excluded.rev,
          model=excluded.model,fa=excluded.fa,ga=excluded.ga
        where excluded.at>=user_word_vectors.at`).bind(data, token),
          DB.prepare(`insert or ignore into user_word_vector_deletes(vector_id)
        select r.vector_id from recall_vectors r where r.lease=?
          and not exists (select 1 from user_word_vectors v where v.vector_id=r.vector_id)`).bind(
            token,
          ),
        ]
      : []),
    releaseWritten(DB, token, mutation, settleAfter()),
  ]);
  return claimed.size === batch.length;
}

type Pending = {
  vector_id: string;
  physical_id: string | null;
  write_mutation: string | null;
  write_at: number | null;
  delete_mutation: string | null;
  delete_at: number | null;
};
type Removal = { artifact: string } | { member: string };

// 0118 registered every pre-existing note, including on installations that
// never bound an index. The old writer persisted a cursor (even the empty
// string) before any dispatch. Only a speculative note with no such history
// may be ignored without a binding. Unknown pending IDs must still block.
const SPECULATIVE_NOTE = `r.physical_id is null and r.comment_id is null
  and r.artifact_id is not null and r.user_id is not null
  and r.vector_id='m:' || r.artifact_id and r.lease is null
  and r.write_mutation is null and r.delete_at is null
  and not exists (select 1 from settings where key in ('memory_embed_cursor','memory_prune_cursor'))`;

// A projection rewrite deletes and reinserts even unchanged entries. Only
// cancel a pending removal when its exact mapping is still live and no
// deletion has been attempted. Never cancel a purge or an abandoned write.
// page-read-ok: own-rows retry queue for the indexed user's own projection
const STILL_CURRENT = `select r.vector_id from recall_vectors r
  join user_word_vectors v using(vector_id)
  join user_words w on ${CURRENT("v")} and ${revisionSql("w")}=v.rev
  join artifacts a on a.id=v.artifact_id
  join users u on u.id=v.user_id
  left join memory_meta mm on mm.artifact_id=v.artifact_id
  where r.lease=?1 and r.delete_at is null and ${UNFENCED}
    and a.deleted_at is null and ${OWNER_LIVE}
    and (mm.expires_at is null or mm.expires_at>?2)`;

// Emit at most one tenant-scoped no-op delete per settlement window so an idle
// Vectorize index advances processedUpToDatetime past expired write_at or
// delete_at thresholds without relaxing settlement proof or touching real IDs.
async function advanceStalledIndex(
  DB: D1Database,
  index: Vectorize,
  now: number,
  until: number,
): Promise<boolean> {
  const claimed = await DB.prepare(
    `insert into settings(key,value) values(?1,?2)
     on conflict(key) do update set value=excluded.value
     where cast(settings.value as integer)<=?3
     returning value`,
  )
    .bind(RECALL_BARRIER_KEY, String(until), now)
    .first<{ value: string }>();
  if (!claimed) return false;
  try {
    const { mutationId } = await index.deleteByIds([RECALL_BARRIER_ID]);
    if (!mutationId) throw new Error("Missing barrier receipt");
    return true;
  } catch (e) {
    await DB.prepare("delete from settings where key=?1 and value=?2")
      .bind(RECALL_BARRIER_KEY, String(until))
      .run()
      .catch(() => undefined);
    throw e;
  }
}

// A failed or killed invocation leaves the durable queue intact. Token checks
// fence a late cleanup from acknowledging a different invocation's receipt.
async function removeBatch(
  DB: D1Database,
  index: Vectorize,
  token: string,
  rows: Pending[],
  allowBarrier = true,
) {
  if (!rows.length) return;
  for (const row of rows) {
    if (
      row.physical_id &&
      row.physical_id !== physicalVectorId(index, row.vector_id)
    )
      throw new Error("Recall index scope changed");
  }
  const { done, settleAfter, stalled } = await processedMutations(index);
  const ready = rows.filter(
    (r) => !r.write_mutation || done(r.write_mutation, r.write_at),
  );
  const send = ready.filter((r) => !r.delete_mutation);
  const check = ready.filter(
    (r) => r.delete_mutation && done(r.delete_mutation, r.delete_at),
  );
  if (!send.length && !check.length) {
    if (!allowBarrier) return;
    const now = Date.now();
    const hasStalled = rows.some(
      (r) =>
        (r.write_mutation !== null &&
          stalled(r.write_mutation, r.write_at, now)) ||
        (r.delete_mutation !== null &&
          stalled(r.delete_mutation, r.delete_at, now)),
    );
    if (
      hasStalled &&
      (await advanceStalledIndex(DB, index, now, settleAfter()))
    )
      await removeBatch(DB, index, token, rows, false);
    return;
  }
  for (let i = 0; i < send.length; i += VECTORIZE_DELETE_MAX) {
    const chunk = send.slice(i, i + VECTORIZE_DELETE_MAX);
    const ids = chunk.map((r) => r.vector_id);
    const serialized = JSON.stringify(ids);
    // Persist the physical ID for pre-migration removals too. Mark the
    // attempt before dispatch so an ambiguous response can't be cancelled.
    const claimed = await DB.prepare(`update recall_vectors set
      physical_id=?1 || vector_id, delete_at=?2, write_mutation=null, write_at=null
      where lease=?3 and vector_id in (select value from json_each(?4))
      returning vector_id`)
      .bind(physicalVectorId(index, ""), settleAfter(), token, serialized)
      .all();
    if (claimed.results.length !== ids.length)
      throw new Error("Lost recall cleanup lease");
    const { mutationId } = await index.deleteByIds(ids);
    if (!mutationId) throw new Error("Missing deletion receipt");
    const at = settleAfter();
    await DB.prepare(`update recall_vectors set delete_mutation=?1,delete_at=?2
      where lease=?3 and vector_id in (select value from json_each(?4))`)
      .bind(mutationId, at, token, serialized)
      .run();
    // Only the exact receipt can settle a deletion on this pass.
    if ((await processedMutations(index)).done(mutationId, null))
      check.push(...chunk);
  }
  if (!check.length) return;
  const gone: string[] = [];
  const surviving: string[] = [];
  const flushVerified = async () => {
    const confirmed =
      "lease=?1 and vector_id in (select value from json_each(?2))";
    const stmts: D1PreparedStatement[] = [];
    if (gone.length) {
      const serializedGone = JSON.stringify(gone);
      stmts.push(
        DB.prepare(`delete from user_word_vector_deletes where vector_id in
          (select vector_id from recall_vectors where ${confirmed})`).bind(
          token,
          serializedGone,
        ),
        DB.prepare(`delete from recall_vectors where ${confirmed}`).bind(
          token,
          serializedGone,
        ),
      );
    }
    if (surviving.length) {
      // A settled mutation with a surviving vector needs another delete.
      stmts.push(
        DB.prepare(
          `update recall_vectors set delete_mutation=null where ${confirmed}`,
        ).bind(token, JSON.stringify(surviving)),
      );
    }
    if (stmts.length) await DB.batch(stmts);
    gone.length = 0;
    surviving.length = 0;
  };
  let verifyError: unknown;
  try {
    for (let i = 0; i < check.length; i += GET_BATCH) {
      const ids = check.slice(i, i + GET_BATCH).map((r) => r.vector_id);
      const found = new Set((await index.getByIds(ids)).map((v) => v.id));
      for (const id of ids) {
        if (found.has(id)) surviving.push(id);
        else gone.push(id);
      }
    }
  } catch (e) {
    verifyError = e;
  }
  if (gone.length || surviving.length) {
    if (verifyError) {
      await flushVerified().catch(() => undefined);
      throw verifyError;
    }
    await flushVerified();
  } else if (verifyError) {
    throw verifyError;
  }
}

/**
 * Privileged, erase-only maintenance. No AI, serving flag, budget or pause.
 * One bounded batch per call, oldest checks first. A scoped erasure returns
 * false until the last ID is confirmed absent, including in-flight writes.
 */
/** The columns of library_search_state that copy a page's vector (#5706). */
export const NO_LIBRARY_COPY =
  "vector=null, vector_model=null, vector_dims=null";
/**
 * A vector on its way out takes its copy with it now, whatever the Library
 * flag says and before the index confirms: an erasure must not wait.
 */
const DROP_QUEUED_COPIES = `update library_search_state set ${NO_LIBRARY_COPY}
  where vector is not null and active_id in (select vector_id from user_word_vector_deletes)`;

/** A Library vector kept only in the workspace database (#5706). */
const QUEUED_LOCAL = `select d.vector_id from user_word_vector_deletes d
  join recall_vectors r using(vector_id) where r.kind='lib' and r.physical_id is null`;

// There is nothing in the index to remove, so the ledger row goes at once,
// with or without an index bound.
const dropQueuedLocal = (DB: D1Database) =>
  DB.batch([
    DB.prepare(DROP_QUEUED_COPIES),
    DB.prepare(
      `delete from recall_vectors where vector_id in (${QUEUED_LOCAL})`,
    ),
    DB.prepare(`delete from user_word_vector_deletes where vector_id like '${LIBRARY_ADAPTER.vectorPrefix}%'
      and not exists (select 1 from recall_vectors r
        where r.vector_id=user_word_vector_deletes.vector_id)`),
  ]);

export async function drainRecallDeletes(
  { DB, RECALL_INDEX: index }: Store,
  now = Date.now(),
  target?: Removal | "workspace",
): Promise<boolean> {
  const token = `d:${crypto.randomUUID()}`;
  const scope = target === "workspace" ? undefined : target;
  const predicate = scope
    ? "member" in scope
      ? "r.user_id=?"
      : "r.artifact_id=?"
    : "1";
  const args = scope ? ["member" in scope ? scope.member : scope.artifact] : [];
  try {
    if (scope && "member" in scope) {
      // Only a successful, guarded erase claim can retire a member's
      // decisions on pages belonging to other people.
      await DB.prepare(`insert or ignore into user_word_vector_deletes(vector_id)
        select r.vector_id from recall_vectors r join users u on u.id=r.user_id
        where r.user_id=? and (u.erase_claimed_at is not null or u.erased_at is not null)`)
        .bind(scope.member)
        .run();
    }
    if (scope) {
      await dropQueuedLocal(DB);
    } else if (!index) {
      if (
        target ||
        (await DB.prepare(
          "select 1 from user_word_vector_deletes limit 1",
        ).first())
      )
        await dropQueuedLocal(DB);
    }
    if (index) {
      const clock = Date.now();
      // Keep an idle cron (including a hosted install with recall disabled)
      // to one indexed SQL check and no remote index calls.
      if (
        !target &&
        !(await DB.prepare(`select 1 where
          exists(select 1 from user_word_vector_deletes)
          or exists(select 1 from recall_vectors where lease_until<=?1)
          or exists(select 1 from memory_meta m join recall_vectors r on m.artifact_id=r.artifact_id
            where m.expires_at<=?2)`)
          .bind(clock, now)
          .first())
      )
        return true;
      if (!scope) await dropQueuedLocal(DB);
      const batch = target ? DELETE_BATCH : CRON_BATCH;
      // The background pass gives Library vectors (#5705) a batch of their
      // own, so a large re-index never delays the removal of a Memory note.
      const lanes = target
        ? [""]
        : [" and r.kind is not 'lib'", " and r.kind='lib'"];
      // page-read-ok: own-rows expiration of the indexed notes, no content
      const [, , , lease, , , removals] = await DB.batch<Pending>([
        DB.prepare(`insert or ignore into user_word_vector_deletes(vector_id)
          select r.vector_id from memory_meta m join recall_vectors r on m.artifact_id=r.artifact_id
          where m.expires_at<=? and not exists
            (select 1 from user_word_vector_deletes d where d.vector_id=r.vector_id)
          limit ${batch}`).bind(now),
        DB.prepare(`insert or ignore into user_word_vector_deletes(vector_id)
          select vector_id from recall_vectors where lease_until<=? and lease like 'w:%'
          limit ${batch}`).bind(clock),
        DB.prepare(DROP_QUEUED_COPIES),
        DB.prepare(`update recall_vectors set lease=?1,lease_until=?2,checked_at=?3,
          delete_at=case when lease like 'w:%' then ?3 else delete_at end
          where ${lanes
            .map(
              (lane) => `vector_id in (
            select d.vector_id from user_word_vector_deletes d join recall_vectors r using(vector_id)
            where (r.lease is null or r.lease_until<=?3) and ${predicate}${lane}
            order by r.checked_at,d.vector_id limit ${batch})`,
            )
            .join(" or ")}`).bind(token, clock + LEASE_MS, clock, ...args),
        DB.prepare(
          `delete from user_word_vector_deletes where vector_id in (${STILL_CURRENT})`,
        ).bind(token, now),
        DB.prepare(`delete from user_word_vectors where vector_id in (
          select r.vector_id from recall_vectors r join user_word_vector_deletes d using(vector_id)
          where r.lease=?)`).bind(token),
        DB.prepare(`select r.* from recall_vectors r join user_word_vector_deletes d using(vector_id)
          where r.lease=?`).bind(token),
      ]);
      try {
        await removeBatch(DB, index, token, removals?.results ?? []);
      } finally {
        if (lease?.meta.changes)
          await DB.prepare(
            "update recall_vectors set lease=null,lease_until=null where lease=?",
          )
            .bind(token)
            .run();
      }
    }
    if (!target) return true;
    const pending =
      await DB.prepare(`select 1 from recall_vectors r where ${predicate}
      ${index ? "" : `and not (${SPECULATIVE_NOTE})`} limit 1`)
        .bind(...args)
        .first();
    return !pending;
  } catch (e) {
    logWarn("recall_vector_delete_failed", e);
    return false;
  }
}
