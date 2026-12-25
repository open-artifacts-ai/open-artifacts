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
  contextBootstrapEnabled?: boolean;
  onImportMemories?: () => void;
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
  contextBootstrapEnabled = false,
  onImportMemories,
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
        {contextBootstrapEnabled && onImportMemories && (
          <div className="oa-mb-entry-bar" data-memory-bootstrap-entry="">
            <span className="oa-mb-entry-bar-copy">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
                <path d="M20 3v4" />
                <path d="M22 5h-4" />
                <path d="M4 17v2" />
                <path d="M5 18H3" />
              </svg>
              <span>
                <strong>Optional:</strong> Import memories from local AI
                conversations on this computer
              </span>
            </span>
            <button
              type="button"
              className="oa-btn sm"
              onClick={onImportMemories}
            >
              Import memories
            </button>
          </div>
        )}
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
