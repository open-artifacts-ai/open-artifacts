import {
  ANON_ID_HEADER,
  type ArtifactAgent,
  ArtifactAgentSchema,
  COMMENT_BODY_MAX,
  COMMENT_REACTION_ACTORS_CAP,
  COMMENT_STATUS_CHANGED_HEADER,
  type Comment,
  type CommentAsk,
  type CommentList,
  CommentListSchema,
  type CommentReaction,
  type CommentReactionEmoji,
  CommentSchema,
  type CommentThread,
  CommentThreadSchema,
  type DecisionsList,
  deletedComment,
  MENTIONS_MAX,
  type Me,
  type NewThreadBody,
  type PageAgent,
  R,
  type ReplyBody,
  type ThreadAgent,
  type ToggleReactionResult,
  ToggleReactionResultSchema,
} from "@oa/shared";
import {
  type MutationFilters,
  matchMutation,
  type QueryClient,
  queryOptions,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { z } from "zod";
import { decisionsKey } from "../decisions/api";
import { inboxKey } from "../foryou/api";
import {
  isAnonToken,
  loadAnonToken,
  saveAnonToken,
  withMintLock,
} from "../viewer/anonId";
import { ownWordsRefusal } from "../viewer/comments/ownWords";
import {
  bindTentativeNoteSubmitSeq,
  bindTentativeSubmitScroll,
  clearSubmitScroll,
  dropNoteSubmitSeq,
  dropPendingActivitySeq,
  isSending,
  reconcileSubmitScroll,
  recordNoteSubmitSeq,
  recordPendingActivitySeq,
  recordSubmitScroll,
  tmpId,
  transferNoteSubmitSeq,
} from "../viewer/comments/tempId";
import {
  type AnswerAskVars,
  type AskOverlayBaselines,
  applyAskAnswer,
  applyAskPatch,
  captureAskPatch,
  deletePendingAskOverlay,
  makeAskKey,
  overlayPendingAsksOnComments,
  patchDecisionFromAsk,
  setPendingAskOverlay,
  slotFallbackBaselineId,
} from "./askOptimistic";
import {
  ASK_SLOTS_KEY,
  forEachAskSlotInCaches,
  invalidateAskSlots,
  mapAskSlotCaches,
} from "./askSlots";
import { ApiClientError, api, type RequestExtra } from "./client";
import {
  billingContext,
  cappedCopy,
  type ErrorContext,
  errorCopy,
} from "./errorCopy";
import { beginTriage } from "./inbox-optimistic";
import { inboxSearchKeys } from "./inbox-search";
import { qk } from "./queries";

export const commentsKey = (id: string) => ["comments", id] as const;

/**
 * Guests (signed out) carry the per-artifact anon token in ANON_ID_HEADER, as
 * the bridge does for runtime calls, and store one the server returns. No
 * cookie. Only creating a thread or a reply mints (a GET or a status change never does: with no
 * token it just reads as a guest), and a mint with no token yet runs inside
 * the browser-wide mint lock, so tabs opened at once share one token.
 */
export async function withAnon<T>(
  guest: boolean,
  mints: boolean,
  go: (x?: RequestExtra) => Promise<T>,
): Promise<T> {
  if (!guest) return go();
  const send = (token: string | null) =>
    go({
      ...(token ? { headers: { [ANON_ID_HEADER]: token } } : {}),
      onResponse: (res) => {
        const t = res.headers.get(ANON_ID_HEADER);
        if (isAnonToken(t)) saveAnonToken(t);
      },
    });
  if (!mints || loadAnonToken()) return send(loadAnonToken());
  return withMintLock(() => send(loadAnonToken()));
}

/**
 * Posts that are on screen before the server has answered. They live beside the
 * query cache, not in it: a refetch (a live event, a focus) that lands while the
 * write is in flight replaces the cache and would drop a cached temp comment,
 * but never touches this list. `useThreads` lays them over the cache, and drops
 * one as soon as the list carries the real comment (matched below), so a refetch
 * that lands first never shows it twice.
 */
type Pending = {
  tmp: string;
  /** The thread replied to; null for a new thread. */
  thread: string | null;
  comment: Comment;
  /** For a new thread: the temp thread that holds the comment. */
  tmpThread?: CommentThread;
  /** False when the pending thread used a synthesized default version (server stamps currentVersion). */
  explicitVersion?: boolean;
  /** Comment and thread ids the list had when the post began. */
  known: ReadonlySet<string>;
};
const NO_PENDING: readonly Pending[] = [];
const pendingByArtifact = new Map<string, readonly Pending[]>();
const pendingListeners = new Set<() => void>();
/** #3376 part 2: transient server notices keyed by comment id so they survive the post-submit refetch. */
const noticesByComment = new Map<string, string>();
const noticeListeners = new Set<() => void>();
const recordNotice = (id: string, notice: string) => {
  noticesByComment.set(id, notice);
  for (const l of noticeListeners) l();
};
export const useCommentNotice = (id: string): string | undefined =>
  useSyncExternalStore(
    (l) => {
      noticeListeners.add(l);
      return () => void noticeListeners.delete(l);
    },
    () => noticesByComment.get(id),
    () => undefined,
  );
const setPending = (
  id: string,
  f: (cur: readonly Pending[]) => readonly Pending[],
) => {
  const next = f(pendingByArtifact.get(id) ?? NO_PENDING);
  if (next.length) pendingByArtifact.set(id, next);
  else pendingByArtifact.delete(id);
  for (const l of pendingListeners) l();
};
const usePending = (id: string) =>
  useSyncExternalStore(
    (l) => {
      pendingListeners.add(l);
      return () => void pendingListeners.delete(l);
    },
    () => pendingByArtifact.get(id) ?? NO_PENDING,
    () => NO_PENDING,
  );

export { isSending };

/** Key-order-independent structural equality ignoring keys with value `undefined`. */
function canonicalEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, idx) => canonicalEqual(item, b[idx]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao).filter((k) => ao[k] !== undefined);
  const bKeys = Object.keys(bo).filter((k) => bo[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (k) => Object.hasOwn(bo, k) && canonicalEqual(ao[k], bo[k]),
  );
}

/**
 * True when a settled server thread's anchor matches an optimistic pending
 * thread's anchor (packages/shared/src/anchor.ts), accounting for server
 * normalizations (omitted version defaulted to currentVersion, server-stamped
 * pin contentHash, and server-stripped HTML text block hints).
 */
function sameAnchor(
  serverAnchor: CommentThread["anchor"],
  pendingAnchor: CommentThread["anchor"],
  explicitVersion: boolean,
): boolean {
  if (serverAnchor.kind !== pendingAnchor.kind) return false;
  if (serverAnchor.kind === "note" && pendingAnchor.kind === "note") {
    return (
      serverAnchor.suggestionId === pendingAnchor.suggestionId &&
      serverAnchor.slideId === pendingAnchor.slideId &&
      serverAnchor.elementId === pendingAnchor.elementId &&
      canonicalEqual(
        serverAnchor.slideEdit ?? null,
        pendingAnchor.slideEdit ?? null,
      )
    );
  }
  if (serverAnchor.kind === "text" && pendingAnchor.kind === "text") {
    if (explicitVersion && serverAnchor.version !== pendingAnchor.version) {
      return false;
    }
    // HTML text anchors have `block` stripped on the server (services/comments.ts:501-514).
    const blockOk =
      serverAnchor.block === undefined
        ? true
        : canonicalEqual(serverAnchor.block, pendingAnchor.block);
    return (
      serverAnchor.exact === pendingAnchor.exact &&
      serverAnchor.prefix === pendingAnchor.prefix &&
      serverAnchor.suffix === pendingAnchor.suffix &&
      serverAnchor.blockId === pendingAnchor.blockId &&
      serverAnchor.elementId === pendingAnchor.elementId &&
      blockOk &&
      canonicalEqual(serverAnchor.yjs ?? null, pendingAnchor.yjs ?? null)
    );
  }
  if (serverAnchor.kind === "pin" && pendingAnchor.kind === "pin") {
    if (explicitVersion && serverAnchor.version !== pendingAnchor.version) {
      return false;
    }
    // If both sides carry a non-empty contentHash, require exact match; if the
    // pending pin omitted it ("" or null), accept the server-stamped hash.
    const pendingHash = pendingAnchor.contentHash;
    const serverHash = serverAnchor.contentHash;
    const hashOk =
      pendingHash && serverHash ? pendingHash === serverHash : true;
    return (
      serverAnchor.page === pendingAnchor.page &&
      serverAnchor.artboardId === pendingAnchor.artboardId &&
      serverAnchor.x === pendingAnchor.x &&
      serverAnchor.y === pendingAnchor.y &&
      hashOk
    );
  }
  if (serverAnchor.kind === "element" && pendingAnchor.kind === "element") {
    if (explicitVersion && serverAnchor.version !== pendingAnchor.version) {
      return false;
    }
    return (
      serverAnchor.path === pendingAnchor.path &&
      serverAnchor.label === pendingAnchor.label &&
      serverAnchor.heading === pendingAnchor.heading &&
      serverAnchor.x === pendingAnchor.x &&
      serverAnchor.y === pendingAnchor.y
    );
  }
  return false;
}

