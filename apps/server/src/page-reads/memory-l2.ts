import { normalizeEmail } from "@oa/auth-core";
import {
  type Comment,
  type MemoryReadComment,
  type MemoryReadInput,
  MemoryReadInputSchema,
  type MemoryReadOutput,
  type MemorySearchHit,
  type MemorySearchInput,
  MemorySearchInputSchema,
  type MemorySearchOutput,
  type MemorySearchScope,
  type MemorySource,
  type ProjectKey,
} from "@oa/shared";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { canConnect } from "../auth/agents.js";
import {
  type Access,
  authorize,
  type Caller,
  canCtx,
  capOfCaller,
  meetsLevel,
} from "../auth/authz.js";
import { evalCan } from "../auth/dafny-policy/runtime.js";
import { capsReads, isGuestRole, isTeamRole } from "../auth/policy.js";
import {
  decodeVersionFormat,
  type PhysicalFormat,
} from "../db/artifact-format.js";
import { artifacts, shares, spaces, versions } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  type MemoryCredential,
  memoryReadCredentialGuardSql,
  verifyMemoryReadCredential,
} from "../mcp/memory-auth.js";
import { runtimeStub } from "../runtime/do.js";
import type { AgentAttr } from "../services/agent-usage.js";
import {
  artifactSearch,
  pickSnippet,
  sanitizeQuery,
  stripMarks,
} from "../services/search.js";
import { keywords } from "../services/user-word-keywords.js";
import {
  fallbackReason,
  isAllowanceError,
  meaningIds,
  pauseRecall,
  RECALL_TOP_K,
  RecallPaused,
  recallAccess,
  revisionSql,
  withQueryVector,
} from "../services/user-word-recall.js";
import { levelSql, listFilterSql } from "./authz-sql.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { inheritedCommentAccessSql } from "./caps.js";
import { pageDb } from "./db.js";
import { commenterPathSql, mergedShareRoleSql } from "./grants.js";
import {
  callerFromFresh,
  callerNow,
  callerShareOn,
  readableSql,
  sameUserSql,
  sqlFromGuard,
} from "./guard.js";
import {
  EFFECTIVE_ALWAYS_ON_SQL,
  liveMemoryMemberGuard,
  MEMORY_FILE,
  parseStoredSources,
  projectFolder,
  touchMemoryUsage,
} from "./memory.js";
import { memoryMeaningIds } from "./memory-recall.js";
import { authorizePage } from "./proof.js";
import { notSealedPageSql, notSealedRaw, sealedRaw } from "./sealed.js";
import { storeCall } from "./store-call.js";

// #1218 Bitter-Lesson upgrade 2: closed-loop L2 FTS5 search (`memory_search`)
// and verbatim context reads (`memory_read`) over the caller's own accessible
// immutable records — memory pages, answered asks (Decisions), comment threads,
// and artifact versions — strictly enforcing per-user ACLs.

const ALL_SCOPES: readonly MemorySearchScope[] = [
  "memory",
  "decisions",
  "threads",
  "versions",
];
/** Safe upper bound for the returned output slice of a verbatim text read (2 MiB). */
export const MAX_ARTIFACT_READ_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_LINES = 400;
/** Strict upper bound on candidate readable artifacts inspected for historical version messages. */
export const MAX_VERSION_MSG_ARTIFACTS = 64;
/** Strict upper bound on recent versions inspected per candidate artifact (via PK range scan). */
export const MAX_VERSIONS_PER_ARTIFACT = 20;

/**
 * #4201: Viewer comment-read denial in SQL. Pure Viewers on a private page
 * (direct or folder `viewer` share only, with no owner/manager/editor level,
 * no commenter path, and no inherited space/team/public comment access) MUST
 * NOT search or read comment or decision snippets.
 */
function readableMemoryCommentsSql(
  caller: Extract<Caller, { kind: "user" }>,
): SQL {
  const email = caller.user.email ? normalizeEmail(caller.user.email) : null;
  const level = levelSql(caller);
  const shareRole = mergedShareRoleSql(email);
  const commenterPath = commenterPathSql(email);
  const inherited = inheritedCommentAccessSql(caller);
  return sql`(${level} is not null and (${level} <> 'viewer' or coalesce(${shareRole}, '') <> 'viewer' or ${commenterPath} = 1 or ${inherited} = 1))`;
}

/**
 * #4201: TS twin of `readableMemoryCommentsSql` for `memory_read` on threads
 * and decisions. Denies pure Viewers on private pages and pages with comments off.
 */
function mayReadMemoryComments(
  caller: Extract<Caller, { kind: "user" }>,
  access: Pick<
    Access,
    "level" | "shareRole" | "commenterPath" | "artifact" | "spaceRank"
  >,
): boolean {
  if (access.artifact.comments !== 1) return false;
  if (access.level !== "viewer") return true;
  if (access.shareRole !== "viewer" || access.commenterPath) return true;
  if (access.spaceRank > 0) return true;
  if (access.artifact.visibility === "public") return true;
  if (
    access.artifact.visibility === "team" &&
    isTeamRole(caller.user.role) &&
    !capsReads(capOfCaller(caller))
  ) {
    return true;
  }
  return false;
}

/**
 * Post-fetch live recheck for `memory_read` (memory pages, text artifacts, and
 * comment/decision threads): verifies live caller member/connection eligibility
 * (active, team role, non-restricted, non-directory-mismatched, non-suspended),
 * live memory credential (OAuth grant + access token or PAT, evaluated against
 * SQLite `unixepoch()`), AND live page visibility in ONE atomic D1 statement
 * AFTER fetching from R2 / DO and BEFORE returning any content.
 */
async function recheckMemoryRead(
  env: Env,
  page: string,
  was: Caller,
  mode: "memory" | "artifact" | "comments",
  credential?: MemoryCredential,
  allowWorkspace = false,
): Promise<void> {
  if (was.kind !== "user") {
    throw new ApiError("unauthorized", "Sign in first.");
  }
  const credOpts = { allowWorkspace };
  if (credential) {
    await verifyMemoryReadCredential(env, was.user.id, credential, credOpts);
  }
  const who = await callerNow(env, was);
  if (who?.kind !== "user" || !canConnect(who.user)) {
    throw new ApiError(
      "unauthorized",
      "Only active members who can connect agents can access memory.",
    );
  }
  const credGuard = credential
    ? memoryReadCredentialGuardSql(env, who.user.id, credential, credOpts)
    : undefined;
  const memberGuard = liveMemoryMemberGuard(env, who.user.id, credGuard);
  const visibilityWhere =
    mode === "memory"
      ? and(
          eq(artifacts.spaceId, who.user.id),
          sql.raw(sealedRaw("artifacts")),
          sql`artifacts.deleted_at is null`,
        )
      : mode === "comments"
        ? and(eq(artifacts.comments, 1), readableMemoryCommentsSql(who))
        : readableSql(who);
  const [row] = await pageDb(env)
    .select({ ok: sql<number>`1`.as("memory_l2_recheck") })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        eq(artifacts.id, page),
        visibilityWhere,
        sameUserSql(who),
        sqlFromGuard(memberGuard),
      ),
    )
    .limit(1);
  if (!row) {
    const okMember = await env.DB.prepare(
      `select 1 as ok where (${memberGuard.sql})`,
    )
      .bind(...memberGuard.params)
      .first<{ ok: number }>();
    if (!okMember) {
      throw new ApiError(
        "unauthorized",
        "Your memory credential or membership is no longer valid.",
      );
    }
    throw notFound();
  }
}

const bad = (message: string, path?: string) =>
  new ApiError(
    "bad_request",
    message,
    path ? { path, reason: "invalid" } : undefined,
  );

const notFound = () => new ApiError("not_found", "Not found");

const iso = (ms: number) => new Date(ms).toISOString();

