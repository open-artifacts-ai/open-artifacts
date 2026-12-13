import { type RefObject, useCallback, useRef, useState } from "react";
import type { TabBarSnapshot } from "../../main/tab-manager.ts";
import { useDismissablePopover } from "../hooks/useDialogFocusTrap.ts";
import type { DesktopOs, UpdateBannerState } from "../types.ts";
import { OaMark } from "./Icons.tsx";
import { TabOverflowPopover } from "./TabOverflowPopover.tsx";

export interface TitlebarProps {
  os: DesktopOs;
  snapshot: TabBarSnapshot;
  suppressActiveTab?: boolean;
  offline: boolean;
  /** The workspace itself cannot be reached (Launch Offline, DoR v11 #7). */
  unreachable?: boolean;
  liveAgentCount?: number;
  updateState?: UpdateBannerState;
  overflowOpenDefault?: boolean;
  updateTriggerRef?: RefObject<HTMLButtonElement | null>;
  onActivateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onToggleUpdatePopover?: () => void;
  onOverflowOpenChange?: (open: boolean) => void;
  onWindowMinimize?: () => void;
  onWindowMaximize?: () => void;
  onWindowClose?: () => void;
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
  offline,
  unreachable = false,
  liveAgentCount = 0,
  updateState = { status: "idle" },
  overflowOpenDefault = false,
  updateTriggerRef,
  onActivateTab,
  onCloseTab,
  onToggleUpdatePopover,
  onOverflowOpenChange,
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

  const totalArtifactTabs =
    snapshot.visibleTabs.length + snapshot.overflowTabs.length;
  const homeActive =
    !suppressActiveTab && snapshot.activeTabId === snapshot.homeTab.id;

  useDismissablePopover(
    overflowOpen && totalArtifactTabs > 0,
    overflowPopoverRef,
    closeOverflow,
    overflowTriggerRef,
  );

  return (
    <header className="oa-titlebar" data-os={os}>
      <div className="oa-tb-left">
        <div className="oa-mac-lights" aria-hidden="true">
          <span className="oa-ml r" />
          <span className="oa-ml y" />
          <span className="oa-ml g" />
        </div>

        <nav className="oa-tab-strip" aria-label="Open tabs">
          <button
            type="button"
            className={`oa-tab-home${homeActive ? " active" : ""}`}
            aria-current={homeActive ? "page" : undefined}
            onClick={() => onActivateTab(snapshot.homeTab.id)}
          >
            <OaMark size={14} />
            <span className="oa-home-desktop">{snapshot.homeTab.title}</span>
            <span className="oa-home-compact">Open Artifacts</span>
          </button>

          {snapshot.visibleTabs.length > 0 && <span className="oa-tab-sep" />}

          {snapshot.visibleTabs.map((tab) => {
            const isActive =
              !suppressActiveTab && tab.id === snapshot.activeTabId;
            return (
              <div
                key={tab.id}
                className={`oa-tab${isActive ? " active" : ""}`}
              >
                <button
                  type="button"
                  className="oa-tab-btn"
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

          {totalArtifactTabs > 0 && (
            <button
              ref={overflowTriggerRef}
              type="button"
              className={`oa-tab-more${snapshot.overflowTabs.length === 0 ? " oa-more-compact-only" : ""}`}
              aria-expanded={overflowOpen}
              aria-haspopup="dialog"
              onClick={() => setOverflowState(!overflowOpen)}
            >
              {snapshot.overflowTabs.length > 0 && (
                <span className="oa-more-desktop">
                  +{snapshot.overflowTabs.length} &#9662;
                </span>
              )}
              <span className="oa-more-compact">
                +{totalArtifactTabs} &#9662;
              </span>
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
        ) : unreachable ? (
          <span className="oa-pill err">
            <span className="oa-dot" />
            Offline
          </span>
        ) : offline ? (
          <span className="oa-pill warn">
            <span className="oa-dot" />
            Offline
            <span className="oa-pill-detail"> · auto-syncs on reconnect</span>
          </span>
        ) : (
          <span className="oa-pill ok">
            <span className="oa-dot" />
            {liveAgentCount > 0 ? (
              <>
                <span className="oa-pill-agents">
                  {liveAgentCount} agents live ·{" "}
                </span>
                Synced
              </>
            ) : (
              "Synced"
            )}
          </span>
        )}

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