/** The list with each pending post laid over it, minus the ones the list already carries. */
export function overlayPending(
  data: CommentList,
  pending: readonly Pending[],
): CommentList {
  if (!pending.length) return data;
  let threads = data.threads;
  let opened = 0;
  // A real comment answers one pending post only, so two posts with the same text stay two.
  const claimed = new Set<string>();
  const landed = (c: Comment, p: Pending) =>
    !p.known.has(c.id) &&
    !claimed.has(c.id) &&
    c.author.me &&
    c.body === p.comment.body;
  // Process newest pending posts first when matching new threads so an
  // intermediate pre-POST SSE refetch carrying the newer confirmed note binds
  // to the newer pending entry's tentative sequence without jumping behind an
  // older still-pending note.
  const unmatchedNotes: CommentThread[] = [];
  const unmatchedOther: CommentThread[] = [];
  for (let i = pending.length - 1; i >= 0; i--) {
    const p = pending[i];
    if (!p || p.thread !== null) continue;
    const explicitVersion = p.explicitVersion !== false;
    const hit = threads.find((t) => {
      const first = t.comments[0];
      return (
        !isSending(t.id) &&
        !p.known.has(t.id) &&
        (!p.tmpThread ||
          ((!explicitVersion || t.version === p.tmpThread.version) &&
            sameAnchor(t.anchor, p.tmpThread.anchor, explicitVersion))) &&
        first &&
        landed(first, p)
      );
    });
    if (hit?.comments[0]) {
      claimed.add(hit.comments[0].id);
      if (p.tmpThread?.anchor.kind === "note") {
        bindTentativeNoteSubmitSeq(p.tmpThread.id, hit.id);
      }
      if (p.tmpThread) {
        bindTentativeSubmitScroll(p.tmpThread.id, {
          threadId: hit.id,
          commentId: hit.comments[0].id,
        });
      }
      continue;
    }
    if (p.tmpThread) {
      if (p.tmpThread.anchor.kind === "note") unmatchedNotes.push(p.tmpThread);
      else unmatchedOther.push(p.tmpThread);
      opened++;
    }
  }
  if (unmatchedNotes.length || unmatchedOther.length) {
    threads = [...unmatchedNotes, ...threads, ...unmatchedOther];
  }
  for (const p of pending) {
    if (p.thread === null) continue;
    const t = threads.find((x) => x.id === p.thread);
    if (!t) continue;
    const hit = t.comments.find((c) => landed(c, p));
    if (hit) {
      claimed.add(hit.id);
      bindTentativeSubmitScroll(p.comment.id, {
        threadId: p.thread,
        commentId: hit.id,
      });
      continue;
    }
    threads = threads.map((x) =>
      x === t ? { ...x, comments: [...x.comments, p.comment] } : x,
    );
  }
  return threads === data.threads
    ? data
    : { ...data, threads, open: data.open + opened };
}

/** A server without comments, or comments off: asked once, never again. */
export const commentsUnavailable = (e: unknown): boolean =>
  e instanceof ApiClientError &&
  (e.status === 404 || e.code === "comments_off");

export const threadsQuery = (qc: QueryClient, id: string, guest = false) =>
  queryOptions({
    queryKey: commentsKey(id),
    // A server without comments, or comments off: no retry, the shell hides them.
    retry: (n, e) => !commentsUnavailable(e) && n < 2,
    queryFn: async ({ signal }) => {
      const data = await withAnon(guest, false, (x) =>
        api.get(`${R.comments(id)}?status=all`, CommentListSchema, signal, x),
      );
      return overlayPendingAsksOnComments(qc, id, data);
    },
  });

/** Every thread, open and resolved: the shell filters and counts. Posts still in flight are laid over the list. */
export const useThreads = (id: string, enabled: boolean, guest = false) => {
  const qc = useQueryClient();
  const q = useQuery({ ...threadsQuery(qc, id, guest), enabled });
  const pending = usePending(id);
  const reactions = useMutationState({
    filters: { mutationKey: reactionKey(id), status: "pending" },
    select: ({ state }) => state.context as PendingReaction | undefined,
  });
  const data = useMemo(() => {
    if (!q.data) return;
    let list = overlayPending(q.data, pending);
    for (const edit of reactions) {
      if (edit && !guest) list = overlayReaction(list, edit);
    }
    return list;
  }, [q.data, pending, reactions, guest]);
  return data === q.data ? q : { ...q, data };
};

const THREAD_INBOX_KINDS = new Set(["mention", "reply", "comment", "decision"]);

function matchesThreadInboxItem(
  item: { artifact?: { id: string } | null; kind: string; href: string },
  artifactId: string,
  threadId: string,
): boolean {
  if (item.artifact?.id !== artifactId) return false;
  if (!THREAD_INBOX_KINDS.has(item.kind)) return false;
  if (!item.href) return false;
  try {
    return (
      new URL(item.href, location.origin).searchParams.get("thread") ===
      threadId
    );
  } catch {
    return false;
  }
}

type TriageEdit = ReturnType<typeof beginTriage>;
type Snapshot = { prev: CommentList | undefined; triage?: TriageEdit };

/**
 * What an optimistic action changed, and how to put back only that: `apply`
 * edits the list, `undo` restores just the touched item from `prev` (the list
 * before this action). A failure never rewinds the whole list, so two quick
 * actions cannot undo each other.
 */
type Patch<V> = {
  mutationKey?: readonly string[];
  before?: (qc: QueryClient, v: V) => Promise<void>;
  apply: (list: CommentList, v: V, me: Comment["author"]) => CommentList;
  undo: (list: CommentList, v: V, prev: CommentList) => CommentList;
  triage?: (qc: QueryClient, v: V) => TriageEdit | undefined;
};

/**
 * Optimistic edits to the cached list (TanStack onMutate): `apply` shows the
 * result at once, an error puts the snapshot back, and the settle refetch makes
 * the server's record the truth. Used for predictable list edits; ask answers
 * use their own multi-cache optimistic mutation (`useAnswerAsk`) below.
 */
const useRefetching = <V, T>(
  id: string,
  guest: boolean,
  mints: boolean,
  fn: (v: V, x?: RequestExtra) => Promise<T>,
  patch?: Patch<V>,
) => {
  const qc = useQueryClient();
  return useMutation<T, ApiClientError, V, Snapshot | undefined>({
    mutationKey: patch?.mutationKey,
    mutationFn: (v: V) => withAnon(guest, mints, (x) => fn(v, x)),
    onMutate: patch
      ? async (v) => {
          if (patch.before) await patch.before(qc, v);
          // A fetch already on its way would overwrite the edit below.
          await qc.cancelQueries({ queryKey: commentsKey(id) });
          const prev = qc.getQueryData<CommentList>(commentsKey(id));
          if (prev)
            qc.setQueryData<CommentList>(
              commentsKey(id),
              patch.apply(prev, v, viewerAuthor(qc, guest)),
            );
          const triage = patch.triage?.(qc, v);
          return { prev, triage };
        }
      : undefined,
    onError: patch
      ? (_e, v, ctx) => {
          ctx?.triage?.reconcile();
          const prev = ctx?.prev;
          if (!prev) return;
          qc.setQueryData<CommentList>(commentsKey(id), (cur) =>
            cur ? patch.undo(cur, v, prev) : cur,
          );
        }
      : undefined,
    // Settled, not success: a 404 or 403 means the list is stale too.
    onSettled: (_data, _error, _v, ctx) => {
      if (ctx?.triage) {
        ctx.triage.finish();
        void invalidateAskSlots(qc);
        void qc.invalidateQueries({ queryKey: decisionsKey });
        return qc.invalidateQueries({ queryKey: commentsKey(id) });
      }
      return refreshComments(qc, id);
    },
  });
};

