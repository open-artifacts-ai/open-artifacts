import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import {
  BATCH,
  embed,
  isAllowanceError,
  MAX_CHARS,
  meaningIds,
  pauseRecall,
  RECALL_DOCUMENT_PREFIX,
  recallBound,
  recallPausedUntil,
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

/**
 * Embed the notes in this tick's window that the index lacks or holds at an
 * older revision. Never throws; a quota or index write error pauses recall
 * until 00:00 UTC, as for recorded words.
 */
export async function embedMemoryPages(
  env: Env,
  now = Date.now(),
): Promise<void> {
  if (!recallBound(env)) return;
  const index = env.RECALL_INDEX;
  if (!index) return;
  try {
    if ((await recallPausedUntil(env, now)) !== null) return;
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
      const group = stale.slice(i, i + BATCH);
      let vectors: number[][];
      try {
        vectors = await embed(env, group.map(noteText));
      } catch (e) {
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
  env: Env,
  userId: string,
  text: string,
): Promise<string[]> {
  const ids = await meaningIds(env, userId, { text, source: "page" });
  return ids
    .filter((id) => id.startsWith(MEMORY_VECTOR_PREFIX))
    .map((id) => id.slice(MEMORY_VECTOR_PREFIX.length));
}

const RECONCILE_KEY = "user_words_reconcile_at";
const RECONCILE_EVERY_MS = 60 * 60 * 1000;
const RECONCILE_BATCH = 200;

/**
 * Self-heal (#4452), at most once an hour. Two ways an entry can be left
 * without a usable vector although the queue is empty: its row was dropped
 * after MAX_ATTEMPTS failures (say a day of index errors), or the index was
 * deleted and recreated empty while user_word_vectors still says every entry
 * is embedded. Both are queued again here, so an install backfills itself
 * with no admin step. An empty index (no vectors at all) drops the vector
 * records first, so every entry re-embeds. Never throws.
 */
export async function reconcileUserWords(
  env: Env,
  now = Date.now(),
): Promise<void> {
  if (!recallBound(env)) return;
  const index = env.RECALL_INDEX;
  if (!index) return;
  try {
    if ((await recallPausedUntil(env, now)) !== null) return;
    const row = await env.DB.prepare("select value from settings where key=?")
      .bind(RECONCILE_KEY)
      .first<{ value: string }>();
    if (row && now - Number(row.value) < RECONCILE_EVERY_MS) return;
    await env.DB.prepare(
      "insert into settings(key,value) values(?1,?2) on conflict(key) do update set value=excluded.value",
    )
      .bind(RECONCILE_KEY, String(now))
      .run();
    const recorded = await env.DB.prepare(
      "select count(*) as n from user_word_vectors",
    ).first<{ n: number }>();
    if ((recorded?.n ?? 0) > 0) {
      const info = await index.describe();
      const count =
        (info as { vectorCount?: number; vectorsCount?: number }).vectorCount ??
        (info as { vectorsCount?: number }).vectorsCount;
      if (count === 0) {
        logWarn("user_words_index_empty", undefined, { recorded: recorded?.n });
        await env.DB.batch([
          env.DB.prepare(
            "insert or ignore into user_word_vector_deletes(vector_id) select vector_id from user_word_vectors",
          ),
          env.DB.prepare("delete from user_word_vectors"),
        ]);
      }
    }
    await env.DB.prepare(
      `insert or ignore into user_words_embed_queue(artifact_id, comment_id, user_id, kind)
       select w.artifact_id, w.comment_id, w.user_id, w.kind from user_words w
        where w.guest_text is not null
          and not exists (select 1 from user_word_vectors v where v.artifact_id=w.artifact_id and v.comment_id=w.comment_id and v.user_id=w.user_id and v.kind=w.kind)
        limit ${RECONCILE_BATCH}`,
    ).run();
  } catch (e) {
    logWarn("user_words_reconcile_failed", e);
  }
}
