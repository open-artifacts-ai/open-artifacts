import { isId } from "@oa/shared";
import { and, type SQL, sql } from "drizzle-orm";
import type { Caller } from "../auth/authz.js";
import { artifacts } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  fuseLibrary,
  isNaturalLanguage,
  LIBRARY_WINDOW,
  type MatchKind,
} from "../services/library-search.js";
import {
  encodeOffset,
  MAX_OFFSET,
  type SearchProjection,
} from "../services/search.js";
import type { PageDb } from "./db.js";
import {
  type LibraryResults,
  localMatches,
  matchedPagesSql,
  prefetchLocalCandidates,
  type RowsQuery,
  readLibraryResults,
  saveLibraryResults,
  semanticPages,
} from "./library-lookup.js";
import { notSealedPageSql } from "./sealed.js";

/**
 * A cursor into a fused result (#5705): the stored order's ID and the place
 * in it. Places past the stored pages count on into the keyword list, from
 * where the fused window ended.
 */
const LIBRARY_CURSOR = /^h\.([0-9a-f]{32})\.(\d{1,4})$/;
type LibraryCursor = { id: string; at: number };
const encodeLibraryCursor = (c: LibraryCursor) => `h.${c.id}.${c.at}`;
export function decodeLibraryCursor(s: string): LibraryCursor | null {
  const m = LIBRARY_CURSOR.exec(s);
  return m ? { id: m[1] as string, at: Number(m[2]) } : null;
}

const onlyIds = (ids: string[]): SQL =>
  sql`${artifacts.id} in (select value from json_each(${JSON.stringify(ids)}))`;

/** What fusion reads of a search row; the caller keeps the rest. */
type Row = {
  a: { id: string; title: string; updatedAt: number };
  vector: string | null;
};
/** One page of rows, each with the cursor place just after it. */
type Slice<T> = {
  rows: { r: T; at: number; kind?: MatchKind }[];
  start: number;
  /** The cursor place after this page, or null at the end. */
  next: number | null;
  cursor: (at: number) => string | null;
};

type SearchRequest<T> = {
  q: string;
  m: string | null;
  cursor?: string;
  limit: number;
  /** The place in the keyword list, when that is what answers. */
  offset: number;
  /** Everything besides `q` that decides the result, to bind the cursor. */
  scope: unknown;
  /** The answer may be cut to a byte budget, and then needs a cursor. */
  mayTrim: boolean;
  /** False: a filter or sort that keeps keyword order. */
  fusable: boolean;
  /** Optional Worker execution context to keep cold-isolate vector warm-up alive past the 350ms deadline. */
  ctx?: Pick<ExecutionContext, "waitUntil">;
  rows: (
    m: string | null,
    offset: number,
    limit: number,
    only?: SQL,
    /** Another database to run the same statement on (#5706). */
    db?: PageDb,
    /** Candidate columns in place of the rows (#5706). */
    project?: SearchProjection,
  ) => RowsQuery<T>;
};

/**
 * Library search with `search.semantic_library` on (#5705). Null: this
 * request is keyword only and takes the path below, unchanged. `rows` runs
 * the one search SELECT with every filter and access rule of the request, so
 * a page found by meaning passes exactly what a keyword hit passes, and
 * never a sealed page.
 */
