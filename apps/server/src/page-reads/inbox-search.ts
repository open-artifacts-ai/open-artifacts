import { type InboxBulkAction, SHOWN_INBOX_KINDS } from "@oa/shared";
import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { isHostedAiIdentity } from "../ai/identity.js";
import {
  artifactAsks,
  artifacts,
  heldRequests,
  inboxItems,
  inboxLater,
  shares,
  spaces,
  versions,
} from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import type { StoredActor } from "../runtime/comments-store.js";
import {
  decodeInboxCursor,
  encodeInboxCursor,
} from "../services/inbox-cursor.js";
import { pushOn } from "../services/web-push.js";
import { listFilterSql } from "./authz-sql.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { pageDb } from "./db.js";
import { type FolderRefs, folderRefsBatch } from "./folders.js";
import {
  callerNow,
  callerShareOn,
  commentsReadableSql,
  readableSql,
  recheck,
  sameUserSql,
} from "./guard.js";
import { VISIBLE_INBOX_THREAD_SQL } from "./inbox-threads.js";
import { notSealedPageSql } from "./sealed.js";

/** Max recent update rows loaded into an inbox search or facets scan. */
const MAX_SEARCH_UPDATES = 500;
/** One page of grouped updates (all or unread). */
const UPDATES_PAGE = 30;
/**
 * Exact, collision-free thread grouping key: thread-scoped items collapse per
 * `(artifact_id, thread_id)`, while non-thread items (`thread_id IS NULL`, such
 * as `share`) stay singletons keyed by primary key `id`.
 */
const THREAD_GROUP_PARTITION_SQL = sql.raw(
  "case when inbox_items.thread_id is null then inbox_items.id else inbox_items.artifact_id end, inbox_items.thread_id",
);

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
  doneAt: number | null;
};

type UserCaller = Extract<RequestCaller, { kind: "user" }>;
type ReadOpts = {
  excludeMemory?: boolean;
};

function inboxUpdateWhere(
  who: UserCaller,
  opts?: ReadOpts & { done?: boolean },
) {
  return and(
    readableSql(who),
    or(
      eq(inboxItems.kind, "share"),
      and(commentsReadableSql(who), eq(artifacts.comments, 1)),
    ),
    listFilterSql(who, "all"),
    opts?.excludeMemory ? notSealedPageSql() : undefined,
    eq(inboxItems.userId, who.user.id),
    or(eq(inboxItems.level, "update"), eq(inboxItems.kind, "mention")),
    sql.raw(VISIBLE_INBOX_THREAD_SQL),
    // Partition before the cap so newer archived rows can't crowd out active ones.
    opts?.done ? isNotNull(inboxItems.doneAt) : isNull(inboxItems.doneAt),
    isNull(artifacts.deletedAt),
    inArray(inboxItems.kind, [...SHOWN_INBOX_KINDS]),
  );
}

/**
 * Queries ACL-scoped updates collapsed to one row per `(artifact_id, thread_id)`
 * (latest activity by `created_at DESC, id DESC`), keeping `thread_id IS NULL`
 * rows ungrouped. A collapsed thread is unread (`readAt = null`) if ANY visible
 * row in its group is unread. Keyset cursor and read-state filters run AFTER
 * collapsing so pagination never skips or duplicates threads across pages.
 */
async function queryGroupedInboxUpdates(
  env: Env,
  who: UserCaller,
  opts: ReadOpts & {
    done?: boolean;
    read?: boolean;
    cursor?: { at: number; id: string } | null;
    limit: number;
  },
): Promise<InboxSearchUpdateRow[]> {
  const where = inboxUpdateWhere(who, opts);
  const readCond =
    opts.read === undefined
      ? sql``
      : opts.read
        ? sql`and readAt is not null`
        : sql`and readAt is null`;
  const cursorCond = opts.cursor
    ? sql`and (createdAt < ${opts.cursor.at} or (createdAt = ${opts.cursor.at} and id < ${opts.cursor.id}))`
    : sql``;
  return pageDb(env).all<InboxSearchUpdateRow>(sql`
    with grouped as (
      select
        inbox_items.id as id,
        inbox_items.kind as kind,
        inbox_items.artifact_id as artifactId,
        artifacts.title as title,
        inbox_items.thread_id as threadId,
        inbox_items.comment_id as commentId,
        inbox_items.actor as actor,
        inbox_items.excerpt as excerpt,
        inbox_items.agent_name as agentName,
        inbox_items.created_at as createdAt,
        case
          when count(*) over (partition by ${THREAD_GROUP_PARTITION_SQL})
             > count(inbox_items.read_at) over (partition by ${THREAD_GROUP_PARTITION_SQL})
          then null
          else max(inbox_items.read_at) over (partition by ${THREAD_GROUP_PARTITION_SQL})
        end as readAt,
        inbox_items.done_at as doneAt,
        row_number() over (
          partition by ${THREAD_GROUP_PARTITION_SQL}
          order by
            inbox_items.created_at desc,
            case when inbox_items.read_at is null then 0 else 1 end asc,
            inbox_items.id desc
        ) as rn
      from inbox_items
      inner join artifacts on artifacts.id = inbox_items.artifact_id
      left join spaces on spaces.id = artifacts.space_id
      left join shares on ${callerShareOn(who)}
      where ${where}
    )
    select
      id,
      kind,
      artifactId,
      title,
      threadId,
      commentId,
      actor,
      excerpt,
      agentName,
      createdAt,
      readAt,
      doneAt
    from grouped
    where rn = 1
      ${readCond}
      ${cursorCond}
    order by createdAt desc, id desc
    limit ${opts.limit}
  `);
}

/**
 * ACL-scoped update rows for `who` (up to MAX_SEARCH_UPDATES, newest first),
 * grouped to one row per thread, strictly enforcing `readableSql`,
 * `listFilterSql`, live artifacts, shown inbox kinds, and optional
 * sealed-memory exclusion for non-interactive callers.
 */
export async function readInboxUpdateRows(
  env: Env,
  who: UserCaller,
  opts?: ReadOpts & { done?: boolean; read?: boolean; limit?: number },
): Promise<InboxSearchUpdateRow[]> {
  requestCallerOf(who);
  return queryGroupedInboxUpdates(env, who, {
    ...opts,
    // Callers pass the cap plus one to detect truncation; never unbounded.
    limit: Math.max(1, Math.min(opts?.limit ?? MAX_SEARCH_UPDATES, 5001)),
  });
}

/**
 * Count of distinct unread update threads (plus unread non-thread items like
 * shares) visible to `who`. Matches the unread rows returned by Updates.
 */
export async function readInboxUnreadUpdateCount(
  env: Env,
  who: UserCaller,
  opts?: ReadOpts,
): Promise<number> {
  requestCallerOf(who);
  const where = and(inboxUpdateWhere(who, opts), isNull(inboxItems.readAt));
  const [row] = await pageDb(env).all<{ n: number }>(sql`
    select count(*) as n from (
      select 1
      from inbox_items
      inner join artifacts on artifacts.id = inbox_items.artifact_id
      left join spaces on spaces.id = artifacts.space_id
      left join shares on ${callerShareOn(who)}
      where ${where}
      group by ${THREAD_GROUP_PARTITION_SQL}
    )
  `);
  return row?.n ?? 0;
}

/**
 * Count of distinct unread update threads (plus non-thread items) that arrived
 * in `[from, to)` and the distinct pages they are on ("While you were away").
 */
