import type { Env } from "../env.js";
import {
  LIBRARY_DIMENSIONS,
  LIBRARY_MIN_SCORE,
  LIBRARY_MODEL,
  LIBRARY_SOURCE,
  LIBRARY_VECTOR_PREFIX,
  LIBRARY_WINDOW,
} from "./library-search.js";
import {
  RECALL_DIMENSIONS,
  RECALL_DOCUMENT_PREFIX,
  RECALL_MODEL,
  RECALL_QUERY_PREFIX,
} from "./user-word-recall.js";

/**
 * Explicit encoder adapters, exact float32 workspace ranking, privacy-safe
 * stage timing, and 2x2 paired matrix analysis for the staging-only #5705/#5706
 * semantic Library search comparison ("Compare smaller model and local
 * ranking", Leo's decision on 2XuMjeTCgcby9zaG?thread=LBJFwT9vByfLCDYa).
 *
 * Strictly isolated from Memory constants: never mutates RECALL_*. Production
 * search uses LIBRARY_ADAPTER; the other two are the benchmark's.
 */

export type LibraryEncoderId = "current" | "bge_small";
export type LibraryBackendId = "shared" | "local";
export type LibraryBenchPathId =
  | "current_shared"
  | "current_local"
  | "bge_small_shared"
  | "bge_small_local";

export type LibraryEncoderAdapter = {
  readonly id: LibraryEncoderId;
  readonly model: string;
  readonly generation: string;
  readonly dimensions: number;
  readonly queryPrefix: string;
  readonly documentPrefix: string;
  readonly inputFormat: "task_prefixed" | "text_array";
  /** Null means threshold must be calibrated independently before rollout. */
  readonly minScore: number | null;
  readonly source: string;
  readonly vectorPrefix: string;
  readonly indexBinding: "RECALL_INDEX" | "LIBRARY_BENCH_INDEX";
};

/** The former production encoder (EmbeddingGemma 2, 256 dimensions). */
export const EMBEDDING_GEMMA_2_ADAPTER: LibraryEncoderAdapter = Object.freeze({
  id: "current",
  model: RECALL_MODEL,
  generation: "embeddinggemma-2-256d-v1",
  dimensions: RECALL_DIMENSIONS,
  queryPrefix: RECALL_QUERY_PREFIX,
  documentPrefix: RECALL_DOCUMENT_PREFIX,
  inputFormat: "task_prefixed",
  minScore: 0.76,
  source: LIBRARY_SOURCE,
  vectorPrefix: LIBRARY_VECTOR_PREFIX,
  indexBinding: "RECALL_INDEX",
});

/** Challenger contextual encoder (BGE Small English, 384 dimensions). */
export const BGE_SMALL_EN_ADAPTER: LibraryEncoderAdapter = Object.freeze({
  id: "bge_small",
  model: LIBRARY_MODEL,
  generation: "bge-small-en-v1.5-384d-v1",
  dimensions: LIBRARY_DIMENSIONS,
  queryPrefix: "Represent this sentence for searching relevant passages: ",
  documentPrefix: "",
  inputFormat: "text_array",
  minScore: null,
  source: "lib_bge_small",
  vectorPrefix: "b:",
  indexBinding: "LIBRARY_BENCH_INDEX",
});

/**
 * What production Library search embeds and ranks with (#5706). Its vectors
 * live in the workspace database only, so it uses no index. `generation` is
 * what library_search_state.vector_model records.
 */
export const LIBRARY_ADAPTER: LibraryEncoderAdapter = Object.freeze({
  ...BGE_SMALL_EN_ADAPTER,
  generation: LIBRARY_MODEL,
  minScore: LIBRARY_MIN_SCORE,
  source: LIBRARY_SOURCE,
});

export const LIBRARY_ENCODER_ADAPTERS: Readonly<
  Record<LibraryEncoderId, LibraryEncoderAdapter>
> = Object.freeze({
  current: EMBEDDING_GEMMA_2_ADAPTER,
  bge_small: BGE_SMALL_EN_ADAPTER,
});

export type LibraryBenchPath = {
  readonly id: LibraryBenchPathId;
  readonly encoderId: LibraryEncoderId;
  readonly backend: LibraryBackendId;
};

