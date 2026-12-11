import type { ConnectorId } from "@oa/desktop-core";
import type { ConnectorItemState, DesktopOs, DesktopTheme } from "../types.ts";
import { ConnectorMark } from "./ConnectorMark.tsx";
import { OaMark, UiIcon } from "./Icons.tsx";

export interface OnboardingConnectViewProps {
  os: DesktopOs;
  theme: DesktopTheme;
  workspaceHost: string;
  mcpUrl: string;
  selectedFolderPath: string | null;
  connectors: readonly ConnectorItemState[];
  onConnect: (id: ConnectorId) => void;
  onPickFolder: () => void;
  onImportFiles?: () => void;
  onUseCustomServer?: () => void;
  onOpenWorkspace: () => void;
  onCopyMcpUrl: (mcpUrl: string) => void;
  onRedetect: () => void;
  onWindowMinimize?: () => void;
  onWindowMaximize?: () => void;
  onWindowClose?: () => void;
}

/**
 * 1-Click Connect onboarding screen matching Primary DoR v6 Screen 2
 * and the zero-apps fallback matching Edge-States Companion DoR v2 #2b.
 */
export function OnboardingConnectView({
  os,
  theme,
  workspaceHost,
  mcpUrl,
  selectedFolderPath,
  connectors,
  onConnect,
  onPickFolder,
  onImportFiles,
  onUseCustomServer,
  onOpenWorkspace,
  onCopyMcpUrl,
  onRedetect,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
}: OnboardingConnectViewProps) {
  const detected = connectors.filter((c) => c.detected);
  const connectedCount = detected.filter(
    (c) => c.status === "connected" || c.status === "restart_needed",
  ).length;

  if (detected.length === 0) {
    return (
      <section
        className="oa-win onboard onboard-empty"
        data-os={os}
        data-theme={theme}
        aria-label="Welcome to Open Artifacts"
      >
        <header className="oa-titlebar">
          <div className="oa-tb-left">
            <div className="oa-mac-lights" aria-hidden="true">
              <span className="oa-ml r" />
              <span className="oa-ml y" />
              <span className="oa-ml g" />
            </div>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 7,
                fontWeight: 600,
                fontSize: 12.5,
              }}
            >
              <OaMark size={16} />
              Welcome to Open Artifacts
            </span>
          </div>
          <div className="oa-win-ctl">
            <button
              type="button"
              aria-label="Minimize window"
              disabled={!onWindowMinimize}
              onClick={onWindowMinimize}
            >
              &#8722;
            </button>
            <button
              type="button"
              aria-label="Maximize window"
              disabled={!onWindowMaximize}
              onClick={onWindowMaximize}
            >
              &#9633;
            </button>
            <button
              type="button"
              aria-label="Close window"
              disabled={!onWindowClose}
              onClick={onWindowClose}
            >
              &#10005;
            </button>
          </div>
        </header>

        <div className="oa-solo-body" style={{ padding: "30px 30px 26px" }}>
          <div className="oa-app-tile">
            <UiIcon name="radio" size={28} />
          </div>
          <h1 className="oa-solo-h" style={{ fontSize: 18 }}>
            No desktop AI apps found on this computer
          </h1>
          <p className="oa-solo-p">
            You can still use Open Artifacts Desktop for your workspace and
            local folder sync, or connect any remote AI tool with your MCP link.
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
              Copy MCP URL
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
      </section>
    );
  }

  return (
    <section
      className="oa-win onboard"
      data-os={os}
      data-theme={theme}
      aria-label="Connect your AI apps and local folders"
    >
      <header className="oa-titlebar">
        <div className="oa-tb-left">
          <div className="oa-mac-lights" aria-hidden="true">
            <span className="oa-ml r" />
            <span className="oa-ml y" />
            <span className="oa-ml g" />
          </div>
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 7,
              fontWeight: 650,
              fontSize: 12.5,
            }}
          >
            <OaMark size={16} />
            Welcome to Open Artifacts
          </span>
        </div>
        <div className="oa-win-ctl">
          <button
            type="button"
            aria-label="Minimize window"
            disabled={!onWindowMinimize}
            onClick={onWindowMinimize}
          >
            &#8722;
          </button>
          <button
            type="button"
            aria-label="Maximize window"
            disabled={!onWindowMaximize}
            onClick={onWindowMaximize}
          >
            &#9633;
          </button>
          <button
            type="button"
            aria-label="Close window"
            disabled={!onWindowClose}
            onClick={onWindowClose}
          >
            &#10005;
          </button>
        </div>
      </header>

      <div className="oa-onboard-pad">
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <OaMark size={32} />
            <div>
              <h1
                style={{
                  margin: 0,
                  fontSize: 20,
                  fontWeight: 700,
                  lineHeight: 1.18,
                  letterSpacing: "-0.02em",
                }}
              >
                Connect your AI apps &amp; local folders
              </h1>
              <div style={{ fontSize: 12.5, color: "var(--oa-text-2)" }}>
                Zero terminal commands. Model- and tool-independent.
              </div>
            </div>
          </div>

          {connectedCount === detected.length ? (
            <span className="oa-pill ok">
              <span className="oa-dot" />
              {connectedCount} AI apps connected
            </span>
          ) : (
            <span className="oa-pill acc">
              {detected.length} AI apps detected
            </span>
          )}
        </div>

        <div className="oa-onboard-grid">
          <div className="oa-card-box">
            <div className="oa-card-box-head">
              1. Detected AI apps &amp; editors (1-click connect)
            </div>
            {detected.map((item) => (
              <div className="oa-sp-row" key={item.id}>
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 9,
                    minWidth: 0,
                  }}
                >
                  <ConnectorMark id={item.id} size={17} theme={theme} />
                  <strong>{item.displayName}</strong>
                </span>
                {item.status === "connected" ? (
                  <span className="oa-pill ok">&#10003; Connected</span>
                ) : item.status === "restart_needed" ? (
                  <span className="oa-pill warn">Restart needed</span>
                ) : item.status === "failed" ? (
                  <button
                    type="button"
                    className="oa-btn accent sm"
                    onClick={() => {
                      if (item.id !== "gemini") onConnect(item.id);
                    }}
                  >
                    Retry
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`oa-btn sm${item.id === "claude-desktop" ? " accent" : ""}`}
                    onClick={() => {
                      if (item.id !== "gemini") onConnect(item.id);
                    }}
                  >
                    Connect
                  </button>
                )}
              </div>
            ))}
          </div>

          <div
            className="oa-card-box"
            style={{
              padding: 14,
              display: "grid",
              gap: 12,
              alignContent: "space-between",
            }}
          >
            <div style={{ display: "grid", gap: 8 }}>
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
                  borderRadius: 7,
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
                  {selectedFolderPath ?? "No folder selected yet"}
                </span>
                <button
                  type="button"
                  className="oa-btn sm"
                  onClick={onPickFolder}
                >
                  Choose...
                </button>
              </div>
            </div>

            <div
              style={{
                fontSize: 11.5,
                color: "var(--oa-text-muted)",
                paddingTop: 8,
                borderTop: "1px solid var(--oa-divider)",
              }}
            >
              Workspace: <strong>{workspaceHost}</strong> ·{" "}
              <button
                type="button"
                className="oa-btn ghost sm"
                disabled={!onUseCustomServer}
                style={{
                  display: "inline",
                  height: "auto",
                  padding: 0,
                  color: "var(--oa-accent-fg)",
                  whiteSpace: "nowrap",
                }}
                onClick={onUseCustomServer}
              >
                Use custom server URL
              </button>
            </div>
          </div>
        </div>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            paddingTop: 12,
            borderTop: "1px solid var(--oa-divider)",
          }}
        >
          <button
            type="button"
            className="oa-btn sm"
            disabled={!onImportFiles}
            onClick={onImportFiles}
          >
            Import existing files or artifacts
          </button>
          <button
            type="button"
            className="oa-btn dark"
            onClick={onOpenWorkspace}
          >
            Open Workspace &rarr;
          </button>
        </div>
      </div>
    </section>
  );
}
