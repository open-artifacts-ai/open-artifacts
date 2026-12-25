import { type RefObject, useCallback, useRef, useState } from "react";
import type { TabBarSnapshot } from "../../main/tab-manager.ts";
import { useDismissablePopover } from "../hooks/useDialogFocusTrap.ts";
import type {
  BusState,
  DesktopOs,
  SyncedFolderState,
  UpdateBannerState,
} from "../types.ts";
import { OaMark } from "./Icons.tsx";
import {
  InstanceGlyph,
  InstanceMark,
  type InstanceUiSummary,
} from "./InstancesUi.tsx";
import { TabOverflowPopover } from "./TabOverflowPopover.tsx";
import { WindowControls, type WindowControlsProps } from "./WindowControls.tsx";

function folderStatus(statuses: readonly SyncedFolderState["status"][] = []) {
  const counts = { synced: 0, syncing: 0, paused: 0, error: 0 };
  for (const status of statuses) counts[status]++;
  if (!counts.paused && !counts.error) return null;

  const parts = [
    counts.synced && `${counts.synced} synced`,
    counts.syncing && `${counts.syncing} syncing`,
    counts.paused && `${counts.paused} paused`,
    counts.error && `${counts.error} error${counts.error === 1 ? "" : "s"}`,
  ].filter(Boolean);
  return {
    tone: counts.error ? "err" : "warn",
    label: parts.join(" · "),
    detail: parts.slice(0, -1).join(" · "),
    primary: parts.at(-1),
  };
}

export interface TitlebarProps extends WindowControlsProps {
  os: DesktopOs;
  snapshot: TabBarSnapshot;
  suppressActiveTab?: boolean;
  settingsOpen?: boolean;
  offline: boolean;
  busState?: BusState;
  helperOpen?: boolean;
  helperTriggerRef?: RefObject<HTMLButtonElement | null>;
  onHelper?: () => void;
  /** The workspace itself cannot be reached (Launch Offline, DoR v11 #7). */
  unreachable?: boolean;
  liveAgentCount?: number;
  folderStatuses?: readonly SyncedFolderState["status"][];
  updateState?: UpdateBannerState;
  overflowOpenDefault?: boolean;
  updateTriggerRef?: RefObject<HTMLButtonElement | null>;
  onHistory?: (direction: "back" | "forward") => void;
  onActivateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onToggleUpdatePopover?: () => void;
  onOverflowOpenChange?: (open: boolean) => void;
  instances?: readonly InstanceUiSummary[];
  activeInstanceId?: string | null;
  instanceMenuOpen?: boolean;
  instanceTriggerRef?: RefObject<HTMLButtonElement | null>;
  onToggleInstanceMenu?: () => void;
}

/**
 * Native multi-tab window titlebar matching Primary DoR v6 + Companion DoR v2 #5a & #6:
 * pinned non-closable Home tab, <=5 visible tabs, dirty dot, `+N ▾` overflow popover,
 * connectivity/sync badge, and quiet Auto-Update pill.
 */
