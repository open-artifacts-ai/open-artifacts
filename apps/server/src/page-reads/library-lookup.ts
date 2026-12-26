import { and, eq, type SQL, sql } from "drizzle-orm";
import { type Caller, callerOf, capOfCaller } from "../auth/authz.js";
import { isSessionRevoked } from "../auth/session.js";
import { artifacts, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logInfo, logWarn } from "../log.js";
import {
  type MemoryCredential,
  memoryReadCredentialGuardSql,
  verifyMemoryReadCredential,
} from "../mcp/memory-auth.js";
import type { RankingDatabase } from "../multitenant/d1.js";
import {
  LIBRARY_DEADLINE_MS,
  LIBRARY_WINDOW,
  LibraryPaused,
  type MatchKind,
  pauseIfAllowance,
  reserveLibraryQuery,
} from "../services/library-search.js";
import {
  type ExactRankHit,
  embedWithAdapter,
  LIBRARY_ADAPTER,
  type LibraryEncoderAdapter,
  type LibrarySemanticSpan,
  type LibraryStage,
  normalizeFloat32,
  sanitizeTimingLog,
} from "../services/library-search-adapters.js";
import {
  clearLocalVectorCacheForTests,
  decodeHexVector,
  getCachedLocalVector,
  LIBRARY_MAX_PAGES,
  libraryRanking,
  RANKED_SLOT,
  setCachedLocalVector,
} from "../services/library-vectors.js";
import type { SearchProjection } from "../services/search.js";
import { getUser, getUserWithEpoch } from "../services/users.js";
import { listFilterSql } from "./authz-sql.js";
import { type PageDb, pageDb } from "./db.js";
import {
  callerFromFresh,
  callerNow,
  callerShareOn,
  sameUserSql,
  sqlFromGuard,
} from "./guard.js";
import { notSealedPageSql } from "./sealed.js";

/** Pages whose CURRENT text one of these vectors was made from. Never sealed. */
export const matchedPagesSql = (vectorIds: string[]): SQL =>
  sql`${artifacts.id} in (select ls.artifact_id from library_search_state ls
    where ls.active_id in (select value from json_each(${JSON.stringify(vectorIds)}))
      and ls.indexed_seq = ls.source_seq
      and not exists (select 1 from library_search_changes lc where lc.artifact_id = ls.artifact_id))
    and ${notSealedPageSql()}`;

/** The page's own vector ID, to put matched pages back in index order. */
export const pageVectorSql = () =>
  sql<
    string | null
  >`(select ls.active_id from library_search_state ls where ls.artifact_id = ${artifacts.id})`.as(
    "library_vector_id",
  );

/** The start of a page's text, for a hit that has no matching words to show. */
export const pageOpeningSql = (): SQL<string> =>
  sql<string>`coalesce((select substr(s.body, 1, 400) from artifact_search s where s.rowid = ${artifacts}.rowid), '')`;

/** The search SELECT of one request, ready to run or to read as SQL. */
export type RowsQuery<T> = Promise<T[]> & {
  toSQL(): { sql: string; params: unknown[] };
};
type Rows<T> = (
  m: string | null,
  offset: number,
  limit: number,
  only?: SQL,
  db?: PageDb,
  project?: SearchProjection,
) => RowsQuery<T>;

type Candidate = {
  id: string;
  vector: number[] | string | null;
  model: string | null;
  dims: number | null;
  page: string;
};

type CandidateId = {
  id: string;
  page: string;
};

/** How many candidates one D1 read brings to the Worker. */
const CANDIDATE_PAGE = 2000;
/** Max missing vector IDs hydrated per D1 statement on a cold/partial cache miss. */
const VECTOR_FETCH_CHUNK = 2000;

/**
 * Ranked live-ACL resolve projection for D1 (#5706): joins ALL score-qualified
 * vector IDs in descending semantic rank order (`json_each.key`) against
 * `library_search_state` inside the request's own live-ACL search SELECT,
 * ordered by semantic rank and capped at `LIBRARY_WINDOW` in one D1 round-trip.
 * Even bulk mid-embed revocations (e.g. a whole folder) never crowd out
 * readable runner-ups, and D1 never hydrates more than `LIBRARY_WINDOW` rows.
 */
const rankedMatchedProjection = (vectorIds: string[]): SearchProjection => ({
  table: sql`(select ls.artifact_id as artifact_id, cast(je.key as integer) as rank
    from json_each(${JSON.stringify(vectorIds)}) je
    join library_search_state ls on ls.active_id = je.value
    where ls.indexed_seq = ls.source_seq
      and not exists (select 1 from library_search_changes lc where lc.artifact_id = ls.artifact_id)) mr`,
  on: sql`mr.artifact_id = ${artifacts.id}`,
  order: sql`mr.rank`,
});

