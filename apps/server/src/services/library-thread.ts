// #5948: the rows of the lasting Library conversation. Every statement is
// scoped by user_id, and every write a running turn makes is guarded by its
// run id, so Stop and Erase leave nothing for a late turn to write into.
import { type ConnectorPrompt, newId } from "@oa/shared";
import type { Env } from "../env.js";

/** A working run with no result after this long is settled as failed (turn budget + grace). */
export const RUN_STALE_MS = 150_000;
/** A delivered run that never transitioned to working after this long is settled as failed. */
export const RUN_DELIVERED_STALE_MS = 30_000;

export const TURN_FAILED_ERROR =
  "Assistant couldn’t finish. Your message is kept.";
export const TURN_TIMEOUT_ERROR =
  "This took too long to finish. Your message is kept.";
export const TURN_INTERRUPTED_ERROR =
  "Assistant was interrupted before finishing. Your message is kept.";

export type ThreadRow = {
  run_id: string | null;
  run_seq: number | null;
  run_started_at: number | null;
  steps_json: string | null;
  summary: string | null;
  summary_through: number;
  draft_json: string | null;
  read_seq: number;
};

export type EntryStatus =
  | "queued"
  | "delivered"
  | "working"
  | "answered"
  | "stopped"
  | "failed"
  | "sent";

/** A read keeps the page id only, so its title is checked on every read. */
export type ThreadStep = string | { read: string };

export type StoredLibraryConnectorApproval = {
  approvalId: string;
  connectorId: string;
  connectorName: string;
  presetId?: string | null;
  accountLabel?: string | null;
  toolName: string;
  access: "read" | "write";
  title: string;
  scopeText?: string;
  argsSummary?: Record<string, string>;
  expiresAt: string;
  state: "pending" | "approved" | "denied" | "expired" | "failed";
  allowScopes: ("once" | "1h" | "always")[];
  grantedScope?: "once" | "1h" | "always";
  grantExpiresAt?: string;
  decidedAt?: string;
  allowLabel?: string;
  denyLabel?: string;
  error?: string;
  sourceMessageId: string;
  sourcePrompt: string;
};

export type StoredConnectorResume = {
  connectorName: string;
  presetId?: string | null;
  toolName: string;
  access: "read" | "write";
  grantedScope: "once" | "1h" | "always";
  output: string;
  sourceMessageId: string;
  sourcePrompt: string;
};

export type EntryMeta = {
  sources?: string[];
  steps?: ThreadStep[];
  /** The page id `promote` will use for this answer. */
  pageId?: string;
  error?: string;
  format?: string;
  model?: string;
  context?: { folderId?: string; pageIds?: string[] };
  agent?: string;
  agentNamespace?: string;
  sentTo?: {
    chainId?: string;
    name: string;
    state: string;
    namespace?: string;
    error?: string;
  }[];
  made?: { id: string; title: string; audience: string; place?: string };
  replyTo?: number;
  drafted?: boolean;
  closestPageId?: string;
  searchTerm?: string;
  pictureCount?: number;
  connectorApproval?: StoredLibraryConnectorApproval;
  connectorPrompt?: ConnectorPrompt;
  connectorResume?: StoredConnectorResume;
};

export type EntryRow = {
  seq: number;
  id: string;
  author: "user" | "assistant" | "agent";
  body: string;
  status: EntryStatus | null;
  meta_json: string | null;
  created_at: number;
};

export const metaOf = (row: Pick<EntryRow, "meta_json">): EntryMeta =>
  row.meta_json ? (JSON.parse(row.meta_json) as EntryMeta) : {};

export async function threadRow(env: Env, userId: string) {
  return env.DB.prepare("select * from assistant_threads where user_id = ?")
    .bind(userId)
    .first<ThreadRow>();
}

export async function ensureThread(env: Env, userId: string) {
  await env.DB.prepare(
    "insert or ignore into assistant_threads (user_id, updated_at) values (?, ?)",
  )
    .bind(userId, Date.now())
    .run();
}

