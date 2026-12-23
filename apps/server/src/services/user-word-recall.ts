import { parseFlagOverrides, SEMANTIC_RECALL_FLAG } from "@oa/shared";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { logInfo, logWarn } from "../log.js";

/**
 * Recall by meaning over a user's recorded words (list_user_decisions with q).
 * This module owns the model, its settings, the metadata index list and the
 * recall gate. The page-reads module owns the queue drain and authorized search.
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
 *   s: the source, "word", "page" for memory pages or "lib" for Library pages,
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
/** One tenant-local counter, shared by notes, recorded words and queries.
 * 512 inputs at ~410 tokens each cost ~32 neurons per UTC day (#4992).
 * A batch costs one unit per text, including retries. */
export const RECALL_DAILY_LIMIT = 512;
const RECALL_COUNTER = "recall:embeddings";
/** The meaning list gets about this long before the keyword list stands alone. */
export const RECALL_BUDGET_MS = 4000;
export const RECALL_TOP_K = 100;
// #4726, 256d EmbeddingGemma 2 replay: unrelated questions reached
// 0.7544. At 0.76, 30/35 targets cleared the cutoff and fusion found
// 32/35 in the top ten. Memory searches retain their existing threshold.
export const RECALL_MIN_SCORE = 0.76;
const MEMORY_MIN_SCORE = 0.7;
// The model's 8,192-token window may be shared by a whole batch, so keep each
// batch well under it (16 x 1,600 chars is about 6,400 tokens).
export const BATCH = 16;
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

/** Use the same install context for cron, /healthz and both search tools.
 * Self-hosters opt in by binding their own resources and can opt out locally. */
export async function recallEnabled(env: Env): Promise<boolean> {
  if (!recallBound(env)) return false;
  if (env.HOSTED !== "1")
    return (
      parseFlagOverrides(env.FLAG_OVERRIDES)[SEMANTIC_RECALL_FLAG] !== false
    );
  const flags = await runtimeFlags(
    env,
    flagUserOf({ kind: "anonymous" }),
    undefined,
    { allowStale: false },
  );
  return flags[SEMANTIC_RECALL_FLAG] === true;
}

function dailyLimit(env: Env): number {
  const raw = env.RECALL_DAILY_LIMIT?.trim();
  if (!raw) return RECALL_DAILY_LIMIT;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) return 0;
  return env.HOSTED === "1" ? Math.min(n, RECALL_DAILY_LIMIT) : n;
}

// Only this statement grants AI work. A concurrent search or tick
// can take the last slot after the read below. A late tick from yesterday
// cannot reset today's count. A failed AI call may still have cost tokens.
const RESERVE = `insert into counters(key,n,day)
  select ?1,?2,?3 where ?2 <= ?4
  and not exists (select 1 from settings where key='recall:purge')
  and not exists (
    select 1 from settings where key=?5 and (
      cast(value as integer)>?6 or value='' or value glob '*[^0-9]*'
    )
  )
  on conflict(key) do update set
    n=case when counters.day=excluded.day then counters.n+excluded.n else excluded.n end,
    day=excluded.day
  where counters.day<excluded.day
     or (counters.day=excluded.day and counters.n+excluded.n<=?4)
  returning n`;

/** A single search or drain. The remaining count only sizes batches. */
export type Recall = {
  mode: "hybrid";
  index: Vectorize;
  readonly remaining: number;
  reserveQuery(userId: string): Promise<void>;
  embed(texts: string[], onEmbed?: () => void): Promise<number[][]>;
};

export class RecallPaused extends Error {}

async function reserveInputs(
  db: D1Database,
  count: number,
  limit: number,
  day: string,
  now: number,
  key = RECALL_COUNTER,
): Promise<number> {
  let used: number | null;
  try {
    used = await db
      .prepare(RESERVE)
      .bind(key, count, day, limit, RECALL_PAUSE_KEY, now)
      .first<number>("n");
  } catch (e) {
    // A storage fault must never count as a bad text or trigger fan-out retries.
    logWarn("recall_budget_failed", e);
    throw new RecallPaused();
  }
  if (used === null) throw new RecallPaused();
  return limit - used;
}

