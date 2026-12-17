import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import {
  BATCH,
  isAllowanceError,
  MAX_CHARS,
  meaningIds,
  pauseRecall,
  RECALL_DOCUMENT_PREFIX,
  type Recall,
  RecallPaused,
  recallAccess,
} from "../services/user-word-recall.js";
import { sealedRaw } from "./sealed.js";

/**
 * Recall by meaning over private Memory notes (#4452). A note is one vector,
 * id `m:<artifactId>`, with metadata u (owner), a (note), s "page", t (the
 * note's updated_at) and v (its version). A write replaces the vector in
 * place, so there are no orphans of an older revision. Nothing here queues:
 * each cron tick checks a bounded window of notes (the newest, and a sweep
 * that walks all of them by id) against the index and embeds the ones that
 * are missing or changed. That covers new notes, edits, notes that existed
 * before recall was turned on, and an index that was recreated empty.
 * Access is never decided here: hits are re-read from D1 by the caller.
 */
export const MEMORY_VECTOR_PREFIX = "m:";
const CURSOR_KEY = "memory_embed_cursor";
const WINDOW = 16;
/** Vectorize getByIds takes at most 20 ids per call. */
const GET_BY_IDS_MAX = 20;

type Meta = { t?: unknown; v?: unknown };
type NoteRow = {
  id: string;
  userId: string;
  version: number;
  updatedAt: number;
  title: string;
  description: string;
  body: string;
};

const NOTE_SELECT = `select a.id as id, a.space_id as userId, a.current_version as version,
       a.updated_at as updatedAt, s.title as title,
       coalesce(s.description, '') as description, coalesce(s.body, '') as body
  from artifacts a
  join memory_meta mm on mm.artifact_id = a.id
  join artifact_search s on s.rowid = a.rowid
 where ${sealedRaw("a")}
   and a.deleted_at is null
   and (mm.expires_at is null or mm.expires_at > ?1)`;

export function noteText(n: {
  title: string;
  description: string;
  body: string;
}): string {
  const text = [n.title, n.description, n.body].filter(Boolean).join("\n");
  return RECALL_DOCUMENT_PREFIX + text.slice(0, MAX_CHARS);
}

const PRUNE_CURSOR_KEY = "memory_prune_cursor";

/**
 * Remove the vectors of notes that were deleted or have expired, in a bounded
 * id-ordered window with its own cursor. A note whose row is gone entirely
 * (an account purge) has no id to walk and is not reached here. Errors are
 * logged and never stop embedding.
 */
async function pruneDeadNotes(
  env: Env,
  index: NonNullable<Env["RECALL_INDEX"]>,
  now: number,
): Promise<void> {
  try {
    const cursor =
      (
        await env.DB.prepare("select value from settings where key=?")
          .bind(PRUNE_CURSOR_KEY)
          .first<{ value: string }>()
      )?.value ?? "";
    // page-read-ok: own-rows cron window over personal sealed memory notes, ids only, never returned to a caller
    const dead = await env.DB.prepare(
      `select a.id as id from artifacts a
         join memory_meta mm on mm.artifact_id = a.id
        where ${sealedRaw("a")}
          and (a.deleted_at is not null or (mm.expires_at is not null and mm.expires_at <= ?1))
          and a.id > ?2
        order by a.id limit ${WINDOW}`,
    )
      .bind(now, cursor)
      .all<{ id: string }>();
    const last = dead.results.at(-1);
    await env.DB.prepare(
      "insert into settings(key,value) values(?1,?2) on conflict(key) do update set value=excluded.value",
    )
      .bind(
        PRUNE_CURSOR_KEY,
        dead.results.length < WINDOW || !last ? "" : last.id,
      )
      .run();
    if (!dead.results.length) return;
    const ids = dead.results.map((r) => MEMORY_VECTOR_PREFIX + r.id);
    const present = (await index.getByIds(ids)).map((v) => v.id);
    if (present.length) await index.deleteByIds(present);
  } catch (e) {
    logWarn("memory_prune_failed", e);
  }
}

/**
 * Embed the notes in this tick's window that the index lacks or holds at an
 * older revision. Never throws; a quota or index write error pauses recall
 * until 00:00 UTC, as for recorded words.
 */
