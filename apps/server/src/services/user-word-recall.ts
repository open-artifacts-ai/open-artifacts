import type { Env } from "../env.js";
import { logWarn } from "../log.js";

/**
 * Recall by meaning over a user's recorded words (list_user_decisions with q).
 * This module owns the model, its settings, the metadata index list and the
 * queue drain. The ranking lives in user-words.ts.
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
 *   s: the source, "word" now ("page" is reserved for memory pages).
 */
export const RECALL_METADATA_INDEXES = [
  { propertyName: "u", type: "string" },
  { propertyName: "a", type: "string" },
  { propertyName: "t", type: "number" },
  { propertyName: "s", type: "string" },
] as const;

/** Settings row: epoch ms until which embedding and recall queries are paused. */
export const RECALL_PAUSE_KEY = "user_words_embed_paused_until";
/** The meaning list gets about this long before the keyword list stands alone. */
export const RECALL_BUDGET_MS = 1500;
export const RECALL_TOP_K = 100;
const BATCH = 32;
const BATCHES_PER_TICK = 3;
const MAX_CHARS = 2000;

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

async function embed(env: Env, texts: string[]): Promise<number[][]> {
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
  guestText: string,
): string {
  const body = guestQuestion ? `${guestQuestion}\n${guestText}` : guestText;
  return RECALL_DOCUMENT_PREFIX + body.slice(0, MAX_CHARS);
}

/** A vector id is at most 64 bytes: "w:" plus 43 base64url characters. */
export async function vectorId(
  artifactId: string,
  commentId: string,
  userId: string,
  kind: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify([artifactId, commentId, userId, kind]),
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
  at: string | null;
  guest_question: string | null;
  guest_text: string | null;
  vector_id: string | null;
  vat: string | null;
};

const KEY_JOIN = (t: string) =>
  `${t}.artifact_id=q.artifact_id and ${t}.comment_id=q.comment_id and ${t}.user_id=q.user_id and ${t}.kind=q.kind`;

/**
 * The queue is filled by triggers on user_words (insert and delete, so a
 * rewrite, an edit, a deletion and an FK cascade all land here). Each tick
 * embeds the guest-masked text of changed rows, deletes the vectors of gone
 * ones, and skips rows whose stored vector is for the current user_words.at.
 * A quota or index write error pauses until the next 00:00 UTC; any other
 * error leaves the rows for the next tick. Never throws.
 */
export async function embedUserWords(
  env: Env,
  now = Date.now(),
): Promise<void> {
  if (!recallBound(env)) return;
  const index = env.RECALL_INDEX;
  if (!index) return;
  try {
    if ((await recallPausedUntil(env, now)) !== null) return;
    for (let n = 0; n < BATCHES_PER_TICK; n++) {
      const { results } = await env.DB.prepare(
        `select q.artifact_id, q.comment_id, q.user_id, q.kind, w.at,
          w.guest_question, w.guest_text, v.vector_id, v.at as vat
         from user_words_embed_queue q
         left join user_words w on ${KEY_JOIN("w")}
         left join user_word_vectors v on ${KEY_JOIN("v")}
         limit ${BATCH}`,
      ).all<QueueRow>();
      if (!results.length) return;
      const stale = results.filter(
        (r) => r.at !== null && r.guest_text !== null && r.vat !== r.at,
      );
      const gone = results.filter((r) => r.at === null && r.vector_id);
      if (stale.length) {
        let vectors: number[][];
        try {
          vectors = await embed(
            env,
            stale.map((r) =>
              documentText(r.guest_question, r.guest_text ?? ""),
            ),
          );
        } catch (e) {
          if (isAllowanceError(e)) {
            await pauseRecall(env, now);
            logWarn("user_words_embed_paused", e, { why: "allowance" });
          } else logWarn("user_words_embed_failed", e);
          return;
        }
        const ids = await Promise.all(
          stale.map((r) =>
            vectorId(r.artifact_id, r.comment_id, r.user_id, r.kind),
          ),
        );
        try {
          await index.upsert(
            stale.map((r, i) => ({
              id: ids[i] as string,
              values: vectors[i] as number[],
              metadata: {
                u: r.user_id,
                a: r.artifact_id,
                t: Date.parse(r.at as string),
                s: "word",
              },
            })),
          );
        } catch (e) {
          await pauseRecall(env, now);
          logWarn("user_words_embed_paused", e, { why: "index_write" });
          return;
        }
        await env.DB.batch(
          stale.map((r, i) =>
            env.DB.prepare(
              `insert into user_word_vectors(vector_id,artifact_id,comment_id,user_id,kind,at,model)
               values(?1,?2,?3,?4,?5,?6,?7)
               on conflict(vector_id) do update set at=excluded.at, model=excluded.model`,
            ).bind(
              ids[i],
              r.artifact_id,
              r.comment_id,
              r.user_id,
              r.kind,
              r.at,
              RECALL_MODEL,
            ),
          ),
        );
      }
      if (gone.length) {
        try {
          await index.deleteByIds(gone.map((r) => r.vector_id as string));
        } catch (e) {
          await pauseRecall(env, now);
          logWarn("user_words_embed_paused", e, { why: "index_write" });
          return;
        }
        await env.DB.batch(
          gone.map((r) =>
            env.DB.prepare(
              "delete from user_word_vectors where vector_id=?",
            ).bind(r.vector_id),
          ),
        );
      }
      // Leave a row queued when it changed while we worked: the current at must
      // still be the one we handled (empty when the entry is gone).
      await env.DB.batch(
        results.map((r) =>
          env.DB.prepare(
            `delete from user_words_embed_queue
             where artifact_id=?1 and comment_id=?2 and user_id=?3 and kind=?4
             and coalesce((select at from user_words w where w.artifact_id=?1 and w.comment_id=?2 and w.user_id=?3 and w.kind=?4),'')=?5`,
          ).bind(r.artifact_id, r.comment_id, r.user_id, r.kind, r.at ?? ""),
        ),
      );
      if (results.length < BATCH) return;
    }
  } catch (e) {
    logWarn("user_words_embed_failed", e);
  }
}

/**
 * Vector ids nearest to q for this user, best first. Rejects on any AI or
 * index error, or when the budget runs out; the caller falls back to keywords.
 * The index filter narrows the search, but access is decided in D1.
 */
export async function meaningIds(
  env: Env,
  userId: string,
  q: { text: string; artifactId?: string; sinceMs?: number; beforeMs?: number },
): Promise<string[]> {
  const index = env.RECALL_INDEX;
  if (!index) throw new Error("recall_unbound");
  const filter: Record<string, unknown> = { u: userId, s: "word" };
  if (q.artifactId) filter.a = q.artifactId;
  if (q.sinceMs !== undefined || q.beforeMs !== undefined)
    filter.t = {
      ...(q.sinceMs !== undefined ? { $gte: q.sinceMs } : {}),
      ...(q.beforeMs !== undefined ? { $lt: q.beforeMs } : {}),
    };
  const run = async () => {
    const [vector] = await embed(env, [
      RECALL_QUERY_PREFIX + q.text.slice(0, MAX_CHARS),
    ]);
    const found = await index.query(vector as number[], {
      topK: RECALL_TOP_K,
      returnMetadata: "none",
      filter: filter as VectorizeVectorMetadataFilter,
    });
    return found.matches.map((m) => m.id);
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
