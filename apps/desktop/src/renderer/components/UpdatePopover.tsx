import type { RefObject } from "react";
import type { UpdateBannerState } from "../types.ts";

export interface UpdatePopoverProps {
  updateState: Exclude<UpdateBannerState, { status: "idle" }>;
  popoverRef?: RefObject<HTMLDivElement | null>;
  onLater: () => void;
  onRestartToUpdate: () => void;
}

/**
 * Compact frosted Auto-Update card matching Edge-States Companion DoR v2 #6
 * (Ready with release notes + Restart to update, or silent Downloading progress).
 */
export function UpdatePopover({
  updateState,
  popoverRef,
  onLater,
  onRestartToUpdate,
}: UpdatePopoverProps) {
  if (updateState.status === "downloading") {
    const pct = Math.max(0, Math.min(100, Math.round(updateState.percent)));
    return (
      <div
        ref={popoverRef}
        className="oa-popover update-pop"
        role="dialog"
        aria-label={`Downloading v${updateState.version}`}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <strong style={{ fontSize: "var(--oa-text-sm)", fontWeight: 600 }}>
            Downloading v{updateState.version}
          </strong>
          <span className="oa-pill acc">{pct}%</span>
        </div>
        <div
          className="oa-prog-track"
          role="progressbar"
          aria-label={`Download progress for Open Artifacts ${updateState.version}`}
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="oa-prog-fill" style={{ width: `${pct}%` }} />
        </div>
        <div
          style={{
            fontSize: "var(--oa-text-xs)",
            color: "var(--oa-text-muted)",
          }}
        >
          Downloading quietly in the background. Keep writing without
          interruption.
        </div>
      </div>
    );
  }

  const notes = Array.isArray(updateState.releaseNotes)
    ? updateState.releaseNotes
    : [];

  return (
    <div
      ref={popoverRef}
      className="oa-popover update-pop"
      role="dialog"
      aria-label={`Open Artifacts ${updateState.version} ready`}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        }}
      >
        <strong style={{ fontSize: "var(--oa-text-md)", fontWeight: 600 }}>
          Open Artifacts {updateState.version}
        </strong>
        <span className="oa-pill ok">Ready</span>
      </div>
      {notes.length > 0 && (
        <ul
          style={{
            margin: 0,
            paddingLeft: 16,
            fontSize: "var(--oa-text-xs)",
            color: "var(--oa-text-2)",
            display: "grid",
            gap: 3,
          }}
        >
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      <div
        style={{
          fontSize: "var(--oa-text-xs)",
          color: "var(--oa-text-muted)",
        }}
      >
        Open tabs and Docs restore automatically.
      </div>
      <div
        style={{
          display: "flex",
          justifyContent: "flex-end",
          gap: 6,
          marginTop: 2,
        }}
      >
        <button type="button" className="oa-btn ghost sm" onClick={onLater}>
          Later
        </button>
        <button
          type="button"
          className="oa-btn accent sm"
          onClick={onRestartToUpdate}
        >
          Restart to update
        </button>
      </div>
    </div>
  );
}
