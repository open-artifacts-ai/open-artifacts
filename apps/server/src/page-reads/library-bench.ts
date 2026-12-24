import { isId } from "@oa/shared";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { Caller } from "../auth/authz.js";
import { artifacts, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import {
  fuseLibrary,
  isNaturalLanguage,
  LIBRARY_WINDOW,
  librarySearchEnabled,
  type MatchKind,
} from "../services/library-search.js";
import {
  analyzeBenchMatrix,
  BENCH_PATH_BY_ID,
  BENCH_PATHS,
  type BenchLanguage,
  type BenchMatrixReport,
  type BenchQueryType,
  type BenchTrial,
  diagnoseStarvation,
  type Float32Matrix,
  LIBRARY_ENCODER_ADAPTERS,
  type LibraryBenchPathId,
  type LibraryEncoderId,
  type LibrarySemanticSpan,
  type LibraryTimingSpan,
  seededRng,
  topKExactFloat32,
  type VisibilityTier,
} from "../services/library-search-adapters.js";
import { sanitizeQuery, searchQuery } from "../services/search.js";
import { listFilterSql } from "./authz-sql.js";
import { pageDb } from "./db.js";
import { folderSubtreeSql } from "./folders.js";
import { callerShareOn } from "./guard.js";
import {
  matchedPagesSql,
  type SearchCredential,
  semanticPages,
  stillReadable,
} from "./library-lookup.js";
import { notSealedPageSql } from "./sealed.js";

/**
 * Staging-only 4-path benchmark runner for semantic Library search (#5705 / #5706).
 *
 * Implements Leo's locked decision ("Compare smaller model and local ranking",
 * https://hq.open-artifacts.app/a/2XuMjeTCgcby9zaG?thread=LBJFwT9vByfLCDYa):
 *   - 2x2 matrix: (current | bge_small) x (shared | local)
 *   - query cache strictly disabled
 *   - single response per request
 *   - unchanged 350 ms deadline (via semanticPages)
 *   - live ACL checks before ranking (local path) AND final stillReadable()
 *   - fail-closed when search.semantic_library is off
 *
 * Zero database migrations: uses identical float32 document matrices provided
 * per encoder for exact workspace ranking and optional LIBRARY_BENCH_INDEX for
 * the 384-d BGE Small shared index.
 */

const onlyIds = (ids: string[]): SQL =>
  sql`${artifacts.id} in (select value from json_each(${JSON.stringify(ids)}))`;

export type LibraryBenchVectorStores = {
  /** Contiguous float32 matrix for the current 256-d encoder. */
  current?: Float32Matrix;
  /** Contiguous float32 matrix for the BGE Small 384-d encoder. */
  bge_small?: Float32Matrix;
  /**
   * Optional vectorId -> artifactId map for the BGE Small shared index
   * (since 384-d benchmark vectors are not stored in library_search_state).
   */
  bgeSmallVectorToArtifact?: ReadonlyMap<string, string>;
};

export type LibraryBenchQueryInput = {
  pathId: LibraryBenchPathId;
  q: string;
  limit?: number;
  spaceId?: string;
  folderId?: string;
  folderSpaceId?: string;
  excludeMemory?: boolean;
  credential?: SearchCredential;
  /** Override mode: "live" (default) runs reservation + embed; "lookup_only" uses precomputed vector. */
  mode?: "live" | "lookup_only";
  precomputedQueryVector?: readonly number[] | Float32Array;
  /** Optional score cutoff override (useful for calibrating BGE Small). */
  minScoreOverride?: number | null;
  vectors?: LibraryBenchVectorStores;
};

export type LibraryBenchQueryResult = {
  pathId: LibraryBenchPathId;
  items: { id: string; title: string; kind?: MatchKind }[];
  timing: LibraryTimingSpan;
  /** Internal benchmark-only diagnostics (never written to production logs). */
  diagnostics: {
    rawMatchedIds: string[];
    /** Resolved semantic candidate artifact IDs before FTS fusion or limit trim. */
    semanticIds: string[];
    filteredOutCount: number;
    eligibleCount: number | null;
    pinnedById: boolean;
  };
};

/**
 * Select all eligible, accessible artifact IDs for this caller BEFORE local
 * vector scoring. Never returns sealed, archived, deleted, or unauthorized IDs.
 */
async function eligiblePageIds(
  env: Env,
  caller: Caller & { kind: "user" },
  opts: {
    encoderId: LibraryEncoderId;
    spaceId?: string;
    folderId?: string;
    folderSpaceId?: string;
    excludeMemory?: boolean;
  },
): Promise<Set<string>> {
  const conditions: (SQL | undefined)[] = [
    eq(artifacts.archived, 0),
    eq(artifacts.attachmentOnly, 0),
    listFilterSql(caller, "all", false, opts.spaceId),
    opts.folderId === undefined
      ? undefined
      : folderSubtreeSql(opts.folderId, opts.folderSpaceId ?? ""),
    notSealedPageSql(),
  ];
  // For the current encoder, require a fresh committed summary row matching
  // production matchedPagesSql semantics (no pending changes).
  if (opts.encoderId === "current") {
    conditions.push(
      sql`${artifacts.id} in (select ls.artifact_id from library_search_state ls
        where ls.active_id is not null
          and ls.indexed_seq = ls.source_seq
          and not exists (select 1 from library_search_changes lc where lc.artifact_id = ls.artifact_id))`,
    );
  }
  const rows = await pageDb(env)
    .select({ id: artifacts.id })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(caller))
    .where(and(...conditions));
  return new Set(rows.map((r) => r.id));
}

