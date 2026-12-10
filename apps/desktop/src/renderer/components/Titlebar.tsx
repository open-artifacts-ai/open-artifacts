import { useState } from "react";
import type { TabBarSnapshot } from "../../main/tab-manager.ts";
import type { DesktopOs, UpdateBannerState } from "../types.ts";
import { OaMark } from "./Icons.tsx";
import { TabOverflowPopover } from "./TabOverflowPopover.tsx";

export interface TitlebarProps {
  os: DesktopOs;
  snapshot: TabBarSnapshot;
  offline: boolean;
  liveAgentCount?: number;
  updateState?: UpdateBannerState;
  overflowOpenDefault?: boolean;
  onActivateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onToggleUpdatePopover?: () => void;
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
  offline,
  liveAgentCount = 0,
  updateState = { status: "idle" },
  overflowOpenDefault = false,
  onActivateTab,
  onCloseTab,
  onToggleUpdatePopover,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
}: TitlebarProps) {
  const [overflowOpen, setOverflowOpen] = useState(overflowOpenDefault);
  const homeActive = snapshot.activeTabId === snapshot.homeTab.id;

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
            <span>{snapshot.homeTab.title}</span>
          </button>

          {snapshot.visibleTabs.length > 0 && <span className="oa-tab-sep" />}

          {snapshot.visibleTabs.map((tab) => {
            const isActive = tab.id === snapshot.activeTabId;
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
                  {tab.dirty && (
                    <span
                      className="oa-dot dirty"
                      role="img"
                      aria-label="Unsaved edits"
                    />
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

          {snapshot.overflowTabs.length > 0 && (
            <button
              type="button"
              className="oa-tab-more"
              aria-expanded={overflowOpen}
              aria-haspopup="dialog"
              onClick={() => setOverflowOpen((prev) => !prev)}
            >
              +{snapshot.overflowTabs.length} &#9662;
            </button>
          )}
        </nav>
      </div>

      <div className="oa-tb-right">
        {updateState.status === "ready" ? (
          <button
            type="button"
            className="oa-upd-pill"
            onClick={onToggleUpdatePopover}
          >
            <span className="oa-dot" />
            Update ready · v{updateState.version}
          </button>
        ) : updateState.status === "downloading" ? (
          <button
            type="button"
            className="oa-upd-pill"
            onClick={onToggleUpdatePopover}
          >
            Downloading {updateState.version} ·{" "}
            {Math.round(updateState.percent)}%
          </button>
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
            onClick={onWindowMinimize}
          >
            &#8722;
          </button>
          <button
            type="button"
            aria-label="Maximize window"
            onClick={onWindowMaximize}
          >
            &#9633;
          </button>
          <button
            type="button"
            aria-label="Close window"
            onClick={onWindowClose}
          >
            &#10005;
          </button>
        </div>
      </div>

      {overflowOpen && snapshot.overflowTabs.length > 0 && (
        <TabOverflowPopover
          visibleTabs={snapshot.visibleTabs}
          overflowTabs={snapshot.overflowTabs}
          activeTabId={snapshot.activeTabId}
          onActivateTab={onActivateTab}
          onCloseTab={onCloseTab}
          onClosePopover={() => setOverflowOpen(false)}
        />
      )}
    </header>
  );
}
