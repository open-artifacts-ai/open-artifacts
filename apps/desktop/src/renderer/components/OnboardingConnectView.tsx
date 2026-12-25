import { type RefObject, useState } from "react";
import type { BusState, ConnectorItemState, DesktopOs } from "../types.ts";
import {
  ConnectorSetup,
  type SwitchProps,
  workspaceName,
} from "./ConnectorSetup.tsx";

import { SoloShell } from "./SoloShell.tsx";

export type DesktopFirstStep = "connect" | "memories" | "first-page";

export const DESKTOP_STARTER_PROMPT =
  "Publish a private starter page in Open Artifacts with a short summary of what we can work on together.";

export interface OnboardingConnectViewProps extends SwitchProps {
  os: DesktopOs;
  workspaceHost: string;
  mcpUrl: string;
  connectors: readonly ConnectorItemState[];
  /** #5851: When true (`onboarding.desktop_first`), renders the 3-step Desktop first-run flow. Off renders Variation A v4 unchanged. */
  desktopFirst?: boolean;
  /** Optional initial step for testing/direct entry when `desktopFirst` is true. */
  initialStep?: DesktopFirstStep;
  onOpenMemoryImport?: () => void;
  onCopyStarterPrompt?: (prompt: string) => void;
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

function connectorStatusText(item: ConnectorItemState): string {
  switch (item.status) {
    case "connected":
      return "Connected";
    case "checking":
      return "Connecting…";
    case "restart_needed":
      return "Restart needed";
    case "failed":
    case "config_error":
    case "unreadable":
      return item.error || "Could not connect";
    case "needs_reconnect":
      return "Needs reconnect";
    case "update_available":
      return "Update available";
    default:
      return "Found";
  }
}

function DesktopFirstFlow({
  connectors,
  mcpUrl,
  initialStep = "connect",
  contextBootstrapEnabled = false,
  onConnect,
  onRestartApp,
  onCopyMcpUrl,
  onImportMemories,
  onOpenMemoryImport,
  onCopyStarterPrompt,
  onOpenWorkspace,
}: {
  connectors: readonly ConnectorItemState[];
  mcpUrl: string;
  initialStep?: DesktopFirstStep;
  contextBootstrapEnabled?: boolean;
  onConnect: SwitchProps["onConnect"];
  onRestartApp?: SwitchProps["onRestartApp"];
  onCopyMcpUrl: (mcpUrl: string) => void;
  onImportMemories?: () => void;
  onOpenMemoryImport?: () => void;
  onCopyStarterPrompt?: (prompt: string) => void;
  onOpenWorkspace: () => void;
}) {
  const [step, setStep] = useState<DesktopFirstStep>(initialStep);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const scanHandler = contextBootstrapEnabled
    ? (onImportMemories ?? onOpenMemoryImport)
    : onOpenMemoryImport;

  const detected = connectors.filter(
    (item) => item.detected || item.status !== "not_installed",
  );

  const handleCopyPrompt = () => {
    if (onCopyStarterPrompt) {
      onCopyStarterPrompt(DESKTOP_STARTER_PROMPT);
    } else if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard
        .writeText(DESKTOP_STARTER_PROMPT)
        .catch(() => {});
    }
    setCopiedPrompt(true);
  };