/**
 * Execute one benchmark path with identical deadline, reservation, fusion,
 * exact-match pinning, and live ACL recheck semantics as production search.
 * Returns null if `search.semantic_library` is off (fail closed).
 */
export async function runLibraryBenchQuery(
  env: Env,
  caller: Caller,
  input: LibraryBenchQueryInput,
): Promise<LibraryBenchQueryResult | null> {
  if (caller.kind !== "user") return null;
  if (!(await librarySearchEnabled(env))) return null;

  // Fail closed: lookup_only must never silently fall back to live AI inference.
  const isLookupOnly = input.mode === "lookup_only";
  if (
    isLookupOnly &&
    (!input.precomputedQueryVector || input.precomputedQueryVector.length === 0)
  ) {
    return null;
  }

  const path = BENCH_PATH_BY_ID[input.pathId];
  const adapter = LIBRARY_ENCODER_ADAPTERS[path.encoderId];
  const limit = Math.max(1, Math.min(input.limit ?? 25, LIBRARY_WINDOW));
  const text = input.q.trim();
  const m = sanitizeQuery(input.q);
  const start = Date.now();
  const baseFilters = {
    spaceId: input.spaceId,
    folderId: input.folderId,
    folderSpaceId: input.folderSpaceId,
    excludeMemory: input.excludeMemory,
  };

  // Exact ID lookup behaves identically across all 4 paths: pin first, no AI.
  if (isId(text)) {
    const decorateStart = Date.now();
    const [[pinned], list] = await Promise.all([
      searchQuery(env, caller, null, 0, 1, input.spaceId, undefined, {
        ...baseFilters,
        only: onlyIds([text]),
      }),
      m
        ? searchQuery(
            env,
            caller,
            m,
            0,
            limit,
            input.spaceId,
            undefined,
            baseFilters,
          )
        : Promise.resolve([]),
    ]);
    const decorateMs = Date.now() - decorateStart;
    const merged = pinned
      ? [pinned, ...list.filter((r) => r.a.id !== text)].slice(0, limit)
      : list.slice(0, limit);
    const recheckStart = Date.now();
    const open = await stillReadable(
      env,
      caller,
      merged.map((r) => r.a.id),
      { excludeMemory: input.excludeMemory, credential: input.credential },
    );
    const aclRecheckMs = Date.now() - recheckStart;
    const items = merged
      .filter((r) => open.has(r.a.id))
      .map((r) => ({ id: r.a.id, title: r.a.title }));
    return {
      pathId: path.id,
      items,
      timing: {
        pathId: path.id,
        encoderId: path.encoderId,
        backend: path.backend,
        generation: adapter.generation,
        queryCacheEnabled: false,
        outcome: "ok",
        stage: "resolve",
        fallback: false,
        interrupted: false,
        elapsedLowerBoundMs: null,
        reserveMs: 0,
        embedMs: 0,
        lookupMs: 0,
        resolveMs: 0,
        fusionMs: 0,
        decorateMs,
        aclRecheckMs,
        totalMs: Date.now() - start,
      },
      diagnostics: {
        rawMatchedIds: [],
        semanticIds: [],
        filteredOutCount: 0,
        eligibleCount: null,
        pinnedById: Boolean(pinned && open.has(pinned.a.id)),
      },
    };
  }

  let capturedSpan: LibrarySemanticSpan | null = null;
  let eligibleCount: number | null = null;
  const localVectorToArtifact = new Map<string, string>();

  const vectorToArtifact = (vid: string): string | undefined =>
    localVectorToArtifact.get(vid) ??
    input.vectors?.bgeSmallVectorToArtifact?.get(vid);

  const resolveRows = async (vectorIds: string[]) => {
    if (!vectorIds.length) return [];
    if (path.encoderId === "current") {
      return searchQuery(
        env,
        caller,
        null,
        0,
        vectorIds.length,
        input.spaceId,
        undefined,
        {
          ...baseFilters,
          only: matchedPagesSql(vectorIds),
        },
      );
    }
    // BGE Small 384-d vectors are not in library_search_state; map back to
    // artifact IDs while applying every live access and sealed-page guard.
    const pairs = vectorIds.flatMap((vid) => {
      const aid = vectorToArtifact(vid);
      return aid ? [{ vid, aid }] : [];
    });
    if (!pairs.length) return [];
    const artifactToVector = new Map<string, string>();
    for (const { vid, aid } of pairs) {
      if (!artifactToVector.has(aid)) artifactToVector.set(aid, vid);
    }
    const rows = await searchQuery(
      env,
      caller,
      null,
      0,
      artifactToVector.size,
      input.spaceId,
      undefined,
      {
        ...baseFilters,
        only: and(onlyIds([...artifactToVector.keys()]), notSealedPageSql()),
      },
    );
    return rows.map((r) => ({
      ...r,
      vector: artifactToVector.get(r.a.id) ?? null,
    }));
  };

  const matrix = input.vectors?.[path.encoderId];
  const localRank =
    path.backend === "local"
      ? async (queryVector: readonly number[] | Float32Array) => {
          if (!matrix || matrix.dimensions !== adapter.dimensions) {
            throw new Error(`library_bench_matrix_missing:${path.encoderId}`);
          }
          const eligible = await eligiblePageIds(env, caller, {
            encoderId: path.encoderId,
            spaceId: input.spaceId,
            folderId: input.folderId,
            folderSpaceId: input.folderSpaceId,
            excludeMemory: input.excludeMemory,
          });
          eligibleCount = eligible.size;
          const hits = topKExactFloat32(matrix, eligible, queryVector, {
            topK: LIBRARY_WINDOW,
            minScore:
              input.minScoreOverride !== undefined
                ? input.minScoreOverride
                : adapter.minScore,
            vectorPrefix: adapter.vectorPrefix,
          });
          for (const h of hits)
            localVectorToArtifact.set(h.vectorId, h.artifactId);
          return hits;
        }
      : undefined;

  const shouldRunSemantic = isNaturalLanguage(text) && Boolean(m);

  const [meaning, keyword] = await Promise.all([
    shouldRunSemantic
      ? semanticPages(env, caller.user.id, text, resolveRows, {
          adapter,
          index:
            path.backend === "shared"
              ? path.encoderId === "bge_small"
                ? env.LIBRARY_BENCH_INDEX
                : env.RECALL_INDEX
              : undefined,
          minScoreOverride: input.minScoreOverride,
          precomputedQueryVector: isLookupOnly
            ? input.precomputedQueryVector
            : undefined,
          skipReserve: isLookupOnly,
          localRank,
          onSpan: (s) => {
            capturedSpan = s;
          },
        })
      : Promise.resolve(null),
    m
      ? searchQuery(
          env,
          caller,
          m,
          0,
          LIBRARY_WINDOW,
          input.spaceId,
          undefined,
          baseFilters,
        )
      : Promise.resolve([]),
  ]);

  const span: LibrarySemanticSpan = capturedSpan ?? {
    outcome: shouldRunSemantic ? "error" : "ok",
    stage: "reserve",
    interrupted: false,
    elapsedLowerBoundMs: null,
    reserveMs: 0,
    embedMs: 0,
    lookupMs: 0,
    resolveMs: 0,
    totalMs: 0,
    rawMatchedIds: [],
    filteredOutCount: 0,
  };
  const fallback = shouldRunSemantic && meaning === null;

  const fusionStart = Date.now();
  const kwList = keyword.slice(0, LIBRARY_WINDOW);
  let ordered: { id: string; title: string; kind?: MatchKind }[];
  if (meaning?.length) {
    const known = new Map([...meaning, ...kwList].map((r) => [r.a.id, r]));
    const cand = (r: (typeof kwList)[number]) => ({
      id: r.a.id,
      title: r.a.title,
      updatedAt: r.a.updatedAt,
    });
    const fused = fuseLibrary(text, kwList.map(cand), meaning.map(cand));
    ordered = fused.slice(0, limit).flatMap(({ id, kind }) => {
      const r = known.get(id);
      return r ? [{ id: r.a.id, title: r.a.title, kind }] : [];
    });
  } else {
    ordered = kwList.slice(0, limit).map((r) => ({
      id: r.a.id,
      title: r.a.title,
      ...(meaning !== null ? { kind: "keyword" as const } : {}),
    }));
  }
  const fusionMs = Date.now() - fusionStart;

  // Always recheck live ACL + credential on every fused or fallback bench run.
  const recheckStart = Date.now();
  const open = await stillReadable(
    env,
    caller,
    ordered.map((r) => r.id),
    { excludeMemory: input.excludeMemory, credential: input.credential },
  );
  const aclRecheckMs = Date.now() - recheckStart;
  const items = ordered.filter((r) => open.has(r.id));

  return {
    pathId: path.id,
    items,
    timing: {
      pathId: path.id,
      encoderId: path.encoderId,
      backend: path.backend,
      generation: adapter.generation,
      queryCacheEnabled: false,
      outcome: span.outcome,
      stage: span.stage,
      fallback,
      interrupted: span.interrupted,
      elapsedLowerBoundMs: span.elapsedLowerBoundMs,
      reserveMs: span.reserveMs,
      embedMs: span.embedMs,
      lookupMs: span.lookupMs,
      resolveMs: span.resolveMs,
      fusionMs,
      decorateMs: 0,
      aclRecheckMs,
      totalMs: Date.now() - start,
    },
    diagnostics: {
      rawMatchedIds: span.rawMatchedIds,
      semanticIds: meaning ? meaning.map((r) => r.a.id) : [],
      filteredOutCount: span.filteredOutCount,
      eligibleCount,
      pinnedById: false,
    },
  };
}

