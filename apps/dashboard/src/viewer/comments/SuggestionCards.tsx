import { type SuggestionItem, suggestionKey } from "@oa/doc-schema";
import type { CommentThread } from "@oa/shared";
import { Bot } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  isSending,
  useCreateThread,
  useReply,
  useSetThreadStatus,
} from "../../api/comments";
import type {
  DocSuggestionsContextValue,
  ResolvedSuggestionItem,
} from "../doc/DocSuggestionsContext";
import type { SlideRailSuggestion } from "../slides/slideSuggestions";
import { versionDate } from "../versionDate";
import { initials } from "./AuthorFace";
import { revealComment, scrollWithin } from "./keepScroll";
import { plainCommentText } from "./people";
import {
  type CommentLink,
  CommentTime,
  commentLink,
  useCommentMenu,
} from "./permalinks";
import type { CommentsApi } from "./useComments";

export type RailFilter = "all" | "suggestions" | "comments";

function SuggestionByline({
  link,
  at,
  className,
  children,
}: {
  link: CommentLink;
  at: string;
  className: string;
  children: ReactNode;
}) {
  const menu = useCommentMenu(link);
  return (
    <>
      <div className={className}>
        {children}
        <time className="oa-sug-time" dateTime={at || undefined}>
          {link ? (
            <CommentTime link={link} at={at} />
          ) : at ? (
            versionDate(at)
          ) : (
            "just now"
          )}
        </time>
        {link && menu.trigger}
      </div>
      {menu.open && link && <div>{menu.copy}</div>}
    </>
  );
}

type PendingResolveBatch = {
  undone: boolean;
  pending: number;
  inFlight: Set<string>;
  resolvedChanged: Set<string>;
  reopened: Set<string>;
  reopen?: (threadId: string) => void;
  recordResolvedThread?: (
    suggestionId: string,
    authorId: string,
    threadId: string,
  ) => void;
  finishResolveThread?: (
    suggestionId: string,
    authorId: string,
    threadId: string,
  ) => void;
};

const pendingResolveBatches = new Map<string, PendingResolveBatch>();

/** Returns the paired suggestionId of a note thread, if any (#4142). */
export function threadSuggestionId(t: CommentThread): string | null {
  return t.anchor.kind === "note" && t.anchor.suggestionId
    ? t.anchor.suggestionId
    : null;
}

/**
 * Pairs note threads (`anchor: { kind: "note", suggestionId }`) onto active and
 * resolved suggestion cards using one shared set of rules so the Comments rail,
 * `CommentsTabs`, and `Shell` badge counts can never diverge (#4142).
 */
