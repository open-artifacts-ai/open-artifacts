import type { DesktopTabSummary } from "../../main/tab-manager.ts";

export interface QuitGuardDialogProps {
  dirtyTabs: readonly DesktopTabSummary[];
  remainingSeconds?: number;
  onCancel: () => void;
  onQuitAnyway: () => void;
  onWaitAndSave: () => void;
}

/**
 * 3-Second Unsaved Quit Guard modal matching Edge-States Companion DoR v2 #5b.
 */
export function QuitGuardDialog({
  dirtyTabs,
  remainingSeconds = 2,
  onCancel,
  onQuitAnyway,
  onWaitAndSave,
}: QuitGuardDialogProps) {
  return (
    <div className="oa-glass-scrim">
      <div
        className="oa-native-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="oa-quit-guard-title"
      >
        <h3 id="oa-quit-guard-title">Finish saving edits before quitting?</h3>

        <div style={{ display: "grid", gap: 6 }}>
          {dirtyTabs.map((tab) => (
            <div
              key={tab.id}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "9px 11px",
                borderRadius: 8,
                background: "var(--oa-surface-2)",
                border: "1px solid var(--oa-divider)",
                fontSize: 12.5,
              }}
            >
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 7,
                  fontWeight: 600,
                  minWidth: 0,
                }}
              >
                <span className="oa-dot dirty" aria-hidden="true" />
                <span className="oa-tab-lbl">{tab.title}</span>
              </span>
              <span style={{ fontSize: 11.5, color: "var(--oa-text-muted)" }}>
                Syncing ({remainingSeconds}s ago)
              </span>
            </div>
          ))}
        </div>

        <p>
          Open Artifacts is flushing your latest edits to the cloud. Wait a
          moment to finish syncing, or quit now (offline edits stay cached
          locally for next launch).
        </p>

        <div className="oa-dialog-actions">
          <button type="button" className="oa-btn ghost sm" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="oa-btn sm" onClick={onQuitAnyway}>
            Quit anyway
          </button>
          <button
            type="button"
            className="oa-btn accent sm"
            onClick={onWaitAndSave}
          >
            Wait &amp; save ({remainingSeconds}s)
          </button>
        </div>
      </div>
    </div>
  );
}
