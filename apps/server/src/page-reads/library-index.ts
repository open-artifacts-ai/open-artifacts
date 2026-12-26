import { SLIDES_MANIFEST_PATH, workerPlanOf } from "@oa/shared";
import {
  decodeVersionFormat,
  VERSION_FORMAT_STORAGE,
  type VersionFormatStorage,
} from "../db/artifact-format.js";
import type { Env } from "../env.js";
import { logInfo, logWarn } from "../log.js";
import {
  LIBRARY_COUNTERS,
  LIBRARY_DIMENSIONS,
  LIBRARY_MODEL,
  LIBRARY_PAUSE_KEY,
  LIBRARY_SOURCE,
  LibraryPaused,
  libraryBound,
  libraryDailyLimits,
  librarySearchEnabled,
  pageSummary,
  pauseIfAllowance,
  pauseLibrary,
  reserveLibraryPages,
  summaryHash,
} from "../services/library-search.js";
import {
  embedWithAdapter,
  LIBRARY_ADAPTER,
} from "../services/library-search-adapters.js";
import {
  encodeVector,
  LIBRARY_MAX_PAGES,
} from "../services/library-vectors.js";
import type { ManifestEntry } from "../services/manifest.js";
import { extractHeadings, INDEX_INPUT_BYTES } from "../services/search.js";
import { consumeSlidesManifest } from "../services/slides.js";
import { BATCH } from "../services/user-word-recall.js";
import { NO_LIBRARY_COPY, OWNER_LIVE, UNFENCED } from "./recall-vectors.js";
import { notSealedRaw } from "./sealed.js";

/**
 * Keeps one vector per eligible Library page (#5705). Triggers (migration
 * 0134) note a page in library_search_changes in the transaction that changes
 * it; each cron tick moves those pages' source_seq and embeds what is behind.
 * A vector is served only while indexed_seq = source_seq and no change waits,
 * so a stale one is out of search at once and removed later through the
 * shared removal queue (recall-vectors.ts). Vectors are kept in this table
 * only (#5706): none is written to the shared index, which is Memory's size.
 * Each still has a ledger row (recall_vectors, no physical ID), so trash,
 * purge and erasure reach it the way they reach any other.
 *
 * Only pages reach it: current text, title and description. Comments, chat,
 * older versions, Memory notes and live data are not in the rows it reads.
 */

/** Written by the first run: the triggers track new pages from then on. */
const TRACKING_KEY = "library:index";
/** The last page ID the sweep passed, or `done:<ms>`. */
const SWEEP_KEY = "library:sweep";
const CHECKED_KEY = "library:checked_at";
/** The encoder every vector on record was made with, once all stale ones are queued. */
const ENCODER_KEY = "library:encoder";
const SWEEP_PAGES = 200;
const CHANGED_PAGES = 1000;
const SWEEP_AGAIN_MS = 24 * 60 * 60 * 1000;
const CHECK_AGAIN_MS = 60 * 60 * 1000;
/** A claimed page is not taken again for this long, whatever became of the run. */
const CLAIM_MS = 10 * 60 * 1000;
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
/** Cap isolated single-page retries per tick to stay under the free-tier SQL cap. */
const MAX_ISOLATED_RETRIES = 4;
const WRITE_PAUSE_MS = 15 * 60 * 1000;
/** 64 pages every 2 minutes on Workers Paid: 1,000 pages in about 32 minutes. */
const BATCHES = { free: 1, paid: 4 } as const;
const FORMATS = new Set<string>(["html", "markdown", "doc", "code", "slides"]);

const ELIGIBLE = (a: string) =>
  `${a}.deleted_at is null and ${a}.archived=0 and ${a}.attachment_only=0 and ${notSealedRaw(a)}`;

/** Nothing about the page changed since the indexer read it. */
const SETTLED = (s: string) =>
  `not exists (select 1 from library_search_changes lc where lc.artifact_id=${s}.artifact_id)`;
/** The vector is on record and not on its way out. */
const KEPT = (id: string) =>
  `(exists (select 1 from recall_vectors kv where kv.vector_id=${id})
    and not exists (select 1 from user_word_vector_deletes kd where kd.vector_id=${id}))`;

