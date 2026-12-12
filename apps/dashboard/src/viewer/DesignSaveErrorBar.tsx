export interface DesignSaveErrorBarProps {
  /** Nothing renders without an error (#4139: saving is silent). */
  error: { kind: "conflict" | "error"; message: string } | null;
  /** Name of the page, board or layer the change touched. */
  target?: string;
  /** Version another collaborator published, when the 409 names it. */
  currentVersion?: number;
  busy?: boolean;
  retryLabel?: string;
  onRetry?: () => void;
  reviewLabel?: string;
  onReview?: () => void;
  onDiscard: () => void;
  onReloadLatest: () => void;
}

/** Full-width alert bar for a failed or conflicting Canvas save (#4139, #4246). */
export function DesignSaveErrorBar({
  error,
  target,
  currentVersion,
  busy = false,
  retryLabel = "Retry",
  onRetry,
  reviewLabel = "Review current layer",
  onReview,
  onDiscard,
  onReloadLatest,
}: DesignSaveErrorBarProps) {
  if (!error) return null;
  const conflict = error.kind === "conflict";
  const edited = target ? ` while you edited ${target}` : "";
  return (
    <div
      className="oa-save-error-bar"
      role="alert"
      data-design-save-error=""
      data-error-kind={error.kind}
    >
      <span className="oa-save-error-msg">
        {conflict ? (
          <>
            <strong>Save conflict (409):</strong>{" "}
            {currentVersion === undefined
              ? "Another collaborator published a newer version"
              : `Another collaborator published v${currentVersion}`}
            {edited}.
          </>
        ) : (
          error.message
        )}
      </span>
      <div className="oa-save-error-acts">
        {onRetry && (
          <button
            type="button"
            className="oa-save-error-btn primary"
            data-design-retry=""
            disabled={busy}
            onClick={onRetry}
          >
            {retryLabel}
          </button>
        )}
        <button
          type="button"
          className={`oa-save-error-btn${onRetry ? "" : " primary"}`}
          data-design-reload-latest=""
          disabled={busy}
          onClick={onReloadLatest}
        >
          Reload latest
        </button>
        {onReview && (
          <button
            type="button"
            className="oa-save-error-btn"
            data-design-review=""
            onClick={onReview}
          >
            {reviewLabel}
          </button>
        )}
        <button
          type="button"
          className="oa-save-error-btn"
          data-design-discard=""
          disabled={busy}
          onClick={onDiscard}
        >
          Discard change
        </button>
      </div>
    </div>
  );
}
