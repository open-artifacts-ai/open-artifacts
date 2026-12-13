import { useCallback, useRef, useState } from "react";
import { useDialogFocusTrap } from "../hooks/useDialogFocusTrap.ts";
import type { DesktopOs, SyncedFolderState } from "../types.ts";
import { UiIcon } from "./Icons.tsx";

export interface SyncedFolderPanelProps {
  os: DesktopOs;
  folder: SyncedFolderState;
  unlinkConfirmOpenDefault?: boolean;
  onReveal?: (folderId: string) => void;
  onNewDoc?: (folderId: string) => void;
  onResume?: (folderId: string) => void;
  onRetryNow?: (folderId: string) => void;
  onConfirmUnlink?: (folderId: string) => void;
}

/**
 * Synced local folder status & edge-state panel matching Edge-States Companion DoR v2 #3:
 * skipped safety/size/symlink files, empty drop zone, paused + server-unreachable retry,
 * and non-destructive unlink confirmation dialog.
 */
export function SyncedFolderPanel({
  os,
  folder,
  unlinkConfirmOpenDefault = false,
  onReveal,
  onNewDoc,
  onResume,
  onRetryNow,
  onConfirmUnlink,
}: SyncedFolderPanelProps) {
  const [confirmingUnlink, setConfirmingUnlink] = useState(
    unlinkConfirmOpenDefault,
  );
  const unlinkDialogRef = useRef<HTMLDivElement | null>(null);
  const closeUnlinkDialog = useCallback(() => setConfirmingUnlink(false), []);

  useDialogFocusTrap(unlinkDialogRef, confirmingUnlink, closeUnlinkDialog);

  const revealLabel = os === "mac" ? "Reveal in Finder" : "Show in Explorer";
  const skippedFiles = Array.isArray(folder.skippedFiles)
    ? folder.skippedFiles
    : [];
  const isEmpty = folder.syncedCount === 0 && skippedFiles.length === 0;

  return (
    <section
      className="oa-panel-body oa-folder-panel"
      aria-label={`${folder.name} local folder sync`}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <h1
            style={{
              margin: 0,
              fontSize: 18,
              fontWeight: 700,
              letterSpacing: "-0.02em",
            }}
          >
            {folder.name}
          </h1>
          <div style={{ fontSize: 12, color: "var(--oa-text-muted)" }}>
            <code>{folder.localPath}</code> · Edits merge automatically; other
            files keep Version History
          </div>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button
            type="button"
            className="oa-btn sm"
            disabled={!onReveal}
            onClick={() => onReveal?.(folder.id)}
          >
            {revealLabel}
          </button>
          <button
            type="button"
            className="oa-btn sm"
            disabled={!onConfirmUnlink}
            onClick={() => setConfirmingUnlink(true)}
          >
            Stop syncing...
          </button>
        </div>
      </div>

      {folder.status === "paused" && (
        <div className="oa-banner warn" role="status">
          <div>
            <strong>Sync paused</strong>
            <div style={{ fontSize: 12 }}>
              Local edits stay saved on disk. Resume anytime and edits merge
              automatically.
            </div>
          </div>
          <button
            type="button"
            className="oa-btn accent sm"
            disabled={!onResume}
            onClick={() => onResume?.(folder.id)}
          >
            Resume sync
          </button>
        </div>
      )}

      {folder.serverUnreachable && (
        <div className="oa-banner err" role="alert">
          <div>
            <strong>Could not reach server</strong>
            <div style={{ fontSize: 12 }}>
              Retrying automatically in{" "}
              {folder.serverUnreachable.retryInSeconds}s ·{" "}
              {folder.serverUnreachable.queuedEdits} local edits queued safely.
            </div>
          </div>
          <button
            type="button"
            className="oa-btn sm"
            disabled={!onRetryNow}
            onClick={() => onRetryNow?.(folder.id)}
          >
            Retry now
          </button>
        </div>
      )}

      {skippedFiles.length > 0 && (
        <div
          className="oa-banner warn"
          role="status"
          style={{
            flexDirection: "column",
            alignItems: "stretch",
            gap: 8,
          }}
        >
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <strong>
              {skippedFiles.length} files skipped for safety (your other{" "}
              {folder.syncedCount} files are synced)
            </strong>
            <span className="oa-pill warn">Auto-ignored</span>
          </div>
          <div
            style={{
              display: "grid",
              gap: 5,
              paddingTop: 7,
              borderTop:
                "1px solid color-mix(in srgb, var(--oa-warning) 24%, transparent)",
              fontSize: 12,
            }}
          >
            {skippedFiles.map((entry) => (
              <div
                key={entry.path}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 8,
                  overflowWrap: "anywhere",
                }}
              >
                <code style={{ flexShrink: 0, maxWidth: "50%" }}>
                  {entry.path}
                </code>
                <span>{entry.reason}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {isEmpty && (
        <div className="oa-empty-drop">
          <div className="oa-app-tile">
            <UiIcon
              name="folder"
              size={26}
              style={{ color: "var(--oa-accent-fg)" }}
            />
          </div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>
            This synced folder is empty
          </div>
          <div
            style={{
              fontSize: 13,
              color: "var(--oa-text-2)",
              maxWidth: 400,
            }}
          >
            Drop a <code>.md</code>, <code>.html</code>, <code>.pdf</code>, or
            image file into <code>{folder.localPath}</code> to publish and keep
            it synced with Open Artifacts.
          </div>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              justifyContent: "center",
              gap: 8,
              marginTop: 4,
            }}
          >
            <button
              type="button"
              className="oa-btn accent"
              disabled={!onReveal}
              onClick={() => onReveal?.(folder.id)}
            >
              {revealLabel}
            </button>
            <button
              type="button"
              className="oa-btn"
              disabled={!onNewDoc}
              onClick={() => onNewDoc?.(folder.id)}
            >
              New Doc here
            </button>
          </div>
        </div>
      )}

      {confirmingUnlink && (
        <div className="oa-glass-scrim">
          <div
            ref={unlinkDialogRef}
            className="oa-native-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="oa-unlink-title"
          >
            <div className="oa-unlink-copy">
              <h2 id="oa-unlink-title">Stop syncing "{folder.name}"?</h2>
              <p>
                Your local files in <code>{folder.localPath}</code> and your
                artifacts in Open Artifacts will{" "}
                <strong>both stay untouched</strong>. Future changes will simply
                stop syncing.
              </p>
            </div>
            <div className="oa-dialog-actions">
              <button
                type="button"
                className="oa-btn"
                onClick={closeUnlinkDialog}
              >
                Cancel
              </button>
              <button
                type="button"
                className="oa-btn danger"
                disabled={!onConfirmUnlink}
                onClick={() => {
                  setConfirmingUnlink(false);
                  onConfirmUnlink?.(folder.id);
                }}
              >
                Stop syncing
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
