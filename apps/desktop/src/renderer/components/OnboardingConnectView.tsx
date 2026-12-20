import type { RefObject } from "react";
import type { BusState, ConnectorItemState, DesktopOs } from "../types.ts";
import {
  ConnectorSetup,
  type SwitchProps,
  workspaceName,
} from "./ConnectorSetup.tsx";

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
  const empty =
    !props.scanFailed &&
    !props.guided?.length &&
    !connectors.some((c) => c.detected && c.status !== "remote_only");
  const ready = busState === "running" && !offline;
  const starting = busState === "starting" || busState === "restarting";
  return (
    <SoloShell
      os={os}
      theme={theme}
      label="Connect your AI apps"
      className="onboard-wide"
      wide={empty}
      full={!empty}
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
        connectors={connectors}
        emptyFooter={
          <>
            <div className="oa-connection-link">
              <code>{mcpUrl}</code>
              <button
                type="button"
                className="oa-btn sm"
                onClick={() => onCopyMcpUrl(mcpUrl)}
              >
                Copy connection link
              </button>
            </div>
            <button
              type="button"
              className="oa-btn accent"
              onClick={onOpenWorkspace}
            >
              Skip to workspace
            </button>
          </>
        }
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