/**
 * Self-hosted D1 single-tenant path only: hosted WorkspaceDbDO (`rankedRead`)
 * already scores in-process at 0ms transfer, and `HOSTED === "1"` disables
 * isolate caching completely so shared multi-tenant isolates hold zero
 * cross-install vector state.
 */
const useIsolateVectorCache = (env: Env): boolean =>
  !(env.DB as RankingDatabase).rankedRead && env.HOSTED !== "1";

export { clearLocalVectorCacheForTests };

/**
 * Pages with a vector of this encoder that matchedPagesSql would serve, on
 * record to stay. Applied directly to the joined `library_search_state ls`
 * alias so SQLite does not scan the table twice.
 */
const rankablePagesSql = (adapter: LibraryEncoderAdapter): SQL =>
  sql`ls.active_id is not null and ls.indexed_seq = ls.source_seq
    and ls.vector is not null
    and ls.vector_model = ${adapter.generation} and ls.vector_dims = ${adapter.dimensions}
    and not exists (select 1 from library_search_changes lc where lc.artifact_id = ls.artifact_id)
    and exists (select 1 from recall_vectors rv where rv.vector_id = ls.active_id)
    and not exists (select 1 from user_word_vector_deletes vd where vd.vector_id = ls.active_id)
    and ${notSealedPageSql()}`;

const candidateProjection = (ranked: boolean): SearchProjection => ({
  // The request's own search SELECT, asked for these columns alone.
  // WorkspaceDbDO reads raw BLOBs directly in-process; D1 expands raw BLOBs
  // into JSON byte arrays, so hex(ls.vector) avoids megabytes of JSON numbers.
  columns: {
    id: sql`ls.active_id`.as("vector_id"),
    vector: ranked
      ? sql`ls.vector`.as("vector")
      : sql`hex(ls.vector)`.as("vector"),
    model: sql`ls.vector_model`.as("vector_model"),
    dims: sql`ls.vector_dims`.as("vector_dims"),
    page: sql`ls.artifact_id`.as("page_id"),
  } as never,
  table: sql`library_search_state ls`,
  on: sql`ls.artifact_id = ${artifacts.id}`,
  order: sql`ls.artifact_id`,
});

const candidateIdProjection = (): SearchProjection => ({
  // Lightweight ACL-filtered candidate IDs for the self-hosted D1 isolate
  // vector cache (#5706): ~40 KB instead of ~4.1 MB of hex(ls.vector).
  columns: {
    id: sql`ls.active_id`.as("vector_id"),
    page: sql`ls.artifact_id`.as("page_id"),
  } as never,
  table: sql`library_search_state ls`,
  on: sql`ls.artifact_id = ${artifacts.id}`,
  order: sql`ls.artifact_id`,
});

const candidateRows = <T>(
  rows: Rows<T>,
  adapter: LibraryEncoderAdapter,
  ranked: boolean,
) => {
  // `limit` rows: searchQuery reads one more than it is asked for.
  const rankable = rankablePagesSql(adapter);
  const projection = candidateProjection(ranked);
  return (limit: number, after?: string) =>
    rows(
      null,
      0,
      limit - 1,
      after === undefined
        ? rankable
        : and(rankable, sql`ls.artifact_id > ${after}`),
      undefined,
      projection,
    );
};

const candidateIdRows = <T>(rows: Rows<T>, adapter: LibraryEncoderAdapter) => {
  const rankable = rankablePagesSql(adapter);
  const projection = candidateIdProjection();
  return (limit: number, after?: string) =>
    rows(
      null,
      0,
      limit - 1,
      after === undefined
        ? rankable
        : and(rankable, sql`ls.artifact_id > ${after}`),
      undefined,
      projection,
    );
};

/**
 * Split candidate IDs into cache hits (pinned in a per-batch map so concurrent
 * LRU eviction during `embed` cannot drop a match) and cache misses to fetch.
 */
function partitionCachedVectors(
  ids: readonly CandidateId[],
  adapter: LibraryEncoderAdapter,
): { vectors: Map<string, Float32Array>; missing: string[] } {
  const vectors = new Map<string, Float32Array>();
  const missing: string[] = [];
  const seenMissing = new Set<string>();
  for (const r of ids) {
    if (!r.id?.startsWith(adapter.vectorPrefix)) continue;
    if (vectors.has(r.id) || seenMissing.has(r.id)) continue;
    const hit = getCachedLocalVector(
      adapter.generation,
      r.id,
      adapter.dimensions,
    );
    if (hit !== undefined) {
      vectors.set(r.id, hit);
    } else {
      seenMissing.add(r.id);
      missing.push(r.id);
    }
  }
  return { vectors, missing };
}

