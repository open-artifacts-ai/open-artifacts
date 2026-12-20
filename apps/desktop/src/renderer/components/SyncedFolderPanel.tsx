import { useCallback, useEffect, useRef, useState } from "react";
import { useDialogFocusTrap } from "../hooks/useDialogFocusTrap.ts";
import type { DesktopOs, FolderArtifact, SyncedFolderState } from "../types.ts";
import "./synced-folder.css";
import { UiIcon } from "./Icons.tsx";

export interface SyncedFolderPanelProps {
  os: DesktopOs;
  folder: SyncedFolderState;
  unlinkConfirmOpenDefault?: boolean;
  onReveal?: (folderId: string) => void;
  onNewDoc?: (folderId: string) => unknown;
  workspaceHost?: string;
  duplicate?: boolean;
  onDismissDuplicate?: () => void;
  onOpenArtifact?: (id: string) => void;
  thumbnail?: (folderId: string, artifactId: string) => Promise<string | null>;
  readDoc?: (id: string) => Promise<string | null>;
  onPause?: (id: string) => void;
  onLocate?: (id: string) => Promise<unknown>;
  onResume?: (folderId: string) => void;
  onRetryNow?: (folderId: string) => void;
  onConfirmUnlink?: (folderId: string) => void;
}

const kinds = {
  doc: "Yjs Doc",
  pdf: "PDF",
  image: "Image",
  html: "HTML",
  docx: "Word",
  text: "Text",
};

function elapsed(ms: number) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

function ArtifactCard({
  file,
  folderId,
  thumbnail,
  now,
  readDoc,
  onOpenArtifact,
}: Pick<SyncedFolderPanelProps, "readDoc" | "thumbnail" | "onOpenArtifact"> & {
  folderId: string;
  file: FolderArtifact;
  now: number;
}) {
  const { artifactId, relPath, format, version, syncedAt, state } = file;
  const [image, setImage] = useState<string | null>(null);
  const [excerpt, setExcerpt] = useState("");
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const button = ref.current;
    if (
      !button ||
      (!readDoc && !thumbnail) ||
      !syncedAt ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      if (format !== "doc") {
        void thumbnail?.(folderId, artifactId)
          .then((url) => {
            if (active) setImage(url);
          })
          .catch(() => undefined);
        return;
      }
      void readDoc?.(artifactId)
        .then((text) => {
          if (active && text)
            setExcerpt(text.slice(0, 160).replace(/^#+\s*/, ""));
        })
        .catch(() => undefined);
    });
    observer.observe(button);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [thumbnail, folderId, readDoc, artifactId, format, syncedAt]);
  const time = syncedAt ? elapsed(now - syncedAt) : null;
  const status = time
    ? format === "doc" || !version
      ? `Synced ${time}`
      : `v${version} · ${time}`
    : state === "error"
      ? "Error"
      : state === "offline"
        ? "Queued"
        : "Syncing";
  return (
    <button
      type="button"
      ref={ref}
      className="art-card"
      title={relPath}
      disabled={!onOpenArtifact}
      onClick={() => onOpenArtifact?.(artifactId)}
    >
      <span className="art-thumb" aria-hidden="true">
        {image ? (
          <img alt="" src={image} onError={() => setImage(null)} />
        ) : (
          <>
            {" "}
            <span className="t-h">
              {relPath
                .split("/")
                .pop()
                ?.replace(/\.[^.]+$/, "")}
            </span>
            <span className="t-p">{excerpt}</span>
          </>
        )}
      </span>
      <span className="art-meta">
        <span className="art-title">{relPath}</span>
        <span className="art-sub">
          <span>{kinds[format]}</span>
          <span>·</span>
          <span>{status}</span>
        </span>
      </span>
    </button>
  );
}