export async function embedMemoryPages(
  env: Env,
  now = Date.now(),
): Promise<void> {
  const recall = await recallAccess(env, now);
  if (recall.mode === "keyword") return;
  const { index } = recall;
  try {
    const cursor =
      (
        await env.DB.prepare("select value from settings where key=?")
          .bind(CURSOR_KEY)
          .first<{ value: string }>()
      )?.value ?? "";
    // page-read-ok: own-rows cron window over personal sealed memory notes, ids and text only, never returned to a caller
    const [recent, sweep] = await Promise.all([
      env.DB.prepare(
        `${NOTE_SELECT} order by a.updated_at desc limit ${WINDOW}`,
      )
        .bind(now)
        .all<NoteRow>(),
      env.DB.prepare(
        `${NOTE_SELECT} and a.id > ?2 order by a.id limit ${WINDOW}`,
      )
        .bind(now, cursor)
        .all<NoteRow>(),
    ]);
    const last = sweep.results.at(-1);
    await env.DB.prepare(
      "insert into settings(key,value) values(?1,?2) on conflict(key) do update set value=excluded.value",
    )
      .bind(CURSOR_KEY, sweep.results.length < WINDOW || !last ? "" : last.id)
      .run();
    await pruneDeadNotes(env, index, now);
    const notes = new Map<string, NoteRow>();
    for (const n of [...recent.results, ...sweep.results]) notes.set(n.id, n);
    if (!notes.size) return;
    const ids = [...notes.keys()].map((id) => MEMORY_VECTOR_PREFIX + id);
    const have = new Map<string, Meta>();
    for (let i = 0; i < ids.length; i += GET_BY_IDS_MAX) {
      const found = await index.getByIds(ids.slice(i, i + GET_BY_IDS_MAX));
      for (const v of found) have.set(v.id, (v.metadata ?? {}) as Meta);
    }
    const stale = [...notes.values()].filter((n) => {
      const m = have.get(MEMORY_VECTOR_PREFIX + n.id);
      return !m || m.t !== n.updatedAt || m.v !== n.version;
    });
    for (let i = 0; i < stale.length; i += BATCH) {
      if (recall.remaining <= 0) return;
      const group = stale.slice(i, i + Math.min(BATCH, recall.remaining));
      let vectors: number[][];
      try {
        vectors = await recall.embed(group.map(noteText));
      } catch (e) {
        if (e instanceof RecallPaused) return;
        if (isAllowanceError(e)) {
          await pauseRecall(env, now);
          logWarn("memory_embed_paused", e, { why: "allowance" });
          return;
        }
        logWarn("memory_embed_failed", e, { notes: group.length });
        continue;
      }
      try {
        await index.upsert(
          group.map((n, j) => ({
            id: MEMORY_VECTOR_PREFIX + n.id,
            values: vectors[j] as number[],
            metadata: {
              u: n.userId,
              a: n.id,
              t: n.updatedAt,
              s: "page",
              v: n.version,
            },
          })),
        );
      } catch (e) {
        await pauseRecall(env, now);
        logWarn("memory_embed_paused", e, { why: "index_write" });
        return;
      }
    }
  } catch (e) {
    logWarn("memory_embed_failed", e);
  }
}

/**
 * Note ids nearest to q among this user's notes, best first. Rejects on any AI
 * or index error or when the budget runs out; the caller falls back to
 * keywords and re-reads every id from D1 under the full guard.
 */
export async function memoryMeaningIds(
  recall: Recall,
  userId: string,
  text: string,
  queryVector?: Promise<number[]>,
): Promise<string[]> {
  const ids = await meaningIds(recall, userId, {
    text,
    source: "page",
    queryVector,
  });
  return ids
    .filter((id) => id.startsWith(MEMORY_VECTOR_PREFIX))
    .map((id) => id.slice(MEMORY_VECTOR_PREFIX.length));
}

const RECONCILE_KEY = "user_words_reconcile_at";
const RECONCILE_CURSOR_KEY = "user_words_reconcile_cursor";
const RECONCILE_EVERY_MS = 60 * 60 * 1000;
const RECONCILE_BATCH = 200;
/** After a detected reset every entry is queued again, in bigger steps. */
const RESET_BATCH = 2000;
const SAMPLE = 20;
const RESET_KEY = "user_words_reset_pending";

async function setSetting(env: Env, key: string, value: string) {
  await env.DB.prepare(
    "insert into settings(key,value) values(?1,?2) on conflict(key) do update set value=excluded.value",
  )
    .bind(key, value)
    .run();
}

