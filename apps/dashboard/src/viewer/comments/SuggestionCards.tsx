import { type SuggestionItem, suggestionKey } from "@oa/doc-schema";
import type { CommentThread } from "@oa/shared";
import { Bot } from "lucide-react";
import { useState } from "react";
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
import { versionDate } from "../versionDate";
import { initials } from "./AuthorFace";
import type { CommentsApi } from "./useComments";

export type RailFilter = "all" | "suggestions" | "comments";

type PendingResolveBatch = {
  undone: boolean;
  pending: number;
  resolvedChanged: Set<string>;
  reopened: Set<string>;
  reopen?: (threadId: string) => void;
};

const pendingResolveBatches = new Map<string, PendingResolveBatch>();

/** Returns the paired suggestionId of a note thread, if any (#4142). */
export function threadSuggestionId(t: CommentThread): string | null {
  return t.anchor.kind === "note" && t.anchor.suggestionId
    ? t.anchor.suggestionId
    : null;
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
  const activeCounts = new Map<string, number>();
  for (const s of suggestions) {
    activeCounts.set(
      s.suggestionId,
      (activeCounts.get(s.suggestionId) ?? 0) + 1,
    );
  }
  const uniqueActiveIds = new Set<string>();
  for (const [sid, count] of activeCounts) {
    if (count === 1) uniqueActiveIds.add(sid);
  }
  const pendingResolveById = new Map<string, string>();
  for (const r of resolvedSuggestions) {
    for (const tid of r.pendingResolveThreadIds ?? []) {
      pendingResolveById.set(tid, r.suggestion.suggestionId);
    }
  }
  if (uniqueActiveIds.size === 0 && pendingResolveById.size === 0) return 0;
  return threads.filter((t) => {
    if (t.status !== "open") return false;
    const sid = threadSuggestionId(t);
    if (sid === null) return false;
    if (pendingResolveById.get(t.id) === sid) return true;
    return uniqueActiveIds.has(sid);
  }).length;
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
  const cardKey = suggestionKey(suggestion.suggestionId, suggestion.authorId);
  const active =
    !resolvedOutcome && docSuggestions.activeSuggestionKey === cardKey;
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
      batch.reopen = undefined;
      batch.resolvedChanged.clear();
      batch.reopened.clear();
    }
    if (ids.length === 0) return;
    docSuggestions.beginResolveThreads?.(sid, authorId, ids);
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
              if (batch.reopen) {
                batch.reopen(id);
              } else {
                setStatus.mutate({ thread: id, status: "open" });
              }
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
          docSuggestions.finishResolveThread?.(sid, authorId, id);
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
      className={`oa-sug-card ${active ? "is-active" : ""} ${resolvedOutcome ? "is-resolved" : ""}`}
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
