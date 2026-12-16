import {
  type Comment,
  type CommentAuthor,
  commentHref,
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
  type InboxSearchSort,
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
  type InboxProjectRef,
  type InboxSearchUpdateRow,
  inboxProjectRef,
  type RequestCaller,
  readInboxAskAgents,
  readInboxDecisionActors,
  readInboxUpdateRows,
  readProjectsForPages,
  readVisibleFoldersForPages,
} from "../page-reads/index.js";
import type { StoredActor, StoredThread } from "../runtime/comments-store.js";
import { shownName } from "./agent-display.js";
import { currentAgentFaces, ownerScopedKey } from "./agent-faces.js";
import { agentsBusyOn, type BusyLookupResult } from "./bus.js";
import { askerFaces, type CommentViewer, listThread } from "./comments.js";
import {
  DECISION_HISTORY_LIMIT,
  listMyDecisionsWithLegacy,
} from "./decisions.js";
import { isFoldersEnabled } from "./folders.js";
import { inboxOf, machineFailures } from "./inbox.js";
import { itemExcerpt } from "./inbox-items.js";
import { shownEffectiveName } from "./users.js";

type MeCaller = Extract<RequestCaller, { kind: "user" }>;
type SearchOpts = {
  excludeMemory?: boolean;
  permalinks?: boolean;
  /**
   * Load unread update rows only (the Updates tab's default view): the
   * MAX_SEARCH_UPDATES window then holds the unread ones, not the newest
   * rows of any state, so the total matches `/me`'s unreadUpdates (#4550).
   */
  unreadUpdatesOnly?: boolean;
  foldersEnabled?: boolean;
  /** @internal Test hook observing the request loader after Phase 1 and after Phase 2. */
  onThreadLoader?: (
    phase: "after_phase1" | "after_phase2",
    loader: RequestThreadLoader,
  ) => void;
};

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

type CommentRef = {
  artifactId: string;
  threadId: string;
  commentId: string;
};

type CommentFetchResult =
  | { status: "ok"; comment: Comment }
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
      mode: "decision_open";
      artifactId: string;
      threadId: string | null;
      commentId: string;
    };

/**
 * Per-request shared comment cache for batched bounded-parallel `listThread`
 * DO reads. Authorizes each artifact at most once, passes `commentIds` +
 * `skipBus: true` so only requested comments are projected (omitting unrelated
 * replies before `threadViews` and skipping BusHub `withWaiting`/`withBusy`
 * lookups), caches ONLY the requested `Comment` objects, and never calls
 * `listComments`.
 *
 * When a caller supplies `retainCommentIdsByThread` (pre-computed
 * `(artifactId:threadId) -> Set<commentId>` needed across multiple phases in
 * the same request), `rawThreadCache` retains ONLY the pruned remaining
 * `StoredComment` entries needed by later phases (zero unrelated replies, and
 * single-phase / 1-comment threads are never stored in `rawThreadCache` at
 * all), evicting each entry as soon as its remaining comments are loaded.
 */
type CachedRawThread = {
  thread: StoredThread;
  prunedIds: ReadonlySet<string>;
};

export class RequestThreadLoader {
  private readonly viewerCache = new Map<string, CommentViewer | null>();
  private readonly commentCache = new Map<string, CommentFetchResult>();
  private readonly rawThreadCache = new Map<string, CachedRawThread | null>();

  constructor(
    private readonly env: Env,
    private readonly caller: MeCaller,
    private readonly guest: boolean,
    private readonly retainCommentIdsByThread?: ReadonlyMap<
      string,
      ReadonlySet<string>
    >,
  ) {}

  private cacheKey(
    artifactId: string,
    threadId: string,
    commentId: string,
  ): string {
    return `${artifactId}:${threadId}:${commentId}`;
  }

  private futureNeededIds(
    threadKey: string,
    artifactId: string,
    threadId: string,
    currentCommentIds: ReadonlySet<string>,
  ): Set<string> {
    const retained = this.retainCommentIdsByThread?.get(threadKey);
    if (!retained || retained.size <= 1) return new Set();
    const future = new Set<string>();
    for (const id of retained) {
      if (currentCommentIds.has(id)) continue;
      if (this.commentCache.has(this.cacheKey(artifactId, threadId, id))) {
        continue;
      }
      future.add(id);
    }
    return future;
  }

  /** @internal Test helper exposing retained raw-thread cache entries. */
  inspectRawThreadCache(): ReadonlyMap<string, StoredThread | null> {
    const out = new Map<string, StoredThread | null>();
    for (const [k, v] of this.rawThreadCache) {
      out.set(k, v ? v.thread : null);
    }
    return out;
  }

  clearRawThreadCache(): void {
    this.rawThreadCache.clear();
  }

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

