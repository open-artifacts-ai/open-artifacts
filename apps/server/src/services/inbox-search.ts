import {
  type Comment,
  type CommentAuthor,
  type CommentThread,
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
  type InboxMentionRef,
  type InboxSearchUpdateRow,
  type RequestCaller,
  readInboxMentionRefs,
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
const OUTSIDER_COMMENT_CONCURRENCY = 6;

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

type ThreadRef = {
  artifactId: string;
  threadId: string;
};

type ThreadFetchResult =
  | { status: "ok"; thread: CommentThread }
  | { status: "denied" }
  | { status: "error" };

type OutsiderTarget =
  | {
      mode: "update";
      kind: "mention" | "reply" | "comment" | "decision";
      artifactId: string;
      threadId: string | null;
      commentId: string | null;
      hadAgentName: boolean;
    }
  | {
      mode: "needs_you_ask";
      artifactId: string;
      threadId: string | null;
      commentId: string;
    }
  | {
      mode: "needs_you_mention";
      itemId: string;
      artifactId: string;
    }
  | {
      mode: "decision_open";
      artifactId: string;
      threadId: string | null;
      commentId: string;
    };

/**
 * Per-request shared thread cache for exact bounded-parallel `listThread` DO
 * reads. Authorizes each artifact at most once, fetches each `(artifactId,
 * threadId)` at most once across both decision hydration and outsider comment
 * projection, and never calls `listComments`.
 */
class RequestThreadLoader {
  private readonly viewerCache = new Map<string, CommentViewer | null>();
  private readonly threadCache = new Map<string, ThreadFetchResult>();

  constructor(
    private readonly env: Env,
    private readonly caller: MeCaller,
    private readonly guest: boolean,
  ) {}

  private async ensureViewers(artifactIds: readonly string[]): Promise<void> {
    const missing = [...new Set(artifactIds)].filter(
      (id) => !this.viewerCache.has(id),
    );
    if (missing.length === 0) return;

    const capped = capsReads(capOfCaller(this.caller));
    await runBounded(
      missing,
      OUTSIDER_COMMENT_CONCURRENCY,
      async (artifactId) => {
        const auth = await authorizePage(
          this.env,
          this.caller,
          artifactId,
          "comments.read",
        ).catch(() => null);
        if (
          !auth ||
          auth.artifact.deletedAt != null ||
          auth.artifact.comments !== 1
        ) {
          this.viewerCache.set(artifactId, null);
          return;
        }
        this.viewerCache.set(artifactId, {
          userId: this.caller.user.id,
          short: null,
          guest: this.guest,
          capped,
          moderator: can(
            auth.level,
            "comments.moderate",
            canCtx(this.caller, auth.artifact),
          ),
          owner: meetsLevel(auth.level, "owner"),
          caller: this.caller,
        });
      },
    );
  }

  async load(refs: readonly ThreadRef[]): Promise<void> {
    if (refs.length === 0) return;

    const uniqueRefs = new Map<string, ThreadRef>();
    for (const ref of refs) {
      if (!ref.threadId) continue;
      const key = `${ref.artifactId}:${ref.threadId}`;
      if (!this.threadCache.has(key) && !uniqueRefs.has(key)) {
        uniqueRefs.set(key, ref);
      }
    }
    if (uniqueRefs.size === 0) return;

    const toFetch = [...uniqueRefs.entries()];
    await this.ensureViewers(toFetch.map(([, r]) => r.artifactId));

    const tasks: {
      key: string;
      artifactId: string;
      threadId: string;
      viewer: CommentViewer;
    }[] = [];

    for (const [key, ref] of toFetch) {
      const viewer = this.viewerCache.get(ref.artifactId) ?? null;
      if (!viewer) {
        this.threadCache.set(key, { status: "denied" });
        continue;
      }
      tasks.push({
        key,
        artifactId: ref.artifactId,
        threadId: ref.threadId,
        viewer,
      });
    }

    await runBounded(
      tasks,
      OUTSIDER_COMMENT_CONCURRENCY,
      async ({ key, artifactId, threadId, viewer }) => {
        try {
          const list = await listThread(this.env, artifactId, viewer, threadId);
          const thread = list.threads[0];
          if (thread) {
            this.threadCache.set(key, { status: "ok", thread });
          } else {
            this.threadCache.set(key, { status: "error" });
          }
        } catch {
          // Transient DO failure or deleted thread: callers handle fail-closed / fallback.
          this.threadCache.set(key, { status: "error" });
        }
      },
    );
  }

  getThread(
    artifactId: string,
    threadId: string,
  ): ThreadFetchResult | undefined {
    return this.threadCache.get(`${artifactId}:${threadId}`);
  }

  getComment(
    artifactId: string,
    threadId: string | null,
    commentId: string | null,
  ): Comment | undefined {
    if (!threadId || !commentId) return undefined;
    const res = this.threadCache.get(`${artifactId}:${threadId}`);
    if (res?.status !== "ok") return undefined;
    return res.thread.comments.find((c) => c.id === commentId);
  }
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
  outsiderTarget?: OutsiderTarget;
};

function buildSearchableText(
  item: InboxSearchItem,
  folderTrail: readonly string[],
): string {
  return [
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
}

/**
 * Hydrates surviving `decision_decided` candidates ONCE via exact bounded-
 * parallel `listThread` using the shared per-request cache (with guest
 * projection for outsiders). Drops withdrawn/replaced/unauthorized asks,
 * restores `decision.changed` / `was`, and attributes `actor` + `decidedByMe`
 * from `ask.answer.by` (or the viewer's own pending sign-off pick in
 * `ask.picks`) BEFORE evaluating `is:changed`, `from:`, `agent:`, free-text
 * filters, pagination, or `/facets` counts.
 */
async function hydrateDecidedDecisions(
  loader: RequestThreadLoader,
  caller: MeCaller,
  outsider: boolean,
  candidates: readonly CandidateItem[],
): Promise<CandidateItem[]> {
  const refs: ThreadRef[] = [];
  for (const c of candidates) {
    if (
      c.item.decision?.status === "decided" &&
      c.item.artifact &&
      c.item.decision.threadId
    ) {
      refs.push({
        artifactId: c.item.artifact.id,
        threadId: c.item.decision.threadId,
      });
    }
  }
  if (refs.length === 0) return [...candidates];

  await loader.load(refs);

  const out: CandidateItem[] = [];
  for (const c of candidates) {
    const dec = c.item.decision;
    if (dec?.status !== "decided") {
      out.push(c);
      continue;
    }

    const artifactId = c.item.artifact?.id;
    const threadRes =
      artifactId && dec.threadId
        ? loader.getThread(artifactId, dec.threadId)
        : undefined;

    // Never emit decisions for artifacts where comments.read is denied,
    // trashed, or comments are disabled (matches decisions.ts).
    if (threadRes?.status === "denied") {
      continue;
    }

    const projected =
      threadRes?.status === "ok"
        ? threadRes.thread.comments.find((cm) => cm.id === dec.commentId)
        : undefined;
    const ask = projected?.ask;

    if (ask) {
      // Drop withdrawn or replaced asks (matches decisions.ts:260) so stale
      // decisions never appear in /search or inflate /facets counts.
      if (ask.withdrawn || ask.replacedBy) {
        continue;
      }

      const question = outsider ? ask.question : ask.question || dec.question;

      let answer: string | null = outsider ? null : dec.answer;
      let ownWords = outsider ? false : Boolean(dec.ownWords);
      let actor: CommentAuthor | null = c.item.actor;
      let decidedByMe = dec.decidedByMe;

      if (ask.answer) {
        const opt = ask.options.find((o) => o.id === ask.answer?.optionId);
        if (ask.answer.ownWords?.text !== undefined) {
          answer = ask.answer.ownWords.text;
          ownWords = true;
        } else if (opt?.label !== undefined) {
          answer = opt.label;
          ownWords = false;
        } else if (outsider) {
          answer = ask.answer.optionId ?? "Decided";
          ownWords = false;
        }

        if (ask.answer.by && !ask.answer.by.me) {
          actor = ask.answer.by;
          decidedByMe = false;
        } else {
          actor = ask.answer.by ?? c.item.actor;
          decidedByMe = true;
        }
      } else {
        // Pending sign-off (or multi-voter ask without a finalized answer):
        // preserve the viewer's own projected pick from ask.picks.
        const myPick = ask.picks?.find(
          (p) =>
            p.by.me === true ||
            (p.by.id !== undefined && p.by.id === caller.user.id),
        );
        if (myPick) {
          const opt = ask.options.find((o) => o.id === myPick.optionId);
          if (myPick.ownWords?.text !== undefined) {
            answer = myPick.ownWords.text;
            ownWords = true;
          } else if (ask.shape === "signoff") {
            if (myPick.optionId === "ready") {
              answer = opt?.label ?? "Ready";
            } else {
              const base = opt?.label ?? "Not yet";
              answer = myPick.reason ? `${base} — ${myPick.reason}` : base;
            }
            ownWords = false;
          } else if (opt?.label !== undefined) {
            answer = myPick.reason
              ? `${opt.label} — ${myPick.reason}`
              : opt.label;
            ownWords = false;
          } else {
            answer = myPick.optionId ?? myPick.reason ?? "Decided";
            ownWords = false;
          }
          actor = myPick.by;
          decidedByMe = true;
        }
      }

      let was: NonNullable<InboxSearchItem["decision"]>["was"];
      if (ask.answer?.was) {
        const prevOpt = ask.options.find(
          (o) => o.id === ask.answer?.was?.optionId,
        );
        was = {
          optionId: ask.answer.was.optionId,
          label: prevOpt?.label ?? ask.answer.was.optionId,
          at: ask.answer.was.at,
        };
      }

      const text = answer ? `${question} — ${answer}` : question;
      const { was: _prevWas, ownWords: _prevOwnWords, ...decRest } = dec;
      const hydratedItem: InboxSearchItem = {
        ...c.item,
        actor,
        agentState:
          actor?.kind === "agent" ? (c.item.agentState ?? "away") : null,
        agentHarness: harnessOf(actor),
        text,
        decision: {
          ...decRest,
          question,
          answer,
          ...(ownWords ? { ownWords: true } : {}),
          decidedByMe,
          changed: was !== undefined,
          ...(was ? { was } : {}),
        },
      };
      out.push({
        item: hydratedItem,
        folderTrail: c.folderTrail,
        searchableText: buildSearchableText(hydratedItem, c.folderTrail),
      });
      continue;
    }

    // No ask found in DO (transient error or missing comment).
    if (outsider) {
      // Fail closed for outsiders: never emit or index raw D1 text.
      const title = c.item.artifact?.title ?? "";
      const text = title ? `Decision on ${title}` : "Decision";
      const { was: _prevWas, ownWords: _prevOwnWords, ...decRest } = dec;
      const redactedItem: InboxSearchItem = {
        ...c.item,
        text,
        decision: {
          ...decRest,
          question: "",
          answer: null,
          changed: false,
        },
      };
      out.push({
        item: redactedItem,
        folderTrail: c.folderTrail,
        searchableText: buildSearchableText(redactedItem, c.folderTrail),
      });
    } else {
      // Member fallback on transient DO failure: keep D1 user_words entry.
      out.push(c);
    }
  }

  return out;
}

function applyOutsiderProjection(
  item: InboxSearchItem,
  target: OutsiderTarget,
  loader: RequestThreadLoader,
  mentionRefs: Map<string, InboxMentionRef>,
): InboxSearchItem {
  const actorName = item.actor?.name ?? "Someone";
  const title = item.artifact?.title ?? "";

  if (target.mode === "update") {
    const projected = loader.getComment(
      target.artifactId,
      target.threadId,
      target.commentId,
    );
    switch (target.kind) {
      case "reply": {
        if (projected) {
          const excerpt = itemExcerpt(projected.body);
          return {
            ...item,
            text: `${actorName} replied: ${excerpt}`,
            excerpt,
          };
        }
        const { excerpt: _drop, ...rest } = item;
        return {
          ...rest,
          text: title
            ? `${actorName} replied on ${title}`
            : `${actorName} replied`,
        };
      }
      case "comment": {
        if (projected) {
          const excerpt = itemExcerpt(projected.body);
          return {
            ...item,
            text: `${actorName} commented: ${excerpt}`,
            excerpt,
          };
        }
        const { excerpt: _drop, ...rest } = item;
        return {
          ...rest,
          text: title
            ? `${actorName} commented on ${title}`
            : `${actorName} commented`,
        };
      }
      case "mention": {
        const text = target.hadAgentName
          ? title
            ? `${actorName} mentioned an agent on ${title}`
            : `${actorName} mentioned an agent`
          : title
            ? `${actorName} mentioned you on ${title}`
            : `${actorName} mentioned you`;
        if (projected) {
          const excerpt = itemExcerpt(projected.body);
          return { ...item, text, excerpt };
        }
        const { excerpt: _drop, ...rest } = item;
        return { ...rest, text };
      }
      case "decision": {
        if (projected?.ask?.question) {
          const excerpt = itemExcerpt(projected.ask.question);
          return { ...item, text: `${actorName} decided: ${excerpt}` };
        }
        return {
          ...item,
          text: title
            ? `${actorName} made a decision on ${title}`
            : `${actorName} made a decision`,
        };
      }
    }
  }

  if (target.mode === "needs_you_mention") {
    const ref = mentionRefs.get(target.itemId);
    const hadAgentName = ref?.agentName != null;
    const text = hadAgentName
      ? title
        ? `${actorName} mentioned an agent on ${title}`
        : `${actorName} mentioned an agent`
      : title
        ? `${actorName} mentioned you on ${title}`
        : `${actorName} mentioned you`;
    const projected = ref
      ? loader.getComment(target.artifactId, ref.threadId, ref.commentId)
      : undefined;
    if (projected) {
      const excerpt = itemExcerpt(projected.body);
      return { ...item, text, excerpt };
    }
    const { excerpt: _drop, ...rest } = item;
    return { ...rest, text };
  }

  // target.mode === "needs_you_ask" || target.mode === "decision_open"
  const projected = loader.getComment(
    target.artifactId,
    target.threadId,
    target.commentId,
  );
  if (projected?.ask?.question) {
    const question = projected.ask.question;
    return {
      ...item,
      text: item.actor ? `${item.actor.name} asks: ${question}` : question,
      ...(item.decision ? { decision: { ...item.decision, question } } : {}),
    };
  }
  return {
    ...item,
    text: item.actor ? `${item.actor.name} asked a question` : "Open question",
    ...(item.decision ? { decision: { ...item.decision, question: "" } } : {}),
  };
}

/**
 * Hydrates and masks remaining candidate items (`updates`, `needs_you`,
 * `decision_open`) for guest / read-capped viewers via the shared per-request
 * `RequestThreadLoader` (`guest: true`), failing closed with zero raw
 * body/question words when projection is unavailable or fails. Rebuilds
 * `searchableText` strictly from the masked output.
 */
async function hydrateOutsiderCandidates(
  env: Env,
  caller: MeCaller,
  loader: RequestThreadLoader,
  candidates: readonly CandidateItem[],
): Promise<CandidateItem[]> {
  if (candidates.length === 0) return [];

  const mentionIds: string[] = [];
  for (const c of candidates) {
    if (c.outsiderTarget?.mode === "needs_you_mention") {
      mentionIds.push(c.outsiderTarget.itemId);
    }
  }
  const mentionRefs =
    mentionIds.length > 0
      ? await readInboxMentionRefs(env, caller, mentionIds).catch(
          () => new Map<string, InboxMentionRef>(),
        )
      : new Map<string, InboxMentionRef>();

  const refs: ThreadRef[] = [];
  for (const c of candidates) {
    const t = c.outsiderTarget;
    if (!t) continue;
    if (t.mode === "needs_you_mention") {
      const ref = mentionRefs.get(t.itemId);
      if (ref?.threadId && ref.commentId) {
        refs.push({
          artifactId: ref.artifactId,
          threadId: ref.threadId,
        });
      }
    } else if (t.threadId && t.commentId) {
      refs.push({
        artifactId: t.artifactId,
        threadId: t.threadId,
      });
    }
  }

  await loader.load(refs);

  return candidates.map((c): CandidateItem => {
    if (!c.outsiderTarget) {
      return {
        ...c,
        searchableText: buildSearchableText(c.item, c.folderTrail),
      };
    }
    const maskedItem = applyOutsiderProjection(
      c.item,
      c.outsiderTarget,
      loader,
      mentionRefs,
    );
    return {
      ...c,
      item: maskedItem,
      searchableText: buildSearchableText(maskedItem, c.folderTrail),
    };
  });
}

async function updateItemsFromRows(
  env: Env,
  caller: MeCaller,
  rows: InboxSearchUpdateRow[],
  outsider: boolean,
): Promise<{ item: InboxItem; outsiderTarget?: OutsiderTarget }[]> {
  if (rows.length === 0) return [];
  const viewer: CommentViewer = {
    userId: caller.user.id,
    short: null,
    guest: outsider,
    capped: capsReads(capOfCaller(caller)),
  };
  const actors = rows.map((r) => JSON.parse(r.actor) as StoredActor);
  const faces = await askerFaces(
    env,
    viewer,
    actors,
    rows.map((r) => iso(r.createdAt)),
  );
  return rows.map((r, i) => {
    const stored = actors[i];
    const face = faces[i] as CommentAuthor;
    const idn = stored?.agent?.identity?.identityId;
    const excerpt = r.excerpt;
    const agentName =
      outsider && r.kind === "mention" && r.agentName !== null
        ? "an agent"
        : r.agentName;
    const item: InboxItem = {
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
    const outsiderTarget: OutsiderTarget | undefined =
      outsider && r.kind !== "share"
        ? {
            mode: "update",
            kind: r.kind,
            artifactId: r.artifactId,
            threadId: r.threadId,
            commentId: r.commentId,
            hadAgentName: r.agentName !== null,
          }
        : undefined;
    return { item, ...(outsiderTarget ? { outsiderTarget } : {}) };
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
  outsider: boolean,
): RawCandidate {
  if (entry.status === "open") {
    const existing = openInboxMap.get(entry.id);
    const threadId =
      entry.threadId ||
      (existing ? threadParam(existing.item.href) : threadParam(entry.href));
    const outsiderTarget: OutsiderTarget | undefined = outsider
      ? {
          mode: "decision_open",
          artifactId: entry.artifact.id,
          threadId: threadId || null,
          commentId: entry.commentId,
        }
      : undefined;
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
        ...(outsiderTarget ? { outsiderTarget } : {}),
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
      ...(outsiderTarget ? { outsiderTarget } : {}),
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
  outsiderTarget?: OutsiderTarget;
};

async function gatherInboxCandidates(
  env: Env,
  caller: MeCaller,
  scope: InboxSearchScope,
  opts: SearchOpts,
  nowMs: number,
  foldersEnabled: boolean,
  outsider: boolean,
): Promise<CandidateItem[]> {
  const needInbox =
    scope === "needs_you" || scope === "decisions" || scope === "all";
  const needUpdates = scope === "updates" || scope === "all";
  const needDecisions = scope === "decisions" || scope === "all";

  // Load inboxOf AT MOST ONCE per request and share the in-flight promise with
  // listMyDecisions so scope=all / scope=decisions never double-read inbox_later.
  // Always pass `enrich: false` here: `inbox-search.ts` narrows candidates by
  // D1 structural filters first, then hydrates surviving `decision_decided`
  // items ONCE via `hydrateDecidedDecisions` + shared `RequestThreadLoader`.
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
          enrich: false,
        })
      : Promise.resolve<{ items: DecisionEntry[] } | null>(null),
  ]);

  const raw: RawCandidate[] = [];
  const openInboxMap = new Map<string, { item: InboxItem; snoozed: boolean }>();

  if (inbox) {
    for (const item of inbox.needsYou) {
      openInboxMap.set(item.id, { item, snoozed: false });
    }
    for (const item of inbox.later) {
      const snoozed =
        item.later !== undefined && Date.parse(item.later.until) > nowMs;
      openInboxMap.set(item.id, { item, snoozed });
    }
  }

  const seenAskIds = new Set<string>();

  if ((scope === "needs_you" || scope === "all") && inbox) {
    for (const { item, snoozed } of openInboxMap.values()) {
      let decision: InboxSearchItem["decision"];
      let outsiderTarget: OutsiderTarget | undefined;
      if (item.kind === "ask" && item.artifact) {
        const commentId = item.id.startsWith("ask:")
          ? item.id.slice(4)
          : item.id;
        const threadId = threadParam(item.href);
        seenAskIds.add(item.id);
        decision = {
          status: "open",
          threadId,
          commentId,
          question: stripAskPrefix(item.text, item.actor),
          answer: null,
          decidedByMe: false,
          changed: false,
        };
        if (outsider) {
          outsiderTarget = {
            mode: "needs_you_ask",
            artifactId: item.artifact.id,
            threadId: threadId || null,
            commentId,
          };
        }
      } else if (outsider && item.kind === "mention" && item.artifact) {
        outsiderTarget = {
          mode: "needs_you_mention",
          itemId: item.id,
          artifactId: item.artifact.id,
        };
      }
      raw.push({
        base: item,
        scope: "needs_you",
        snoozed,
        ...(decision ? { decision } : {}),
        ...(outsiderTarget ? { outsiderTarget } : {}),
      });
    }
  }

  if (needUpdates && updateRows.length > 0) {
    const updateItems = await updateItemsFromRows(
      env,
      caller,
      updateRows,
      outsider,
    );
    for (const { item, outsiderTarget } of updateItems) {
      raw.push({
        base: item,
        scope: "updates",
        snoozed: false,
        ...(outsiderTarget ? { outsiderTarget } : {}),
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
      raw.push(decisionEntryToRawItem(entry, openInboxMap, outsider));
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

    // For outsider viewers, defer searchableText until AFTER guest comment
    // projection + fail-closed redaction so unmasked text can never be matched.
    const searchableText = outsider
      ? ""
      : buildSearchableText(item, folderTrail);

    return {
      item,
      folderTrail,
      searchableText,
      ...(r.outsiderTarget ? { outsiderTarget: r.outsiderTarget } : {}),
    };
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

function matchesInboxStructuralFilters(
  c: CandidateItem,
  parsed: ParsedInboxQuery,
  nowMs: number,
  opts?: { deferDecisionDoFields?: boolean },
): boolean {
  const { filters } = parsed;
  const { item } = c;
  const deferDecisionDo =
    opts?.deferDecisionDoFields === true && item.decision?.status === "decided";

  // is: (positive AND, negative NOR)
  for (const v of filters.is) {
    if (deferDecisionDo && v === "changed") continue;
    if (!matchesIsValue(item, v)) return false;
  }
  for (const v of filters.notIs) {
    if (deferDecisionDo && v === "changed") continue;
    if (matchesIsValue(item, v)) return false;
  }

  // type: (positive OR across values, negative NOR)
  if (filters.type.length > 0) {
    if (!filters.type.some((t) => item.kind === t)) return false;
  }
  for (const t of filters.notType) {
    if (item.kind === t) return false;
  }

  // from: (positive OR across values, negative NOR) — deferred for decided
  // decisions until DO hydration restores ask.answer.by & decidedByMe.
  if (!deferDecisionDo) {
    if (filters.from.length > 0) {
      if (!filters.from.some((f) => matchesFrom(item, f))) return false;
    }
    for (const f of filters.notFrom) {
      if (matchesFrom(item, f)) return false;
    }
  }

  // agent: (partition state vs harness; AND across dimensions, OR within each)
  // — deferred for decided decisions until DO hydration restores actor.
  if (!deferDecisionDo) {
    if (filters.agent.length > 0) {
      const states = filters.agent.filter((a) => a === "live" || a === "away");
      const harnesses = filters.agent.filter(
        (a) => a !== "live" && a !== "away",
      );
      if (
        states.length > 0 &&
        !states.some((s) => matchesAgentToken(item, s))
      ) {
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

  return true;
}

function matchesInboxTextFilters(
  c: CandidateItem,
  parsed: ParsedInboxQuery,
): boolean {
  const { filters } = parsed;
  for (const t of filters.text) {
    if (!c.searchableText.includes(t.toLowerCase())) return false;
  }
  for (const t of filters.notText) {
    if (c.searchableText.includes(t.toLowerCase())) return false;
  }
  return true;
}

export function matchesInboxQuery(
  c: CandidateItem,
  parsed: ParsedInboxQuery,
  nowMs: number,
): boolean {
  return (
    matchesInboxStructuralFilters(c, parsed, nowMs) &&
    matchesInboxTextFilters(c, parsed)
  );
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
  const outsider = isOutsiderViewer(caller);
  const loader = new RequestThreadLoader(env, caller, outsider);
  const candidates = await gatherInboxCandidates(
    env,
    caller,
    query.scope,
    opts,
    nowMs,
    foldersEnabled,
    outsider,
  );

  // 1. Apply D1/metadata structural filters first (deferring DO-dependent
  //    fields on decision_decided: is:changed, from:, agent:). If 0 decided
  //    decisions survive, ZERO decision DO reads occur.
  const preFiltered = candidates.filter((c) =>
    matchesInboxStructuralFilters(c, parsed, nowMs, {
      deferDecisionDoFields: true,
    }),
  );

  // 2. Hydrate surviving decision_decided candidates ONCE via exact bounded-
  //    parallel listThread to drop withdrawn/replaced/denied asks and restore
  //    decision.changed, actor, decidedByMe, and guest-masked text.
  const withHydratedDecisions = await hydrateDecidedDecisions(
    loader,
    caller,
    outsider,
    preFiltered,
  );

  // 3. Evaluate complete structural filters now that decision DO fields are set.
  const structurallyMatched = withHydratedDecisions.filter((c) =>
    matchesInboxStructuralFilters(c, parsed, nowMs),
  );

  const hasTextFilters =
    parsed.filters.text.length > 0 || parsed.filters.notText.length > 0;

  let matchedCandidates: CandidateItem[];
  if (outsider && hasTextFilters) {
    // Hydrate only remaining unhydrated outsider candidates (updates,
    // needs_you, decision_open) before free-text matching, reusing `loader`.
    const hydrated = await hydrateOutsiderCandidates(
      env,
      caller,
      loader,
      structurallyMatched,
    );
    matchedCandidates = hydrated.filter((c) =>
      matchesInboxTextFilters(c, parsed),
    );
  } else if (hasTextFilters) {
    matchedCandidates = structurallyMatched.filter((c) =>
      matchesInboxTextFilters(c, parsed),
    );
  } else {
    matchedCandidates = structurallyMatched;
  }

  let splitMeta: InboxSearchResponse["splitLiveAway"];
  if (query.scope === "needs_you") {
    const enabled = query.splitLiveAway ?? true;
    let liveCount = 0;
    let awayCount = 0;
    matchedCandidates = matchedCandidates.map((c) => {
      const liveBucket = classifyLiveBucket(c.item, nowMs);
      if (liveBucket === "live") liveCount += 1;
      else awayCount += 1;
      return { ...c, item: { ...c.item, liveBucket } };
    });
    splitMeta = {
      enabled,
      staleDays: INBOX_STALE_DAYS,
      liveCount,
      awayCount,
    };
    matchedCandidates.sort((a, b) => {
      if (enabled && a.item.liveBucket !== b.item.liveBucket) {
        return a.item.liveBucket === "live" ? -1 : 1;
      }
      const ur = urgencyRank(a.item.urgency) - urgencyRank(b.item.urgency);
      if (ur !== 0) return ur;
      return compareDesc(a.item, b.item);
    });
  } else {
    matchedCandidates.sort((a, b) => compareDesc(a.item, b.item));
  }

  const total = matchedCandidates.length;
  const page = query.page;
  const pageSize = query.limit;
  const offset = (page - 1) * pageSize;

  let pageCandidates: CandidateItem[];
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

    const byKey = new Map<string, CandidateItem[]>();
    for (const c of matchedCandidates) {
      const key = groupKeyOf(c.item);
      const list = byKey.get(key);
      if (list) list.push(c);
      else byKey.set(key, [c]);
    }
    const groupedFlat = [...byKey.values()].flat();
    pageCandidates = groupedFlat.slice(offset, offset + pageSize);

    // When no free-text filter was supplied, hydrate ONLY the final paginated
    // slice of `limit` items for guest / read-capped viewers (reusing `loader`).
    if (outsider && !hasTextFilters) {
      pageCandidates = await hydrateOutsiderCandidates(
        env,
        caller,
        loader,
        pageCandidates,
      );
    }

    const pageGroups = new Map<string, InboxSearchItem[]>();
    for (const c of pageCandidates) {
      const key = groupKeyOf(c.item);
      const list = pageGroups.get(key);
      if (list) list.push(c.item);
      else pageGroups.set(key, [c.item]);
    }

    groups = [...pageGroups.entries()].map(([key, items]) => {
      const allInGroup = byKey.get(key) ?? [];
      const head = items[0] as InboxSearchItem;
      const latestAt = allInGroup.reduce(
        (max, x) => (x.item.createdAt > max ? x.item.createdAt : max),
        head.createdAt,
      );
      return {
        key,
        artifact: head.artifact,
        folder: head.folder,
        count: items.length,
        totalInGroup: allInGroup.length || items.length,
        latestAt,
        items,
      };
    });
  } else {
    pageCandidates = matchedCandidates.slice(offset, offset + pageSize);
    if (outsider && !hasTextFilters) {
      pageCandidates = await hydrateOutsiderCandidates(
        env,
        caller,
        loader,
        pageCandidates,
      );
    }
  }

  const pageItems = pageCandidates.map((c) => c.item);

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
 * or actor names across users or spaces). Updates, needs_you, and open asks
 * make ZERO DO reads; surviving decided decisions are hydrated via exact
 * bounded-parallel `listThread` so withdrawn/replaced decisions never inflate
 * counts and actor facets accurately attribute `ask.answer.by`.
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
  const outsider = isOutsiderViewer(caller);
  const rawCandidates = await gatherInboxCandidates(
    env,
    caller,
    query.scope,
    opts,
    nowMs,
    foldersEnabled,
    outsider,
  );
  const needle = query.q.trim().toLowerCase();

  // For page and folder facets, pre-filter by `needle` before DO decision
  // hydration because artifact titles/IDs and folders are D1-only metadata
  // (0 DO reads when no matching pages/folders exist). Actor (`from`) facets
  // hydrate decisions first so `ask.answer.by` is accurate.
  const preFiltered =
    needle && query.kind === "page"
      ? rawCandidates.filter(
          ({ item }) =>
            item.artifact !== null &&
            (item.artifact.title.toLowerCase().includes(needle) ||
              item.artifact.id.toLowerCase().includes(needle)),
        )
      : needle && query.kind === "folder"
        ? rawCandidates.filter(({ item }) => {
            if (!item.folder) {
              return "no folder".includes(needle) || "none".includes(needle);
            }
            return (
              item.folder.name.toLowerCase().includes(needle) ||
              item.folder.id.toLowerCase().includes(needle)
            );
          })
        : rawCandidates;

  const loader = new RequestThreadLoader(env, caller, outsider);
  const candidates = await hydrateDecidedDecisions(
    loader,
    caller,
    outsider,
    preFiltered,
  );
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