/**
 * Fetch only cache-missing immutable vectors by `active_id` (unique index
 * lookup), decode each into a unit-length Float32Array, populate BOTH the
 * bounded isolate LRU cache and the caller's per-batch `target` map.
 */
async function fetchMissingVectors(
  env: Env,
  adapter: LibraryEncoderAdapter,
  missingIds: readonly string[],
  target: Map<string, Float32Array> = new Map(),
): Promise<Map<string, Float32Array>> {
  if (!missingIds.length) return target;
  for (let i = 0; i < missingIds.length; i += VECTOR_FETCH_CHUNK) {
    const chunk = missingIds.slice(i, i + VECTOR_FETCH_CHUNK);
    const { results } = await env.DB.prepare(
      `select ls.active_id as id, hex(ls.vector) as vector
         from library_search_state ls
        where ls.active_id in (select value from json_each(?1))
          and ls.vector_model = ?2
          and ls.vector_dims = ?3
          and ls.vector is not null`,
    )
      .bind(JSON.stringify(chunk), adapter.generation, adapter.dimensions)
      .all<{ id: string; vector: string | null }>();
    for (const r of results) {
      if (typeof r.vector !== "string") continue;
      const decoded = decodeHexVector(r.vector, adapter.dimensions);
      if (!decoded) continue;
      setCachedLocalVector(adapter.generation, r.id, decoded);
      target.set(r.id, decoded);
    }
  }
  return target;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

type CachedBatchResult = {
  ids: CandidateId[];
  /** Per-batch snapshot of both cache hits and fetched misses (immune to concurrent LRU eviction). */
  vectors: Map<string, Float32Array>;
};

/** Handle for an in-flight read-only D1 candidate prefetch (#5706). */
export type CandidatePrefetch =
  | {
      readonly mode: "cached";
      /** Called ONLY after reserveLibraryQuery succeeds; hydrates missing vectors for batch 1. */
      warmVectors: () => void;
      /** Consume batch 1 (ACL-filtered IDs + any vectors fetched on cold/partial miss). */
      consumeCached: () => Promise<CachedBatchResult>;
      /** Wall-clock ms spent on D1 candidate I/O (ACL IDs + missing-vector fetches). */
      elapsedMs: (now?: number) => number;
      /** Track elapsed ms for subsequent batches beyond CANDIDATE_PAGE. */
      beginBatch: () => () => void;
    }
  | {
      readonly mode: "direct";
      /** Called ONLY after reserveLibraryQuery succeeds; starts direct hex(ls.vector) prefetch. */
      warmVectors: () => void;
      /** Consume the first direct D1 candidate batch (up to CANDIDATE_PAGE rows). */
      consumeDirect: () => Promise<Candidate[]>;
      /** Wall-clock ms spent fetching D1 candidates so far (including in-flight batches). */
      elapsedMs: (now?: number) => number;
      /** Track elapsed ms for subsequent batches beyond CANDIDATE_PAGE. */
      beginBatch: () => () => void;
    };

/**
 * Prepare D1 candidate prefetching for local ranking (#5706). Returns null on
 * hosted WorkspaceDbDO (`rankedRead` present), which ranks and resolves in one
 * RPC.
 *
 * - Self-hosted D1 (`!rankedRead && env.HOSTED !== "1"`): starts reading ONLY
 *   lightweight ACL-filtered `(active_id, artifact_id)` rows (~40 KB, zero
 *   vector BLOBs, zero AI spend) concurrently with `reserveLibraryQuery`. Once
 *   quota reservation succeeds, `warmVectors()` checks the isolate's immutable
 *   `(generation, active_id) -> Float32Array` LRU cache and fetches ONLY
 *   missing vectors concurrently with `embedWithAdapter` (and attaches cold
 *   warm-up to `ctx?.waitUntil` so a 1st-search timeout still warms the cache).
 * - Hosted without `rankedRead` (`env.HOSTED === "1"`): never reads or writes
 *   the isolate cache, and defers direct `hex(ls.vector)` prefetch until
 *   `warmVectors()` after quota reservation succeeds.
 */
export function prefetchLocalCandidates<T>(
  env: Env,
  rows: Rows<T>,
  adapter: LibraryEncoderAdapter,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): CandidatePrefetch | null {
  if ((env.DB as RankingDatabase).rankedRead) return null;
  const batchSize = Math.min(CANDIDATE_PAGE, LIBRARY_MAX_PAGES);
  let extraCompletedMs = 0;
  let activeBatchStartedAt: number | null = null;
  const beginBatch = () => {
    const batchStart = Date.now();
    activeBatchStartedAt = batchStart;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      extraCompletedMs += Math.max(0, Date.now() - batchStart);
      if (activeBatchStartedAt === batchStart) activeBatchStartedAt = null;
    };
  };

  if (useIsolateVectorCache(env)) {
    const idCandidates = candidateIdRows(rows, adapter);
    const aclStartedAt = Date.now();
    let aclSettledAt: number | null = null;
    let aclResult: Settled<CandidateId[]> | null = null;
    let warmupStartedAt: number | null = null;
    let warmupSettledAt: number | null = null;
    let warmupPromise: Promise<Settled<CachedBatchResult>> | null = null;

    // Always resolves to a Settled envelope so failed or timed-out searches
    // never leak an unhandled rejection.
    const aclSettled = new Promise<Settled<CandidateId[]>>((resolve) => {
      try {
        const query = idCandidates(batchSize) as unknown as PromiseLike<
          CandidateId[]
        >;
        query.then(
          (value) => {
            aclSettledAt = Date.now();
            aclResult = { ok: true, value };
            resolve(aclResult);
          },
          (error) => {
            aclSettledAt = Date.now();
            aclResult = { ok: false, error };
            resolve(aclResult);
          },
        );
      } catch (error) {
        aclSettledAt = Date.now();
        aclResult = { ok: false, error };
        resolve(aclResult);
      }
    });

    const startFetchForIds = (
      ids: CandidateId[],
    ): { promise: Promise<Settled<CachedBatchResult>>; fetched: boolean } => {
      const { vectors, missing } = partitionCachedVectors(ids, adapter);
      if (!missing.length) {
        return {
          promise: Promise.resolve({
            ok: true,
            value: { ids, vectors },
          }),
          fetched: false,
        };
      }
      warmupStartedAt = Date.now();
      const promise = new Promise<Settled<CachedBatchResult>>((resolve) => {
        try {
          fetchMissingVectors(env, adapter, missing, vectors).then(
            (populated) => {
              warmupSettledAt = Date.now();
              resolve({ ok: true, value: { ids, vectors: populated } });
            },
            (error) => {
              warmupSettledAt = Date.now();
              resolve({ ok: false, error });
            },
          );
        } catch (error) {
          warmupSettledAt = Date.now();
          resolve({ ok: false, error });
        }
      });
      return { promise, fetched: true };
    };

    const warmVectors = () => {
      if (warmupPromise) return;
      if (aclResult !== null) {
        if (!aclResult.ok) {
          warmupPromise = Promise.resolve(aclResult);
          return;
        }
        const { promise, fetched } = startFetchForIds(aclResult.value);
        warmupPromise = promise;
        if (fetched) ctx?.waitUntil(promise);
        return;
      }
      const pending = aclSettled.then((res) =>
        res.ok ? startFetchForIds(res.value).promise : res,
      );
      warmupPromise = pending;
      // Keeps cold-isolate vector warm-up alive past the 350ms search deadline
      // so the next search hits a warm cache. `pending` never rejects.
      ctx?.waitUntil(pending);
    };

    return {
      mode: "cached",
      warmVectors,
      consumeCached: async () => {
        if (!warmupPromise) warmVectors();
        const res = await (warmupPromise as Promise<
          Settled<CachedBatchResult>
        >);
        if (!res.ok) throw res.error;
        return res.value;
      },
      elapsedMs: (now = Date.now()) =>
        Math.max(0, (aclSettledAt ?? now) - aclStartedAt) +
        (warmupStartedAt === null
          ? 0
          : Math.max(0, (warmupSettledAt ?? now) - warmupStartedAt)) +
        extraCompletedMs +
        (activeBatchStartedAt === null
          ? 0
          : Math.max(0, now - activeBatchStartedAt)),
      beginBatch,
    };
  }

  // Hosted D1 fallback (env.HOSTED === "1" without rankedRead): zero isolate
  // cache usage, direct hex(ls.vector) prefetch started only after reserve.
  const candidates = candidateRows(rows, adapter, false);
  let startedAt: number | null = null;
  let settledAt: number | null = null;
  let settled: Promise<Settled<Candidate[]>> | null = null;

  const warmVectors = () => {
    if (settled) return;
    startedAt = Date.now();
    settled = new Promise<Settled<Candidate[]>>((resolve) => {
      try {
        const query = candidates(batchSize) as unknown as PromiseLike<
          Candidate[]
        >;
        query.then(
          (value) => {
            settledAt = Date.now();
            resolve({ ok: true, value });
          },
          (error) => {
            settledAt = Date.now();
            resolve({ ok: false, error });
          },
        );
      } catch (error) {
        settledAt = Date.now();
        resolve({ ok: false, error });
      }
    });
  };

  return {
    mode: "direct",
    warmVectors,
    consumeDirect: async () => {
      if (!settled) warmVectors();
      const res = await (settled as Promise<Settled<Candidate[]>>);
      if (!res.ok) throw res.error;
      return res.value;
    },
    elapsedMs: (now = Date.now()) =>
      (startedAt === null ? 0 : Math.max(0, (settledAt ?? now) - startedAt)) +
      extraCompletedMs +
      (activeBatchStartedAt === null
        ? 0
        : Math.max(0, now - activeBatchStartedAt)),
    beginBatch,
  };
}

