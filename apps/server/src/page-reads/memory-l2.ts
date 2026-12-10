import { normalizeEmail } from "@oa/auth-core";
import {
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
import { and, eq, sql } from "drizzle-orm";
import { canConnect } from "../auth/agents.js";
import { authorize, type Caller } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import { artifacts, shares, spaces, versions } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { StoredActor, StoredComment } from "../runtime/comments-store.js";
import { runtimeStub } from "../runtime/do.js";
import {
  artifactSearch,
  pickSnippet,
  sanitizeQuery,
  stripMarks,
} from "../services/search.js";
import { keywords } from "../services/user-word-keywords.js";
import { levelSql, listFilterSql } from "./authz-sql.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { pageDb } from "./db.js";
import { recheck } from "./guard.js";
import {
  MEMORY_FILE,
  parseStoredSources,
  projectFolder,
  touchMemoryUsage,
} from "./memory.js";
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
const MAX_READ_BYTES = 64 * 1024;
const DEFAULT_MAX_LINES = 400;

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

function sliceLines(
  text: string,
  fromLine = 1,
  maxLines = DEFAULT_MAX_LINES,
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
  return {
    slice: lines.slice(start - 1, end).join("\n"),
    fromLine: start,
    toLine: end,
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

async function searchMemoryPages(
  env: Env,
  userId: string,
  ftsExpr: string,
  project: ProjectKey | undefined,
  limit: number,
  now: number,
): Promise<ScoredHit[]> {
  let folderFilter: string | null = null;
  if (project !== undefined) {
    const pf = await projectFolder(env, userId, project);
    if (!pf) return [];
    folderFilter = pf.folderId;
  }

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
    .bind(ftsExpr, userId, now, folderFilter, limit)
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

async function searchWordsScope(
  env: Env,
  caller: Extract<Caller, { kind: "user" }>,
  q: string,
  kinds: readonly string[],
  outKind: "decision" | "thread",
  limit: number,
): Promise<ScoredHit[]> {
  const terms = keywords(q).slice(0, 16);
  if (!terms.length) return [];
  const guest = isGuestRole(caller.user.role);
  const email = normalizeEmail(caller.user.email);
  const scoreExpr = sql.join(
    terms.map((term, index) => {
      const match =
        index === terms.length - 1
          ? sql`k.term >= ${term} and k.term < ${`${term}\u{10ffff}`}`
          : sql`k.term = ${term}`;
      return sql`(exists (select 1 from user_words_search k where k.entry_id = w.id and k.guest = ${guest ? sql`1` : sql`0`} and ${match}))`;
    }),
    sql` + `,
  );

  // Strict per-user ACL: caller must currently have read access (`levelSql(caller) is not null`)
  // on a live, non-sealed, comment-enabled artifact. Never exposes another user's private pages.
  const rows = await pageDb(env).all<{
    kind: string;
    artifactId: string;
    artifactTitle: string;
    threadId: string;
    commentId: string;
    question: string | null;
    text: string | null;
    optionLabel: string | null;
    at: string;
    matchedTerms: number;
  }>(sql`select w.kind, w.artifact_id as artifactId, artifacts.title as artifactTitle,
      w.thread_id as threadId, w.comment_id as commentId,
      ${guest ? sql`w.guest_question` : sql`w.question`} as question,
      nullif(${guest ? sql`w.guest_text` : sql`w.text`}, '') as text,
      ${guest ? sql`w.guest_option_label` : sql`w.option_label`} as optionLabel,
      w.at as at,
      (${scoreExpr}) as matchedTerms
    from user_words w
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
      and ${levelSql(caller)} is not null
      and (${scoreExpr}) > 0
    order by matchedTerms desc, w.at desc, w.artifact_id desc, w.comment_id desc
    limit ${limit}`);

  return rows.map((r, idx) => {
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
      score: 60 + (r.matchedTerms / terms.length) * 30 - idx * 0.5,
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

async function searchArtifactVersions(
  env: Env,
  caller: Extract<Caller, { kind: "user" }>,
  ftsExpr: string,
  rawQuery: string,
  limit: number,
): Promise<ScoredHit[]> {
  const email = normalizeEmail(caller.user.email);
  // 1) FTS5 search over caller's readable, non-sealed artifacts + current version metadata.
  const ftsRows = await pageDb(env)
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
    .limit(limit);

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

  // 2) Historical version commit/publish messages on readable, non-sealed artifacts.
  const needle = rawQuery.trim().toLowerCase().slice(0, 120);
  if (needle.length >= 2) {
    const msgRows = await pageDb(env)
      .select({
        id: artifacts.id,
        version: versions.version,
        title: artifacts.title,
        description: artifacts.description,
        createdAt: versions.createdAt,
        message: versions.message,
      })
      .from(versions)
      .innerJoin(artifacts, eq(artifacts.id, versions.artifactId))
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
          sql`${versions.message} is not null and instr(lower(${versions.message}), ${needle}) > 0`,
        ),
      )
      .orderBy(sql`${versions.createdAt} desc`, versions.artifactId)
      .limit(limit);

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
 * Closed-loop FTS5 search over caller's own memory pages and caller-readable
 * L2 records (Decisions, comment threads, artifact versions).
 */
export async function memorySearch(
  env: Env,
  caller: Caller,
  rawInput: MemorySearchInput,
): Promise<MemorySearchOutput> {
  const who = requireConnectableUser(caller);
  const input = parse<MemorySearchInput>(MemorySearchInputSchema, rawInput);
  const ftsExpr = sanitizeQuery(input.q);
  if (!ftsExpr) throw bad("q has no searchable words", "q");
  const scopes = new Set<MemorySearchScope>(input.scopes ?? ALL_SCOPES);
  const limit = input.limit ?? 10;
  const now = Date.now();

  const tasks: Promise<ScoredHit[]>[] = [];
  if (scopes.has("memory")) {
    tasks.push(
      searchMemoryPages(env, who.user.id, ftsExpr, input.project, limit, now),
    );
  }
  if (scopes.has("decisions")) {
    tasks.push(
      searchWordsScope(
        env,
        who,
        input.q,
        ["decision", "own_words_answer", "signoff_vote"],
        "decision",
        limit,
      ),
    );
  }
  if (scopes.has("threads")) {
    tasks.push(
      searchWordsScope(env, who, input.q, ["typed_comment"], "thread", limit),
    );
  }
  if (scopes.has("versions")) {
    tasks.push(searchArtifactVersions(env, who, ftsExpr, input.q, limit));
  }

  const buckets = await Promise.all(tasks);
  const merged = buckets
    .flat()
    .sort((a, b) => b.score - a.score || b.updatedMs - a.updatedMs)
    .slice(0, limit)
    .map((x) => x.hit);

  return { query: input.q, hits: merged };
}

// ---------------------------------------------------------------- memory_read

function actorLabel(actor: StoredActor): string {
  if (actor.kind === "guest") return actor.name || "guest";
  if (actor.agent?.name) return actor.agent.name;
  return actor.name || actor.ref;
}

function toReadComment(c: StoredComment): MemoryReadComment {
  const out: MemoryReadComment = {
    id: c.id,
    author: actorLabel(c.author),
    body: c.body,
    createdAt: c.createdAt,
  };
  if (c.ask) {
    const opts = c.ask.options.map((o) => ({ id: o.id, label: o.label }));
    const ans = c.ask.answer;
    const pickedOpt = ans
      ? opts.find((o) => o.id === ans.optionId)?.label
      : undefined;
    out.ask = {
      question: c.ask.question,
      options: opts,
      ...(ans
        ? {
            answer: {
              optionId: ans.optionId,
              ...(pickedOpt ? { optionLabel: pickedOpt } : {}),
              ...(ans.ownWords ? { ownWords: ans.ownWords } : {}),
              answeredAt: ans.at,
              by: actorLabel(ans.by),
            },
          }
        : {}),
    };
  }
  return out;
}

/**
 * Verbatim read of a memory page or referenced L2 artifact version / comment
 * thread / decision, strictly enforcing per-user ACLs.
 */
export async function memoryRead(
  env: Env,
  caller: RequestCaller,
  rawInput: MemoryReadInput,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<MemoryReadOutput> {
  requestCallerOf(caller);
  const who = requireConnectableUser(caller);
  const input = parse<MemoryReadInput>(MemoryReadInputSchema, rawInput);

  if (input.kind === "memory") {
    // page-read-ok: own-rows caller's own personal sealed memory item only
    const row = await env.DB.prepare(
      `select a.id as id, a.title as title, coalesce(a.description, '') as summary,
              a.current_version as currentVersion, a.updated_at as updatedAt,
              mp.key as projectKey,
              coalesce(mm.always_on, 0) as alwaysOn,
              mm.sources as sources,
              mm.last_used_at as lastUsedAt,
              coalesce(mm.hit_count, 0) as hitCount,
              mm.expires_at as expiresAt,
              exists (
                select 1 from memory_always_on_proposals p
                 where p.artifact_id = a.id and p.status = 'pending'
              ) as alwaysOnPending
         from artifacts a
         left join memory_meta mm on mm.artifact_id = a.id
         left join memory_projects mp on mp.folder_id = a.folder_id and mp.user_id = ?2
        where a.id = ?1 and a.space_id = ?2 and ${sealedRaw("a")} and a.deleted_at is null`,
    )
      .bind(input.id, who.user.id)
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
    const { artifact } = await authorize(env, caller, input.id, "view");
    const targetVersion = input.version ?? artifact.currentVersion;
    if (
      input.version !== undefined &&
      input.version !== artifact.currentVersion
    ) {
      await authorize(env, caller, input.id, "versions");
    }
    // page-read-ok: authorized by authorize(view[/versions]) immediately above
    const ver = await env.DB.prepare(
      `select version, entry, manifest, format, message, created_at as createdAt
         from versions
        where artifact_id = ?1 and version = ?2`,
    )
      .bind(artifact.id, targetVersion)
      .first<{
        version: number;
        entry: string;
        manifest: string;
        format: string | null;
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
    const fmt = ver.format ?? artifact.format;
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
    const obj = await env.FILES.get(
      entry.key,
      entry.size > MAX_READ_BYTES
        ? { range: { offset: 0, length: MAX_READ_BYTES } }
        : undefined,
    );
    if (!obj) throw notFound();
    const text = await obj.text();
    const sliced = sliceLines(text, input.fromLine, input.maxLines);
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
  const proof = await authorizePage(env, caller, input.id, "comments.read");
  if (proof.artifact.comments !== 1) throw notFound();
  const thread = await storeCall(() =>
    runtimeStub(env, proof.page).commentsGet(threadId),
  );
  // Recheck caller's live access after DO read (matches page-reads/threads.ts invariant).
  await recheck(env, proof.page, proof.caller);
  if (
    input.commentId !== undefined &&
    !thread.comments.some((c) => c.id === input.commentId)
  ) {
    throw notFound();
  }
  const comments = thread.comments.map(toReadComment);
  await recheck(env, proof.page, proof.caller);
  return {
    kind: input.kind,
    artifactId: proof.page,
    threadId: thread.id,
    status: thread.status,
    ...(input.commentId ? { focusCommentId: input.commentId } : {}),
    comments,
  };
}
