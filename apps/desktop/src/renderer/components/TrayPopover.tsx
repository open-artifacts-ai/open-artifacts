import {
  buildTrayMenuModel,
  type TrayMenuState,
} from "../../main/tray-menu.ts";
import type { DesktopOs } from "../types.ts";
import { OaMark } from "./Icons.tsx";

export interface TrayPopoverProps {
  os: DesktopOs;
  trayState: TrayMenuState;
  decisionPreview?: string;
  onAction: (itemId: string) => void;
}

function statusPillClass(status: TrayMenuState["syncStatus"]): string {
  if (status === "synced") return "oa-pill ok";
  if (status === "syncing") return "oa-pill acc";
  return "oa-pill warn";
}

function statusPillLabel(status: TrayMenuState["syncStatus"]): string {
  if (status === "synced") return "Synced";
  if (status === "syncing") return "Syncing";
  if (status === "paused") return "Paused";
  return "Offline";
}

/**
 * Frosted native Menu Bar (macOS) / System Tray (Windows 11) popover rendered
 * directly from `buildTrayMenuModel()`, matching Edge-States Companion DoR v2 #4.
 */
export function TrayPopover({
  os,
  trayState,
  decisionPreview,
  onAction,
}: TrayPopoverProps) {
  const model = buildTrayMenuModel({
    ...trayState,
    platform: os === "win" ? "win32" : "darwin",
  });
  const kQuick = os === "mac" ? "⌘K" : "Ctrl+K";
  const kQuit = os === "mac" ? "⌘Q" : "Alt+F4";
  const primaryFolder = trayState.folders[0];

  const hasDecisions = trayState.pendingDecisions > 0;
  const decisionItem = model.find((i) => i.id === "needs-decision");
  const pauseItem = model.find((i) => i.id === "toggle-pause");

  return (
    <div
      className="oa-popover tray-pop"
      role="dialog"
      aria-label="Open Artifacts menu bar"
    >
      <div
        style={{
          padding: "12px 14px",
          borderBottom: "1px solid var(--oa-divider)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <h1
          style={{
            margin: 0,
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            fontWeight: 700,
            fontSize: 13,
          }}
        >
          <OaMark size={16} />
          Open Artifacts
        </h1>
        <span className={statusPillClass(trayState.syncStatus)}>
          <span className="oa-dot" />
          {statusPillLabel(trayState.syncStatus)}
        </span>
      </div>

      <div className="oa-pop-list" role="menu" aria-label="Open Artifacts menu">
        {hasDecisions && decisionItem && (
          <>
            <button
              type="button"
              role="menuitem"
              className="oa-pop-item hi"
              onClick={() => onAction(decisionItem.id)}
            >
              <span>{decisionItem.label}</span>
              <span className="oa-pill acc">Open</span>
            </button>
            {decisionPreview && (
              <div
                style={{
                  padding: "2px 10px 4px",
                  fontSize: 11.5,
                  color: "var(--oa-text-muted)",
                }}
              >
                {decisionPreview}
              </div>
            )}
            <div className="oa-pop-sep" />
          </>
        )}

        <button
          type="button"
          role="menuitem"
          className="oa-pop-item"
          onClick={() => onAction("open-workspace")}
        >
          <span>Open Workspace</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="oa-pop-item"
          onClick={() => onAction("quick-open")}
        >
          <span>Quick Open</span>
          <span className="oa-kbd-mini">{kQuick}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="oa-pop-item"
          onClick={() => onAction("new-doc")}
        >
          <span>New Doc</span>
        </button>

        {primaryFolder && (
          <>
            <div className="oa-pop-sep" />
            <div
              style={{
                padding: "4px 10px 2px",
                fontSize: 10.5,
                fontWeight: 700,
                color: "var(--oa-text-muted)",
                textTransform: "uppercase",
              }}
            >
              Synced · {primaryFolder.displayName}
            </div>
            {pauseItem && (
              <button
                type="button"
                role="menuitem"
                className="oa-pop-item"
                onClick={() => onAction(pauseItem.id)}
              >
                <span>{pauseItem.label}</span>
                <span style={{ fontSize: 11.5, color: "var(--oa-text-muted)" }}>
                  {primaryFolder.fileCount} files
                </span>
              </button>
            )}
          </>
        )}

        <div className="oa-pop-sep" />
        <button
          type="button"
          role="menuitem"
          className="oa-pop-item"
          onClick={() => onAction("settings")}
        >
          <span>Settings...</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="oa-pop-item"
          onClick={() => onAction("quit")}
        >
          <span>Quit Open Artifacts</span>
          <span className="oa-kbd-mini">{kQuit}</span>
        </button>
      </div>
    </div>
  );
}