export type LocalMatchesOptions = {
  /** First D1 candidate batch started concurrently with reserve + embed. */
  prefetch?: CandidatePrefetch | null;
  /** Called immediately before Hop 4 (D1 matched-page hydration) starts. */
  onResolve?: () => void;
};

/**
 * Rank the local vectors of the pages this request may read and read the best
 * ones (#5706): one call to a workspace database, or pages of candidates and
 * then one read on D1. The candidates are the rows of the request's own search
 * SELECT, so every filter and access rule applies before anything is ranked.
 * A page with no vector yet is left to keyword search.
 */
export async function localMatches<T extends { vector: string | null }>(
  env: Env,
  rows: Rows<T>,
  vector: number[],
  adapter: LibraryEncoderAdapter,
  shouldAbort?: () => boolean,
  opts?: LocalMatchesOptions,
): Promise<T[]> {
  const spec = {
    query: vector,
    model: adapter.generation,
    prefix: adapter.vectorPrefix,
    minScore: adapter.minScore,
    topK: LIBRARY_WINDOW,
  };
  const ranked = (env.DB as RankingDatabase).rankedRead;
  const candidates = candidateRows(rows, adapter, Boolean(ranked));
  const ordered = (found: T[], ids: string[]) => {
    const rank = new Map(ids.map((id, i) => [id, i]));
    const at = (r: T) => rank.get(r.vector ?? "") ?? rank.size;
    return found.sort((a, b) => at(a) - at(b));
  };

  if (ranked) {
    let ids: string[] = [];
    // Unguessable, so no filter value of the request can stand for it.
    const slot = `${RANKED_SLOT}:${crypto.randomUUID()}`;
    // Stands in for the database for one statement: drizzle maps the rows.
    const replay = {
      prepare: (text: string) => ({
        bind: (...params: unknown[]) => ({
          raw: async () => {
            const found = await ranked(
              candidates(LIBRARY_MAX_PAGES).toSQL(),
              { sql: text, params },
              params.indexOf(JSON.stringify([slot])),
              spec,
            );
            ids = found.ids;
            return found.rows;
          },
        }),
      }),
    } as unknown as D1Database;
    const found = await rows(
      null,
      0,
      LIBRARY_WINDOW,
      matchedPagesSql([slot]),
      pageDb({ DB: replay }),
    );
    return ordered(found, ids);
  }

  // Keep all score-qualified candidates on D1 so live ACL filtering in
  // `rankedMatchedProjection` resolves the top LIBRARY_WINDOW readable hits
  // in one D1 round-trip without mid-embed revocations crowding out runner-ups.
  const d1Spec = { ...spec, topK: LIBRARY_MAX_PAGES };
  const resolveRanked = async (matchedIds: string[]): Promise<T[]> => {
    if (!matchedIds.length) return [];
    opts?.onResolve?.();
    const resolved = await rows(
      null,
      0,
      LIBRARY_WINDOW,
      notSealedPageSql(),
      undefined,
      rankedMatchedProjection(matchedIds),
    );
    return ordered(resolved, matchedIds).slice(0, LIBRARY_WINDOW);
  };

  if (useIsolateVectorCache(env)) {
    const idCandidates = candidateIdRows(rows, adapter);
    const ranking = libraryRanking(d1Spec);
    let after: string | undefined;
    for (let scanned = 0; scanned < LIBRARY_MAX_PAGES; ) {
      if (shouldAbort?.()) return [];
      const batchSize = Math.min(CANDIDATE_PAGE, LIBRARY_MAX_PAGES - scanned);
      let ids: CandidateId[];
      let vectors: Map<string, Float32Array>;
      if (scanned === 0 && opts?.prefetch?.mode === "cached") {
        const batch1 = await opts.prefetch.consumeCached();
        ids = batch1.ids;
        vectors = batch1.vectors;
      } else {
        const endBatch = opts?.prefetch?.beginBatch();
        try {
          ids = (await idCandidates(
            batchSize,
            after,
          )) as unknown as CandidateId[];
          if (shouldAbort?.()) return [];
          const { vectors: batchVectors, missing } = partitionCachedVectors(
            ids,
            adapter,
          );
          vectors = missing.length
            ? await fetchMissingVectors(env, adapter, missing, batchVectors)
            : batchVectors;
        } finally {
          endBatch?.();
        }
      }
      if (shouldAbort?.()) return [];
      for (const r of ids) {
        const vec = vectors.get(r.id);
        if (!vec) continue;
        ranking.add(r.id, vec, adapter.generation, adapter.dimensions);
      }
      scanned += ids.length;
      if (ids.length < batchSize) break;
      after = ids[ids.length - 1]?.page;
      if (!after) break;
    }
    if (shouldAbort?.()) return [];
    return resolveRanked(ranking.result());
  }

  const ranking = libraryRanking(d1Spec);
  let after: string | undefined;
  for (let scanned = 0; scanned < LIBRARY_MAX_PAGES; ) {
    if (shouldAbort?.()) return [];
    const batchSize = Math.min(CANDIDATE_PAGE, LIBRARY_MAX_PAGES - scanned);
    let found: Candidate[];
    if (scanned === 0 && opts?.prefetch?.mode === "direct") {
      found = await opts.prefetch.consumeDirect();
    } else {
      const endBatch = opts?.prefetch?.beginBatch();
      try {
        found = (await candidates(batchSize, after)) as unknown as Candidate[];
      } finally {
        endBatch?.();
      }
    }
    if (shouldAbort?.()) return [];
    for (const r of found) ranking.add(r.id, r.vector, r.model, r.dims);
    scanned += found.length;
    if (found.length < batchSize) break;
    after = found[found.length - 1]?.page as string;
  }
  if (shouldAbort?.()) return [];
  return resolveRanked(ranking.result());
}