/** The 2x2 staging comparison matrix selected by Leo. */
export const BENCH_PATHS: readonly LibraryBenchPath[] = Object.freeze([
  Object.freeze({
    id: "current_shared",
    encoderId: "current",
    backend: "shared",
  }),
  Object.freeze({
    id: "current_local",
    encoderId: "current",
    backend: "local",
  }),
  Object.freeze({
    id: "bge_small_shared",
    encoderId: "bge_small",
    backend: "shared",
  }),
  Object.freeze({
    id: "bge_small_local",
    encoderId: "bge_small",
    backend: "local",
  }),
]);

export const BENCH_PATH_BY_ID: Readonly<
  Record<LibraryBenchPathId, LibraryBenchPath>
> = Object.freeze({
  current_shared: BENCH_PATHS[0] as LibraryBenchPath,
  current_local: BENCH_PATHS[1] as LibraryBenchPath,
  bge_small_shared: BENCH_PATHS[2] as LibraryBenchPath,
  bge_small_local: BENCH_PATHS[3] as LibraryBenchPath,
});

export type LibraryStage = "reserve" | "embed" | "query" | "resolve";
export type LibraryOutcome = "ok" | "timeout" | "paused" | "error";

/** Per-request stage breakdown returned ONLY inside the staging benchmark. */
export type LibrarySemanticSpan = {
  outcome: LibraryOutcome;
  stage: LibraryStage;
  interrupted: boolean;
  /** Lower bound on the interrupted stage when the 350 ms timer expired. */
  elapsedLowerBoundMs: number | null;
  reserveMs: number;
  embedMs: number;
  lookupMs: number;
  resolveMs: number;
  /** Wall-clock ms spent fetching D1 candidate vectors (overlapped with embed/query); 0 on hosted DO. */
  candidatesMs?: number;
  totalMs: number;
  /** Kept in memory for benchmark diagnostics only; never logged. */
  rawMatchedIds: string[];
  /** Kept in memory for benchmark diagnostics only; never logged. */
  filteredOutCount: number;
};

/** Full single-request timing breakdown for benchmark trials. */
export type LibraryTimingSpan = {
  pathId: LibraryBenchPathId;
  encoderId: LibraryEncoderId;
  backend: LibraryBackendId;
  generation: string;
  queryCacheEnabled: false;
  outcome: LibraryOutcome;
  stage: LibraryStage;
  fallback: boolean;
  interrupted: boolean;
  elapsedLowerBoundMs: number | null;
  reserveMs: number;
  embedMs: number;
  lookupMs: number;
  resolveMs: number;
  fusionMs: number;
  decorateMs: number;
  aclRecheckMs: number;
  totalMs: number;
};

const clampMs = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : 0;

/** Privacy-safe log payload: no text, hashes, page IDs, vectors, or counts. */
export function sanitizeTimingLog(span: LibrarySemanticSpan): {
  outcome: LibraryOutcome;
  stage: LibraryStage;
  totalMs: number;
  interrupted: boolean;
  reserveMs: number;
  embedMs: number;
  queryMs: number;
  resolveMs: number;
  candidatesMs: number;
} {
  return {
    outcome: span.outcome,
    stage: span.stage,
    totalMs: clampMs(span.totalMs),
    interrupted: span.interrupted,
    reserveMs: clampMs(span.reserveMs),
    embedMs: clampMs(span.embedMs),
    queryMs: clampMs(span.lookupMs),
    resolveMs: clampMs(span.resolveMs),
    candidatesMs: clampMs(span.candidatesMs),
  };
}

/** Validate finite values and exact length, then L2-normalize to float32. */
export function normalizeFloat32(
  values: readonly number[] | Float32Array,
  expectedDimensions: number,
): Float32Array {
  if (values.length !== expectedDimensions) {
    throw new Error(
      `library_bad_embedding_dim:${values.length}:${expectedDimensions}`,
    );
  }
  const out = new Float32Array(expectedDimensions);
  let sumSq = 0;
  for (let i = 0; i < expectedDimensions; i++) {
    const v = values[i] as number;
    if (!Number.isFinite(v)) {
      throw new Error("library_non_finite_embedding");
    }
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm === 0) {
    return out;
  }
  const inv = 1 / norm;
  for (let i = 0; i < expectedDimensions; i++) {
    out[i] = (out[i] as number) * inv;
  }
  return out;
}