/** Appends one entry and returns its place in the conversation. */
export async function appendEntry(
  env: Env,
  userId: string,
  entry: {
    id: string;
    author: EntryRow["author"];
    body: string;
    status?: EntryStatus;
    meta?: EntryMeta;
  },
) {
  const row = await env.DB.prepare(
    `insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at)
     select ?1, coalesce(max(seq), 0) + 1, ?2, ?3, ?4, ?5, ?6, ?7
       from assistant_thread_messages where user_id = ?1
     returning seq`,
  )
    .bind(
      userId,
      entry.id,
      entry.author,
      entry.body,
      entry.status ?? null,
      entry.meta ? JSON.stringify(entry.meta) : null,
      Date.now(),
    )
    .first<{ seq: number }>();
  return row?.seq ?? 0;
}

/**
 * Atomically inserts a user message AND binds its claimed pictures in one D1 batch.
 * The HAVING guard guarantees an empty image-only message is never persisted if any
 * picture lost its claim hold concurrently.
 */
export async function appendEntryWithPictures(
  env: Env,
  userId: string,
  entry: {
    id: string;
    body: string;
    status: EntryStatus;
    meta?: EntryMeta;
  },
  claimToken: string,
  expectedCount: number,
) {
  const now = Date.now();
  const [inserted, , bound] = await env.DB.batch([
    env.DB.prepare(
      `insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at)
       select ?1, coalesce(max(seq), 0) + 1, ?2, 'user', ?3, ?4, ?5, ?6
         from assistant_thread_messages where user_id = ?1
       having (select count(*) from assistant_thread_pictures
                where user_id = ?1 and status = 'claiming' and claim_token = ?7) = ?8
       returning seq`,
    ).bind(
      userId,
      entry.id,
      entry.body,
      entry.status,
      entry.meta ? JSON.stringify(entry.meta) : null,
      now,
      claimToken,
      expectedCount,
    ),
    env.DB.prepare(
      `insert into assistant_thread_message_pictures (user_id, entry_id, picture_id, position)
       select user_id, ?2, id, position
         from assistant_thread_pictures
        where user_id = ?1 and status = 'claiming' and claim_token = ?3
          and exists (select 1 from assistant_thread_messages where user_id = ?1 and id = ?2)`,
    ).bind(userId, entry.id, claimToken),
    env.DB.prepare(
      `update assistant_thread_pictures
          set status = 'attached', entry_id = ?2, claim_token = null, claimed_at = null
        where user_id = ?1 and status = 'claiming' and claim_token = ?3
          and exists (select 1 from assistant_thread_messages where user_id = ?1 and id = ?2)`,
    ).bind(userId, entry.id, claimToken),
  ]);
  const seq = (inserted.results[0] as { seq?: number } | undefined)?.seq ?? 0;
  if (!seq || bound.meta.changes !== expectedCount) return 0;
  return seq;
}

/**
 * Atomically inserts a retried user message and links the owned attached picture IDs
 * from the source entry in a single D1 batch (verifying every picture is still attached).
 */
export async function appendEntryWithRetryPictures(
  env: Env,
  userId: string,
  entry: {
    id: string;
    body: string;
    status: EntryStatus;
    meta?: EntryMeta;
  },
  sourceEntryId: string,
  expectedCount: number,
) {
  const now = Date.now();
  const [inserted, linked] = await env.DB.batch([
    env.DB.prepare(
      `insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at)
       select ?1, coalesce(max(seq), 0) + 1, ?2, 'user', ?3, ?4, ?5, ?6
         from assistant_thread_messages where user_id = ?1
       having (select count(*)
                 from assistant_thread_message_pictures mp
                 join assistant_thread_pictures p
                   on p.id = mp.picture_id and p.user_id = mp.user_id
                where mp.user_id = ?1 and mp.entry_id = ?7
                  and p.status = 'attached' and p.received_at > 0) = ?8
       returning seq`,
    ).bind(
      userId,
      entry.id,
      entry.body,
      entry.status,
      entry.meta ? JSON.stringify(entry.meta) : null,
      now,
      sourceEntryId,
      expectedCount,
    ),
    env.DB.prepare(
      `insert into assistant_thread_message_pictures (user_id, entry_id, picture_id, position)
       select mp.user_id, ?2, mp.picture_id, mp.position
         from assistant_thread_message_pictures mp
         join assistant_thread_pictures p
           on p.id = mp.picture_id and p.user_id = mp.user_id
        where mp.user_id = ?1 and mp.entry_id = ?3
          and p.status = 'attached' and p.received_at > 0
          and exists (select 1 from assistant_thread_messages where user_id = ?1 and id = ?2)`,
    ).bind(userId, entry.id, sourceEntryId),
  ]);
  const seq = (inserted.results[0] as { seq?: number } | undefined)?.seq ?? 0;
  if (!seq || linked.meta.changes !== expectedCount) return 0;
  return seq;
}