/** Optional overrides used solely by the staging 4-path benchmark (#5706). */
export type SemanticPagesOptions<T = never> = {
  /** Production: starts read-only D1 candidate prefetch alongside reserve + embed. */
  prefetchLocal?: (adapter: LibraryEncoderAdapter) => CandidatePrefetch | null;
  /** Production: ranks the workspace's own vectors; no index is asked. */
  localMatches?: (
    vector: number[],
    adapter: LibraryEncoderAdapter,
    shouldAbort: () => boolean,
    prefetch?: CandidatePrefetch | null,
    onResolve?: () => void,
  ) => Promise<T[]>;
  adapter?: LibraryEncoderAdapter;
  index?: Vectorize;
  /** When null, disables score cutoff for uncalibrated challenger models. */
  minScoreOverride?: number | null;
  /** Precomputed query vector for lookup-only frozen trials. */
  precomputedQueryVector?: readonly number[] | Float32Array;
  /** Skip durable quota reservation (only valid for lookup-only trials). */
  skipReserve?: boolean;
  /** Workspace exact scan callback; receives validated query vector. */
  localRank?: (
    queryVector: readonly number[] | Float32Array,
    adapter: LibraryEncoderAdapter,
  ) => Promise<ExactRankHit[]>;
  /** Receives per-stage timing breakdown; never logged in production logs. */
  onSpan?: (span: LibrarySemanticSpan) => void;
};