type AdapterAi = {
  run(
    model: string,
    input: { input: string[]; dimensions: number } | { text: string[] },
  ): Promise<unknown>;
};

function parseEmbeddingResponse(
  out: unknown,
  adapter: LibraryEncoderAdapter,
  expectedCount: number,
): number[][] {
  const data = (out as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length !== expectedCount) {
    throw new Error("library_bad_embedding");
  }
  const vectors: number[][] = [];
  for (const item of data) {
    const raw = Array.isArray(item)
      ? item
      : (item as { embedding?: unknown } | null)?.embedding;
    if (!Array.isArray(raw) || raw.length !== adapter.dimensions) {
      throw new Error("library_bad_embedding");
    }
    const normalized = normalizeFloat32(raw as number[], adapter.dimensions);
    vectors.push(Array.from(normalized));
  }
  return vectors;
}

/**
 * Call an explicit encoder adapter. The caller MUST reserve quota before
 * invoking this function on live inference paths.
 */
export async function embedWithAdapter(
  env: Pick<Env, "AI">,
  adapter: LibraryEncoderAdapter,
  texts: readonly string[],
  role: "query" | "document",
): Promise<number[][]> {
  const ai = env.AI as unknown as AdapterAi | undefined;
  if (!ai) throw new Error("library_ai_unbound");
  const prefix =
    role === "query" ? adapter.queryPrefix : adapter.documentPrefix;
  const prefixed = texts.map((t) => prefix + t);
  const body =
    adapter.inputFormat === "task_prefixed"
      ? { input: prefixed, dimensions: adapter.dimensions }
      : { text: prefixed };
  const out = await ai.run(adapter.model, body);
  return parseEmbeddingResponse(out, adapter, texts.length);
}

/**
 * Generation-tagged summary hash so two encoders never collide in state,
 * cache keys, or cursor scope.
 */
export async function adapterSummaryHash(
  adapter: LibraryEncoderAdapter,
  summary: string,
  summaryRevision = 1,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        summaryRevision,
        adapter.generation,
        adapter.model,
        adapter.dimensions,
        adapter.documentPrefix,
        summary,
      ]),
    ),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Contiguous row-major float32 matrix for exact workspace ranking. Never
 * serialized through the D1 shim (which expands BLOBs into JS number arrays).
 */
export type Float32Matrix = {
  readonly generation: string;
  readonly dimensions: number;
  /** Parallel to row index in `data`. Contains logical vector IDs. */
  readonly vectorIds: readonly string[];
  /** Parallel to row index in `data`. Contains owning artifact IDs. */
  readonly artifactIds: readonly string[];
  /** Row-major contiguous normalized float32 values: vectorIds.length * dims. */
  readonly data: Float32Array;
};

export type Float32MatrixRow = {
  vectorId: string;
  artifactId: string;
  values: readonly number[] | Float32Array;
};

/** Pack rows into a normalized contiguous Float32Matrix. */
export function packFloat32Matrix(
  generation: string,
  dimensions: number,
  rows: readonly Float32MatrixRow[],
): Float32Matrix {
  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    throw new Error("library_bad_matrix_dim");
  }
  const data = new Float32Array(rows.length * dimensions);
  const vectorIds: string[] = [];
  const artifactIds: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as Float32MatrixRow;
    const norm = normalizeFloat32(row.values, dimensions);
    data.set(norm, i * dimensions);
    vectorIds.push(row.vectorId);
    artifactIds.push(row.artifactId);
  }
  return { generation, dimensions, vectorIds, artifactIds, data };
}

/** Unpack a raw binary ArrayBuffer into a Float32Matrix view. */
export function unpackFloat32Matrix(
  generation: string,
  dimensions: number,
  vectorIds: readonly string[],
  artifactIds: readonly string[],
  buffer: ArrayBuffer,
): Float32Matrix {
  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    throw new Error("library_bad_matrix_dim");
  }
  const expectedBytes = vectorIds.length * dimensions * 4;
  if (
    vectorIds.length !== artifactIds.length ||
    buffer.byteLength !== expectedBytes
  ) {
    throw new Error("library_bad_matrix_buffer");
  }
  return {
    generation,
    dimensions,
    vectorIds,
    artifactIds,
    data: new Float32Array(buffer),
  };
}

