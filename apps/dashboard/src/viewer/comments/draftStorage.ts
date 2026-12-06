// #3999: persist unsent comment & reply drafts in sessionStorage keyed by
// (artifactId, threadId) so live version swaps (v1 -> v2) never drop typed words.

const DRAFT_PREFIX = "oa:comment-draft:v1:";

/**
 * Storage key for an unsent draft. `threadId` is the thread's id for replies,
 * `"__note__"` for whole-page notes, or `"__new__"` for selection/pin drafts.
 */
export function commentDraftKey(
  artifactId: string,
  threadId: string | null,
): string {
  return `${DRAFT_PREFIX}${artifactId}:${threadId ?? "__note__"}`;
}

export function loadCommentDraft(
  artifactId: string,
  threadId: string | null,
): string {
  try {
    return (
      window.sessionStorage.getItem(commentDraftKey(artifactId, threadId)) ?? ""
    );
  } catch {
    return "";
  }
}

export function saveCommentDraft(
  artifactId: string,
  threadId: string | null,
  text: string,
): void {
  try {
    const key = commentDraftKey(artifactId, threadId);
    if (text === "") window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, text);
  } catch {
    // Private mode or storage disabled: fail silently.
  }
}

export function clearCommentDraft(
  artifactId: string,
  threadId: string | null,
): void {
  try {
    window.sessionStorage.removeItem(commentDraftKey(artifactId, threadId));
  } catch {
    // Ignore storage errors.
  }
}