/**
 * The pages nearest in meaning, best first, or null when the keyword list has
 * to stand alone: over quota, paused, any error, or past the deadline. The
 * ranking only proposes vector IDs. `resolve` reads their pages under the
 * caller's live access and filters, inside the same deadline, so a page this
 * caller cannot open never takes a rank, a count or a log line.
 */
export async function semanticPages<T extends { vector: string | null }>(
  env: Env,
  userId: string,
  q: string,
  resolve: (vectorIds: string[]) => Promise<T[]>,
  opts?: SemanticPagesOptions<T>,
): Promise<T[] | null> {
  const adapter = opts?.adapter ?? LIBRARY_ADAPTER;
  const index = opts?.index ?? env[adapter.indexBinding];
  const useLocal = typeof opts?.localRank === "function";
  const hasPrecomputed = opts?.precomputedQueryVector !== undefined;
  if (
    (!useLocal && !opts?.localMatches && !index) ||
    (!hasPrecomputed && !env.AI) ||
    !userId
  )
    return null;
  const start = Date.now();
  let stage: LibraryStage = "reserve";
  let outcome: "ok" | "timeout" | "paused" | "error" = "error";
  let expired = false;
  let embedAt: number | undefined;
  let queryAt: number | undefined;
  let resolveAt: number | undefined;
  let stageStartedAt = start;
  let rawMatchedIds: string[] = [];
  let filteredOutCount = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Error("library_timeout");
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(late);
    }, LIBRARY_DEADLINE_MS);
  });
  // Checked before every remote call: a late step never starts the next one.
  const next = (s: LibraryStage) => {
    if (expired) throw late;
    const now = Date.now();
    stage = s;
    stageStartedAt = now;
    if (s === "embed") embedAt = now;
    else if (s === "query") queryAt = now;
    else if (s === "resolve") resolveAt = now;
  };
  const minScore =
    opts?.minScoreOverride !== undefined
      ? opts.minScoreOverride
      : adapter.minScore;
  const floor = minScore === null ? Number.NEGATIVE_INFINITY : minScore;
  const prefetchRef: { current: CandidatePrefetch | null } = { current: null };
  const run = async () => {
    // On self-hosted D1 (`mode: "cached"`), overlaps the lightweight read-only
    // ACL ID query (~40 KB, zero vector BLOBs, zero AI spend) with quota
    // reservation. On hosted DO (null) or `HOSTED=1` (`mode: "direct"`), does
    // zero candidate DB work before quota reservation succeeds.
    prefetchRef.current = opts?.prefetchLocal?.(adapter) ?? null;
    if (!opts?.skipReserve) {
      await reserveLibraryQuery(env, userId, start);
    }
    next("embed");
    // Only hydrate missing vectors (or start direct hex vector prefetch on
    // HOSTED=1) after quota reservation succeeds, concurrently with embed.
    prefetchRef.current?.warmVectors();
    const vector = hasPrecomputed
      ? Array.from(
          normalizeFloat32(
            opts.precomputedQueryVector as readonly number[] | Float32Array,
            adapter.dimensions,
          ),
        )
      : ((await embedWithAdapter(env, adapter, [q], "query"))[0] as number[]);
    next("query");
    if (opts?.localMatches)
      return opts.localMatches(
        vector,
        adapter,
        () => expired,
        prefetchRef.current,
        () => next("resolve"),
      );
    if (!useLocal && !index) throw new Error("library_index_unbound");
    const rank = new Map<string, number>();
    if (useLocal && opts?.localRank) {
      const hits = await opts.localRank(vector, adapter);
      rawMatchedIds = hits.map((h) => h.vectorId);
      for (const h of hits) {
        if (
          Number.isFinite(h.score) &&
          h.score >= floor &&
          h.vectorId.startsWith(adapter.vectorPrefix) &&
          !rank.has(h.vectorId)
        )
          rank.set(h.vectorId, rank.size);
      }
    } else {
      const { matches } = await (index as Vectorize).query(vector, {
        topK: LIBRARY_WINDOW,
        returnMetadata: "none",
        returnValues: false,
        filter: { s: adapter.source },
      });
      rawMatchedIds = matches.map((m) => m.id);
      for (const m of [...matches].sort((a, b) => b.score - a.score))
        if (
          Number.isFinite(m.score) &&
          m.score >= floor &&
          m.id.startsWith(adapter.vectorPrefix) &&
          !rank.has(m.id)
        )
          rank.set(m.id, rank.size);
    }
    next("resolve");
    if (!rank.size) return [];
    const at = (r: T) => rank.get(r.vector ?? "") ?? rank.size;
    const resolved = await resolve([...rank.keys()]);
    filteredOutCount = Math.max(0, rank.size - resolved.length);
    return resolved.sort((a, b) => at(a) - at(b));
  };
  const pending = run();
  // A call that finishes after the deadline has nothing awaiting it.
  pending.catch(() => undefined);
  try {
    const found = await Promise.race([pending, deadline]);
    outcome = "ok";
    return found;
  } catch (e) {
    if (e === late) outcome = "timeout";
    else if (e instanceof LibraryPaused) outcome = "paused";
    else {
      logWarn("library_search_fallback", e, { stage });
      await pauseIfAllowance(env, e, start);
    }
    return null;
  } finally {
    clearTimeout(timer);
    const end = Date.now();
    const span: LibrarySemanticSpan = {
      outcome,
      stage,
      interrupted: expired,
      elapsedLowerBoundMs: expired ? Math.max(0, end - stageStartedAt) : null,
      reserveMs: opts?.skipReserve ? 0 : (embedAt ?? end) - start,
      embedMs: hasPrecomputed
        ? 0
        : embedAt === undefined
          ? 0
          : (queryAt ?? end) - embedAt,
      lookupMs: queryAt === undefined ? 0 : (resolveAt ?? end) - queryAt,
      resolveMs: resolveAt === undefined ? 0 : end - resolveAt,
      candidatesMs: prefetchRef.current
        ? prefetchRef.current.elapsedMs(end)
        : 0,
      totalMs: end - start,
      rawMatchedIds,
      filteredOutCount,
    };
    opts?.onSpan?.(span);
    // No query, no page and no candidate count: those would tell what exists.
    logInfo("library_search_timing", sanitizeTimingLog(span));
  }
}

