import {
  type Comment,
  type CommentAuthor,
  type DecisionEntry,
  INBOX_FACETS_LIMIT,
  INBOX_STALE_DAYS,
  type Inbox,
  type InboxFacetItem,
  type InboxFacetsQuery,
  type InboxFacetsResponse,
  type InboxItem,
  type InboxQueryIsValue,
  type InboxSearchItem,
  type InboxSearchPageGroup,
  type InboxSearchQuery,
  type InboxSearchResponse,
  type InboxSearchScope,
  matchesDateBounds,
  normalizeInboxHarness,
  type ParsedInboxQuery,
  parseInboxQuery,
  resolveInboxDateFilter,
  resolveInboxDateValue,
  viewerPath,
} from "@oa/shared";
import { canCtx, capOfCaller, meetsLevel } from "../auth/authz.js";
import { can, capsReads, isGuestRole } from "../auth/policy.js";
import type { Env } from "../env.js";
import {
  authorizePage,
  type FolderRefs,
  type InboxSearchUpdateRow,
  type RequestCaller,
  readInboxUpdateRows,
  readVisibleFoldersForPages,
} from "../page-reads/index.js";
import type { StoredActor } from "../runtime/comments-store.js";
import { agentsBusyOn } from "./bus.js";
import { askerFaces, type CommentViewer, listThread } from "./comments.js";
import { listMyDecisions } from "./decisions.js";
import { isFoldersEnabled } from "./folders.js";
import { inboxOf } from "./inbox.js";
import { itemExcerpt } from "./inbox-items.js";

type MeCaller = Extract<RequestCaller, { kind: "user" }>;
type SearchOpts = { excludeMemory?: boolean; foldersEnabled?: boolean };

const STALE_MS = INBOX_STALE_DAYS * 24 * 60 * 60 * 1000;
const OUTSIDER_COMMENT_CONCURRENCY = 4;

/**
 * Matches standalone `@mention` tokens (using the same boundary lookbehind as
 * `maskBody` in `comment-provenance.ts` so emails and URLs stay untouched).
 * Used as a fail-closed fallback for guest/outsider viewers when a stored inbox
 * excerpt has no corresponding DO comment to project through `listThread`.
 */
const MENTION_TOKEN_RE =
  /(?<![\p{L}\p{N}_.+\-/])@[\p{L}\p{N}][\p{L}\p{N}._-]*/gu;

const redactMentionsFallback = (s: string): string =>
  s.replace(MENTION_TOKEN_RE, "@agent");

const isOutsiderViewer = (caller: MeCaller): boolean =>
  isGuestRole(caller.user.role) || capsReads(capOfCaller(caller));

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (next < items.length) {
        const idx = next++;
        const item = items[idx];
        if (item !== undefined) await fn(item);
      }
    },
  );
  await Promise.all(workers);
}

type OutsiderCommentRef = {
  artifactId: string;
  threadId: string;
  commentId: string;
};

/**
 * Loads comment projections via `listThread` with `guest: true` for guest /
 * read-capped viewers so another user's `@agent` mentions (including multi-word
 * bus names) are masked identically to the comment view before returning or
 * free-text matching. Never runs for uncapped full members.
 */
