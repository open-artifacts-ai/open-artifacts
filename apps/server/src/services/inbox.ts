import type { CommentAuthor, Inbox, InboxItem } from "@oa/shared";
import {
  commentHref,
  roleCardPath,
  roleCardText,
  viewerPath,
} from "@oa/shared";
import { and, eq, sql } from "drizzle-orm";
import { canConnect } from "../auth/agents.js";
import { type Caller, capOfCaller, listFilterSql } from "../auth/authz.js";
import { capsReads, isGuestRole } from "../auth/policy.js";
import { notSealedRaw } from "../auth/sealed.js";
import { machineUpdateNotices } from "../bus/updates.js";
import { getDb } from "../db/client.js";
import { artifactAsks, artifacts } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  countOpenDecisionsForUser,
  type RequestCaller,
  readInboxAskRows,
  readInboxUnreadUpdatesPage,
  recordInboxLaterKeys,
} from "../page-reads/index.js";
import type { StoredActor } from "../runtime/comments-store.js";
import { runtimeStub } from "../runtime/do.js";
import { receiverCanOpen } from "./agent-requests.js";
import { ownAgentId, waitingAgents, waitingSince } from "./ask-waiting.js";
import { pendingRoleCards } from "./bus.js";
import { notifyAskLater } from "./comment-agents.js";
import {
  askerFaces,
  askingAddress,
  type CommentViewer,
  repairAsks,
} from "./comments.js";
import { awayItem } from "./inbox-away.js";
import {
  type InboxOpts,
  type ItemRow,
  unreadUpdateCount,
  unsealed,
  updatesPage,
} from "./inbox-items.js";
import { laterRows, laterUntil, laterWhen } from "./inbox-later.js";

/** The most items the Needs-you list holds (the contract's cap). */
export const NEEDS_YOU_MAX = 200;
/** The most question characters shown. */
const QUESTION_MAX = 200;
/** The most artifacts whose pre-#2512 rows are repaired from their Durable Object in one read. */
export const REPAIR_MAX = 10;

type Me = Extract<Caller, { kind: "user" }>;

/** The rows that make an ask "for me": the same conditions as the library's asksForYou, behind comments-read access. */
const forMe = (caller: Me, opts?: InboxOpts) =>
  and(
    listFilterSql(caller, "all", false, undefined, undefined, true),
    unsealed(opts),
    eq(artifactAsks.addressee, caller.user.id),
    eq(artifactAsks.open, 1),
    // A row not yet filled (before #2512) can't be shown, so it is not counted.
    sql`${artifactAsks.question} is not null`,
    sql`${artifacts.deletedAt} is null and ${artifacts.comments} = 1`,
  );

/** #4676: current failures are status rows, not unread messages. */
export async function machineFailures(
  env: Env,
  caller: Me,
): Promise<InboxItem[]> {
  const rows = await machineUpdateNotices(env, caller.user.id, Date.now());
  return rows
    .filter((row) => row.failed)
    .map((row) => {
      const at = new Date(
        row.failureAt ?? (row.since ?? 0) + 3600000,
      ).toISOString();
      return {
        id: `machine:${row.id}:${row.failureAt ?? row.since}`,
        level: "update",
        kind: "machine_update",
        machineLabel: row.label,
        urgency: "plain",
        artifact: null,
        actor: null,
        text: `${row.label} · failed the self-check for ${row.failed}`,
        href: "/agents",
        createdAt: at,
        readAt: at,
      };
    });
}

/**
 * How many items wait for the caller (the /me Needs you badge) and, from the
 * same query, the open asks addressed to them: countOpenDecisionsForUser's
 * rows exactly (forMe, filled, not put off), so /me's Decisions badge reuses
 * it instead of building that statement again (#4553: statement building is
 * most of /me's code CPU).
 */