function refreshComments(qc: QueryClient, id: string) {
  // #2426 B / #3504: changes may update slots on this or other pages.
  void invalidateAskSlots(qc);
  // #3017 / #4358: refresh For you, Inbox and Decisions without a reload.
  void qc.invalidateQueries({ queryKey: inboxKey });
  void qc.invalidateQueries({ queryKey: decisionsKey });
  void qc.invalidateQueries({ queryKey: inboxSearchKeys.lists() });
  void qc.invalidateQueries({ queryKey: inboxSearchKeys.allFacets() });
  void qc.invalidateQueries({ queryKey: qk.me, exact: true });
  return qc.invalidateQueries({ queryKey: commentsKey(id) });
}

const mapThread = (
  list: CommentList,
  thread: string,
  f: (t: CommentThread) => CommentThread,
): CommentList => ({
  ...list,
  threads: list.threads.map((t) => (t.id === thread ? f(t) : t)),
});
const setStatus = (
  list: CommentList,
  thread: string,
  status: "open" | "resolved",
): CommentList =>
  mapThread(list, thread, (t) => ({
    ...t,
    status,
    // Who resolved it and when are the server's to say.
    ...(status === "open" ? { resolvedBy: null, resolvedAt: null } : {}),
  }));
/** `next` with the open count moved by what changed from `list`. */
const withOpen = (list: CommentList, next: CommentList): CommentList => ({
  ...next,
  open: list.open + countOpen(next.threads) - countOpen(list.threads),
});
const countOpen = (threads: readonly CommentThread[]) =>
  threads.filter((t) => t.status === "open").length;

/** The viewer as an author of a comment that has not reached the server. */
function viewerAuthor(qc: QueryClient, guest: boolean, guestName?: string) {
  const me = qc.getQueryData<Me>(qk.me);
  return guest || !me
    ? ({
        kind: "guest",
        name: guestName?.trim() || "You",
        me: true,
      } as const)
    : ({
        kind: "user",
        id: me.user.id,
        name: me.user.name ?? me.user.email,
        me: true,
      } as const);
}

/** The face fields a roster or page agent shows while a post is in flight. */
const pendingFace = (
  a: Pick<
    ArtifactAgent,
    "hosted" | "linked" | "product" | "appKind" | "animal" | "avatar"
  >,
) => ({
  ...(a.hosted ? { hosted: a.hosted } : {}),
  ...(a.linked !== undefined ? { linked: a.linked } : {}),
  ...(a.product ? { product: a.product } : {}),
  ...(a.appKind ? { appKind: a.appKind } : {}),
  ...(a.animal ? { animal: a.animal } : {}),
  ...(a.avatar ? { avatar: a.avatar } : {}),
});

/** The mentions a post carries, named from the @ picker's list, each "queued" so it reads "sending" (HELD_AFTER_MS). */
function pendingMentions(
  qc: QueryClient,
  id: string,
  keys: readonly { key: string }[] | undefined,
) {
  if (!keys?.length) return undefined;
  const agents = qc.getQueryData<ArtifactAgent[]>(["comment-agents", id]);
  return keys.map(({ key }) => {
    const a = agents?.find((x) => x.key === key);
    return {
      key,
      name: a?.name ?? key,
      ...(a?.owner ? { for: a.owner } : {}),
      ...(a ? pendingFace(a) : {}),
      delivery: "queued" as const,
    };
  });
}

function pendingComment(
  qc: QueryClient,
  id: string,
  guest: boolean,
  v: { body: string; guestName?: string; mentions?: { key: string }[] },
): Comment {
  const mentions = pendingMentions(qc, id, v.mentions);
  return {
    id: tmpId(),
    body: v.body,
    author: viewerAuthor(qc, guest, v.guestName),
    createdAt: new Date().toISOString(),
    editedAt: null,
    typed: true,
    // Nothing to edit or delete until the server has the comment.
    can: { edit: false, delete: false },
    ...(mentions ? { mentions } : {}),
  };
}

/** Put the server's comment in the cache and drop the pending one in one step, so nothing flickers. */
function landed(
  qc: QueryClient,
  id: string,
  p: Pending,
  server: Comment | CommentThread,
) {
  const first = "comments" in server ? server.comments[0] : server;
  if (first?.notice) recordNotice(first.id, first.notice);
  if (p.thread === null && p.tmpThread?.anchor.kind === "note") {
    transferNoteSubmitSeq(p.tmpThread.id, (server as CommentThread).id);
  }
  if (p.thread === null && p.tmpThread) {
    dropPendingActivitySeq(p.tmpThread.id);
    reconcileSubmitScroll(id, p.tmpThread.id, {
      threadId: (server as CommentThread).id,
      commentId: first?.id ?? null,
    });
  } else if (p.thread !== null) {
    dropPendingActivitySeq(p.comment.id);
    reconcileSubmitScroll(id, p.comment.id, {
      threadId: p.thread,
      commentId: (server as Comment).id,
    });
  }
  qc.setQueryData<CommentList>(commentsKey(id), (list) => {
    if (!list) return list;
    if (p.thread === null) {
      const t = server as CommentThread;
      if (list.threads.some((x) => x.id === t.id)) {
        // Return a fresh shallow copy when a note sequence was rebound after
        // an SSE/query refetch so consumers memoized on `threads` recompute.
        return t.anchor.kind === "note"
          ? { ...list, threads: [...list.threads] }
          : list;
      }
      return {
        ...list,
        threads:
          t.anchor.kind === "note"
            ? [t, ...list.threads]
            : [...list.threads, t],
        open: list.open + (t.status === "open" ? 1 : 0),
      };
    }
    const c = server as Comment;
    return mapThread(list, p.thread, (t) =>
      t.comments.some((x) => x.id === c.id)
        ? t
        : { ...t, comments: [...t.comments, c] },
    );
  });
  const settledIds =
    p.thread === null
      ? [(server as CommentThread).id, ...(first ? [first.id] : [])]
      : [(server as Comment).id];
  setPending(id, (cur) =>
    cur
      .filter((x) => x.tmp !== p.tmp)
      .map((x) => {
        const known = new Set(x.known);
        for (const sid of settledIds) known.add(sid);
        return { ...x, known };
      }),
  );
}

const knownIds = (list: CommentList | undefined) => {
  const s = new Set<string>();
  for (const t of list?.threads ?? []) {
    s.add(t.id);
    for (const c of t.comments) s.add(c.id);
  }
  return s;
};

type NewThreadVars = NewThreadBody & {
  /** The shown version's hash, for a pin's temp anchor. Not sent. */
  contentHash?: string | null;
  /**
   * #3610: the page agent the server will add (the composer's "Notifying"
   * chip). Not sent: the server adds it itself. The thread shows it, sending,
   * while the post is in flight, so a slow first delivery never reads as
   * "nobody notified".
   */
  pageAgent?: PageAgent | null;
};

/** #3610: the page agent on a thread that hasn't reached the server: a participant, and a mention being sent. */
const pendingPageAgent = (a: PageAgent) => {
  const face = {
    key: a.key,
    name: a.name,
    ...(a.me ? {} : { for: a.for }),
    ...pendingFace(a),
  };
  return {
    agent: { ...face, canRemove: false } satisfies ThreadAgent,
    mention: { ...face, delivery: "queued" as const },
  };
};

/**
 * Posting shows the comment at once (a pending post, see above) and takes it
 * back on any error. The caller restores the typed text.
 */
function usePost<
  V extends { body: string; guestName?: string; sharePeople?: string },