/**
 * Is the index missing the vectors D1 says it holds? Samples the oldest
 * recorded vector ids (settled, so index lag cannot fool it) and asks the
 * index for them by id. None back means the index was recreated; the total
 * vector count is not used because memory notes and new words refill an
 * empty index before any hourly check runs. Runs on every tick.
 */
async function indexLostRecords(
  env: Env,
  index: NonNullable<Env["RECALL_INDEX"]>,
): Promise<boolean> {
  const sample = await env.DB.prepare(
    `select vector_id from user_word_vectors order by rowid limit ${SAMPLE}`,
  ).all<{ vector_id: string }>();
  if (!sample.results.length) return false;
  const found = await index.getByIds(sample.results.map((r) => r.vector_id));
  return found.length === 0;
}

/**
 * Self-heal (#4452). Two ways an entry can be left without a usable vector
 * although the queue is empty: its row was dropped after MAX_ATTEMPTS
 * failures (say a day of index errors), or the index was deleted and
 * recreated empty while user_word_vectors still says every entry is embedded.
 * The second is checked on every tick (a sample of known ids, see
 * indexLostRecords), and drops the vector records so every entry re-embeds.
 * The first is requeued at most once an hour, walking user_words by id with a
 * cursor so rows that always fail cannot starve the rest, and skipping rows
 * already queued. After a reset the walk takes bigger steps until it wraps.
 * Never throws.
 */
export async function reconcileUserWords(
  env: Env,
  now = Date.now(),
): Promise<void> {
  const recall = await recallAccess(env, now);
  if (recall.mode === "keyword") return;
  const { index } = recall;
  try {
    if (await indexLostRecords(env, index)) {
      const recorded = await env.DB.prepare(
        "select count(*) as n from user_word_vectors",
      ).first<{ n: number }>();
      logWarn("user_words_index_empty", undefined, { recorded: recorded?.n });
      await env.DB.batch([
        env.DB.prepare(
          "insert or ignore into user_word_vector_deletes(vector_id) select vector_id from user_word_vectors",
        ),
        env.DB.prepare("delete from user_word_vectors"),
        env.DB.prepare(
          "insert into settings(key,value) values(?1,'1') on conflict(key) do update set value='1'",
        ).bind(RESET_KEY),
        env.DB.prepare(
          "insert into settings(key,value) values(?1,'0') on conflict(key) do update set value='0'",
        ).bind(RECONCILE_CURSOR_KEY),
      ]);
    }
    const get = async (key: string) =>
      (
        await env.DB.prepare("select value from settings where key=?")
          .bind(key)
          .first<{ value: string }>()
      )?.value;
    const resetting = (await get(RESET_KEY)) === "1";
    const last = await get(RECONCILE_KEY);
    if (!resetting && last && now - Number(last) < RECONCILE_EVERY_MS) return;
    await setSetting(env, RECONCILE_KEY, String(now));
    const cursor = Number((await get(RECONCILE_CURSOR_KEY)) ?? "0") || 0;
    const size = resetting ? RESET_BATCH : RECONCILE_BATCH;
    const pending = `from user_words w
        where w.guest_text is not null and w.id > ?1
          and not exists (select 1 from user_word_vectors v where v.artifact_id=w.artifact_id and v.comment_id=w.comment_id and v.user_id=w.user_id and v.kind=w.kind)
          and not exists (select 1 from user_words_embed_queue q where q.artifact_id=w.artifact_id and q.comment_id=w.comment_id and q.user_id=w.user_id and q.kind=w.kind)`;
    const ids = await env.DB.prepare(
      `select w.id as id ${pending} order by w.id limit ${size}`,
    )
      .bind(cursor)
      .all<{ id: number }>();
    const top = ids.results.at(-1)?.id;
    if (top !== undefined)
      await env.DB.prepare(
        `insert or ignore into user_words_embed_queue(artifact_id, comment_id, user_id, kind)
         select w.artifact_id, w.comment_id, w.user_id, w.kind ${pending} and w.id <= ?2`,
      )
        .bind(cursor, top)
        .run();
    const missing = ids;
    const wrapped = missing.results.length < size;
    await setSetting(
      env,
      RECONCILE_CURSOR_KEY,
      wrapped ? "0" : String(missing.results.at(-1)?.id ?? 0),
    );
    if (wrapped && resetting) await setSetting(env, RESET_KEY, "0");
  } catch (e) {
    logWarn("user_words_reconcile_failed", e);
  }
}