export type ExactRankHit = {
  vectorId: string;
  artifactId: string;
  score: number;
};

/**
 * Exact cosine scan over a Float32Matrix, pre-filtering to `eligibleIds`
 * (accessible artifact IDs) BEFORE scoring so inaccessible pages never take
 * a rank, score, or candidate slot.
 */
export function topKExactFloat32(
  matrix: Float32Matrix,
  eligibleIds: ReadonlySet<string>,
  queryValues: readonly number[] | Float32Array,
  opts: {
    topK?: number;
    minScore?: number | null;
    vectorPrefix?: string;
  } = {},
): ExactRankHit[] {
  const topK = Math.max(
    0,
    Math.min(opts.topK ?? LIBRARY_WINDOW, LIBRARY_WINDOW),
  );
  if (topK === 0 || eligibleIds.size === 0 || matrix.vectorIds.length === 0) {
    return [];
  }
  const q = normalizeFloat32(queryValues, matrix.dimensions);
  let qNormSq = 0;
  for (let d = 0; d < matrix.dimensions; d++) {
    const v = q[d] as number;
    qNormSq += v * v;
  }
  if (qNormSq === 0) return [];

  const minScore =
    opts.minScore === null || opts.minScore === undefined
      ? Number.NEGATIVE_INFINITY
      : opts.minScore;
  const prefix = opts.vectorPrefix ?? "";
  const dims = matrix.dimensions;
  const data = matrix.data;
  const hits: ExactRankHit[] = [];

  for (let r = 0; r < matrix.artifactIds.length; r++) {
    const artifactId = matrix.artifactIds[r] as string;
    if (!eligibleIds.has(artifactId)) continue;
    const vectorId = matrix.vectorIds[r] as string;
    if (prefix && !vectorId.startsWith(prefix)) continue;

    const base = r * dims;
    let dot = 0;
    let rowNormSq = 0;
    for (let d = 0; d < dims; d++) {
      const rv = data[base + d] as number;
      dot += rv * (q[d] as number);
      rowNormSq += rv * rv;
    }
    if (!Number.isFinite(dot) || !Number.isFinite(rowNormSq) || rowNormSq <= 0)
      continue;
    const score = dot / Math.sqrt(rowNormSq);
    if (!Number.isFinite(score) || score < minScore) continue;
    hits.push({ vectorId, artifactId, score });
  }

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      (a.vectorId < b.vectorId ? -1 : a.vectorId > b.vectorId ? 1 : 0),
  );
  return hits.slice(0, topK);
}

// ------------------------------------------------ evaluation & statistics

export type VisibilityTier = "sparse_1pct" | "sparse_10pct" | "full";
export type BenchLanguage = "en" | "multilingual";
export type BenchQueryType =
  | "nl"
  | "paraphrase"
  | "exact_title"
  | "exact_id"
  | "no_answer";

export type StarvationDiagnosis = {
  /** Relevant accessible pages in exact top-K that shared index missed. */
  missedNeighbors: number;
  /** Raw shared-index candidates dropped by live ACL filtering. */
  filteredByAcl: number;
  /** Visible candidates returned after ACL filtering. */
  visibleCandidates: number;
};

export type BenchTrial = {
  queryId: string;
  pathId: LibraryBenchPathId;
  visibilityTier: VisibilityTier;
  language: BenchLanguage;
  queryType: BenchQueryType;
  /** Relevant artifact IDs visible to this reader. */
  relevantIds: readonly string[];
  /** Returned artifact IDs in response order. */
  returnedIds: readonly string[];
  /** Expected pinned artifact ID (exact title or ID query), if any. */
  expectedPinId?: string | null;
  timing: LibraryTimingSpan;
  starvation?: StarvationDiagnosis;
};

export type Quantiles = {
  n: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
};

export type ConfidenceInterval = {
  mean: number;
  low: number;
  high: number;
  resamples: number;
  blockSize: number;
};