export async function needsYouCount(
  env: Env,
  caller: Me,
  opts?: InboxOpts,
): Promise<{ needsYou: number; asks: number }> {
  const now = Date.now();
  // #2762: an item put off and not yet back is not counted (the bell leaves it out).
  const r = await getDb(env)
    .select({ n: sql<number>`count(distinct ${artifactAsks.commentId})` })
    .from(artifactAsks)
    .innerJoin(artifacts, eq(artifacts.id, artifactAsks.artifactId))
    .where(
      and(
        forMe(caller, opts),
        // #3024 step 5: only what the list can show. A row written before
        // #2512 has no question, asker or time: the list leaves it out (it is
        // repaired on read), so the red dot must not count it.
        sql`${artifactAsks.question} is not null and ${artifactAsks.asker} is not null and ${artifactAsks.askedAt} is not null`,
        sql`not exists (select 1 from inbox_later l where l.user_id = ${caller.user.id} and l.item_id = 'ask:' || ${artifactAsks.commentId} and l.until > ${now})`,
      ),
    );
  const held = await heldRequestRows(env, caller, opts).catch(() => []);
  const away = await laterRows(
    env,
    caller.user.id,
    held.map((h) => `request:${h.id}`),
  );
  const shown = held.filter((h) => (away.get(`request:${h.id}`) ?? 0) <= now);
  // #3132: handover cards (a hub that can't be read adds none).
  const roles = await roleItems(env, caller).catch(() => [] as InboxItem[]);
  const asks = r[0]?.n ?? 0;
  return {
    needsYou: Math.min(asks + shown.length + roles.length, NEEDS_YOU_MAX),
    asks: Math.min(asks, NEEDS_YOU_MAX),
  };
}

/**
 * #4420: count of open asks addressed to the user, excluding snoozed/later,
 * matching needsYou semantics for the Decisions badge.
 */
export async function openDecisionsCount(
  env: Env,
  caller: Me,
  opts?: InboxOpts,
): Promise<number> {
  const n = await countOpenDecisionsForUser(
    env,
    caller as Extract<RequestCaller, { kind: "user" }>,
    opts,
  );
  return Math.min(n, NEEDS_YOU_MAX);
}

export { unreadUpdateCount };

/** Rows to repair: mine and open, but never filled in (written before #2512). */
const unfilled = (
  env: Env,
  caller: Me,
  opts?: InboxOpts,
): Promise<{ artifactId: string }[]> =>
  getDb(env)
    .select({ artifactId: artifactAsks.artifactId })
    .from(artifactAsks)
    .innerJoin(artifacts, eq(artifacts.id, artifactAsks.artifactId))
    .where(
      and(
        listFilterSql(caller, "all", false, undefined, undefined, true),
        unsealed(opts),
        eq(artifactAsks.addressee, caller.user.id),
        eq(artifactAsks.open, 1),
        sql`${artifactAsks.question} is null`,
        sql`${artifacts.deletedAt} is null and ${artifacts.comments} = 1`,
      ),
    )
    .limit(NEEDS_YOU_MAX);

const iso = (s: string): string => {
  const t = Date.parse(s);
  return Number.isNaN(t)
    ? new Date(0).toISOString()
    : new Date(t).toISOString();
};

/**
 * The Needs-you list (#2512): the caller's open asks, a waiting agent's first,
 * then those that need a passkey or a risky confirm, then the rest, oldest
 * first in each group.
 */