>(
  id: string,
  guest: boolean,
  mentionsOf: (v: V) => { key: string }[] | undefined,
  threadOf: (v: V) => string | null,
  tempThread: (v: V, c: Comment) => CommentThread | undefined,
  send: (v: V, x?: RequestExtra) => Promise<Comment | CommentThread>,
  hasExplicitVersion?: (v: V) => boolean,
) {
  const qc = useQueryClient();
  return useMutation<Comment | CommentThread, ApiClientError, V, Pending>({
    mutationFn: (v) => withAnon(guest, true, (x) => send(v, x)),
    onMutate: (v) => {
      const comment = pendingComment(qc, id, guest, {
        body: v.body,
        guestName: v.guestName,
        mentions: mentionsOf(v),
      });
      const tmpThread = tempThread(v, comment);
      if (tmpThread?.anchor.kind === "note") {
        recordNoteSubmitSeq(tmpThread.id, id);
      } else if (tmpThread) {
        recordPendingActivitySeq(tmpThread.id);
      }
      const targetThread = threadOf(v);
      if (tmpThread) {
        recordSubmitScroll({
          artifactId: id,
          kind: "thread",
          tmpId: tmpThread.id,
          threadId: tmpThread.id,
          commentId: comment.id,
          awaitingPosition:
            tmpThread.anchor.kind === "text" || tmpThread.anchor.kind === "pin",
          preferTop:
            tmpThread.anchor.kind === "note" && !tmpThread.anchor.suggestionId,
        });
      } else if (targetThread) {
        recordPendingActivitySeq(comment.id);
        recordSubmitScroll({
          artifactId: id,
          kind: "reply",
          tmpId: comment.id,
          threadId: targetThread,
          commentId: comment.id,
          awaitingPosition: false,
        });
      }
      const p: Pending = {
        tmp: comment.id,
        thread: targetThread,
        comment,
        tmpThread,
        ...(hasExplicitVersion
          ? { explicitVersion: hasExplicitVersion(v) }
          : {}),
        known: knownIds(qc.getQueryData<CommentList>(commentsKey(id))),
      };
      setPending(id, (cur) => [...cur, p]);
      return p;
    },
    onSuccess: (server, v, p) => {
      landed(qc, id, p, server);
      if (v.sharePeople) {
        void qc.invalidateQueries({ queryKey: qk.shares(id) });
        void qc.invalidateQueries({ queryKey: ["mention-candidates", id] });
      }
    },
    onError: (_e, _v, p) => {
      if (!p) return;
      if (p.tmpThread) dropNoteSubmitSeq(p.tmpThread.id);
      const pendingKey = p.tmpThread ? p.tmpThread.id : p.comment.id;
      dropPendingActivitySeq(pendingKey);
      clearSubmitScroll(id, { tmpId: pendingKey });
      setPending(id, (cur) => cur.filter((x) => x.tmp !== p.tmp));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: commentsKey(id) }),
  });
}

export const useCreateThread = (id: string, guest = false) =>
  usePost<NewThreadVars>(
    id,
    guest,
    (v) => v.mentions,
    () => null,
    (v, comment) => ({
      ...(v.pageAgent
        ? (() => {
            const p = pendingPageAgent(v.pageAgent);
            return {
              agents: [p.agent],
              comments: [
                {
                  ...comment,
                  mentions: [...(comment.mentions ?? []), p.mention],
                },
              ],
            };
          })()
        : { comments: [comment] }),
      id: tmpId(),
      anchor: (v.anchor.kind === "note"
        ? v.anchor
        : {
            ...v.anchor,
            version: v.anchor.version ?? 1,
            ...(v.anchor.kind === "pin"
              ? { contentHash: v.contentHash ?? v.anchor.contentHash ?? "" }
              : {}),
          }) as CommentThread["anchor"],
      version: v.anchor.kind === "note" ? 1 : (v.anchor.version ?? 1),
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: comment.createdAt,
    }),
    (v, x) => {
      const { contentHash: _h, pageAgent: _p, ...body } = v;
      return api.send(
        "POST",
        R.comments(id),
        body,
        CommentThreadSchema,
        undefined,
        x,
      );
    },
    (v) => v.anchor.kind !== "note" && v.anchor.version !== undefined,
  );
export const useReply = (id: string, guest = false) =>
  usePost<ReplyBody & { thread: string; people?: string[] }>(
    id,
    guest,
    (v) => v.mentions,
    (v) => v.thread,
    () => undefined,
    (v, x) =>
      api.send(
        "POST",
        R.commentReplies(id, v.thread),
        {
          ...(v.notify ? { notify: v.notify } : {}),
          body: v.body,
          ...(v.guestName ? { guestName: v.guestName } : {}),
          ...(v.mentions?.length ? { mentions: v.mentions } : {}),
          ...(v.people?.length ? { people: v.people } : {}),
          ...(v.sharePeople ? { sharePeople: v.sharePeople } : {}),
          ...(v.pictures?.length ? { pictures: v.pictures } : {}),
        },
        CommentSchema,
        undefined,
        x,
      ),
  );
/** #2035: stop (or undo) a thread's replies reaching one agent. The server allows the agent's person and the owner. */
export const useThreadAgent = (id: string, guest = false) =>
  useRefetching(
    id,
    guest,
    false,
    (v: { thread: string; key: string; removed: boolean }, x) =>
      api.send(
        v.removed ? "DELETE" : "PUT",
        R.commentThreadAgent(id, v.thread, v.key),
        undefined,
        undefined,
        undefined,
        x,
      ),
    // The chip and row change at once; a refusal puts them back.
    {
      apply: (list, v) =>
        mapThread(list, v.thread, (t) => ({
          ...t,
          agents: t.agents?.map((a) =>
            a.key === v.key
              ? { ...a, removed: v.removed ? true : undefined }
              : a,
          ),
        })),
      // Only this agent goes back; another removal in flight stays.
      undo: (list, v, prev) => {
        const was = prev.threads
          .find((t) => t.id === v.thread)
          ?.agents?.find((a) => a.key === v.key);
        return mapThread(list, v.thread, (t) => ({
          ...t,
          agents: t.agents?.map((a) =>
            a.key === v.key ? { ...a, removed: was?.removed } : a,
          ),
        }));
      },
    },
  );
const AgentList = z.array(ArtifactAgentSchema);
/** A server without the artifact-agents route (404): stop polling/refetching. */
const agentsRouteMissing = (e: unknown): boolean =>
  e instanceof ApiClientError && e.status === 404;

/** The agents that follow or publish to the artifact (the @ picker). Owners and editors only; a failure just means no picker. */
export const useArtifactAgents = (
  id: string,
  enabled: boolean,
  options?: {
    /** Poll live presence while an open picker/composer is active (stops on 404). */
    livePollMs?: number | false;
    /** Force a fresh roster read on mount/enable even when cached data is still within staleTime. */
    refetchOnMountAlways?: boolean;
  },
) =>
  useQuery<z.infer<typeof AgentList>>({
    enabled,
    queryKey: ["comment-agents", id],
    retry: false,
    staleTime: options?.refetchOnMountAlways ? 0 : 30_000,
    // A server without the route (404) stays answered: no refetch on mount, focus, or poll.
    // Transient errors keep polling when livePollMs is active so an open composer can recover.
    refetchOnMount: (q) =>
      q.state.status === "error"
        ? options?.refetchOnMountAlways && !agentsRouteMissing(q.state.error)
          ? "always"
          : false
        : options?.refetchOnMountAlways
          ? "always"
          : true,
    refetchOnWindowFocus: (q) =>
      q.state.status === "error"
        ? options?.livePollMs && !agentsRouteMissing(q.state.error)
          ? "always"
          : false
        : "always",
    refetchInterval: (q) =>
      !options?.livePollMs ||
      (q.state.status === "error" && agentsRouteMissing(q.state.error))
        ? false
        : options.livePollMs,
    refetchIntervalInBackground: false,
    queryFn: ({ signal }) => api.get(R.artifactAgents(id), AgentList, signal),
  });

export type { AnswerAskVars };

type PendingClick = {
  seq: number;
  vars: AnswerAskVars;
  actor: Comment["author"];
  now: string;
};

type AskFlightState = {
  nextSeq: number;
  pending: Map<number, PendingClick>;
  confirmedSeq: number;
  confirmedAsk?: CommentAsk;
  baselines: AskOverlayBaselines;
};

/**
 * Cancel in-flight refetches that could overwrite an optimistic or newly confirmed
 * ask patch, without aborting an uncached initial load (#3504).
 */
function cancelCachedAskQueries(qc: QueryClient, id: string): void {
  void qc.cancelQueries({
    queryKey: commentsKey(id),
    predicate: (q) => q.state.data !== undefined,
  });
  void qc.cancelQueries({
    queryKey: ASK_SLOTS_KEY,
    predicate: (q) => q.state.data !== undefined,
  });
  void qc.cancelQueries({
    queryKey: decisionsKey,
    predicate: (q) => q.state.data !== undefined,
  });
}

const askFlightsByClient = new WeakMap<
  QueryClient,
  Map<string, AskFlightState>
>();

function askFlightMap(qc: QueryClient): Map<string, AskFlightState> {
  let m = askFlightsByClient.get(qc);
  if (!m) {
    m = new Map();
    askFlightsByClient.set(qc, m);
  }
  return m;
}

const maxPendingSeq = (flight: AskFlightState): number => {
  let max = 0;
  for (const seq of flight.pending.keys()) {
    if (seq > max) max = seq;
  }
  return max;
};

const isMeUser = (a: Comment["author"] | undefined): a is Comment["author"] =>
  !!a && a.kind === "user" && a.me === true;

/**
 * Optimistic actor for a human click on an ask: always constructed from the
 * signed-in person (`kind: "user"`, `me: true` from `qk.me`), never an agent
 * entry from `ask.to`.
 */