async function loadOutsiderComments(
  env: Env,
  caller: MeCaller,
  refs: readonly OutsiderCommentRef[],
): Promise<Map<string, Comment>> {
  const out = new Map<string, Comment>();
  if (refs.length === 0) return out;

  const byArtifact = new Map<string, Map<string, Set<string>>>();
  for (const ref of refs) {
    let byThread = byArtifact.get(ref.artifactId);
    if (!byThread) {
      byThread = new Map();
      byArtifact.set(ref.artifactId, byThread);
    }
    let commentIds = byThread.get(ref.threadId);
    if (!commentIds) {
      commentIds = new Set();
      byThread.set(ref.threadId, commentIds);
    }
    commentIds.add(ref.commentId);
  }

  await runBounded(
    [...byArtifact.entries()],
    OUTSIDER_COMMENT_CONCURRENCY,
    async ([artifactId, byThread]) => {
      const auth = await authorizePage(
        env,
        caller,
        artifactId,
        "comments.read",
      ).catch(() => null);
      if (
        !auth ||
        auth.artifact.deletedAt != null ||
        auth.artifact.comments !== 1
      ) {
        return;
      }
      const viewer: CommentViewer = {
        userId: caller.user.id,
        short: null,
        guest: true,
        capped: capsReads(capOfCaller(caller)),
        moderator: can(
          auth.level,
          "comments.moderate",
          canCtx(caller, auth.artifact),
        ),
        owner: meetsLevel(auth.level, "owner"),
        caller,
      };
      for (const [threadId, commentIds] of byThread) {
        const singleCommentId =
          commentIds.size === 1 ? [...commentIds][0] : undefined;
        try {
          const list = await listThread(
            env,
            artifactId,
            viewer,
            threadId,
            singleCommentId,
          );
          const thread = list.threads[0];
          if (!thread) continue;
          for (const comment of thread.comments) {
            if (commentIds.has(comment.id)) {
              out.set(`${artifactId}:${comment.id}`, comment);
            }
          }
        } catch {
          // Transient DO failure: caller falls back to fail-closed regex redaction.
        }
      }
    },
  );
  return out;
}

const iso = (s: string | number): string => {
  const t = typeof s === "number" ? s : Date.parse(s);
  return Number.isNaN(t)
    ? new Date(0).toISOString()
    : new Date(t).toISOString();
};

const updateTextOf = (
  r: InboxSearchUpdateRow,
  name: string,
  excerpt: string,
  agentName: string | null,
): string => {
  switch (r.kind) {
    case "mention":
      return agentName === null
        ? `${name} mentioned you on ${r.title}`
        : `${name} mentioned ${agentName} on ${r.title}`;
    case "reply":
      return `${name} replied: ${excerpt}`;
    case "comment":
      return `${name} commented: ${excerpt}`;
    case "share":
      return `${name} shared "${excerpt}" with you`;
    default:
      return `${name} decided: ${excerpt}`;
  }
};

function threadParam(href: string): string {
  try {
    return new URL(href, "https://oa.local").searchParams.get("thread") ?? "";
  } catch {
    return "";
  }
}