export async function readInboxAwayCount(
  env: Env,
  who: UserCaller,
  from: number,
  to: number,
  opts?: ReadOpts,
): Promise<{ count: number; pages: number }> {
  requestCallerOf(who);
  const where = and(
    inboxUpdateWhere(who, opts),
    isNull(inboxItems.readAt),
    gte(inboxItems.createdAt, from),
    lt(inboxItems.createdAt, to),
  );
  const [row] = await pageDb(env).all<{ n: number; p: number }>(sql`
    select
      count(*) as n,
      count(distinct artifactId) as p
    from (
      select inbox_items.artifact_id as artifactId
      from inbox_items
      inner join artifacts on artifacts.id = inbox_items.artifact_id
      left join spaces on spaces.id = artifacts.space_id
      left join shares on ${callerShareOn(who)}
      where ${where}
      group by ${THREAD_GROUP_PARTITION_SQL}
    )
  `);
  return { count: row?.n ?? 0, pages: row?.p ?? 0 };
}

/**
 * One page of all active ACL-scoped update rows for `who`, collapsed to one
 * row per thread (newest first, 30 per page with stable keyset cursor).
 */
export async function readInboxUpdatesPage(
  env: Env,
  who: UserCaller,
  cursor: string | undefined,
  opts?: ReadOpts,
): Promise<{ rows: InboxSearchUpdateRow[]; next: string | null }> {
  requestCallerOf(who);
  const at = cursor ? decodeInboxCursor(cursor) : null;
  const rows = await queryGroupedInboxUpdates(env, who, {
    ...opts,
    cursor: at,
    limit: UPDATES_PAGE + 1,
  });
  const more = rows.length > UPDATES_PAGE;
  const page = rows.slice(0, UPDATES_PAGE);
  const last = page[page.length - 1];
  return {
    rows: page,
    next: more && last ? encodeInboxCursor(last.createdAt, last.id) : null,
  };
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

export type InboxProjectRef = { namespace: string; label: string };

/**
 * #4264 / #4593: batch-read project namespace for a set of artifact IDs.
 * Priority: the artifact's explicit linked agent identity (#4286 relink),
 * then the newest version that carries a non-null agent identity (the bus
 * session that proved the publish). Returns artifactId → {namespace, label}
 * where label is the short basename of the namespace (last segment after `/`).
 */
export async function readProjectsForPages(
  env: Env,
  who: UserCaller,
  artifactIds: readonly string[],
): Promise<Map<string, InboxProjectRef>> {
  requestCallerOf(who);
  const unique = [...new Set(artifactIds)];
  if (unique.length === 0) return new Map();
  const db = pageDb(env);
  const rows = await db
    .select({
      id: artifacts.id,
      linked: artifacts.linkedAgentIdentity,
      latest: sql<string | null>`(
        select ${versions.agentIdentity} from ${versions}
        where ${versions.artifactId} = ${artifacts.id}
          and ${versions.agentIdentity} is not null
        order by ${versions.version} desc limit 1
      )`,
    })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        sql`${artifacts.id} in (select value from json_each(${JSON.stringify(unique)}))`,
        readableSql(who),
        isNull(artifacts.deletedAt),
      ),
    );
  const out = new Map<string, InboxProjectRef>();
  for (const row of rows) {
    const ref = projectRefOf(row.linked) ?? projectRefOf(row.latest);
    if (ref) out.set(row.id, ref);
  }
  return out;
}

function projectRefOf(json: string | null): InboxProjectRef | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as {
      namespace?: unknown;
      kind?: string;
      identityId?: string;
    };
    if (isHostedAiIdentity(parsed)) return null;
    return inboxProjectRef(parsed?.namespace);
  } catch {
    return null;
  }
}

export function inboxProjectRef(namespace: unknown): InboxProjectRef | null {
  if (typeof namespace !== "string" || !namespace.trim()) return null;
  const label = namespace.slice(namespace.lastIndexOf("/") + 1);
  return label ? { namespace, label } : null;
}

/**
 * #4600: a decided item's actor is the answerer. Read the original asker
 * for both open and decided asks in one batch, scoped to the recipient and
 * the exact (page, comment) pair. A teammate's bus project stays private.
 */
export async function readInboxAskAgents(
  env: Env,
  who: UserCaller,
  asks: readonly [string, string][],
  opts?: ReadOpts,
) {
  requestCallerOf(who);
  const out = new Map<string, { identityId: string; namespace?: string }>();
  if (!asks.length) return out;
  const rows = await pageDb(env)
    .select({
      artifactId: artifactAsks.artifactId,
      commentId: artifactAsks.commentId,
      asker: artifactAsks.asker,
    })
    .from(artifactAsks)
    .innerJoin(artifacts, eq(artifacts.id, artifactAsks.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        sql`(${artifactAsks.artifactId}, ${artifactAsks.commentId}) in
        (select json_extract(value, '$[0]'), json_extract(value, '$[1]') from json_each(${JSON.stringify(asks)}))`,
        eq(artifactAsks.addressee, who.user.id),
        sql`json_valid(${artifactAsks.asker})`,
        eq(artifacts.comments, 1),
        isNull(artifacts.deletedAt),
        commentsReadableSql(who),
        opts?.excludeMemory ? notSealedPageSql() : undefined,
      ),
    );
  for (const row of rows) {
    if (!row.asker) continue;
    const actor = JSON.parse(row.asker) as StoredActor;
    if (
      actor?.kind === "user" &&
      actor.ref === who.user.id &&
      actor.agent?.identity?.identityId
    )
      out.set(`${row.artifactId}:${row.commentId}`, actor.agent.identity);
  }
  return out;
}

/**
 * Open, filled, readable decisions that aren't snoozed (#4420, #4553).
 * Probe the receiver and unread indexes in the same trip so /me can skip
 * building large queries for empty queues (#4975). Only a miss is conclusive.
 * Hits still need the full access and visibility checks before counting.
 */
export async function readInboxBadge(
  env: Env,
  who: UserCaller,
  opts?: ReadOpts,
  now = Date.now(),
) {
  requestCallerOf(who);
  const [row] = await pageDb(env)
    .select({
      asks: sql<number>`count(distinct ${artifactAsks.commentId})`,
      hasHeld: sql<number>`exists (select 1 from ${heldRequests} where ${heldRequests.receiverId} = ${who.user.id})`,
      hasUnread: sql<number>`exists (select 1 from ${inboxItems} where ${inboxItems.userId} = ${who.user.id} and ${inboxItems.readAt} is null)`,
    })
    .from(artifactAsks)
    .innerJoin(artifacts, eq(artifacts.id, artifactAsks.artifactId))
    .where(
      and(
        listFilterSql(who, "all", false, undefined, undefined, true),
        opts?.excludeMemory ? notSealedPageSql() : undefined,
        eq(artifactAsks.addressee, who.user.id),
        eq(artifactAsks.open, 1),
        sql`${artifacts.deletedAt} is null and ${artifacts.comments} = 1`,
        sql`${artifactAsks.question} is not null and ${artifactAsks.asker} is not null and ${artifactAsks.askedAt} is not null`,
        sql`not exists (select 1 from inbox_later l where l.user_id = ${who.user.id} and l.item_id = 'ask:' || ${artifactAsks.commentId} and l.until > ${now})`,
      ),
    );
  return {
    asks: row?.asks ?? 0,
    hasHeld: row?.hasHeld !== 0,
    hasUnread: row?.hasUnread !== 0,
  };
}

