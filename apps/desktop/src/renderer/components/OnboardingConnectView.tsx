import type { ConnectorId } from "@oa/desktop-core";
import { displayConfigPath } from "../connector-outcomes.ts";
import type { ConnectorItemState, DesktopOs, DesktopTheme } from "../types.ts";
import { ConnectorMark } from "./ConnectorMark.tsx";
import { OaMark, UiIcon } from "./Icons.tsx";
import { renderNoteWithCodePath } from "./NoteWithPath.tsx";
import { SoloShell } from "./SoloShell.tsx";

export interface OnboardingConnectViewProps {
  os: DesktopOs;
  theme: DesktopTheme;
  workspaceHost: string;
  mcpUrl: string;
  selectedFolderPath: string | null;
  localSyncEnabled: boolean;
  connectors: readonly ConnectorItemState[];
  onConnect: (id: ConnectorId) => void;
  onPickFolder: () => void;
  onImportFiles?: () => void;
  onUseCustomServer?: () => void;
  onOpenWorkspace: () => void;
  onCopyMcpUrl: (mcpUrl: string) => void;
  onRedetect: () => void;
  /** Quits and reopens an AI app that needs a restart to load its new tools. */
  onRestartApp?: (id: ConnectorId) => void;
  /** Copies the config a person can paste in by hand when Connect failed. */
  onCopyManualSnippet?: (id: ConnectorId, snippet: string) => void;
  onWindowMinimize?: () => void;
  onWindowMaximize?: () => void;
  onWindowClose?: () => void;
}

/**
 * The picked folder on one line. The home folder reads as `~`, and when the
 * path is longer than its row the middle gives way first, so the folder's own
 * name stays in view. The full path is in the tooltip.
 */
function FolderPath({ path }: { path: string }) {
  const shown = displayConfigPath(path);
  const cut = Math.max(shown.lastIndexOf("/"), shown.lastIndexOf("\\"));
  const head = cut > 0 ? shown.slice(0, cut) : "";
  const tail = cut > 0 ? shown.slice(cut) : shown;
  return (
    <span className="oa-onboard-path" title={path}>
      {head && (
        <span
          className={`oa-onboard-path-head${head.length > 3 ? " long" : ""}`}
        >
          {head}
        </span>
      )}
      <span className="oa-onboard-path-tail">{tail}</span>
    </span>
  );
}

/** The count pill in the card header, for every mix of row states. */
function connectionPill(detected: readonly ConnectorItemState[]) {
  const total = detected.length;
  const count = (status: ConnectorItemState["status"]) =>
    detected.filter((c) => c.status === status).length;
  const connected = count("connected");
  const restart = count("restart_needed");
  const failed = count("failed");
  const invalid = count("config_error");
  const apps = total === 1 ? "AI app" : "AI apps";

  if (restart > 0 && failed > 0) {
    return (
      <span className="oa-pill warn">
        {restart} restart · {failed} failed
      </span>
    );
  }
  if (restart > 0) {
    return <span className="oa-pill warn">{restart} restart needed</span>;
  }
  if (failed > 0) {
    return <span className="oa-pill err">{failed} setup failed</span>;
  }
  if (invalid > 0) {
    return (
      <span className="oa-pill acc">
        {invalid === 1 ? "1 app needs" : `${invalid} apps need`} attention
      </span>
    );
  }
  if (connected === total) {
    return (
      <span className="oa-pill ok">
        <span className="oa-dot" />
        {total === 1 ? "1 AI app connected" : `All ${total} AI apps connected`}
      </span>
    );
  }
  if (connected > 0) {
    return (
      <span className="oa-pill acc">
        {connected} of {total} connected
      </span>
    );
  }
  return (
    <span className="oa-pill acc">
      {total} {apps} detected
    </span>
  );
}

/**
 * 1-Click Connect onboarding in the real OS window, ported from Edge-States
 * Companion DoR v11 (`8JEC9LSv77PPVd8a`): the 740px two-column card with
 * detected apps, optional folder sync, workspace switch and import, in the
 * Detected, Restart and Failed, and All Connected states, plus the zero-apps
 * card.
 */
