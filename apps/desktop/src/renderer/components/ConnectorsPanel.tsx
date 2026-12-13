import type { ConnectorId } from "@oa/desktop-core";
import { useState } from "react";
import { displayConfigPath } from "../connector-outcomes.ts";
import type { BusState, ConnectorItemState, DesktopTheme } from "../types.ts";
import { ConnectorMark } from "./ConnectorMark.tsx";
import { renderNoteWithCodePath } from "./NoteWithPath.tsx";

export interface ConnectorsPanelProps {
  theme: DesktopTheme;
  connectors: readonly ConnectorItemState[];
  busState?: BusState;
  mcpUrl?: string;
  onBack?: () => void;
  onConnect: (id: ConnectorId) => void;
  onDisconnect?: (id: ConnectorId) => void;
  onRedetect: () => void;
  onUpdateAll?: () => void;
  onRetryAllFailed?: () => void;
  onRestartApp?: (id: ConnectorId) => void;
  onOpenDocs?: (id: ConnectorId) => void;
  onDownload?: (id: ConnectorId) => void;
}

const pills = {
  connected: ["ok", "Connected"],
  installed: ["", "Not connected"],
  not_installed: ["", "Not installed"],
  needs_reconnect: ["warn", "Needs reconnect"],
  config_error: ["err", "Config parse error"],
  restart_needed: ["warn", "Restart needed"],
  update_available: ["warn", "Update available"],
  failed: ["err", "Setup failed"],
  remote_only: ["acc", "Web app"],
  connecting: ["acc", "Connecting…"],
  disconnecting: ["acc", "Disconnecting…"],
} as const;

const busLabels = {
  running: "Bus connected",
  starting: "Bus starting…",
  restarting: "Bus restarting…",
  offline: "Bus offline · Reconnecting to your workspace…",
  stopped: "Bus stopped",
  error: "Bus offline · Check this computer’s enrollment and sign in again.",
};