/** The unique (user, item) join partitions asks before either list is capped. */
export async function readInboxAskRows(
  env: Env,
  who: UserCaller,
  now: number,
  limit: number,
  opts?: ReadOpts & { activeOnly?: boolean },
) {
  requestCallerOf(who);
  const query = (snoozed: boolean) =>
    pageDb(env)
      .select({
        artifactId: artifactAsks.artifactId,
        title: artifacts.title,
        threadId: artifactAsks.threadId,
        commentId: artifactAsks.commentId,
        question: artifactAsks.question,
        asker: artifactAsks.asker,
        askedAt: artifactAsks.askedAt,
        confirm: artifactAsks.confirm,
        until: inboxLater.until,
      })
      .from(artifactAsks)
      .innerJoin(artifacts, eq(artifacts.id, artifactAsks.artifactId))
      .leftJoin(
        inboxLater,
        and(
          eq(inboxLater.userId, who.user.id),
          eq(inboxLater.itemId, sql`'ask:' || ${artifactAsks.commentId}`),
        ),
      )
      .where(
        and(
          listFilterSql(who, "all", false, undefined, undefined, true),
          opts?.excludeMemory ? notSealedPageSql() : undefined,
          eq(artifactAsks.addressee, who.user.id),
          eq(artifactAsks.open, 1),
          isNull(artifacts.deletedAt),
          eq(artifacts.comments, 1),
          isNotNull(artifactAsks.question),
          isNotNull(artifactAsks.asker),
          isNotNull(artifactAsks.askedAt),
          snoozed
            ? gt(inboxLater.until, now)
            : or(isNull(inboxLater.until), lte(inboxLater.until, now)),
        ),
      )
      .orderBy(
        ...(snoozed
          ? [inboxLater.until]
          : [
              desc(isNotNull(inboxLater.until)),
              sql`case when ${artifactAsks.confirm} = 1 then 0 else 1 end`,
            ]),
        artifactAsks.askedAt,
        artifactAsks.commentId,
      )
      // Keep the existing active lookahead for live waiting agents.
      .limit(snoozed ? limit : limit * 2);
  const [active, later] = await Promise.all([
    query(false),
    opts?.activeOnly ? [] : query(true),
  ]);
  return [...active, ...later];
}

export type InboxDecisionActorHint = {
  artifactId: string;
  commentId: string;
  users: {
    email: string;
    name: string;
    displayName: string | null;
    invited: boolean;
  }[];
  hasUnknownUser: boolean;
};

/**
 * ACL-scoped D1 human participant hints for decided decisions (`user_words`
 * voters/deciders and `artifact_asks` user addressees) so `inboxFacets({ kind:
 * "from", q })` can pre-filter unmatched actor queries without reading every
 * decision thread DO or calling BusHub.
 */
export async function readInboxDecisionActors(
  env: Env,
  who: UserCaller,
  commentIds: readonly string[],
  opts?: ReadOpts,
): Promise<Map<string, InboxDecisionActorHint>> {
  requestCallerOf(who);
  const out = new Map<string, InboxDecisionActorHint>();
  const unique = [...new Set(commentIds)].filter(Boolean);
  if (unique.length === 0) return out;

  const idsJson = JSON.stringify(unique);
  const sealedSql = opts?.excludeMemory
    ? sql`and ${notSealedPageSql()}`
    : sql``;
  const db = pageDb(env);

  const [wordRows, askRows] = await Promise.all([
    db.all<{
      artifactId: string;
      commentId: string;
      email: string | null;
      name: string | null;
      displayName: string | null;
      invited: number | null;
    }>(sql`select w.artifact_id as artifactId, w.comment_id as commentId,
      u.email, u.name, u.display_name as displayName,
      (u.invited_at is not null and u.last_seen_at is null) as invited
      from user_words w
      join artifacts on artifacts.id = w.artifact_id
      left join spaces on spaces.id = artifacts.space_id
      left join shares on ${callerShareOn(who)}
      left join users u on u.id = w.user_id
      where w.comment_id in (select value from json_each(${idsJson}))
        and artifacts.deleted_at is null
        and artifacts.comments = 1
        and ${commentsReadableSql(who)}
        and ${listFilterSql(who, "all")}
        ${sealedSql}`),
    db.all<{
      artifactId: string;
      commentId: string;
      email: string | null;
      name: string | null;
      displayName: string | null;
      invited: number | null;
    }>(sql`select a.artifact_id as artifactId, a.comment_id as commentId,
      u.email, u.name, u.display_name as displayName,
      (u.invited_at is not null and u.last_seen_at is null) as invited
      from artifact_asks a
      join artifacts on artifacts.id = a.artifact_id
      left join spaces on spaces.id = artifacts.space_id
      left join shares on ${callerShareOn(who)}
      left join users u on u.id = a.addressee
      where a.comment_id in (select value from json_each(${idsJson}))
        and a.addressee not like 'agent:%'
        and a.addressee not like 'role:%'
        and artifacts.deleted_at is null
        and artifacts.comments = 1
        and ${commentsReadableSql(who)}
        and ${listFilterSql(who, "all")}
        ${sealedSql}`),
  ]);

  const ensure = (artifactId: string, commentId: string) => {
    const key = `${artifactId}:${commentId}`;
    let cur = out.get(key);
    if (!cur) {
      cur = {
        artifactId,
        commentId,
        users: [],
        hasUnknownUser: false,
      };
      out.set(key, cur);
    }
    return cur;
  };

  for (const r of [...wordRows, ...askRows]) {
    const h = ensure(r.artifactId, r.commentId);
    if (r.email !== null && r.name !== null) {
      h.users.push({
        email: r.email,
        name: r.name,
        displayName: r.displayName,
        invited: !!r.invited,
      });
    } else {
      h.hasUnknownUser = true;
    }
  }

  return out;
}

export type InboxBulkTarget =
  | {
      id: string;
      kind: "inbox_item";
      itemKind: "mention" | "reply" | "comment" | "share" | "decision";
      inboxLevel: "needs_you" | "update";
      artifactId: string;
      threadId: string | null;
      createdAt: number;
      readAt: number | null;
      doneAt: number | null;
      actorJson: string;
    }
  | {
      id: string;
      kind: "ask";
      artifactId: string;
      threadId: string;
      commentId: string;
      actorJson: string | null;
    }
  | {
      id: string;
      kind: "request";
      artifactId: string;
    };

/**
 * ACL-scoped lookup of caller-owned inbox targets by explicit item IDs
 * (`ask:<commentId>`, `request:<id>`, or stored `inbox_items.id`).
 * Strictly enforces `readableSql`, `listFilterSql`, live artifacts, optional
 * sealed-memory exclusion, and per-user ownership so callers can never read
 * or triage another user's items or items on pages they cannot open.
 */