export function OnboardingConnectView({
  os,
  theme,
  workspaceHost,
  mcpUrl,
  selectedFolderPath,
  localSyncEnabled,
  connectors,
  onConnect,
  onPickFolder,
  onImportFiles,
  onUseCustomServer,
  onOpenWorkspace,
  onCopyMcpUrl,
  onRedetect,
  onRestartApp,
  onCopyManualSnippet,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
}: OnboardingConnectViewProps) {
  const detected = connectors.filter((c) => c.detected);
  if (detected.length === 0) {
    return (
      <SoloShell
        os={os}
        theme={theme}
        label="Welcome to Open Artifacts"
        className="onboard-empty"
        wide
        onWindowMinimize={onWindowMinimize}
        onWindowMaximize={onWindowMaximize}
        onWindowClose={onWindowClose}
      >
        <div className="oa-solo-body" style={{ padding: "30px 30px 26px" }}>
          <div className="oa-app-tile">
            <UiIcon name="radio" size={26} />
          </div>
          <h1 className="oa-solo-h" style={{ fontSize: 18 }}>
            No desktop AI apps found on this computer
          </h1>
          <p className="oa-solo-p">
            You can still use Open Artifacts Desktop for your workspace
            {localSyncEnabled && " and local folder sync"}, or connect web AI
            tools like ChatGPT and Gemini with your connection link.
          </p>
          <div
            style={{
              width: "100%",
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "10px 12px",
              borderRadius: 9,
              border: "1px solid var(--oa-divider)",
              background: "var(--oa-surface-2)",
            }}
          >
            <code
              style={{
                fontSize: 12,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {mcpUrl}
            </code>
            <button
              type="button"
              className="oa-btn sm"
              onClick={() => onCopyMcpUrl(mcpUrl)}
            >
              Copy connection link
            </button>
          </div>
          <div
            style={{
              width: "100%",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
              marginTop: 6,
            }}
          >
            <button type="button" className="oa-btn" onClick={onRedetect}>
              Re-detect apps
            </button>
            <button
              type="button"
              className="oa-btn accent"
              onClick={onOpenWorkspace}
            >
              Skip to workspace
            </button>
          </div>
        </div>
      </SoloShell>
    );
  }

  const workspace = (
    <div className="oa-onboard-workspace">
      <span>Workspace:</span>
      <strong style={{ color: "var(--oa-text)" }}>{workspaceHost}</strong>
      <span>·</span>
      <button
        type="button"
        className="oa-btn ghost sm"
        disabled={!onUseCustomServer}
        style={{
          height: "auto",
          padding: 0,
          fontSize: 11.5,
          color: "var(--oa-accent-fg)",
        }}
        onClick={onUseCustomServer}
      >
        Switch workspace
      </button>
    </div>
  );
  return (
    <SoloShell
      os={os}
      theme={theme}
      label={
        localSyncEnabled
          ? "Connect your AI apps and local folders"
          : "Connect your AI apps"
      }
      className="onboard-wide"
      full={localSyncEnabled}
      wide={!localSyncEnabled}
      onWindowMinimize={onWindowMinimize}
      onWindowMaximize={onWindowMaximize}
      onWindowClose={onWindowClose}
    >
      <div className="oa-onboard-body">
        <div className="oa-onboard-head">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 11,
              minWidth: 0,
            }}
          >
            <div
              className="oa-app-tile"
              style={{ width: 42, height: 42, borderRadius: 11, flex: "none" }}
            >
              <OaMark size={24} />
            </div>
            <div style={{ minWidth: 0 }}>
              <h1 className="oa-solo-h" style={{ fontSize: 19 }}>
                Connect your AI apps{localSyncEnabled && " & local folders"}
              </h1>
              <div style={{ fontSize: 12.5, color: "var(--oa-text-2)" }}>
                Zero terminal commands. Works with any AI tool.
              </div>
            </div>
          </div>
          {connectionPill(detected)}
        </div>

        <div className="oa-onboard-cols">
          <div className="oa-onboard-box">
            <div className="oa-onboard-box-h">
              {localSyncEnabled && "1. "}Detected AI apps &amp; editors (1-click
              connect)
            </div>
            <div className="oa-ob-rows">
              {detected.map((item) => {
                const inert = item.id === "gemini";
                const restartName =
                  item.id === "claude-desktop" ? "Claude" : item.displayName;
                return (
                  <div className="oa-ob-row" key={item.id}>
                    <div className="oa-ob-row-top">
                      <span className="oa-ob-name">
                        <ConnectorMark id={item.id} size={17} theme={theme} />
                        <strong>{item.displayName}</strong>
                        {item.status === "failed" && (
                          <span className="oa-pill err">Failed</span>
                        )}
                        {item.status === "update_available" && (
                          <span className="oa-pill acc">Update available</span>
                        )}
                      </span>
                      {item.status === "config_error" ? (
                        <span className="oa-pill err">Check config</span>
                      ) : item.status === "connecting" ? (
                        <span className="oa-pill acc">Connecting…</span>
                      ) : item.status === "connected" ? (
                        <span className="oa-pill ok">&#10003; Connected</span>
                      ) : item.status === "restart_needed" ? (
                        <button
                          type="button"
                          className="oa-btn sm"
                          disabled={!onRestartApp || inert}
                          onClick={() => {
                            if (!inert) onRestartApp?.(item.id as ConnectorId);
                          }}
                        >
                          Restart
                        </button>
                      ) : item.status === "failed" ? (
                        <button
                          type="button"
                          className="oa-btn accent sm"
                          disabled={inert}
                          onClick={() => {
                            if (!inert) onConnect(item.id as ConnectorId);
                          }}
                        >
                          Retry
                        </button>
                      ) : item.status === "update_available" ? (
                        <button
                          type="button"
                          className="oa-btn sm"
                          disabled={inert}
                          onClick={() => {
                            if (!inert) onConnect(item.id as ConnectorId);
                          }}
                        >
                          Update
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={`oa-btn sm${item.id === "claude-desktop" ? " accent" : ""}`}
                          disabled={inert}
                          onClick={() => {
                            if (!inert) onConnect(item.id as ConnectorId);
                          }}
                        >
                          {item.status === "needs_reconnect"
                            ? "Reconnect"
                            : "Connect"}
                        </button>
                      )}
                    </div>
                    {item.status === "config_error" && (
                      <div className="oa-ob-note err" role="alert">
                        <span>
                          Check the syntax and permissions of{" "}
                          {item.configPath ? (
                            <code>{displayConfigPath(item.configPath)}</code>
                          ) : (
                            "the app’s config file"
                          )}
                          , then re-detect apps.
                        </span>
                        <button
                          type="button"
                          className="oa-btn sm"
                          onClick={onRedetect}
                        >
                          Re-detect apps
                        </button>
                      </div>
                    )}
                    {item.status === "restart_needed" && (
                      <div className="oa-ob-note warn" role="status">
                        {item.restartFailed ? (
                          <span>{item.note}</span>
                        ) : (
                          <span>
                            <strong>Restart needed:</strong> Restart{" "}
                            {restartName} once for Open Artifacts tools to
                            appear.
                          </span>
                        )}
                      </div>
                    )}
                    {item.status === "failed" && item.note && (
                      <div className="oa-ob-note err" role="alert">
                        <span>
                          {renderNoteWithCodePath(item.note, item.configPath)}
                        </span>
                        {item.manualSnippet && !inert && (
                          <button
                            type="button"
                            className="oa-btn sm"
                            disabled={!onCopyManualSnippet}
                            onClick={() =>
                              onCopyManualSnippet?.(
                                item.id as ConnectorId,
                                item.manualSnippet as string,
                              )
                            }
                          >
                            Copy config
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {localSyncEnabled && (
            <div
              className="oa-onboard-box"
              style={{
                padding: 14,
                gap: 12,
                justifyContent: "space-between",
              }}
            >
              <div className="oa-onboard-folder">
                <strong style={{ fontSize: 12.5 }}>
                  2. Sync a local folder (optional)
                </strong>
                <div
                  style={{
                    fontSize: 12,
                    color: "var(--oa-text-2)",
                    lineHeight: 1.45,
                  }}
                >
                  Files created by any AI tool or saved locally appear
                  automatically as editable, shareable artifacts.
                </div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "var(--oa-surface)",
                    border: "1px solid var(--oa-divider)",
                    fontSize: 12,
                  }}
                >
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      fontWeight: 600,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    <UiIcon name="folder" size={14} />
                    {selectedFolderPath ? (
                      <FolderPath path={selectedFolderPath} />
                    ) : (
                      <span className="oa-onboard-path">
                        <span className="oa-onboard-path-tail">
                          No folder selected yet
                        </span>
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    className="oa-btn sm"
                    style={{ flex: "none" }}
                    onClick={onPickFolder}
                  >
                    Choose...
                  </button>
                </div>
              </div>

              {workspace}
            </div>
          )}
        </div>
        {!localSyncEnabled && workspace}
      </div>

      <div
        className="oa-solo-footer"
        style={{ justifyContent: "space-between", padding: "12px 28px" }}
      >
        <button
          type="button"
          className="oa-btn sm"
          disabled={!onImportFiles}
          onClick={onImportFiles}
        >
          Import files from this computer
        </button>
        <button
          type="button"
          className="oa-btn accent sm"
          onClick={onOpenWorkspace}
        >
          Open Workspace &rarr;
        </button>
      </div>
    </SoloShell>
  );
}
