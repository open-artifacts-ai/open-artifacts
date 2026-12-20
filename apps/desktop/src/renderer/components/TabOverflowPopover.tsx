import type { RefObject } from "react";
import type { DesktopTabSummary } from "../../main/tab-manager.ts";

export interface TabOverflowPopoverProps {
  visibleTabs: readonly DesktopTabSummary[];
  overflowTabs: readonly DesktopTabSummary[];
  activeTabId: string;
  popoverRef?: RefObject<HTMLDivElement | null>;
  onActivateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onClosePopover: () => void;
}

/**
 * Frosted Open Tabs overflow popover matching Edge-States Companion DoR v2 #5a.
 */
export function TabOverflowPopover({
  visibleTabs,
  overflowTabs,
  activeTabId,
  popoverRef,
  onActivateTab,
  onCloseTab,
  onClosePopover,
}: TabOverflowPopoverProps) {
  const totalCount = visibleTabs.length + overflowTabs.length;

  const renderRow = (tab: DesktopTabSummary) => {
    const isActive = tab.id === activeTabId;
    return (
      <div
        key={tab.id}
        className={`oa-pop-item${isActive ? " hi" : ""}`}
        style={{ padding: "5px 8px" }}
      >
        <button
          type="button"
          className="oa-tab-btn"
          title={tab.title}
          onClick={() => {
            onActivateTab(tab.id);
            onClosePopover();
          }}
        >
          {tab.dirty && (
            <span className="oa-dot dirty" role="img" aria-label="Unsaved" />
          )}
          <span className="oa-tab-lbl">{tab.title}</span>
        </button>
        {isActive ? (
          <span className="oa-pill acc">Active</span>
        ) : (
          <button
            type="button"
            className="oa-tab-close"
            aria-label={`Close ${tab.title}`}
            onClick={(e) => {
              e.stopPropagation();
              onCloseTab(tab.id);
            }}
          >
            &times;
          </button>
        )}
      </div>
    );
  };

  return (
    <div
      ref={popoverRef}
      className="oa-popover tabs-pop"
      role="dialog"
      aria-label={`Open Tabs (${totalCount})`}
    >
      <div
        style={{
          padding: "9px 12px 6px",
          fontFamily: "var(--oa-font-mono)",
          fontSize: 11,
          fontWeight: 500,
          letterSpacing: "0.07em",
          color: "var(--oa-text-muted)",
          textTransform: "uppercase",
        }}
      >
        Open Tabs ({totalCount})
      </div>
      <div className="oa-pop-list">
        {visibleTabs.map(renderRow)}
        {overflowTabs.length > 0 && <div className="oa-pop-sep" />}
        {overflowTabs.map(renderRow)}
      </div>
    </div>
  );
}