export async function readInboxBulkTargetsByIds(
  env: Env,
  who: UserCaller,
  itemIds: readonly string[],
  opts?: ReadOpts & { nowMs?: number },
): Promise<Map<string, InboxBulkTarget>> {
  requestCallerOf(who);
  const out = new Map<string, InboxBulkTarget>();
  const unique = [...new Set(itemIds)].filter(Boolean);
  if (unique.length === 0) return out;

  const askCommentIds: string[] = [];
  const requestIds: string[] = [];
  const storedItemIds: string[] = [];
  for (const id of unique) {
    if (id.startsWith("ask:")) {
      const cid = id.slice("ask:".length);
      if (cid) askCommentIds.push(cid);
    } else if (id.startsWith("request:")) {
      const rid = id.slice("request:".length);
      if (rid) requestIds.push(rid);
    } else if (!id.startsWith("away:")) {
      storedItemIds.push(id);
    }
  }

  const db = pageDb(env);
  const sealedCond = opts?.excludeMemory ? notSealedPageSql() : undefined;
  const nowMs = opts?.nowMs ?? Date.now();

  const [itemRows, askRows, reqRows] = await Promise.all([
    storedItemIds.length > 0
      ? db
          .select({
            id: inboxItems.id,
            kind: inboxItems.kind,
            level: inboxItems.level,
            artifactId: inboxItems.artifactId,
            threadId: inboxItems.threadId,
            createdAt: inboxItems.createdAt,
            readAt: inboxItems.readAt,
            doneAt: inboxItems.doneAt,
            actor: inboxItems.actor,
          })
          .from(inboxItems)
          .innerJoin(artifacts, eq(artifacts.id, inboxItems.artifactId))
          .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
          .leftJoin(shares, callerShareOn(who))
          .where(
            and(
              readableSql(who),
              or(
                eq(inboxItems.kind, "share"),
                and(commentsReadableSql(who), eq(artifacts.comments, 1)),
              ),
              listFilterSql(who, "all"),
              sealedCond,
              eq(inboxItems.userId, who.user.id),
              isNull(artifacts.deletedAt),
              sql`${inboxItems.id} in (select value from json_each(${JSON.stringify(storedItemIds)}))`,
            ),
          )
      : Promise.resolve([]),
    askCommentIds.length > 0
      ? db
          .select({
            artifactId: artifactAsks.artifactId,
            threadId: artifactAsks.threadId,
            commentId: artifactAsks.commentId,
            asker: artifactAsks.asker,
          })
          .from(artifactAsks)
          .innerJoin(artifacts, eq(artifacts.id, artifactAsks.artifactId))
          .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
          .leftJoin(shares, callerShareOn(who))
          .where(
            and(
              commentsReadableSql(who),
              listFilterSql(who, "all"),
              sealedCond,
              eq(artifactAsks.addressee, who.user.id),
              eq(artifactAsks.open, 1),
              isNotNull(artifactAsks.question),
              isNotNull(artifactAsks.asker),
              isNotNull(artifactAsks.askedAt),
              isNull(artifacts.deletedAt),
              eq(artifacts.comments, 1),
              sql`${artifactAsks.commentId} in (select value from json_each(${JSON.stringify(askCommentIds)}))`,
            ),
          )
      : Promise.resolve([]),
    requestIds.length > 0
      ? db
          .select({
            id: heldRequests.id,
            artifactId: heldRequests.artifactId,
          })
          .from(heldRequests)
          .innerJoin(artifacts, eq(artifacts.id, heldRequests.artifactId))
          .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
          .leftJoin(shares, callerShareOn(who))
          .where(
            and(
              commentsReadableSql(who),
              listFilterSql(who, "all"),
              sealedCond,
              eq(heldRequests.receiverId, who.user.id),
              isNull(artifacts.deletedAt),
              eq(artifacts.comments, 1),
              sql`(${heldRequests.quietUntil} is null or ${heldRequests.quietUntil} <= ${nowMs})`,
              sql`exists (select 1 from held_request_items hri where hri.request_id = ${heldRequests.id} and hri.state = 'held' and hri.expires_at > ${nowMs})`,
              sql`${heldRequests.id} in (select value from json_each(${JSON.stringify(requestIds)}))`,
            ),
          )
      : Promise.resolve([]),
  ]);

  for (const r of itemRows) {
    out.set(r.id, {
      id: r.id,
      kind: "inbox_item",
      itemKind: r.kind as
        | "mention"
        | "reply"
        | "comment"
        | "share"
        | "decision",
      inboxLevel: r.level as "needs_you" | "update",
      artifactId: r.artifactId,
      threadId: r.threadId,
      createdAt: r.createdAt,
      readAt: r.readAt,
      doneAt: r.doneAt,
      actorJson: r.actor,
    });
  }
  for (const r of askRows) {
    const id = `ask:${r.commentId}`;
    if (!out.has(id)) {
      out.set(id, {
        id,
        kind: "ask",
        artifactId: r.artifactId,
        threadId: r.threadId,
        commentId: r.commentId,
        actorJson: r.asker,
      });
    }
  }
  for (const r of reqRows) {
    out.set(`request:${r.id}`, {
      id: `request:${r.id}`,
      kind: "request",
      artifactId: r.artifactId,
    });
  }

  return out;
}

/**
 * ACL-scoped lookup of caller-owned open/visible inbox items for a single
 * artifact, bounded to `limit` items. Verifies caller read access first
 * (`readable: false` when inaccessible, deleted, or sealed for non-interactive
 * callers so the caller cannot triage or probe inaccessible artifacts).
 */