type SourceRow = VersionFormatStorage & {
  id: string;
  seq: number;
  activeId: string | null;
  hash: string | null;
  priority: number;
  attempts: number;
  version: number;
  updatedAt: number;
  title: string;
  description: string | null;
  entry: string | null;
  manifest: string | null;
  textIndexed: number | null;
  indexFailed: number | null;
  body: string | null;
  eligible: number;
  /** Of the page's owner; null: no such person. */
  owner: "live" | "erasing" | "erased" | null;
  removing: number;
  hasVector: number;
};
type Ready = SourceRow & { summary: string; newHash: string };

const setting = (env: Env, key: string, value: string) =>
  env.DB.prepare(
    "insert into settings(key,value) values(?1,?2) on conflict(key) do update set value=excluded.value",
  ).bind(key, value);

/**
 * Take the next due pages. A row is pushed out by CLAIM_MS as it is taken, so
 * two overlapping ticks do not embed the same page. Without quota left, only
 * pages that still hold a vector are taken: an unchanged summary costs
 * nothing to confirm, and a changed one must be retired either way.
 */
async function claimDue(
  env: Env,
  now: number,
  limit: number,
  /** -1 none, 0 edits only, 1 imports and backfill too. */
  maxPriority: number,
): Promise<SourceRow[]> {
  const { results: taken } = await env.DB.prepare(
    `update library_search_state set due_at=?1+${CLAIM_MS} where artifact_id in (
       select artifact_id from library_search_state
       where indexed_seq<source_seq and due_at<=?1 and (active_id is not null or priority<=?2)
       order by priority,due_at,artifact_id limit ?3)
     returning artifact_id`,
  )
    .bind(now, maxPriority, limit)
    .all<{ artifact_id: string }>();
  if (!taken.length) return [];
  // page-read-ok: system Library indexing job, no content is returned to a caller
  const { results } = await env.DB.prepare(
    `select s.artifact_id as id, s.source_seq as seq, s.active_id as activeId,
            s.projection_hash as hash, s.priority, s.attempts,
            a.current_version as version, a.updated_at as updatedAt, a.title, a.description,
            ${VERSION_FORMAT_STORAGE}, v.entry, v.manifest,
            v.text_indexed as textIndexed, v.index_failed as indexFailed,
            substr(f.body,1,${INDEX_INPUT_BYTES}) as body,
            (${ELIGIBLE("a")}) as eligible,
            (select case when u.erased_at is not null then 'erased'
                when u.erase_claimed_at is not null then 'erasing' else 'live' end
               from users u where u.id=a.owner_id) as owner,
            (s.active_id is not null and not ${KEPT("s.active_id")}) as removing,
            (s.vector is not null and s.vector_model=?2 and s.vector_dims=?3) as hasVector
       from library_search_state s
       join artifacts a on a.id=s.artifact_id
       left join versions v on v.artifact_id=a.id and v.version=a.current_version
       left join artifact_search f on f.rowid=a.rowid
      where s.artifact_id in (select value from json_each(?1))
      order by s.priority, s.artifact_id`,
  )
    .bind(
      JSON.stringify(taken.map((r) => r.artifact_id)),
      LIBRARY_MODEL,
      LIBRARY_DIMENSIONS,
    )
    .all<SourceRow>();
  return results;
}

/** The page's headings, from its own source; none when it cannot be read. */
async function headingsOf(
  env: Env,
  row: SourceRow,
  format: string,
): Promise<string[]> {
  // The search table holds Markdown as written, so its headings are there.
  if (format === "markdown" || format === "doc")
    return extractHeadings("markdown", row.body ?? "");
  if (format !== "html" && format !== "slides") return [];
  const files = JSON.parse(row.manifest ?? "[]") as ManifestEntry[];
  const path = format === "slides" ? SLIDES_MANIFEST_PATH : row.entry;
  const file = files.find((f) => f.path === path);
  if (!file) return [];
  // page-read-ok: system Library indexing job, the current version's own source
  const obj = await env.FILES.get(
    file.key,
    format === "html" && file.size > INDEX_INPUT_BYTES
      ? { range: { offset: 0, length: INDEX_INPUT_BYTES } }
      : undefined,
  );
  if (!obj) return [];
  if (format === "slides")
    return (await consumeSlidesManifest(obj)).slides.map((s) => s.title ?? "");
  return extractHeadings("html", await obj.text());
}