export async function entryById(env: Env, userId: string, id: string) {
  return env.DB.prepare(
    "select * from assistant_thread_messages where user_id = ? and id = ?",
  )
    .bind(userId, id)
    .first<EntryRow>();
}

/** The newest `limit` entries before `before`, oldest first. */
export async function entries(
  env: Env,
  userId: string,
  limit: number,
  before = Number.MAX_SAFE_INTEGER,
  after = 0,
) {
  const { results } = await env.DB.prepare(
    `select * from assistant_thread_messages
      where user_id = ? and seq < ? and seq > ? order by seq desc limit ?`,
  )
    .bind(userId, before, after, limit)
    .all<EntryRow>();
  return results.reverse();
}

/** Takes the oldest queued message, unless a live run already holds the thread. */
export async function claimRun(
  env: Env,
  userId: string,
  runId: string,
  now = Date.now(),
) {
  const next =
    "(select min(seq) from assistant_thread_messages where user_id = ?1 and status = 'queued')";
  const [claimed] = await env.DB.batch([
    env.DB.prepare(
      `update assistant_threads set run_id = ?2, run_seq = ${next},
         run_started_at = ?3, steps_json = null, updated_at = ?3
       where user_id = ?1 and ${next} is not null
         and run_id is null`,
    ).bind(userId, runId, now),
    env.DB.prepare(
      `update assistant_thread_messages set status = 'delivered'
       where user_id = ?1 and status = 'queued'
         and seq = (select run_seq from assistant_threads where user_id = ?1 and run_id = ?2)`,
    ).bind(userId, runId),
  ]);
  return claimed.meta.changes > 0;
}

/** Moves the run's message from delivered to working, once, refreshing updated_at ONLY on actual transition. */
export async function startRun(
  env: Env,
  userId: string,
  runId: string,
  now = Date.now(),
) {
  const [, started] = await env.DB.batch([
    env.DB.prepare(
      `update assistant_threads set updated_at = ?3
       where user_id = ?1 and run_id = ?2
         and exists (
           select 1 from assistant_thread_messages m
            where m.user_id = ?1 and m.seq = assistant_threads.run_seq and m.status = 'delivered'
         )`,
    ).bind(userId, runId, now),
    env.DB.prepare(
      `update assistant_thread_messages set status = 'working'
       where user_id = ?1 and status = 'delivered'
         and seq = (select run_seq from assistant_threads where user_id = ?1 and run_id = ?2)
       returning *`,
    ).bind(userId, runId),
  ]);
  return (started.results?.[0] as EntryRow | undefined) ?? null;
}

export async function hasQueuedEntry(
  env: Env,
  userId: string,
): Promise<boolean> {
  return (
    (await env.DB.prepare(
      "select 1 as hit from assistant_thread_messages where user_id = ? and status = 'queued' limit 1",
    )
      .bind(userId)
      .first()) !== null
  );
}

export async function runIsCurrent(env: Env, userId: string, runId: string) {
  return (
    (await env.DB.prepare(
      "select 1 as hit from assistant_threads where user_id = ? and run_id = ?",
    )
      .bind(userId, runId)
      .first()) !== null
  );
}

export async function addStep(
  env: Env,
  userId: string,
  runId: string,
  step: ThreadStep,
) {
  await env.DB.prepare(
    `update assistant_threads
        set steps_json = json_insert(coalesce(steps_json, '[]'), '$[#]', json(?3))
      where user_id = ?1 and run_id = ?2
        and json_array_length(coalesce(steps_json, '[]')) < 20`,
  )
    .bind(userId, runId, JSON.stringify(step))
    .run();
}