export async function readInboxBulkTargetsByArtifact(
  env: Env,
  who: UserCaller,
  artifactId: string,
  opts: ReadOpts & {
    action: InboxBulkAction;
    muteKind?: "page" | "agent";
    limit: number;
    nowMs?: number;
  },
): Promise<{ readable: boolean; items: InboxBulkTarget[] }> {
  requestCallerOf(who);
  const db = pageDb(env);
  const sealedCond = opts.excludeMemory ? notSealedPageSql() : undefined;
  const limit = Math.max(1, Math.min(50, opts.limit));
  const nowMs = opts.nowMs ?? Date.now();

  const page = await db
    .select({
      id: artifacts.id,
      comments: artifacts.comments,
      canReadComments: sql<number>`case when ${commentsReadableSql(who)} then 1 else 0 end`,
    })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        eq(artifacts.id, artifactId),
        isNull(artifacts.deletedAt),
        readableSql(who),
        listFilterSql(who, "all"),
        sealedCond,
      ),
    )
    .limit(1);

  const visiblePage = page[0];
  if (!visiblePage) {
    return { readable: false, items: [] };
  }
  const canReadComments =
    visiblePage.canReadComments === 1 && visiblePage.comments === 1;

  if (
    opts.action === "read" ||
    opts.action === "done" ||
    opts.action === "unread"
  ) {
    const baseWhere = and(
      eq(inboxItems.userId, who.user.id),
      eq(inboxItems.artifactId, artifactId),
      or(eq(inboxItems.level, "update"), eq(inboxItems.kind, "mention")),
      opts.action === "unread"
        ? isNotNull(inboxItems.doneAt)
        : isNull(inboxItems.doneAt),
      sql.raw(VISIBLE_INBOX_THREAD_SQL),
      canReadComments
        ? inArray(inboxItems.kind, [...SHOWN_INBOX_KINDS])
        : eq(inboxItems.kind, "share"),
    );
    const readFilter = opts.action === "read" ? sql`and readAt is null` : sql``;
    const rows = await db.all<{
      id: string;
      kind: string;
      level: string;
      artifactId: string;
      threadId: string | null;
      createdAt: number;
      readAt: number | null;
      doneAt: number | null;
      actor: string;
    }>(sql`
      with grouped as (
        select
          inbox_items.id as id,
          inbox_items.kind as kind,
          inbox_items.level as level,
          inbox_items.artifact_id as artifactId,
          inbox_items.thread_id as threadId,
          inbox_items.created_at as createdAt,
          case
            when count(*) over (partition by ${THREAD_GROUP_PARTITION_SQL})
               > count(inbox_items.read_at) over (partition by ${THREAD_GROUP_PARTITION_SQL})
            then null
            else max(inbox_items.read_at) over (partition by ${THREAD_GROUP_PARTITION_SQL})
          end as readAt,
          inbox_items.done_at as doneAt,
          inbox_items.actor as actor,
          row_number() over (
            partition by ${THREAD_GROUP_PARTITION_SQL}
            order by
              inbox_items.created_at desc,
              case when inbox_items.read_at is null then 0 else 1 end asc,
              inbox_items.id desc
          ) as rn
        from inbox_items
        where ${baseWhere}
      )
      select
        id,
        kind,
        level,
        artifactId,
        threadId,
        createdAt,
        readAt,
        doneAt,
        actor
      from grouped
      where rn = 1
        ${readFilter}
      order by createdAt desc, id desc
      limit ${limit}
    `);
    return {
      readable: true,
      items: rows.map((r) => ({
        id: r.id,
        kind: "inbox_item",
        itemKind: r.kind as
          | "mention"
          | "reply"
          | "comment"
          | "share"
          | "decision",
        inboxLevel: r.level as "needs_you" | "update",
        artifactId: r.artifactId,
        threadId: r.threadId,
        createdAt: r.createdAt,
        readAt: r.readAt,
        doneAt: r.doneAt,
        actorJson: r.actor,
      })),
    };
  }

  const isMuteAgent =
    opts.action === "mute_source" && opts.muteKind === "agent";

  const [askRows, reqRows, itemRows] = await Promise.all([
    canReadComments && visiblePage.comments === 1
      ? db
          .select({
            artifactId: artifactAsks.artifactId,
            threadId: artifactAsks.threadId,
            commentId: artifactAsks.commentId,
            asker: artifactAsks.asker,
          })
          .from(artifactAsks)
          .where(
            and(
              eq(artifactAsks.artifactId, artifactId),
              eq(artifactAsks.addressee, who.user.id),
              eq(artifactAsks.open, 1),
              isNotNull(artifactAsks.question),
              isNotNull(artifactAsks.asker),
              isNotNull(artifactAsks.askedAt),
              opts.action === "snooze"
                ? sql`not exists (select 1 from inbox_later l where l.user_id = ${who.user.id} and l.item_id = 'ask:' || ${artifactAsks.commentId} and l.until > ${nowMs})`
                : undefined,
              isMuteAgent
                ? sql`json_valid(${artifactAsks.asker}) and json_type(${artifactAsks.asker}, '$.agent.identity.identityId') = 'text' and length(json_extract(${artifactAsks.asker}, '$.agent.identity.identityId')) > 0 and not exists (select 1 from inbox_mutes m where m.user_id = ${who.user.id} and m.kind = 'agent' and m.target_id = json_extract(${artifactAsks.asker}, '$.agent.identity.identityId'))`
                : undefined,
            ),
          )
          .orderBy(
            ...(opts.action === "snooze"
              ? [artifactAsks.askedAt]
              : [
                  sql`case when exists (select 1 from inbox_later l where l.user_id = ${who.user.id} and l.item_id = 'ask:' || ${artifactAsks.commentId} and l.until > ${nowMs}) then 1 else 0 end asc`,
                  desc(artifactAsks.askedAt),
                ]),
          )
          .limit(limit)
      : Promise.resolve([]),
    opts.action === "snooze" && canReadComments
      ? db
          .select({
            id: heldRequests.id,
            artifactId: heldRequests.artifactId,
          })
          .from(heldRequests)
          .where(
            and(
              eq(heldRequests.artifactId, artifactId),
              eq(heldRequests.receiverId, who.user.id),
              sql`(${heldRequests.quietUntil} is null or ${heldRequests.quietUntil} <= ${nowMs})`,
              sql`exists (select 1 from held_request_items hri where hri.request_id = ${heldRequests.id} and hri.state = 'held' and hri.expires_at > ${nowMs})`,
              sql`not exists (select 1 from inbox_later l where l.user_id = ${who.user.id} and l.item_id = 'request:' || ${heldRequests.id} and l.until > ${nowMs})`,
            ),
          )
          .orderBy(heldRequests.lastAt)
          .limit(limit)
      : Promise.resolve([]),
    db
      .select({
        id: inboxItems.id,
        kind: inboxItems.kind,
        level: inboxItems.level,
        artifactId: inboxItems.artifactId,
        threadId: inboxItems.threadId,
        createdAt: inboxItems.createdAt,
        readAt: inboxItems.readAt,
        doneAt: inboxItems.doneAt,
        actor: inboxItems.actor,
      })
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.userId, who.user.id),
          eq(inboxItems.artifactId, artifactId),
          ...(opts.action === "snooze" || opts.action === "withdraw"
            ? [sql`0`]
            : [
                sql.raw(VISIBLE_INBOX_THREAD_SQL),
                canReadComments
                  ? inArray(inboxItems.kind, [...SHOWN_INBOX_KINDS])
                  : eq(inboxItems.kind, "share"),
                ...(isMuteAgent
                  ? [
                      sql`json_valid(${inboxItems.actor}) and json_type(${inboxItems.actor}, '$.agent.identity.identityId') = 'text' and length(json_extract(${inboxItems.actor}, '$.agent.identity.identityId')) > 0 and not exists (select 1 from inbox_mutes m where m.user_id = ${who.user.id} and m.kind = 'agent' and m.target_id = json_extract(${inboxItems.actor}, '$.agent.identity.identityId'))`,
                    ]
                  : []),
              ]),
        ),
      )
      .orderBy(desc(inboxItems.createdAt), desc(inboxItems.id))
      .limit(limit),
  ]);

  const items: InboxBulkTarget[] = [];
  const seen = new Set<string>();
  for (const r of askRows) {
    if (items.length >= limit) break;
    const id = `ask:${r.commentId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      kind: "ask",
      artifactId: r.artifactId,
      threadId: r.threadId,
      commentId: r.commentId,
      actorJson: r.asker,
    });
  }
  for (const r of reqRows) {
    if (items.length >= limit) break;
    const id = `request:${r.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({ id, kind: "request", artifactId: r.artifactId });
  }
  for (const r of itemRows) {
    if (items.length >= limit) break;
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    items.push({
      id: r.id,
      kind: "inbox_item",
      itemKind: r.kind as
        | "mention"
        | "reply"
        | "comment"
        | "share"
        | "decision",
      inboxLevel: r.level as "needs_you" | "update",
      artifactId: r.artifactId,
      threadId: r.threadId,
      createdAt: r.createdAt,
      readAt: r.readAt,
      doneAt: r.doneAt,
      actorJson: r.actor,
    });
  }

  return { readable: true, items };
}

type UpdateAction = "read" | "done" | "unread";

// Use the same state guard before the artifact limit and at write time.
function eligibleUpdate(action: UpdateAction) {
  return and(
    or(eq(inboxItems.level, "update"), eq(inboxItems.kind, "mention")),
    action === "unread"
      ? isNotNull(inboxItems.doneAt)
      : isNull(inboxItems.doneAt),
    action === "read" ? isNull(inboxItems.readAt) : undefined,
  );
}

/** Only caller-owned, ACL-resolved updates. Thread-scoped targets update all
 * eligible sibling rows in `(user_id, artifact_id, thread_id)` up through the
 * target's `(created_at, id)` watermark so older messages never linger while a
 * newer reply arriving concurrently is never swallowed. Returns the subset of
 * requested target IDs that caused a state change. */