/** Put each page's vector next to its state, where the page took its ID. */
function storeVectorStmts(
  env: Env,
  rows: { vector: string; values: number[] }[],
): D1PreparedStatement[] {
  const usable = rows.flatMap((r) => {
    const blob = encodeVector(r.values, LIBRARY_DIMENSIONS);
    return blob ? [{ id: r.vector, blob }] : [];
  });
  const out: D1PreparedStatement[] = [];
  // Two of D1's 100 parameters each, and two shared.
  for (let i = 0; i < usable.length; i += 49) {
    const part = usable.slice(i, i + 49);
    out.push(
      env.DB.prepare(
        `with v(id,vector) as (values ${part.map((_, n) => `(?${2 * n + 3},?${2 * n + 4})`).join(",")})
         update library_search_state as t set vector=v.vector, vector_model=?1, vector_dims=?2
         from v where t.active_id=v.id
           and not exists (select 1 from user_word_vector_deletes d where d.vector_id=v.id)`,
      ).bind(
        LIBRARY_MODEL,
        LIBRARY_DIMENSIONS,
        ...part.flatMap((r) => [r.id, r.blob]),
      ),
    );
  }
  return out;
}

/**
 * Copies whose vector was removed by a path that does not write this table,
 * such as an erasure. They are already out of search (the ranking asks for a
 * vector on record); this removes the data.
 */
const dropStaleCopies = (env: Env) =>
  env.DB.prepare(
    `update library_search_state as t set ${NO_LIBRARY_COPY}
     where t.vector is not null and (t.active_id is null or not ${KEPT("t.active_id")})`,
  );

/** Drop the vector of each row still at `seq`; `done` rows need no new one. */
function retireStmts(
  env: Env,
  rows: { id: string; seq: number; done: boolean }[],
): D1PreparedStatement[] {
  const input = JSON.stringify(rows);
  const current = `from json_each(?1) i join library_search_state s
    on s.artifact_id=i.value->>'$.id' and s.source_seq=i.value->>'$.seq'`;
  return [
    env.DB.prepare(
      `insert or ignore into user_word_vector_deletes(vector_id)
       select s.active_id ${current} where s.active_id is not null`,
    ).bind(input),
    env.DB.prepare(
      `update library_search_state as t set active_id=null, projection_hash=null, ${NO_LIBRARY_COPY},
         indexed_seq=case when i.value->>'$.done' then t.source_seq else t.indexed_seq end
       from json_each(?1) i
       where t.artifact_id=i.value->>'$.id' and t.source_seq=i.value->>'$.seq'`,
    ).bind(input),
  ];
}

/** An unchanged summary keeps its vector: only the sequence moves. */
const rebindStmt = (env: Env, rows: Ready[]) =>
  env.DB.prepare(
    `update library_search_state as t set indexed_seq=t.source_seq, attempts=0
     from json_each(?1) i
     where t.artifact_id=i.value->>'$.id' and t.source_seq=i.value->>'$.seq'
       and t.active_id=i.value->>'$.vector' and t.projection_hash=i.value->>'$.hash'
       and ${SETTLED("t")} and ${KEPT("t.active_id")}`,
  ).bind(
    JSON.stringify(
      rows.map((r) => ({
        id: r.id,
        seq: r.seq,
        vector: r.activeId,
        hash: r.newHash,
      })),
    ),
  );

async function retryLater(
  env: Env,
  rows: { id: string; seq: number; attempts: number }[],
  now: number,
) {
  for (const r of rows)
    if (r.attempts + 1 >= MAX_ATTEMPTS)
      logWarn("library_page_dropped", undefined, {
        artifactId: r.id,
        attempts: r.attempts + 1,
      });
  await env.DB.prepare(
    `update library_search_state as t set attempts=t.attempts+1,
       due_at=i.value->>'$.due',
       indexed_seq=case when i.value->>'$.done' then t.source_seq else t.indexed_seq end
     from json_each(?1) i
     where t.artifact_id=i.value->>'$.id' and t.source_seq=i.value->>'$.seq'`,
  )
    .bind(
      JSON.stringify(
        rows.map((r) => {
          const done = r.attempts + 1 >= MAX_ATTEMPTS;
          return {
            id: r.id,
            seq: r.seq,
            done,
            due: done
              ? now
              : now +
                Math.min(
                  CLAIM_MS * 2 ** Math.min(r.attempts, 10),
                  MAX_BACKOFF_MS,
                ),
          };
        }),
      ),
    )
    .run();
}

/**
 * Sort claimed pages: ones that may have no vector or whose summary changed
 * lose the old vector now, unchanged ones are confirmed, and the rest come
 * back to be embedded.
 */