function signedInAskActor(
  qc: QueryClient,
  ask?: CommentAsk,
): Comment["author"] {
  const me = qc.getQueryData<Me>(qk.me);
  if (me) {
    return {
      kind: "user",
      id: me.user.id,
      name: me.user.name ?? me.user.email,
      me: true,
    };
  }
  return (
    (isMeUser(ask?.decider) ? ask.decider : undefined) ??
    ask?.to.find(isMeUser) ??
    ask?.picks?.find((p) => isMeUser(p.by))?.by ?? {
      kind: "user",
      name: "You",
      me: true,
    }
  );
}

function applyStateToCaches(
  qc: QueryClient,
  id: string,
  askKey: string,
  v: AnswerAskVars,
  flight: AskFlightState,
  activePending?: PendingClick,
): void {
  // A concurrent pick on another surface must also wait for verification.
  if (activePending?.vars.waitForServer || activePending?.vars.retractAt)
    activePending = undefined;
  const matchSlot = (s: {
    home: { artifactId: string };
    threadId: string;
    commentId: string;
  }) =>
    s.home.artifactId === id &&
    s.threadId === v.thread &&
    s.commentId === v.comment;

  let askForDecisions: CommentAsk | undefined;

  // 1. Comments cache: patch ONLY `c.ask`, never overwriting unrelated Comment fields (body, editedAt, reactions).
  qc.setQueryData<CommentList>(commentsKey(id), (list) => {
    if (!list) return list;
    let changed = false;
    const next = mapThread(list, v.thread, (t) => ({
      ...t,
      comments: t.comments.map((c) => {
        if (c.id !== v.comment || !c.ask) return c;
        const baseAsk = flight.confirmedAsk
          ? flight.confirmedAsk
          : flight.baselines.commentBaseline
            ? applyAskPatch(c.ask, flight.baselines.commentBaseline)
            : c.ask;
        const targetAsk = activePending
          ? applyAskAnswer(
              baseAsk,
              activePending.vars,
              activePending.actor,
              activePending.now,
            )
          : baseAsk;
        askForDecisions = targetAsk;
        if (targetAsk === c.ask) return c;
        changed = true;
        return { ...c, ask: targetAsk };
      }),
    }));
    return changed ? next : list;
  });

  // 2. Ask-slots caches (standard + live infinite): patch ONLY `slot.ask` using each cache entry's own baseline.
  mapAskSlotCaches(qc, matchSlot, (slot, entryId) => {
    const slotBase =
      flight.baselines.slotBaselines.get(entryId) ??
      flight.baselines.slotBaselines.get(slotFallbackBaselineId(slot));
    const baseAsk = flight.confirmedAsk
      ? flight.confirmedAsk
      : slotBase
        ? applyAskPatch(slot.ask, slotBase)
        : slot.ask;
    const targetAsk = activePending
      ? applyAskAnswer(
          baseAsk,
          activePending.vars,
          activePending.actor,
          activePending.now,
        )
      : baseAsk;
    askForDecisions ??= targetAsk;
    return targetAsk === slot.ask ? slot : { ...slot, ask: targetAsk };
  });

  askForDecisions ??= flight.confirmedAsk;

  // 3. Decisions cache: patch/remove or restore the pre-flight entry.
  qc.setQueryData<DecisionsList>(decisionsKey, (data) => {
    if (!data) return data;
    const idx = data.items.findIndex(
      (item) =>
        item.artifact.id === id &&
        item.threadId === v.thread &&
        item.commentId === v.comment,
    );
    if (!activePending && !flight.confirmedAsk) {
      const base = flight.baselines.decisionBaseline;
      if (!base) return data;
      if (idx >= 0) {
        if (data.items[idx] === base.entry) return data;
        return {
          ...data,
          items: data.items.map((item, i) => (i === idx ? base.entry : item)),
        };
      }
      const items = [...data.items];
      items.splice(Math.min(base.index, items.length), 0, base.entry);
      return { ...data, items };
    }
    if (!askForDecisions) return data;
    const sourceEntry =
      flight.baselines.decisionBaseline?.entry ??
      (idx >= 0 ? data.items[idx] : undefined);
    if (!sourceEntry) return data;
    const patched =
      v.retractAt && flight.confirmedAsk && !askForDecisions.answer
        ? {
            ...sourceEntry,
            status: "open" as const,
            answer: null,
            decidedByMe: false,
            actor: null,
            was: undefined,
            ownWords: undefined,
          }
        : patchDecisionFromAsk(sourceEntry, askForDecisions);
    if (patched === null) {
      if (idx < 0) return data;
      return { ...data, items: data.items.filter((_, i) => i !== idx) };
    }
    if (idx >= 0) {
      if (data.items[idx] === patched) return data;
      return {
        ...data,
        items: data.items.map((item, i) => (i === idx ? patched : item)),
      };
    }
    const items = [...data.items];
    const insertAt = Math.min(
      flight.baselines.decisionBaseline?.index ?? 0,
      items.length,
    );
    items.splice(insertAt, 0, patched);
    return { ...data, items };
  });

  // 4. Sync QueryClient-scoped pending overlay so background GETs never erase pending
  //    or newly confirmed picks while earlier clicks are still settling.
  if (activePending) {
    setPendingAskOverlay(qc, askKey, {
      artifactId: id,
      threadId: v.thread,
      commentId: v.comment,
      pending: {
        vars: activePending.vars,
        actor: activePending.actor,
        now: activePending.now,
      },
      confirmedAsk: flight.confirmedAsk,
      optimisticAsk: askForDecisions,
      baselines: flight.baselines,
    });
  } else if (flight.pending.size > 0 && flight.confirmedAsk) {
    setPendingAskOverlay(qc, askKey, {
      artifactId: id,
      threadId: v.thread,
      commentId: v.comment,
      confirmedAsk: flight.confirmedAsk,
      optimisticAsk: askForDecisions ?? flight.confirmedAsk,
      baselines: flight.baselines,
    });
  } else {
    deletePendingAskOverlay(qc, askKey);
  }
}

/** A mounted Inbox may hide a waiting row through the grace period and POST.
 * The card itself still waits for the real, server-confirmed answer. */
export type FailedAnswer = { id: string; vars: AnswerAskVars };
export type FinishAnswer = (result: "undo" | "sent" | FailedAnswer) => void;
export const PendingAnswer = createContext<
  ((comment: string) => FinishAnswer) | null
>(null);

// One Undo countdown per client. Placed cards belong to the home thread,
// which can be different from the page displaying the timer.
const bufferedAnswer = new WeakMap<
  QueryClient,
  { id: string; thread: string; send: () => void }
>();
const answerKey = (id: string) => ["ask-answer", id] as const;

// Resolve closes every Ask in the thread. Flush before the optimistic edit
// can unmount the card, then wait for the real mutations (including Send now,
// immediate picks and Unsend). Their cache callbacks survive unmount.
function flushThreadAnswers(qc: QueryClient, id: string, thread: string) {
  const flush = () => {
    const draft = bufferedAnswer.get(qc);
    if (draft?.id === id && draft.thread === thread) draft.send();
  };
  const answers: MutationFilters = {
    mutationKey: answerKey(id),
    predicate: (m) => (m.state.variables as AnswerAskVars)?.thread === thread,
  };
  flush();
  if (!qc.isMutating(answers)) return;
  return new Promise<void>((resolve, reject) => {
    const off = qc.getMutationCache().subscribe((event) => {
      if (event.type !== "updated" || !matchMutation(answers, event.mutation))
        return;
      if (event.action.type === "error") {
        off();
        reject(event.action.error);
      } else if (event.action.type === "success") {
        // A second card may have been picked while the first was saving.
        flush();
        if (qc.isMutating(answers)) return;
        off();
        resolve();
      }
    });
  });
}

/**
 * Tap an option on an ask (#4190): immediately render the chosen/decided/picked
 * state across comments, inline ask slots, and cached decisions; reconcile
 * directly from the POST's returned Comment in `onSuccess` (with background
 * invalidation); and roll back cleanly to the exact prior state on refusal/409.
 * The optimistic answer is never a person's yes (`yes: false`), whatever the server later says.
 */