export async function setInboxUpdateState(
  env: Env,
  who: UserCaller,
  targets: readonly InboxBulkTarget[],
  action: UpdateAction,
  now: number,
): Promise<string[]> {
  requestCallerOf(who);
  const itemTargets = targets.filter(
    (t): t is Extract<InboxBulkTarget, { kind: "inbox_item" }> =>
      t.kind === "inbox_item",
  );
  if (!itemTargets.length) return [];
  const db = pageDb(env);
  const userId = who.user.id;
  const updatedIds: string[] = [];

  const standaloneIds: string[] = [];
  const threadGroups = new Map<
    string,
    {
      artifactId: string;
      threadId: string;
      createdAt: number;
      id: string;
      targets: Extract<InboxBulkTarget, { kind: "inbox_item" }>[];
    }
  >();

  for (const t of itemTargets) {
    if (t.threadId === null) {
      standaloneIds.push(t.id);
      continue;
    }
    // Check target-level state guard so an already-active row never resurrects
    // an older resolved sibling on "unread" or re-archives on "done".
    if (action === "unread" && t.doneAt === null) continue;
    if (action !== "unread" && t.doneAt !== null) continue;
    const key = `${t.artifactId}\0${t.threadId}`;
    const cur = threadGroups.get(key);
    if (!cur) {
      threadGroups.set(key, {
        artifactId: t.artifactId,
        threadId: t.threadId,
        createdAt: t.createdAt,
        id: t.id,
        targets: [t],
      });
    } else {
      cur.targets.push(t);
      if (
        t.createdAt > cur.createdAt ||
        (t.createdAt === cur.createdAt && t.id > cur.id)
      ) {
        cur.createdAt = t.createdAt;
        cur.id = t.id;
      }
    }
  }

  if (standaloneIds.length > 0) {
    const change = db
      .update(inboxItems)
      .set(
        action === "done"
          ? { doneAt: now, readAt: sql`coalesce(${inboxItems.readAt}, ${now})` }
          : action === "unread"
            ? { doneAt: null, readAt: null }
            : { readAt: now },
      )
      .where(
        and(
          eq(inboxItems.userId, userId),
          inArray(inboxItems.id, standaloneIds),
          eligibleUpdate(action),
        ),
      )
      .returning({ id: inboxItems.id });
    if (action !== "done") {
      for (const row of await change) updatedIds.push(row.id);
    } else {
      // Clear legacy mention snoozes even on an already-read row. Commit both
      // writes together so a failed cleanup cannot leave a half-archived batch.
      const keys = standaloneIds.flatMap((id) => [id, `mention:${id}`]);
      const [changed] = await db.batch([
        change,
        db
          .delete(inboxLater)
          .where(
            and(
              eq(inboxLater.userId, userId),
              sql`${inboxLater.itemId} in (select value from json_each(${JSON.stringify(keys)}))`,
            ),
          ),
      ]);
      for (const row of changed) updatedIds.push(row.id);
    }
  }

  for (const group of threadGroups.values()) {
    const watermark = or(
      lt(inboxItems.createdAt, group.createdAt),
      and(
        eq(inboxItems.createdAt, group.createdAt),
        lte(inboxItems.id, group.id),
      ),
    );
    const selfStateGuard =
      action === "unread"
        ? sql`exists (select 1 from inbox_items s where s.id = ${group.id} and s.user_id = ${userId} and s.done_at is not null)`
        : sql`exists (select 1 from inbox_items s where s.id = ${group.id} and s.user_id = ${userId} and s.done_at is null)`;
    const matching = and(
      eq(inboxItems.userId, userId),
      eq(inboxItems.artifactId, group.artifactId),
      eq(inboxItems.threadId, group.threadId),
      eligibleUpdate(action),
      watermark,
      selfStateGuard,
    );

    let changedRows: { id: string }[];
    if (action === "done") {
      const [, updated] = await db.batch([
        db.delete(inboxLater).where(
          and(
            eq(inboxLater.userId, userId),
            sql`${inboxLater.itemId} in (
              select ${inboxItems.id} from ${inboxItems} where ${matching}
              union all
              select 'mention:' || ${inboxItems.id} from ${inboxItems} where ${matching}
            )`,
          ),
        ),
        db
          .update(inboxItems)
          .set({
            doneAt: now,
            readAt: sql`coalesce(${inboxItems.readAt}, ${now})`,
          })
          .where(matching)
          .returning({ id: inboxItems.id }),
      ]);
      changedRows = updated;
    } else {
      changedRows = await db
        .update(inboxItems)
        .set(
          action === "unread"
            ? { doneAt: null, readAt: null }
            : { readAt: now },
        )
        .where(matching)
        .returning({ id: inboxItems.id });
    }

    if (changedRows.length === 0) continue;
    const changedSet = new Set(changedRows.map((r) => r.id));
    let anyTargetAdded = false;
    for (const t of group.targets) {
      if (changedSet.has(t.id)) {
        updatedIds.push(t.id);
        anyTargetAdded = true;
      }
    }
    // Legacy mixed-state thread on "read": the representative row was already
    // read, but one or more older unread siblings in the thread were cleared.
    if (!anyTargetAdded && action === "read") {
      updatedIds.push(group.id);
    }
  }

  return updatedIds;
}