const cleanSnippet = (s: string): string =>
  stripMarks(s).replace(/\s+/g, " ").trim().slice(0, 320);

function parse<T>(
  schema: {
    safeParse(v: unknown): {
      success: boolean;
      data?: T;
      error?: { issues: { message: string; path: PropertyKey[] }[] };
    };
  },
  input: unknown,
): T {
  const r = schema.safeParse(input);
  if (r.success) return r.data as T;
  const i = r.error?.issues[0];
  throw bad(i?.message ?? "invalid input", i?.path.map(String).join("."));
}

const UTF8 = new TextEncoder();
const utf8ByteLength = (s: string): number => UTF8.encode(s).byteLength;

function sliceLines(
  text: string,
  fromLine = 1,
  maxLines = DEFAULT_MAX_LINES,
  maxOutputBytes?: number,
): {
  slice: string;
  fromLine: number;
  toLine: number;
  totalLines: number;
} {
  const lines = text.split("\n");
  const totalLines = lines.length;
  const start = Math.max(1, Math.min(fromLine, Math.max(1, totalLines)));
  const end = Math.min(totalLines, start + maxLines - 1);
  const slice = lines.slice(start - 1, end).join("\n");
  if (maxOutputBytes !== undefined && utf8ByteLength(slice) > maxOutputBytes) {
    throw new ApiError(
      "too_large",
      `Requested line slice exceeds the ${maxOutputBytes} byte verbatim read limit. Pass a smaller maxLines range.`,
      { limit: maxOutputBytes },
    );
  }
  return {
    slice,
    fromLine: start,
    toLine: end,
    totalLines,
  };
}

/**
 * Streaming line-by-line scanner over a text R2 body using a streaming
 * `TextDecoder`: streams arbitrarily large valid text artifacts (> 2 MiB)
 * without buffering the full file in memory, computes exact `totalLines`,
 * and retains ONLY the requested `[fromLine .. fromLine + maxLines - 1]`
 * window in memory — enforcing exact UTF-8 byte length (`maxOutputBytes`,
 * including `\n` join separator bytes) so returned slices NEVER exceed 2 MiB.
 */