function stripAskPrefix(text: string, actor: CommentAuthor | null): string {
  if (actor) {
    const prefix = `${actor.name} asks: `;
    if (text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return text;
}

type CandidateItem = {
  item: InboxSearchItem;
  folderTrail: string[];
  searchableText: string;
};

async function updateItemsFromRows(
  env: Env,
  caller: MeCaller,
  rows: InboxSearchUpdateRow[],
  outsider: boolean,
  outsiderComments: Map<string, Comment>,
): Promise<InboxItem[]> {
  if (rows.length === 0) return [];
  const viewer: CommentViewer = {
    userId: caller.user.id,
    short: null,
    guest: isGuestRole(caller.user.role),
    capped: capsReads(capOfCaller(caller)),
  };
  const actors = rows.map((r) => JSON.parse(r.actor) as StoredActor);
  const faces = await askerFaces(
    env,
    viewer,
    actors,
    rows.map((r) => iso(r.createdAt)),
  );
  return rows.map((r, i): InboxItem => {
    const stored = actors[i];
    const face = faces[i] as CommentAuthor;
    const idn = stored?.agent?.identity?.identityId;
    let excerpt = r.excerpt;
    let agentName = r.agentName;
    if (outsider && r.kind !== "share") {
      const projected =
        r.commentId !== null
          ? outsiderComments.get(`${r.artifactId}:${r.commentId}`)
          : undefined;
      if (projected) {
        if (r.kind === "decision" && projected.ask?.question) {
          excerpt = itemExcerpt(projected.ask.question);
        } else {
          excerpt = itemExcerpt(projected.body);
        }
      } else {
        excerpt = redactMentionsFallback(r.excerpt);
      }
      if (r.kind === "mention" && agentName !== null) {
        agentName = "an agent";
      }
    }
    return {
      id: r.id,
      level: "update",
      kind: r.kind,
      artifact: { id: r.artifactId, title: r.title },
      actor: face,
      ...(face.kind === "agent" && idn && stored?.ref === caller.user.id
        ? { agentKey: idn }
        : {}),
      text: updateTextOf(r, face.name, excerpt, agentName),
      ...(r.kind === "mention" || r.kind === "reply" || r.kind === "comment"
        ? { excerpt }
        : {}),
      href: r.threadId
        ? `${viewerPath(r.artifactId)}?thread=${encodeURIComponent(r.threadId)}`
        : viewerPath(r.artifactId),
      createdAt: iso(r.createdAt),
      readAt: r.readAt === null ? null : iso(r.readAt),
    };
  });
}

function harnessOf(actor: CommentAuthor | null): string | null {
  if (actor?.kind !== "agent") return null;
  const raw = actor.product ?? actor.appKind ?? actor.role?.holderProduct;
  if (!raw) return null;
  const norm = normalizeInboxHarness(raw);
  return norm || null;
}

function decisionEntryToRawItem(
  entry: DecisionEntry,
  openInboxMap: Map<string, { item: InboxItem; snoozed: boolean }>,
): {
  base: InboxItem;
  scope: "decisions";
  snoozed: boolean;
  decision: NonNullable<InboxSearchItem["decision"]>;
} {
  if (entry.status === "open") {
    const existing = openInboxMap.get(entry.id);
    if (existing) {
      return {
        base: existing.item,
        scope: "decisions",
        snoozed: existing.snoozed,
        decision: {
          status: "open",
          threadId: entry.threadId,
          commentId: entry.commentId,
          question: entry.question,
          answer: null,
          decidedByMe: false,
          changed: false,
        },
      };
    }
    return {
      base: {
        id: entry.id,
        level: "needs_you",
        kind: "ask",
        urgency: "plain",
        artifact: entry.artifact,
        actor: entry.actor,
        text: entry.actor
          ? `${entry.actor.name} asks: ${entry.question}`
          : entry.question,
        href: entry.href,
        createdAt: iso(entry.at),
        readAt: null,
      },
      scope: "decisions",
      snoozed: false,
      decision: {
        status: "open",
        threadId: entry.threadId,
        commentId: entry.commentId,
        question: entry.question,
        answer: null,
        decidedByMe: false,
        changed: false,
      },
    };
  }

  const atIso = iso(entry.at);
  return {
    base: {
      id: entry.id,
      level: "update",
      kind: "ask",
      artifact: entry.artifact,
      actor: entry.actor,
      text: entry.answer
        ? `${entry.question} — ${entry.answer}`
        : entry.question,
      href: entry.href,
      createdAt: atIso,
      readAt: atIso,
    },
    scope: "decisions",
    snoozed: false,
    decision: {
      status: "decided",
      threadId: entry.threadId,
      commentId: entry.commentId,
      question: entry.question,
      answer: entry.answer,
      ...(entry.ownWords ? { ownWords: true } : {}),
      decidedByMe: entry.decidedByMe,
      changed: entry.was !== undefined,
      ...(entry.was ? { was: entry.was } : {}),
    },
  };
}

type RawCandidate = {
  base: InboxItem;
  scope: "needs_you" | "updates" | "decisions";
  snoozed: boolean;
  decision?: InboxSearchItem["decision"];
};

async function gatherInboxCandidates(
  env: Env,
  caller: MeCaller,
  scope: InboxSearchScope,
  opts: SearchOpts,
  nowMs: number,
  foldersEnabled: boolean,
): Promise<CandidateItem[]> {
  const needInbox =
    scope === "needs_you" || scope === "decisions" || scope === "all";
  const needUpdates = scope === "updates" || scope === "all";
  const needDecisions = scope === "decisions" || scope === "all";

  // Load inboxOf AT MOST ONCE per request and share the in-flight promise with
  // listMyDecisions so scope=all / scope=decisions never double-read inbox_later.
  const inboxPromise: Promise<Inbox | null> = needInbox
    ? inboxOf(env, caller, undefined, opts)
    : Promise.resolve(null);

  const [inbox, updateRows, decisions] = await Promise.all([
    inboxPromise,
    needUpdates
      ? readInboxUpdateRows(env, caller, opts)
      : Promise.resolve<InboxSearchUpdateRow[]>([]),
    needDecisions
      ? listMyDecisions(env, caller, {
          ...opts,
          inbox: inboxPromise as Promise<Inbox>,
        })
      : Promise.resolve<{ items: DecisionEntry[] } | null>(null),
  ]);

  const outsider = isOutsiderViewer(caller);
  let outsiderComments = new Map<string, Comment>();
  if (outsider) {
    const refs: OutsiderCommentRef[] = [];
    for (const r of updateRows) {
      if (r.kind !== "share" && r.threadId && r.commentId) {
        refs.push({
          artifactId: r.artifactId,
          threadId: r.threadId,
          commentId: r.commentId,
        });
      }
    }
    if (inbox) {
      for (const item of [...inbox.needsYou, ...inbox.later]) {
        if (item.kind === "ask" && item.artifact) {
          const threadId = threadParam(item.href);
          const commentId = item.id.startsWith("ask:")
            ? item.id.slice(4)
            : item.id;
          if (threadId && commentId) {
            refs.push({
              artifactId: item.artifact.id,
              threadId,
              commentId,
            });
          }
        }
      }
    }
    outsiderComments = await loadOutsiderComments(env, caller, refs);
  }

  const maskOpenInboxItem = (item: InboxItem): InboxItem => {
    if (!outsider) return item;
    if (item.kind === "ask" && item.artifact) {
      const commentId = item.id.startsWith("ask:") ? item.id.slice(4) : item.id;
      const projected = outsiderComments.get(
        `${item.artifact.id}:${commentId}`,
      );
      const rawQuestion = stripAskPrefix(item.text, item.actor);
      const maskedQuestion = projected?.ask?.question
        ? projected.ask.question
        : redactMentionsFallback(rawQuestion);
      return {
        ...item,
        text: item.actor
          ? `${item.actor.name} asks: ${maskedQuestion}`
          : maskedQuestion,
      };
    }
    if (item.kind === "mention") {
      return {
        ...item,
        text: redactMentionsFallback(item.text),
        ...(item.excerpt !== undefined
          ? { excerpt: redactMentionsFallback(item.excerpt) }
          : {}),
      };
    }
    return item;
  };

  const raw: RawCandidate[] = [];
  const openInboxMap = new Map<string, { item: InboxItem; snoozed: boolean }>();

  if (inbox) {
    for (const item of inbox.needsYou) {
      openInboxMap.set(item.id, {
        item: maskOpenInboxItem(item),
        snoozed: false,
      });
    }
    for (const item of inbox.later) {
      const snoozed =
        item.later !== undefined && Date.parse(item.later.until) > nowMs;
      openInboxMap.set(item.id, { item: maskOpenInboxItem(item), snoozed });
    }
  }

  const seenAskIds = new Set<string>();

  if ((scope === "needs_you" || scope === "all") && inbox) {
    for (const { item, snoozed } of openInboxMap.values()) {
      let decision: InboxSearchItem["decision"];
      if (item.kind === "ask" && item.artifact) {
        const commentId = item.id.startsWith("ask:")
          ? item.id.slice(4)
          : item.id;
        seenAskIds.add(item.id);
        decision = {
          status: "open",
          threadId: threadParam(item.href),
          commentId,
          question: stripAskPrefix(item.text, item.actor),
          answer: null,
          decidedByMe: false,
          changed: false,
        };
      }
      raw.push({
        base: item,
        scope: "needs_you",
        snoozed,
        ...(decision ? { decision } : {}),
      });
    }
  }

  if (needUpdates && updateRows.length > 0) {
    const updateItems = await updateItemsFromRows(
      env,
      caller,
      updateRows,
      outsider,
      outsiderComments,
    );
    for (const item of updateItems) {
      raw.push({
        base: item,
        scope: "updates",
        snoozed: false,
      });
    }
  }

  if (needDecisions && decisions) {
    for (const entry of decisions.items) {
      if (
        scope === "all" &&
        entry.status === "open" &&
        seenAskIds.has(entry.id)
      ) {
        continue;
      }
      raw.push(decisionEntryToRawItem(entry, openInboxMap));
    }
  }

  // Batch ACL-checked visible folder resolution (only when folders.enabled is on)
  // and caller-own live-agent lookup.
  const artifactIds: string[] = [];
  const identities = new Set<string>();
  const roles = new Set<string>();
  const names = new Set<string>();

  for (const r of raw) {
    if (foldersEnabled && r.base.artifact) artifactIds.push(r.base.artifact.id);
    if (r.base.agentKey) identities.add(r.base.agentKey);
    const actor = r.base.actor;
    if (actor?.kind === "agent" && actor.id === caller.user.id) {
      if (actor.role?.name) roles.add(actor.role.name);
      if (actor.name) names.add(actor.name);
    }
  }

  const [folderMap, busy] = await Promise.all([
    foldersEnabled && artifactIds.length > 0
      ? readVisibleFoldersForPages(env, caller, artifactIds, opts)
      : Promise.resolve(new Map<string, FolderRefs>()),
    identities.size > 0 || roles.size > 0 || names.size > 0
      ? agentsBusyOn(env, caller.user.id, {
          identities: [...identities],
          roles: [...roles],
          names: [...names],
        })
      : Promise.resolve({
          identities: new Map<string, number | undefined>(),
          roles: new Map<string, number | undefined>(),
          names: new Map<string, number | undefined>(),
        }),
  ]);

  return raw.map((r): CandidateItem => {
    const fRefs: FolderRefs | undefined = r.base.artifact
      ? folderMap.get(r.base.artifact.id)
      : undefined;
    const folder = fRefs ? { id: fRefs.ref.id, name: fRefs.ref.name } : null;
    const folderTrail = fRefs ? fRefs.trail.map((t) => t.name) : [];

    let agentState: "live" | "away" | null = null;
    if (r.base.kind === "role" && r.base.role?.holder) {
      agentState = r.base.role.holder.state;
    } else if (r.base.actor?.kind === "agent") {
      const isLive =
        r.base.urgency === "waiting" ||
        r.base.waitingSince !== undefined ||
        (r.base.agentKey !== undefined &&
          busy.identities.has(r.base.agentKey)) ||
        (r.base.actor.id === caller.user.id &&
          ((r.base.actor.role?.name !== undefined &&
            busy.roles.has(r.base.actor.role.name)) ||
            busy.names.has(r.base.actor.name)));
      agentState = isLive ? "live" : "away";
    }

    const agentHarness = harnessOf(r.base.actor);

    const item: InboxSearchItem = {
      ...r.base,
      scope: r.scope,
      folder,
      snoozed: r.snoozed,
      agentState,
      agentHarness,
      ...(r.decision ? { decision: r.decision } : {}),
    };

    const searchableText = [
      item.text,
      item.excerpt ?? "",
      item.artifact?.title ?? "",
      item.actor?.name ?? "",
      item.actor?.handle ?? "",
      item.actor?.role?.name ?? "",
      item.folder?.name ?? "",
      ...folderTrail,
      item.decision?.question ?? "",
      item.decision?.answer ?? "",
    ]
      .join(" ")
      .toLowerCase();

    return { item, folderTrail, searchableText };
  });
}

// --------------------------------------------------------------- filter matching

function matchesIsValue(
  item: InboxSearchItem,
  val: InboxQueryIsValue,
): boolean {
  switch (val) {
    case "unread":
      return item.readAt === null && item.decision?.status !== "decided";
    case "read":
      return item.readAt !== null || item.decision?.status === "decided";
    case "open":
      return (
        (item.scope === "needs_you" || item.decision?.status === "open") &&
        item.decision?.status !== "decided"
      );
    case "decided":
      return item.decision?.status === "decided" || item.kind === "decision";
    case "changed":
      return item.decision?.changed === true;
    case "snoozed":
      return item.snoozed;
    case "done":
      return (
        item.decision?.status === "decided" ||
        (item.scope === "updates" && item.readAt !== null)
      );
    case "waiting":
      return item.urgency === "waiting";
    case "approval":
      return item.urgency === "approval";
  }
}

function matchesFrom(item: InboxSearchItem, val: string): boolean {
  const lower = val.toLowerCase();
  if (lower === "agent") {
    return item.actor?.kind === "agent" || item.kind === "role";
  }
  if (lower === "human") {
    return item.actor?.kind === "user" || item.actor?.kind === "guest";
  }
  if (lower === "me") {
    return item.actor?.me === true || item.decision?.decidedByMe === true;
  }
  const fields = [
    item.actor?.name,
    item.actor?.handle,
    item.actor?.role?.name,
    item.actor?.session,
    item.role?.name,
    item.role?.agentName,
  ];
  return fields.some((f) => f?.toLowerCase().includes(lower));
}

function matchesPage(item: InboxSearchItem, val: string): boolean {
  if (!item.artifact) return false;
  const lower = val.toLowerCase();
  return (
    item.artifact.id === val ||
    item.artifact.id.toLowerCase() === lower ||
    item.artifact.title.toLowerCase().includes(lower)
  );
}

function matchesFolder(c: CandidateItem, val: string): boolean {
  const lower = val.toLowerCase();
  if (lower === "none") return c.item.folder === null;
  if (!c.item.folder) return false;
  if (
    c.item.folder.id === val ||
    c.item.folder.name.toLowerCase().includes(lower)
  ) {
    return true;
  }
  return c.folderTrail.some((name) => name.toLowerCase().includes(lower));
}

function matchesAgentToken(item: InboxSearchItem, val: string): boolean {
  if (val === "live" || val === "away") {
    return item.agentState === val;
  }
  return item.agentHarness !== null && item.agentHarness === val;
}

export function matchesInboxQuery(
  c: CandidateItem,
  parsed: ParsedInboxQuery,
  nowMs: number,
): boolean {
  const { filters } = parsed;
  const { item } = c;

  // is: (positive AND, negative NOR)
  for (const v of filters.is) {
    if (!matchesIsValue(item, v)) return false;
  }
  for (const v of filters.notIs) {
    if (matchesIsValue(item, v)) return false;
  }

  // type: (positive OR across values, negative NOR)
  if (filters.type.length > 0) {
    if (!filters.type.some((t) => item.kind === t)) return false;
  }
  for (const t of filters.notType) {
    if (item.kind === t) return false;
  }

  // from: (positive OR across values, negative NOR)
  if (filters.from.length > 0) {
    if (!filters.from.some((f) => matchesFrom(item, f))) return false;
  }
  for (const f of filters.notFrom) {
    if (matchesFrom(item, f)) return false;
  }

  // agent: (partition state vs harness; AND across dimensions, OR within each)
  if (filters.agent.length > 0) {
    const states = filters.agent.filter((a) => a === "live" || a === "away");
    const harnesses = filters.agent.filter((a) => a !== "live" && a !== "away");
    if (states.length > 0 && !states.some((s) => matchesAgentToken(item, s))) {
      return false;
    }
    if (
      harnesses.length > 0 &&
      !harnesses.some((h) => matchesAgentToken(item, h))
    ) {
      return false;
    }
  }
  for (const a of filters.notAgent) {
    if (matchesAgentToken(item, a)) return false;
  }

  // page: (positive OR, negative NOR)
  if (filters.page.length > 0) {
    if (!filters.page.some((p) => matchesPage(item, p))) return false;
  }
  for (const p of filters.notPage) {
    if (matchesPage(item, p)) return false;
  }

  // folder: (positive OR, negative NOR)
  if (filters.folder.length > 0) {
    if (!filters.folder.some((f) => matchesFolder(c, f))) return false;
  }
  for (const f of filters.notFolder) {
    if (matchesFolder(c, f)) return false;
  }

  // Date qualifiers: updated:, after:, before: (all positive AND, negative NOR)
  const atMs = Date.parse(item.createdAt);
  for (const u of filters.updated) {
    if (!matchesDateBounds(atMs, resolveInboxDateFilter(u, nowMs)))
      return false;
  }
  for (const u of filters.notUpdated) {
    if (matchesDateBounds(atMs, resolveInboxDateFilter(u, nowMs))) return false;
  }
  for (const a of filters.after) {
    const { startMs } = resolveInboxDateValue(a, nowMs);
    if (!Number.isFinite(atMs) || atMs < startMs) return false;
  }
  for (const a of filters.notAfter) {
    const { startMs } = resolveInboxDateValue(a, nowMs);
    if (Number.isFinite(atMs) && atMs >= startMs) return false;
  }
  for (const b of filters.before) {
    const { startMs } = resolveInboxDateValue(b, nowMs);
    if (!Number.isFinite(atMs) || atMs >= startMs) return false;
  }
  for (const b of filters.notBefore) {
    const { startMs } = resolveInboxDateValue(b, nowMs);
    if (Number.isFinite(atMs) && atMs < startMs) return false;
  }

  // Free text terms (positive AND, negative NOR)
  for (const t of filters.text) {
    if (!c.searchableText.includes(t.toLowerCase())) return false;
  }
  for (const t of filters.notText) {
    if (c.searchableText.includes(t.toLowerCase())) return false;
  }

  return true;
}

// --------------------------------------------------------------- search + facets

function urgencyRank(u: InboxSearchItem["urgency"]): number {
  if (u === "waiting") return 0;
  if (u === "approval") return 1;
  return 2;
}

function classifyLiveBucket(
  item: InboxSearchItem,
  nowMs: number,
): "live" | "away" {
  if (item.agentState === "live") return "live";
  if (item.agentState === "away") return "away";
  const ageMs = nowMs - Date.parse(item.createdAt);
  return ageMs > STALE_MS ? "away" : "live";
}

function compareDesc(a: InboxSearchItem, b: InboxSearchItem): number {
  if (a.createdAt !== b.createdAt) {
    return b.createdAt.localeCompare(a.createdAt);
  }
  return a.id.localeCompare(b.id);
}

/**
 * ACL-scoped GitHub-style inbox search (#4145 Slice 1).
 * Supports Q1 qualifiers, Q2 `group=date|page` & 25/page pagination, and Q4
 * `splitLiveAway` surfacing live-agent & recent asks above away/stale (>7d) asks.
 */
export async function searchInbox(
  env: Env,
  caller: MeCaller,
  query: InboxSearchQuery,
  opts: SearchOpts = {},
  nowMs = Date.now(),
): Promise<InboxSearchResponse> {
  const parsed = parseInboxQuery(query.q);
  const foldersEnabled =
    opts.foldersEnabled ?? (await isFoldersEnabled(env, caller));
  const candidates = await gatherInboxCandidates(
    env,
    caller,
    query.scope,
    opts,
    nowMs,
    foldersEnabled,
  );

  let matched = candidates
    .filter((c) => matchesInboxQuery(c, parsed, nowMs))
    .map((c) => c.item);

  let splitMeta: InboxSearchResponse["splitLiveAway"];
  if (query.scope === "needs_you") {
    const enabled = query.splitLiveAway ?? true;
    let liveCount = 0;
    let awayCount = 0;
    matched = matched.map((item) => {
      const liveBucket = classifyLiveBucket(item, nowMs);
      if (liveBucket === "live") liveCount += 1;
      else awayCount += 1;
      return { ...item, liveBucket };
    });
    splitMeta = {
      enabled,
      staleDays: INBOX_STALE_DAYS,
      liveCount,
      awayCount,
    };
    matched.sort((a, b) => {
      if (enabled && a.liveBucket !== b.liveBucket) {
        return a.liveBucket === "live" ? -1 : 1;
      }
      const ur = urgencyRank(a.urgency) - urgencyRank(b.urgency);
      if (ur !== 0) return ur;
      return compareDesc(a, b);
    });
  } else {
    matched.sort(compareDesc);
  }

  const total = matched.length;
  const page = query.page;
  const pageSize = query.limit;
  const offset = (page - 1) * pageSize;

  let pageItems: InboxSearchItem[];
  let groups: InboxSearchPageGroup[] | undefined;

  if (query.group === "page") {
    // Preserve highest-priority/newest group order while keeping items of the same page adjacent.
    // When splitLiveAway is active, partition live/recent page groups strictly before
    // away/stale page groups so an away ask on one page can never push another page's
    // live ask off page 1.
    const splitActive = splitMeta?.enabled === true;
    const groupKeyOf = (item: InboxSearchItem): string => {
      const base = item.artifact?.id ?? "general";
      return splitActive ? `${item.liveBucket ?? "live"}:${base}` : base;
    };

    const byKey = new Map<string, InboxSearchItem[]>();
    for (const item of matched) {
      const key = groupKeyOf(item);
      const list = byKey.get(key);
      if (list) list.push(item);
      else byKey.set(key, [item]);
    }
    const groupedFlat = [...byKey.values()].flat();
    pageItems = groupedFlat.slice(offset, offset + pageSize);

    const pageGroups = new Map<string, InboxSearchItem[]>();
    for (const item of pageItems) {
      const key = groupKeyOf(item);
      const list = pageGroups.get(key);
      if (list) list.push(item);
      else pageGroups.set(key, [item]);
    }

    groups = [...pageGroups.entries()].map(([key, items]) => {
      const allInGroup = byKey.get(key) ?? items;
      const head = items[0] as InboxSearchItem;
      const latestAt = allInGroup.reduce(
        (max, x) => (x.createdAt > max ? x.createdAt : max),
        head.createdAt,
      );
      return {
        key,
        artifact: head.artifact,
        folder: head.folder,
        count: items.length,
        totalInGroup: allInGroup.length,
        latestAt,
        items,
      };
    });
  } else {
    pageItems = matched.slice(offset, offset + pageSize);
  }

  return {
    items: pageItems,
    ...(groups !== undefined ? { groups } : {}),
    total,
    page,
    pageSize,
    hasMore: offset + pageItems.length < total,
    scope: query.scope,
    group: query.group,
    parsed,
    ...(splitMeta ? { splitLiveAway: splitMeta } : {}),
  };
}

/**
 * ACL-scoped inbox facets autocomplete (#4145 Slice 1).
 * Returns top 10 matches with live item counts, derived strictly from the
 * caller's own ACL-filtered inbox items (never leaking private page, folder,
 * or actor names across users or spaces).
 */
export async function inboxFacets(
  env: Env,
  caller: MeCaller,
  query: InboxFacetsQuery,
  opts: SearchOpts = {},
  nowMs = Date.now(),
): Promise<InboxFacetsResponse> {
  const foldersEnabled =
    opts.foldersEnabled ?? (await isFoldersEnabled(env, caller));
  if (query.kind === "folder" && !foldersEnabled) {
    return {
      kind: query.kind,
      q: query.q,
      facets: [],
    };
  }
  const candidates = await gatherInboxCandidates(
    env,
    caller,
    query.scope,
    opts,
    nowMs,
    foldersEnabled,
  );
  const needle = query.q.trim().toLowerCase();
  const counts = new Map<string, InboxFacetItem>();

  if (query.kind === "page") {
    for (const { item } of candidates) {
      if (!item.artifact) continue;
      const key = item.artifact.id;
      const cur = counts.get(key);
      if (cur) cur.count += 1;
      else {
        counts.set(key, {
          value: item.artifact.title,
          label: item.artifact.title,
          id: item.artifact.id,
          count: 1,
        });
      }
    }
  } else if (query.kind === "folder") {
    for (const { item } of candidates) {
      if (!item.folder) {
        const cur = counts.get("__none__");
        if (cur) cur.count += 1;
        else {
          counts.set("__none__", {
            value: "none",
            label: "No folder",
            count: 1,
          });
        }
        continue;
      }
      const key = item.folder.id;
      const cur = counts.get(key);
      if (cur) cur.count += 1;
      else {
        counts.set(key, {
          value: item.folder.name,
          label: item.folder.name,
          id: item.folder.id,
          count: 1,
        });
      }
    }
  } else {
    // kind === "from"
    for (const { item } of candidates) {
      if (item.actor) {
        const label = item.actor.role?.name ?? item.actor.name;
        const key = `${item.actor.kind}:${item.actor.id ?? ""}:${label.toLowerCase()}`;
        const cur = counts.get(key);
        if (cur) cur.count += 1;
        else {
          counts.set(key, {
            value: label,
            label,
            actorKind: item.actor.kind,
            count: 1,
          });
        }
      } else if (item.role) {
        const label = item.role.name;
        const key = `agent::${label.toLowerCase()}`;
        const cur = counts.get(key);
        if (cur) cur.count += 1;
        else {
          counts.set(key, {
            value: label,
            label,
            actorKind: "agent",
            count: 1,
          });
        }
      }
    }
  }

  const filtered = [...counts.values()]
    .filter((f) => {
      if (!needle) return true;
      return (
        f.label.toLowerCase().includes(needle) ||
        f.value.toLowerCase().includes(needle) ||
        f.id?.toLowerCase().includes(needle)
      );
    })
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, INBOX_FACETS_LIMIT);

  return {
    kind: query.kind,
    q: query.q,
    facets: filtered,
  };
}