/** One atomic D1 batch (at most INBOX_BULK_MAX_ITEMS), one wake-up alarm. */
export async function recordInboxLaterKeys(
  env: Env,
  who: UserCaller,
  keys: readonly string[],
  until: number,
  now: number,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Set<string>> {
  requestCallerOf(who);
  const userId = who.user.id;
  if (!keys.length) return new Set();
  const insert = env.DB.prepare(
    `insert into inbox_later (user_id, item_id, until, used, created_at) values (?, ?, ?, 1, ?)
     on conflict(user_id, item_id) do update set
       until = excluded.until, created_at = excluded.created_at, pushed_at = null`,
  );
  const results = await env.DB.batch(
    keys.map((key) => insert.bind(userId, key, until, now)),
  );
  const changed = new Set(
    keys.filter((_, i) => (results[i]?.meta.changes ?? 0) > 0),
  );
  if (changed.size && pushOn(env)) {
    // A failed alarm must not report a committed write as a refusal.
    const schedule = async () => {
      try {
        await env.ARTIFACT_RUNTIME.getByName(`push:${userId}`).pushEvent(
          userId,
          undefined,
          until,
        );
      } catch (error) {
        logWarn("inbox_later_push_failed", error);
      }
    };
    if (ctx) ctx.waitUntil(schedule());
    else await schedule();
  }
  return changed;
}

/**
 * Deletes `inbox_later` snooze entries owned by `who` for the specified keys
 * (used when marking snoozed personal mentions done).
 */
export async function clearInboxLaterKeys(
  env: Env,
  who: UserCaller,
  keys: readonly string[],
): Promise<number> {
  requestCallerOf(who);
  const unique = [...new Set(keys)].filter(Boolean);
  if (unique.length === 0) return 0;
  const r = await pageDb(env)
    .delete(inboxLater)
    .where(
      and(
        eq(inboxLater.userId, who.user.id),
        sql`${inboxLater.itemId} in (select value from json_each(${JSON.stringify(unique)}))`,
      ),
    );
  return r.meta.changes ?? 0;
}

/**
 * One page of unread ACL-scoped update rows for `who`, collapsed to one row
 * per thread (newest first, capped at 30 per page with opaque cursor), used by
 * the bell popover (`?unread=1`).
 */
export async function readInboxUnreadUpdatesPage(
  env: Env,
  who: UserCaller,
  cursor: string | undefined,
  opts?: ReadOpts,
): Promise<{ rows: InboxSearchUpdateRow[]; next: string | null }> {
  requestCallerOf(who);
  const at = cursor ? decodeInboxCursor(cursor) : null;
  const rows = await queryGroupedInboxUpdates(env, who, {
    ...opts,
    read: false,
    cursor: at,
    limit: UPDATES_PAGE + 1,
  });
  const more = rows.length > UPDATES_PAGE;
  const page = rows.slice(0, UPDATES_PAGE);
  const last = page[page.length - 1];
  return {
    rows: page,
    next: more && last ? encodeInboxCursor(last.createdAt, last.id) : null,
  };
}

/**
 * Marks `userId`'s active inbox items read by ID. For thread-scoped items
 * (`thread_id IS NOT NULL`), also marks all older unread sibling rows in the
 * same `(user_id, artifact_id, thread_id)` up through the target's
 * `(created_at, id)` watermark so older messages never remain unread while a
 * newer reply arriving concurrently is never swallowed.
 */
export async function markInboxItemsRead(
  env: Env,
  userId: string,
  ids: readonly string[],
  now = Date.now(),
): Promise<number> {
  const uniq = [...new Set(ids)].filter(Boolean);
  if (uniq.length === 0) return 0;
  const db = pageDb(env);
  let changed = 0;

  const standaloneIds: string[] = [];
  const threadWatermarks = new Map<
    string,
    { artifactId: string; threadId: string; createdAt: number; id: string }
  >();

  for (let i = 0; i < uniq.length; i += 80) {
    const part = uniq.slice(i, i + 80);
    const rows = await db
      .select({
        id: inboxItems.id,
        artifactId: inboxItems.artifactId,
        threadId: inboxItems.threadId,
        createdAt: inboxItems.createdAt,
      })
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.userId, userId),
          isNull(inboxItems.doneAt),
          inArray(inboxItems.id, part),
        ),
      );
    for (const r of rows) {
      if (r.threadId === null) {
        standaloneIds.push(r.id);
      } else {
        const key = `${r.artifactId}\0${r.threadId}`;
        const prev = threadWatermarks.get(key);
        if (
          !prev ||
          r.createdAt > prev.createdAt ||
          (r.createdAt === prev.createdAt && r.id > prev.id)
        ) {
          threadWatermarks.set(key, {
            artifactId: r.artifactId,
            threadId: r.threadId,
            createdAt: r.createdAt,
            id: r.id,
          });
        }
      }
    }
  }

  for (let i = 0; i < standaloneIds.length; i += 80) {
    const part = standaloneIds.slice(i, i + 80);
    const r = await db
      .update(inboxItems)
      .set({ readAt: now })
      .where(
        and(
          eq(inboxItems.userId, userId),
          isNull(inboxItems.doneAt),
          isNull(inboxItems.readAt),
          inArray(inboxItems.id, part),
        ),
      );
    changed += r.meta.changes ?? 0;
  }

  const threads = [...threadWatermarks.values()];
  for (let i = 0; i < threads.length; i += 10) {
    const batch = threads.slice(i, i + 10);
    const results = await env.DB.batch(
      batch.map((t) =>
        env.DB.prepare(
          `update inbox_items
           set read_at = ?1
           where user_id = ?2
             and artifact_id = ?3
             and thread_id = ?4
             and (level = 'update' or kind = 'mention')
             and done_at is null
             and read_at is null
             and (created_at < ?5 or (created_at = ?5 and id <= ?6))`,
        ).bind(now, userId, t.artifactId, t.threadId, t.createdAt, t.id),
      ),
    );
    for (const r of results) {
      changed += r.meta.changes ?? 0;
    }
  }

  return changed;
}

/**
 * #4270: the unread rows an agent wrote to `who`: a reply in a thread they
 * typed in (kind reply) and a personal @-mention,
 * for the desktop feed. Readable pages with comments on only, as the inbox
 * lists them. `from` keeps rows created at or after that time (ms). The
 * newest `limit` rows, returned oldest first.
 */
export async function readAgentInboxItems(
  env: Env,
  who: UserCaller,
  opts: { from?: number; limit: number; excludeMemory?: boolean },
): Promise<InboxSearchUpdateRow[]> {
  requestCallerOf(who);
  const rows = (await pageDb(env)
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
      doneAt: inboxItems.doneAt,
    })
    .from(inboxItems)
    .innerJoin(artifacts, eq(artifacts.id, inboxItems.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        readableSql(who),
        commentsReadableSql(who),
        eq(artifacts.comments, 1),
        listFilterSql(who, "all"),
        opts.excludeMemory ? notSealedPageSql() : undefined,
        eq(inboxItems.userId, who.user.id),
        isNull(inboxItems.doneAt),
        isNull(inboxItems.readAt),
        isNull(artifacts.deletedAt),
        or(
          and(eq(inboxItems.kind, "reply"), eq(inboxItems.level, "update")),
          // Exclude @-mentions of the person's agent, regardless of level.
          and(
            eq(inboxItems.kind, "mention"),
            sql`${inboxItems.key} like 'person:%'`,
          ),
        ),
        // A private continuation outcome is not a posted reply. Never
        // convert it to a desktop notification, even after flag rollback.
        sql`${inboxItems.key} not like 'assistant-limit:%'`,
        // Written by an agent: the stored actor carries its agent.
        sql`json_type(${inboxItems.actor}, '$.agent') = 'object'`,
        opts.from !== undefined
          ? gte(inboxItems.createdAt, opts.from)
          : undefined,
      ),
    )
    .orderBy(desc(inboxItems.createdAt), desc(inboxItems.id))
    .limit(opts.limit)) as InboxSearchUpdateRow[];
  return rows.reverse();
}

/**
 * Mark only shares on a page open, or conversation items for the specified threads
 * as read. Enforces current artifact read ACL before touching `inbox_items`
 * or returning counts. Never touches another user's rows.
 * Returns how many rows changed.
 */
