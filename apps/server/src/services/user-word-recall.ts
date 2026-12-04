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
/**
 * Meaning hits scoring below this cosine are dropped, so an unrelated query
 * returns no meaning hits. Starting value: tune on staging with synthetic
 * records before the issue closes.
 */
export const RECALL_MIN_SCORE = 0.45;
// The model's 8,192-token window may be shared by a whole batch, so keep each
// batch well under it (16 x 1,600 chars is about 6,400 tokens).
const BATCH = 16;
const BATCHES_PER_TICK = 4;
const MAX_CHARS = 1600;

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
  optionLabel: string | null,
  guestText: string | null,
): string {
  const body = [guestQuestion, optionLabel, guestText]
    .filter((part): part is string => !!part)
    .join("\n");
  return RECALL_DOCUMENT_PREFIX + body.slice(0, MAX_CHARS);
}

/**
 * A vector id is at most 64 bytes: "w:" plus 43 base64url characters. It
 * depends on the content version (at), so two drains of different versions
 * of one entry write different vectors and cannot overwrite each other.
 */
export async function vectorId(
  artifactId: string,
  commentId: string,
  userId: string,
  kind: string,
  at: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify([artifactId, commentId, userId, kind, at]),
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
  guest_question: string | null;
  guest_option_label: string | null;
  guest_text: string | null;
  filter_agent: string | null;
  guest_agent: string | null;
  vector_id: string | null;
  vat: string | null;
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
): Promise<void> {
  if (!recallBound(env)) return;
  const index = env.RECALL_INDEX;
  if (!index) return;
  try {
    if ((await recallPausedUntil(env, now)) !== null) return;
    for (let n = 0; n < BATCHES_PER_TICK; n++) {
      const { results } = await env.DB.prepare(
        `select q.artifact_id, q.comment_id, q.user_id, q.kind, q.attempts, w.at,
          w.guest_question, w.guest_option_label, w.guest_text, w.filter_agent, w.guest_agent, v.vector_id, v.at as vat
         from user_words_embed_queue q
         left join user_words w on ${KEY_JOIN("w")}
         left join user_word_vectors v on ${KEY_JOIN("v")}
         order by q.attempts, q.artifact_id, q.comment_id, q.user_id, q.kind
         limit ${BATCH}`,
      ).all<QueueRow>();
      if (!results.length) return;
      const gone = results.filter((r) => r.at === null && r.vector_id);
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
      const stale = results.filter(
        (r) => r.at !== null && r.guest_text !== null && r.vat !== r.at,
      );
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
                r.at as string,
              ),
            ),
          );
          const [fa, ga] = await Promise.all([
            Promise.all(ok.map((r) => agentKey(r.filter_agent))),
            Promise.all(ok.map((r) => agentKey(r.guest_agent))),
          ]);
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
          // One row per key holds the current vector id. A drain of an older
          // version never replaces a newer one. In one batch: read the row,
          // compare-and-set it, read it again, so a lost race is detected and
          // the vector it replaced is known.
          const keyOf = (r: QueueRow) =>
            [r.artifact_id, r.comment_id, r.user_id, r.kind] as const;
          const readRow = (r: QueueRow) =>
            env.DB.prepare(
              "select vector_id from user_word_vectors where artifact_id=?1 and comment_id=?2 and user_id=?3 and kind=?4",
            ).bind(...keyOf(r));
          const done = await env.DB.batch<{ vector_id: string }>(
            ok.flatMap((r, i) => [
              readRow(r),
              env.DB.prepare(
                `insert into user_word_vectors(vector_id,artifact_id,comment_id,user_id,kind,at,model)
                 values(?1,?2,?3,?4,?5,?6,?7)
                 on conflict(artifact_id,comment_id,user_id,kind) do update
                 set vector_id=excluded.vector_id, at=excluded.at, model=excluded.model
                 where excluded.at >= user_word_vectors.at`,
              ).bind(ids[i], ...keyOf(r), r.at, RECALL_MODEL),
              readRow(r),
            ]),
          );
          const orphans = new Set<string>();
          ok.forEach((r, i) => {
            const before = done[i * 3]?.results[0]?.vector_id;
            const after = done[i * 3 + 2]?.results[0]?.vector_id;
            // Lost to a newer version: delete the vector just written.
            if (after !== ids[i]) orphans.add(ids[i] as string);
            // Won: delete the older vector it replaced.
            else if (before && before !== ids[i]) orphans.add(before);
          });
          if (orphans.size) {
            try {
              await index.deleteByIds([...orphans]);
            } catch (e) {
              await pauseRecall(env, now);
              logWarn("user_words_embed_paused", e, { why: "index_write" });
              return;
            }
          }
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
        // Leave a row queued when it changed while we worked: the current at
        // must still be the one we handled (empty when the entry is gone).
        ...results
          .filter((r) => !retry.includes(r))
          .map((r) =>
            env.DB.prepare(
              `delete from user_words_embed_queue
               where artifact_id=?1 and comment_id=?2 and user_id=?3 and kind=?4
               and coalesce((select at from user_words w where w.artifact_id=?1 and w.comment_id=?2 and w.user_id=?3 and w.kind=?4),'')=?5`,
            ).bind(r.artifact_id, r.comment_id, r.user_id, r.kind, r.at ?? ""),
          ),
        ...retry.map((r) =>
          env.DB.prepare(
            "update user_words_embed_queue set attempts=attempts+1 where artifact_id=?1 and comment_id=?2 and user_id=?3 and kind=?4",
          ).bind(r.artifact_id, r.comment_id, r.user_id, r.kind),
        ),
      ]);
      if (results.length < BATCH) return;
    }
  } catch (e) {
    logWarn("user_words_embed_failed", e);
  }
}

/**
 * Vector ids nearest to q for this user, best first, scoring at least
 * RECALL_MIN_SCORE. Rejects on any AI or
 * index error, or when the budget runs out; the caller falls back to keywords.
 * The index filter narrows the search, but access is decided in D1.
 */
export async function meaningIds(
  env: Env,
  userId: string,
  q: {
    text: string;
    artifactId?: string;
    sinceMs?: number;
    beforeMs?: number;
    /** The agent filter, applied before the nearest-100 cut. */
    agent?: string;
    guest?: boolean;
  },
): Promise<string[]> {
  const index = env.RECALL_INDEX;
  if (!index) throw new Error("recall_unbound");
  const filter: Record<string, unknown> = { u: userId, s: "word" };
  if (q.artifactId) filter.a = q.artifactId;
  if (q.agent) filter[q.guest ? "ga" : "fa"] = await agentKey(q.agent);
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
    return found.matches
      .filter((m) => m.score >= RECALL_MIN_SCORE)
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
