import { SHOWN_INBOX_KINDS } from "@oa/shared";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { artifacts, inboxItems, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { listFilterSql } from "./authz-sql.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { pageDb } from "./db.js";
import { type FolderRefs, folderRefsBatch } from "./folders.js";
import { callerShareOn, readableSql } from "./guard.js";
import { notSealedPageSql } from "./sealed.js";

/** Max recent update rows loaded into an inbox search or facets scan. */
const MAX_SEARCH_UPDATES = 500;

export type InboxSearchUpdateRow = {
  id: string;
  kind: "mention" | "reply" | "comment" | "share" | "decision";
  artifactId: string;
  title: string;
  threadId: string | null;
  commentId: string | null;
  actor: string;
  excerpt: string;
  agentName: string | null;
  createdAt: number;
  readAt: number | null;
};

type UserCaller = Extract<RequestCaller, { kind: "user" }>;
type ReadOpts = { excludeMemory?: boolean };

/**
 * ACL-scoped update rows for `who` (up to MAX_SEARCH_UPDATES, newest first),
 * strictly enforcing `readableSql`, `listFilterSql`, live artifacts, shown
 * inbox kinds, and optional sealed-memory exclusion for non-interactive callers.
 */
export async function readInboxUpdateRows(
  env: Env,
  who: UserCaller,
  opts?: ReadOpts,
): Promise<InboxSearchUpdateRow[]> {
  requestCallerOf(who);
  const rows = await pageDb(env)
    .select({
      id: inboxItems.id,
      kind: inboxItems.kind,
      artifactId: inboxItems.artifactId,
      title: artifacts.title,
      threadId: inboxItems.threadId,
      commentId: inboxItems.commentId,
      actor: inboxItems.actor,
      excerpt: inboxItems.excerpt,
      agentName: inboxItems.agentName,
      createdAt: inboxItems.createdAt,
      readAt: inboxItems.readAt,
    })
    .from(inboxItems)
    .innerJoin(artifacts, eq(artifacts.id, inboxItems.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        readableSql(who),
        listFilterSql(who, "all"),
        opts?.excludeMemory ? notSealedPageSql() : undefined,
        eq(inboxItems.userId, who.user.id),
        eq(inboxItems.level, "update"),
        isNull(artifacts.deletedAt),
        inArray(inboxItems.kind, [...SHOWN_INBOX_KINDS]),
      ),
    )
    .orderBy(desc(inboxItems.createdAt), desc(inboxItems.id))
    .limit(MAX_SEARCH_UPDATES);
  return rows as InboxSearchUpdateRow[];
}

export type InboxMentionRef = {
  id: string;
  artifactId: string;
  threadId: string | null;
  commentId: string | null;
  agentName: string | null;
};

/**
 * Looks up `(artifactId, threadId, commentId, agentName)` for specific
 * `needs_you` mention items owned by `who`, so guest/read-capped inbox search
 * can project them through the comment view (`guest: true`) instead of falling
 * back to lossy text redaction.
 */
export async function readInboxMentionRefs(
  env: Env,
  who: UserCaller,
  itemIds: readonly string[],
): Promise<Map<string, InboxMentionRef>> {
  requestCallerOf(who);
  const out = new Map<string, InboxMentionRef>();
  const unique = [...new Set(itemIds)];
  if (unique.length === 0) return out;

  const rows = await pageDb(env)
    .select({
      id: inboxItems.id,
      artifactId: inboxItems.artifactId,
      threadId: inboxItems.threadId,
      commentId: inboxItems.commentId,
      agentName: inboxItems.agentName,
    })
    .from(inboxItems)
    .innerJoin(artifacts, eq(artifacts.id, inboxItems.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        readableSql(who),
        listFilterSql(who, "all"),
        eq(inboxItems.userId, who.user.id),
        isNull(artifacts.deletedAt),
        sql`${inboxItems.id} in (select value from json_each(${JSON.stringify(unique)}))`,
      ),
    );
  for (const r of rows) {
    out.set(r.id, r as InboxMentionRef);
  }
  return out;
}

/**
 * Resolves the caller-visible folder reference and breadcrumb (Rule 9 & Rule 10)
 * for each readable artifact in `artifactIds`. A page reached only via direct
 * share or team/public link (where the caller has no level on the containing
 * folder) is absent from the returned map so private folder names never leak.
 */
export async function readVisibleFoldersForPages(
  env: Env,
  who: UserCaller,
  artifactIds: readonly string[],
  opts?: ReadOpts,
): Promise<Map<string, FolderRefs>> {
  requestCallerOf(who);
  const out = new Map<string, FolderRefs>();
  const unique = [...new Set(artifactIds)];
  if (unique.length === 0) return out;

  const db = pageDb(env);
  const rows = await db
    .select({
      id: artifacts.id,
      folderId: artifacts.folderId,
      spaceId: artifacts.spaceId,
    })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        sql`${artifacts.id} in (select value from json_each(${JSON.stringify(unique)}))`,
        isNotNull(artifacts.folderId),
        readableSql(who),
        opts?.excludeMemory ? notSealedPageSql() : undefined,
        isNull(artifacts.deletedAt),
      ),
    );

  const pageFolderKeys: {
    artifactId: string;
    folderId: string;
    spaceId: string;
  }[] = [];
  const uniqueFolderIds = new Set<string>();
  for (const r of rows) {
    if (r.folderId && r.spaceId) {
      pageFolderKeys.push({
        artifactId: r.id,
        folderId: r.folderId,
        spaceId: r.spaceId,
      });
      uniqueFolderIds.add(r.folderId);
    }
  }

  if (pageFolderKeys.length === 0) return out;

  const resolved = await folderRefsBatch(env, who, [...uniqueFolderIds]);
  for (const pf of pageFolderKeys) {
    const refs = resolved.get(`${pf.spaceId}:${pf.folderId}`);
    if (refs) out.set(pf.artifactId, refs);
  }
  return out;
}