export const useAnswerAsk = (
  id: string,
  options?: {
    inline?: boolean;
    /** A lost approval receipt requires a status read. The Inbox retry
     * workflow must never hide this decision or replay its POST. */
    oneShot?: boolean;
    onError?: (error: ApiClientError, vars: AnswerAskVars) => void;
  },
) => {
  const qc = useQueryClient();
  const onErrorRef = useRef(options?.onError);
  onErrorRef.current = options?.onError;
  const pending = useContext(PendingAnswer);

  const mutation = useMutation<
    Comment,
    ApiClientError,
    AnswerAskVars,
    {
      askKey: string;
      seq: number;
      finish?: FinishAnswer;
    }
  >({
    mutationKey: answerKey(id),
    ...(options?.oneShot ? { retry: false } : {}),
    meta: { inline: options?.inline },
    mutationFn: (v) =>
      v.retractAt !== undefined
        ? api.send(
            "DELETE",
            R.commentAnswer(id, v.thread, v.comment) +
              "?at=" +
              encodeURIComponent(v.retractAt),
            undefined,
            CommentSchema,
          )
        : api.send(
            "POST",
            R.commentAnswer(id, v.thread, v.comment),
            v.ownWords
              ? { ownWords: v.ownWords, addToAnswer: v.addToAnswer }
              : { optionId: v.optionId, reason: v.reason },
            CommentSchema,
            undefined,
            { keepalive: v.keepalive },
          ),
    onMutate: (v) => {
      const askKey = makeAskKey(id, v.thread, v.comment);
      const flights = askFlightMap(qc);
      let flight = flights.get(askKey);
      const isFirst = !flight;
      if (!flight) {
        flight = {
          nextSeq: 0,
          pending: new Map(),
          confirmedSeq: 0,
          baselines: { slotBaselines: new Map() },
        };
        flights.set(askKey, flight);
      }
      const seq = ++flight.nextSeq;

      cancelCachedAskQueries(qc, id);

      const matchSlot = (s: {
        home: { artifactId: string };
        threadId: string;
        commentId: string;
      }) =>
        s.home.artifactId === id &&
        s.threadId === v.thread &&
        s.commentId === v.comment;

      const curComments = qc.getQueryData<CommentList>(commentsKey(id));
      const curComment = curComments?.threads
        .find((t) => t.id === v.thread)
        ?.comments.find((c) => c.id === v.comment);
      let firstSlotAsk: CommentAsk | undefined;
      forEachAskSlotInCaches(qc, matchSlot, (slot, entryId) => {
        firstSlotAsk ??= slot.ask;
        if (isFirst && !flight.baselines.slotBaselines.has(entryId)) {
          flight.baselines.slotBaselines.set(
            entryId,
            captureAskPatch(slot.ask),
          );
        }
      });

      if (isFirst) {
        if (curComment?.ask) {
          flight.baselines.commentBaseline = captureAskPatch(curComment.ask);
        }
        const curDecisions = qc.getQueryData<DecisionsList>(decisionsKey);
        if (curDecisions) {
          const curIdx = curDecisions.items.findIndex(
            (item) =>
              item.artifact.id === id &&
              item.threadId === v.thread &&
              item.commentId === v.comment,
          );
          if (curIdx >= 0) {
            const entry = curDecisions.items[curIdx];
            if (entry)
              flight.baselines.decisionBaseline = { entry, index: curIdx };
          }
        }
      }

      const actor = signedInAskActor(qc, curComment?.ask ?? firstSlotAsk);
      const click: PendingClick = {
        seq,
        vars: v,
        actor,
        now: new Date().toISOString(),
      };
      flight.pending.set(seq, click);

      if (!v.waitForServer && v.retractAt === undefined)
        applyStateToCaches(qc, id, askKey, v, flight, click);

      return {
        askKey,
        seq,
        finish:
          !options?.oneShot && v.retractAt === undefined && !v.addToAnswer
            ? pending?.(v.comment)
            : undefined,
      };
    },
    onSuccess: (serverComment, v, ctx) => {
      if (!ctx) return;
      const flight = askFlightMap(qc).get(ctx.askKey);
      if (!flight) {
        if (serverComment.ask) {
          const fallbackFlight: AskFlightState = {
            nextSeq: ctx.seq,
            pending: new Map(),
            confirmedSeq: ctx.seq,
            confirmedAsk: serverComment.ask,
            baselines: { slotBaselines: new Map() },
          };
          cancelCachedAskQueries(qc, id);
          applyStateToCaches(qc, id, ctx.askKey, v, fallbackFlight, undefined);
        }
        return;
      }

      flight.pending.delete(ctx.seq);
      if (ctx.seq > flight.confirmedSeq && serverComment.ask) {
        flight.confirmedSeq = ctx.seq;
        flight.confirmedAsk = serverComment.ask;
      }

      const topPendingSeq = maxPendingSeq(flight);
      if (topPendingSeq > flight.confirmedSeq) {
        // A newer click is still in flight: keep its optimistic UI on screen
        // while updating its base & overlay with the newly confirmed state.
        const topClick = flight.pending.get(topPendingSeq);
        if (topClick) {
          applyStateToCaches(
            qc,
            id,
            ctx.askKey,
            topClick.vars,
            flight,
            topClick,
          );
        }
        return;
      }

      // No newer pending click exists: cancel in-flight cached refetches so pre-onSuccess
      // GETs cannot clobber confirmed state, then reconcile directly into all caches.
      // When earlier clicks are still pending, applyStateToCaches retains `confirmedAsk`
      // in the overlay until `flight.pending.size === 0`.
      cancelCachedAskQueries(qc, id);
      applyStateToCaches(qc, id, ctx.askKey, v, flight, undefined);
    },
    onError: (e, v, ctx) => {
      if (!ctx) {
        onErrorRef.current?.(e, v);
        return;
      }
      const flight = askFlightMap(qc).get(ctx.askKey);
      if (!flight) {
        onErrorRef.current?.(e, v);
        return;
      }

      flight.pending.delete(ctx.seq);
      const topPendingSeq = maxPendingSeq(flight);
      const wasActive =
        ctx.seq > flight.confirmedSeq && ctx.seq > topPendingSeq;
      if (!wasActive) return;

      const fallbackPending =
        topPendingSeq > flight.confirmedSeq
          ? flight.pending.get(topPendingSeq)
          : undefined;
      applyStateToCaches(
        qc,
        id,
        ctx.askKey,
        fallbackPending?.vars ?? v,
        flight,
        fallbackPending,
      );
      onErrorRef.current?.(e, v);
    },
    onSettled: (_data, error, vars, ctx) => {
      const flights = askFlightMap(qc);
      const flight = ctx ? flights.get(ctx.askKey) : undefined;
      if (flight && ctx) {
        flight.pending.delete(ctx.seq);
        if (flight.pending.size > 0) {
          ctx.finish?.(error ? { id, vars } : "sent");
          return;
        }
        flights.delete(ctx.askKey);
        deletePendingAskOverlay(qc, ctx.askKey);
      }
      void invalidateAskSlots(qc);
      void qc.invalidateQueries({ queryKey: inboxKey });
      void qc.invalidateQueries({ queryKey: decisionsKey });
      const refreshed = qc.invalidateQueries({
        queryKey: inboxSearchKeys.lists(),
      });
      // Mutation-level callbacks survive stepping to another row or closing the tray.
      if (error) ctx?.finish?.({ id, vars });
      else if (ctx?.finish) void refreshed.then(() => ctx.finish?.("sent"));
      void qc.invalidateQueries({ queryKey: qk.me, exact: true });
      void qc.invalidateQueries({ queryKey: commentsKey(id) });
    },
  });
  return {
    ...mutation,
    flushDraft: () => bufferedAnswer.get(qc)?.send(),
    defer: (thread: string, send: () => void) => {
      const draft = { id, thread, send };
      bufferedAnswer.set(qc, draft);
      return () => {
        if (bufferedAnswer.get(qc) === draft) bufferedAnswer.delete(qc);
      };
    },
  };
};

/** #2381: the asker's own user takes the decision back ("I'll decide this"). */
export const useTakeBackAsk = (id: string) =>
  useRefetching(id, false, false, (v: { thread: string; comment: string }, x) =>
    api.send(
      "POST",
      R.commentAskDecider(id, v.thread, v.comment),
      { takeBack: true },
      CommentSchema,
      undefined,
      x,
    ),
  );

/** #4936: keep the thread's status and retire the card wherever it is mounted. */
export const useWithdrawAsk = (id: string) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ thread, comment }: { thread: string; comment: string }) =>
      api.send(
        "POST",
        R.commentWithdraw(id, thread, comment),
        {},
        CommentSchema,
      ),
    onSuccess: ({ ask }, { thread, comment }) => {
      if (!ask?.withdrawn) return;
      cancelCachedAskQueries(qc, id);
      qc.setQueryData<CommentList>(
        commentsKey(id),
        (list) =>
          list &&
          mapThread(list, thread, (t) => ({
            ...t,
            comments: t.comments.map((c) =>
              c.id === comment ? { ...c, ask } : c,
            ),
          })),
      );
      mapAskSlotCaches(
        qc,
        (s) =>
          s.home.artifactId === id &&
          s.threadId === thread &&
          s.commentId === comment,
        (s) => ({ ...s, ask }),
      );
      void qc.invalidateQueries({ queryKey: inboxSearchKeys.allFacets() });
    },
    // On a conflict, show the winning answer or withdrawal from the server.
    onSettled: () => refreshComments(qc, id),
  });
};

