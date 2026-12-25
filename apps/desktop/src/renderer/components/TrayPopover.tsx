import { useEffect, useState } from "react";
import {
  buildTrayMenuModel,
  type TrayMenuState,
} from "../../main/tray-menu.ts";
import type { TrayBridge } from "../../preload/tray.ts";
import { displayConfigPath } from "../connector-outcomes.ts";
import type { DesktopOs } from "../types.ts";
import { OaMark } from "./Icons.tsx";
import { InstanceMark } from "./InstancesUi.tsx";

export interface TrayPopoverProps {
  os: DesktopOs;
  trayState: TrayMenuState;
  decisionPreview?: string;
  onAction: (itemId: string) => void;
}

const labels = {
  synced: "Synced",
  syncing: "Syncing",
  paused: "Paused",
  offline: "Offline",
  error: "Error",
};

export function TrayPopover({
  os,
  trayState: state,
  decisionPreview,
  onAction,
}: TrayPopoverProps) {
  const { syncStatus, folders, decisions } = state;
  const signedIn = state.signedIn !== false;
  const decision = buildTrayMenuModel(state).find(
    (item) => item.id === "needs-decision",
  );
  const mac = os === "mac";
  function row(id: string, label: string, hint?: string) {
    return (
      <button
        type="button"
        className="oa-pop-item"
        onClick={() => onAction(id)}
      >
        <span>{label}</span>
        {hint && (
          <span
            className={
              id.startsWith("pause:") ? "oa-tray-count" : "oa-kbd-mini"
            }
          >
            {hint}
          </span>
        )}
      </button>
    );
  }
  return (
    <div
      className="oa-popover tray-pop"
      data-os={os}
      role="dialog"
      aria-label={
        mac ? "Open Artifacts menu bar" : "Open Artifacts system tray"
      }
    >
      <header>
        <h1>
          <OaMark size={16} />
          Open Artifacts
        </h1>
        <span
          className={
            "oa-pill " +
            (!signedIn
              ? ""
              : syncStatus === "synced"
                ? "ok"
                : syncStatus === "syncing"
                  ? "acc"
                  : syncStatus === "error"
                    ? "err"
                    : "warn")
          }
        >
          <span className="oa-dot" />
          {!signedIn
            ? "Signed out"
            : state.localSyncEnabled === false && syncStatus === "synced"
              ? "Connected"
              : labels[syncStatus]}
        </span>
      </header>
      <div className="oa-pop-list">
        {signedIn && decision && (
          <>
            <button
              type="button"
              className="oa-pop-item hi"
              onClick={() => onAction(decision.id)}
            >
              <span>{decision.label}</span>
              <span className="oa-pill acc">Open</span>
            </button>
            <div className="oa-tray-decisions">
              {decisions?.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  title={item.question}
                  onClick={() => onAction(`decision:${item.id}`)}
                >
                  {item.title}
                </button>
              )) ?? decisionPreview}
            </div>
            <div className="oa-pop-sep" />
          </>
        )}
        {!signedIn && row("open-workspace", "Sign in")}
        {signedIn && (
          <>
            {state.instances && state.instances.length > 0 && (
              <>
                <div className="oa-tray-inst-sec">
                  <div className="oa-tray-inst-label">Desktop status</div>
                  {state.instances.map((inst, index) => {
                    const helperLabel =
                      inst.helperStatus === "connected"
                        ? "Helper connected"
                        : inst.helperStatus === "starting"
                          ? "Helper starting"
                          : inst.helperStatus === "paused"
                            ? "Helper paused"
                            : inst.helperStatus === "error"
                              ? "Helper error"
                              : "Helper offline";
                    const syncLabel =
                      inst.connectionStatus !== "connected"
                        ? "Sync paused"
                        : `${inst.folderCount} ${inst.folderCount === 1 ? "synced folder" : "synced folders"}`;
                    const statusTone =
                      inst.connectionStatus === "connected" ? "ok" : "warn";
                    return (
                      <div key={inst.instanceId} className="oa-tray-inst-row">
                        <button
                          type="button"
                          className="oa-tray-inst-btn"
                          onClick={() =>
                            onAction(`instance:${inst.instanceId}`)
                          }
                        >
                          <InstanceMark label={inst.label} index={index} />
                          <span className="oa-tray-inst-meta">
                            <span className="oa-tray-inst-title">
                              {inst.label}
                              {inst.isActive ? " · Current" : ""}
                            </span>
                            <span className="oa-tray-inst-sub">
                              {inst.host}
                            </span>
                            <span
                              className={`oa-inst-status ${statusTone} oa-tray-inst-status`}
                            >
                              ● {helperLabel} · {syncLabel}
                            </span>
                          </span>
                        </button>
                      </div>
                    );
                  })}
                </div>
                <div className="oa-pop-sep" />
              </>
            )}
            {row("open-workspace", "Open Workspace")}
            {row("quick-open", "Quick Open", mac ? "⌘K" : "Ctrl+K")}
            {row(
              "quick-capture",
              "Quick Capture",
              mac ? "⌘⇧O" : "Ctrl+Shift+O",
            )}
            {row("new-doc", "New Doc")}
            {row("agents", "Agents")}
            {state.localSyncEnabled !== false &&
              folders.map((folder) => (
                <div key={folder.folderId}>
                  <div className="oa-pop-sep" />
                  <button
                    type="button"
                    className="oa-tray-folder"
                    onClick={() => onAction(`folder:${folder.folderId}`)}
                  >
                    {labels[folder.status ?? syncStatus]} ·{" "}
                    {displayConfigPath(folder.displayName)}
                  </button>
                  {row(
                    `pause:${folder.folderId}`,
                    folder.paused ? "Resume sync" : "Pause sync",
                    folder.fileCount +
                      (folder.fileCount === 1 ? " file" : " files"),
                  )}
                </div>
              ))}
            <div className="oa-pop-sep" />
            {row("settings", "Settings...")}
          </>
        )}
        {row("quit", "Quit Open Artifacts", mac ? "⌘Q" : "Alt+F4")}
      </div>
    </div>
  );
}

export function TrayApp({ bridge }: { bridge: TrayBridge }) {
  const [state, setState] = useState<TrayMenuState>();
  const [error, setError] = useState("");
  useEffect(() => {
    document.documentElement.classList.add("oa-tray-root");
    const theme = matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      const resolved = theme.matches ? "dark" : "light";
      document.documentElement.dataset.theme = resolved;
      document.documentElement.style.colorScheme = resolved;
    };
    sync();
    theme.addEventListener("change", sync);
    const stop = bridge.observe(setState);
    void bridge.request("read").then((s) => setState((old) => old ?? s));
    const observer = new ResizeObserver(([entry]) => {
      if (entry) void bridge.request(entry.contentRect.height);
    });
    observer.observe(document.body);
    function handleEscape(e: KeyboardEvent) {
      if (e.key === "Escape") void bridge.request("dismiss");
    }
    window.addEventListener("keydown", handleEscape);
    return () => {
      stop();
      observer.disconnect();
      window.removeEventListener("keydown", handleEscape);
      theme.removeEventListener("change", sync);
    };
  }, [bridge]);
  if (!state) return null;
  return (
    <>
      <TrayPopover
        os={/Win/i.test(navigator.platform) ? "win" : "mac"}
        trayState={state}
        onAction={(id) => {
          setError("");
          void bridge
            .request(id)
            .catch(() => setError("Could not complete the action. Try again."));
        }}
      />
      {error && (
        <div className="oa-banner err" role="alert">
          {error}
        </div>
      )}
    </>
  );
}