/**
 * Ends a run in one batch: the answer (if any), the message's status, the draft
 * and the release. Nothing is written if the run was stopped or erased.
 */
export async function finishRun(
  env: Env,
  userId: string,
  runId: string,
  result: {
    status: "answered" | "failed";
    reply?: { id: string; body: string; meta: EntryMeta };
    error?: string;
    draftJson?: string;
  },
) {
  const current = `exists (
    select 1 from assistant_threads t
      join assistant_thread_messages m on m.user_id = t.user_id and m.seq = t.run_seq
     where t.user_id = ?1 and t.run_id = ?2 and m.status in ('delivered', 'working')
  )`;
  const statements = [];
  if (result.reply)
    statements.push(
      env.DB.prepare(
        `insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at)
         select ?1, coalesce(max(seq), 0) + 1, ?3, 'assistant', ?4, null, ?5, ?6
           from assistant_thread_messages where user_id = ?1 having ${current}`,
      ).bind(
        userId,
        runId,
        result.reply.id,
        result.reply.body,
        JSON.stringify(result.reply.meta),
        Date.now(),
      ),
    );
  if (result.draftJson !== undefined)
    statements.push(
      env.DB.prepare(
        `update assistant_threads
            set draft_json = ?3, updated_at = ?4
          where user_id = ?1 and run_id = ?2 and ${current}`,
      ).bind(userId, runId, result.draftJson, Date.now()),
    );
  const msgIdx = statements.length;
  statements.push(
    env.DB.prepare(
      `update assistant_thread_messages
          set status = ?3,
              meta_json = case when ?4 is null then json_remove(coalesce(meta_json, '{}'), '$.connectorResume')
                else json_set(json_remove(coalesce(meta_json, '{}'), '$.connectorResume'), '$.error', ?4) end
        where user_id = ?1
          and status in ('delivered', 'working')
          and seq = (select run_seq from assistant_threads where user_id = ?1 and run_id = ?2)`,
    ).bind(userId, runId, result.status, result.error ?? null),
    env.DB.prepare(
      `update assistant_threads
          set run_id = null, run_seq = null,
              run_started_at = null, steps_json = null, updated_at = ?3
        where user_id = ?1 and run_id = ?2`,
    ).bind(userId, runId, Date.now()),
  );
  const out = await env.DB.batch(statements);
  if (result.status === "answered") return out[msgIdx].meta.changes > 0;
  return out[msgIdx].meta.changes > 0 || out[out.length - 1].meta.changes > 0;
}

/** Stop: the running message and anything waiting behind it, returning the exact cleared runId. */
export async function stopRun(
  env: Env,
  userId: string,
): Promise<{ stopped: boolean; runId: string | null }> {
  const [prev, marked] = await env.DB.batch([
    env.DB.prepare(
      "select run_id from assistant_threads where user_id = ? and run_id is not null",
    ).bind(userId),
    env.DB.prepare(
      `update assistant_thread_messages set status = 'stopped'
        where user_id = ? and status in ('queued','delivered','working')`,
    ).bind(userId),
    env.DB.prepare(
      `update assistant_threads set run_id = null, run_seq = null,
         run_started_at = null, steps_json = null, updated_at = ?
       where user_id = ?`,
    ).bind(Date.now(), userId),
  ]);
  const runId =
    (prev.results?.[0] as { run_id?: string | null } | undefined)?.run_id ??
    null;
  return { stopped: marked.meta.changes > 0, runId };
}

/**
 * Atomically settles any run that outlived its deadline (either stuck in
 * `delivered` past `deliveredStaleMs` or stuck in `working` past `runStaleMs`)
 * and any orphaned `delivered`/`working` entry whose thread no longer points to it.
 * Checks status and age atomically in SQL so a `delivered -> working` transition
 * never loses its full working allowance.
 */