async function prepare(
  env: Env,
  rows: SourceRow[],
  now: number,
): Promise<Ready[]> {
  const retire: { id: string; seq: number; done: boolean }[] = [];
  const same: Ready[] = [];
  const embed: Ready[] = [];
  const failed: SourceRow[] = [];
  await Promise.all(
    rows.map(async (row) => {
      try {
        const format =
          row.manifest === null ? null : (decodeVersionFormat(row) as string);
        if (
          !row.eligible ||
          (format !== null && !FORMATS.has(format)) ||
          row.indexFailed === 1 ||
          // A shared page outlives its erased creator, but a vector is on record
          // under its owner: the page stays in keyword search only.
          row.owner === null ||
          row.owner === "erased"
        ) {
          retire.push({ id: row.id, seq: row.seq, done: true });
          return;
        }
        // The body in the search table is not this version's yet, or the owner
        // is being erased. The trigger makes the page due again when its text
        // lands or its owner changes; until then it only waits.
        if (format === null || row.textIndexed !== 1 || row.owner !== "live")
          return;
        const summary = pageSummary({
          title: row.title,
          description: row.description,
          headings: await headingsOf(env, row, format),
          body: row.body ?? "",
        });
        const ready = { ...row, summary, newHash: await summaryHash(summary) };
        if (
          row.activeId &&
          row.hasVector === 1 &&
          row.hash === ready.newHash &&
          !row.removing
        ) {
          same.push(ready);
          return;
        }
        if (row.activeId)
          retire.push({ id: row.id, seq: row.seq, done: false });
        embed.push(ready);
      } catch (e) {
        logWarn("library_page_failed", e, { artifactId: row.id });
        failed.push(row);
      }
    }),
  );
  const stmts = [
    ...(retire.length ? retireStmts(env, retire) : []),
    ...(same.length ? [rebindStmt(env, same)] : []),
  ];
  if (stmts.length) await env.DB.batch(stmts);
  if (failed.length) await retryLater(env, failed, now);
  return embed;
}

/** 128 random bits: says nothing about the page and is never used twice. */
function newVectorId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return (
    LIBRARY_ADAPTER.vectorPrefix +
    btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "")
  );
}

/**
 * Store vectors for pages still at the sequence they were embedded at, in one
 * transaction: the ledger row, the page's new vector, and the old one onto
 * the removal queue. A page that changed meanwhile takes nothing.
 */
export async function writeLibraryVectors(
  env: Env,
  rows: (Pick<Ready, "id" | "seq" | "newHash"> & { values: number[] })[],
): Promise<void> {
  const { DB } = env;
  const batch = rows.map((r) => ({ ...r, vector: newVectorId() }));
  const data = JSON.stringify(
    batch.map((r) => ({
      id: r.id,
      seq: r.seq,
      hash: r.newHash,
      vector: r.vector,
    })),
  );
  const live = `from json_each(?1) i
    join library_search_state s on s.artifact_id=i.value->>'$.id'
      and s.source_seq=i.value->>'$.seq' and s.indexed_seq<s.source_seq and ${SETTLED("s")}
    join artifacts a on a.id=s.artifact_id
    join users u on u.id=a.owner_id`;
  const allowed = `${UNFENCED} and ${OWNER_LIVE} and ${ELIGIBLE("a")}`;
  const won = `${live}
    join recall_vectors r on r.vector_id=i.value->>'$.vector'
    where ${allowed}`;
  await DB.batch([
    DB.prepare(
      `insert into recall_vectors(vector_id,artifact_id,user_id,kind)
       select i.value->>'$.vector',a.id,a.owner_id,'${LIBRARY_SOURCE}' ${live} where ${allowed}`,
    ).bind(data),
    DB.prepare(
      `insert or ignore into user_word_vector_deletes(vector_id)
       select s.active_id ${won} and s.active_id is not null`,
    ).bind(data),
    DB.prepare(
      `update library_search_state as t set active_id=w.vector, projection_hash=w.hash,
         indexed_seq=t.source_seq, attempts=0, ${NO_LIBRARY_COPY}
       from (select s.artifact_id as id, i.value->>'$.vector' as vector, i.value->>'$.hash' as hash ${won}) w
       where t.artifact_id=w.id`,
    ).bind(data),
    ...storeVectorStmts(env, batch),
  ]);
}

/**
 * Take what the triggers noted: a page not tracked yet starts, and every
 * noted page is due. All in one transaction, so a change that lands meanwhile
 * is noted again for the next pass. An import waits behind edits until its
 * page was indexed once.
 */