  async load(refs: readonly CommentRef[]): Promise<void> {
    if (refs.length === 0) return;

    const byThread = new Map<
      string,
      { artifactId: string; threadId: string; commentIds: Set<string> }
    >();
    for (const ref of refs) {
      if (!ref.threadId || !ref.commentId) continue;
      if (
        this.commentCache.has(
          this.cacheKey(ref.artifactId, ref.threadId, ref.commentId),
        )
      ) {
        continue;
      }
      const threadKey = `${ref.artifactId}:${ref.threadId}`;
      let group = byThread.get(threadKey);
      if (!group) {
        group = {
          artifactId: ref.artifactId,
          threadId: ref.threadId,
          commentIds: new Set(),
        };
        byThread.set(threadKey, group);
      }
      group.commentIds.add(ref.commentId);
    }
    if (byThread.size === 0) return;

    const groups = [...byThread.values()];
    await this.ensureViewers(groups.map((g) => g.artifactId));

    const tasks: {
      artifactId: string;
      threadId: string;
      commentIds: Set<string>;
      viewer: CommentViewer;
    }[] = [];

    for (const group of groups) {
      const viewer = this.viewerCache.get(group.artifactId) ?? null;
      if (!viewer) {
        for (const commentId of group.commentIds) {
          this.commentCache.set(
            this.cacheKey(group.artifactId, group.threadId, commentId),
            { status: "denied" },
          );
        }
        continue;
      }
      tasks.push({
        artifactId: group.artifactId,
        threadId: group.threadId,
        commentIds: group.commentIds,
        viewer,
      });
    }

    await runBounded(
      tasks,
      OUTSIDER_COMMENT_CONCURRENCY,
      async ({ artifactId, threadId, commentIds, viewer }) => {
        const threadKey = `${artifactId}:${threadId}`;
        const futureIds = this.futureNeededIds(
          threadKey,
          artifactId,
          threadId,
          commentIds,
        );
        try {
          const cachedRaw = this.rawThreadCache.get(threadKey);
          if (cachedRaw === null) {
            for (const commentId of commentIds) {
              this.commentCache.set(
                this.cacheKey(artifactId, threadId, commentId),
                { status: "error" },
              );
            }
            if (futureIds.size === 0) {
              this.rawThreadCache.delete(threadKey);
            }
            return;
          }
          // Batch all requested comments for `(artifactId, threadId)` into ONE
          // `commentsGet` DO read per request; subsequent phases reuse ONLY the
          // pruned remaining `futureIds` comments while `listThread` slices to
          // ONLY `commentIds` BEFORE `threadViews` (with `skipBus: true`), and
          // single-phase / 1-comment threads are never stored in `rawThreadCache`.
          // Serve from the pruned cache ONLY when every requested `commentId`
          // was retained in `prunedIds`. Otherwise fetch again so no excerpt is dropped.
          const useCache =
            cachedRaw !== undefined &&
            [...commentIds].every((id) => cachedRaw.prunedIds.has(id));
          const list = await listThread(
            this.env,
            artifactId,
            viewer,
            threadId,
            undefined,
            {
              commentIds,
              skipBus: true,
              ...(useCache ? { rawThread: cachedRaw.thread } : {}),
              onRawThread: (raw) => {
                if (futureIds.size === 0) {
                  this.rawThreadCache.delete(threadKey);
                  return;
                }
                const prunedIds = new Set(futureIds);
                this.rawThreadCache.set(threadKey, {
                  thread: {
                    ...raw,
                    comments: raw.comments.filter((c) => prunedIds.has(c.id)),
                  },
                  prunedIds,
                });
              },
            },
          );
          if (useCache) {
            const remainingIds = new Set<string>();
            for (const id of futureIds) {
              if (cachedRaw.prunedIds.has(id)) remainingIds.add(id);
            }
            if (remainingIds.size === 0) {
              this.rawThreadCache.delete(threadKey);
            } else {
              this.rawThreadCache.set(threadKey, {
                thread: {
                  ...cachedRaw.thread,
                  comments: cachedRaw.thread.comments.filter((c) =>
                    remainingIds.has(c.id),
                  ),
                },
                prunedIds: remainingIds,
              });
            }
          }
          const comments = list.threads[0]?.comments;
          if (comments) {
            for (const cm of comments) {
              if (commentIds.has(cm.id)) {
                this.commentCache.set(
                  this.cacheKey(artifactId, threadId, cm.id),
                  { status: "ok", comment: cm },
                );
              }
            }
          }
          for (const commentId of commentIds) {
            const key = this.cacheKey(artifactId, threadId, commentId);
            if (!this.commentCache.has(key)) {
              this.commentCache.set(key, { status: "error" });
            }
          }
        } catch {
          // Transient DO failure or deleted thread: record miss only if a later
          // phase will ask for another comment in this same thread, so later
          // phases don't re-fetch while single-phase threads allocate nothing.
          if (futureIds.size > 0 && !this.rawThreadCache.has(threadKey)) {
            this.rawThreadCache.set(threadKey, null);
          } else if (futureIds.size === 0) {
            this.rawThreadCache.delete(threadKey);
          }
          for (const commentId of commentIds) {
            this.commentCache.set(
              this.cacheKey(artifactId, threadId, commentId),
              { status: "error" },
            );
          }
        }
      },
    );
  }

  getCommentResult(
    artifactId: string,
    threadId: string | null,
    commentId: string | null,
  ): CommentFetchResult | undefined {
    if (!threadId || !commentId) return undefined;
    return this.commentCache.get(
      this.cacheKey(artifactId, threadId, commentId),
    );
  }

  getComment(
    artifactId: string,
    threadId: string | null,
    commentId: string | null,
  ): Comment | undefined {
    const res = this.getCommentResult(artifactId, threadId, commentId);
    return res?.status === "ok" ? res.comment : undefined;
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
  /** #4549: a decided decision whose D1 row predates the materialized ask state. */
  legacy?: true;
};

/**
 * #4549: most decided decisions whose `user_words` row predates the
 * materialized ask state that one request reads from their Durable Objects.
 * Every other decision is complete from D1, so a Decisions read never fans
 * out; once the backfill has passed, none are read at all.
 */
export const LEGACY_DECISION_HYDRATE_MAX = 24;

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
    item.project?.label ?? "",
    item.project?.namespace ?? "",
    item.decision?.question ?? "",
    item.decision?.answer ?? "",
  ]
    .join(" ")
    .toLowerCase();
}

type AgentBusyKeySet = {
  identities: Set<string>;
  roles: Set<string>;
  names: Set<string>;
};

const EMPTY_BUSY: BusyLookupResult = {
  identities: new Map(),
  roles: new Map(),
  names: new Map(),
};

function collectAgentBusyKeys(
  actor: CommentAuthor | null,
  agentKey: string | undefined,
  callerUserId: string,
  out: AgentBusyKeySet,
): void {
  if (agentKey) out.identities.add(agentKey);
  if (actor?.kind === "agent" && actor.id === callerUserId) {
    if (actor.role?.name) out.roles.add(actor.role.name);
    if (actor.role?.holder) out.names.add(actor.role.holder);
    if (actor.session) out.names.add(actor.session);
    if (actor.name) out.names.add(actor.name);
  }
}

function hasBusyName(
  busyNames: ReadonlyMap<string, number | undefined>,
  name: string | undefined,
): boolean {
  if (!name) return false;
  return busyNames.has(name.toLowerCase()) || busyNames.has(name);
}

function computeAgentState(
  item: Pick<
    InboxItem,
    "kind" | "role" | "actor" | "urgency" | "waitingSince" | "agentKey"
  >,
  callerUserId: string,
  busy: BusyLookupResult,
): "live" | "away" | null {
  if (item.kind === "role" && item.role?.holder) {
    return item.role.holder.state;
  }
  if (item.actor?.kind !== "agent") return null;
  const isLive =
    item.urgency === "waiting" ||
    item.waitingSince !== undefined ||
    (item.agentKey !== undefined && busy.identities.has(item.agentKey)) ||
    (item.actor.id === callerUserId &&
      ((item.actor.role?.name !== undefined &&
        busy.roles.has(item.actor.role.name)) ||
        hasBusyName(busy.names, item.actor.role?.holder) ||
        hasBusyName(busy.names, item.actor.session) ||
        hasBusyName(busy.names, item.actor.name)));
  return isLive ? "live" : "away";
}