export async function expireStaleRun(
  env: Env,
  userId: string,
  opts?: {
    now?: number;
    runStaleMs?: number;
    deliveredStaleMs?: number;
    error?: string;
  },
): Promise<boolean> {
  const now = opts?.now ?? Date.now();
  const runStaleMs = opts?.runStaleMs ?? RUN_STALE_MS;
  const deliveredStaleMs = opts?.deliveredStaleMs ?? RUN_DELIVERED_STALE_MS;
  const deliveredCutoff = now - deliveredStaleMs;
  const workingCutoff = now - runStaleMs;
  const [preOrphans, clearedRun, expiredMsg] = await env.DB.batch([
    env.DB.prepare(
      `update assistant_thread_messages
          set status = 'failed',
              meta_json = json_set(coalesce(meta_json, '{}'), '$.error', ?2)
        where user_id = ?1
          and status in ('delivered', 'working')
          and not exists (
            select 1 from assistant_threads t
             where t.user_id = ?1 and t.run_id is not null and t.run_seq = assistant_thread_messages.seq
          )`,
    ).bind(userId, opts?.error ?? TURN_INTERRUPTED_ERROR),
    env.DB.prepare(
      `update assistant_threads
          set run_id = null, run_seq = null, run_started_at = null,
              steps_json = null, updated_at = ?4
        where user_id = ?1 and run_id is not null
          and (
            exists (
              select 1 from assistant_thread_messages m
               where m.user_id = ?1 and m.seq = assistant_threads.run_seq
                 and (
                   (m.status = 'delivered' and coalesce(assistant_threads.updated_at, assistant_threads.run_started_at, 0) <= ?2)
                   or (m.status = 'working' and coalesce(assistant_threads.updated_at, assistant_threads.run_started_at, 0) <= ?3)
                 )
            )
            or (
              not exists (
                select 1 from assistant_thread_messages m
                 where m.user_id = ?1 and m.seq = assistant_threads.run_seq
              )
              and coalesce(assistant_threads.run_started_at, 0) <= ?3
            )
          )`,
    ).bind(userId, deliveredCutoff, workingCutoff, now),
    env.DB.prepare(
      `update assistant_thread_messages
          set status = 'failed',
              meta_json = json_set(coalesce(meta_json, '{}'), '$.error', ?2)
        where user_id = ?1
          and status in ('delivered', 'working')
          and not exists (
            select 1 from assistant_threads t
             where t.user_id = ?1 and t.run_id is not null and t.run_seq = assistant_thread_messages.seq
          )`,
    ).bind(userId, opts?.error ?? TURN_TIMEOUT_ERROR),
  ]);
  return (
    preOrphans.meta.changes > 0 ||
    clearedRun.meta.changes > 0 ||
    expiredMsg.meta.changes > 0
  );
}

export async function eraseThread(
  env: Env,
  userId: string,
): Promise<{ runId: string | null }> {
  // Atomically capture any running runId, drop thread rows/links, and tombstone pictures
  // to 'deleting' with a fresh generation token. Never delete assistant_thread_pictures
  // rows here before R2 deletion succeeds.
  const token = `del:${newId()}`;
  const [prev] = await env.DB.batch([
    env.DB.prepare(
      "select run_id from assistant_threads where user_id = ? and run_id is not null",
    ).bind(userId),
    env.DB.prepare(
      "delete from assistant_thread_message_pictures where user_id = ?",
    ).bind(userId),
    env.DB.prepare(
      `update assistant_thread_pictures
          set status = 'deleting', entry_id = null, claim_token = ?2, claimed_at = null
        where user_id = ?1 and status <> 'deleting'`,
    ).bind(userId, token),
    env.DB.prepare("delete from assistant_thread_sends where user_id = ?").bind(
      userId,
    ),
    env.DB.prepare(
      "delete from assistant_thread_messages where user_id = ?",
    ).bind(userId),
    env.DB.prepare("delete from assistant_threads where user_id = ?").bind(
      userId,
    ),
  ]);
  const runId =
    (prev.results?.[0] as { run_id?: string | null } | undefined)?.run_id ??
    null;
  return { runId };
}