/** Read-only until embed() reserves inputs. Never expose the budget on the wire. */
export async function recallAccess(
  env: Env,
  now = Date.now(),
): Promise<Recall | { mode: "keyword"; reason: string }> {
  try {
    const index = env.RECALL_INDEX;
    if (!index || !env.AI) return { mode: "keyword", reason: "unbound" };
    if (!(await recallEnabled(env)))
      return { mode: "keyword", reason: "disabled" };
    const limit = dailyLimit(env);
    if (!limit) return { mode: "keyword", reason: "budget" };
    const day = new Date(now).toISOString().slice(0, 10);
    const row = await env.DB.prepare(
      `select (select value from settings where key=?1) as paused,
              (select n from counters where key=?2 and day=?3) as used
       where not exists (select 1 from settings where key='recall:purge')`,
    )
      .bind(RECALL_PAUSE_KEY, RECALL_COUNTER, day)
      .first<{ paused: string | null; used: number | null }>();
    // Only an absent setting or a valid expired pause permits recall. A
    // failed read, missing result or malformed value is never "unpaused".
    if (!row || (row.paused !== null && !/^\d+$/.test(row.paused)))
      return { mode: "keyword", reason: "error" };
    if (Number(row.paused) > now) return { mode: "keyword", reason: "paused" };
    let remaining = limit - (row.used ?? 0);
    if (remaining <= 0) return { mode: "keyword", reason: "budget" };
    return {
      mode: "hybrid",
      index,
      get remaining() {
        return remaining;
      },
      async reserveQuery(userId) {
        if (!userId) throw new RecallPaused();
        // One fixed counter per identity across PATs, tools and isolates.
        // D1 also enforces this on installs without rate limiter bindings.
        const minute = new Date(now).toISOString().slice(0, 16);
        const key = `${env.INSTALL_ID ?? env.APP_HOST}:recall:${userId}`;
        await reserveInputs(env.DB, 1, 10, minute, now, key);
        await reserveInputs(
          env.DB,
          1,
          64,
          day,
          now,
          `${RECALL_COUNTER}:u:${userId}`,
        );
        // Leave a quarter of the daily inputs available for background work.
        await reserveInputs(
          env.DB,
          1,
          limit - Math.floor(limit / 4),
          day,
          now,
          `${RECALL_COUNTER}:queries`,
        );
      },
      async embed(texts, onEmbed) {
        remaining = await reserveInputs(env.DB, texts.length, limit, day, now);
        onEmbed?.();
        return embedTexts(env, texts);
      },
    };
  } catch (e) {
    logWarn("recall_access_failed", e);
    return { mode: "keyword", reason: "error" };
  }
}

export async function recallMode(env: Env, now = Date.now()) {
  return (await recallAccess(env, now)).mode;
}

export function nextMidnightUtc(now: number): number {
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

/** The bare model call. The caller reserves its own quota first. */
export async function embedTexts(
  env: Env,
  texts: string[],
): Promise<number[][]> {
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

/** Keep the existing service entry point without importing page readers
 * into setup's model/metadata module during initialization. */
export async function embedUserWords(
  env: Env,
  now = Date.now(),
): Promise<void> {
  const { embedUserWords: drain } = await import("../page-reads/index.js");
  return drain(env, now);
}

/** The query text as one vector. */
export async function embedQuery(
  recall: Recall,
  text: string,
  onEmbed?: () => void,
): Promise<number[]> {
  const [vector] = await recall.embed(
    [RECALL_QUERY_PREFIX + text.slice(0, MAX_CHARS)],
    onEmbed,
  );
  return vector as number[];
}

/** One MCP deadline and one embedding across all scopes. Query time is
 * wall time through the slowest parallel lookup, excluding D1 rechecks. */
export async function withQueryVector<T>(
  recall: Recall,
  userId: string,
  tool: "memory_search" | "list_user_decisions",
  text: string,
  lookup: (vector: number[]) => Promise<T>,
  onEmbedDispatched?: () => void,
): Promise<T> {
  const start = Date.now();
  let embedding: number | undefined;
  let querying: number | undefined;
  let outcome: "timeout" | "error" | "ok" = "error";
  const timeout = new Error("recall_timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      outcome = "timeout";
      reject(timeout);
    }, RECALL_BUDGET_MS);
  });
  const checkDeadline = () => {
    if (outcome === "timeout") throw timeout;
  };
  const run = async () => {
    await recall.reserveQuery(userId);
    checkDeadline();
    const vector = await embedQuery(recall, text, () => {
      // A late reservation must not start another remote call.
      checkDeadline();
      embedding = Date.now();
      onEmbedDispatched?.();
    });
    checkDeadline();
    querying = Date.now();
    return lookup(vector);
  };
  try {
    const result = await Promise.race([run(), budget]);
    outcome = "ok";
    return result;
  } finally {
    clearTimeout(timer);
    const end = Date.now();
    logInfo("semantic_recall_timing", {
      tool,
      outcome,
      stage:
        querying !== undefined
          ? "query"
          : embedding !== undefined
            ? "embed"
            : "reserve",
      reserveMs: (embedding ?? end) - start,
      embedMs: (querying ?? end) - (embedding ?? end),
      queryMs: end - (querying ?? end),
      totalMs: end - start,
    });
  }
}

/** Nearest IDs, best first. D1 still checks access and revision. */
export async function meaningIds(
  recall: Recall,
  userId: string,
  q: {
    queryVector: number[];
    minScore?: number;
    artifactId?: string;
    sinceMs?: number;
    beforeMs?: number;
    /** The agent filter, applied before the nearest-100 cut. */
    agent?: string;
    guest?: boolean;
    /** What to search: recorded words (default) or memory pages (#4452). */
    source?: "word" | "page";
  },
): Promise<string[]> {
  const { index } = recall;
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
  const found = await index.query(q.queryVector, {
    topK: RECALL_TOP_K,
    returnMetadata: "none",
    filter: filter as VectorizeVectorMetadataFilter,
  });
  return found.matches
    .filter((m) => m.score >= (q.minScore ?? MEMORY_MIN_SCORE))
    .map((m) => m.id);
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

export function fallbackReason(e: unknown): string {
  if (isAllowanceError(e)) return "allowance";
  return e instanceof Error && e.message === "recall_timeout"
    ? "timeout"
    : "error";
}
