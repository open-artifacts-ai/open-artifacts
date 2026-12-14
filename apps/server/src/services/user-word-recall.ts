import type { Env } from "../env.js";
import { logWarn } from "../log.js";

/**
 * Recall by meaning over a user's recorded words (list_user_decisions with q).
 * This module owns the model, its settings, the metadata index list and the
 * queue drain. The authorized search lives in page-reads/decisions.ts.
 *
 * Request and response shape (Cloudflare Workers AI model page and changelog,
 * 2026-11-12, checked 2026-12-04): env.AI.run(model, { input: string[],
 * dimensions }) returns { data: [{ embedding: number[] }, ...] } in input
 * order. The installed @cloudflare/workers-types has no entry for this model,
 * so the call is typed here. Dimensions 128, 256 or 512 truncate the 768
 * default; queries and documents must use one size. Daily allowance error:
 * Workers AI 3036, HTTP 429 "Account limited"; limits reset at 00:00 UTC.
 */
export const RECALL_MODEL = "@cf/google/embeddinggemma-2";
export const RECALL_DIMENSIONS = 256;
export const RECALL_METRIC = "cosine";
/** The model asks for these task prefixes on queries and on documents. */
export const RECALL_QUERY_PREFIX = "task: search result | query: ";
export const RECALL_DOCUMENT_PREFIX = "title: none | text: ";
/**
 * The filterable metadata of every vector. The index needs these created
 * before the first vector is written; setup reads this list.
 *   u: the user id, a: the artifact id, t: the entry time in epoch ms,
 *   s: the source, "word" now ("page" is reserved for memory pages),
 *   fa: the asking agent as members see it (user_words.filter_agent),
 *   ga: the asking agent as guests see it (user_words.guest_agent).
 * An indexed string filters on its first 64 bytes only and an agent name can
 * be longer, so fa and ga hold agentKey(name), a fixed-length hash.
 */
export const RECALL_METADATA_INDEXES = [
  { propertyName: "u", type: "string" },
  { propertyName: "a", type: "string" },
  { propertyName: "t", type: "number" },
  { propertyName: "s", type: "string" },
  { propertyName: "fa", type: "string" },
  { propertyName: "ga", type: "string" },
] as const;

/** What fa and ga hold for a row with no asking agent. Never a hash value. */
export const RECALL_NO_AGENT = "none";

/** A fixed-length key for an agent name: the first 32 hex of its SHA-256. */
export async function agentKey(name: string | null): Promise<string> {
  if (!name) return RECALL_NO_AGENT;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name)),
  );
  return Array.from(digest.slice(0, 16), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** Settings row: epoch ms until which embedding and recall queries are paused. */
export const RECALL_PAUSE_KEY = "user_words_embed_paused_until";
/** The meaning list gets about this long before the keyword list stands alone. */
export const RECALL_BUDGET_MS = 1500;
export const RECALL_TOP_K = 100;
// #4726, 256d EmbeddingGemma 2 replay: unrelated questions reached
// 0.7544. At 0.76, 30/35 targets cleared the cutoff and fusion found
// 32/35 in the top ten. Memory searches retain their existing threshold.
export const RECALL_MIN_SCORE = 0.76;
const MEMORY_MIN_SCORE = 0.7;
// The model's 8,192-token window may be shared by a whole batch, so keep each
// batch well under it (16 x 1,600 chars is about 6,400 tokens).
export const BATCH = 16;
const BATCHES_PER_TICK = 4;
export const MAX_CHARS = 1600;

type Embedder = {
  run(
    model: string,
    input: { input: string[]; dimensions: number },
  ): Promise<unknown>;
};

/** True when both bindings exist (paused or not). */
export function recallBound(env: Env): boolean {
  return !!env.AI && !!env.RECALL_INDEX;
}

export async function recallPausedUntil(
  env: Env,
  now = Date.now(),
): Promise<number | null> {
  const row = await env.DB.prepare("select value from settings where key=?")
    .bind(RECALL_PAUSE_KEY)
    .first<{ value: string }>();
  const until = row ? Number(row.value) : 0;
  return until > now ? until : null;
}

/** "hybrid" when the bindings are present and recall is not paused. Never throws. */
export async function recallMode(
  env: Env,
  now = Date.now(),
): Promise<"hybrid" | "keyword"> {
  if (!recallBound(env)) return "keyword";
  try {
    return (await recallPausedUntil(env, now)) === null ? "hybrid" : "keyword";
  } catch {
    return "keyword";
  }
}

function nextMidnightUtc(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

export async function pauseRecall(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    "insert into settings(key,value) values(?1,?2) on conflict(key) do update set value=excluded.value",
  )
    .bind(RECALL_PAUSE_KEY, String(nextMidnightUtc(now)))
    .run();
}

/** The daily allowance error: Workers AI 3036 / HTTP 429 "Account limited". */
export function isAllowanceError(e: unknown): boolean {
  const o = (e ?? {}) as {
    code?: unknown;
    status?: unknown;
    message?: unknown;
  };
  const message = typeof o.message === "string" ? o.message : String(e);
  return (
    Number(o.code) === 3036 ||
    /\b3036\b|account limited/i.test(message) ||
    (Number(o.status) === 429 && /allocation|neurons/i.test(message))
  );
}

export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  const ai = env.AI as unknown as Embedder | undefined;
  if (!ai) throw new Error("recall_unbound");
  const out = (await ai.run(RECALL_MODEL, {
    input: texts,
    dimensions: RECALL_DIMENSIONS,
  })) as { data?: { embedding?: unknown }[] } | null;
  const vectors = (out?.data ?? []).map((d) => d.embedding);
  if (
    vectors.length !== texts.length ||
    !vectors.every((v) => Array.isArray(v) && v.length === RECALL_DIMENSIONS)
  )
    throw new Error("recall_bad_embedding");
  return vectors as number[][];
}