export async function needsYou(
  env: Env,
  caller: Extract<RequestCaller, { kind: "user" }>,
  opts?: InboxOpts & { activeOnly?: boolean },
  now = Date.now(),
): Promise<InboxItem[]> {
  const viewer: CommentViewer = {
    userId: caller.user.id,
    short: null,
    guest: isGuestRole(caller.user.role),
    capped: capsReads(capOfCaller(caller)),
  };
  // Rows written before the migration have no question. A full comments read
  // (it reconciles the index) repairs one artifact's rows, or drops the rows of
  // asks the DO no longer has; capped per request. A row still unfilled after
  // its artifact was read is not an open ask the DO knows: it is closed, so it
  // never costs another read.
  const old = [
    ...new Set((await unfilled(env, caller, opts)).map((r) => r.artifactId)),
  ].slice(0, REPAIR_MAX);
  if (old.length > 0) {
    await Promise.all(
      old.map(async (id) => {
        try {
          // Only a complete, successful read can say the comment is no open ask.
          if (!(await repairAsks(env, id))) return;
          await env.DB.prepare(
            "update artifact_asks set open = 0 where artifact_id = ? and question is null",
          )
            .bind(id)
            .run();
        } catch (e) {
          logWarn("inbox_repair_failed", e, { artifactId: id });
        }
      }),
    );
  }
  const rows = await readInboxAskRows(env, caller, now, NEEDS_YOU_MAX, opts);
  const ready = rows.filter(
    (r): r is typeof r & { question: string; asker: string; askedAt: string } =>
      r.question !== null && r.asker !== null && r.askedAt !== null,
  );
  const actors = ready.map((r) => JSON.parse(r.asker) as StoredActor);
  const faces = await askerFaces(
    env,
    viewer,
    actors,
    ready.map((r) => iso(r.askedAt)),
  );
  // Only my own agents can wait on me: their status is in my hub.
  const waiting = opts?.skipBus
    ? new Map<string, number>()
    : await waitingAgents(env, caller.user.id, actors);
  const items = ready.map((r, i): InboxItem & { rank: number } => {
    const actor = actors[i] as StoredActor;
    const face = faces[i] as CommentAuthor;
    const idn = actor.agent?.identity?.identityId;
    const own = ownAgentId(actor, caller.user.id);
    const since = waitingSince(own ? waiting.get(own) : undefined, r.askedAt);
    const urgency =
      since !== undefined ? "waiting" : r.confirm === 1 ? "approval" : "plain";
    return {
      id: `ask:${r.commentId}`,
      level: "needs_you",
      kind: "ask",
      urgency,
      ...(since !== undefined
        ? { waitingSince: new Date(since).toISOString() }
        : {}),
      artifact: { id: r.artifactId, title: r.title },
      actor: face,
      ...(face.kind === "agent" && idn && actor.ref === caller.user.id
        ? { agentKey: idn }
        : {}),
      text: `${face.name} asks: ${[...r.question].slice(0, QUESTION_MAX).join("")}`,
      href: commentHref(
        viewerPath(r.artifactId),
        r.threadId,
        opts?.permalinks ? r.commentId : null,
      ),
      createdAt: iso(r.askedAt),
      readAt: null,
      ...(r.until === null
        ? {}
        : {
            later: { until: new Date(r.until).toISOString(), used: true },
            ...(r.until <= now ? { backFromLater: true } : {}),
          }),
      rank: urgency === "waiting" ? 0 : urgency === "approval" ? 1 : 2,
    };
  });
  items.sort(
    (a, b) =>
      Number(!!b.backFromLater) - Number(!!a.backFromLater) ||
      a.rank - b.rank ||
      (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0) ||
      (a.id < b.id ? -1 : 1),
  );
  // One item per ask: a person can hold the row twice only as asked and decider, which the key collapses.
  const seen = new Set<string>();
  const out: InboxItem[] = [];
  let active = 0;
  for (const { rank: _rank, ...item } of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (!item.later || item.backFromLater) {
      if (active >= NEEDS_YOU_MAX) continue;
      active++;
    }
    out.push(item);
  }
  return out;
}

/** The text of a stored item, written here and never taken from a client. */
const textOf = (r: ItemRow, name: string): string => {
  switch (r.kind) {
    case "mention":
      // #2770: no agent named: the person themself was mentioned.
      return r.agentName === null
        ? `${name} mentioned you on ${r.title}`
        : `${name} mentioned ${r.agentName} on ${r.title}`;
    case "reply":
      return `${name} replied: ${r.excerpt}`;
    case "comment":
      return `${name} commented: ${r.excerpt}`;
    case "share":
      return `${name} shared "${r.excerpt}" with you`;
    default:
      return `${name} decided: ${r.excerpt}`;
  }
};

/** Stored rows as inbox items, the actor shown as the comments API shows them to the caller. */
async function itemsOf(
  env: Env,
  caller: Me,
  rows: ItemRow[],
  permalinks = false,
): Promise<InboxItem[]> {
  if (rows.length === 0) return [];
  const viewer: CommentViewer = {
    userId: caller.user.id,
    short: null,
    guest: isGuestRole(caller.user.role),
    capped: capsReads(capOfCaller(caller)),
  };
  const faces = await askerFaces(
    env,
    viewer,
    rows.map((r) => JSON.parse(r.actor) as StoredActor),
    rows.map((r) => new Date(r.createdAt).toISOString()),
  );
  return rows.map((r, i): InboxItem => {
    const face = faces[i] as CommentAuthor;
    return {
      id: r.id,
      level: "update",
      kind: r.kind,
      artifact: { id: r.artifactId, title: r.title },
      actor: face,
      text: textOf(r, face.name),
      ...(r.kind === "mention" || r.kind === "reply" || r.kind === "comment"
        ? { excerpt: r.excerpt }
        : {}),
      href: commentHref(
        viewerPath(r.artifactId),
        r.threadId,
        permalinks ? r.commentId : null,
      ),
      createdAt: new Date(r.createdAt).toISOString(),
      readAt: r.readAt === null ? null : new Date(r.readAt).toISOString(),
    };
  });
}