export type LibraryBenchMatrixQuery = {
  queryId: string;
  q: string;
  visibilityTier: VisibilityTier;
  language: BenchLanguage;
  queryType: BenchQueryType;
  relevantIds: readonly string[];
  expectedPinId?: string | null;
  precomputedVectors?: Partial<
    Record<LibraryEncoderId, readonly number[] | Float32Array>
  >;
};

export type LibraryBenchMatrixResult = {
  report: BenchMatrixReport;
  trials: BenchTrial[];
  executionOrder: { queryId: string; pathId: LibraryBenchPathId }[];
};

function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

/**
 * Run all 4 staging comparison paths in randomized alternating order across a
 * query set, capturing exact eligible top-K and shared post-filter starvation
 * diagnostics. Fails closed (null) when `search.semantic_library` is off.
 */
export async function runLibraryBenchMatrix(
  env: Env,
  caller: Caller,
  input: {
    queries: readonly LibraryBenchMatrixQuery[];
    limit?: number;
    spaceId?: string;
    excludeMemory?: boolean;
    credential?: SearchCredential;
    mode?: "live" | "lookup_only";
    minScoreOverrides?: Partial<Record<LibraryEncoderId, number | null>>;
    vectors?: LibraryBenchVectorStores;
    seed?: number;
    blockSize?: number;
  },
): Promise<LibraryBenchMatrixResult | null> {
  if (caller.kind !== "user") return null;
  if (!(await librarySearchEnabled(env))) return null;

  const seed = input.seed ?? 5706;
  const rng = seededRng(seed);
  const trials: BenchTrial[] = [];
  const executionOrder: { queryId: string; pathId: LibraryBenchPathId }[] = [];

  for (const qItem of input.queries) {
    const order = shuffleWithRng(BENCH_PATHS, rng);
    const localHitsByEncoder = new Map<LibraryEncoderId, string[]>();
    const sharedResults: {
      encoderId: LibraryEncoderId;
      trialIndex: number;
      semanticIds: string[];
      filteredOutCount: number;
    }[] = [];

    for (const path of order) {
      executionOrder.push({ queryId: qItem.queryId, pathId: path.id });
      const res = await runLibraryBenchQuery(env, caller, {
        pathId: path.id,
        q: qItem.q,
        limit: input.limit,
        spaceId: input.spaceId,
        excludeMemory: input.excludeMemory,
        credential: input.credential,
        mode: input.mode,
        precomputedQueryVector: qItem.precomputedVectors?.[path.encoderId],
        minScoreOverride: input.minScoreOverrides?.[path.encoderId],
        vectors: input.vectors,
      });
      if (!res) continue;
      const returnedIds = res.items.map((i) => i.id);
      const trial: BenchTrial = {
        queryId: qItem.queryId,
        pathId: path.id,
        visibilityTier: qItem.visibilityTier,
        language: qItem.language,
        queryType: qItem.queryType,
        relevantIds: qItem.relevantIds,
        returnedIds,
        expectedPinId: qItem.expectedPinId,
        timing: res.timing,
      };
      const idx = trials.push(trial) - 1;
      if (path.backend === "local" && !res.timing.fallback) {
        localHitsByEncoder.set(path.encoderId, res.diagnostics.semanticIds);
      } else if (path.backend === "shared" && !res.timing.fallback) {
        sharedResults.push({
          encoderId: path.encoderId,
          trialIndex: idx,
          semanticIds: res.diagnostics.semanticIds,
          filteredOutCount: res.diagnostics.filteredOutCount,
        });
      }
    }

    // Attach starvation diagnosis comparing shared post-filter ordering to
    // exact eligible top-K for the same encoder and query.
    for (const s of sharedResults) {
      const exactEligible = localHitsByEncoder.get(s.encoderId);
      if (!exactEligible) continue;
      const target = trials[s.trialIndex];
      if (!target) continue;
      target.starvation = diagnoseStarvation(
        exactEligible,
        s.semanticIds,
        qItem.relevantIds,
        s.filteredOutCount,
      );
    }
  }

  return {
    report: analyzeBenchMatrix(trials, {
      seed,
      blockSize: input.blockSize,
    }),
    trials,
    executionOrder,
  };
}