export async function setSummary(
  env: Env,
  userId: string,
  summary: string,
  from: number,
  last: { seq: number; id: string },
) {
  // The id proves these are still the entries summarized: after an erase the
  // same numbers belong to a new conversation.
  await env.DB.prepare(
    `update assistant_threads set summary = ?1, summary_through = ?2
      where user_id = ?3 and summary_through = ?4
        and exists (select 1 from assistant_thread_messages m
          where m.user_id = ?3 and m.seq = ?2 and m.id = ?5)`,
  )
    .bind(summary, last.seq, userId, from, last.id)
    .run();
}

export async function entryBySeq(env: Env, userId: string, seq: number) {
  return env.DB.prepare(
    `select id, seq, author, body, status, meta_json, created_at
       from assistant_thread_messages where user_id = ? and seq = ?`,
  )
    .bind(userId, seq)
    .first<EntryRow>();
}

export async function entriesBySeqs(
  env: Env,
  userId: string,
  seqs: readonly number[],
) {
  const unique = [...new Set(seqs)].filter((n) => Number.isSafeInteger(n));
  if (unique.length === 0) return [] as EntryRow[];
  const placeholders = unique.map(() => "?").join(", ");
  const { results } = await env.DB.prepare(
    `select id, seq, author, body, status, meta_json, created_at
       from assistant_thread_messages where user_id = ? and seq in (${placeholders})`,
  )
    .bind(userId, ...unique)
    .all<EntryRow>();
  return results;
}

export async function clearDraft(
  env: Env,
  userId: string,
  draftId?: string,
  draftRevision?: number,
) {
  const res = await env.DB.prepare(
    `update assistant_threads set draft_json = null
      where user_id = ?1
        and draft_json is not null
        and (?2 is null or json_extract(draft_json, '$.id') = ?2)
        and (?3 is null or json_extract(draft_json, '$.revision') = ?3)`,
  )
    .bind(userId, draftId ?? null, draftRevision ?? null)
    .run();
  return res.meta.changes > 0;
}

export async function markRead(env: Env, userId: string, seq: number) {
  await env.DB.prepare(
    "update assistant_threads set read_seq = max(read_seq, ?) where user_id = ?",
  )
    .bind(seq, userId)
    .run();
}

const D1_IN_CHUNK = 90;

export async function existingEntryIds(
  env: Env,
  userId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(ids)].filter(Boolean);
  if (unique.length === 0) return new Set();
  const out = new Set<string>();
  for (let i = 0; i < unique.length; i += D1_IN_CHUNK) {
    const chunk = unique.slice(i, i + D1_IN_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      `select id from assistant_thread_messages where user_id = ? and id in (${placeholders})`,
    )
      .bind(userId, ...chunk)
      .all<{ id: string }>();
    for (const r of results) out.add(r.id);
  }
  return out;
}

export async function setMeta(
  env: Env,
  userId: string,
  id: string,
  meta: EntryMeta,
) {
  await env.DB.prepare(
    "update assistant_thread_messages set meta_json = ? where user_id = ? and id = ?",
  )
    .bind(JSON.stringify(meta), userId, id)
    .run();
}

/** #6139: atomically updates approval entry metadata and queues a continuation turn. */
export async function queueApprovalResume(
  env: Env,
  userId: string,
  id: string,
  meta: EntryMeta,
) {
  const res = await env.DB.prepare(
    `update assistant_thread_messages
        set meta_json = ?1,
            status = 'queued'
      where user_id = ?2 and id = ?3 and author = 'assistant' and status is null`,
  )
    .bind(JSON.stringify(meta), userId, id)
    .run();
  return res.meta.changes > 0;
}

export async function settleSend(
  env: Env,
  userId: string,
  chainId: string,
  sent: { agent: string; state: string },
) {
  await env.DB.prepare(
    `update assistant_thread_sends
        set agent = ?1,
            state = case
              when answered_at is not null
                or state in ('delivered', 'refused', 'expired')
              then state
              else ?2
            end
      where user_id = ?3 and chain_id = ?4`,
  )
    .bind(sent.agent, sent.state, userId, chainId)
    .run();
}