export const usePassAsk = (id: string) =>
  useRefetching(
    id,
    false,
    false,
    (
      v: {
        thread: string;
        comment: string;
        passTo: string;
        reason: string;
        expectedMoves: number;
      },
      x,
    ) =>
      api.send(
        "POST",
        R.commentAskDecider(id, v.thread, v.comment),
        { passTo: v.passTo, reason: v.reason, expectedMoves: v.expectedMoves },
        CommentSchema,
        undefined,
        x,
      ),
  );

type ThreadStatusChange = { thread: string; status: "open" | "resolved" };
const statusKey = (id: string) => ["thread-status", id] as const;

// An optimistic Resolve unmounts the card. Read the latest result per thread
// above the list so a failed PATCH still has an alert when the card returns.
export function useThreadStatusErrors(id: string, capped = false) {
  const ctx = useCommentErrorCtx();
  // A pick made on the page reports its own error behind the phone sheet.
  // Mirror it here only when it stopped Resolve and hasn't been retried.
  const answers = useMutationState({
    filters: { mutationKey: answerKey(id) },
    select: ({ state, meta }) =>
      [
        (state.variables as AnswerAskVars | undefined)?.thread,
        meta?.inline ? state.error : null,
      ] as const,
  });
  const changes = useMutationState({
    filters: { mutationKey: statusKey(id) },
    select: ({ state }) =>
      [
        (state.variables as ThreadStatusChange | undefined)?.thread,
        { error: state.error, answer: !state.context },
      ] as const,
  });
  const inline = new Map(answers);
  const errors = new Map<string, string>();
  for (const [thread, { error, answer }] of new Map(changes)) {
    if (!thread || !error) continue;
    if (answer && inline.get(thread) !== error) continue;
    errors.set(
      thread,
      answer
        ? answerError(error, ctx)
        : commentError(
            error,
            capped,
            ctx,
            "Couldn't update this thread. Try again.",
          ),
    );
  }
  return errors;
}

export const useSetThreadStatus = (
  id: string,
  guest = false,
  onResolving?: () => void,
) =>
  useRefetching(
    id,
    guest,
    false,
    async (
      v: ThreadStatusChange,
      x,
    ): Promise<{ thread: CommentThread; changed: boolean }> => {
      let changedHeader: string | null = null;
      const prevOnResponse = x?.onResponse;
      const thread = await api.send(
        "PATCH",
        R.commentThread(id, v.thread),
        { status: v.status },
        CommentThreadSchema,
        undefined,
        {
          ...x,
          onResponse: (res) => {
            prevOnResponse?.(res);
            changedHeader = res.headers.get(COMMENT_STATUS_CHANGED_HEADER);
          },
        },
      );
      const changed = changedHeader === "1";
      return { thread, changed };
    },
    {
      mutationKey: statusKey(id),
      before: async (qc, v) => {
        if (v.status !== "resolved") return;
        const pending = flushThreadAnswers(qc, id, v.thread);
        if (pending) await pending;
        onResolving?.();
      },
      apply: (list, v) => withOpen(list, setStatus(list, v.thread, v.status)),
      triage: (qc, v) =>
        !guest && v.status === "resolved"
          ? beginTriage(
              qc,
              inboxSearchKeys.lists(),
              { action: "done", artifactId: id },
              (item) => matchesThreadInboxItem(item, id, v.thread),
            )
          : undefined,
      // Only this thread's status goes back.
      undo: (list, v, prev) => {
        const was = prev.threads.find((t) => t.id === v.thread);
        return was
          ? withOpen(
              list,
              mapThread(list, v.thread, (t) => ({
                ...t,
                status: was.status,
                resolvedBy: was.resolvedBy,
                resolvedAt: was.resolvedAt,
              })),
            )
          : list;
      },
    },
  );
export const useEditComment = (id: string, guest = false) =>
  useRefetching(
    id,
    guest,
    false,
    (
      v: { thread: string; comment: string; body: string },
      x,
    ): Promise<Comment> =>
      api.send(
        "PATCH",
        R.comment(id, v.thread, v.comment),
        { body: v.body },
        CommentSchema,
        undefined,
        x,
      ),
  );

type ReactionTarget = {
  thread: string;
  comment: string;
  emoji: CommentReactionEmoji;
};
type PendingReaction = ReactionTarget & {
  active: boolean;
  viewerId?: string;
};
const reactionKey = (id: string) => ["comment-reaction", id] as const;

/** A POST returns the whole set, but a different emoji may already be newer. */
function patchReaction(
  list: CommentList,
  { thread, comment, emoji }: ReactionTarget,
  update: (reaction?: CommentReaction) => CommentReaction | undefined,
): CommentList {
  return mapThread(list, thread, (t) => ({
    ...t,
    comments: t.comments.map((c) => {
      if (c.id !== comment) return c;
      const current = c.reactions ?? [];
      const hit = current.find((r) => r.emoji === emoji);
      const next = update(hit);
      if (next === hit) return c;
      const reactions = !next
        ? current.filter((r) => r !== hit)
        : hit
          ? current.map((r) => (r === hit ? next : r))
          : [...current, next];
      if (reactions.length) return { ...c, reactions };
      const { reactions: _omit, ...rest } = c;
      return rest;
    }),
  }));
}

/** Apply the intended state to the latest read. A live refresh may already
 * contain the write, or may have changed the other people in the list. */
function overlayReaction(list: CommentList, pending: PendingReaction) {
  const { active, viewerId, emoji } = pending;
  return patchReaction(list, pending, (r) => {
    if (!!r?.reactedByMe === active) return r;
    const count = (r?.count ?? 0) + (active ? 1 : -1);
    if (count < 1) return;
    const others = (r?.actors ?? []).filter((a) => a.id !== viewerId);
    return {
      emoji,
      count,
      reactedByMe: active,
      actors:
        active && viewerId
          ? [{ id: viewerId, name: "You" }, ...others].slice(
              0,
              COMMENT_REACTION_ACTORS_CAP,
            )
          : others,
    };
  });
}