export function Titlebar({
  os,
  snapshot,
  suppressActiveTab = false,
  settingsOpen = false,
  offline,
  busState,
  helperOpen,
  helperTriggerRef,
  onHelper,
  unreachable = false,
  liveAgentCount = 0,
  folderStatuses,
  updateState = { status: "idle" },
  overflowOpenDefault = false,
  updateTriggerRef,
  onHistory,
  onActivateTab,
  onCloseTab,
  onToggleUpdatePopover,
  onOverflowOpenChange,
  instances,
  activeInstanceId,
  instanceMenuOpen = false,
  instanceTriggerRef,
  onToggleInstanceMenu,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
}: TitlebarProps) {
  const [overflowOpen, setOverflowOpen] = useState(overflowOpenDefault);
  const overflowPopoverRef = useRef<HTMLDivElement | null>(null);
  const overflowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const setOverflowState = useCallback(
    (next: boolean) => {
      setOverflowOpen(next);
      onOverflowOpenChange?.(next);
    },
    [onOverflowOpenChange],
  );
  const closeOverflow = useCallback(
    () => setOverflowState(false),
    [setOverflowState],
  );

  // An active page must stay reachable even when it was opened in overflow.
  const activeTab = suppressActiveTab
    ? undefined
    : [...snapshot.visibleTabs, ...snapshot.overflowTabs].find(
        (tab) => tab.id === snapshot.activeTabId,
      );
  const failedTab = activeTab?.loadFailed ? activeTab : undefined;
  const stripTabs =
    activeTab && (failedTab || snapshot.overflowTabs.includes(activeTab))
      ? [
          activeTab,
          ...snapshot.visibleTabs.filter((tab) => tab !== activeTab),
        ].slice(0, Math.max(1, snapshot.visibleTabs.length))
      : snapshot.visibleTabs;
  const totalArtifactTabs =
    snapshot.visibleTabs.length + snapshot.overflowTabs.length;
  const hiddenCount = totalArtifactTabs - stripTabs.length;
  const compactHidden = failedTab ? totalArtifactTabs - 1 : totalArtifactTabs;
  const sync = folderStatus(folderStatuses);
  const syncing = folderStatuses?.includes("syncing");
  const helperTone =
    busState === "error"
      ? "err"
      : busState !== "running"
        ? "warn"
        : syncing
          ? ""
          : "ok";
  const homeActive =
    !suppressActiveTab && snapshot.activeTabId === snapshot.homeTab.id;

  const activeInstanceIndex =
    instances && instances.length > 0
      ? Math.max(
          0,
          instances.findIndex((inst) => inst.instanceId === activeInstanceId),
        )
      : -1;
  const activeInstance =
    instances && activeInstanceIndex >= 0
      ? instances[activeInstanceIndex]
      : instances?.[0];
  const current = homeActive ? snapshot.homeTab : activeTab;
  useDismissablePopover(
    overflowOpen && totalArtifactTabs > 0,
    overflowPopoverRef,
    closeOverflow,
    overflowTriggerRef,
  );

  return (
    <header
      className="oa-titlebar"
      data-os={os}
      data-multi-tab={
        totalArtifactTabs > 0 && !suppressActiveTab ? "" : undefined
      }
      data-failed-tab={failedTab ? "" : undefined}
    >
      <div className="oa-tb-left">
        <div className="oa-mac-lights" aria-hidden="true">
          <span className="oa-ml r" />
          <span className="oa-ml y" />
          <span className="oa-ml g" />
        </div>

        <div className="oa-history">
          {(["back", "forward"] as const).map((direction) => {
            const back = direction === "back";
            const label = back ? "Back" : "Forward";
            const shortcut =
              os === "mac"
                ? back
                  ? "⌘["
                  : "⌘]"
                : back
                  ? "Alt + ←"
                  : "Alt + →";
            return (
              <button
                type="button"
                key={direction}
                aria-label={label}
                title={`${label}  ${shortcut}`}
                disabled={!(back ? current?.canGoBack : current?.canGoForward)}
                onClick={() => onHistory?.(direction)}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.85"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path
                    d={back ? "M19 12H5m7 7-7-7 7-7" : "M5 12h14m-7-7 7 7-7 7"}
                  />
                </svg>
              </button>
            );
          })}
        </div>
        {activeInstance && (
          <button
            id="oa-instance-switch"
            ref={instanceTriggerRef}
            type="button"
            className="oa-inst-switch"
            title={activeInstance.host}
            aria-label={`Switch instance (${activeInstance.host})`}
            aria-expanded={instanceMenuOpen}
            aria-haspopup="dialog"
            onClick={onToggleInstanceMenu}
          >
            <InstanceMark
              label={activeInstance.label}
              index={activeInstanceIndex}
              compact
            />
            <span className="oa-inst-switch-label">{activeInstance.label}</span>
            <InstanceGlyph kind="down" />
          </button>
        )}
        <nav className="oa-tab-strip" aria-label="Open tabs">
          <button
            type="button"
            className={`oa-tab-home${homeActive ? " active" : ""}`}
            title={
              suppressActiveTab ? "Back to workspace" : snapshot.homeTab.title
            }
            aria-label={
              suppressActiveTab
                ? "Back to workspace"
                : totalArtifactTabs
                  ? "Home"
                  : undefined
            }
            aria-current={homeActive ? "page" : undefined}
            onClick={() => onActivateTab(snapshot.homeTab.id)}
          >
            <OaMark size={14} />
            <span className="oa-home-desktop">
              {suppressActiveTab
                ? "← Workspace"
                : totalArtifactTabs
                  ? "Open Artifacts"
                  : snapshot.homeTab.title}
            </span>
            <span className="oa-home-compact">
              {suppressActiveTab
                ? "← Workspace"
                : failedTab
                  ? "Home"
                  : "Open Artifacts"}
            </span>
          </button>

          {stripTabs.length > 0 && <span className="oa-tab-sep" />}

          {stripTabs.map((tab) => {
            const isActive =
              !suppressActiveTab &&
              !settingsOpen &&
              tab.id === snapshot.activeTabId;
            return (
              <div
                key={tab.id}
                className={`oa-tab${isActive ? " active" : ""}`}
              >
                <button
                  type="button"
                  className="oa-tab-btn"
                  title={tab.title}
                  aria-current={isActive ? "page" : undefined}
                  onClick={() => onActivateTab(tab.id)}
                >
                  {tab.loadFailed ? (
                    <span
                      className="oa-dot failed"
                      role="img"
                      aria-label="Load failed"
                    />
                  ) : (
                    tab.dirty && (
                      <span
                        className="oa-dot dirty"
                        role="img"
                        aria-label="Unsaved edits"
                      />
                    )
                  )}
                  <span className="oa-tab-lbl">{tab.title}</span>
                </button>
                <button
                  type="button"
                  className="oa-tab-close"
                  aria-label={`Close ${tab.title}`}
                  onClick={() => onCloseTab(tab.id)}
                >
                  &times;
                </button>
              </div>
            );
          })}

          {compactHidden > 0 && (
            <button
              ref={overflowTriggerRef}
              type="button"
              className={`oa-tab-more${hiddenCount === 0 ? " oa-more-compact-only" : ""}`}
              aria-expanded={overflowOpen}
              aria-haspopup="dialog"
              onClick={() => setOverflowState(!overflowOpen)}
            >
              {hiddenCount > 0 && (
                <span className="oa-more-desktop">+{hiddenCount} &#9662;</span>
              )}
              <span className="oa-more-compact">+{compactHidden} &#9662;</span>
            </button>
          )}
        </nav>
      </div>

      <div className="oa-tb-right">
        {updateState.status === "ready" ? (
          <button
            ref={updateTriggerRef}
            type="button"
            className="oa-upd-pill"
            onClick={onToggleUpdatePopover}
          >
            <span className="oa-dot" />
            Update ready · v{updateState.version}
          </button>
        ) : updateState.status === "downloading" ? (
          <button
            ref={updateTriggerRef}
            type="button"
            className="oa-upd-pill"
            onClick={onToggleUpdatePopover}
          >
            Downloading {updateState.version} ·{" "}
            {Math.round(updateState.percent)}%
          </button>
        ) : unreachable || offline ? (
          <button
            type="button"
            className={unreachable ? "oa-pill err" : "oa-pill warn"}
            ref={helperTriggerRef}
            title="Desktop helper"
            aria-expanded={helperOpen}
            aria-haspopup="dialog"
            onClick={onHelper}
          >
            <span className="oa-dot" />
            Offline
            {!unreachable && (
              <span className="oa-pill-detail"> · auto-syncs on reconnect</span>
            )}
          </button>
        ) : failedTab ? null : sync ? (
          <span
            className={`oa-pill ${sync.tone}`}
            role="status"
            aria-label={sync.label}
            title={sync.label}
          >
            <span className="oa-dot" />
            {sync.detail && (
              <span className="oa-folder-detail">{sync.detail} · </span>
            )}
            {sync.primary}
          </span>
        ) : (
          <button
            type="button"
            className={`oa-pill ${helperTone}`}
            title="Desktop helper"
            ref={helperTriggerRef}
            aria-haspopup="dialog"
            aria-expanded={helperOpen}
            onClick={onHelper}
          >
            <span className="oa-dot" />
            {busState !== "running" ? (
              busState === "starting" || busState === "restarting" ? (
                "Starting helper"
              ) : busState === "offline" || !busState ? (
                "Checking helper"
              ) : (
                "Helper offline"
              )
            ) : (
              <>
                {!syncing && liveAgentCount > 0 && (
                  <span className="oa-compact-agents">{liveAgentCount}</span>
                )}
                <span
                  className={
                    syncing || liveAgentCount === 0
                      ? undefined
                      : "oa-sync-summary"
                  }
                >
                  {liveAgentCount > 0 && (
                    <span className="oa-pill-agents">
                      {liveAgentCount}{" "}
                      {liveAgentCount === 1 ? "agent" : "agents"} live
                      <span className="oa-pill-muted"> · </span>
                    </span>
                  )}
                  <span
                    className={liveAgentCount > 0 ? "oa-pill-muted" : undefined}
                  >
                    {syncing ? "Syncing" : "Synced"}
                  </span>
                </span>
              </>
            )}
          </button>
        )}

        <WindowControls
          onWindowMinimize={onWindowMinimize}
          onWindowMaximize={onWindowMaximize}
          onWindowClose={onWindowClose}
        />
      </div>

      {overflowOpen && totalArtifactTabs > 0 && (
        <TabOverflowPopover
          popoverRef={overflowPopoverRef}
          visibleTabs={snapshot.visibleTabs}
          overflowTabs={snapshot.overflowTabs}
          activeTabId={snapshot.activeTabId}
          onActivateTab={onActivateTab}
          onCloseTab={onCloseTab}
          onClosePopover={closeOverflow}
        />
      )}
    </header>
  );
}