export function pairSuggestionThreads(
  threads: readonly CommentThread[],
  suggestions: readonly SuggestionItem[],
  resolvedSuggestions: readonly ResolvedSuggestionItem[] = [],
): {
  pairedThreadsByCardKey: Map<string, CommentThread[]>;
  pairedThreadIds: Set<string>;
} {
  const byCard = new Map<string, CommentThread[]>();
  const claimed = new Set<string>();
  if (suggestions.length === 0 && resolvedSuggestions.length === 0) {
    return { pairedThreadsByCardKey: byCard, pairedThreadIds: claimed };
  }
  const activeCountBySid = new Map<string, number>();
  for (const s of suggestions) {
    activeCountBySid.set(
      s.suggestionId,
      (activeCountBySid.get(s.suggestionId) ?? 0) + 1,
    );
  }
  const resolvedCountBySid = new Map<string, number>();
  const resolvedOwnerByThreadId = new Map<string, string>();
  for (const r of resolvedSuggestions) {
    const sid = r.suggestion.suggestionId;
    const cardKey = suggestionKey(sid, r.suggestion.authorId);
    resolvedCountBySid.set(sid, (resolvedCountBySid.get(sid) ?? 0) + 1);
    for (const tid of r.resolvedThreadIds) {
      resolvedOwnerByThreadId.set(tid, cardKey);
    }
  }
  const threadsBySid = new Map<string, CommentThread[]>();
  const threadById = new Map<string, CommentThread>();
  for (const t of threads) {
    const sid = threadSuggestionId(t);
    if (!sid) continue;
    threadById.set(t.id, t);
    const list = threadsBySid.get(sid);
    if (list) list.push(t);
    else threadsBySid.set(sid, [t]);
  }
  const attach = (cardKey: string, t: CommentThread) => {
    if (claimed.has(t.id)) return;
    claimed.add(t.id);
    const list = byCard.get(cardKey);
    if (list) list.push(t);
    else byCard.set(cardKey, [t]);
  };

  // 1. Resolved session cards strictly claim only the exact threads they
  // resolved (while still resolved) plus any paired threads whose resolve
  // PATCH is still in flight. If a collaborator later reopens a previously
  // resolved thread, it returns to the open Comments rail and open badge count
  // instead of being hidden inside the Resolved bucket.
  for (const r of resolvedSuggestions) {
    const sid = r.suggestion.suggestionId;
    const cardKey = suggestionKey(sid, r.suggestion.authorId);
    for (const tid of r.resolvedThreadIds) {
      const t = threadById.get(tid);
      if (t && t.status === "resolved" && threadSuggestionId(t) === sid) {
        attach(cardKey, t);
      }
    }
    for (const tid of r.pendingResolveThreadIds ?? []) {
      const t = threadById.get(tid);
      if (t && threadSuggestionId(t) === sid) {
        attach(cardKey, t);
      }
    }
  }

  // 2. Active cards claim threads only when unambiguous for their suggestionId.
  for (const s of suggestions) {
    const sid = s.suggestionId;
    if ((activeCountBySid.get(sid) ?? 0) !== 1) continue;
    const cardKey = suggestionKey(sid, s.authorId);
    const hasResolvedSibling = (resolvedCountBySid.get(sid) ?? 0) > 0;
    for (const t of threadsBySid.get(sid) ?? []) {
      if (hasResolvedSibling && t.status !== "open") continue;
      const owner = resolvedOwnerByThreadId.get(t.id);
      if (owner && owner !== cardKey) continue;
      attach(cardKey, t);
    }
  }

  return { pairedThreadsByCardKey: byCard, pairedThreadIds: claimed };
}

/**
 * Counts open comment threads paired onto an active suggestion card (or
 * currently being resolved by an accepted/rejected suggestion card) so open
 * badge counts never double-count or flicker during in-flight resolves.
 */
export function countPairedOpenSuggestionThreads(
  threads: readonly CommentThread[],
  suggestions: readonly SuggestionItem[],
  resolvedSuggestions: readonly ResolvedSuggestionItem[] = [],
): number {
  const { pairedThreadIds } = pairSuggestionThreads(
    threads,
    suggestions,
    resolvedSuggestions,
  );
  if (pairedThreadIds.size === 0) return 0;
  return threads.filter((t) => t.status === "open" && pairedThreadIds.has(t.id))
    .length;
}

/**
 * Filter tabs (`All`, `Suggestions`, `Comments`) matching the locked Design of
 * Record (4uTb9BSENVv51rWw v2, #4142).
 */
export function SuggestionRailTabs({
  filter,
  onFilter,
  suggestionsCount,
  commentsCount,
}: {
  filter: RailFilter;
  onFilter: (next: RailFilter) => void;
  suggestionsCount: number;
  commentsCount: number;
}) {
  const allCount = suggestionsCount + commentsCount;
  return (
    <div
      className="oa-sug-rail-tabs"
      role="tablist"
      aria-label="Filter comments and suggestions"
    >
      <button
        type="button"
        role="tab"
        aria-selected={filter === "all"}
        className={`oa-sug-line-tab ${filter === "all" ? "active" : ""}`}
        data-rfilter="all"
        onClick={() => onFilter("all")}
      >
        All ({allCount})
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={filter === "suggestions"}
        className={`oa-sug-line-tab ${filter === "suggestions" ? "active" : ""}`}
        data-rfilter="suggestions"
        onClick={() => onFilter("suggestions")}
      >
        Suggestions ({suggestionsCount})
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={filter === "comments"}
        className={`oa-sug-line-tab ${filter === "comments" ? "active" : ""}`}
        data-rfilter="comments"
        onClick={() => onFilter("comments")}
      >
        Comments
      </button>
    </div>
  );
}

