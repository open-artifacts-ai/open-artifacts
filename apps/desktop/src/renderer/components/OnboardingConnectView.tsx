import type { ConnectorId, MemoryScanHarnessId } from "@oa/desktop-core";
import { type RefObject, useEffect, useRef, useState } from "react";
import type {
  MemoryScanDetectResponse,
  MemoryScanRunResponse,
  MemoryScanSubmitResponse,
} from "../../main/memory-bootstrap.ts";
import type { ChromeDesktopApi } from "../../preload/chrome-bridge.ts";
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

const WIZARD_STEP_LABELS = [
  "1. Identity",
  "2. Background",
  "3. Assistant",
  "4. AI Apps",
  "5. First Artifact",
] as const;

export type BackgroundMemoryScanApi = NonNullable<
  ChromeDesktopApi["memoryScan"]
>;

/** Strict allowlist mapping connected Desktop connectors to local memory-scan harnesses. */
const CONNECTOR_TO_MEMORY_HARNESS: Readonly<
  Partial<Record<ConnectorId, MemoryScanHarnessId>>
> = {
  "claude-code": "claude-code",
  codex: "codex",
  antigravity: "antigravity",
  opencode: "opencode",
  cursor: "cursor",
};

/** Returns only the memory-scan harnesses whose app is actively connected by the user. */
export function connectedMemoryHarnessesOf(
  connectors: readonly ConnectorItemState[],
): MemoryScanHarnessId[] {
  const out = new Set<MemoryScanHarnessId>();
  for (const c of connectors) {
    if (c.status !== "connected") continue;
    const harness = CONNECTOR_TO_MEMORY_HARNESS[c.id];
    if (harness) out.add(harness);
  }
  return [...out];
}

export type BackgroundMemoryImportResult =
  | { readonly status: "submitted"; readonly stagedCount: number }
  | { readonly status: "no_sources" }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly error: string };

/**
 * #6109 Screen 4 Desktop automatic background memory import:
 * runs `memory-scan:detect` -> `memory-scan:run` (with local secret redaction
 * from #5643) -> `memory-scan:submit` strictly scoped to consented, connected
 * harnesses, honoring AbortSignal cancellation cleanly.
 */
export async function runBackgroundMemoryImport(
  memoryScan: BackgroundMemoryScanApi,
  allowedHarnesses: readonly MemoryScanHarnessId[],
  opts?: { signal?: AbortSignal },
): Promise<BackgroundMemoryImportResult> {
  const signal = opts?.signal;
  const checkCancelled = () => {
    if (signal?.aborted) {
      void memoryScan.cancel().catch(() => {});
      return true;
    }
    return false;
  };
  if (allowedHarnesses.length === 0) {
    return { status: "no_sources" };
  }
  if (checkCancelled()) return { status: "cancelled" };

  const allowedSet = new Set<MemoryScanHarnessId>(allowedHarnesses);
  try {
    const detected = (await memoryScan.detect(90)) as
      | MemoryScanDetectResponse
      | undefined;
    if (checkCancelled()) return { status: "cancelled" };
    if (!detected?.ok) {
      return {
        status: "failed",
        error:
          (detected && "error" in detected && detected.error) ||
          "Couldn't check local conversations right now.",
      };
    }
    const harnesses: MemoryScanHarnessId[] = detected.sources
      .filter((s) => s.sessions > 0 && allowedSet.has(s.harness))
      .map((s) => s.harness);
    if (harnesses.length === 0) {
      return { status: "no_sources" };
    }
    const runRes = (await memoryScan.run({
      harnesses,
      sinceDays: 90,
      transcriptsOnly: true,
    })) as MemoryScanRunResponse | undefined;
    if (checkCancelled()) return { status: "cancelled" };
    if (!runRes?.ok) {
      if (runRes && "code" in runRes && runRes.code === "cancelled") {
        return { status: "cancelled" };
      }
      if (runRes && "code" in runRes && runRes.code === "no_signals") {
        return { status: "no_sources" };
      }
      return {
        status: "failed",
        error:
          (runRes && "error" in runRes && runRes.error) ||
          "Couldn't scan local conversations right now.",
      };
    }
    if (runRes.items.length === 0) {
      return { status: "no_sources" };
    }
    const keptSet = new Set<number>();
    for (const item of runRes.items) {
      for (const idx of item.signalIndices) {
        if (keptSet.size >= runRes.maxSignals) break;
        keptSet.add(idx);
      }
      if (keptSet.size >= runRes.maxSignals) break;
    }
    const keptSignalIndices = [...keptSet].sort((a, b) => a - b);
    if (keptSignalIndices.length === 0) {
      return { status: "no_sources" };
    }
    const submitRes = (await memoryScan.submit({
      scanId: runRes.scanId,
      keptSignalIndices,
    })) as MemoryScanSubmitResponse | undefined;
    if (checkCancelled()) return { status: "cancelled" };
    if (submitRes?.ok) {
      return { status: "submitted", stagedCount: submitRes.stagedCount };
    }
    return {
      status: "failed",
      error:
        (submitRes && "error" in submitRes && submitRes.error) ||
        "Couldn't draft memory proposals right now.",
    };
  } catch {
    if (signal?.aborted) return { status: "cancelled" };
    return {
      status: "failed",
      error: "Couldn't import local memories right now. Try again.",
    };
  }
}

