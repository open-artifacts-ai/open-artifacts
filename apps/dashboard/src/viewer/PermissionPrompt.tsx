import {
  type PermissionKey,
  type PermissionStatus,
  permissionPromptTitle,
} from "./permissionRequests";
import "./permissionRequests.css";

/** The shield from DoR KM84VGVaxBGjbJgC v3. */
function ShieldIcon() {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
    >
      <path d="M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM12 8v5m0 3v.2" />
    </svg>
  );
}

/**
 * One short row below the toolbar. It names the request, or gives the count,
 * and sends the person to the switches in Share. Nothing here grants. The
 * region stays mounted so a late request is announced politely, without
 * moving focus.
 */
export function PermissionPrompt({
  requested,
  visible,
  status,
  shareOpen,
  onReview,
  onDismiss,
  onClearStatus,
}: {
  requested: readonly PermissionKey[];
  visible: boolean;
  status: PermissionStatus | null;
  shareOpen: boolean;
  onReview: (button: HTMLButtonElement) => void;
  onDismiss: () => void;
  onClearStatus: () => void;
}) {
  const showRequests = requested.length > 0 && visible;
  const showConfirmation = !showRequests && status?.tone === "ok" && !shareOpen;
  return (
    <div className="oa-perm-cue" aria-live="polite" data-permission-cue="">
      {showRequests && (
        <div className="oa-perm-notice" data-permission-prompt="">
          <ShieldIcon />
          <div className="words">
            <b>{permissionPromptTitle(requested)}</b>
            <span className="wide">
              {" "}
              · Review what this page can save or see.
            </span>
          </div>
          <button
            type="button"
            data-permission-review=""
            onClick={(e) => onReview(e.currentTarget)}
          >
            Review
          </button>
          <button
            type="button"
            className="x"
            aria-label="Dismiss permission notice"
            onClick={onDismiss}
          >
            ×
          </button>
        </div>
      )}
      {showConfirmation && status && (
        <div className="oa-perm-notice success">
          <span className="words">{status.text}</span>
          <button
            type="button"
            className="x"
            aria-label="Dismiss confirmation"
            onClick={onClearStatus}
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
}
