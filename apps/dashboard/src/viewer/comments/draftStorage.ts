// #3999: persist unsent comment & reply drafts in sessionStorage keyed by
// (viewerId, artifactId, threadId) so live version swaps (v1 -> v2) never drop
// typed words and drafts never leak across signed-in users or guests.

const DRAFT_PREFIX_BASE = "oa:comment-draft:";
const DRAFT_PREFIX = `${DRAFT_PREFIX_BASE}v1:`;

/**
 * Storage key for an unsent draft. `threadId` is the thread's id for replies,
 * `"__note__"` for whole-page notes, or `"__new__"` for selection/pin drafts.
 */
export function commentDraftKey(
  artifactId: string,
  threadId: string | null,
  viewerId?: string | null,
): string {
  return `${DRAFT_PREFIX}${viewerId || "anon"}:${artifactId}:${threadId ?? "__note__"}`;
}

/** Mobile Comments unmounts its composers while the sheet is closed. */
export function hasCommentDraft(artifactId: string, viewerId: string): boolean {
  const prefix = commentDraftKey(artifactId, "", viewerId);
  try {
    return Object.keys(window.sessionStorage).some((key) =>
      key.startsWith(prefix),
    );
  } catch {
    return false;
  }
}

export function loadCommentDraft(
  artifactId: string,
  threadId: string | null,
  viewerId?: string | null,
): string {
  try {
    return (
      window.sessionStorage.getItem(
        commentDraftKey(artifactId, threadId, viewerId),
      ) ?? ""
    );
  } catch {
    return "";
  }
}

export function saveCommentDraft(
  artifactId: string,
  threadId: string | null,
  text: string,
  viewerId?: string | null,
): void {
  try {
    const key = commentDraftKey(artifactId, threadId, viewerId);
    if (text === "") window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, text);
  } catch {
    // Private mode or storage disabled: fail silently.
  }
}

export function clearCommentDraft(
  artifactId: string,
  threadId: string | null,
  viewerId?: string | null,
): void {
  try {
    window.sessionStorage.removeItem(
      commentDraftKey(artifactId, threadId, viewerId),
    );
  } catch {
    // Ignore storage errors.
  }
}

/** Removes every persisted comment draft from sessionStorage (called on sign-out). */
export function clearAllCommentDrafts(): void {
  try {
    for (const k of Object.keys(window.sessionStorage)) {
      if (k.startsWith(DRAFT_PREFIX_BASE)) {
        window.sessionStorage.removeItem(k);
      }
    }
  } catch {
    // Ignore storage errors.
  }
}
