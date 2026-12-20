import type { RefObject } from "react";
import type { BusState, ConnectorItemState, DesktopOs } from "../types.ts";
import {
  ConnectorSetup,
  type SwitchProps,
  workspaceName,
} from "./ConnectorSetup.tsx";
import { UiIcon } from "./Icons.tsx";
import { SoloShell } from "./SoloShell.tsx";

export interface OnboardingConnectViewProps extends SwitchProps {
  os: DesktopOs;
  workspaceHost: string;
  mcpUrl: string;
  connectors: readonly ConnectorItemState[];
  onUseCustomServer?: () => void;
  onOpenWorkspace: () => void;
  onCopyMcpUrl: (mcpUrl: string) => void;
  onWindowMinimize?: () => void;
  onWindowMaximize?: () => void;
  onWindowClose?: () => void;
  busState?: BusState;
  offline?: boolean;
  helperOpen?: boolean;
  onHelper?: () => void;
  helperTriggerRef?: RefObject<HTMLButtonElement | null>;
}

/** Variation A v4, retaining the zero-app screen from Edge-States v11. */
export function OnboardingConnectView({
  os,
  theme,
  workspaceHost,
  mcpUrl,
  connectors,
  onUseCustomServer,
  onOpenWorkspace,
  onCopyMcpUrl,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
  busState,
  offline,
  helperOpen,
  onHelper,
  helperTriggerRef,
  ...props
}: OnboardingConnectViewProps) {
  const { checkingApps, localSyncEnabled, onRedetect } = props;
  const detected = connectors.filter(
    (c) => c.detected && c.status !== "remote_only",
  );
  if (!checkingApps && detected.length === 0) {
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
          <h1 className="oa-solo-h" style={{ fontSize: "var(--oa-text-lg)" }}>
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
              borderRadius: "var(--oa-radius-lg)",
              border: "1px solid var(--oa-divider)",
              background: "var(--oa-surface-2)",
            }}
          >
            <code
              style={{
                fontSize: "var(--oa-text-xs)",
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

  const ready = busState === "running" && !offline;
  const starting = busState === "starting" || busState === "restarting";
  return (
    <SoloShell
      os={os}
      theme={theme}
      label="Connect your AI apps"
      className="onboard-wide"
      full
      onWindowMinimize={onWindowMinimize}
      onWindowMaximize={onWindowMaximize}
      onWindowClose={onWindowClose}
      titlebarAccessory={
        <button
          type="button"
          className={`oa-pill${ready ? " ok" : ""}`}
          ref={helperTriggerRef}
          title="Desktop helper"
          aria-haspopup="dialog"
          aria-expanded={helperOpen}
          onClick={onHelper}
        >
          <span className="oa-dot" />
          {offline
            ? "Offline"
            : ready
              ? "Helper ready"
              : starting
                ? "Starting helper"
                : busState === "offline" || !busState
                  ? "Checking helper"
                  : "Helper offline"}
        </button>
      }
    >
      <ConnectorSetup
        heading="h1"
        detected={detected}
        host={workspaceHost}
        theme={theme}
        os={os}
        {...props}
      >
        <div className="oa-foot">
          <span>
            Workspace: <strong>{workspaceName(workspaceHost)}</strong> ·{" "}
            <button
              type="button"
              className="oa-btn ghost sm"
              disabled={!onUseCustomServer}
              onClick={onUseCustomServer}
            >
              Switch workspace
            </button>
          </span>
          <button
            type="button"
            className="oa-btn accent"
            onClick={onOpenWorkspace}
          >
            Open Workspace →
          </button>
        </div>
      </ConnectorSetup>
    </SoloShell>
  );
}