/** Requests to the caller's agents that wait for them, not quieted by "Not now": one row each. */
const heldRequestRows = async (
  env: Env,
  caller: Me,
  opts?: InboxOpts,
  now = Date.now(),
) => {
  const rows = (
    await env.DB.prepare(
      `select r.id, r.sender_id, r.artifact_id, r.created_at, a.title as title
         from held_requests r join artifacts a on a.id = r.artifact_id and a.deleted_at is null and a.comments = 1
        where r.receiver_id = ?1 and (r.quiet_until is null or r.quiet_until <= ?2)
          and exists (select 1 from held_request_items i where i.request_id = r.id and i.state = 'held' and i.expires_at > ?2)
          ${opts?.excludeMemory ? `and ${notSealedRaw("a")}` : ""}
        order by r.last_at limit ?3`,
    )
      .bind(caller.user.id, now, NEEDS_YOU_MAX)
      .all<{
        id: string;
        sender_id: string;
        artifact_id: string;
        created_at: number;
        title: string;
      }>()
  ).results;
  // A page the caller can no longer open is not theirs to answer.
  const open: typeof rows = [];
  for (const r of rows)
    if (await receiverCanOpen(env, caller, r.artifact_id)) open.push(r);
  return open;
};

/**
 * #2577: someone asked one of the caller's agents; the request is held for them. One item per
 * (sender, page), however many requests: the words are read when it opens, never here.
 */
export async function heldRequestItems(
  env: Env,
  caller: Me,
  opts?: InboxOpts,
): Promise<InboxItem[]> {
  const rows = await heldRequestRows(env, caller, opts);
  if (rows.length === 0) return [];
  const viewer: CommentViewer = {
    userId: caller.user.id,
    short: null,
    guest: isGuestRole(caller.user.role),
    capped: capsReads(capOfCaller(caller)),
  };
  const faces = await askerFaces(
    env,
    viewer,
    rows.map((r): StoredActor => ({ kind: "user", ref: r.sender_id })),
  );
  return rows.map((r, i): InboxItem => {
    const face = faces[i] as CommentAuthor;
    return {
      id: `request:${r.id}`,
      level: "needs_you",
      kind: "request",
      urgency: "approval",
      waitingSince: iso(new Date(r.created_at).toISOString()),
      artifact: { id: r.artifact_id, title: r.title },
      actor: face,
      text: `${face.name} wants to ask your agent`,
      href: viewerPath(r.artifact_id),
      createdAt: new Date(r.created_at).toISOString(),
      readAt: null,
    };
  });
}

/**
 * #3132: an agent asks to take over (or set, or remove) one of the caller's
 * roles: one Needs-you item per pending proposal, from the caller's own hub
 * (never another member's). A person's browser answers it on the card; an
 * unreadable hub adds nothing.
 */
export async function roleItems(env: Env, caller: Me): Promise<InboxItem[]> {
  if (!canConnect(caller.user)) return [];
  const now = Date.now();
  return (await pendingRoleCards(env, caller.user.id, now)).map(
    ({ card, createdAt }): InboxItem => ({
      id: `role:${card.proposalId}`,
      level: "needs_you",
      kind: "role",
      urgency: "approval",
      artifact: null,
      actor: null,
      role: card,
      text: roleCardText(card, now),
      href: roleCardPath(card.proposalId),
      createdAt,
      readAt: null,
    }),
  );
}

