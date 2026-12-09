import type { InlineEditEditorPresence } from "@oa/shared";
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

function CodeIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      className={className}
      aria-hidden="true"
    >
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"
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
  /** Active edit surface: direct inline editing or raw CodeMirror 6 source (#4143 Slice 4). */
  mode?: "inline" | "source";
  /** True when the artifact supports switching between direct inline edit and Edit source (HTML / Markdown). */
  canSwitchMode?: boolean;
  flushing: boolean;
  error: InlineEditError | null;
  /** Connected live editors in the InlineEditRoom (#4143 Slice 3). */
  editors?: readonly InlineEditEditorPresence[];
  /** Current client's editorKey inside `editors`. */
  selfEditorKey?: string | null;
  onAskAgent?: () => void;
  onToggleSource?: () => void;
  onDone: () => void;
  onRetry: () => void;
  onKeepMine: () => void;
  onReloadLatest: () => void;
}

const MAX_VISIBLE_AVATARS = 4;

/**
 * Slim top edit banner + error/conflict alert strips directly under TitleBar (#4143).
 * Ported directly from Design of Record (52wt4fx944mGy6Yd).
 * Silent auto-save (Q1): shows ZERO success indicator on 200; surfaces alerts ONLY on failure or 409 conflict.
 * Live presence (Q2): renders collaborator avatar pill (`AR LU  2 editing live`) when >= 1 collaborator is connected.
 * Edit Source toggle (Q3): switches between direct inline editing and lazy CodeMirror 6 raw source editing.
 */
export function InlineEditBanner({
  active,
  mode = "inline",
  canSwitchMode = false,
  flushing,
  error,
  editors = [],
  selfEditorKey = null,
  onAskAgent,
  onToggleSource,
  onDone,
  onRetry,
  onKeepMine,
  onReloadLatest,
}: InlineEditBannerProps) {
  if (!active) return null;

  const isSource = mode === "source";
  const remoteEditors = editors.filter((e) => e.editorKey !== selfEditorKey);
  const selfEditor = editors.find((e) => e.editorKey === selfEditorKey) ?? null;
  // Show collaborator presence chip when >= 1 collaborator is connected alongside you (2+ editing live).
  const showPresence = !isSource && remoteEditors.length >= 1;
  // Order remote collaborators first, self last — matches mock `AR LU  2 editing live`.
  const orderedEditors = selfEditor
    ? [...remoteEditors, selfEditor]
    : [...remoteEditors];
  const visibleAvatars = orderedEditors.slice(0, MAX_VISIBLE_AVATARS);
  const extraCount = Math.max(0, orderedEditors.length - visibleAvatars.length);
  const presenceNames = orderedEditors.map((e) => e.displayName).join(", ");
  const totalCount = orderedEditors.length;

  return (
    <div data-oa-inline-editing="">
      <div
        className="oa-ie-banner"
        data-inline-edit-banner=""
        data-inline-edit-mode={mode}
      >
        <div className="oa-ie-msg">
          <span className="oa-ie-dot" aria-hidden="true" />
          {isSource ? (
            <span>
              <strong>Editing raw source.</strong> Saves as you pause.
            </span>
          ) : (
            <span>
              <strong>Click anywhere to type.</strong> Everyone editing sees it
              as you type, and it saves as you pause. Some parts can't be
              edited.
            </span>
          )}
        </div>
        <div className="oa-ie-actions">
          {showPresence && (
            <output
              className="oa-ie-presence"
              data-inline-edit-presence=""
              title={`Editing live: ${presenceNames}`}
              aria-label={`${totalCount} editing live: ${presenceNames}`}
            >
              <span className="oa-ie-av-stack" aria-hidden="true">
                {visibleAvatars.map((ed) => {
                  const isSelf = ed.editorKey === selfEditorKey;
                  return (
                    <span
                      key={ed.editorKey}
                      className={`oa-ie-av ${isSelf ? "oa-ie-av-self" : "oa-ie-av-collab"}`}
                      style={
                        isSelf
                          ? undefined
                          : ({
                              "--oa-av-color": ed.color,
                            } as React.CSSProperties)
                      }
                    >
                      {ed.initials}
                    </span>
                  );
                })}
                {extraCount > 0 && (
                  <span className="oa-ie-av oa-ie-av-extra">+{extraCount}</span>
                )}
              </span>
              <span className="oa-ie-presence-full">
                {totalCount} editing live
              </span>
              <span className="oa-ie-presence-short">{totalCount} live</span>
            </output>
          )}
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
          {canSwitchMode && onToggleSource && (
            <button
              type="button"
              className="oa-ie-btn oa-ie-btn-source"
              data-inline-edit-source-toggle=""
              aria-pressed={isSource}
              disabled={flushing}
              onClick={onToggleSource}
            >
              <CodeIcon />
              <span className="oa-ie-source-full">
                {isSource ? "Inline edit" : "Edit source"}
              </span>
              <span className="oa-ie-source-short">
                {isSource ? "Inline" : "Source"}
              </span>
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