export type BenchPathSummary = {
  pathId: LibraryBenchPathId;
  trials: number;
  fallbackCount: number;
  timeoutCount: number;
  fallbackRate: number;
  timeoutRate: number;
  latency: {
    totalMs: Quantiles;
    reserveMs: Quantiles;
    embedMs: Quantiles;
    lookupMs: Quantiles;
    resolveMs: Quantiles;
    fusionMs: Quantiles;
    decorateMs: Quantiles;
    aclRecheckMs: Quantiles;
  };
  /** Delivered quality counts every fallback as 0 (semantic failure). */
  delivered: {
    recall5: number;
    recall10: number;
    ndcg10: number;
  };
  /** Quality restricted to non-fallback trials only. */
  uncensored: {
    n: number;
    recall5: number;
    recall10: number;
    ndcg10: number;
  };
  pinPreservationRate: number | null;
  starvation: {
    missedNeighbors: number;
    filteredByAcl: number;
    meanVisibleCandidates: number;
  } | null;
};

export type PairedDelta = {
  label: string;
  pairs: number;
  totalMs: ConfidenceInterval;
  deliveredRecall10: ConfidenceInterval;
  deliveredNdcg10: ConfidenceInterval;
};

export type BenchMatrixReport = {
  queryCacheEnabled: false;
  paths: Record<LibraryBenchPathId, BenchPathSummary>;
  paired: {
    currentLocalVsShared: PairedDelta;
    bgeLocalVsShared: PairedDelta;
    bgeVsCurrentShared: PairedDelta;
    bgeVsCurrentLocal: PairedDelta;
    combinedVsBaseline: PairedDelta;
    /** (bge_local - bge_shared) - (current_local - current_shared) */
    interaction: PairedDelta;
  };
  slices: {
    byVisibility: Partial<
      Record<
        VisibilityTier,
        Partial<Record<LibraryBenchPathId, BenchPathSummary>>
      >
    >;
    byLanguage: Partial<
      Record<
        BenchLanguage,
        Partial<Record<LibraryBenchPathId, BenchPathSummary>>
      >
    >;
    byQueryType: Partial<
      Record<
        BenchQueryType,
        Partial<Record<LibraryBenchPathId, BenchPathSummary>>
      >
    >;
  };
};

/** Binary recall@k over relevant accessible IDs. */
export function recallAtK(
  rankedIds: readonly string[],
  relevantIds: readonly string[],
  k: number,
): number {
  if (relevantIds.length === 0 || k <= 0) return 0;
  const rel = new Set(relevantIds);
  let hits = 0;
  const seen = new Set<string>();
  for (const id of rankedIds.slice(0, k)) {
    if (rel.has(id) && !seen.has(id)) {
      seen.add(id);
      hits++;
    }
  }
  return hits / rel.size;
}

/** Binary nDCG@k normalized to each query's ideal ranking. */
export function ndcgAtK(
  rankedIds: readonly string[],
  relevantIds: readonly string[],
  k: number,
): number {
  if (relevantIds.length === 0 || k <= 0) return 0;
  const rel = new Set(relevantIds);
  const seen = new Set<string>();
  let dcg = 0;
  for (let i = 0; i < Math.min(k, rankedIds.length); i++) {
    const id = rankedIds[i] as string;
    if (rel.has(id) && !seen.has(id)) {
      seen.add(id);
      dcg += 1 / Math.log2(i + 2);
    }
  }
  const idealCount = Math.min(k, rel.size);
  let idcg = 0;
  for (let i = 0; i < idealCount; i++) {
    idcg += 1 / Math.log2(i + 2);
  }
  return idcg === 0 ? 0 : dcg / idcg;
}