export function documentText(
  guestQuestion: string | null,
  optionLabel: string | null,
  guestText: string | null,
): string {
  const body = [guestQuestion, optionLabel, guestText]
    .filter((part): part is string => !!part)
    .join("\n");
  return RECALL_DOCUMENT_PREFIX + body.slice(0, MAX_CHARS);
}

/**
 * The revision of an entry: every input of its vector that can change on its
 * own, namely the content version (at) and both asking agents. D1 computes
 * the same string from the live row (REVISION_SQL), so a write is applied only
 * while the revision it embedded is still the current one. NUL-free
 * separators: char(31) between parts, char(30) for no agent.
 */
export function revision(
  at: string,
  filterAgent: string | null,
  guestAgent: string | null,
): string {
  return `${at}\u001f${filterAgent ?? "\u001e"}\u001f${guestAgent ?? "\u001e"}`;
}
/** revision() over the columns of a user_words row aliased `t`. */
export const revisionSql = (t: string) =>
  `(${t}.at||char(31)||coalesce(${t}.filter_agent,char(30))||char(31)||coalesce(${t}.guest_agent,char(30)))`;

/**
 * A vector id is at most 64 bytes: "w:" plus 43 base64url characters. It
 * depends on the entry revision, so two drains of different revisions of one
 * entry (a new text, or only a new asking agent) write different vectors and
 * cannot overwrite each other.
 */