export async function updateSendState(
  env: Env,
  userId: string,
  chainId: string,
  state: string,
) {
  await env.DB.prepare(
    `update assistant_thread_sends
        set state = ?1
      where user_id = ?2
        and chain_id = ?3
        and state not in ('delivered', 'refused', 'expired')
        and (answered_at is null or ?1 = 'delivered')`,
  )
    .bind(state, userId, chainId)
    .run();
}

export async function dropSend(env: Env, userId: string, chainId: string) {
  await env.DB.prepare(
    "delete from assistant_thread_sends where user_id = ? and chain_id = ?",
  )
    .bind(userId, chainId)
    .run();
}

export async function dropEntry(env: Env, userId: string, id: string) {
  await env.DB.prepare(
    "delete from assistant_thread_messages where user_id = ? and id = ?",
  )
    .bind(userId, id)
    .run();
}

/** The return address of one message passed to an agent. */
export async function recordSend(
  env: Env,
  userId: string,
  send: { chainId: string; messageSeq: number; agent: string; state: string },
) {
  await env.DB.prepare(
    `insert or ignore into assistant_thread_sends
       (user_id, chain_id, message_seq, agent, state, created_at)
     select ?1, ?2, ?3, ?4, ?5, ?6
      where exists (select 1 from assistant_thread_messages
        where user_id = ?1 and seq = ?3)`,
  )
    .bind(
      userId,
      send.chainId,
      send.messageSeq,
      send.agent,
      send.state,
      Date.now(),
    )
    .run();
}

export async function hasSendsForSeq(
  env: Env,
  userId: string,
  messageSeq: number,
): Promise<boolean> {
  return (
    (await env.DB.prepare(
      "select 1 as hit from assistant_thread_sends where user_id = ? and message_seq = ? limit 1",
    )
      .bind(userId, messageSeq)
      .first()) !== null
  );
}

export async function sends(env: Env, userId: string) {
  const { results } = await env.DB.prepare(
    `select chain_id, message_seq, agent, state, created_at, answered_at
       from assistant_thread_sends where user_id = ? order by created_at`,
  )
    .bind(userId)
    .all<{
      chain_id: string;
      message_seq: number;
      agent: string;
      state: string;
      created_at: number;
      answered_at: number | null;
    }>();
  return results;
}

/**
 * Files an agent's reply under the send it answers. Only an unanswered send of
 * this member to this agent counts, and only once.
 */
export async function takeReply(
  env: Env,
  userId: string,
  chainId: string,
  agent: string,
  reply: { id: string; body: string; pageId: string; namespace?: string },
) {
  const open = `exists (select 1 from assistant_thread_sends s
     where s.user_id = ?1 and s.chain_id = ?2 and lower(s.agent) = lower(?3) and s.answered_at is null)`;
  const [added] = await env.DB.batch([
    env.DB.prepare(
      `insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at)
       select ?1, coalesce(max(seq), 0) + 1, ?4, 'agent', ?5, null,
              case when ?8 is null then
                json_object(
                  'agent', ?3,
                  'pageId', ?7,
                  'replyTo', (
                    select s.message_seq from assistant_thread_sends s
                     where s.user_id = ?1 and s.chain_id = ?2 and lower(s.agent) = lower(?3) and s.answered_at is null
                     limit 1
                  )
                )
              else
                json_object(
                  'agent', ?3,
                  'agentNamespace', ?8,
                  'pageId', ?7,
                  'replyTo', (
                    select s.message_seq from assistant_thread_sends s
                     where s.user_id = ?1 and s.chain_id = ?2 and lower(s.agent) = lower(?3) and s.answered_at is null
                     limit 1
                  )
                )
              end,
              ?6
         from assistant_thread_messages where user_id = ?1 having ${open}`,
    ).bind(
      userId,
      chainId,
      agent,
      reply.id,
      reply.body,
      Date.now(),
      reply.pageId,
      reply.namespace ?? null,
    ),
    env.DB.prepare(
      `update assistant_thread_sends set answered_at = ?4, state = 'delivered'
        where user_id = ?1 and chain_id = ?2 and lower(agent) = lower(?3) and answered_at is null`,
    ).bind(userId, chainId, agent, Date.now()),
  ]);
  return added.meta.changes > 0;
}