async function takeChanges(env: Env) {
  const changed = `(select artifact_id from library_search_changes order by artifact_id limit ${CHANGED_PAGES})`;
  // page-read-ok: system Library indexing job, IDs and eligibility only
  await env.DB.batch([
    env.DB.prepare(
      `insert into library_search_state(artifact_id)
       select a.id from artifacts a where a.id in ${changed} and ${ELIGIBLE("a")}
         and not exists (select 1 from library_search_state s where s.artifact_id=a.id)`,
    ),
    env.DB.prepare(
      `update library_search_state as t set source_seq=t.source_seq+1, due_at=0, attempts=0,
         priority=case when t.indexed_seq=0 and exists (
           select 1 from artifacts a where a.id=t.artifact_id and a.import_key is not null) then 1 else 0 end,
         active_id=case when ${KEPT("t.active_id")} then t.active_id end,
         vector=case when ${KEPT("t.active_id")} then t.vector end,
         vector_model=case when ${KEPT("t.active_id")} then t.vector_model end,
         vector_dims=case when ${KEPT("t.active_id")} then t.vector_dims end
       where t.artifact_id in ${changed}`,
    ),
    env.DB.prepare(
      `delete from library_search_changes where artifact_id in ${changed}`,
    ),
  ]);
}

/** Track pages the triggers have not seen: older ones, and any that slipped. */
async function sweep(env: Env, at: string | undefined, now: number) {
  let after = at ?? "";
  if (after.startsWith("done:")) {
    if (now - Number(after.slice(5)) < SWEEP_AGAIN_MS) return;
    after = "";
  }
  const { results } = await env.DB.prepare(
    `insert into library_search_state(artifact_id,priority)
     select a.id,1 from artifacts a
      where a.id>?1 and ${ELIGIBLE("a")}
        and not exists (select 1 from library_search_state s where s.artifact_id=a.id)
      order by a.id limit ${SWEEP_PAGES}
     returning artifact_id`,
  )
    .bind(after)
    .all<{ artifact_id: string }>();
  const last = results
    .map((r) => r.artifact_id)
    .sort()
    .at(-1);
  await setting(
    env,
    SWEEP_KEY,
    last && results.length === SWEEP_PAGES ? last : `done:${now}`,
  ).run();
}

/** Embed the pages of these vectors again. */
async function requeue(env: Env, vectorIds: string[]) {
  const ids = JSON.stringify(vectorIds);
  await env.DB.batch([
    env.DB.prepare(
      `insert or ignore into user_word_vector_deletes(vector_id)
       select active_id from library_search_state where active_id in (select value from json_each(?1))`,
    ).bind(ids),
    env.DB.prepare(
      `update library_search_state set active_id=null, projection_hash=null, ${NO_LIBRARY_COPY},
         source_seq=source_seq+1, due_at=0, attempts=0, priority=1
       where active_id in (select value from json_each(?1))`,
    ).bind(ids),
  ]);
}

/**
 * Pages whose vector is not this encoder's (#5706): the old one goes and the
 * page waits its turn like an import, so the change spends only the bulk
 * quota and a page keeps its place in keyword search meanwhile. Bounded per
 * run; true when none is left.
 */
async function requeueStale(env: Env): Promise<boolean> {
  const { results } = await env.DB.prepare(
    `select s.active_id as id from library_search_state s
      where s.active_id is not null and ${KEPT("s.active_id")}
        and (s.vector is null or s.vector_model is not ?1 or s.vector_dims is not ?2)
      limit ${CHANGED_PAGES}`,
  )
    .bind(LIBRARY_MODEL, LIBRARY_DIMENSIONS)
    .all<{ id: string }>();
  if (results.length)
    await requeue(
      env,
      results.map((r) => r.id),
    );
  return results.length < CHANGED_PAGES;
}

/**
 * One background pass: track, then embed a bounded number of pages, edits
 * before imports. Never throws, and does nothing at all while the flag is off
 * or a binding is missing.
 */