/** The whole inbox response: Needs you (asks, held requests and handovers) and one page of Updates. */
export async function inboxOf(
  env: Env,
  caller: Extract<RequestCaller, { kind: "user" }>,
  cursor?: string,
  opts?: InboxOpts,
): Promise<Inbox> {
  const now = Date.now();
  const [asks, requests, roles, failures, page, unread, awayRow] =
    await Promise.all([
      needsYou(env, caller, opts, now),
      heldRequestItems(env, caller, opts).catch((e) => {
        logWarn("inbox_held_requests_failed", e);
        return [] as InboxItem[];
      }),
      roleItems(env, caller).catch((e) => {
        logWarn("inbox_roles_failed", e);
        return [] as InboxItem[];
      }),
      cursor || opts?.unreadOnly ? [] : machineFailures(env, caller),
      opts?.unreadOnly
        ? readInboxUnreadUpdatesPage(
            env,
            caller as Extract<RequestCaller, { kind: "user" }>,
            cursor,
            opts,
          )
        : updatesPage(env, caller, cursor, opts),
      unreadUpdateCount(env, caller, opts),
      // "While you were away": the quiet-hours summary, on the first page only.
      cursor
        ? Promise.resolve(null)
        : awayItem(env, caller, Date.now(), opts).catch((e) => {
            logWarn("inbox_away_failed", e);
            return null;
          }),
    ]);
  // Waiting agents first, then what needs an approval (asks and requests, oldest first), then the rest.
  const byAge = (a: InboxItem, b: InboxItem) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
  const ordered = [
    ...asks.filter((i) => i.urgency === "waiting"),
    ...[
      ...asks.filter((i) => i.urgency === "approval"),
      ...requests,
      ...roles,
    ].sort(byAge),
    ...asks
      .filter((i) => i.urgency !== "waiting" && i.urgency !== "approval")
      .sort(byAge),
  ];
  // #2762: put-off items sit in Later until their time, then return on top,
  // marked backFromLater until their next snooze.
  // A failed read must not silently return every snoozed item as active.
  const away = await laterRows(
    env,
    caller.user.id,
    requests.map((r) => r.id),
  );
  const laterList: InboxItem[] = [];
  const back: InboxItem[] = [];
  const rest: InboxItem[] = [];
  for (const i of ordered) {
    if (i.later) {
      (i.backFromLater ? back : laterList).push(i);
      continue;
    }
    const until = away.get(i.id);
    if (until === undefined) rest.push(i);
    else if (until > now)
      laterList.push({
        ...i,
        later: { until: new Date(until).toISOString(), used: true },
      });
    else
      back.push({
        ...i,
        later: { until: new Date(until).toISOString(), used: true },
        backFromLater: true,
      });
  }
  laterList.sort((a, b) =>
    (a.later?.until ?? "") < (b.later?.until ?? "") ? -1 : 1,
  );
  const list = [...back, ...rest].slice(0, NEEDS_YOU_MAX);
  const updates = [
    ...failures,
    ...(await itemsOf(env, caller, page.rows, opts?.permalinks)),
  ].sort((x, y) => y.createdAt.localeCompare(x.createdAt));
  // The summary leads the Updates; the rows it sums up stay listed below it,
  // so it adds nothing to the unread count.
  if (awayRow) updates.unshift(awayRow);
  return {
    needsYou: list,
    later: laterList,
    updates,
    cursor: page.next,
    counts: { needsYou: list.length, unreadUpdates: unread },
  };
}

/**
 * #2762 POST /me/inbox/:id/later: sets a wake time for a Needs-you item.
 * Missing or inaccessible items return 404. The asking agent, if
 * the item is its ask, is told by name when they will look at it. Time:
 * "hour" is one hour on; "morning" the next 08:00 in `timeZone` (the
 * browser's), else UTC (their saved zone, S4's prefs, is not stored yet).
 */
export async function deferItem(
  env: Env,
  caller: Extract<RequestCaller, { kind: "user" }>,
  id: string,
  which: "hour" | "morning",
  /** The person's IANA zone (the browser's); absent: UTC until their saved zone is stored. */
  timeZone?: string,
  now = Date.now(),
): Promise<InboxItem> {
  const [asks, requests] = await Promise.all([
    needsYou(env, caller),
    heldRequestItems(env, caller).catch(() => [] as InboxItem[]),
  ]);
  const item = [...asks, ...requests].find((i) => i.id === id);
  if (!item) throw new ApiError("not_found", "Not found");
  const key = item.id;
  const zone = timeZone ?? "UTC";
  const until = laterUntil(which, now, zone);
  await recordInboxLaterKeys(env, caller, [key], until, now);
  if (item.kind === "ask")
    await tellAsker(env, caller, id, {
      until,
      when: laterWhen(until, now, zone),
    });
  return {
    ...item,
    later: { until: new Date(until).toISOString(), used: true },
  };
}

/** The asking agent hears, in fixed words, that its ask was put off and when it will be looked at. Never throws. */
async function tellAsker(
  env: Env,
  caller: Me,
  itemId: string,
  at: { until: number; when: string },
): Promise<void> {
  try {
    const commentId = itemId.slice("ask:".length);
    const row = await env.DB.prepare(
      `select a.artifact_id, a.thread_id, x.current_version as version
         from artifact_asks a join artifacts x on x.id = a.artifact_id
        where a.comment_id = ? and a.addressee = ? limit 1`,
    )
      .bind(commentId, caller.user.id)
      .first<{ artifact_id: string; thread_id: string; version: number }>();
    if (!row) return;
    const t = await runtimeStub(env, row.artifact_id).commentsGet(
      row.thread_id,
    );
    const c = t.comments.find((x) => x.id === commentId);
    if (c?.author.kind !== "user" || !c.author.agent) return;
    await notifyAskLater(
      env,
      row.artifact_id,
      Math.max(1, row.version),
      row.thread_id,
      commentId,
      c.author.ref,
      await askingAddress(
        env,
        row.artifact_id,
        row.thread_id,
        c.author,
        c.createdAt,
      ),
      { userId: caller.user.id, until: at.until, when: at.when },
    );
  } catch (e) {
    logWarn("inbox_later_notice_failed", e);
  }
}