// Edge States v11 §3. Unmount on folder switch so even a pending confirmation
// can only ever apply to the folder where the user opened it.
export function SyncedFolderPanel({
  os,
  folder,
  unlinkConfirmOpenDefault = false,
  onReveal,
  onNewDoc,
  workspaceHost,
  duplicate,
  onDismissDuplicate,
  onOpenArtifact,
  thumbnail,
  readDoc,
  onPause,
  onLocate,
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
  const cards = folder.artifacts ?? [];
  const hasFiles =
    cards.length > 0 || folder.syncedCount > 0 || skippedFiles.length > 0;
  const [query, setQuery] = useState("");
  const [, tick] = useState(0);
  const now = Date.now();
  const [failure, setFailure] = useState("");
  const [creating, setCreating] = useState(false);
  const offline = folder.serverUnreachable;
  const retryAt = folder.nextRetryAt;
  useEffect(() => {
    if (!cards.length && !retryAt) return;
    const timer = setInterval(() => tick((n) => n + 1), retryAt ? 1000 : 30000);
    return () => clearInterval(timer);
  }, [retryAt, cards.length]);
  const delay = retryAt
    ? Math.max(0, Math.ceil((retryAt - now) / 1000))
    : offline?.retryInSeconds;
  const term = query.trim().toLowerCase();
  const matches = cards.filter((file) =>
    [file.relPath, kinds[file.format]].some((value) =>
      value.toLowerCase().includes(term),
    ),
  );
  const paused = folder.status === "paused";
  const disabled = folder.syncOff;
  const error = failure || folder.errorMessage;
  const unavailable = error === "Folder unavailable on this computer";
  const healthy = folder.status === "synced" && !offline && !error && !disabled;
  // Pausing the first scan preserves its provisional zero count.
  const showEmpty =
    !hasFiles &&
    !error &&
    !offline &&
    (folder.status === "synced" || (paused && folder.hasCompletedScan));
  const status = disabled
    ? "Sync off"
    : paused
      ? "Paused"
      : offline
        ? "Offline"
        : error
          ? "Error"
          : healthy
            ? "Synced"
            : "Syncing";
  const newDoc = (
    <button
      type="button"
      className={showEmpty ? "oa-btn" : "oa-btn sm"}
      disabled={!onNewDoc || creating || paused || disabled || unavailable}
      onClick={async () => {
        setCreating(true);
        setFailure("");
        try {
          const result = await onNewDoc?.(folder.id);
          if (
            result &&
            typeof result === "object" &&
            "ok" in result &&
            !result.ok
          )
            setFailure("Folder unavailable on this computer");
        } catch {
          setFailure("Could not create this Doc.");
        } finally {
          setCreating(false);
        }
      }}
    >
      New Doc here
    </button>
  );
  const retry = () => {
    setFailure("");
    onRetryNow?.(folder.id);
  };

  return (
    <section
      className="oa-folder-panel"
      aria-label={`${folder.name} local folder sync`}
    >
      <div className="panel-header">
        <label className="search-mock">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
            placeholder={`Search ${folder.name}...`}
            aria-label={`Search ${folder.name}`}
          />
          <span className="kbd-mini">{os === "mac" ? "⌘K" : "Ctrl+K"}</span>
        </label>
        <span
          className={`oa-pill ${disabled ? "" : paused ? "warn" : error || offline ? "err" : healthy ? "ok" : ""}`}
        >
          {!disabled && <span className="oa-dot" />}
          {status}
        </span>
      </div>
      <div className="panel-body">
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
                fontSize: "var(--oa-text-xl)",
                fontWeight: 600,
                letterSpacing: "-0.02em",
              }}
            >
              {folder.name}
            </h1>
            <div
              style={{
                fontSize: "var(--oa-text-xs)",
                color: "var(--oa-text-muted)",
              }}
            >
              <code>{folder.localPath}</code> · Edits merge automatically; other
              files keep Version History
            </div>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {(hasFiles || folder.status === "syncing") && newDoc}
            {!disabled && !paused && (
              <button
                type="button"
                className="oa-btn sm"
                disabled={!onPause}
                onClick={() => onPause?.(folder.id)}
              >
                Pause sync
              </button>
            )}
            {!disabled && !paused && !offline && !error && (
              <button
                type="button"
                className="oa-btn sm"
                disabled={!onRetryNow}
                onClick={retry}
              >
                Sync now
              </button>
            )}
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

        {duplicate && (
          <div
            className="oa-banner info"
            role="status"
            aria-label="This folder is already synced"
          >
            <div>
              <strong>Already synced:</strong> <code>{folder.localPath}</code>{" "}
              is already linked to <strong>{folder.name}</strong>.
            </div>
            <button
              type="button"
              className="oa-btn sm"
              onClick={onDismissDuplicate}
            >
              Dismiss
            </button>
          </div>
        )}
        {disabled && (
          <div className="oa-banner info folder-notice" role="status">
            <strong>Local folder sync is turned off for {workspaceHost}</strong>
            <div>
              Your workspace admin has disabled local folder sync. Existing
              files on this computer and pages in Open Artifacts remain
              untouched.
            </div>
          </div>
        )}
        {!disabled && !offline && error && (
          <div className="oa-banner err folder-notice" role="alert">
            <div>
              <strong>{error}</strong>
              {unavailable && (
                <div style={{ fontSize: 12, marginTop: 3 }}>
                  Could not read <code>{folder.localPath}</code> (the folder was
                  moved, renamed, or permission was revoked). Your workspace
                  pages stay safe online.
                </div>
              )}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {unavailable && onLocate && (
                <button
                  type="button"
                  className="oa-btn accent sm"
                  onClick={async () => {
                    const result = await onLocate(folder.id).catch(() => null);
                    if (
                      result &&
                      typeof result === "object" &&
                      "ok" in result &&
                      result.ok
                    )
                      setFailure("");
                  }}
                >
                  Locate folder...
                </button>
              )}
              <button
                type="button"
                className="oa-btn sm"
                disabled={!onRetryNow}
                onClick={retry}
              >
                Retry
              </button>
              <button
                type="button"
                className="oa-btn ghost sm"
                disabled={!onConfirmUnlink}
                onClick={() => setConfirmingUnlink(true)}
              >
                Stop syncing
              </button>
            </div>
          </div>
        )}

        {!disabled && paused && (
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

        {!disabled && offline && (
          <div className="oa-banner err" role="alert">
            <div>
              <strong>Could not reach server</strong>
              <div style={{ fontSize: 12 }}>
                Retrying automatically in {delay}s · {offline.queuedEdits} local{" "}
                {offline.queuedEdits === 1 ? "edit" : "edits"} queued safely.
              </div>
            </div>
            <button
              type="button"
              className="oa-btn sm"
              disabled={!onRetryNow}
              onClick={retry}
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
                {skippedFiles.length}{" "}
                {skippedFiles.length === 1 ? "file" : "files"} skipped
                {healthy &&
                  folder.syncedCount > 0 &&
                  ` (your other ${folder.syncedCount} ${folder.syncedCount === 1 ? "file is" : "files are"} synced)`}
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
              {skippedFiles.map((entry) => {
                const oversized = /^([\d.]+ MB) \(\d+ bytes\) · (.+)$/.exec(
                  entry.reason,
                );
                return (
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
                      {oversized && ` (${oversized[1]})`}
                    </code>
                    <span>{oversized?.[2] ?? entry.reason}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {matches.length > 0 ? (
          <div className="art-grid">
            {matches.map((file) => (
              <ArtifactCard
                key={file.artifactId}
                file={file}
                folderId={folder.id}
                thumbnail={thumbnail}
                now={now}
                readDoc={readDoc}
                onOpenArtifact={onOpenArtifact}
              />
            ))}
          </div>
        ) : term && cards.length > 0 ? (
          <div role="status">No matching artifacts</div>
        ) : null}
        {showEmpty && (
          <div className="oa-empty-drop">
            <div className="oa-app-tile">
              <UiIcon
                name="folder"
                size={26}
                style={{ color: "var(--oa-accent-fg)" }}
              />
            </div>
            <div
              style={{
                fontSize: "var(--oa-text-lg)",
                fontWeight: 600,
              }}
            >
              This synced folder is empty
            </div>
            <div
              style={{
                fontSize: "var(--oa-text-sm)",
                color: "var(--oa-text-2)",
                maxWidth: 400,
              }}
            >
              Drop a <code>.md</code>, <code>.html</code>, <code>.pdf</code>, or
              image file into <code>{folder.localPath}</code> to publish and
              keep it synced with Open Artifacts.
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
              {newDoc}
            </div>
          </div>
        )}
      </div>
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