export interface OnboardingConnectViewProps extends SwitchProps {
  os: DesktopOs;
  workspaceHost: string;
  mcpUrl: string;
  connectors: readonly ConnectorItemState[];
  /** #5851: When true (`onboarding.desktop_first`), renders the 3-step Desktop first-run flow. Off renders Variation A v4 unchanged. */
  desktopFirst?: boolean;
  /** #6109: When true (`onboarding.wizard_v1`), wraps the pixel-for-pixel ConnectorSetup in Screen 4 with background memory opt-in. */
  wizardV1?: boolean;
  /** Desktop memory scan IPC bridge for #6109 background memory import. */
  memoryScan?: BackgroundMemoryScanApi;
  /** Called when advancing/returning from #6109 Desktop Screen 4. */
  onWizardStep?: (
    nextStep: 3 | 5,
    opts: { bgMemoryOptIn: boolean; skipped?: boolean },
  ) => void;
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
  wizardV1 = false,
  memoryScan,
  onWizardStep,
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
  const [bgMemoryOptIn, setBgMemoryOptIn] = useState(true);
  const [importingMemory, setImportingMemory] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);
  const scanSessionRef = useRef(0);

  const connectedHarnesses = connectedMemoryHarnessesOf(connectors);
  const canImportMemory =
    contextBootstrapEnabled &&
    Boolean(memoryScan) &&
    connectedHarnesses.length > 0;

  // Cancel any in-flight memory scan on workspace change or unmount.
  useEffect(() => {
    void workspaceHost;
    return () => {
      scanSessionRef.current += 1;
      scanAbortRef.current?.abort();
      scanAbortRef.current = null;
      void memoryScan?.cancel().catch(() => {});
    };
  }, [workspaceHost, memoryScan]);

  const cancelActiveImport = () => {
    scanSessionRef.current += 1;
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    setImportingMemory(false);
    setMemoryError(null);
  };

  const navigateWizard = (
    nextStep: 3 | 5,
    opts: { bgMemoryOptIn: boolean; skipped?: boolean },
  ) => {
    if (onWizardStep) {
      onWizardStep(nextStep, opts);
    } else {
      onOpenWorkspace();
    }
  };

  const handleWizardAdvance = async (
    nextStep: 3 | 5,
    opts?: { skipped?: boolean; skipMemoryImport?: boolean },
  ) => {
    if (nextStep === 3 || opts?.skipped || opts?.skipMemoryImport) {
      cancelActiveImport();
      navigateWizard(nextStep, {
        bgMemoryOptIn: false,
        skipped: opts?.skipped,
      });
      return;
    }

    // Deduplicate concurrent Continue presses while a memory scan is running.
    if (importingMemory) return;

    const shouldRunImport =
      nextStep === 5 &&
      bgMemoryOptIn &&
      canImportMemory &&
      memoryScan !== undefined;

    if (!shouldRunImport) {
      setMemoryError(null);
      navigateWizard(5, { bgMemoryOptIn: false });
      return;
    }

    const session = ++scanSessionRef.current;
    const ac = new AbortController();
    scanAbortRef.current = ac;
    setImportingMemory(true);
    setMemoryError(null);

    const res = await runBackgroundMemoryImport(
      memoryScan,
      connectedHarnesses,
      { signal: ac.signal },
    );
    if (session !== scanSessionRef.current) return;
    scanAbortRef.current = null;
    setImportingMemory(false);

    if (res.status === "cancelled") return;
    if (res.status === "failed") {
      setMemoryError(res.error);
      return;
    }
    navigateWizard(5, { bgMemoryOptIn: res.status === "submitted" });
  };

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
      {wizardV1 ? (
        <div className="oa-wiz4-wrap" data-onboarding-wizard-desktop-s4="">
          <div className="oa-wiz4-progress">
            <div className="oa-wiz4-progress-meta">
              <span className="oa-wiz4-step-label">Step 4 of 5</span>
              <span>About 25 seconds</span>
            </div>
            <nav className="oa-wiz4-track" aria-label="Onboarding steps">
              {WIZARD_STEP_LABELS.map((lbl, idx) => {
                const n = idx + 1;
                const cls =
                  n === 4
                    ? "oa-wiz4-seg active"
                    : n < 4
                      ? "oa-wiz4-seg done"
                      : "oa-wiz4-seg";
                return (
                  <button
                    key={lbl}
                    type="button"
                    className={cls}
                    aria-current={n === 4 ? "step" : undefined}
                    disabled={n === 4 || importingMemory}
                    onClick={() => {
                      if (n < 4) void handleWizardAdvance(3);
                      else if (n > 4)
                        void handleWizardAdvance(5, { skipMemoryImport: true });
                    }}
                  >
                    <span className="oa-wiz4-bar" />
                    <span className="oa-wiz4-lbl">{lbl}</span>
                  </button>
                );
              })}
            </nav>
          </div>
          <ConnectorSetup
            heading="h1"
            connectors={connectors}
            emptyFooter={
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
            }
            host={workspaceHost}
            theme={theme}
            os={os}
            {...props}
          >
            {contextBootstrapEnabled && memoryScan && (
              <label className="oa-wiz4-optin" data-wizard-bg-memory-optin="">
                <input
                  type="checkbox"
                  checked={canImportMemory ? bgMemoryOptIn : false}
                  disabled={!canImportMemory || importingMemory}
                  onChange={(e) => {
                    setBgMemoryOptIn(e.target.checked);
                    setMemoryError(null);
                  }}
                />
                <div>
                  <div className="oa-wiz4-optin-title">
                    Also import context &amp; memory from connected apps in the
                    background
                  </div>
                  <div className="oa-wiz4-optin-sub">
                    {canImportMemory
                      ? "Scans only the apps you connected above. Review and approve any proposals later before they save."
                      : "Connect at least one supported AI app above to import memories from its local conversations."}
                  </div>
                </div>
              </label>
            )}
            {memoryError && (
              <div
                className="oa-row-bar bad"
                role="alert"
                data-wizard-memory-error=""
              >
                <span>{memoryError}</span>
                <div className="oa-app-actions">
                  <button
                    type="button"
                    className="oa-btn sm"
                    disabled={importingMemory}
                    onClick={() => void handleWizardAdvance(5)}
                  >
                    Retry
                  </button>
                  <button
                    type="button"
                    className="oa-btn sm"
                    disabled={importingMemory}
                    onClick={() =>
                      void handleWizardAdvance(5, { skipMemoryImport: true })
                    }
                  >
                    Continue without importing
                  </button>
                </div>
              </div>
            )}
            <div className="oa-wiz4-foot">
              <button
                type="button"
                className="oa-btn ghost"
                onClick={() => void handleWizardAdvance(5, { skipped: true })}
              >
                Skip
              </button>
              <div className="oa-wiz4-foot-r">
                <button
                  type="button"
                  className="oa-btn"
                  onClick={() => void handleWizardAdvance(3)}
                >
                  Back
                </button>
                <button
                  type="button"
                  className="oa-btn accent"
                  disabled={importingMemory}
                  onClick={() => void handleWizardAdvance(5)}
                >
                  {importingMemory ? "Importing memories..." : "Continue →"}
                </button>
              </div>
            </div>
          </ConnectorSetup>
        </div>
      ) : desktopFirst ? (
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
