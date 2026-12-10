import { type SuggestionItem, suggestionKey } from "@oa/doc-schema";
import type { CommentThread } from "@oa/shared";
import { Bot } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  isSending,
  useCreateThread,
  useReply,
  useSetThreadStatus,
} from "../../api/comments";
import type { DocSuggestionsContextValue } from "../doc/DocSuggestionsContext";
import { versionDate } from "../versionDate";
import { initials } from "./AuthorFace";
import { scrollWithin } from "./keepScroll";
import type { CommentsApi } from "./useComments";

export type RailFilter = "all" | "suggestions" | "comments";

type PendingResolveBatch = {
  undone: boolean;
  pending: number;
  resolvedChanged: Set<string>;
  reopened: Set<string>;
};

const pendingResolveBatches = new Map<string, PendingResolveBatch>();

/** Returns the paired suggestionId of a note thread, if any (#4142). */
export function threadSuggestionId(t: CommentThread): string | null {
  return t.anchor.kind === "note" && t.anchor.suggestionId
    ? t.anchor.suggestionId
    : null;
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
  const initialRevealTick = useRef(revealTick);
  const lastHandledRevealTick = useRef(0);
  const active =
    (!resolvedOutcome && docSuggestions.activeSuggestionKey === cardKey) ||
    hasActiveThread;
  useEffect(() => {
    if (!hasActiveThread || !revealedHere || revealTick <= 0) return;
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
  }, [hasActiveThread, revealedHere, revealTick, api.revealDone]);
  const authorLabel = suggestion.authorName || "Someone";
  const timeLabel = suggestion.createdAt
    ? versionDate(suggestion.createdAt)
    : "just now";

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
            resolvedChanged: new Set(),
            reopened: new Set(),
          };
    if (batch.undone) {
      batch.undone = false;
      batch.resolvedChanged.clear();
      batch.reopened.clear();
    }
    if (ids.length === 0) return;
    batch.pending += ids.length;
    pendingResolveBatches.set(batchKey, batch);
    for (const id of ids) {
      void setStatus
        .mutateAsync({ thread: id, status: "resolved" })
        .then(({ changed }) => {
          if (!changed) return;
          if (batch.undone) {
            if (!batch.reopened.has(id)) {
              batch.reopened.add(id);
              setStatus.mutate({ thread: id, status: "open" });
            }
            return;
          }
          batch.resolvedChanged.add(id);
          docSuggestions.recordResolvedThread?.(sid, authorId, id);
        })
        .catch(() => {
          // Failed write: intentionally do not record in resolvedThreadIds so
          // a later Undo never reopens a thread this action didn't resolve.
        })
        .finally(() => {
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
    if (!ok) return;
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
      setUndoError("Can't undo because later edits changed this text.");
      return;
    }
    const batch = pendingResolveBatches.get(batchKey);
    const toReopen = new Set<string>(resolvedThreadIds ?? []);
    if (batch) {
      batch.undone = true;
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
          ...(api.guest ? { guestName: api.guestName.trim() } : {}),
        });
      }
    } catch {
      setReplyText(body);
      setReplyError("Couldn't send reply. Try again.");
    }
  };

  const replies = pairedThreads
    .flatMap((t) => t.comments)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  return (
    <li
      ref={el}
      tabIndex={-1}
      className={`oa-sug-card ${active ? "is-active" : ""} ${resolvedOutcome ? "is-resolved" : ""}`}
      data-active={active ? "" : undefined}
      data-suggestion-card={suggestion.suggestionId}
      data-suggestion-author={suggestion.authorId}
      data-suggestion-kind={suggestion.kind}
      data-suggestion-resolved={resolvedOutcome}
    >
      <div className="oa-sug-head">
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
        <time
          className="oa-sug-time"
          dateTime={suggestion.createdAt || undefined}
        >
          {timeLabel}
        </time>
      </div>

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
        {suggestion.kind === "replace" ? (
          <>
            <strong>Replace:</strong> &ldquo;
            <span className="oa-sug-del">{suggestion.deletedText}</span>&rdquo;
            with &ldquo;
            <span className="oa-sug-ins">{suggestion.insertedText}</span>&rdquo;
          </>
        ) : suggestion.kind === "insert" ? (
          <>
            <strong>Insert:</strong> &ldquo;
            <span className="oa-sug-ins">{suggestion.insertedText}</span>&rdquo;
          </>
        ) : (
          <>
            <strong>Delete:</strong> &ldquo;
            <span className="oa-sug-del">{suggestion.deletedText}</span>&rdquo;
          </>
        )}
      </button>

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
          {replies.map((c) => (
            <div key={c.id} className="oa-sug-reply-item">
              <div className="oa-sug-reply-meta">
                <span className="oa-sug-av sm" aria-hidden="true">
                  {initials(c.author.name)}
                </span>
                <strong>{c.author.name}</strong>
                <time className="oa-sug-time" dateTime={c.createdAt}>
                  {versionDate(c.createdAt)}
                </time>
              </div>
              <span className="oa-sug-reply-body">{c.body}</span>
            </div>
          ))}
          {api.canComment && !resolvedOutcome && (
            <form
              className="oa-sug-reply-form"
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