  return (
    <div className="oa-df-card" data-desktop-first-onboarding="">
      <nav className="oa-df-steps" aria-label="Setup steps">
        <span
          className={`oa-df-step${step === "connect" ? " is-active" : ""}`}
          aria-current={step === "connect" ? "step" : undefined}
        >
          1 Connect AI apps
        </span>
        <span
          className={`oa-df-step${step === "memories" ? " is-active" : ""}`}
          aria-current={step === "memories" ? "step" : undefined}
        >
          2 Import memories
        </span>
        <span
          className={`oa-df-step${step === "first-page" ? " is-active" : ""}`}
          aria-current={step === "first-page" ? "step" : undefined}
        >
          3 First page
        </span>
      </nav>

      {step === "connect" && (
        <div data-desktop-first-step="connect">
          <h1 className="oa-df-h">Connect your AI apps</h1>
          <p className="oa-df-sub">
            {detected.length > 0
              ? "We found these on this computer."
              : "No supported AI apps were found on this computer yet."}
          </p>
          <div className="oa-df-list">
            {detected.length > 0 ? (
              detected.map((item) => {
                const isConnected = item.status === "connected";
                const isChecking = item.status === "checking";
                const isRestart = item.status === "restart_needed";
                const isFailed =
                  item.status === "failed" ||
                  item.status === "config_error" ||
                  item.status === "unreadable";
                const actionLabel = isConnected
                  ? "Connected"
                  : isChecking
                    ? "Connecting…"
                    : isRestart
                      ? "Restart"
                      : isFailed
                        ? "Retry"
                        : "Connect";
                return (
                  <div
                    key={item.id}
                    className="oa-df-row"
                    data-df-connector={item.id}
                  >
                    <span className="oa-df-row-copy">
                      <b>{item.displayName}</b>
                      <br />
                      <span className="oa-df-row-sub">
                        {connectorStatusText(item)}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="oa-df-btn"
                      disabled={isConnected || isChecking}
                      aria-label={`${actionLabel} ${item.displayName}`}
                      onClick={() => {
                        if (isRestart && onRestartApp) {
                          onRestartApp(item.id);
                        } else {
                          void onConnect(
                            item.id,
                            isFailed ? "retry" : undefined,
                          );
                        }
                      }}
                    >
                      {actionLabel}
                    </button>
                  </div>
                );
              })
            ) : (
              <div className="oa-df-row">
                <span className="oa-df-row-copy">
                  <b>Connection link</b>
                  <br />
                  <span className="oa-df-row-sub">{mcpUrl}</span>
                </span>
                <button
                  type="button"
                  className="oa-df-btn"
                  onClick={() => onCopyMcpUrl(mcpUrl)}
                >
                  Copy connection link
                </button>
              </div>
            )}
          </div>
          <div className="oa-df-foot">
            <button
              type="button"
              className="oa-df-btn"
              onClick={() => setStep("memories")}
            >
              Skip
            </button>
            <button
              type="button"
              className="oa-df-btn is-primary"
              onClick={() => setStep("memories")}
            >
              Continue
            </button>
          </div>
        </div>
      )}

      {step === "memories" && (
        <div data-desktop-first-step="memories">
          <h1 className="oa-df-h">Bring what your agents should know</h1>
          <p className="oa-df-sub">
            Optional. Nothing is sent until you review it.
          </p>
          <div className="oa-df-list">
            <div className="oa-df-row">
              <span className="oa-df-row-copy">
                <b>Import memories from conversations</b>
                <br />
                <span className="oa-df-row-sub">
                  {scanHandler
                    ? "Choose apps, preview what leaves this computer, then approve each one."
                    : "Memory import is not enabled on this workspace yet."}
                </span>
              </span>
              <button
                type="button"
                className="oa-df-btn"
                disabled={!scanHandler}
                onClick={() => scanHandler?.()}
              >
                Scan
              </button>
            </div>
          </div>
          <div className="oa-df-foot">
            <button
              type="button"
              className="oa-df-btn"
              onClick={() => setStep("connect")}
            >
              Back
            </button>
            <button
              type="button"
              className="oa-df-btn is-primary"
              onClick={() => setStep("first-page")}
            >
              Skip for now
            </button>
          </div>
        </div>
      )}

      {step === "first-page" && (
        <div data-desktop-first-step="first-page">
          <h1 className="oa-df-h">Make your first page</h1>
          <p className="oa-df-sub">
            Your connected agent publishes a private starter page.
          </p>
          <div className="oa-df-list">
            <div className="oa-df-row">
              <span className="oa-df-row-copy">
                <b>Starter page</b>
                <br />
                <span className="oa-df-row-sub">
                  {copiedPrompt ? "Prompt copied" : "Waiting for your agent…"}
                </span>
              </span>
              <button
                type="button"
                className="oa-df-btn"
                onClick={handleCopyPrompt}
              >
                Copy prompt
              </button>
            </div>
          </div>
          <div className="oa-df-foot">
            <button
              type="button"
              className="oa-df-btn"
              onClick={() => setStep("memories")}
            >
              Back
            </button>
            <button
              type="button"
              className="oa-df-btn is-primary"
              onClick={onOpenWorkspace}
            >
              Open workspace
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Variation A v4, retaining the zero-app screen from Edge-States v11, or the 3-step Desktop first-run flow behind `onboarding.desktop_first` (#5851). */
export function OnboardingConnectView({
  os,
  theme,
  workspaceHost,
  mcpUrl,
  connectors,
  desktopFirst = false,
  initialStep,
  onOpenMemoryImport,
  onCopyStarterPrompt,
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
      {desktopFirst ? (
        <DesktopFirstFlow
          connectors={connectors}
          mcpUrl={mcpUrl}
          initialStep={initialStep}
          contextBootstrapEnabled={contextBootstrapEnabled}
          onConnect={props.onConnect}
          onRestartApp={props.onRestartApp}
          onCopyMcpUrl={onCopyMcpUrl}
          onImportMemories={onImportMemories}
          onOpenMemoryImport={onOpenMemoryImport}
          onCopyStarterPrompt={onCopyStarterPrompt}
          onOpenWorkspace={onOpenWorkspace}
        />
      ) : (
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
      )}
    </SoloShell>
  );
}