export async function markArtifactInboxUpdatesRead(
  env: Env,
  who: UserCaller,
  target: {
    artifactId: string;
    threadId?: string;
    threadIds?: readonly string[];
    threads?: readonly {
      threadId: string;
      seenThrough?: string;
      seenCommentIds?: readonly string[];
    }[];
    seenThrough?: string;
    seenCommentIds?: readonly string[];
  },
): Promise<number> {
  requestCallerOf(who);
  const fresh = await callerNow(env, who);
  if (!fresh) throw new ApiError("not_found", "Not found");
  const parseMs = (iso?: string): number | null => {
    if (iso === undefined) return null;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) {
      throw new ApiError("bad_request", "Invalid seenThrough timestamp");
    }
    return ms;
  };
  const fallbackSeenMs = parseMs(target.seenThrough);
  const hasThreads =
    target.threadId !== undefined ||
    target.threadIds !== undefined ||
    target.threads !== undefined;
  type ThreadBoundary = {
    threadId: string;
    seenThroughMs: number | null;
    seenCommentIds?: readonly string[];
  };
  const boundaries = hasThreads ? new Map<string, ThreadBoundary>() : null;
  if (boundaries) {
    for (const id of target.threadIds ?? []) {
      boundaries.set(id, { threadId: id, seenThroughMs: fallbackSeenMs });
    }
    if (target.threadId) {
      boundaries.set(target.threadId, {
        threadId: target.threadId,
        seenThroughMs: fallbackSeenMs,
        ...(target.seenCommentIds?.length
          ? { seenCommentIds: [...new Set(target.seenCommentIds)] }
          : {}),
      });
    }
    for (const entry of target.threads ?? []) {
      const entryMs =
        entry.seenThrough !== undefined
          ? parseMs(entry.seenThrough)
          : fallbackSeenMs;
      boundaries.set(entry.threadId, {
        threadId: entry.threadId,
        seenThroughMs: entryMs,
        ...(entry.seenCommentIds?.length
          ? { seenCommentIds: [...new Set(entry.seenCommentIds)] }
          : {}),
      });
    }
  }
  await recheck(
    env,
    target.artifactId,
    fresh,
    boundaries !== null ? "comments.enabled" : "view",
  );
  const now = Date.now();
  const db = pageDb(env);
  const readableGuard = sql`exists (
    select 1 from ${artifacts}
    left join ${spaces} on ${eq(spaces.id, artifacts.spaceId)}
    left join ${shares} on ${callerShareOn(fresh)}
    where ${eq(artifacts.id, target.artifactId)}
      and ${isNull(artifacts.deletedAt)}
      and ${readableSql(fresh)}
      and ${sameUserSql(fresh)}
      and (${eq(inboxItems.kind, "share")} or (${commentsReadableSql(fresh)} and ${eq(artifacts.comments, 1)}))
  )`;
  const commonCond = and(
    eq(inboxItems.userId, who.user.id),
    eq(inboxItems.artifactId, target.artifactId),
    or(eq(inboxItems.level, "update"), eq(inboxItems.kind, "mention")),
    isNull(inboxItems.doneAt),
    isNull(inboxItems.readAt),
    boundaries === null
      ? eq(inboxItems.kind, "share")
      : inArray(inboxItems.kind, ["mention", "comment", "reply", "decision"]),
    readableGuard,
  );
  if (boundaries !== null) {
    const list = [...boundaries.values()];
    if (list.length === 0) return 0;
    const allUniformWithoutCommentIds = list.every(
      (b) =>
        b.seenThroughMs === fallbackSeenMs &&
        (!b.seenCommentIds || b.seenCommentIds.length === 0),
    );
    let n = 0;
    if (allUniformWithoutCommentIds) {
      const timeCond =
        fallbackSeenMs !== null
          ? lte(inboxItems.createdAt, fallbackSeenMs)
          : undefined;
      for (let i = 0; i < list.length; i += 50) {
        const part = list.slice(i, i + 50).map((b) => b.threadId);
        const r = await db
          .update(inboxItems)
          .set({ readAt: now })
          .where(and(commonCond, timeCond, inArray(inboxItems.threadId, part)));
        n += r.meta.changes ?? 0;
      }
      return n;
    }
    // Per-thread boundary updates: at the exact boundary millisecond, only
    // items whose `comment_id` was rendered are marked read so unseen
    // same-millisecond replies are never swallowed.
    for (let i = 0; i < list.length; i += 25) {
      const chunk = list.slice(i, i + 25);
      const stmts = chunk.map((b) => {
        const timeCond =
          b.seenThroughMs === null
            ? undefined
            : b.seenCommentIds && b.seenCommentIds.length > 0
              ? or(
                  lt(inboxItems.createdAt, b.seenThroughMs),
                  and(
                    eq(inboxItems.createdAt, b.seenThroughMs),
                    sql`${inboxItems.commentId} in (select value from json_each(${JSON.stringify(b.seenCommentIds)}))`,
                  ),
                )
              : lte(inboxItems.createdAt, b.seenThroughMs);
        return db
          .update(inboxItems)
          .set({ readAt: now })
          .where(
            and(commonCond, eq(inboxItems.threadId, b.threadId), timeCond),
          );
      });
      const results = await db.batch(
        stmts as [(typeof stmts)[0], ...typeof stmts],
      );
      for (const r of results) n += r.meta.changes ?? 0;
    }
    return n;
  }
  const r = await db
    .update(inboxItems)
    .set({ readAt: now })
    .where(
      and(
        commonCond,
        fallbackSeenMs !== null
          ? lte(inboxItems.createdAt, fallbackSeenMs)
          : undefined,
      ),
    );
  return r.meta.changes ?? 0;
}

/**
 * Resolving a comment thread as a human user marks that user's open inbox
 * items for the thread Done and Read (preserving an earlier readAt) and clears
 * any legacy mention snoozes atomically. Best effort, never throws.
 */
export async function markThreadInboxItemsDone(
  env: Env,
  userId: string,
  artifactId: string,
  threadId: string,
  now = Date.now(),
): Promise<number> {
  try {
    const db = pageDb(env);
    const matching = and(
      eq(inboxItems.userId, userId),
      eq(inboxItems.artifactId, artifactId),
      eq(inboxItems.threadId, threadId),
      isNull(inboxItems.doneAt),
    );
    const [, updated] = await db.batch([
      db.delete(inboxLater).where(
        and(
          eq(inboxLater.userId, userId),
          sql`${inboxLater.itemId} in (
            select ${inboxItems.id} from ${inboxItems} where ${matching}
            union all
            select 'mention:' || ${inboxItems.id} from ${inboxItems} where ${matching}
          )`,
        ),
      ),
      db
        .update(inboxItems)
        .set({
          doneAt: now,
          readAt: sql`coalesce(${inboxItems.readAt}, ${now})`,
        })
        .where(matching),
    ]);
    return updated.meta.changes ?? 0;
  } catch (e) {
    logWarn("inbox_items_done_failed", e, { artifactId, threadId });
    return 0;
  }
}

/**
 * System Ask version of a receiver's held request. No words, sender names
 * or titles leave this query. The caller still checks comments.read before
 * showing a card or accepting a pick. The DO checks the exact words again.
 */
export async function readHeldAskStates(
  env: Env,
  receiverId: string,
  requestId?: string,
  now = Date.now(),
) {
  const { results } =
    await env.DB.prepare(`select r.id,r.artifact_id,r.created_at,r.quiet_until,
       min(i.expires_at) as expires_at,
       json_array(r.quiet_until, json_group_array(json_array(i.id,i.expires_at) order by i.id)) as revision,
       json_group_array(distinct i.comment_id) as selection
     from held_requests r join held_request_items i on i.request_id=r.id
     where r.receiver_id=?1 and (?2 is null or r.id=?2)
       and i.state='held' and i.expires_at>?3 group by r.id`)
      .bind(receiverId, requestId ?? null, now)
      .all<{
        id: string;
        artifact_id: string;
        created_at: number;
        quiet_until: number | null;
        expires_at: number;
        revision: string;
        selection: string;
      }>();
  return results;
}

/** The title, sender and timing of held requests the receiver may review.
 * Check comments access before selecting titles or applying the Inbox cap.
 * The notice never reads held words. Match the bulk triage query above. */
export async function readHeldInboxRows(
  env: Env,
  who: UserCaller,
  limit: number,
  opts?: ReadOpts,
  now = Date.now(),
) {
  requestCallerOf(who);
  return pageDb(env)
    .select({
      id: heldRequests.id,
      senderId: heldRequests.senderId,
      artifactId: heldRequests.artifactId,
      createdAt: heldRequests.createdAt,
      title: artifacts.title,
    })
    .from(heldRequests)
    .innerJoin(artifacts, eq(artifacts.id, heldRequests.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        eq(heldRequests.receiverId, who.user.id),
        isNull(artifacts.deletedAt),
        eq(artifacts.comments, 1),
        commentsReadableSql(who),
        listFilterSql(who, "all"),
        opts?.excludeMemory ? notSealedPageSql() : undefined,
        sql`(${heldRequests.quietUntil} is null or ${heldRequests.quietUntil} <= ${now})`,
        sql`exists (select 1 from held_request_items i where i.request_id = ${heldRequests.id} and i.state = 'held' and i.expires_at > ${now})`,
      ),
    )
    .orderBy(heldRequests.lastAt)
    .limit(limit);
}