/** Live credential proof carried into `stillReadable()` after remote calls. */
export type SearchCredential =
  | MemoryCredential
  | { kind: "rest_pat"; tokenId: string }
  | { kind: "rest_session"; sid: string; sessionEpoch: number };

const unauthorized = () => new ApiError("unauthorized", "Login required");

/**
 * Which of these pages the caller may open right now. Search by meaning waits
 * on two remote calls, so the member, the credential and each page's access
 * are read again after everything else and before anything is returned. A
 * member or credential that is gone refuses the request.
 */
export async function stillReadable(
  env: Env,
  was: Caller,
  ids: string[],
  opts: { excludeMemory?: boolean; credential?: SearchCredential },
): Promise<Set<string>> {
  if (was.kind !== "user") return new Set();
  const { credential } = opts;
  const allow = { allowWorkspace: true };
  let who: Caller | null;
  let guard: SQL | undefined;
  if (credential?.kind === "rest_pat") {
    const [fresh, tok] = await Promise.all([
      getUser(env, was.user.id),
      env.DB.prepare(
        "select 1 as ok from tokens where id = ?1 and user_id = ?2 and revoked_at is null and scope <> 'stream' and (expires_at is null or expires_at > cast(unixepoch('subsec') * 1000 as integer))",
      )
        .bind(credential.tokenId, was.user.id)
        .first<{ ok: number }>(),
    ]);
    if (!fresh || !tok || capOfCaller(callerOf(fresh)) === "restricted")
      throw unauthorized();
    who = callerFromFresh(was, fresh);
    guard = sql`exists (select 1 from tokens tok where tok.id = ${credential.tokenId} and tok.user_id = ${was.user.id} and tok.revoked_at is null and tok.scope <> 'stream' and (tok.expires_at is null or tok.expires_at > cast(unixepoch('subsec') * 1000 as integer)))
      and exists (select 1 from users ur where ur.id = ${was.user.id} and ur.status = 'active' and not (ur.restricted_manual <> 0 or ur.restricted_sync <> 0))`;
  } else if (credential?.kind === "rest_session") {
    const [row, revoked] = await Promise.all([
      getUserWithEpoch(env, was.user.id, { cookie: true }),
      isSessionRevoked(env, credential.sid),
    ]);
    if (!row || revoked || row.sessionEpoch !== credential.sessionEpoch)
      throw unauthorized();
    who = callerFromFresh(was, row.user);
    guard = sql`exists (select 1 from users us where us.id = ${was.user.id} and us.status = 'active' and us.session_epoch = ${credential.sessionEpoch})
      and not exists (select 1 from revoked_sessions rs where rs.sid = ${credential.sid})`;
  } else if (credential) {
    who = callerFromFresh(
      was,
      await verifyMemoryReadCredential(env, was.user.id, credential, allow),
    );
    guard = sqlFromGuard(
      memoryReadCredentialGuardSql(env, was.user.id, credential, allow),
    );
  } else {
    who = await callerNow(env, was);
  }
  if (who?.kind !== "user") throw unauthorized();
  if (!ids.length) return new Set();
  const rows = await pageDb(env)
    .select({ id: artifacts.id })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        sql`${artifacts.id} in (select value from json_each(${JSON.stringify(ids)}))`,
        eq(artifacts.archived, 0),
        listFilterSql(who, "all"),
        opts.excludeMemory ? notSealedPageSql() : undefined,
        sameUserSql(who),
        guard,
      ),
    );
  return new Set(rows.map((r) => r.id));
}

