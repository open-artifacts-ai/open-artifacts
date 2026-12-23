import { and, eq, type SQL, sql } from "drizzle-orm";
import type { Caller } from "../auth/authz.js";
import { artifacts, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logInfo, logWarn } from "../log.js";
import {
  type MemoryCredential,
  memoryReadCredentialGuardSql,
  verifyMemoryReadCredential,
} from "../mcp/memory-auth.js";
import {
  embedLibraryQuery,
  LIBRARY_DEADLINE_MS,
  LIBRARY_MIN_SCORE,
  LIBRARY_SOURCE,
  LIBRARY_VECTOR_PREFIX,
  LIBRARY_WINDOW,
  LibraryPaused,
  type MatchKind,
  pauseIfAllowance,
  reserveLibraryQuery,
} from "../services/library-search.js";
import { listFilterSql } from "./authz-sql.js";
import { pageDb } from "./db.js";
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
export const pageVectorSql = (): SQL<string | null> =>
  sql<
    string | null
  >`(select ls.active_id from library_search_state ls where ls.artifact_id = ${artifacts.id})`;

/** The start of a page's text, for a hit that has no matching words to show. */
export const pageOpeningSql = (): SQL<string> =>
  sql<string>`coalesce((select substr(s.body, 1, 400) from artifact_search s where s.rowid = ${artifacts}.rowid), '')`;

/**
 * The pages nearest in meaning, best first, or null when the keyword list has
 * to stand alone: over quota, paused, any error, or past the deadline. The
 * index only proposes vector IDs. `resolve` reads their pages under the
 * caller's live access and filters, inside the same deadline, so a page this
 * caller cannot open never takes a rank, a count or a log line.
 */
export async function semanticPages<T extends { vector: string | null }>(
  env: Env,
  userId: string,
  q: string,
  resolve: (vectorIds: string[]) => Promise<T[]>,
): Promise<T[] | null> {
  const index = env.RECALL_INDEX;
  if (!index || !env.AI || !userId) return null;
  const start = Date.now();
  let stage: "reserve" | "embed" | "query" | "resolve" = "reserve";
  let outcome: "ok" | "timeout" | "paused" | "error" = "error";
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Error("library_timeout");
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(late);
    }, LIBRARY_DEADLINE_MS);
  });
  // Checked before every remote call: a late step never starts the next one.
  const next = (s: typeof stage) => {
    if (expired) throw late;
    stage = s;
  };
  const run = async () => {
    await reserveLibraryQuery(env, userId, start);
    next("embed");
    const vector = await embedLibraryQuery(env, q);
    next("query");
    const { matches } = await index.query(vector, {
      topK: LIBRARY_WINDOW,
      returnMetadata: "none",
      returnValues: false,
      filter: { s: LIBRARY_SOURCE },
    });
    const rank = new Map<string, number>();
    for (const m of [...matches].sort((a, b) => b.score - a.score))
      if (
        Number.isFinite(m.score) &&
        m.score >= LIBRARY_MIN_SCORE &&
        m.id.startsWith(LIBRARY_VECTOR_PREFIX) &&
        !rank.has(m.id)
      )
        rank.set(m.id, rank.size);
    next("resolve");
    if (!rank.size) return [];
    const at = (r: T) => rank.get(r.vector ?? "") ?? rank.size;
    return (await resolve([...rank.keys()])).sort((a, b) => at(a) - at(b));
  };
  try {
    const found = await Promise.race([run(), deadline]);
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
    // No query, no page and no candidate count: those would tell what exists.
    logInfo("library_search_timing", {
      outcome,
      stage,
      totalMs: Date.now() - start,
    });
  }
}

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
  opts: { excludeMemory?: boolean; credential?: MemoryCredential },
): Promise<Set<string>> {
  if (was.kind !== "user") return new Set();
  const { credential } = opts;
  const allow = { allowWorkspace: true };
  const who = credential
    ? callerFromFresh(
        was,
        await verifyMemoryReadCredential(env, was.user.id, credential, allow),
      )
    : await callerNow(env, was);
  if (who?.kind !== "user")
    throw new ApiError("unauthorized", "Login required");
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
        credential
          ? sqlFromGuard(
              memoryReadCredentialGuardSql(env, who.user.id, credential, allow),
            )
          : undefined,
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