/** Linear-interpolated quantile over numeric values. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (sorted.length - 1) * Math.max(0, Math.min(1, p));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const lv = sorted[lo] as number;
  const hv = sorted[hi] as number;
  return lv + (hv - lv) * (idx - lo);
}

export function quantiles(values: readonly number[]): Quantiles {
  if (values.length === 0) return { n: 0, mean: 0, p50: 0, p95: 0, p99: 0 };
  const sum = values.reduce((acc, v) => acc + v, 0);
  return {
    n: values.length,
    mean: sum / values.length,
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    p99: percentile(values, 0.99),
  };
}

/** Deterministic PRNG (Mulberry32) for reproducible bootstrap intervals. */
export function seededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic 95% moving block bootstrap confidence interval. */
export function blockBootstrapCi(
  diffs: readonly number[],
  opts: { resamples?: number; blockSize?: number; seed?: number } = {},
): ConfidenceInterval {
  const n = diffs.length;
  const resamples = opts.resamples ?? 400;
  const blockSize = Math.max(1, Math.min(n || 1, opts.blockSize ?? 1));
  if (n === 0) {
    return { mean: 0, low: 0, high: 0, resamples: 0, blockSize };
  }
  const mean = diffs.reduce((acc, v) => acc + v, 0) / n;
  if (n === 1) {
    return { mean, low: mean, high: mean, resamples, blockSize };
  }
  const rng = seededRng(opts.seed ?? 5706);
  const means: number[] = [];
  const maxStart = Math.max(1, n - blockSize + 1);
  for (let b = 0; b < resamples; b++) {
    let sum = 0;
    let count = 0;
    while (count < n) {
      const start = Math.floor(rng() * maxStart);
      for (let j = 0; j < blockSize && count < n; j++) {
        sum += diffs[start + j] as number;
        count++;
      }
    }
    means.push(sum / n);
  }
  return {
    mean,
    low: percentile(means, 0.025),
    high: percentile(means, 0.975),
    resamples,
    blockSize,
  };
}

/** Distinguish missed neighbors from ACL candidate starvation. */
export function diagnoseStarvation(
  exactEligibleTopK: readonly string[],
  sharedPostFilterTopK: readonly string[],
  relevantIds: readonly string[],
  filteredByAcl: number,
): StarvationDiagnosis {
  const rel = new Set(relevantIds);
  const sharedSet = new Set(sharedPostFilterTopK);
  let missedNeighbors = 0;
  for (const id of exactEligibleTopK) {
    if ((rel.size === 0 || rel.has(id)) && !sharedSet.has(id)) {
      missedNeighbors++;
    }
  }
  return {
    missedNeighbors,
    filteredByAcl,
    visibleCandidates: sharedPostFilterTopK.length,
  };
}

function meanOf(values: readonly number[]): number {
  return values.length === 0
    ? 0
    : values.reduce((acc, v) => acc + v, 0) / values.length;
}

export function summarizeBenchPath(
  pathId: LibraryBenchPathId,
  trials: readonly BenchTrial[],
): BenchPathSummary {
  const list = trials.filter((t) => t.pathId === pathId);
  const n = list.length;
  const fallbackCount = list.filter((t) => t.timing.fallback).length;
  const timeoutCount = list.filter(
    (t) => t.timing.outcome === "timeout",
  ).length;
  const scored = list.filter((t) => t.relevantIds.length > 0);
  const uncensored = scored.filter((t) => !t.timing.fallback);
  const pinned = list.filter((t) => Boolean(t.expectedPinId));
  const pinHits = pinned.filter(
    (t) => t.returnedIds[0] === t.expectedPinId,
  ).length;
  const withStarvation = list.filter((t) => t.starvation !== undefined);
  return {
    pathId,
    trials: n,
    fallbackCount,
    timeoutCount,
    fallbackRate: n === 0 ? 0 : fallbackCount / n,
    timeoutRate: n === 0 ? 0 : timeoutCount / n,
    latency: {
      totalMs: quantiles(list.map((t) => t.timing.totalMs)),
      reserveMs: quantiles(list.map((t) => t.timing.reserveMs)),
      embedMs: quantiles(list.map((t) => t.timing.embedMs)),
      lookupMs: quantiles(list.map((t) => t.timing.lookupMs)),
      resolveMs: quantiles(list.map((t) => t.timing.resolveMs)),
      fusionMs: quantiles(list.map((t) => t.timing.fusionMs)),
      decorateMs: quantiles(list.map((t) => t.timing.decorateMs)),
      aclRecheckMs: quantiles(list.map((t) => t.timing.aclRecheckMs)),
    },
    delivered: {
      recall5: meanOf(
        scored.map((t) =>
          t.timing.fallback ? 0 : recallAtK(t.returnedIds, t.relevantIds, 5),
        ),
      ),
      recall10: meanOf(
        scored.map((t) =>
          t.timing.fallback ? 0 : recallAtK(t.returnedIds, t.relevantIds, 10),
        ),
      ),
      ndcg10: meanOf(
        scored.map((t) =>
          t.timing.fallback ? 0 : ndcgAtK(t.returnedIds, t.relevantIds, 10),
        ),
      ),
    },
    uncensored: {
      n: uncensored.length,
      recall5: meanOf(
        uncensored.map((t) => recallAtK(t.returnedIds, t.relevantIds, 5)),
      ),
      recall10: meanOf(
        uncensored.map((t) => recallAtK(t.returnedIds, t.relevantIds, 10)),
      ),
      ndcg10: meanOf(
        uncensored.map((t) => ndcgAtK(t.returnedIds, t.relevantIds, 10)),
      ),
    },
    pinPreservationRate: pinned.length === 0 ? null : pinHits / pinned.length,
    starvation:
      withStarvation.length === 0
        ? null
        : {
            missedNeighbors: withStarvation.reduce(
              (acc, t) => acc + (t.starvation?.missedNeighbors ?? 0),
              0,
            ),
            filteredByAcl: withStarvation.reduce(
              (acc, t) => acc + (t.starvation?.filteredByAcl ?? 0),
              0,
            ),
            meanVisibleCandidates: meanOf(
              withStarvation.map((t) => t.starvation?.visibleCandidates ?? 0),
            ),
          },
  };
}