// ----------------------------------------------------------- later pages

/** The fused order of one search: page IDs, and whether keywords go on after it. */
export type LibraryResults = {
  hits: { id: string; kind: MatchKind }[];
  tail: boolean;
};
const CURSOR_TTL_MS = 60 * 60 * 1000;

async function digestOf(scope: unknown): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(scope)),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Keep the order for the next pages, for an hour, for this member and exactly
 * this query. Null when it cannot be stored: the caller then answers from
 * keywords, whose cursor needs no storage.
 */
export async function saveLibraryResults(
  env: Env,
  userId: string,
  scope: unknown,
  results: LibraryResults,
  now = Date.now(),
): Promise<string | null> {
  const id = crypto.randomUUID().replaceAll("-", "");
  try {
    await env.DB.batch([
      env.DB.prepare(
        "delete from library_search_cursors where expires_at<=?1",
      ).bind(now),
      env.DB.prepare(
        "insert into library_search_cursors(id,user_id,digest,results,expires_at) values(?1,?2,?3,?4,?5)",
      ).bind(
        id,
        userId,
        await digestOf(scope),
        JSON.stringify(results),
        now + CURSOR_TTL_MS,
      ),
    ]);
    return id;
  } catch (e) {
    logWarn("library_cursor_failed", e);
    return null;
  }
}

/** Null: unknown, expired, another member's, or another query's. */
export async function readLibraryResults(
  env: Env,
  userId: string,
  scope: unknown,
  id: string,
  now = Date.now(),
): Promise<LibraryResults | null> {
  const row = await env.DB.prepare(
    "select results from library_search_cursors where id=?1 and user_id=?2 and digest=?3 and expires_at>?4",
  )
    .bind(id, userId, await digestOf(scope), now)
    .first<{ results: string }>();
  return row ? (JSON.parse(row.results) as LibraryResults) : null;
}