async function sliceLinesFromStream(
  body: ReadableStream<Uint8Array>,
  fromLine = 1,
  maxLines = DEFAULT_MAX_LINES,
  maxOutputBytes = MAX_ARTIFACT_READ_BYTES,
): Promise<{
  slice: string;
  fromLine: number;
  toLine: number;
  totalLines: number;
}> {
  const wantStart = Math.max(1, fromLine);
  const wantEnd = wantStart + maxLines - 1;
  const collected: string[] = [];
  let collectedBytes = 0;
  let lineNum = 1;
  let lastLine = "";
  let lastLineOverflow = false;
  let carry = "";
  let carryBytes = 0;
  let carryOverflow = false;
  const dec = new TextDecoder();
  const reader = body.getReader();

  const tooLargeError = () =>
    new ApiError(
      "too_large",
      `Requested line slice exceeds the ${maxOutputBytes} byte verbatim read limit. Pass a smaller maxLines range.`,
      { limit: maxOutputBytes },
    );

  const appendSegment = async (seg: string, inWindow: boolean) => {
    if (!seg) return;
    const segBytes = utf8ByteLength(seg);
    if (inWindow) {
      const sepBytes = collected.length > 0 ? 1 : 0;
      if (collectedBytes + sepBytes + carryBytes + segBytes > maxOutputBytes) {
        await reader.cancel().catch(() => {});
        throw tooLargeError();
      }
      carry += seg;
      carryBytes += segBytes;
      return;
    }
    // Outside the requested window: never buffer unbounded lines (e.g. a 10 MiB
    // minified line 1 when caller requested lines 2..50). Keep only up to
    // maxOutputBytes in `carry` in case wantStart clamps to the final line.
    if (carryOverflow) return;
    if (carryBytes + segBytes > maxOutputBytes) {
      carry = "";
      carryBytes = 0;
      carryOverflow = true;
    } else {
      carry += seg;
      carryBytes += segBytes;
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      const chunk = done ? dec.decode() : dec.decode(value, { stream: true });
      if (chunk.length > 0) {
        let pos = 0;
        let nl = chunk.indexOf("\n", pos);
        while (nl >= 0) {
          const inWindow = lineNum >= wantStart && lineNum <= wantEnd;
          await appendSegment(chunk.slice(pos, nl), inWindow);
          if (inWindow) {
            const sepBytes = collected.length > 0 ? 1 : 0;
            if (collectedBytes + sepBytes + carryBytes > maxOutputBytes) {
              await reader.cancel().catch(() => {});
              throw tooLargeError();
            }
            collected.push(carry);
            collectedBytes += sepBytes + carryBytes;
          }
          lastLine = carry;
          lastLineOverflow = carryOverflow;
          carry = "";
          carryBytes = 0;
          carryOverflow = false;
          lineNum++;
          pos = nl + 1;
          nl = chunk.indexOf("\n", pos);
        }
        if (pos < chunk.length) {
          const inWindow = lineNum >= wantStart && lineNum <= wantEnd;
          await appendSegment(chunk.slice(pos), inWindow);
        }
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
  const finalInWindow = lineNum >= wantStart && lineNum <= wantEnd;
  if (finalInWindow) {
    const sepBytes = collected.length > 0 ? 1 : 0;
    if (collectedBytes + sepBytes + carryBytes > maxOutputBytes) {
      throw tooLargeError();
    }
    collected.push(carry);
    collectedBytes += sepBytes + carryBytes;
  }
  lastLine = carry;
  lastLineOverflow = carryOverflow;
  const totalLines = lineNum;
  if (wantStart > totalLines) {
    if (lastLineOverflow) {
      throw new ApiError(
        "too_large",
        `Requested line slice exceeds the ${maxOutputBytes} byte verbatim read limit.`,
        { limit: maxOutputBytes },
      );
    }
    return {
      slice: lastLine,
      fromLine: totalLines,
      toLine: totalLines,
      totalLines,
    };
  }
  return {
    slice: collected.join("\n"),
    fromLine: wantStart,
    toLine: Math.min(totalLines, wantEnd),
    totalLines,
  };
}

const isTextContentType = (ct: string): boolean =>
  /^(text\/|application\/(json|javascript|ecmascript|xml|x-yaml|yaml|toml|x-sh|sql|graphql)\b|image\/svg\+xml\b|[a-z]+\/[\w.-]+\+(json|xml)\b)/i.test(
    ct,
  );

function requireConnectableUser(
  caller: Caller,
): Extract<Caller, { kind: "user" }> {
  if (caller.kind !== "user")
    throw new ApiError("unauthorized", "Sign in first.");
  if (!canConnect(caller.user))
    throw new ApiError("unauthorized", "Only members can connect agents");
  return caller;
}

// -------------------------------------------------------------- memory_search

type ScoredHit = {
  score: number;
  updatedMs: number;
  hit: MemorySearchHit;
};

const DECISION_KINDS = [
  "decision",
  "own_words_answer",
  "signoff_vote",
] as const;
const THREAD_KINDS = ["typed_comment"] as const;
const ALL_WORD_KINDS = [...DECISION_KINDS, ...THREAD_KINDS] as const;
const DECISION_KIND_SET: ReadonlySet<string> = new Set(DECISION_KINDS);

/**
 * Resolves an optional `project` filter once per `memory_search`:
 * - `undefined` -> no project filter (search all memory folders)
 * - `null` -> project folder does not exist (caller short-circuits to `[]`)
 * - `string` -> filter to that specific sealed project folder id
 */
async function resolveMemoryFolderFilter(
  env: Env,
  userId: string,
  project: ProjectKey | undefined,
): Promise<string | null | undefined> {
  if (project === undefined) return undefined;
  const pf = await projectFolder(env, userId, project);
  return pf ? pf.folderId : null;
}

async function searchMemoryPages(
  env: Env,
  userId: string,
  ftsExpr: string,
  folderFilter: string | null | undefined,
  limit: number,
  now: number,
): Promise<ScoredHit[]> {
  if (folderFilter === null) return [];

  // page-read-ok: own-rows caller's own personal sealed memory pages only (a.space_id = userId)
  const { results } = await env.DB.prepare(
    `select a.id as id, a.current_version as version, a.title as title,
            coalesce(a.description, '') as summary,
            a.updated_at as updatedAt,
            mp.key as projectKey,
            mm.sources as sources,
            bm25(artifact_search, 0, 10, 5, 1) as rank,
            snippet(artifact_search, 3, char(2), char(3), '…', 14) as sb,
            snippet(artifact_search, 2, char(2), char(3), '…', 14) as sd,
            snippet(artifact_search, 1, char(2), char(3), '…', 14) as st
       from artifact_search
       join artifacts a on a.rowid = artifact_search.rowid
       left join memory_meta mm on mm.artifact_id = a.id
       left join memory_projects mp on mp.folder_id = a.folder_id and mp.user_id = ?2
      where artifact_search match ?1
        and a.space_id = ?2
        and ${sealedRaw("a")}
        and a.deleted_at is null
        and (mm.expires_at is null or mm.expires_at > ?3)
        and (?4 is null or a.folder_id = ?4)
      order by rank, a.updated_at desc, a.id
      limit ?5`,
  )
    .bind(ftsExpr, userId, now, folderFilter ?? null, limit)
    .all<{
      id: string;
      version: number;
      title: string;
      summary: string;
      updatedAt: number;
      projectKey: string | null;
      sources: string | null;
      rank: number;
      sb: string;
      sd: string;
      st: string;
    }>();

  return results.map((r, idx) => {
    const sources = parseStoredSources(r.sources);
    const snippet = cleanSnippet(
      pickSnippet(r.sb ?? "", r.sd ?? "", r.st ?? "") || r.summary || r.title,
    );
    return {
      // Boost memory hits slightly over general L2 results; lower bm25 rank is better.
      score: 100 - idx + Math.min(20, Math.abs(r.rank ?? 0)),
      updatedMs: r.updatedAt,
      hit: {
        kind: "memory",
        pointer: { kind: "memory", id: r.id, version: r.version },
        title: r.title,
        snippet,
        updatedAt: iso(r.updatedAt),
        scope: (r.projectKey as ProjectKey | null) ?? "global",
        ...(r.summary ? { summary: r.summary } : {}),
        ...(sources.length > 0 ? { sources } : {}),
      },
    };
  });
}

/**
 * The meaning list for memory notes: ids the index returned, re-read from D1
 * under the same guard as the keyword list (own, sealed, live, unexpired,
 * project folder). The index only narrows; D1 decides.
 */
async function searchMemoryPagesByIds(
  env: Env,
  userId: string,
  ids: string[],
  folderFilter: string | null | undefined,
  limit: number,
  now: number,
): Promise<ScoredHit[]> {
  if (!ids.length || folderFilter === null) return [];
  // page-read-ok: own-rows caller's own personal sealed memory pages only (a.space_id = userId)
  const { results } = await env.DB.prepare(
    `select a.id as id, a.current_version as version, a.title as title,
            coalesce(a.description, '') as summary,
            a.updated_at as updatedAt,
            mp.key as projectKey,
            mm.sources as sources,
            substr(coalesce(s.body, ''), 1, 400) as body
       from artifacts a
       left join memory_meta mm on mm.artifact_id = a.id
       left join memory_projects mp on mp.folder_id = a.folder_id and mp.user_id = ?2
       left join artifact_search s on s.rowid = a.rowid
      where a.id in (select value from json_each(?1))
        and a.space_id = ?2
        and ${sealedRaw("a")}
        and a.deleted_at is null
        and (mm.expires_at is null or mm.expires_at > ?3)
        and (?4 is null or a.folder_id = ?4)`,
  )
    .bind(JSON.stringify(ids), userId, now, folderFilter ?? null)
    .all<{
      id: string;
      version: number;
      title: string;
      summary: string;
      updatedAt: number;
      projectKey: string | null;
      sources: string | null;
      body: string;
    }>();
  const rank = new Map(ids.map((id, i) => [id, i]));
  return results
    .sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0))
    .slice(0, limit)
    .map((r, idx) => {
      const sources = parseStoredSources(r.sources);
      return {
        score: 100 - idx,
        updatedMs: r.updatedAt,
        hit: {
          kind: "memory" as const,
          pointer: { kind: "memory" as const, id: r.id, version: r.version },
          title: r.title,
          snippet: cleanSnippet(r.summary || r.body || r.title),
          updatedAt: iso(r.updatedAt),
          scope: (r.projectKey as ProjectKey | null) ?? "global",
          ...(r.summary ? { summary: r.summary } : {}),
          ...(sources.length > 0 ? { sources } : {}),
        },
      };
    });
}

const hitKey = (h: MemorySearchHit): string => {
  const p = h.pointer;
  return p.kind === "memory"
    ? `m:${p.id}`
    : p.kind === "decision" || p.kind === "thread"
      ? `${p.kind}:${p.artifactId}:${p.threadId}:${p.commentId ?? ""}`
      : "";
};

/**
 * Reciprocal rank fusion of one scope's keyword and meaning lists. Scores
 * keep the scope's old base so scopes still interleave as before.
 */
function fuseScope(
  keyword: ScoredHit[],
  meaning: ScoredHit[],
  base: number,
  step: number,
): ScoredHit[] {
  const seen = new Map<string, { item: ScoredHit; rrf: number }>();
  for (const list of [keyword, meaning])
    list.forEach((item, i) => {
      const key = hitKey(item.hit);
      const e = seen.get(key) ?? { item, rrf: 0 };
      e.rrf += 1 / (60 + i + 1);
      seen.set(key, e);
    });
  return [...seen.values()]
    .sort((a, b) => b.rrf - a.rrf || b.item.updatedMs - a.item.updatedMs)
    .map((e, i) => ({ ...e.item, score: base - i * step }));
}

type WordRow = {
  kind: string;
  artifactId: string;
  artifactTitle: string;
  threadId: string;
  commentId: string;
  question: string | null;
  text: string | null;
  optionLabel: string | null;
  at: string;
  vectorId: string;
  matchedTerms: number;
};

const cmpDesc = (a: string, b: string) => (a === b ? 0 : a < b ? 1 : -1);

function buildWordScoreExpr(terms: readonly string[], guest: boolean): SQL {
  const guestFlag = guest ? sql`1` : sql`0`;
  const prefixTerm = terms[terms.length - 1] as string;
  const prefixUpper = `${prefixTerm}\u{10ffff}`;
  const prefixMatch = sql`(exists (select 1 from user_words_search k where k.entry_id = w.id and k.guest = ${guestFlag} and k.term >= ${prefixTerm} and k.term < ${prefixUpper}))`;
  if (terms.length === 1) return prefixMatch;
  const exactJson = JSON.stringify(terms.slice(0, -1));
  return sql`((select count(*) from json_each(${exactJson}) j where exists (select 1 from user_words_search k where k.entry_id = w.id and k.guest = ${guestFlag} and k.term = j.value)) + ${prefixMatch})`;
}

function buildWordBaseSelect(
  caller: Extract<Caller, { kind: "user" }>,
  kinds: readonly string[],
  opts: {
    guest: boolean;
    email: string | null;
    scoreExpr?: SQL;
    vectorIds?: string[];
  },
): SQL {
  const { guest, email, scoreExpr, vectorIds } = opts;
  return sql`select w.kind, w.artifact_id as artifactId, artifacts.title as artifactTitle,
      w.thread_id as threadId, w.comment_id as commentId,
      ${guest ? sql`w.guest_question` : sql`w.question`} as question,
      nullif(${guest ? sql`w.guest_text` : sql`w.text`}, '') as text,
      ${guest ? sql`w.guest_option_label` : sql`w.option_label`} as optionLabel,
      w.at as at,
      ${vectorIds ? sql`v.vector_id` : sql`''`} as vectorId,
      ${vectorIds ? sql`0` : sql`(${scoreExpr})`} as matchedTerms
    from user_words w
    ${
      vectorIds
        ? sql`join user_word_vectors v on v.artifact_id = w.artifact_id and v.comment_id = w.comment_id and v.user_id = w.user_id and v.kind = w.kind and v.rev = ${sql.raw(revisionSql("w"))} and v.vector_id in (select value from json_each(${JSON.stringify(vectorIds)}))`
        : sql``
    }
    join artifacts on artifacts.id = w.artifact_id
    left join spaces on spaces.id = artifacts.space_id
    left join shares on shares.artifact_id = artifacts.id and shares.email = ${email}
    where w.kind in (${sql.join(
      kinds.map((k) => sql`${k}`),
      sql`, `,
    )})
      and artifacts.deleted_at is null
      and artifacts.comments = 1
      and ${sql.raw(notSealedRaw("artifacts"))}
      and ${readableMemoryCommentsSql(caller)}
      and not exists (
        select 1
          from held_request_items hri
          join held_requests hr on hr.id = hri.request_id
         where hr.receiver_id = ${caller.user.id}
           and hr.artifact_id = w.artifact_id
           and hri.thread_id = w.thread_id
           and hri.comment_id = w.comment_id
           and hri.state in ('held', 'lapsed')
      )
      and not exists (
        select 1
          from artifact_asks aa
         where aa.artifact_id = w.artifact_id
           and aa.comment_id = w.comment_id
           and aa.addressee = ${caller.user.id}
           and aa.held = 1
      )
      and (
        w.held_owners is null
        or not exists (
          select 1
            from json_each(w.held_owners) h
           where h.value = ${caller.user.id}
        )
      )`;
}

function buildWordScopeSelect(
  caller: Extract<Caller, { kind: "user" }>,
  kinds: readonly string[],
  limit: number,
  opts: {
    guest: boolean;
    email: string | null;
    scoreExpr?: SQL;
    vectorIds?: string[];
  },
): SQL {
  const base = buildWordBaseSelect(caller, kinds, opts);
  if (opts.vectorIds) {
    return sql`${base}
      order by w.at desc, w.artifact_id desc, w.comment_id desc
      limit ${RECALL_TOP_K}`;
  }
  return sql`select * from (${base})
    where matchedTerms > 0
    order by matchedTerms desc, at desc, artifactId desc, commentId desc
    limit ${limit}`;
}

function mapWordRowsToHits(
  rows: WordRow[],
  outKind: "decision" | "thread",
  termCount: number,
  limit: number,
  byVector?: Map<string, number>,
): ScoredHit[] {
  const ordered = byVector
    ? [...rows].sort(
        (a, b) =>
          (byVector.get(a.vectorId) ?? 0) - (byVector.get(b.vectorId) ?? 0),
      )
    : [...rows].sort(
        (a, b) =>
          b.matchedTerms - a.matchedTerms ||
          cmpDesc(a.at, b.at) ||
          cmpDesc(a.artifactId, b.artifactId) ||
          cmpDesc(a.commentId, b.commentId),
      );
  return ordered.slice(0, limit).map((r, idx) => {
    const parts: string[] = [];
    if (r.question) parts.push(`Q: ${r.question}`);
    if (r.optionLabel) parts.push(`Picked: ${r.optionLabel}`);
    if (r.text) parts.push(r.text);
    const snippet = cleanSnippet(parts.join(" | ") || r.artifactTitle);
    const updatedMs = Date.parse(r.at) || 0;
    const pointer =
      outKind === "decision"
        ? ({
            kind: "decision",
            artifactId: r.artifactId,
            threadId: r.threadId,
            commentId: r.commentId,
          } as const)
        : ({
            kind: "thread",
            artifactId: r.artifactId,
            threadId: r.threadId,
            commentId: r.commentId,
          } as const);
    return {
      score: 60 + (r.matchedTerms / Math.max(1, termCount)) * 30 - idx * 0.5,
      updatedMs,
      hit: {
        kind: outKind,
        pointer,
        title: r.artifactTitle,
        snippet,
        updatedAt: r.at,
        ...(r.optionLabel ? { optionLabel: r.optionLabel } : {}),
      },
    };
  });
}

/**
 * Searches `decisions` and/or `threads` in a single D1 round-trip when both
 * scopes are requested (one `UNION ALL` for keywords, one shared join for
 * meaning vector IDs), strictly enforcing per-user ACL + #4201 Viewer
 * comment-read denial and held-request masking.
 */
async function searchWordsScopes(
  env: Env,
  caller: Extract<Caller, { kind: "user" }>,
  q: string,
  want: { decisions: boolean; threads: boolean },
  limit: number,
  /** Vector ids from the meaning index: search these entries instead of by keyword. */
  vectorIds?: string[],
): Promise<{ decisions: ScoredHit[]; threads: ScoredHit[] }> {
  if (!want.decisions && !want.threads) return { decisions: [], threads: [] };
  const terms = keywords(q).slice(0, 16);
  if (vectorIds ? !vectorIds.length : !terms.length)
    return { decisions: [], threads: [] };
  const guest = isGuestRole(caller.user.role);
  const email = normalizeEmail(caller.user.email);
  // Constant O(1) bound params via json_each so 16-term queries stay well under
  // Cloudflare D1's 100-bound-parameter limit.
  const scoreExpr = vectorIds ? undefined : buildWordScoreExpr(terms, guest);

  const queryOpts = { guest, email, scoreExpr, vectorIds };
  let rows: WordRow[];
  if (want.decisions && want.threads) {
    if (vectorIds) {
      // One D1 join over the shared RECALL_TOP_K vector ids, partitioned in JS.
      rows = await pageDb(env).all<WordRow>(
        buildWordScopeSelect(caller, ALL_WORD_KINDS, limit, queryOpts),
      );
    } else {
      // One CTE + UNION ALL: evaluates ACL + scoreExpr ONCE (O(1) bound params,
      // well under D1's 100-variable ceiling) while preserving independent
      // per-scope LIMITs so neither scope starves the other.
      const base = buildWordBaseSelect(caller, ALL_WORD_KINDS, queryOpts);
      const decisionKindsSql = sql.join(
        DECISION_KINDS.map((k) => sql`${k}`),
        sql`, `,
      );
      const threadKindsSql = sql.join(
        THREAD_KINDS.map((k) => sql`${k}`),
        sql`, `,
      );
      rows = await pageDb(env).all<WordRow>(
        sql`with matched as (select * from (${base}) where matchedTerms > 0)
          select * from (
            select * from matched
             where kind in (${decisionKindsSql})
             order by matchedTerms desc, at desc, artifactId desc, commentId desc
             limit ${limit}
          )
          union all
          select * from (
            select * from matched
             where kind in (${threadKindsSql})
             order by matchedTerms desc, at desc, artifactId desc, commentId desc
             limit ${limit}
          )`,
      );
    }
  } else {
    const kinds = want.decisions ? DECISION_KINDS : THREAD_KINDS;
    rows = await pageDb(env).all<WordRow>(
      buildWordScopeSelect(caller, kinds, limit, queryOpts),
    );
  }

  const byVector = vectorIds
    ? new Map(vectorIds.map((id, i) => [id, i]))
    : undefined;
  const decisionRows: WordRow[] = [];
  const threadRows: WordRow[] = [];
  for (const r of rows) {
    if (DECISION_KIND_SET.has(r.kind)) decisionRows.push(r);
    else threadRows.push(r);
  }
  return {
    decisions: want.decisions
      ? mapWordRowsToHits(
          decisionRows,
          "decision",
          terms.length,
          limit,
          byVector,
        )
      : [],
    threads: want.threads
      ? mapWordRowsToHits(threadRows, "thread", terms.length, limit, byVector)
      : [],
  };
}

async function searchArtifactVersions(
  env: Env,
  caller: Extract<Caller, { kind: "user" }>,
  ftsExpr: string,
  rawQuery: string,
  limit: number,
): Promise<ScoredHit[]> {
  const email = normalizeEmail(caller.user.email);
  const needle = rawQuery.trim().toLowerCase().slice(0, 120);
  // 1) Run FTS5 search and the bounded recent-artifacts scan in parallel
  //    (they are independent) instead of sequentially.
  const [ftsRows, recentArtifacts] = await Promise.all([
    pageDb(env)
      .select({
        id: artifacts.id,
        version: artifacts.currentVersion,
        title: artifacts.title,
        description: artifacts.description,
        updatedAt: artifacts.updatedAt,
        message: versions.message,
        rank: sql<number>`bm25(${artifactSearch}, 0, 10, 5, 1)`,
        sb: sql<string>`snippet(${artifactSearch}, 3, char(2), char(3), '…', 14)`,
        sd: sql<string>`snippet(${artifactSearch}, 2, char(2), char(3), '…', 14)`,
        st: sql<string>`snippet(${artifactSearch}, 1, char(2), char(3), '…', 14)`,
      })
      .from(artifacts)
      .innerJoin(
        artifactSearch,
        sql`${artifacts}.rowid = ${artifactSearch.rowid}`,
      )
      .innerJoin(
        versions,
        and(
          eq(versions.artifactId, artifacts.id),
          eq(versions.version, artifacts.currentVersion),
        ),
      )
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .leftJoin(
        shares,
        and(
          eq(shares.artifactId, artifacts.id),
          email ? eq(shares.email, email) : sql`0`,
        ),
      )
      .where(
        and(
          sql`${artifactSearch} match ${ftsExpr}`,
          eq(artifacts.archived, 0),
          listFilterSql(caller, "all"),
          notSealedPageSql(),
        ),
      )
      .orderBy(sql`bm25(${artifactSearch}, 0, 10, 5, 1)`, artifacts.id)
      .limit(limit),
    needle.length >= 2
      ? pageDb(env)
          .select({
            id: artifacts.id,
            currentVersion: artifacts.currentVersion,
          })
          .from(artifacts)
          .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
          .leftJoin(
            shares,
            and(
              eq(shares.artifactId, artifacts.id),
              email ? eq(shares.email, email) : sql`0`,
            ),
          )
          .where(
            and(
              eq(artifacts.archived, 0),
              listFilterSql(caller, "all"),
              notSealedPageSql(),
            ),
          )
          .orderBy(sql`${artifacts.updatedAt} desc`, artifacts.id)
          .limit(MAX_VERSION_MSG_ARTIFACTS)
      : Promise.resolve([]),
  ]);

  const out: ScoredHit[] = ftsRows.map((r, idx) => ({
    score: 55 - idx + Math.min(20, Math.abs(r.rank ?? 0)),
    updatedMs: r.updatedAt,
    hit: {
      kind: "version",
      pointer: { kind: "artifact", id: r.id, version: r.version },
      title: r.title,
      snippet: cleanSnippet(
        pickSnippet(r.sb ?? "", r.sd ?? "", r.st ?? "") ||
          r.description ||
          r.message ||
          r.title,
      ),
      updatedAt: iso(r.updatedAt),
      ...(r.description ? { summary: r.description } : {}),
      ...(r.message ? { message: r.message } : {}),
    },
  }));

  // 2) Bounded historical version commit/publish messages on readable, non-sealed
  //    artifacts: strictly capped at MAX_VERSION_MSG_ARTIFACTS (64) recent readable
  //    artifacts x MAX_VERSIONS_PER_ARTIFACT (20) recent versions each via the
  //    versions(artifact_id, version) primary key B-tree index (never a full scan).
  if (needle.length >= 2) {
    const candMap = new Map<string, number>();
    for (const r of ftsRows) candMap.set(r.id, r.version);
    for (const r of recentArtifacts) {
      if (candMap.size >= MAX_VERSION_MSG_ARTIFACTS) break;
      if (!candMap.has(r.id)) candMap.set(r.id, r.currentVersion);
    }

    const msgRows =
      candMap.size === 0
        ? []
        : await pageDb(env).all<{
            id: string;
            version: number;
            title: string;
            description: string | null;
            createdAt: number;
            message: string | null;
          }>(sql`select artifacts.id as id, versions.version as version,
                 artifacts.title as title, artifacts.description as description,
                 versions.created_at as createdAt, versions.message as message
            from json_each(${JSON.stringify(
              [...candMap.entries()].map(([id, cur]) => ({
                id,
                minV: Math.max(1, cur - (MAX_VERSIONS_PER_ARTIFACT - 1)),
                maxV: cur,
              })),
            )}) cand
            cross join versions
              on versions.artifact_id = json_extract(cand.value, '$.id')
             and versions.version between json_extract(cand.value, '$.minV')
                                      and json_extract(cand.value, '$.maxV')
            join artifacts on artifacts.id = versions.artifact_id
            left join spaces on spaces.id = artifacts.space_id
            left join shares on shares.artifact_id = artifacts.id and ${email ? sql`shares.email = ${email}` : sql`0`}
           where artifacts.archived = 0
             and ${listFilterSql(caller, "all")}
             and ${notSealedPageSql()}
             and versions.message is not null
             and instr(lower(versions.message), ${needle}) > 0
           order by versions.created_at desc, versions.artifact_id
           limit ${limit}`);

    const seen = new Set(
      out.map((x) =>
        x.hit.pointer.kind === "artifact"
          ? `${x.hit.pointer.id}:${x.hit.pointer.version}`
          : "",
      ),
    );
    for (const r of msgRows) {
      const k = `${r.id}:${r.version}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({
        score: 50,
        updatedMs: r.createdAt,
        hit: {
          kind: "version",
          pointer: { kind: "artifact", id: r.id, version: r.version },
          title: r.title,
          snippet: cleanSnippet(r.message ?? r.description ?? r.title),
          updatedAt: iso(r.createdAt),
          ...(r.description ? { summary: r.description } : {}),
          ...(r.message ? { message: r.message } : {}),
        },
      });
    }
  }

  return out;
}

/**
 * Ids from the meaning index for the lists this call reads, or null when
 * recall by meaning is not bound, is paused, or failed for this call (the
 * call is then keyword-only and says so). Index hits are candidates: every id
 * is re-read from D1 under the full guard before it is returned.
 */
async function meaningLists(
  env: Env,
  userId: string,
  q: string,
  want: { pages: boolean; words: boolean },
  onReserveDone?: () => void,
): Promise<{ pages: string[] | null; words: string[] | null } | null> {
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      onReserveDone?.();
    }
  };
  try {
    if (!want.pages && !want.words) return null;
    const recall = await recallAccess(env);
    if (recall.mode === "keyword") return null;
    return await withQueryVector(
      recall,
      userId,
      "memory_search",
      q,
      async (queryVector) => {
        const [pages, words] = await Promise.all([
          want.pages ? memoryMeaningIds(recall, userId, queryVector) : null,
          want.words ? meaningIds(recall, userId, { queryVector }) : null,
        ]);
        return { pages, words };
      },
      release,
    );
  } catch (e) {
    if (e instanceof RecallPaused) return null;
    if (isAllowanceError(e)) await pauseRecall(env).catch(() => undefined);
    logWarn("memory_search_recall_fallback", undefined, {
      reason: fallbackReason(e),
    });
    return null;
  } finally {
    release();
  }
}

/**
 * Closed-loop FTS5 search over caller's own memory pages and caller-readable
 * L2 records (Decisions, comment threads, artifact versions).
 */
export async function memorySearch(
  env: Env,
  caller: Caller,
  rawInput: MemorySearchInput,
  opts?: {
    credential?: MemoryCredential;
    /**
     * When `true` (main `/mcp` surface where the caller approved workspace
     * access), permits L2 search across workspace decisions, threads, and
     * artifact versions. Defaults to `false` (fail-closed `/memory/mcp`
     * guarantee: private sealed Memory folder only — never shared artifacts,
     * folders, or spaces).
     */
    allowWorkspace?: boolean;
  },
): Promise<MemorySearchOutput> {
  const who = requireConnectableUser(caller);
  const allowWorkspace = opts?.allowWorkspace === true;
  if (opts?.credential) {
    await verifyMemoryReadCredential(env, who.user.id, opts.credential, {
      allowWorkspace,
    });
  }
  const input = parse<MemorySearchInput>(MemorySearchInputSchema, rawInput);
  const ftsExpr = sanitizeQuery(input.q);
  if (!ftsExpr) throw bad("q has no searchable words", "q");
  if (!allowWorkspace && input.scopes?.some((s) => s !== "memory")) {
    throw new ApiError(
      "forbidden",
      "This /memory/mcp connection only reaches your private Memory folder (scope: memory) and cannot search workspace artifacts, folders, spaces, threads, or decisions.",
    );
  }
  const scopes = new Set<MemorySearchScope>(
    input.scopes ?? (allowWorkspace ? ALL_SCOPES : ["memory"]),
  );
  const limit = input.limit ?? 10;
  const now = Date.now();

  const wantPages = scopes.has("memory");
  const wantDecisions = allowWorkspace && scopes.has("decisions");
  const wantThreads = allowWorkspace && scopes.has("threads");

  // #5166: Let recall admission + the 1-row D1 counter reservation finish on an
  // uncontended D1 and dispatch the Workers AI embedding RPC BEFORE firing the
  // heavy all-scope keyword D1 queries. While AI + Vectorize run over the
  // network, all keyword scans run in parallel against D1.
  let releaseKeywords!: () => void;
  const keywordsReady = new Promise<void>((resolve) => {
    releaseKeywords = resolve;
  });
  const meaningP = meaningLists(
    env,
    who.user.id,
    input.q,
    {
      pages: wantPages,
      words: wantDecisions || wantThreads,
    },
    releaseKeywords,
  );
  await keywordsReady;

  const folderFilterP = wantPages
    ? resolveMemoryFolderFilter(env, who.user.id, input.project)
    : Promise.resolve(undefined);

  const tasks: Promise<ScoredHit[]>[] = [];
  if (wantPages) {
    const keywordPagesP = folderFilterP.then((folderFilter) =>
      searchMemoryPages(env, who.user.id, ftsExpr, folderFilter, limit, now),
    );
    tasks.push(
      Promise.all([keywordPagesP, meaningP, folderFilterP]).then(
        async ([k, meaning, folderFilter]) => {
          const ids = meaning?.pages;
          if (!ids || folderFilter === null) return k;
          const m = await searchMemoryPagesByIds(
            env,
            who.user.id,
            ids,
            folderFilter,
            limit,
            now,
          );
          return fuseScope(k, m, 100, 1);
        },
      ),
    );
  }
  if (wantDecisions || wantThreads) {
    const keywordWordsP = searchWordsScopes(
      env,
      who,
      input.q,
      { decisions: wantDecisions, threads: wantThreads },
      limit,
    );
    tasks.push(
      Promise.all([keywordWordsP, meaningP]).then(async ([k, meaning]) => {
        const ids = meaning?.words;
        const m = ids
          ? await searchWordsScopes(
              env,
              who,
              input.q,
              { decisions: wantDecisions, threads: wantThreads },
              limit,
              ids,
            )
          : null;
        const fused: ScoredHit[] = [];
        if (wantDecisions) {
          fused.push(
            ...(m ? fuseScope(k.decisions, m.decisions, 90, 0.5) : k.decisions),
          );
        }
        if (wantThreads) {
          fused.push(
            ...(m ? fuseScope(k.threads, m.threads, 80, 0.5) : k.threads),
          );
        }
        return fused;
      }),
    );
  }
  if (allowWorkspace && scopes.has("versions")) {
    tasks.push(searchArtifactVersions(env, who, ftsExpr, input.q, limit));
  }

  const buckets = await Promise.all(tasks);
  const meaning = await meaningP;
  // Post-read live recheck: verify live credential/grant, live member
  // eligibility, AND live per-artifact read visibility (plus comment visibility
  // and non-held state for comment/decision hits!) AFTER reading D1 search
  // buckets and BEFORE returning any snippets, dropping any hit whose share or
  // visibility was revoked mid-flight.
  const verified = await filterLiveSearchHits(
    env,
    who,
    buckets.flat(),
    opts?.credential,
    allowWorkspace,
  );
  const merged = verified
    .sort((a, b) => b.score - a.score || b.updatedMs - a.updatedMs)
    .slice(0, limit)
    .map((x) => x.hit);

  return {
    query: input.q,
    hits: merged,
    recall: meaning ? "hybrid" : "keyword",
  };
}

async function filterLiveSearchHits(
  env: Env,
  was: Extract<Caller, { kind: "user" }>,
  candidates: ScoredHit[],
  credential?: MemoryCredential,
  allowWorkspace = false,
): Promise<ScoredHit[]> {
  const credOpts = { allowWorkspace };
  // Reuse the fresh Member loaded by verifyMemoryReadCredential instead of
  // firing a redundant USER_BY_ID D1 query via callerNow.
  const liveWho = credential
    ? callerFromFresh(
        was,
        await verifyMemoryReadCredential(
          env,
          was.user.id,
          credential,
          credOpts,
        ),
      )
    : await callerNow(env, was);
  if (liveWho?.kind !== "user" || !canConnect(liveWho.user)) {
    throw new ApiError(
      "unauthorized",
      "Your memory credential or membership is no longer valid.",
    );
  }
  const credGuard = credential
    ? memoryReadCredentialGuardSql(env, liveWho.user.id, credential, credOpts)
    : undefined;
  const memberGuard = liveMemoryMemberGuard(env, liveWho.user.id, credGuard);
  if (candidates.length === 0) {
    const okMember = await env.DB.prepare(
      `select 1 as ok where (${memberGuard.sql})`,
    )
      .bind(...memberGuard.params)
      .first<{ ok: number }>();
    if (!okMember) {
      throw new ApiError(
        "unauthorized",
        "Your memory credential or membership is no longer valid.",
      );
    }
    return [];
  }

  const memoryIds = new Set<string>();
  const artifactIds = new Set<string>();
  const commentTuples = new Map<
    string,
    { artifactId: string; threadId: string; commentId: string }
  >();
  for (const item of candidates) {
    const p = item.hit.pointer;
    if (p.kind === "memory") {
      memoryIds.add(p.id);
    } else if (!allowWorkspace) {
    } else if (p.kind === "artifact") {
      artifactIds.add(p.id);
    } else if (p.kind === "decision" || p.kind === "thread") {
      const commentId = p.commentId ?? "";
      const k = `${p.artifactId}:${p.threadId}:${commentId}`;
      if (!commentTuples.has(k)) {
        commentTuples.set(k, {
          artifactId: p.artifactId,
          threadId: p.threadId,
          commentId,
        });
      }
    }
  }

  const recheckNow = Date.now();
  const [okMember, allowedMemoryIds, allowedArtifactIds, allowedCommentKeys] =
    await Promise.all([
      env.DB.prepare(`select 1 as ok where (${memberGuard.sql})`)
        .bind(...memberGuard.params)
        .first<{ ok: number }>(),
      memoryIds.size === 0
        ? Promise.resolve(new Set<string>())
        : env.DB.prepare(
            // page-read-ok: own-rows post-search live visibility recheck of caller's own sealed memory items
            `select a.id as id
               from artifacts a
               left join memory_meta mm on mm.artifact_id = a.id
              where a.id in (select value from json_each(?1))
                and a.space_id = ?2
                and ${sealedRaw("a")}
                and a.deleted_at is null
                and (mm.expires_at is null or mm.expires_at > ?3)
                and (${memberGuard.sql})`,
          )
            .bind(
              JSON.stringify([...memoryIds]),
              liveWho.user.id,
              recheckNow,
              ...memberGuard.params,
            )
            .all<{ id: string }>()
            .then((r) => new Set(r.results.map((x) => x.id))),
      artifactIds.size === 0
        ? Promise.resolve(new Set<string>())
        : pageDb(env)
            .select({ id: artifacts.id })
            .from(artifacts)
            .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
            .leftJoin(shares, callerShareOn(liveWho))
            .where(
              and(
                sql`${artifacts.id} in (select value from json_each(${JSON.stringify([...artifactIds])}))`,
                eq(artifacts.archived, 0),
                listFilterSql(liveWho, "all"),
                notSealedPageSql(),
                sameUserSql(liveWho),
                sqlFromGuard(memberGuard),
              ),
            )
            .then((rows) => new Set(rows.map((x) => x.id))),
      commentTuples.size === 0
        ? Promise.resolve(new Set<string>())
        : pageDb(env)
            .all<{
              artifactId: string;
              threadId: string;
              commentId: string;
            }>(sql`select json_extract(c.value, '$.artifactId') as artifactId,
                          json_extract(c.value, '$.threadId') as threadId,
                          json_extract(c.value, '$.commentId') as commentId
                     from json_each(${JSON.stringify([...commentTuples.values()])}) c
                     join artifacts on artifacts.id = json_extract(c.value, '$.artifactId')
                     left join spaces on spaces.id = artifacts.space_id
                     left join shares on ${callerShareOn(liveWho)}
                    where artifacts.deleted_at is null
                      and artifacts.comments = 1
                      and ${notSealedPageSql()}
                      and ${readableMemoryCommentsSql(liveWho)}
                      and ${sameUserSql(liveWho)}
                      and ${sqlFromGuard(memberGuard)}
                      and not exists (
                        select 1
                          from held_request_items hri
                          join held_requests hr on hr.id = hri.request_id
                         where hr.receiver_id = ${liveWho.user.id}
                           and hr.artifact_id = artifacts.id
                           and hri.thread_id = json_extract(c.value, '$.threadId')
                           and hri.comment_id = json_extract(c.value, '$.commentId')
                           and hri.state in ('held', 'lapsed')
                      )
                      and not exists (
                        select 1
                          from artifact_asks aa
                         where aa.artifact_id = artifacts.id
                           and aa.comment_id = json_extract(c.value, '$.commentId')
                           and aa.addressee = ${liveWho.user.id}
                           and aa.held = 1
                      )
                      and not exists (
                        select 1
                          from user_words uw
                         where uw.artifact_id = artifacts.id
                           and uw.thread_id = json_extract(c.value, '$.threadId')
                           and uw.comment_id = json_extract(c.value, '$.commentId')
                           and uw.held_owners is not null
                           and exists (
                             select 1
                               from json_each(uw.held_owners) h
                              where h.value = ${liveWho.user.id}
                           )
                      )`)
            .then(
              (rows) =>
                new Set(
                  rows.map(
                    (r) => `${r.artifactId}:${r.threadId}:${r.commentId}`,
                  ),
                ),
            ),
    ]);
  if (!okMember) {
    throw new ApiError(
      "unauthorized",
      "Your memory credential or membership is no longer valid.",
    );
  }

  const filtered = candidates.filter((item) => {
    const p = item.hit.pointer;
    if (p.kind === "memory") return allowedMemoryIds.has(p.id);
    if (!allowWorkspace) return false;
    if (p.kind === "artifact") return allowedArtifactIds.has(p.id);
    return allowedCommentKeys.has(
      `${p.artifactId}:${p.threadId}:${p.commentId ?? ""}`,
    );
  });

  if (filtered.length < candidates.length) {
    const stillOk = await env.DB.prepare(
      `select 1 as ok where (${memberGuard.sql})`,
    )
      .bind(...memberGuard.params)
      .first<{ ok: number }>();
    if (!stillOk) {
      throw new ApiError(
        "unauthorized",
        "Your memory credential or membership is no longer valid.",
      );
    }
  }
  return filtered;
}

// ---------------------------------------------------------------- memory_read

function toReadComment(c: Comment): MemoryReadComment {
  const out: MemoryReadComment = {
    id: c.id,
    author: c.author.name,
    body: c.body,
    createdAt: c.createdAt,
  };
  if (c.ask) {
    const opts = c.ask.options.map((o) => ({ id: o.id, label: o.label }));
    const ans = c.ask.answer;
    const pickedOpt = ans?.optionId
      ? opts.find((o) => o.id === ans.optionId)?.label
      : undefined;
    out.ask = {
      question: c.ask.question,
      options: opts,
      ...(ans
        ? {
            answer: {
              optionId: ans.optionId ?? "",
              ...(pickedOpt ? { optionLabel: pickedOpt } : {}),
              ...(ans.ownWords?.text ? { ownWords: ans.ownWords.text } : {}),
              ...(c.ask.chosenReason ? { reason: c.ask.chosenReason } : {}),
              answeredAt: ans.at,
              by: ans.by.name,
            },
          }
        : {}),
    };
  }
  return out;
}

/**
 * Verbatim read of a memory page or referenced L2 artifact version / comment
 * thread / decision, strictly enforcing per-user ACLs, #4201 Viewer comment-read
 * denial, comment masking (held requests & private agent labels), and post-fetch
 * live access rechecks.
 */
export async function memoryRead(
  env: Env,
  caller: RequestCaller,
  rawInput: MemoryReadInput,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  opts?: {
    agent?: AgentAttr | null;
    credential?: MemoryCredential;
    /**
     * When `true` (main `/mcp` surface where the caller approved workspace
     * access), permits reading workspace artifacts, threads, and decisions.
     * Defaults to `false` (fail-closed `/memory/mcp` guarantee: private sealed
     * Memory folder only).
     */
    allowWorkspace?: boolean;
  },
): Promise<MemoryReadOutput> {
  requestCallerOf(caller);
  const who = requireConnectableUser(caller);
  const input = parse<MemoryReadInput>(MemoryReadInputSchema, rawInput);
  const targetId = (input.id ?? input.artifactId) as string;
  const allowWorkspace = opts?.allowWorkspace === true;

  if (!allowWorkspace && input.kind !== "memory") {
    throw new ApiError(
      "forbidden",
      "This /memory/mcp connection only reaches your private Memory folder (kind: memory) and cannot read workspace artifacts, folders, spaces, threads, or decisions.",
    );
  }

  if (input.kind === "memory") {
    // page-read-ok: own-rows caller's own personal sealed memory item only
    const row = await env.DB.prepare(
      `select a.id as id, a.title as title, coalesce(a.description, '') as summary,
              a.current_version as currentVersion, a.updated_at as updatedAt,
              mp.key as projectKey,
              case when ${EFFECTIVE_ALWAYS_ON_SQL} then 1 else 0 end as alwaysOn,
              mm.sources as sources,
              mm.last_used_at as lastUsedAt,
              coalesce(mm.hit_count, 0) as hitCount,
              mm.expires_at as expiresAt,
              exists (
                select 1 from ask_effects p
                 where p.kind = 'memory_always_on' and p.target_artifact_id = a.id and p.status = 'pending'
              ) as alwaysOnPending
         from artifacts a
         left join memory_meta mm on mm.artifact_id = a.id
         left join memory_projects mp on mp.folder_id = a.folder_id and mp.user_id = ?2
        where a.id = ?1 and a.space_id = ?2 and ${sealedRaw("a")} and a.deleted_at is null`,
    )
      .bind(targetId, who.user.id)
      .first<{
        id: string;
        title: string;
        summary: string;
        currentVersion: number;
        updatedAt: number;
        projectKey: string | null;
        alwaysOn: number;
        sources: string | null;
        lastUsedAt: number | null;
        hitCount: number;
        expiresAt: number | null;
        alwaysOnPending: number;
      }>();
    if (!row) throw notFound();

    const targetVersion = input.version ?? row.currentVersion;
    // page-read-ok: own-rows version manifest of the caller's own sealed memory item
    const ver = await env.DB.prepare(
      `select manifest, agent_name as agent, created_at as createdAt
         from versions
        where artifact_id = ?1 and version = ?2`,
    )
      .bind(row.id, targetVersion)
      .first<{ manifest: string; agent: string | null; createdAt: number }>();
    if (!ver) throw notFound();

    const entry = (
      JSON.parse(ver.manifest) as { path: string; key: string }[]
    ).find((e) => e.path === MEMORY_FILE);
    if (!entry) throw notFound();
    // page-read-ok: own-rows R2 body of the caller's own sealed memory item
    const obj = await env.FILES.get(entry.key);
    if (!obj) throw notFound();
    const rawBody = await obj.text();
    // Re-verify live access, member eligibility, and memory credential after R2 fetch.
    await recheckMemoryRead(
      env,
      row.id,
      caller,
      "memory",
      opts?.credential,
      allowWorkspace,
    );
    const sliced = sliceLines(rawBody, input.fromLine, input.maxLines);

    const now = Date.now();
    await touchMemoryUsage(env, who.user.id, [row.id], now, ctx);
    const sources: MemorySource[] = parseStoredSources(row.sources);

    return {
      kind: "memory",
      id: row.id,
      version: targetVersion,
      title: row.title,
      summary: row.summary,
      scope: (row.projectKey as ProjectKey | null) ?? "global",
      alwaysOn: row.alwaysOn === 1,
      body: sliced.slice,
      fromLine: sliced.fromLine,
      toLine: sliced.toLine,
      totalLines: sliced.totalLines,
      updatedAt: iso(input.version ? ver.createdAt : row.updatedAt),
      agent: ver.agent ?? "dashboard",
      ...(sources.length > 0 ? { sources } : {}),
      ...(row.expiresAt !== null ? { expiresAt: iso(row.expiresAt) } : {}),
      lastUsedAt: iso(now),
      hitCount: row.hitCount + 1,
      ...(row.alwaysOnPending === 1 ? { alwaysOnPending: true as const } : {}),
    };
  }

  if (input.kind === "artifact") {
    const { artifact } = await authorize(env, caller, targetId, "view");
    const targetVersion = input.version ?? artifact.currentVersion;
    if (
      input.version !== undefined &&
      input.version !== artifact.currentVersion
    ) {
      await authorize(env, caller, targetId, "versions");
    }
    // page-read-ok: authorized by authorize(view[/versions]) immediately above
    const ver = await env.DB.prepare(
      `select version, entry, manifest, format, native_design as nativeDesign, slides, message, created_at as createdAt
         from versions
        where artifact_id = ?1 and version = ?2`,
    )
      .bind(artifact.id, targetVersion)
      .first<{
        version: number;
        entry: string;
        manifest: string;
        format: PhysicalFormat | null;
        nativeDesign: number;
        slides: number;
        message: string | null;
        createdAt: number;
      }>();
    if (!ver) throw notFound();
    const files = JSON.parse(ver.manifest) as {
      path: string;
      key: string;
      size: number;
      contentType: string;
    }[];
    const entry = files.find((f) => f.path === ver.entry);
    if (!entry) throw notFound();
    const fmt = decodeVersionFormat({
      artifact_format: artifact.format as PhysicalFormat,
      artifact_design: artifact.nativeDesign,
      artifact_doc: artifact.doc,
      version_format: ver.format,
      version_design: ver.nativeDesign,
      version_slides: ver.slides,
    });
    if (
      fmt === "pdf" ||
      fmt === "image" ||
      (entry.contentType && !isTextContentType(entry.contentType))
    ) {
      throw new ApiError(
        "unsupported_format",
        `Artifact ${artifact.id} v${targetVersion} (${fmt}) is binary and cannot be read verbatim as text.`,
      );
    }
    // page-read-ok: authorized by authorize(view[/versions]) immediately above
    const obj = await env.FILES.get(entry.key);
    if (!obj) throw notFound();
    const sliced = obj.body
      ? await sliceLinesFromStream(
          obj.body,
          input.fromLine,
          input.maxLines,
          MAX_ARTIFACT_READ_BYTES,
        )
      : sliceLines(
          await obj.text(),
          input.fromLine,
          input.maxLines,
          MAX_ARTIFACT_READ_BYTES,
        );
    // Re-verify live artifact visibility AND live caller member/connection
    // eligibility + memory credential AFTER fetching R2 content so mid-flight
    // revocation, suspension, restriction, or unshare never leaks content.
    await recheckMemoryRead(
      env,
      artifact.id,
      caller,
      "artifact",
      opts?.credential,
      allowWorkspace,
    );
    return {
      kind: "artifact",
      id: artifact.id,
      version: ver.version,
      title: artifact.title,
      description: artifact.description,
      format: fmt,
      message: ver.message,
      content: sliced.slice,
      fromLine: sliced.fromLine,
      toLine: sliced.toLine,
      totalLines: sliced.totalLines,
      updatedAt: iso(ver.createdAt),
    };
  }

  // kind === "thread" | "decision"
  const threadId = input.threadId as string;
  const proof = await authorizePage(env, caller, targetId, "comments.read");
  // #4201: enforce Viewer comment-read denial on private pages and comments-off pages.
  if (!mayReadMemoryComments(who, proof)) throw notFound();
  const thread = await storeCall(() =>
    runtimeStub(env, proof.page).commentsGet(threadId),
  );
  // Recheck live comment-read access + member/credential eligibility BEFORE handing stored comments to the serializer.
  await recheckMemoryRead(
    env,
    proof.page,
    proof.caller,
    "comments",
    opts?.credential,
    allowWorkspace,
  );
  if (
    input.commentId !== undefined &&
    !thread.comments.some((c) => c.id === input.commentId)
  ) {
    throw notFound();
  }
  // Run stored comments through the server comment masker/serializer (`listThread` / `threadViews`)
  // so held requests for human approval and other users' private agent labels are masked.
  const { listThread } = await import("../services/comments.js");
  const viewer = {
    agent: opts?.agent ?? null,
    userId: who.user.id,
    short: null,
    guest: isGuestRole(who.user.role),
    capped: capsReads(capOfCaller(who)),
    moderator: evalCan(
      proof.level,
      "comments.moderate",
      canCtx(who, proof.artifact),
    ),
    owner: meetsLevel(proof.level, "owner"),
    caller,
  };
  const masked = await listThread(
    env,
    proof.page,
    viewer,
    thread.id,
    undefined,
    {
      rawThread: thread,
      skipBus: true,
    },
  );
  // Recheck live comment-read access + member/credential eligibility AGAIN before releasing masked comments.
  await recheckMemoryRead(
    env,
    proof.page,
    proof.caller,
    "comments",
    opts?.credential,
    allowWorkspace,
  );
  const maskedThread = masked.threads[0];
  const comments = (maskedThread?.comments ?? []).map(toReadComment);
  return {
    kind: input.kind,
    artifactId: proof.page,
    threadId: thread.id,
    status: thread.status,
    ...(input.commentId ? { focusCommentId: input.commentId } : {}),
    comments,
  };
}
