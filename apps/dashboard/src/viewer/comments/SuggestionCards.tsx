import type { SuggestionItem } from "@oa/doc-schema";
import type { CommentThread } from "@oa/shared";
import { Bot } from "lucide-react";
import { useState } from "react";
import {
  useCreateThread,
  useReply,
  useSetThreadStatus,
} from "../../api/comments";
import type { DocSuggestionsContextValue } from "../doc/DocSuggestionsContext";
import { versionDate } from "../versionDate";
import { initials } from "./AuthorFace";
import type { CommentsApi } from "./useComments";

export type RailFilter = "all" | "suggestions" | "comments";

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
 * (Commenter's own suggestion), and threaded replies backed by a paired
 * comment thread (`anchor: { kind: "note", suggestionId }`).
 */
export function SuggestionCard({
  suggestion,
  pairedThread,
  api,
  docSuggestions,
}: {
  suggestion: SuggestionItem;
  pairedThread: CommentThread | undefined;
  api: CommentsApi;
  docSuggestions: DocSuggestionsContextValue;
}) {
  const [replyText, setReplyText] = useState("");
  const [replyError, setReplyError] = useState<string | null>(null);
  const createThread = useCreateThread(api.artifactId, api.guest);
  const addReply = useReply(api.artifactId, api.guest);
  const setStatus = useSetThreadStatus(api.artifactId);

  const isOwn =
    docSuggestions.viewerId !== null &&
    suggestion.authorId === docSuggestions.viewerId;
  const canAcceptReject = docSuggestions.canEdit;
  const canWithdraw = !canAcceptReject && docSuggestions.canComment && isOwn;
  const active = docSuggestions.activeSuggestionId === suggestion.suggestionId;
  const authorLabel = suggestion.authorName || "Someone";
  const timeLabel = suggestion.createdAt
    ? versionDate(suggestion.createdAt)
    : "just now";

  const resolvePaired = () => {
    if (pairedThread && pairedThread.status === "open" && !api.outsider) {
      setStatus.mutate({ thread: pairedThread.id, status: "resolved" });
    }
  };

  const handleAccept = () => {
    docSuggestions.accept(suggestion.suggestionId);
    resolvePaired();
  };

  const handleReject = () => {
    docSuggestions.reject(suggestion.suggestionId);
    resolvePaired();
  };

  const submitting = createThread.isPending || addReply.isPending;

  const submitReply = async () => {
    const body = replyText.trim();
    if (!body || submitting) return;
    setReplyError(null);
    setReplyText("");
    try {
      if (pairedThread) {
        await addReply.mutateAsync({
          thread: pairedThread.id,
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

  const replies = pairedThread?.comments ?? [];

  return (
    <li
      className={`oa-sug-card ${active ? "is-active" : ""}`}
      data-suggestion-card={suggestion.suggestionId}
      data-suggestion-kind={suggestion.kind}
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
        onClick={() => docSuggestions.selectSuggestion(suggestion.suggestionId)}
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

      {(canAcceptReject || canWithdraw) && (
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
      )}

      {(replies.length > 0 || api.canComment) && (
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
          {api.canComment && (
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
