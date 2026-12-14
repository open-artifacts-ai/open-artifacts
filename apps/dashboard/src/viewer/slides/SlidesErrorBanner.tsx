import type { SlidesEditError } from "./useSlidesEditor";

export interface SlidesErrorBannerProps {
  /** `suggestion`: a Suggesting-mode post failed (#4232 Slice 3); message only. */
  error: SlidesEditError | { kind: "suggestion"; message: string } | null;
  flushing?: boolean;
  onRetry: () => void;
  onKeepMine: () => void;
  onReloadLatest: () => void;
  onOpenSource?: () => void;
}

/**
 * Silent auto-save alert bar (#4139, #4232).
 * Renders NOTHING on normal/idle/saving/saved states — surfaces an alert ONLY
 * when a save fails or hits a 409 version conflict.
 */
export function SlidesErrorBanner({
  error,
  flushing = false,
  onRetry,
  onKeepMine,
  onReloadLatest,
  onOpenSource,
}: SlidesErrorBannerProps) {
  if (!error) return null;

  return (
    <div
      className="oa-slides-error-bar"
      role="alert"
      data-slides-error-banner=""
      data-error-kind={error.kind}
    >
      <span className="oa-slides-error-msg">{error.message}</span>
      <div className="oa-slides-error-acts">
        {error.kind === "conflict" ? (
          <>
            <button
              type="button"
              className="oa-slides-error-btn primary"
              data-slides-keep-mine=""
              disabled={flushing}
              onClick={onKeepMine}
            >
              Keep mine
            </button>
            <button
              type="button"
              className="oa-slides-error-btn"
              data-slides-reload-latest=""
              disabled={flushing}
              onClick={onReloadLatest}
            >
              Reload latest
            </button>
          </>
        ) : error.kind === "suggestion" ? null : error.kind ===
          "unsupported_layout" ? (
          <>
            {onOpenSource && (
              <button
                type="button"
                className="oa-slides-error-btn primary"
                data-slides-open-source=""
                onClick={onOpenSource}
              >
                Open Source
              </button>
            )}
          </>
        ) : (
          <>
            <button
              type="button"
              className="oa-slides-error-btn primary"
              data-slides-retry=""
              disabled={flushing}
              onClick={onRetry}
            >
              Retry
            </button>
            <button
              type="button"
              className="oa-slides-error-btn"
              data-slides-reload-latest=""
              disabled={flushing}
              onClick={onReloadLatest}
            >
              Reload latest
            </button>
          </>
        )}
      </div>
    </div>
  );
}