/**
 * One paired suggestion card in the Comments sidebar matching 4uTb9BSENVv51rWw:
 * author avatar + name + timestamp, diff summary (`Insert:` / `Delete:` /
 * `Replace: "..." with "..."`), Accept / Reject (Editors/Owners) or Withdraw
 * (Commenter's own suggestion), resolved session state (`Accepted`/`Rejected`
 * pill + `Undo` button), and threaded replies backed by paired comment threads
 * (`anchor: { kind: "note", suggestionId }`).
 */
export function SuggestionCard({
  suggestion,
  pairedThreads,
  resolvedOutcome,
  resolvedThreadIds,
  api,
  docSuggestions,
}: {
  suggestion: SuggestionItem;
  pairedThreads: readonly CommentThread[];
  resolvedOutcome?: "accepted" | "rejected";
  resolvedThreadIds?: readonly string[];
  api: CommentsApi;
  docSuggestions: DocSuggestionsContextValue;
}) {
  const slide = (suggestion as Partial<SlideRailSuggestion>).slide ?? null;
  const [replyText, setReplyText] = useState("");
  const [replyError, setReplyError] = useState<string | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);
  const createThread = useCreateThread(api.artifactId, api.guest);
  const addReply = useReply(api.artifactId, api.guest);
  const setStatus = useSetThreadStatus(api.artifactId);

  const isOwn =
    docSuggestions.viewerId !== null &&
    suggestion.authorId === docSuggestions.viewerId;
  const canAcceptReject = docSuggestions.canEdit;
  const canWithdraw = !canAcceptReject && docSuggestions.canComment && isOwn;
  const el = useRef<HTMLLIElement>(null);
  const cardKey = suggestionKey(suggestion.suggestionId, suggestion.authorId);
  const hasActiveThread =
    Boolean(api.active) && pairedThreads.some((t) => t.id === api.active);
  const revealedHere =
    Boolean(api.revealed?.id) &&
    pairedThreads.some((t) => t.id === api.revealed?.id);
  const revealTick = api.revealed?.tick ?? 0;
  const targetId = api.revealed?.commentId;
  const initialRevealTick = useRef(revealTick);
  const consumedBeforeSelection = useRef(api.revealDone?.current ?? 0);
  const lastHandledRevealTick = useRef(0);
  const active =
    (!resolvedOutcome && docSuggestions.activeSuggestionKey === cardKey) ||
    hasActiveThread;
  useEffect(() => {
    if (!hasActiveThread)
      consumedBeforeSelection.current = api.revealDone?.current ?? 0;
    if (!hasActiveThread || !revealedHere || revealTick <= 0) return;
    if (
      targetId &&
      el.current &&
      revealTick > consumedBeforeSelection.current
    ) {
      const clear = revealComment(
        el.current,
        targetId,
        revealTick > initialRevealTick.current,
      );
      if (clear) {
        lastHandledRevealTick.current = revealTick;
        api.revealDone.current = revealTick;
        return clear;
      }
    }
    if (revealTick <= lastHandledRevealTick.current) return;
    if (api.revealDone && revealTick <= api.revealDone.current) {
      lastHandledRevealTick.current = revealTick;
      return;
    }
    lastHandledRevealTick.current = revealTick;
    if (api.revealDone) api.revealDone.current = revealTick;
    if (el.current) {
      const inPinSheet = Boolean(
        el.current.closest('[data-sheet-height="pin"]'),
      );
      scrollWithin(
        el.current,
        "nearest",
        !inPinSheet && revealTick > initialRevealTick.current,
      );
    }
    el.current?.focus({ preventScroll: true });
  }, [hasActiveThread, revealedHere, revealTick, api.revealDone, targetId]);
  const authorLabel = suggestion.authorName || "Someone";

  const primaryThread =
    pairedThreads.find((t) => t.status === "open") ?? pairedThreads[0];

  const openPairedThreadIds = () =>
    api.outsider
      ? []
      : pairedThreads
          .filter((t) => t.status === "open" && !isSending(t.id))
          .map((t) => t.id);

  const batchKey = `${api.artifactId}\0${cardKey}`;

  const resolveThreads = (ids: readonly string[]) => {
    if (api.outsider) return;
    const sid = suggestion.suggestionId;
    const authorId = suggestion.authorId;
    const existing = pendingResolveBatches.get(batchKey);
    const batch: PendingResolveBatch =
      existing && existing.pending > 0
        ? existing
        : {
            undone: false,
            pending: 0,
            inFlight: new Set(),
            resolvedChanged: new Set(),
            reopened: new Set(),
          };
    if (batch.undone) {
      batch.undone = false;
      batch.reopen = undefined;
      batch.resolvedChanged.clear();
      batch.reopened.clear();
    }
    batch.recordResolvedThread = docSuggestions.recordResolvedThread;
    batch.finishResolveThread = docSuggestions.finishResolveThread;
    // Re-claim any paired threads whose earlier resolve PATCH is still in
    // flight (e.g. Accept -> Undo -> Accept before the first PATCH settles,
    // where optimistic status is already "resolved" so openPairedThreadIds()
    // omitted them), plus any newly open paired threads.
    const newIds = ids.filter((id) => !batch.inFlight.has(id));
    const toClaim = [...batch.inFlight, ...newIds];
    if (toClaim.length > 0) {
      docSuggestions.beginResolveThreads?.(sid, authorId, toClaim);
    }
    if (newIds.length === 0) return;
    batch.pending += newIds.length;
    for (const id of newIds) {
      batch.inFlight.add(id);
    }
    pendingResolveBatches.set(batchKey, batch);
    for (const id of newIds) {
      void setStatus
        .mutateAsync({ thread: id, status: "resolved" })
        .then(({ changed }) => {
          if (!changed) return;
          if (batch.undone) {
            if (!batch.reopened.has(id)) {
              batch.reopened.add(id);
              if (batch.reopen) {
                batch.reopen(id);
              } else {
                setStatus.mutate({ thread: id, status: "open" });
              }
            }
            return;
          }
          batch.resolvedChanged.add(id);
          batch.recordResolvedThread?.(sid, authorId, id);
        })
        .catch(() => {
          // Failed write: intentionally do not record in resolvedThreadIds so
          // a later Undo never reopens a thread this action didn't resolve.
        })
        .finally(() => {
          batch.inFlight.delete(id);
          batch.finishResolveThread?.(sid, authorId, id);
          batch.pending--;
          if (
            batch.pending === 0 &&
            pendingResolveBatches.get(batchKey) === batch
          ) {
            pendingResolveBatches.delete(batchKey);
          }
        });
    }
  };

  const reopenThreads = (ids: readonly string[]) => {
    if (api.outsider) return;
    for (const id of ids) {
      setStatus.mutate({ thread: id, status: "open" });
    }
  };

  const handleAccept = () => {
    setUndoError(null);
    const toResolve = openPairedThreadIds();
    const ok = docSuggestions.accept(
      suggestion.suggestionId,
      suggestion.authorId,
    );
    if (!ok) {
      // #4232: a slide suggestion whose element or text changed since can't apply.
      if (slide) setUndoError("Can't apply because the slide changed since.");
      return;
    }
    resolveThreads(toResolve);
  };

  const handleReject = () => {
    setUndoError(null);
    const toResolve = openPairedThreadIds();
    const ok = docSuggestions.reject(
      suggestion.suggestionId,
      suggestion.authorId,
    );
    if (!ok) return;
    resolveThreads(toResolve);
  };

  const handleUndo = () => {
    setUndoError(null);
    const ok = docSuggestions.undo(
      suggestion.suggestionId,
      suggestion.authorId,
    );
    if (!ok) {
      setUndoError(
        slide
          ? "Can't undo because later edits changed this slide."
          : "Can't undo because later edits changed this text.",
      );
      return;
    }
    const batch = pendingResolveBatches.get(batchKey);
    const toReopen = new Set<string>(resolvedThreadIds ?? []);
    if (batch) {
      batch.undone = true;
      batch.reopen = (id) => {
        if (!api.outsider) setStatus.mutate({ thread: id, status: "open" });
      };
      for (const id of batch.resolvedChanged) {
        toReopen.add(id);
      }
      for (const id of toReopen) {
        batch.reopened.add(id);
      }
    }
    if (toReopen.size > 0) {
      reopenThreads([...toReopen]);
    }
  };

  const submitting = createThread.isPending || addReply.isPending;

  const submitReply = async () => {
    const body = replyText.trim();
    if (!body || submitting) return;
    setReplyError(null);
    setReplyText("");
    try {
      if (primaryThread) {
        await addReply.mutateAsync({
          thread: primaryThread.id,
          body,
          ...(api.guest ? { guestName: api.guestName.trim() } : {}),
        });
      } else {
        await createThread.mutateAsync({
          anchor: { kind: "note", suggestionId: suggestion.suggestionId },
          body,
          notifyPageAgent: false,
          ...(api.guest ? { guestName: api.guestName.trim() } : {}),
        });
      }
    } catch {
      setReplyText(body);
      setReplyError("Couldn't send reply. Try again.");
    }
  };

  const messages = pairedThreads.flatMap((t) =>
    t.comments.map((c) => ({ c, thread: t.id })),
  );
  const root = slide
    ? messages.find(({ c }) => c.id === slide.rootCommentId)
    : undefined;
  const rootLink = root && commentLink(api, root.thread, root.c.id);
  const replies = messages
    // A slide suggestion's root comment is the card itself, not a reply (#4232).
    .filter((message) => message !== root)
    .sort((a, b) => a.c.createdAt.localeCompare(b.c.createdAt));

  const summary = (
    <>
      <SuggestionByline
        className="oa-sug-head"
        at={suggestion.createdAt}
        link={rootLink}
      >
        {suggestion.authorKind === "agent" ? (
          <span className="oa-sug-av is-agent" aria-hidden="true">
            <Bot className="size-3.5" />
          </span>
        ) : (
          <span className="oa-sug-av" aria-hidden="true">
            {initials(authorLabel)}
          </span>
        )}
        <strong className="oa-sug-author">{authorLabel}</strong>
      </SuggestionByline>

      <button
        type="button"
        className="oa-sug-summary"
        disabled={Boolean(resolvedOutcome)}
        onClick={() =>
          docSuggestions.selectSuggestion(
            suggestion.suggestionId,
            suggestion.authorId,
          )
        }
      >
        {slide ? (
          <>
            <strong>{slide.context}:</strong>{" "}
            {slide.op === "text" ? (
              <>
                {suggestion.deletedText && (
                  <span className="oa-sug-del">{suggestion.deletedText}</span>
                )}
                {suggestion.deletedText && suggestion.insertedText && " "}
                {suggestion.insertedText && (
                  <span className="oa-sug-ins">{suggestion.insertedText}</span>
                )}
              </>
            ) : slide.op === "delete" ? (
              <>
                {slide.change}
                {suggestion.deletedText && (
                  <>
                    {" "}
                    <span className="oa-sug-del">{suggestion.deletedText}</span>
                  </>
                )}
              </>
            ) : (
              slide.change
            )}
          </>
        ) : suggestion.image ? (
          suggestion.image.op === "caption" ? (
            <>
              <strong>Caption:</strong>{" "}
              {suggestion.image.oldCaption ? (
                <span className="oa-sug-del">
                  {suggestion.image.oldCaption}
                </span>
              ) : (
                <em>none</em>
              )}{" "}
              &rarr;{" "}
              {suggestion.image.newCaption ? (
                <span className="oa-sug-ins">
                  {suggestion.image.newCaption}
                </span>
              ) : (
                <em>removed</em>
              )}
            </>
          ) : suggestion.image.op === "insert" ? (
            <>
              <strong>Insert image:</strong>{" "}
              <span className="oa-sug-ins">{suggestion.image.label}</span>
            </>
          ) : (
            <>
              <strong>Delete image:</strong>{" "}
              <span className="oa-sug-del">{suggestion.image.label}</span>
            </>
          )
        ) : suggestion.kind === "replace" ? (
          <>
            <strong>Replace:</strong> &ldquo;
            <span className="oa-sug-del">{suggestion.deletedText}</span>
            &rdquo; with &ldquo;
            <span className="oa-sug-ins">{suggestion.insertedText}</span>
            &rdquo;
          </>
        ) : suggestion.kind === "insert" ? (
          <>
            <strong>Insert:</strong> &ldquo;
            <span className="oa-sug-ins">{suggestion.insertedText}</span>
            &rdquo;
          </>
        ) : (
          <>
            <strong>Delete:</strong> &ldquo;
            <span className="oa-sug-del">{suggestion.deletedText}</span>
            &rdquo;
          </>
        )}
      </button>
    </>
  );

  return (
    <li
      ref={el}
      tabIndex={-1}
      className={`oa-sug-card ${active ? "is-active" : ""} ${resolvedOutcome ? "is-resolved" : ""}`}
      data-active={active ? "" : undefined}
      data-suggestion-card={suggestion.suggestionId}
      data-suggestion-author={suggestion.authorId}
      data-suggestion-kind={suggestion.kind}
      data-slide-suggestion={slide ? slide.op : undefined}
      data-suggestion-resolved={resolvedOutcome}
    >
      {rootLink ? (
        <div
          data-comment-id={rootLink.comment}
          className="grid min-w-0 grid-cols-1 gap-[7px]"
        >
          {summary}
        </div>
      ) : (
        summary
      )}

      {resolvedOutcome ? (
        <div className="oa-sug-actions">
          <span
            className={`oa-sug-pill ${resolvedOutcome === "accepted" ? "oa-sug-pill-ok" : "oa-sug-pill-muted"}`}
          >
            {resolvedOutcome === "accepted" ? "Accepted" : "Rejected"}
          </span>
          <button
            type="button"
            className="oa-sug-btn oa-sug-btn-ghost"
            data-undo={suggestion.suggestionId}
            onClick={handleUndo}
          >
            Undo
          </button>
        </div>
      ) : (
        (canAcceptReject || canWithdraw) && (
          <div className="oa-sug-actions">
            {canAcceptReject ? (
              <>
                <button
                  type="button"
                  className="oa-sug-btn oa-sug-btn-accent"
                  data-accept={suggestion.suggestionId}
                  onClick={handleAccept}
                >
                  Accept
                </button>
                <button
                  type="button"
                  className="oa-sug-btn"
                  data-reject={suggestion.suggestionId}
                  onClick={handleReject}
                >
                  Reject
                </button>
              </>
            ) : (
              <button
                type="button"
                className="oa-sug-btn"
                data-withdraw={suggestion.suggestionId}
                onClick={handleReject}
              >
                Withdraw
              </button>
            )}
          </div>
        )
      )}

      {undoError && (
        <p role="alert" className="oa-sug-reply-err">
          {undoError}
        </p>
      )}

      {(replies.length > 0 || (api.canComment && !resolvedOutcome)) && (
        <div className="oa-sug-reply">
          {replies.map(({ c, thread }) => (
            <div
              key={c.id}
              data-comment-id={c.id}
              className="oa-sug-reply-item"
            >
              <SuggestionByline
                className="oa-sug-reply-meta"
                at={c.createdAt}
                link={commentLink(api, thread, c.id)}
              >
                <span className="oa-sug-av sm" aria-hidden="true">
                  {initials(c.author.name)}
                </span>
                <strong className={api.permalinkPath ? "truncate" : undefined}>
                  {c.author.name}
                </strong>
              </SuggestionByline>
              <span className="oa-sug-reply-body">{plainCommentText(c)}</span>
            </div>
          ))}
          {api.canComment && !resolvedOutcome && (
            <form
              className="oa-sug-reply-form"
              data-reload-guard={replyText ? "draft" : undefined}
              onSubmit={(e) => {
                e.preventDefault();
                void submitReply();
              }}
            >
              <input
                type="text"
                className="oa-sug-reply-in"
                placeholder="Reply..."
                aria-label={`Reply to ${authorLabel}'s suggestion`}
                value={replyText}
                disabled={submitting}
                onChange={(e) => setReplyText(e.target.value)}
              />
              {replyText.trim().length > 0 && (
                <button
                  type="submit"
                  className="oa-sug-btn oa-sug-btn-accent"
                  disabled={submitting}
                >
                  Reply
                </button>
              )}
            </form>
          )}
          {replyError && (
            <p role="alert" className="oa-sug-reply-err">
              {replyError}
            </p>
          )}
        </div>
      )}
    </li>
  );
}