function trialScore(trial: BenchTrial, metric: "recall10" | "ndcg10"): number {
  if (trial.timing.fallback) return 0;
  return metric === "recall10"
    ? recallAtK(trial.returnedIds, trial.relevantIds, 10)
    : ndcgAtK(trial.returnedIds, trial.relevantIds, 10);
}

function pairedDelta(
  label: string,
  trials: readonly BenchTrial[],
  a: LibraryBenchPathId,
  b: LibraryBenchPathId,
  seed: number,
  blockSize?: number,
): PairedDelta {
  const byQuery = new Map<
    string,
    Partial<Record<LibraryBenchPathId, BenchTrial>>
  >();
  for (const t of trials) {
    const entry = byQuery.get(t.queryId) ?? {};
    entry[t.pathId] = t;
    byQuery.set(t.queryId, entry);
  }
  const msDiffs: number[] = [];
  const r10Diffs: number[] = [];
  const n10Diffs: number[] = [];
  for (const entry of byQuery.values()) {
    const ta = entry[a];
    const tb = entry[b];
    if (!ta || !tb) continue;
    msDiffs.push(ta.timing.totalMs - tb.timing.totalMs);
    if (ta.relevantIds.length > 0 && tb.relevantIds.length > 0) {
      r10Diffs.push(trialScore(ta, "recall10") - trialScore(tb, "recall10"));
      n10Diffs.push(trialScore(ta, "ndcg10") - trialScore(tb, "ndcg10"));
    }
  }
  return {
    label,
    pairs: msDiffs.length,
    totalMs: blockBootstrapCi(msDiffs, { seed, blockSize }),
    deliveredRecall10: blockBootstrapCi(r10Diffs, {
      seed: seed + 1,
      blockSize,
    }),
    deliveredNdcg10: blockBootstrapCi(n10Diffs, { seed: seed + 2, blockSize }),
  };
}