export function ConnectorsPanel({
  theme,
  connectors,
  busState,
  mcpUrl,
  onBack,
  onConnect,
  onDisconnect,
  onRedetect,
  onUpdateAll,
  onRetryAllFailed,
  onRestartApp,
  onOpenDocs,
  onDownload,
}: ConnectorsPanelProps) {
  const [notice, setNotice] = useState("");
  const local = connectors.filter((c) => c.status !== "remote_only");
  const detected = local.filter((c) => c.detected);
  const missing = local.filter((c) => !c.detected);
  const remote = connectors.filter((c) => c.status === "remote_only");
  const failed = detected.filter((c) => c.status === "failed").length;
  const updates = detected.filter(
    (c) => c.status === "update_available",
  ).length;
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setNotice("Copied to clipboard");
    } catch {
      setNotice("Could not copy. Check clipboard access and try again.");
    }
  }
  function row(item: ConnectorItemState) {
    const { id, status, displayName } = item;
    const [tone, label] = pills[status];
    const web = status === "remote_only";
    const path = item.configPath ? displayConfigPath(item.configPath) : null;
    const busy = status === "connecting" || status === "disconnecting";
    const wired = status === "connected" || status === "restart_needed";
    const invalid = status === "config_error";
    const note = invalid
      ? "Check the file’s syntax and permissions, then choose Re-detect. Your config was left untouched."
      : item.note;
    const action =
      status === "failed"
        ? "Retry"
        : status === "needs_reconnect"
          ? "Reconnect"
          : status === "update_available"
            ? "Update"
            : "Connect";
    return (
      <div key={id} className="oa-agent-row" aria-busy={busy}>
        <div className="oa-agent-head">
          <span className="oa-agent-ico">
            <ConnectorMark id={id} size={19} theme={theme} />
          </span>
          <div className="oa-agent-info">
            <div className="oa-agent-name">
              <span>{displayName}</span>
              <span className={`oa-pill ${tone}`}>{label}</span>
            </div>
            <div className="oa-agent-path">
              {web
                ? id === "chatgpt"
                  ? "Add a connector in ChatGPT Settings using your workspace link."
                  : "Paste your workspace link in Gemini’s remote MCP setup."
                : (path ?? item.subtitle)}
            </div>
          </div>
          <div className="oa-agent-actions">
            {web ? (
              <button
                type="button"
                className="oa-btn sm"
                disabled={!mcpUrl}
                onClick={() => mcpUrl && void copy(mcpUrl)}
              >
                Copy connection link
              </button>
            ) : invalid ? (
              <button
                type="button"
                className="oa-btn sm"
                disabled={!onOpenDocs}
                onClick={() => onOpenDocs?.(id)}
              >
                Setup guide
              </button>
            ) : busy ? (
              <span role="status" className="oa-sr-only">
                {label}
              </span>
            ) : (
              <>
                {status === "restart_needed" && (
                  <button
                    type="button"
                    className="oa-btn sm"
                    disabled={!onRestartApp}
                    onClick={() => onRestartApp?.(id)}
                  >
                    Restart {id === "claude-desktop" ? "Claude" : displayName}
                  </button>
                )}
                {wired || status === "needs_reconnect" ? (
                  <button
                    type="button"
                    className="oa-btn ghost sm"
                    disabled={!onDisconnect}
                    onClick={() => onDisconnect?.(id)}
                  >
                    Disconnect
                  </button>
                ) : null}
                {!wired && (
                  <button
                    type="button"
                    className="oa-btn accent sm"
                    onClick={() => onConnect(id)}
                  >
                    {action}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
        {note && (
          <div
            className={
              "oa-banner " +
              (invalid || status === "failed" || item.disconnectFailed
                ? "err"
                : status === "restart_needed"
                  ? "warn"
                  : "ok")
            }
            role={
              invalid || status === "failed" || item.disconnectFailed
                ? "alert"
                : "status"
            }
          >
            <span>{renderNoteWithCodePath(note, path)}</span>
            {status === "failed" && item.manualSnippet && (
              <button
                type="button"
                className="oa-btn sm"
                onClick={() =>
                  item.manualSnippet && void copy(item.manualSnippet)
                }
              >
                Copy MCP config
              </button>
            )}
          </div>
        )}
      </div>
    );
  }
  const missingList = missing.map((item) => (
    <div key={item.id} className="oa-agent-head">
      <ConnectorMark id={item.id} size={18} theme={theme} />
      <div className="oa-agent-info oa-agent-name">
        {item.displayName}
        <span className="oa-pill">Not installed</span>
      </div>
      <button
        type="button"
        className="oa-btn sm"
        disabled={!onDownload}
        onClick={() => onDownload?.(item.id)}
      >
        Download {item.displayName}
      </button>
    </div>
  ));
  return (
    <section
      className="oa-panel-body oa-agents"
      data-theme={theme}
      aria-label="Agents and Connections"
    >
      <div className="oa-agent-toolbar">
        <button type="button" className="oa-btn ghost sm" onClick={onBack}>
          ← Back to workspace
        </button>
        {busState && (
          <span
            role="status"
            className={
              "oa-pill " +
              (busState === "running"
                ? "ok"
                : busState === "error"
                  ? "err"
                  : "warn")
            }
          >
            <span className="oa-dot" />
            {busLabels[busState]}
          </span>
        )}
      </div>
      <div className="oa-agent-toolbar">
        <div>
          <h1>Connect your AI apps</h1>1-click setup for AI tools on this
          computer and web apps
        </div>
        <div className="oa-agent-actions">
          <button type="button" className="oa-btn sm" onClick={onRedetect}>
            Re-detect
          </button>
          {failed > 0 ? (
            <button
              type="button"
              className="oa-btn accent sm"
              onClick={onRetryAllFailed}
            >
              Retry failed ({failed})
            </button>
          ) : updates > 0 ? (
            <button type="button" className="oa-btn sm" onClick={onUpdateAll}>
              Update All ({updates})
            </button>
          ) : null}
        </div>
      </div>
      {detected.length ? (
        <>
          <h2>Detected on this computer</h2>
          <div className="oa-agent-list">{detected.map(row)}</div>
        </>
      ) : (
        <div className="oa-agent-row">
          <strong>No desktop AI apps found on this computer</strong>Install an
          app and choose Re-detect, or use a web app or manual MCP setup below.
          {missingList}
        </div>
      )}
      {remote.length > 0 && (
        <>
          <h2>Web &amp; Remote MCP</h2>
          <div className="oa-agent-list">{remote.map(row)}</div>
        </>
      )}
      {detected.length > 0 && missing.length > 0 && (
        <details className="oa-details-box">
          <summary>
            Not detected ({missing.length}) ·{" "}
            {missing.map((item) => item.displayName).join(", ")}
          </summary>
          <div className="oa-details-inner">{missingList}</div>
        </details>
      )}
      <details className="oa-details-box">
        <summary>Other AI apps (Manual MCP)</summary>
        <div className="oa-details-inner">
          Add this server to your app’s MCP configuration, then authorize your
          workspace when prompted.
          <button
            type="button"
            className="oa-btn sm"
            disabled={!mcpUrl}
            onClick={() =>
              void copy(
                JSON.stringify(
                  { mcpServers: { "open-artifacts": { url: mcpUrl } } },
                  null,
                  2,
                ),
              )
            }
          >
            Copy MCP config
          </button>
        </div>
      </details>
      {notice && (
        <div role="status" className="oa-agent-notice">
          {notice}
        </div>
      )}
    </section>
  );
}
