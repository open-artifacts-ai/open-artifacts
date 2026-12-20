import { useEffect, useRef, useState } from "react";
import type { DesktopTabSummary } from "../../main/tab-manager.ts";
import { useDialogFocusTrap } from "../hooks/useDialogFocusTrap.ts";

export interface QuitGuardDialogProps {
  closingTab?: boolean;
  dirtyTabs: readonly DesktopTabSummary[];
  initialRemainingSeconds?: number;
  remainingSeconds?: number;
  autoCountdown?: boolean;
  onCancel: () => void;
  onQuitAnyway: () => void;
  onWaitAndSave: () => void;
}

/**
 * 3-Second Unsaved Quit Guard modal matching Edge-States Companion DoR v2 #5b.
 */
export function QuitGuardDialog({
  dirtyTabs,
  closingTab,
  initialRemainingSeconds,
  remainingSeconds,
  autoCountdown = true,
  onCancel,
  onQuitAnyway,
  onWaitAndSave,
}: QuitGuardDialogProps) {
  const startSeconds = Math.max(
    0,
    Math.floor(initialRemainingSeconds ?? remainingSeconds ?? 3),
  );
  const [remaining, setRemaining] = useState(startSeconds);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocusTrap(dialogRef, true, onCancel);

  useEffect(() => {
    setRemaining(startSeconds);
  }, [startSeconds]);

  useEffect(() => {
    if (!autoCountdown || startSeconds <= 0) return;
    const id = window.setInterval(() => {
      setRemaining((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [autoCountdown, startSeconds]);

  return (
    <div className="oa-glass-scrim">
      <div
        ref={dialogRef}
        className="oa-native-dialog"
        style={{ minWidth: 0, maxHeight: "100%" }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="oa-quit-guard-title"
      >
        <h2 id="oa-quit-guard-title">
          Finish saving edits before{" "}
          {closingTab ? "closing this tab" : "quitting"}?
        </h2>

        <div
          style={{
            display: "grid",
            minWidth: 0,
            minHeight: 0,
            overflowY: "auto",
            overflowX: "hidden",
            gridTemplateColumns: "minmax(0, 1fr)",
            gap: 6,
          }}
        >
          {dirtyTabs.map((tab) => (
            <div
              key={tab.id}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                minWidth: 0,
                overflow: "hidden",
                gap: 8,
                padding: "9px 11px",
                borderRadius: "var(--oa-radius-md)",
                background: "var(--oa-surface-2)",
                border: "1px solid var(--oa-divider)",
                fontSize: "var(--oa-text-sm)",
              }}
            >
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 7,
                  fontWeight: 600,
                  minWidth: 0,
                  overflow: "hidden",
                }}
              >
                <span className="oa-dot dirty" aria-hidden="true" />
                <span
                  style={{
                    minWidth: 0,
                    overflow: "hidden",
                    whiteSpace: "nowrap",
                    textOverflow: "ellipsis",
                  }}
                  title={tab.title}
                >
                  {tab.title}
                </span>
              </span>
              <span
                style={{
                  flexShrink: 0,
                  fontSize: "var(--oa-text-xs)",
                  color: "var(--oa-text-muted)",
                }}
              >
                Unsaved
              </span>
            </div>
          ))}
        </div>

        <p>
          Wait for your edits to finish saving, then try again. Unsaved changes
          may be lost if you continue.
        </p>

        <div className="oa-dialog-actions">
          <button type="button" className="oa-btn ghost sm" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="oa-btn sm" onClick={onQuitAnyway}>
            {closingTab ? "Close" : "Quit"} anyway
          </button>
          <button
            type="button"
            className="oa-btn accent sm"
            onClick={onWaitAndSave}
          >
            {remaining > 0 ? `Wait & save (${remaining}s)` : "Wait & save"}
          </button>
        </div>
      </div>
    </div>
  );
}