/**
 * Hydrates surviving `decision_decided` candidates ONCE via batched bounded-
 * parallel `listThread` using the shared per-request cache (with guest
 * projection for outsiders). Drops withdrawn, replaced, unauthorized, or
 * non-typed/agent asks (matching `projectWords`: `user_words` only indexes
 * typed human decisions where `isTyped(by)` is true — `kind === "user"`,
 * `typed === true`, `!agent`), restores `decision.changed` / `was`, and
 * attributes `actor` + `decidedByMe` from `ask.answer.by` (or the viewer's own
 * pending sign-off pick in `ask.picks`) BEFORE evaluating `is:changed`,
 * `from:`, free-text filters, pagination, or `/facets` counts.
 */
async function hydrateDecidedDecisions(
  loader: RequestThreadLoader,
  caller: MeCaller,
  outsider: boolean,
  candidates: readonly CandidateItem[],
): Promise<CandidateItem[]> {
  // #4549: a member's decision is complete from D1 unless its row predates
  // the materialized ask state, and only a few of those are read. An outsider
  // (guest or capped reader) keeps the guest-projected DO read.
  const needsDo = (c: CandidateItem) => outsider || c.legacy === true;
  const refs: CommentRef[] = [];
  for (const c of candidates) {
    if (!outsider && refs.length >= LEGACY_DECISION_HYDRATE_MAX) break;
    if (
      needsDo(c) &&
      c.item.decision?.status === "decided" &&
      c.item.artifact &&
      c.item.decision.threadId &&
      c.item.decision.commentId
    ) {
      refs.push({
        artifactId: c.item.artifact.id,
        threadId: c.item.decision.threadId,
        commentId: c.item.decision.commentId,
      });
    }
  }
  if (refs.length > 0) await loader.load(refs);

  const out: CandidateItem[] = [];

  for (const c of candidates) {
    const dec = c.item.decision;
    if (dec?.status !== "decided") {
      out.push(c);
      continue;
    }
    if (!needsDo(c)) {
      // #4549: complete from D1.
      out.push(
        c.searchableText
          ? c
          : {
              ...c,
              searchableText: buildSearchableText(c.item, c.folderTrail),
            },
      );
      continue;
    }

    const artifactId = c.item.artifact?.id;
    const commentRes =
      artifactId && dec.threadId && dec.commentId
        ? loader.getCommentResult(artifactId, dec.threadId, dec.commentId)
        : undefined;

    // Never emit decisions for artifacts where comments.read is denied,
    // trashed, or comments are disabled (matches decisions.ts).
    if (commentRes?.status === "denied") {
      continue;
    }

    const projected =
      commentRes?.status === "ok" ? commentRes.comment : undefined;
    const ask = projected?.ask;

    if (ask) {
      // Drop withdrawn, replaced, or non-typed/agent answers (matches
      // decisions.ts:260 and projectWords in user-word-projection.ts:
      // user_words only indexes typed human decisions, never agent answers).
      if (
        ask.withdrawn ||
        ask.replacedBy ||
        (ask.answer && (!ask.answer.typed || ask.answer.by.kind !== "user"))
      ) {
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
        // preserve the viewer's own typed human pick from ask.picks; if no
        // live typed caller pick exists, drop the stale D1 decision row.
        const myPick = ask.picks?.find(
          (p) =>
            p.typed &&
            p.by.kind === "user" &&
            (p.by.me === true ||
              (p.by.id !== undefined && p.by.id === caller.user.id)),
        );
        if (!myPick) {
          continue;
        }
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
        agentState: null,
        agentHarness: null,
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
  loader: RequestThreadLoader,
  candidates: readonly CandidateItem[],
): Promise<CandidateItem[]> {
  if (candidates.length === 0) return [];
  const refs: CommentRef[] = [];
  for (const c of candidates) {
    const t = c.outsiderTarget;
    if (!t) continue;
    if (t.threadId && t.commentId) {
      refs.push({
        artifactId: t.artifactId,
        threadId: t.threadId,
        commentId: t.commentId,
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
  permalinks = false,
): Promise<
  {
    item: InboxItem;
    agentNamespace?: string;
    outsiderTarget?: OutsiderTarget;
  }[]
> {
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
      href: commentHref(
        viewerPath(r.artifactId),
        r.threadId,
        permalinks ? r.commentId : null,
      ),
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
    return {
      item,
      agentNamespace: item.agentKey
        ? stored?.agent?.identity?.namespace
        : undefined,
      ...(outsiderTarget ? { outsiderTarget } : {}),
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
  agentNamespace?: string;
  project?: InboxProjectRef;
  scope: "needs_you" | "updates" | "decisions";
  snoozed: boolean;
  decision?: InboxSearchItem["decision"];
  outsiderTarget?: OutsiderTarget;
  legacy?: true;
};

/**
 * #4600: after the page overrides, resolve per item. Two asks on one Doc
 * can belong to different projects. Only the caller's own agent gets an
 * agentKey. A role handover comes from their hub and has no page.
 */
async function resolveItemProjects(
  env: Env,
  caller: MeCaller,
  items: RawCandidate[],
  pages: Map<string, InboxProjectRef>,
  opts: SearchOpts,
) {
  const asks: [string, string][] = [];
  for (const item of items) {
    const { base, decision } = item;
    if (base.artifact) item.project = pages.get(base.artifact.id);
    if (item.project) continue;
    if (
      base.artifact &&
      decision &&
      (base.agentKey || decision.status === "decided")
    )
      asks.push([base.artifact.id, decision.commentId]);
  }
  const askers = await readInboxAskAgents(env, caller, asks, opts);
  const legacy = new Map<RawCandidate, string>();
  for (const item of items) {
    if (item.project) continue;
    const { base, decision } = item;
    const asker =
      base.artifact && decision
        ? askers.get(`${base.artifact.id}:${decision.commentId}`)
        : undefined;
    const namespace =
      asker?.namespace ?? item.agentNamespace ?? base.role?.namespace;
    const identityId = asker?.identityId ?? base.agentKey;
    if (namespace) item.project = inboxProjectRef(namespace) ?? undefined;
    else if (identityId) legacy.set(item, identityId);
  }
  // Old rows lack a namespace. Reuse the bounded identity cache used by
  // comment faces. A name or role could now belong to a different session.
  if (!legacy.size) return;
  const owner = caller.user.id;
  const faces = await currentAgentFaces(
    env,
    new Map([[owner, new Set(legacy.values())]]),
  );
  for (const [item, key] of legacy) {
    const face = faces.get(ownerScopedKey(owner, key));
    item.project = inboxProjectRef(face?.namespace) ?? undefined;
  }
}

// #4720: bound D1 work even for a query with no matches. Each keyset page
// uses user_words_recent. Only matching decisions consume the result budget.
const MAX_DECISION_BATCHES = 8;

async function gatherInboxCandidates(
  env: Env,
  caller: MeCaller,
  scope: InboxSearchScope,
  opts: SearchOpts & { includeSnoozed?: boolean },
  nowMs: number,
  foldersEnabled: boolean,
  outsider: boolean,
  filterBatch: (
    batch: CandidateItem[],
  ) => CandidateItem[] | Promise<CandidateItem[]>,
  parsed?: ParsedInboxQuery,
): Promise<CandidateItem[]> {
  const resolveAgentState = parsed !== undefined;
  const filters = parsed?.filters;
  const needInbox =
    scope === "needs_you" || scope === "decisions" || scope === "all";
  const needUpdates = scope === "updates" || scope === "all";
  const needDecisions =
    scope === "decisions" ||
    scope === "all" ||
    (scope === "needs_you" &&
      filters?.is.some((v) => v === "decided" || v === "changed"));

  // Load inboxOf AT MOST ONCE per request and share the in-flight promise with
  // listMyDecisions so scope=all / scope=decisions never double-read inbox_later.
  // Always pass `enrich: false` here: `inbox-search.ts` narrows candidates by
  // D1 structural filters first, then hydrates surviving `decision_decided`
  // items ONCE via `hydrateDecidedDecisions` + shared `RequestThreadLoader`.
  const inboxPromise: Promise<Inbox | null> = needInbox
    ? inboxOf(
        env,
        caller,
        undefined,
        resolveAgentState ? opts : { ...opts, skipBus: true },
      )
    : Promise.resolve(null);

  const readHistory = (cursor?: string) =>
    listMyDecisionsWithLegacy(env, caller, {
      ...opts,
      inbox: inboxPromise as Promise<Inbox>,
      enrich: false,
      history: {
        cursor,
        pages: filters?.page,
        changed: filters?.is.includes("changed")
          ? true
          : filters?.notIs.includes("changed")
            ? false
            : undefined,
      },
    });
  const [inbox, updateRows, failures, firstPage] = await Promise.all([
    inboxPromise,
    needUpdates
      ? readInboxUpdateRows(env, caller, {
          ...opts,
          unreadOnly: opts.unreadUpdatesOnly === true,
        })
      : Promise.resolve<InboxSearchUpdateRow[]>([]),
    needUpdates && !needInbox ? machineFailures(env, caller) : [],
    needDecisions ? readHistory() : null,
  ]);

  let raw: RawCandidate[] = [];
  const openInboxMap = new Map<string, { item: InboxItem; snoozed: boolean }>();

  if (inbox) {
    for (const item of inbox.needsYou) {
      openInboxMap.set(item.id, { item, snoozed: false });
    }
    // Keep Later out of facets, count probes and pagination in every scope.
    // The Decisions projection uses the same opt-in for open asks.
    for (const item of opts.includeSnoozed ? inbox.later : []) {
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

  if (needUpdates) {
    for (const item of inbox?.updates.filter(
      (i) => i.kind === "machine_update",
    ) ?? failures) {
      raw.push({ base: item, scope: "updates", snoozed: false });
    }
  }
  if (needUpdates && updateRows.length > 0) {
    const updateItems = await updateItemsFromRows(
      env,
      caller,
      updateRows,
      outsider,
      opts.permalinks,
    );
    for (const { item, agentNamespace, outsiderTarget } of updateItems) {
      raw.push({
        base: item,
        agentNamespace,
        scope: "updates",
        snoozed: false,
        ...(outsiderTarget ? { outsiderTarget } : {}),
      });
    }
  }

  const kept: CandidateItem[] = [];
  const seenDecisions = new Set<string>();
  let decisions = firstPage;
  for (let batch = 1; ; batch++) {
    for (const entry of decisions?.items ?? []) {
      if (entry.status === "open" && seenAskIds.has(entry.id)) continue;
      raw.push({
        ...decisionEntryToRawItem(entry, openInboxMap, outsider),
        ...(decisions?.legacy.has(entry.id) ? { legacy: true as const } : {}),
      });
    }

    // Text includes ACL-visible folder ancestors and resolved projects. Apply
    // the same matcher to each batch before counting it toward the limit.
    const candidates = await enrichInboxCandidates(
      env,
      caller,
      raw,
      opts,
      foldersEnabled,
      outsider,
      resolveAgentState,
    );
    for (const c of await filterBatch(candidates)) {
      if (c.item.decision?.status === "decided") {
        if (
          seenDecisions.size >= DECISION_HISTORY_LIMIT ||
          seenDecisions.has(c.item.id)
        )
          continue;
        seenDecisions.add(c.item.id);
      }
      kept.push(c);
    }
    if (
      !decisions?.nextCursor ||
      seenDecisions.size >= DECISION_HISTORY_LIMIT ||
      batch >= MAX_DECISION_BATCHES ||
      filters?.is.includes("open")
    )
      break;
    raw = [];
    decisions = await readHistory(decisions.nextCursor);
  }
  return kept;
}

async function enrichInboxCandidates(
  env: Env,
  caller: MeCaller,
  raw: RawCandidate[],
  opts: SearchOpts,
  foldersEnabled: boolean,
  outsider: boolean,
  resolveAgentState: boolean,
): Promise<CandidateItem[]> {
  // Batch ACL-checked visible folder resolution (only when folders.enabled is on)
  // and caller-own live-agent lookup.
  const artifactIds: string[] = [];
  const busyKeys: AgentBusyKeySet = {
    identities: new Set(),
    roles: new Set(),
    names: new Set(),
  };

  for (const r of raw) {
    if (r.base.artifact) artifactIds.push(r.base.artifact.id);
    collectAgentBusyKeys(
      r.base.actor,
      r.base.agentKey,
      caller.user.id,
      busyKeys,
    );
  }

  const [folderMap, busy, projectMap] = await Promise.all([
    foldersEnabled && artifactIds.length > 0
      ? readVisibleFoldersForPages(env, caller, artifactIds, opts)
      : Promise.resolve(new Map<string, FolderRefs>()),
    resolveAgentState &&
    (busyKeys.identities.size > 0 ||
      busyKeys.roles.size > 0 ||
      busyKeys.names.size > 0)
      ? agentsBusyOn(env, caller.user.id, {
          identities: [...busyKeys.identities],
          roles: [...busyKeys.roles],
          names: [...busyKeys.names],
        })
      : Promise.resolve(EMPTY_BUSY),
    artifactIds.length > 0 && !outsider
      ? readProjectsForPages(env, caller, artifactIds)
      : Promise.resolve(new Map<string, InboxProjectRef>()),
  ]);

  if (!outsider) await resolveItemProjects(env, caller, raw, projectMap, opts);

  return raw.map((r): CandidateItem => {
    const fRefs: FolderRefs | undefined = r.base.artifact
      ? folderMap.get(r.base.artifact.id)
      : undefined;
    const folder = fRefs ? { id: fRefs.ref.id, name: fRefs.ref.name } : null;
    const folderTrail = fRefs ? fRefs.trail.map((t) => t.name) : [];

    const agentState = computeAgentState(r.base, caller.user.id, busy);

    const agentHarness = harnessOf(r.base.actor);

    const withdrawThreadId =
      r.decision?.threadId ||
      (r.base.kind === "ask" ? threadParam(r.base.href) : "");
    const withdrawCommentId =
      r.decision?.commentId ||
      (r.base.kind === "ask" && r.base.id.startsWith("ask:")
        ? r.base.id.slice("ask:".length)
        : "");
    const canWithdraw =
      !outsider &&
      r.base.kind === "ask" &&
      r.base.actor?.me === true &&
      (r.scope === "needs_you" || r.decision?.status === "open") &&
      Boolean(withdrawThreadId && withdrawCommentId);

    const item: InboxSearchItem = {
      ...r.base,
      scope: r.scope,
      folder,
      project: r.project ?? null,
      snoozed: r.snoozed,
      ...(r.snoozed && r.base.later?.until
        ? { snoozedUntil: r.base.later.until }
        : {}),
      agentState,
      agentHarness,
      ...(canWithdraw
        ? {
            canWithdraw: true,
            withdrawTarget: {
              threadId: withdrawThreadId,
              commentId: withdrawCommentId,
            },
          }
        : {}),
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
      ...(r.legacy ? { legacy: true as const } : {}),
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

/** #4593: one normalizer for project matching: lowercase, runs of whitespace, `_` and `-` collapse to `-`. */
export function normalizeProjectText(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "-");
}

function matchesProject(item: InboxSearchItem, val: string): boolean {
  if (!item.project) return false;
  const needle = normalizeProjectText(val);
  const ns = normalizeProjectText(item.project.namespace);
  return (
    ns === needle ||
    normalizeProjectText(item.project.label) === needle ||
    ns.includes(needle)
  );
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

  // agent: (partition state vs harness; AND across dimensions, OR within each).
  // Decided decisions originate from typed human user_words rows and never have
  // an agent actor, so agent: filters can evaluate immediately before DO reads.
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

  // project: (positive OR, negative NOR) — case-insensitive on full namespace or basename
  if (filters.project.length > 0) {
    if (!filters.project.some((p) => matchesProject(item, p))) return false;
  }
  for (const p of filters.notProject) {
    if (matchesProject(item, p)) return false;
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

function compareAsc(a: InboxSearchItem, b: InboxSearchItem): number {
  if (a.createdAt !== b.createdAt) {
    return a.createdAt.localeCompare(b.createdAt);
  }
  return a.id.localeCompare(b.id);
}

function compareUnreadFirst(a: InboxSearchItem, b: InboxSearchItem): number {
  const aUnread = a.readAt === null ? 0 : 1;
  const bUnread = b.readAt === null ? 0 : 1;
  if (aUnread !== bUnread) return aUnread - bUnread;
  return compareDesc(a, b);
}

function comparePriority(a: InboxSearchItem, b: InboxSearchItem): number {
  const ur = urgencyRank(a.urgency) - urgencyRank(b.urgency);
  if (ur !== 0) return ur;
  return compareDesc(a, b);
}

/**
 * Predicts the EXACT subset of guaranteed-surviving (non-`decision_decided`)
 * items that can land in `[offset, offset + limit)` under `group=page` across
 * ANY subset of Phase-1 decided decisions surviving or dropping.
 *
 * Dropping a Phase-1 decision in group A can lower A's head timestamp and
 * demote all of A behind group B, pulling B onto an earlier page even when A
 * is much larger than `limit`. Conversely, a group with leading decisions
 * ahead of another group B contributes either `0` items before B (if all its
 * leading decisions drop) or `[baseSize + 1, fullSize]` items (if at least one
 * survives) — leaving an unreachable gap in `[1, baseSize]`. For each group `g`
 * and each possible head-rank state `k` of `g`, a boolean subset-sum DP over
 * other groups `o !== g` computes the exact reachable start indices `S` in
 * `[0, min(offset + limit, sorted.length))` so `rawThreadCache` has zero false
 * negatives and zero false positives.
 */
function predictPageGroupedPhase2Candidates(
  sorted: readonly CandidateItem[],
  offset: number,
  limit: number,
): CandidateItem[] {
  const n = sorted.length;
  const pageEnd = offset + limit;
  if (n === 0 || limit <= 0 || offset < 0 || offset >= n) return [];

  type GroupInfo = {
    fullSize: number;
    baseSize: number;
    fullHeadRank: number;
    baseHeadRank: number;
    leadingDecidedRanks: number[];
    survivors: { candidate: CandidateItem; fullPos: number }[];
  };

  const groups = new Map<string, GroupInfo>();
  for (let rank = 0; rank < n; rank++) {
    const c = sorted[rank] as CandidateItem;
    const key = c.item.artifact?.id ?? "general";
    let g = groups.get(key);
    if (!g) {
      g = {
        fullSize: 0,
        baseSize: 0,
        fullHeadRank: rank,
        baseHeadRank: Number.POSITIVE_INFINITY,
        leadingDecidedRanks: [],
        survivors: [],
      };
      groups.set(key, g);
    }
    const fullPos = g.fullSize;
    g.fullSize += 1;
    if (c.item.decision?.status === "decided") {
      if (g.baseSize === 0) g.leadingDecidedRanks.push(rank);
    } else {
      if (g.baseSize === 0) g.baseHeadRank = rank;
      g.baseSize += 1;
      g.survivors.push({ candidate: c, fullPos });
    }
  }

  // `groupList` is sorted by `fullHeadRank` ascending (Map insertion order).
  const groupList = [...groups.values()];
  const baseWeight = new Int32Array(n);
  const fullWeight = new Int32Array(n);
  for (const g of groupList) {
    fullWeight[g.fullHeadRank] = g.fullSize;
    if (g.baseSize > 0) {
      baseWeight[g.baseHeadRank] = g.baseSize;
    }
  }
  const basePrefix = new Int32Array(n + 1);
  const fullPrefix = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    basePrefix[i + 1] = (basePrefix[i] ?? 0) + (baseWeight[i] ?? 0);
    fullPrefix[i + 1] = (fullPrefix[i] ?? 0) + (fullWeight[i] ?? 0);
  }

  const maxReach = Math.min(pageEnd, n);
  let dp = new Uint8Array(maxReach);
  let nextDp = new Uint8Array(maxReach);
  const pref = new Int32Array(maxReach + 1);

  const reachable: CandidateItem[] = [];
  for (const g of groupList) {
    if (g.baseSize === 0) continue;

    const leadingCount = g.leadingDecidedRanks.length;
    const reached = new Uint8Array(g.survivors.length);
    let remaining = g.survivors.length;
    const lastFullPos = g.survivors[g.survivors.length - 1]?.fullPos ?? 0;

    // Enumerate g's exact possible head-rank states:
    //   j < leadingCount: leadingDecidedRanks[0..j-1] drop, leadingDecidedRanks[j] survives (head = k)
    //   j === leadingCount: all leading decisions drop (head = baseHeadRank)
    for (let j = 0; j <= leadingCount && remaining > 0; j++) {
      const k =
        j < leadingCount
          ? (g.leadingDecidedRanks[j] as number)
          : g.baseHeadRank;
      const minLocalFirst = j < leadingCount ? 1 : 0;
      const maxLocalLast = lastFullPos - j;

      // Fast bounds check before running exact DP for state k.
      const minOther = basePrefix[k] ?? 0;
      if (minOther + minLocalFirst >= pageEnd) continue;
      if (offset > 0) {
        const maxOther =
          (fullPrefix[k] ?? 0) - (g.fullHeadRank < k ? g.fullSize : 0);
        if (maxOther + maxLocalLast < offset) continue;
      }

      // Compute exact set of reachable item-count sums S in [0, maxReach)
      // contributed by all other groups o !== g ahead of group g's head rank k.
      dp.fill(0);
      dp[0] = 1;
      let anyReachable = true;

      for (const o of groupList) {
        if (o.fullHeadRank >= k) break;
        if (o === g) continue;

        let allowZero: boolean;
        let minC: number;
        const maxC = o.fullSize;
        if (o.baseHeadRank < k) {
          // o has a guaranteed survivor before k, so o MUST land before g.
          allowZero = false;
          minC = o.baseSize;
        } else {
          // o has leading decision(s) before k, while any guaranteed survivors
          // are after k: dropping all leading decisions before k moves o after
          // g (0 items before g); keeping >= 1 keeps o before g ([baseSize+1, fullSize]).
          allowZero = true;
          minC = o.baseSize + 1;
        }

        pref[0] = 0;
        for (let s = 0; s < maxReach; s++) {
          pref[s + 1] = (pref[s] ?? 0) + (dp[s] ?? 0);
        }

        let nextAny = false;
        for (let s = 0; s < maxReach; s++) {
          const b = s - minC;
          const a = s - maxC > 0 ? s - maxC : 0;
          const fromRange = b >= 0 && (pref[b + 1] ?? 0) > (pref[a] ?? 0);
          const ok = (allowZero && dp[s] === 1) || fromRange;
          nextDp[s] = ok ? 1 : 0;
          if (ok) nextAny = true;
        }

        const tmp = dp;
        dp = nextDp;
        nextDp = tmp;
        if (!nextAny) {
          anyReachable = false;
          break;
        }
      }

      if (!anyReachable) continue;

      pref[0] = 0;
      for (let s = 0; s < maxReach; s++) {
        pref[s + 1] = (pref[s] ?? 0) + (dp[s] ?? 0);
      }

      for (let p = 0; p < g.survivors.length; p++) {
        if (reached[p] === 1) continue;
        const entry = g.survivors[p] as {
          candidate: CandidateItem;
          fullPos: number;
        };
        const minLocal = j < leadingCount ? p + 1 : p;
        const maxLocal = entry.fullPos - j;
        const lo = Math.max(0, offset - maxLocal);
        const hi = Math.min(maxReach - 1, pageEnd - 1 - minLocal);
        if (lo <= hi && (pref[hi + 1] ?? 0) > (pref[lo] ?? 0)) {
          reached[p] = 1;
          remaining -= 1;
        }
      }
    }

    for (let p = 0; p < g.survivors.length; p++) {
      if (reached[p] === 1) {
        reachable.push(
          (g.survivors[p] as { candidate: CandidateItem }).candidate,
        );
      }
    }
  }

  return reachable;
}

/** The query asks for read updates too: is:read, is:done or -is:unread (#4389). */
function asksForReadUpdates(parsed: ReturnType<typeof parseInboxQuery>) {
  return (
    parsed.filters.is.some((v) => v === "read" || v === "done") ||
    parsed.filters.notIs.includes("unread")
  );
}

/**
 * ACL-scoped GitHub-style inbox search (#4145 Slice 1).
 * Supports Q1 qualifiers, Q2 `group=date|page` & 25/page pagination, and Q4
 * `splitLiveAway` surfacing live-agent & recent asks above away/stale (>7d) asks.
 */
export async function searchInbox(
  env: Env,
  caller: MeCaller,
  query: Omit<InboxSearchQuery, "sort"> & { sort?: InboxSearchSort },
  opts: SearchOpts = {},
  nowMs = Date.now(),
): Promise<InboxSearchResponse> {
  const parsed = parseInboxQuery(query.q);
  const foldersEnabled =
    opts.foldersEnabled ?? (await isFoldersEnabled(env, caller));
  const outsider = isOutsiderViewer(caller);
  const unreadUpdatesOnly =
    query.scope === "updates" && !asksForReadUpdates(parsed);
  const preFiltered = await gatherInboxCandidates(
    env,
    caller,
    query.scope,
    {
      ...opts,
      unreadUpdatesOnly,
      includeSnoozed: parsed.filters.is.includes("snoozed"),
    },
    nowMs,
    foldersEnabled,
    outsider,
    (batch) =>
      batch.filter((c) =>
        // Only a member's projected decision is complete before hydration.
        !outsider && !c.legacy && c.item.decision?.status === "decided"
          ? matchesInboxQuery(c, parsed, nowMs)
          : matchesInboxStructuralFilters(c, parsed, nowMs, {
              deferDecisionDoFields: true,
            }),
      ),
    parsed,
  );

  const hasTextFilters =
    parsed.filters.text.length > 0 || parsed.filters.notText.length > 0;

  // Pre-compute the exact multi-phase `(artifactId:threadId) -> Set<commentId>`
  // map for outsider searches so `rawThreadCache` retains ONLY the pruned
  // comment IDs needed by Phase 2 (never unrelated replies, never replies
  // provably past the requested page on non-text searches, and never caching
  // single-phase or 1-comment threads).
  let retainCommentIdsByThread: Map<string, Set<string>> | undefined;
  if (outsider) {
    const phase1Threads = new Set<string>();
    let survivingDecisionCount = 0;
    for (const c of preFiltered) {
      if (
        c.item.decision?.status === "decided" &&
        c.item.artifact &&
        c.item.decision.threadId &&
        c.item.decision.commentId
      ) {
        phase1Threads.add(`${c.item.artifact.id}:${c.item.decision.threadId}`);
        survivingDecisionCount += 1;
      }
    }
    if (phase1Threads.size > 0) {
      let phase2Candidates: readonly CandidateItem[];
      if (hasTextFilters) {
        phase2Candidates = preFiltered;
      } else {
        const sorted = [...preFiltered].sort((a, b) =>
          compareDesc(a.item, b.item),
        );
        const offset = (query.page - 1) * query.limit;
        if (query.group === "page") {
          phase2Candidates = predictPageGroupedPhase2Candidates(
            sorted,
            offset,
            query.limit,
          );
        } else {
          const windowEnd = offset + query.limit + survivingDecisionCount;
          phase2Candidates = sorted.slice(offset, windowEnd);
        }
      }

      const retain = new Map<string, Set<string>>();
      const addRetain = (
        artifactId: string,
        threadId: string | null | undefined,
        commentId: string | null | undefined,
      ) => {
        if (!threadId || !commentId) return;
        const threadKey = `${artifactId}:${threadId}`;
        if (!phase1Threads.has(threadKey)) return;
        let set = retain.get(threadKey);
        if (!set) {
          set = new Set();
          retain.set(threadKey, set);
        }
        set.add(commentId);
      };
      for (const c of preFiltered) {
        if (
          c.item.decision?.status === "decided" &&
          c.item.artifact &&
          c.item.decision.threadId &&
          c.item.decision.commentId
        ) {
          addRetain(
            c.item.artifact.id,
            c.item.decision.threadId,
            c.item.decision.commentId,
          );
        }
      }
      for (const c of phase2Candidates) {
        const t = c.outsiderTarget;
        if (!t) continue;
        addRetain(t.artifactId, t.threadId, t.commentId);
      }
      for (const [k, ids] of retain) {
        if (ids.size <= 1) retain.delete(k);
      }
      if (retain.size > 0) {
        retainCommentIdsByThread = retain;
      }
    }
  }

  const loader = new RequestThreadLoader(
    env,
    caller,
    outsider,
    retainCommentIdsByThread,
  );

  try {
    const sortMode: InboxSearchSort = query.sort ?? "newest";
    const itemComparator = (sort: InboxSearchSort) => {
      switch (sort) {
        case "oldest":
          return compareAsc;
        case "priority":
          return comparePriority;
        case "unread":
          return compareUnreadFirst;
        default:
          return compareDesc;
      }
    };
    const cmp = itemComparator(sortMode);

    // 2. Hydrate surviving decision_decided candidates ONCE via batched bounded-
    //    parallel listThread to drop withdrawn/replaced/non-typed/denied asks and
    //    restore decision.changed, actor, decidedByMe, and guest-masked text.
    //
    // #4418 optimization: for scope=decisions without text/deferred filters,
    // pre-sort using the requested sort comparator and hydrate ONLY the page
    // window (plus a small buffer for drops, or 1 item for limit=1 count probes)
    // so we never DO-read the entire historical decision corpus. Track
    // unhydratedTail so `total` and `hasMore` stay accurate.
    let hydrateInput: readonly CandidateItem[];
    let unhydratedTail = 0;
    const hasDeferredFilters =
      parsed.filters.is.includes("changed") ||
      parsed.filters.notIs.includes("changed") ||
      parsed.filters.from.length > 0 ||
      parsed.filters.notFrom.length > 0;
    if (
      query.scope === "decisions" &&
      !hasTextFilters &&
      !hasDeferredFilters &&
      query.group !== "page"
    ) {
      const sorted = [...preFiltered].sort((a, b) => cmp(a.item, b.item));
      const offset = (query.page - 1) * query.limit;
      const isCountProbe = query.page === 1 && query.limit === 1;
      const windowEnd = isCountProbe
        ? 1
        : offset + query.limit + Math.max(query.limit, 20);
      hydrateInput = sorted.slice(0, windowEnd);
      unhydratedTail = Math.max(0, sorted.length - hydrateInput.length);
    } else {
      hydrateInput = preFiltered;
    }
    const withHydratedDecisions = await hydrateDecidedDecisions(
      loader,
      caller,
      outsider,
      hydrateInput,
    );
    opts.onThreadLoader?.("after_phase1", loader);

    // 3. Evaluate complete structural filters now that decision DO fields are set.
    let structurallyMatched = withHydratedDecisions.filter((c) =>
      matchesInboxStructuralFilters(c, parsed, nowMs),
    );

    // #4389: Updates tab defaults to unread-only unless the user explicitly
    // asks for read/done items via is:read, is:done, or -is:unread.
    // The rows are already unread-only (loaded so); this keeps the rule for
    // decision rows and any future source.
    if (unreadUpdatesOnly) {
      structurallyMatched = structurallyMatched.filter(
        (c) => c.item.kind === "machine_update" || c.item.readAt === null,
      );
    }

    let matchedCandidates: CandidateItem[];
    if (outsider && hasTextFilters) {
      // Hydrate only remaining unhydrated outsider candidates (updates,
      // needs_you, decision_open) before free-text matching, reusing `loader`.
      try {
        const hydrated = await hydrateOutsiderCandidates(
          loader,
          structurallyMatched,
        );
        matchedCandidates = hydrated.filter((c) =>
          matchesInboxTextFilters(c, parsed),
        );
      } finally {
        loader.clearRawThreadCache();
      }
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
        return cmp(a.item, b.item);
      });
    } else {
      matchedCandidates.sort((a, b) => cmp(a.item, b.item));
    }

    const total = matchedCandidates.length + unhydratedTail;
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
        try {
          pageCandidates = await hydrateOutsiderCandidates(
            loader,
            pageCandidates,
          );
        } finally {
          loader.clearRawThreadCache();
        }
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
        try {
          pageCandidates = await hydrateOutsiderCandidates(
            loader,
            pageCandidates,
          );
        } finally {
          loader.clearRawThreadCache();
        }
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
      sort: sortMode,
      parsed,
      ...(splitMeta ? { splitLiveAway: splitMeta } : {}),
    };
  } finally {
    loader.clearRawThreadCache();
    opts.onThreadLoader?.("after_phase2", loader);
  }
}

function actorLabelOf(item: InboxSearchItem): string | null {
  if (item.actor) return item.actor.role?.name ?? item.actor.name;
  if (item.role) return item.role.name;
  return null;
}

/**
 * Pre-filters `kind=from` facet candidates by `needle` before decision DO
 * hydration using ONLY D1 human participant hints (`user_words` voters/deciders
 * and `artifact_asks` user addressees — ZERO BusHub DO reads). Because
 * `user_words` only indexes typed human decisions (`isTyped(by)` in
 * `user-word-projection.ts`, enforced again in `hydrateDecidedDecisions`),
 * surviving `decision_decided` items always have a typed human `user` actor
 * (never a linked or unlinked agent). Each candidate decision is matched
 * strictly against its own D1 participant rows so unmatched queries and agent
 * searches make ZERO `commentsGet` and ZERO `busView` DO reads.
 */
async function filterFromFacetCandidates(
  env: Env,
  caller: MeCaller,
  outsider: boolean,
  rawCandidates: readonly CandidateItem[],
  needle: string,
  opts: SearchOpts,
): Promise<CandidateItem[]> {
  const kept: CandidateItem[] = [];
  const uncheckedDecisions: CandidateItem[] = [];

  for (const c of rawCandidates) {
    const label = actorLabelOf(c.item);
    const matchesCurrent = label?.toLowerCase().includes(needle) ?? false;
    if (c.item.decision?.status !== "decided") {
      if (matchesCurrent) kept.push(c);
    } else if (matchesCurrent) {
      kept.push(c);
    } else {
      uncheckedDecisions.push(c);
    }
  }

  if (uncheckedDecisions.length === 0) return kept;

  const hints = await readInboxDecisionActors(
    env,
    caller,
    uncheckedDecisions.map((c) => c.item.decision?.commentId ?? ""),
    opts,
  );

  const memberFallbackMatch = "member".includes(needle);

  for (const c of uncheckedDecisions) {
    const artifactId = c.item.artifact?.id;
    const commentId = c.item.decision?.commentId;
    if (!artifactId || !commentId) continue;
    const hint = hints.get(`${artifactId}:${commentId}`);
    if (!hint) continue;

    let mayMatch = false;
    if (hint.hasUnknownUser && memberFallbackMatch) {
      mayMatch = true;
    } else {
      for (const u of hint.users) {
        const eff = shownEffectiveName(u);
        const display =
          !outsider && u.invited && eff === u.email
            ? u.email
            : shownName({ name: eff, email: u.email });
        if (display.toLowerCase().includes(needle)) {
          mayMatch = true;
          break;
        }
      }
    }

    if (mayMatch) kept.push(c);
  }

  return kept;
}

/**
 * ACL-scoped inbox facets autocomplete (#4145 Slice 1).
 * Returns top 10 matches with live item counts, derived strictly from the
 * caller's own ACL-filtered inbox items (never leaking private page, folder,
 * or actor names across users or spaces). Updates, needs_you, and open asks
 * make ZERO DO reads; surviving decided decisions are hydrated via targeted
 * single-comment bounded-parallel `listThread` so withdrawn/replaced decisions
 * never inflate counts and actor facets accurately attribute `ask.answer.by`,
 * while unmatched `page`, `folder`, and `from` queries make ZERO DO reads.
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
  const needle = query.q.trim().toLowerCase();

  const indexedIds = new Set<string>();
  const preFiltered = await gatherInboxCandidates(
    env,
    caller,
    query.scope,
    opts,
    nowMs,
    foldersEnabled,
    outsider,
    (rawCandidates) => {
      if (query.kind === "page") {
        for (const { item } of rawCandidates) {
          if (item.artifact) indexedIds.add(item.artifact.id);
        }
      }
      // Pre-filter by `needle` BEFORE DO decision hydration for all facet kinds
      // (page, folder, and from) so unmatched facet queries make ZERO DO reads.
      if (needle && query.kind === "page") {
        return rawCandidates.filter(
          ({ item }) =>
            item.artifact !== null &&
            (item.artifact.title.toLowerCase().includes(needle) ||
              item.artifact.id.toLowerCase().includes(needle)),
        );
      } else if (needle && query.kind === "folder") {
        return rawCandidates.filter(({ item }) => {
          if (!item.folder) {
            return "no folder".includes(needle) || "none".includes(needle);
          }
          return (
            item.folder.name.toLowerCase().includes(needle) ||
            item.folder.id.toLowerCase().includes(needle)
          );
        });
      } else if (needle && query.kind === "project") {
        const projectNeedle = normalizeProjectText(needle);
        return rawCandidates.filter(
          ({ item }) =>
            item.project !== null &&
            (normalizeProjectText(item.project.label).includes(projectNeedle) ||
              normalizeProjectText(item.project.namespace).includes(
                projectNeedle,
              )),
        );
      } else if (needle && query.kind === "from") {
        return filterFromFacetCandidates(
          env,
          caller,
          outsider,
          rawCandidates,
          needle,
          opts,
        );
      } else {
        return rawCandidates;
      }
    },
  );

  const loader = new RequestThreadLoader(env, caller, outsider);
  const candidates = await hydrateDecidedDecisions(
    loader,
    caller,
    outsider,
    preFiltered,
  );
  const counts = new Map<string, InboxFacetItem>();

  let indexed: number | undefined;
  if (query.kind === "page") {
    // #4358: how many pages the scope holds before the needle narrows it, so
    // the Decisions `page:` autocomplete can say how much it searched.
    indexed = indexedIds.size;
    for (const { item } of candidates) {
      if (!item.artifact) continue;
      const key = item.artifact.id;
      const cur = counts.get(key);
      if (cur) {
        cur.count += 1;
        if (cur.latestAt === undefined || item.createdAt > cur.latestAt) {
          cur.latestAt = item.createdAt;
        }
        if (cur.folder == null && item.folder) cur.folder = item.folder.name;
      } else {
        counts.set(key, {
          value: item.artifact.title,
          label: item.artifact.title,
          id: item.artifact.id,
          count: 1,
          folder: item.folder?.name ?? null,
          latestAt: item.createdAt,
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
  } else if (query.kind === "project") {
    for (const { item } of candidates) {
      if (!item.project) continue;
      const key = item.project.namespace;
      const cur = counts.get(key);
      if (cur) cur.count += 1;
      else {
        counts.set(key, {
          value: item.project.label,
          label: item.project.label,
          id: item.project.namespace,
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
      if (query.kind === "project") {
        const pn = normalizeProjectText(needle);
        return (
          normalizeProjectText(f.label).includes(pn) ||
          normalizeProjectText(f.id ?? "").includes(pn)
        );
      }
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
    ...(indexed !== undefined ? { indexed } : {}),
  };
}