function interactionDelta(
  trials: readonly BenchTrial[],
  seed: number,
  blockSize?: number,
): PairedDelta {
  const byQuery = new Map<
    string,
    Partial<Record<LibraryBenchPathId, BenchTrial>>
  >();
  for (const t of trials) {
    const entry = byQuery.get(t.queryId) ?? {};
    entry[t.pathId] = t;
    byQuery.set(t.queryId, entry);
  }
  const msDiffs: number[] = [];
  const r10Diffs: number[] = [];
  const n10Diffs: number[] = [];
  for (const entry of byQuery.values()) {
    const cs = entry.current_shared;
    const cl = entry.current_local;
    const bs = entry.bge_small_shared;
    const bl = entry.bge_small_local;
    if (!cs || !cl || !bs || !bl) continue;
    msDiffs.push(
      bl.timing.totalMs -
        bs.timing.totalMs -
        (cl.timing.totalMs - cs.timing.totalMs),
    );
    if (
      cs.relevantIds.length > 0 &&
      cl.relevantIds.length > 0 &&
      bs.relevantIds.length > 0 &&
      bl.relevantIds.length > 0
    ) {
      r10Diffs.push(
        trialScore(bl, "recall10") -
          trialScore(bs, "recall10") -
          (trialScore(cl, "recall10") - trialScore(cs, "recall10")),
      );
      n10Diffs.push(
        trialScore(bl, "ndcg10") -
          trialScore(bs, "ndcg10") -
          (trialScore(cl, "ndcg10") - trialScore(cs, "ndcg10")),
      );
    }
  }
  return {
    label: "(bge_local - bge_shared) - (current_local - current_shared)",
    pairs: msDiffs.length,
    totalMs: blockBootstrapCi(msDiffs, { seed, blockSize }),
    deliveredRecall10: blockBootstrapCi(r10Diffs, {
      seed: seed + 1,
      blockSize,
    }),
    deliveredNdcg10: blockBootstrapCi(n10Diffs, { seed: seed + 2, blockSize }),
  };
}

function summarizeSlices<K extends string>(
  trials: readonly BenchTrial[],
  keyOf: (t: BenchTrial) => K,
): Partial<Record<K, Partial<Record<LibraryBenchPathId, BenchPathSummary>>>> {
  const buckets = new Map<K, BenchTrial[]>();
  for (const t of trials) {
    const k = keyOf(t);
    const list = buckets.get(k) ?? [];
    list.push(t);
    buckets.set(k, list);
  }
  const out: Partial<
    Record<K, Partial<Record<LibraryBenchPathId, BenchPathSummary>>>
  > = {};
  for (const [k, list] of buckets.entries()) {
    const perPath: Partial<Record<LibraryBenchPathId, BenchPathSummary>> = {};
    for (const p of BENCH_PATHS) {
      const subset = list.filter((t) => t.pathId === p.id);
      if (subset.length > 0) perPath[p.id] = summarizeBenchPath(p.id, subset);
    }
    out[k] = perPath;
  }
  return out;
}

/**
 * Full 2x2 factorial comparison report across all four staging paths.
 * Counts deadline fallbacks as semantic failures in delivered quality.
 */
export function analyzeBenchMatrix(
  trials: readonly BenchTrial[],
  opts: { seed?: number; blockSize?: number } = {},
): BenchMatrixReport {
  const seed = opts.seed ?? 5706;
  const blockSize = opts.blockSize ?? 1;
  return {
    queryCacheEnabled: false,
    paths: {
      current_shared: summarizeBenchPath("current_shared", trials),
      current_local: summarizeBenchPath("current_local", trials),
      bge_small_shared: summarizeBenchPath("bge_small_shared", trials),
      bge_small_local: summarizeBenchPath("bge_small_local", trials),
    },
    paired: {
      currentLocalVsShared: pairedDelta(
        "current_local - current_shared",
        trials,
        "current_local",
        "current_shared",
        seed + 10,
        blockSize,
      ),
      bgeLocalVsShared: pairedDelta(
        "bge_small_local - bge_small_shared",
        trials,
        "bge_small_local",
        "bge_small_shared",
        seed + 20,
        blockSize,
      ),
      bgeVsCurrentShared: pairedDelta(
        "bge_small_shared - current_shared",
        trials,
        "bge_small_shared",
        "current_shared",
        seed + 30,
        blockSize,
      ),
      bgeVsCurrentLocal: pairedDelta(
        "bge_small_local - current_local",
        trials,
        "bge_small_local",
        "current_local",
        seed + 40,
        blockSize,
      ),
      combinedVsBaseline: pairedDelta(
        "bge_small_local - current_shared",
        trials,
        "bge_small_local",
        "current_shared",
        seed + 50,
        blockSize,
      ),
      interaction: interactionDelta(trials, seed + 60, blockSize),
    },
    slices: {
      byVisibility: summarizeSlices(trials, (t) => t.visibilityTier),
      byLanguage: summarizeSlices(trials, (t) => t.language),
      byQueryType: summarizeSlices(trials, (t) => t.queryType),
    },
  };
}