async function librarySlice<T extends Row>(
  env: Env,
  who: Caller & { kind: "user" },
  o: SearchRequest<T>,
): Promise<Slice<T> | null> {
  const { q, m, limit, rows } = o;
  const scope = [q, o.scope];
  const text = q.trim();
  /** The page at `at` of a stored or fresh order. */
  const slice = async (
    results: LibraryResults,
    at: number,
    cursorId: () => Promise<string | null>,
    known: Map<string, T> = new Map(),
  ): Promise<Slice<T> | null> => {
    const { hits, tail } = results;
    const after = async (next: number | null) => {
      const id = next !== null || o.mayTrim ? await cursorId() : "";
      if (id === null) return null;
      return {
        next,
        cursor: (n: number) =>
          n - hits.length + LIBRARY_WINDOW > MAX_OFFSET
            ? null
            : encodeLibraryCursor({ id, at: n }),
      };
    };
    if (at < hits.length) {
      const part = hits.slice(at, at + limit);
      const missing = part.filter((h) => !known.has(h.id));
      const read = async (words: boolean) => {
        const ids = missing
          .filter((h) => (h.kind !== "semantic") === words)
          .map((h) => h.id);
        return ids.length
          ? rows(
              words ? m : null,
              0,
              ids.length,
              words ? onlyIds(ids) : and(onlyIds(ids), notSealedPageSql()),
            )
          : [];
      };
      for (const r of (await Promise.all([read(true), read(false)])).flat())
        known.set(r.a.id, r);
      const end = at + part.length;
      const place = await after(end < hits.length || tail ? end : null);
      return (
        place && {
          ...place,
          start: at,
          rows: part.flatMap(({ id, kind }, i) => {
            const r = known.get(id);
            return r ? [{ r, kind, at: at + i + 1 }] : [];
          }),
        }
      );
    }
    if (!tail) return { rows: [], start: at, next: null, cursor: () => null };
    const found = await rows(m, at - hits.length + LIBRARY_WINDOW, limit);
    const shown = new Set(hits.map((h) => h.id));
    const place = await after(found.length > limit ? at + limit : null);
    return (
      place && {
        ...place,
        start: at,
        rows: found
          .slice(0, limit)
          .flatMap((r, i) =>
            shown.has(r.a.id)
              ? []
              : [{ r, kind: "keyword" as const, at: at + i + 1 }],
          ),
      }
    );
  };

  if (o.cursor !== undefined) {
    const c = decodeLibraryCursor(o.cursor);
    if (!c) return null;
    const results = await readLibraryResults(env, who.user.id, scope, c.id);
    // Expired, or not this member's search: start again from the first page.
    if (!results)
      throw new ApiError("bad_request", "Invalid cursor", {
        path: "cursor",
        reason: "invalid",
      });
    return slice(results, c.at, async () => c.id);
  }

  if (!o.fusable || !m) return null;
  // A page's own ID finds that page. Words cannot: the ID is not indexed.
  if (isId(text)) {
    const [[pinned], list] = await Promise.all([
      rows(null, 0, 1, onlyIds([text])),
      rows(m, 0, limit),
    ]);
    if (!pinned) return null;
    const rest = list
      .map((r, i) => ({ r, at: i + 1 }))
      .filter(({ r }) => r.a.id !== text);
    const shown = [{ r: pinned, at: 0 }, ...rest].slice(0, limit);
    let at = shown.at(-1)?.at ?? 0;
    // Advance past the pinned item if it sits at `at` (e.g. offset 0 when
    // limit === 1, or offset 1 when `list[1]` is the pinned page).
    while (at < list.length && list[at]?.a.id === text) at++;
    const hasMore = list.slice(at).some((r) => r.a.id !== text);
    return {
      rows: shown,
      start: 0,
      next: hasMore ? at : null,
      cursor: encodeOffset,
    };
  }
  if (!isNaturalLanguage(text)) return null;

  // Meaning first in line: its quota statement is one row, and the keyword
  // scan would hold it up on a database that runs one statement at a time.
  // On self-hosted D1, semanticPages overlaps lightweight ACL IDs with quota
  // reservation and hydrates only cache-missing vectors concurrently with embed.
  const [meaning, keyword] = await Promise.all([
    semanticPages(
      env,
      who.user.id,
      text,
      (ids) => rows(null, 0, ids.length, matchedPagesSql(ids)),
      {
        prefetchLocal: (adapter) =>
          prefetchLocalCandidates(env, rows, adapter, o.ctx),
        localMatches: (vector, adapter, shouldAbort, prefetch, onResolve) =>
          localMatches(env, rows, vector, adapter, shouldAbort, {
            prefetch,
            onResolve,
          }),
      },
    ),
    rows(m, 0, LIBRARY_WINDOW),
  ]);
  const keywordOnly = (): Slice<T> => ({
    rows: keyword.slice(0, limit).map((r, i) => ({ r, at: i + 1 })),
    start: 0,
    next: keyword.length > limit ? limit : null,
    cursor: encodeOffset,
  });
  if (!meaning?.length) return keywordOnly();
  const list = keyword.slice(0, LIBRARY_WINDOW);
  const candidate = ({ a }: T) => ({
    id: a.id,
    title: a.title,
    updatedAt: a.updatedAt,
  });
  const results: LibraryResults = {
    hits: fuseLibrary(text, list.map(candidate), meaning.map(candidate)),
    tail: keyword.length > LIBRARY_WINDOW,
  };
  return (
    (await slice(
      results,
      0,
      () => saveLibraryResults(env, who.user.id, scope, results),
      new Map([...meaning, ...list].map((r) => [r.a.id, r])),
    )) ?? keywordOnly()
  );
}

/**
 * The rows of one search page. `fused` rows waited on the model, so access
 * has to be checked once more before they go out. Without `library` this is
 * the keyword search alone, exactly as before #5705.
 */
export async function searchSlice<T extends Row>(
  env: Env,
  who: Caller & { kind: "user" },
  o: SearchRequest<T> & { library: boolean },
): Promise<Slice<T> & { fused: boolean }> {
  const found = o.library ? await librarySlice(env, who, o) : null;
  if (found) return { ...found, fused: true };
  const { offset, limit } = o;
  const rows = await o.rows(o.m, offset, limit);
  return {
    fused: false,
    rows: rows.slice(0, limit).map((r, i) => ({ r, at: offset + i + 1 })),
    start: offset,
    next: rows.length > limit ? offset + limit : null,
    cursor: (at) => (at <= MAX_OFFSET ? encodeOffset(at) : null),
  };
}