export const useToggleReaction = (id: string, guest = false) => {
  const qc = useQueryClient();
  const mutationKey = reactionKey(id);
  // The mutation observer only reports the last call. A different emoji
  // can still fail while that call is in flight.
  const [failed, setFailed] = useState<ReactionTarget>();
  const mut = useMutation<
    ToggleReactionResult,
    ApiClientError,
    ReactionTarget,
    PendingReaction
  >({
    mutationKey,
    onMutate: (v) => {
      setFailed(undefined);
      const current = qc
        .getQueryData<CommentList>(commentsKey(id))
        ?.threads.find((t) => t.id === v.thread)
        ?.comments.find((c) => c.id === v.comment)
        ?.reactions?.find((r) => r.emoji === v.emoji);
      return {
        ...v,
        active: !current?.reactedByMe,
        viewerId: guest ? undefined : qc.getQueryData<Me>(qk.me)?.user.id,
      };
    },
    mutationFn: (v) =>
      withAnon(guest, false, (x) =>
        api.send(
          "POST",
          R.commentReactions(id, v.thread, v.comment),
          { emoji: v.emoji },
          ToggleReactionResultSchema,
          undefined,
          x,
        ),
      ),
    onSuccess: async (result, v) => {
      // A GET started before the POST completed must not undo the returned actors.
      await qc.cancelQueries({ queryKey: commentsKey(id) });
      qc.setQueryData<CommentList>(
        commentsKey(id),
        (list) =>
          list &&
          patchReaction(list, v, () =>
            result.reactions?.find((r) => r.emoji === v.emoji),
          ),
      );
    },
    // The pending overlay drops on error, exposing the latest confirmed list.
    onError: (_, target) => setFailed(target),
    onSettled: () => {
      void refreshComments(qc, id);
    },
  });
  const mutate: typeof mut.mutate = (v, options) => {
    // Includes other mounted copies of the same comment.
    if (
      qc.isMutating({
        mutationKey,
        predicate: ({ state }) => {
          const other = state.variables as ReactionTarget;
          return other.comment === v.comment && other.emoji === v.emoji;
        },
      })
    )
      return;
    mut.mutate(v, options);
  };
  return { ...mut, mutate, failed };
};
export const useDeleteComment = (id: string, guest = false) =>
  useRefetching(
    id,
    guest,
    false,
    (v: { thread: string; comment: string }, x) =>
      api.send(
        "DELETE",
        R.comment(id, v.thread, v.comment),
        undefined,
        undefined,
        undefined,
        x,
      ),
    {
      apply: (list, v) => {
        const t = list.threads.find((x) => x.id === v.thread);
        if (!t) return list;
        const root = t.comments[0];
        if (root?.id === v.comment) {
          if (root.author.me && t.comments.length > 1) {
            const pending = { ...deletedComment(root), pendingDelete: true };
            return mapThread(list, v.thread, (x) => ({
              ...x,
              comments: [pending, ...x.comments.slice(1)],
            }));
          }
          return {
            ...list,
            threads: list.threads.filter((x) => x.id !== v.thread),
            open: list.open - (t.status === "open" ? 1 : 0),
          };
        }
        return mapThread(list, v.thread, (x) => ({
          ...x,
          comments: x.comments.filter((c) => c.id !== v.comment),
        }));
      },
      // Only the deleted comment (or thread) comes back, in its old place.
      undo: (list, v, prev) => {
        const was = prev.threads.find((x) => x.id === v.thread);
        if (!was) return list;
        const at = was.comments.findIndex((c) => c.id === v.comment);
        const gone = was.comments[at];
        if (!gone) return list;
        if (at === 0) {
          // A refetch may already have replaced our placeholder. Restore only
          // our pending row, keeping any new replies or changes to the thread.
          if (gone.author.me && was.comments.length > 1)
            return mapThread(list, v.thread, (x) => {
              const root = x.comments[0];
              return root?.id === v.comment && "pendingDelete" in root
                ? { ...x, comments: [gone, ...x.comments.slice(1)] }
                : x;
            });
          if (list.threads.some((x) => x.id === v.thread)) return list;
          const i = prev.threads.indexOf(was);
          const threads = [...list.threads];
          threads.splice(Math.min(i, threads.length), 0, was);
          return withOpen(list, { ...list, threads });
        }
        return mapThread(list, v.thread, (x) => {
          if (x.comments.some((c) => c.id === v.comment)) return x;
          const comments = [...x.comments];
          comments.splice(Math.min(at, comments.length), 0, gone);
          return { ...x, comments };
        });
      },
    },
  );

/** More agents @mentioned than one comment may carry. */
export class TooManyMentions extends Error {}

/** "5 seconds", "2 minutes": a Retry-After rounded up. */
const wait = (s: number) =>
  s <= 90
    ? `${Math.max(1, s)} second${s <= 1 ? "" : "s"}`
    : `${Math.ceil(s / 60)} minutes`;

const isPlanRefusal = (code: string | null) =>
  code === "plan_required" || code === "plan_read_only";

/** The billing service is down: nothing about the caller's plan, so everyone reads the same copy. */
const isBillingDown = (code: string | null) => code === "billing_unavailable";

/** No Me (anonymous) or a capped account: billing details never reach them. */
const planOutsider = (ctx?: ErrorContext) => !ctx || ctx.capped === true;

/** Who the caller is for the plan copy (owners read the action, members whom to ask). */
// A missing Me is an outsider: a signed-out viewer never reaches a plan code
// (authz.ts:449, the 401 path), so this is the safe default while Me loads or fails.
export const commentErrorCtx = (me: Me | null | undefined): ErrorContext =>
  me
    ? {
        ...billingContext(me),
        // Only a guest or restricted account is an outsider; cap "plan" is a
        // locked instance's member or admin, who keep the plan copy.
        capped: me.auth?.cap === "guest" || me.auth?.cap === "restricted",
      }
    : { capped: true };

export const useCommentErrorCtx = (): ErrorContext => {
  // Read the cached Me; a comment surface never fetches it just for error copy.
  const qc = useQueryClient();
  return commentErrorCtx(qc.getQueryData<Me>(qk.me));
};

/** The copy for a failed comment call (Product's strings where the spec has them). */
export function commentError(
  e: unknown,
  capped = false,
  ctx?: ErrorContext,
  fallback = "Couldn't post your comment. Try again.",
): string {
  if (e instanceof TooManyMentions)
    return `Mention at most ${MENTIONS_MAX} agents or people in one comment.`;
  const code = e instanceof ApiClientError ? e.code : null;
  // A capped (guest or restricted) member's writes are refused as read-only:
  // the server answers 404, and says nothing about a missing comment.
  if (
    capped &&
    (code === "not_found" || code === "forbidden" || code === "space_forbidden")
  )
    return cappedCopy("comment");
  // The plan cap refuses a comment write: the plan copy the rest of the app uses.
  if (isPlanRefusal(code))
    return planOutsider(ctx)
      ? cappedCopy("comment")
      : errorCopy(e, fallback, ctx);
  if (isBillingDown(code)) return errorCopy(e, fallback, ctx);
  switch (code) {
    case "rate_limited":
      return e instanceof ApiClientError && e.retryAfter
        ? `Too many comments. Try again in ${wait(e.retryAfter)}.`
        : "Too many comments. Try again in a minute.";
    case "invalid_body":
      return `A comment needs 1 to ${COMMENT_BODY_MAX.toLocaleString("en")} characters.`;
    case "anchor_not_in_version":
      return "That version of the page is gone.";
    case "comments_off":
      return "Comments are off for this page.";
    case "forbidden":
      return "You can't do that on this comment.";
    case "already_answered":
    case "already_replaced":
      return e instanceof ApiClientError ? e.message : fallback;
    case "not_found":
      return "That comment is gone.";
    case "conflict":
      return "This thread has too many replies. Start a new comment instead.";
    case "bad_request":
      return "That comment couldn't be found.";
    case "unauthorized":
    case "comments_signed_in_only":
      return "Log in to comment.";
    default:
      return fallback;
  }
}

/** Copy when the item a memory Always-on card proposed changed after it was posted. */
const MEMORY_ITEM_CHANGED =
  "This item changed after the ask was posted. Reload to see the latest version.";
const MEMORY_FULL_FALLBACK =
  "Always-on memory is over its limit. Trim an Always-on rule or raise the limit in Settings > Experimental.";

/**
 * #4354: the copy for a refused pick on a memory Always-on confirmation card:
 * the item moved to a new version (version_conflict), Always-on memory is over
 * its limit (memory_full), or the proposal expired or was already decided (a
 * `conflict` whose message names the memory). Null for anything else, so a
 * plain closed ask keeps its own copy.
 */
function memoryAnswerConflict(e: unknown): string | null {
  if (!(e instanceof ApiClientError)) return null;
  const message = e.message.trim();
  if (e.code === "version_conflict") return MEMORY_ITEM_CHANGED;
  if (e.code === "memory_full") return message || MEMORY_FULL_FALLBACK;
  if (e.code === "conflict" && /\bmemory\b/i.test(message)) return message;
  return null;
}

/** Copy for a failed answer: 403 not asked, 409 closed, 400 unknown option. */
export function answerError(e: unknown, ctx?: ErrorContext): string {
  if (e instanceof ApiClientError && isBillingDown(e.code))
    return errorCopy(e, "Couldn't send your answer. Try again.", ctx);
  if (e instanceof ApiClientError && isPlanRefusal(e.code))
    return planOutsider(ctx)
      ? cappedCopy("answer")
      : errorCopy(e, "Couldn't send your answer. Try again.", ctx);
  // the typed words were refused.
  const words = ownWordsRefusal(e);
  if (words) return words;
  // #2864: no ask needs a passkey. An old server's passkey_required is a plain error.
  if (e instanceof ApiClientError && e.code === "passkey_required")
    return "Couldn't send your answer. Reload the page and try again.";
  const status = e instanceof ApiClientError ? e.status : 0;
  if (e instanceof ApiClientError && e.code === "not_decider")
    return "You can't decide this any more: you can't edit this page. The person who asked can take it back.";
  if (status === 403)
    return "Only the people this ask is addressed to can answer.";
  // #4354: a memory Always-on card's 409s say why; only a plain closed or
  // withdrawn ask gets the generic copy.
  const memory = memoryAnswerConflict(e);
  if (memory) return memory;
  if (status === 409)
    return "The agent already closed this ask, so it can't be changed.";
  if (status === 400)
    return "That option isn't on this ask any more. Reload to see the current ones.";
  if (status === 404) return "That ask is gone.";
  return "Couldn't send your answer. Try again.";
}