export async function indexLibrary(env: Env, now = Date.now()): Promise<void> {
  if (!libraryBound(env)) return;
  try {
    if (!(await librarySearchEnabled(env, true))) return;
    const { results } = await env.DB.prepare(
      "select key,value from settings where key in ('recall:purge',?1,?2,?3,?4,?5)",
    )
      .bind(
        LIBRARY_PAUSE_KEY,
        TRACKING_KEY,
        SWEEP_KEY,
        CHECKED_KEY,
        ENCODER_KEY,
      )
      .all<{ key: string; value: string }>();
    const settings = new Map(results.map((r) => [r.key, r.value]));
    if (settings.has("recall:purge")) return;
    const paused = settings.get(LIBRARY_PAUSE_KEY);
    if (paused !== undefined && !(Number(paused) <= now)) return;
    if (!settings.has(TRACKING_KEY))
      await setting(env, TRACKING_KEY, "1").run();
    await takeChanges(env);
    await sweep(env, settings.get(SWEEP_KEY), now);
    const hourly =
      now - Number(settings.get(CHECKED_KEY) ?? 0) >= CHECK_AGAIN_MS;
    if (hourly) {
      await dropStaleCopies(env).run();
      await setting(env, CHECKED_KEY, String(now)).run();
    }
    if (hourly || settings.get(ENCODER_KEY) !== LIBRARY_MODEL) {
      if (await requeueStale(env))
        await setting(env, ENCODER_KEY, LIBRARY_MODEL).run();
    }

    const limits = libraryDailyLimits(env);
    const day = new Date(now).toISOString().slice(0, 10);
    const usage = await env.DB.prepare(
      `select (select n from counters where key=?1 and day=?3) as docs,
              (select n from counters where key=?2 and day=?3) as bulk,
              (select count(*) from library_search_state where active_id is not null) as pages`,
    )
      .bind(LIBRARY_COUNTERS.docs, LIBRARY_COUNTERS.bulk, day)
      .first<Record<"docs" | "bulk" | "pages", number | null>>();
    if (!usage) return;
    let docs = Math.min(
      limits.docs - (usage.docs ?? 0),
      LIBRARY_MAX_PAGES - (usage.pages ?? 0),
    );
    let bulk = limits.bulk - (usage.bulk ?? 0);
    let written = 0;
    let retriesLeft = MAX_ISOLATED_RETRIES;
    for (let n = 0; n < BATCHES[workerPlanOf(env)]; n++) {
      const size = docs > 0 ? Math.min(BATCH, docs) : BATCH;
      // When bulk is smaller than the batch size, fill with edits first so a
      // small remaining import budget never throttles priority-0 edits.
      let rows = await claimDue(
        env,
        now,
        size,
        docs <= 0 ? -1 : bulk <= 0 || bulk < size ? 0 : 1,
      );
      if (docs > 0 && bulk > 0 && bulk < size && rows.length < size) {
        const extra = await claimDue(
          env,
          now,
          Math.min(size - rows.length, bulk),
          1,
        );
        rows = [...rows, ...extra];
      }
      if (!rows.length) break;
      const ready = await prepare(env, rows, now);
      const fit = docs > 0 ? ready : [];
      // A page that failed before goes alone, so it cannot fail others, capped
      // per tick so retries cannot fan out past the free-tier statement limit.
      const fresh = fit.filter((r) => r.attempts === 0);
      const retries = fit.filter((r) => r.attempts > 0).slice(0, retriesLeft);
      retriesLeft -= retries.length;
      const groups = [fresh, ...retries.map((r) => [r])].filter(
        (g) => g.length,
      );
      let paused = false;
      const toWrite: (Ready & { values: number[] })[] = [];
      const toRetry: Ready[] = [];
      for (const group of groups) {
        const imports = group.filter((r) => r.priority === 1).length;
        docs -= group.length;
        bulk -= imports;
        let vectors: number[][];
        try {
          await reserveLibraryPages(env, group.length, imports, now);
          vectors = await embedWithAdapter(
            env,
            LIBRARY_ADAPTER,
            group.map((r) => r.summary),
            "document",
          );
        } catch (e) {
          if (e instanceof LibraryPaused) {
            paused = true;
            break;
          }
          logWarn("library_embed_failed", e, { pages: group.length });
          if (await pauseIfAllowance(env, e, now)) {
            paused = true;
            break;
          }
          toRetry.push(...group);
          continue;
        }
        for (let i = 0; i < group.length; i++)
          toWrite.push({
            ...(group[i] as Ready),
            values: vectors[i] as number[],
          });
      }
      if (toRetry.length) await retryLater(env, toRetry, now);
      if (toWrite.length) {
        try {
          await writeLibraryVectors(env, toWrite);
          written += toWrite.length;
        } catch (e) {
          logWarn("library_write_failed", e, { pages: toWrite.length });
          await pauseLibrary(env, now + WRITE_PAUSE_MS);
          return;
        }
      }
      if (paused) return;
    }
    if (written) logInfo("library_indexed", { pages: written });
  } catch (e) {
    logWarn("library_index_failed", e);
  }
}