export async function vectorId(
  artifactId: string,
  commentId: string,
  userId: string,
  kind: string,
  rev: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify([artifactId, commentId, userId, kind, rev]),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let bin = "";
  for (const b of digest) bin += String.fromCharCode(b);
  return `w:${btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

type QueueRow = {
  artifact_id: string;
  comment_id: string;
  user_id: string;
  kind: string;
  attempts: number;
  at: string | null;
  rev: string | null;
  guest_question: string | null;
  guest_option_label: string | null;
  guest_text: string | null;
  filter_agent: string | null;
  guest_agent: string | null;
  vector_id: string | null;
  vrev: string | null;
  vfa: string | null;
  vga: string | null;
};

const KEY_JOIN = (t: string) =>
  `${t}.artifact_id=q.artifact_id and ${t}.comment_id=q.comment_id and ${t}.user_id=q.user_id and ${t}.kind=q.kind`;

/** A queue row that fails this many ticks in a row is dropped with a warning. */
const MAX_ATTEMPTS = 3;

class Paused extends Error {}

/**
 * Embed rows in one request. When a batch fails for a reason other than the
 * daily allowance, retry one row at a time so a single bad text cannot block
 * the rest. Rows that fail alone come back in `failed`.
 */
async function embedRows(
  env: Env,
  rows: QueueRow[],
  now: number,
): Promise<{ vectors: Map<QueueRow, number[]>; failed: QueueRow[] }> {
  const text = (r: QueueRow) =>
    documentText(r.guest_question, r.guest_option_label, r.guest_text);
  const vectors = new Map<QueueRow, number[]>();
  const failed: QueueRow[] = [];
  const attempt = async (group: QueueRow[]) => {
    try {
      const out = await embed(env, group.map(text));
      for (const [i, r] of group.entries()) vectors.set(r, out[i] as number[]);
      return true;
    } catch (e) {
      if (isAllowanceError(e)) {
        await pauseRecall(env, now);
        logWarn("user_words_embed_paused", e, { why: "allowance" });
        throw new Paused();
      }
      logWarn("user_words_embed_failed", e, { rows: group.length });
      return false;
    }
  };
  if (await attempt(rows)) return { vectors, failed };
  if (rows.length === 1) return { vectors, failed: [...rows] };
  for (const r of rows) if (!(await attempt([r]))) failed.push(r);
  return { vectors, failed };
}

/** Pending deletes handled per call, so a long backlog cannot stall a tick. */
const DELETE_BATCH = 100;

/**
 * Vector ids waiting to be removed from the index. A drain records an id here
 * in D1 in the same batch that decides it is an orphan, then deletes it from
 * the index; a failed index call leaves the row, and the next tick retries.
 * An id the vectors table points at again is never deleted. Never throws.
 */
async function flushDeletes(
  env: Env,
  index: NonNullable<Env["RECALL_INDEX"]>,
  limit = DELETE_BATCH,
): Promise<void> {
  try {
    await env.DB.prepare(
      "delete from user_word_vector_deletes where vector_id in (select vector_id from user_word_vectors)",
    ).run();
    const { results } = await env.DB.prepare(
      `select vector_id from user_word_vector_deletes order by vector_id limit ${limit}`,
    ).all<{ vector_id: string }>();
    if (!results.length) return;
    const ids = results.map((r) => r.vector_id);
    await index.deleteByIds(ids);
    await env.DB.batch(
      ids.map((id) =>
        env.DB.prepare(
          "delete from user_word_vector_deletes where vector_id=?",
        ).bind(id),
      ),
    );
  } catch (e) {
    logWarn("user_words_vector_delete_failed", e);
  }
}

/**
 * The queue is filled by triggers on user_words (insert and delete, so a
 * rewrite, an edit, a deletion and an FK cascade all land here). Each tick
 * deletes the vectors of gone rows first, then embeds the guest-masked text
 * (question, option label, reason or own words) of changed rows, and skips
 * rows whose stored vector is for the current user_words.at. A quota or
 * index write error pauses until the next 00:00 UTC. A row whose text fails
 * on its own is retried on later ticks and dropped after MAX_ATTEMPTS, so
 * one bad row cannot block the queue. Never throws.
 */
export async function embedUserWords(
  env: Env,
  now = Date.now(),
  boundedMaintenance = false,
): Promise<void> {
  if (!recallBound(env)) return;
  const index = env.RECALL_INDEX;
  if (!index) return;
  const batch = boundedMaintenance ? 4 : BATCH;
  const batches = boundedMaintenance ? 1 : BATCHES_PER_TICK;
  const deletes = boundedMaintenance ? 4 : DELETE_BATCH;
  try {
    if ((await recallPausedUntil(env, now)) !== null) return;
    await flushDeletes(env, index, deletes);
    for (let n = 0; n < batches; n++) {
      const { results } = await env.DB.prepare(
        `select q.artifact_id, q.comment_id, q.user_id, q.kind, q.attempts, w.at, ${revisionSql("w")} as rev,
          w.guest_question, w.guest_option_label, w.guest_text, w.filter_agent, w.guest_agent, v.vector_id, v.rev as vrev, v.fa as vfa, v.ga as vga
         from user_words_embed_queue q
         left join user_words w on ${KEY_JOIN("w")}
         left join user_word_vectors v on ${KEY_JOIN("v")}
         order by q.attempts, q.artifact_id, q.comment_id, q.user_id, q.kind
         limit ${batch}`,
      ).all<QueueRow>();
      if (!results.length) return;
      const gone = results.filter((r) => r.at === null && r.vector_id);
      if (gone.length) {
        await env.DB.batch(
          gone.flatMap((r) => [
            env.DB.prepare(
              "insert or ignore into user_word_vector_deletes(vector_id) values(?)",
            ).bind(r.vector_id),
            env.DB.prepare(
              "delete from user_word_vectors where vector_id=?",
            ).bind(r.vector_id),
          ]),
        );
        await flushDeletes(env, index, deletes);
      }
      // A vector is current when its version and both agent keys match.
      const keys = new Map<QueueRow, { fa: string; ga: string }>();
      await Promise.all(
        results
          .filter((r) => r.at !== null && r.guest_text !== null)
          .map(async (r) =>
            keys.set(r, {
              fa: await agentKey(r.filter_agent),
              ga: await agentKey(r.guest_agent),
            }),
          ),
      );
      const stale = results.filter((r) => {
        const k = keys.get(r);
        return !!k && (r.vrev !== r.rev || r.vfa !== k.fa || r.vga !== k.ga);
      });
      let failed: QueueRow[] = [];
      if (stale.length) {
        let embedded: Awaited<ReturnType<typeof embedRows>>;
        try {
          embedded = await embedRows(env, stale, now);
        } catch (e) {
          if (e instanceof Paused) return;
          throw e;
        }
        failed = embedded.failed;
        const ok = stale.filter((r) => embedded.vectors.has(r));
        if (ok.length) {
          const ids = await Promise.all(
            ok.map((r) =>
              vectorId(
                r.artifact_id,
                r.comment_id,
                r.user_id,
                r.kind,
                r.rev as string,
              ),
            ),
          );
          const fa = ok.map((r) => (keys.get(r) as { fa: string }).fa);
          const ga = ok.map((r) => (keys.get(r) as { ga: string }).ga);
          try {
            await index.upsert(
              ok.map((r, i) => ({
                id: ids[i] as string,
                values: embedded.vectors.get(r) as number[],
                metadata: {
                  u: r.user_id,
                  a: r.artifact_id,
                  t: Date.parse(r.at as string),
                  s: "word",
                  fa: fa[i] as string,
                  ga: ga[i] as string,
                },
              })),
            );
          } catch (e) {
            await pauseRecall(env, now);
            logWarn("user_words_embed_paused", e, { why: "index_write" });
            return;
          }
          // One row per key holds the current vector id, and only a live
          // entry at this revision may take it: the row must still exist in
          // user_words with this at and these agents. A drain of an older
          // revision never replaces a newer one, even at the same at. In one batch, every id that turns out to be
          // an orphan is recorded for deletion: the vector this one replaces
          // (when it wins) and this one (when it loses or the entry is gone).
          const keyOf = (r: QueueRow) =>
            [r.artifact_id, r.comment_id, r.user_id, r.kind] as const;
          const LIVE = `exists (select 1 from user_words w where w.artifact_id=?2 and w.comment_id=?3 and w.user_id=?4 and w.kind=?5 and ${revisionSql("w")}=?10)`;
          await env.DB.batch(
            ok.flatMap((r, i) => [
              env.DB.prepare(
                `insert or ignore into user_word_vector_deletes(vector_id)
                 select v.vector_id from user_word_vectors v
                 where v.artifact_id=?2 and v.comment_id=?3 and v.user_id=?4 and v.kind=?5
                 and v.vector_id<>?1 and v.at<=?6 and ${LIVE}`,
              ).bind(ids[i], ...keyOf(r), r.at, null, null, null, r.rev),
              env.DB.prepare(
                `insert into user_word_vectors(vector_id,artifact_id,comment_id,user_id,kind,at,model,fa,ga,rev)
                 select ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10
                 where ${LIVE}
                 on conflict(artifact_id,comment_id,user_id,kind) do update
                 set vector_id=excluded.vector_id, at=excluded.at, rev=excluded.rev, model=excluded.model, fa=excluded.fa, ga=excluded.ga
                 where excluded.at >= user_word_vectors.at`,
              ).bind(
                ids[i],
                ...keyOf(r),
                r.at,
                RECALL_MODEL,
                fa[i],
                ga[i],
                r.rev,
              ),
              env.DB.prepare(
                `insert or ignore into user_word_vector_deletes(vector_id)
                 select ?1 where not exists (select 1 from user_word_vectors where vector_id=?1)`,
              ).bind(ids[i]),
            ]),
          );
          await flushDeletes(env, index, deletes);
        }
      }
      const park = failed.filter((r) => r.attempts + 1 >= MAX_ATTEMPTS);
      for (const r of park)
        logWarn("user_words_embed_dropped", undefined, {
          artifactId: r.artifact_id,
          commentId: r.comment_id,
          kind: r.kind,
          attempts: r.attempts + 1,
        });
      const retry = failed.filter((r) => !park.includes(r));
      await env.DB.batch([
        // Leave a row queued when it changed while we worked: the current
        // revision must still be the one we handled (empty when the entry is
        // gone).
        ...results
          .filter((r) => !retry.includes(r))
          .map((r) =>
            env.DB.prepare(
              `delete from user_words_embed_queue
               where artifact_id=?1 and comment_id=?2 and user_id=?3 and kind=?4
               and coalesce((select ${revisionSql("w")} from user_words w where w.artifact_id=?1 and w.comment_id=?2 and w.user_id=?3 and w.kind=?4),'')=?5`,
            ).bind(r.artifact_id, r.comment_id, r.user_id, r.kind, r.rev ?? ""),
          ),
        ...retry.map((r) =>
          env.DB.prepare(
            "update user_words_embed_queue set attempts=attempts+1 where artifact_id=?1 and comment_id=?2 and user_id=?3 and kind=?4",
          ).bind(r.artifact_id, r.comment_id, r.user_id, r.kind),
        ),
      ]);
      if (results.length < batch) return;
    }
  } catch (e) {
    logWarn("user_words_embed_failed", e);
  }
}

/** The query text as one vector. */
export async function embedQuery(env: Env, text: string): Promise<number[]> {
  const [vector] = await embed(env, [
    RECALL_QUERY_PREFIX + text.slice(0, MAX_CHARS),
  ]);
  return vector as number[];
}

/** Nearest IDs, best first. D1 still checks access and revision. */
export async function meaningIds(
  env: Env,
  userId: string,
  q: {
    text: string;
    minScore?: number;
    artifactId?: string;
    sinceMs?: number;
    beforeMs?: number;
    /** The agent filter, applied before the nearest-100 cut. */
    agent?: string;
    guest?: boolean;
    /** What to search: recorded words (default) or memory pages (#4452). */
    source?: "word" | "page";
    /** The query already embedded (embedQuery), so one search embeds once. */
    queryVector?: Promise<number[]>;
  },
): Promise<string[]> {
  const index = env.RECALL_INDEX;
  if (!index) throw new Error("recall_unbound");
  const filter: Record<string, unknown> = {
    u: userId,
    s: q.source ?? "word",
  };
  if (q.artifactId) filter.a = q.artifactId;
  if (q.agent) filter[q.guest ? "ga" : "fa"] = await agentKey(q.agent);
  if (q.sinceMs !== undefined || q.beforeMs !== undefined)
    filter.t = {
      ...(q.sinceMs !== undefined ? { $gte: q.sinceMs } : {}),
      ...(q.beforeMs !== undefined ? { $lt: q.beforeMs } : {}),
    };
  const run = async () => {
    const vector = await (q.queryVector ?? embedQuery(env, q.text));
    const found = await index.query(vector, {
      topK: RECALL_TOP_K,
      returnMetadata: "none",
      filter: filter as VectorizeVectorMetadataFilter,
    });
    return found.matches
      .filter((m) => m.score >= (q.minScore ?? MEMORY_MIN_SCORE))
      .map((m) => m.id);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("recall_timeout")),
      RECALL_BUDGET_MS,
    );
  });
  try {
    return await Promise.race([run(), budget]);
  } finally {
    clearTimeout(timer);
  }
}

type Ranked = {
  at: string;
  artifactId: string;
  commentId: string;
  kind: string;
};
const hitKey = (h: Ranked) => `${h.artifactId}|${h.commentId}|${h.kind}`;

/**
 * Reciprocal rank fusion: score = sum of 1 / (k + rank) over the lists an
 * item is in (rank from 1). Ties go newest first, then artifact, comment and
 * kind descending, so the order is stable. With a ten-result target,
 * k=10 keeps agreement near the top valuable without letting two low
 * ranks beat a first-place result in one list (#4726).
 */
export function fuseRanks<T extends Ranked>(lists: T[][], k = 10): T[] {
  const score = new Map<string, { item: T; score: number }>();
  for (const list of lists)
    list.forEach((item, index) => {
      const key = hitKey(item);
      const entry = score.get(key) ?? { item, score: 0 };
      entry.score += 1 / (k + index + 1);
      score.set(key, entry);
    });
  const cmp = (a: string, b: string) => (a === b ? 0 : a < b ? 1 : -1);
  return [...score.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        cmp(a.item.at, b.item.at) ||
        cmp(a.item.artifactId, b.item.artifactId) ||
        cmp(a.item.commentId, b.item.commentId) ||
        cmp(a.item.kind, b.item.kind),
    )
    .map((e) => e.item);
}
