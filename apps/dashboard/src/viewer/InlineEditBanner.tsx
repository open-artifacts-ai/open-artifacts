import type { InlineEditError } from "./useInlineEdit";

/** Exact 16x16 Pen icon from Design of Record (52wt4fx944mGy6Yd). */
export function PenIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      className={className}
      aria-hidden="true"
    >
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M11.2 2.8a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3z"
      />
    </svg>
  );
}

function SparkIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="12"
      height="12"
      className={className}
      aria-hidden="true"
    >
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M8 2.2 9.4 6.6 13.8 8 9.4 9.4 8 13.8 6.6 9.4 2.2 8 6.6 6.6z"
      />
    </svg>
  );
}

function WarnIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      className={className}
      aria-hidden="true"
    >
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M8 2.3 14 13H2zM8 6.2v3.3M8 11.4h.01"
      />
    </svg>
  );
}

export interface InlineEditBannerProps {
  active: boolean;
  flushing: boolean;
  error: InlineEditError | null;
  onAskAgent?: () => void;
  onDone: () => void;
  onRetry: () => void;
  onKeepMine: () => void;
  onReloadLatest: () => void;
}

/**
 * Slim top edit banner + error/conflict alert strips directly under TitleBar (#4143).
 * Ported directly from Design of Record (52wt4fx944mGy6Yd).
 * Silent auto-save (Q1): shows ZERO success indicator on 200; surfaces alerts ONLY on failure or 409 conflict.
 */
export function InlineEditBanner({
  active,
  flushing,
  error,
  onAskAgent,
  onDone,
  onRetry,
  onKeepMine,
  onReloadLatest,
}: InlineEditBannerProps) {
  if (!active) return null;

  return (
    <div data-oa-inline-editing="">
      <div className="oa-ie-banner" data-inline-edit-banner="">
        <div className="oa-ie-msg">
          <span className="oa-ie-dot" aria-hidden="true" />
          <span>
            <strong>Click anywhere to type.</strong> Everyone editing sees it as
            you type, and it saves as you pause. Some parts can't be edited.
          </span>
        </div>
        <div className="oa-ie-actions">
          {onAskAgent && (
            <button
              type="button"
              className="oa-ie-btn oa-ie-btn-ask"
              data-inline-edit-ask=""
              onClick={onAskAgent}
            >
              <SparkIcon />
              <span>Ask Agent</span>
            </button>
          )}
          <button
            type="button"
            className="oa-ie-btn oa-ie-btn-primary"
            data-inline-edit-done=""
            disabled={flushing}
            onClick={onDone}
          >
            {flushing ? "Saving…" : "Done"}
          </button>
        </div>
      </div>

      {error?.kind === "error" && (
        <div
          className="oa-ie-alert oa-ie-alert-err"
          role="alert"
          data-inline-edit-error=""
        >
          <div className="oa-ie-alert-msg">
            <WarnIcon />
            <span>{error.message}</span>
          </div>
          <div className="oa-ie-alert-actions">
            <button
              type="button"
              className="oa-ie-btn"
              data-inline-edit-retry=""
              disabled={flushing}
              onClick={onRetry}
            >
              Retry
            </button>
          </div>
        </div>
      )}

      {error?.kind === "conflict" && (
        <div
          className="oa-ie-alert oa-ie-alert-warn"
          role="alert"
          data-inline-edit-conflict=""
        >
          <div className="oa-ie-alert-msg">
            <WarnIcon />
            <span>{error.message}</span>
          </div>
          <div className="oa-ie-alert-actions">
            {error.currentVersion !== undefined ? (
              <button
                type="button"
                className="oa-ie-btn oa-ie-btn-primary"
                data-inline-edit-keep=""
                disabled={flushing}
                onClick={onKeepMine}
              >
                {`Keep my edits (v${error.currentVersion + 1})`}
              </button>
            ) : (
              <button
                type="button"
                className="oa-ie-btn"
                data-inline-edit-retry=""
                disabled={flushing}
                onClick={onRetry}
              >
                Retry
              </button>
            )}
            <button
              type="button"
              className="oa-ie-btn"
              data-inline-edit-reload=""
              onClick={onReloadLatest}
            >
              Reload latest
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
