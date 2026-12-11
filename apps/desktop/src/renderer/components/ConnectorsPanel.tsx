import type { ConnectorId } from "@oa/desktop-core";
import { type ReactNode, useCallback, useRef, useState } from "react";
import { useDismissablePopover } from "../hooks/useDialogFocusTrap.ts";
import type { ConnectorItemState, DesktopTheme } from "../types.ts";
import { ConnectorMark } from "./ConnectorMark.tsx";
import { UiIcon } from "./Icons.tsx";

export interface ConnectorsPanelProps {
  theme: DesktopTheme;
  connectors: readonly ConnectorItemState[];
  onConnect: (id: ConnectorId) => void;
  onRedetect: () => void;
  onUpdateAll?: () => void;
  onRetryAllFailed?: () => void;
  onRestartApp?: (id: ConnectorId) => void;
  onCopyManualSnippet?: (id: ConnectorId, snippet: string) => void;
  onAddProjectFolder?: () => void;
  onCopyMcpConfig?: () => void;
  onOpenDocs?: (id: ConnectorId | "gemini") => void;
}

function statusPill(item: ConnectorItemState) {
  switch (item.status) {
    case "connected":
      return <span className="oa-pill ok">Up to date</span>;
    case "restart_needed":
      return <span className="oa-pill warn">Restart needed</span>;
    case "update_available":
      return <span className="oa-pill warn">Update available</span>;
    case "failed":
      return <span className="oa-pill err">Setup failed</span>;
    case "remote_only":
      return <span className="oa-pill acc">Remote MCP</span>;
    default:
      return <span className="oa-pill">Not installed</span>;
  }
}

function renderNoteWithCodePath(
  note: string,
  configPath: string | null,
): ReactNode {
  if (!configPath || !note.includes(configPath)) {
    return note;
  }
  const idx = note.indexOf(configPath);
  return (
    <>
      {note.slice(0, idx)}
      <code>{configPath}</code>
      {note.slice(idx + configPath.length)}
    </>
  );
}

/**
 * Agents & Connections panel matching Primary DoR v6 Screen 6 and
 * Edge-States Companion DoR v2 #2a (Restart needed & Setup failed ResultNotes).
 */
export function ConnectorsPanel({
  theme,
  connectors,
  onConnect,
  onRedetect,
  onUpdateAll,
  onRetryAllFailed,
  onRestartApp,
  onCopyManualSnippet,
  onAddProjectFolder,
  onCopyMcpConfig,
  onOpenDocs,
}: ConnectorsPanelProps) {
  const detected = connectors.filter((c) => c.detected);
  const notDetected = connectors.filter((c) => !c.detected);
  const failedCount = detected.filter((c) => c.status === "failed").length;
  const updateCount = detected.filter(
    (c) => c.status === "update_available",
  ).length;
  const [openMenuId, setOpenMenuId] = useState<ConnectorItemState["id"] | null>(
    null,
  );
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const closeMenu = useCallback(() => setOpenMenuId(null), []);

  useDismissablePopover(openMenuId !== null, menuContainerRef, closeMenu);

  return (
    <section
      className="oa-panel-body"
      data-theme={theme}
      aria-label="Agents and Connections"
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <div>
          <h1
            style={{
              margin: 0,
              fontSize: 18,
              fontWeight: 700,
              letterSpacing: "-0.02em",
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
          >
            <span>Agents &amp; Connections</span>
            <span className="oa-pill ok">{detected.length} detected</span>
          </h1>
          <div style={{ fontSize: 12.5, color: "var(--oa-text-2)" }}>
            1-click connect for detected AI apps on this computer
          </div>
        </div>

        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="oa-btn sm" onClick={onRedetect}>
            Re-detect
          </button>
          {failedCount > 0 ? (
            <button
              type="button"
              className="oa-btn accent sm"
              disabled={!onRetryAllFailed}
              onClick={onRetryAllFailed}
            >
              Retry failed ({failedCount})
            </button>
          ) : updateCount > 0 ? (
            <button
              type="button"
              className="oa-btn dark sm"
              disabled={!onUpdateAll}
              onClick={onUpdateAll}
            >
              Update All ({updateCount})
            </button>
          ) : null}
        </div>
      </div>

      <div className="oa-agent-list">
        {detected.map((item) => {
          const shortRestartLabel =
            item.id === "claude-desktop"
              ? "Restart Claude"
              : `Restart ${item.displayName}`;

          return (
            <div className="oa-agent-row" key={item.id}>
              <div className="oa-agent-head">
                <span className="oa-agent-ico">
                  <ConnectorMark id={item.id} size={19} theme={theme} />
                </span>
                <div className="oa-agent-info">
                  <div className="oa-agent-name">
                    <span>{item.displayName}</span>
                    {statusPill(item)}
                  </div>
                  <div className="oa-agent-path">
                    {item.configPath ??
                      item.subtitle ??
                      "Detected on this computer"}
                    {item.status === "connected" ? " · Connected" : ""}
                  </div>
                </div>

                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  {item.status === "restart_needed" && (
                    <button
                      type="button"
                      className="oa-btn sm"
                      disabled={!onRestartApp || item.id === "gemini"}
                      onClick={() => {
                        if (item.id !== "gemini") onRestartApp?.(item.id);
                      }}
                    >
                      {shortRestartLabel}
                    </button>
                  )}
                  {item.status === "failed" && (
                    <button
                      type="button"
                      className="oa-btn accent sm"
                      disabled={item.id === "gemini"}
                      onClick={() => {
                        if (item.id !== "gemini") onConnect(item.id);
                      }}
                    >
                      Retry
                    </button>
                  )}
                  {item.status === "update_available" && (
                    <button
                      type="button"
                      className="oa-btn accent sm"
                      disabled={item.id === "gemini"}
                      onClick={() => {
                        if (item.id !== "gemini") onConnect(item.id);
                      }}
                    >
                      Update
                    </button>
                  )}
                  {item.status === "not_installed" && (
                    <button
                      type="button"
                      className="oa-btn accent sm"
                      disabled={item.id === "gemini"}
                      onClick={() => {
                        if (item.id !== "gemini") onConnect(item.id);
                      }}
                    >
                      Connect
                    </button>
                  )}
                  {item.status === "connected" && (
                    <button
                      type="button"
                      className="oa-btn sm"
                      disabled={item.id === "gemini"}
                      onClick={() => {
                        if (item.id !== "gemini") onConnect(item.id);
                      }}
                    >
                      Repair
                    </button>
                  )}
                  <div
                    ref={openMenuId === item.id ? menuContainerRef : undefined}
                    style={{ position: "relative" }}
                  >
                    <button
                      type="button"
                      className="oa-btn sm icon-only"
                      aria-label={`More options for ${item.displayName}`}
                      aria-haspopup="menu"
                      aria-expanded={openMenuId === item.id}
                      disabled={
                        item.id === "gemini" && !onCopyMcpConfig && !onOpenDocs
                      }
                      onClick={() =>
                        setOpenMenuId((prev) =>
                          prev === item.id ? null : item.id,
                        )
                      }
                    >
                      <UiIcon name="dots" size={13} />
                    </button>
                    {openMenuId === item.id && (
                      <div
                        className="oa-popover row-menu-pop"
                        role="menu"
                        aria-label={`${item.displayName} options`}
                      >
                        <div className="oa-pop-list">
                          {item.id !== "gemini" && (
                            <button
                              type="button"
                              role="menuitem"
                              className="oa-pop-item"
                              onClick={() => {
                                closeMenu();
                                onConnect(item.id as ConnectorId);
                              }}
                            >
                              {item.status === "connected"
                                ? "Repair connection"
                                : "Reconnect"}
                            </button>
                          )}
                          {onCopyMcpConfig && (
                            <button
                              type="button"
                              role="menuitem"
                              className="oa-pop-item"
                              onClick={() => {
                                closeMenu();
                                onCopyMcpConfig();
                              }}
                            >
                              Copy MCP config
                            </button>
                          )}
                          <button
                            type="button"
                            role="menuitem"
                            className="oa-pop-item"
                            disabled={!onOpenDocs}
                            onClick={() => {
                              closeMenu();
                              onOpenDocs?.(item.id);
                            }}
                          >
                            View setup docs
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {item.status === "restart_needed" && item.note && (
                <div className="oa-banner warn" role="status">
                  <span>
                    {renderNoteWithCodePath(item.note, item.configPath)}
                  </span>
                </div>
              )}

              {item.status === "failed" && item.note && (
                <div className="oa-banner err" role="alert">
                  <span>
                    {renderNoteWithCodePath(item.note, item.configPath)}
                  </span>
                  {item.manualSnippet && item.id !== "gemini" && (
                    <button
                      type="button"
                      className="oa-btn sm"
                      disabled={!onCopyManualSnippet}
                      onClick={() =>
                        onCopyManualSnippet?.(
                          item.id as ConnectorId,
                          item.manualSnippet as string,
                        )
                      }
                    >
                      Copy config manually
                    </button>
                  )}
                </div>
              )}

              {item.status === "connected" && item.note && (
                <div className="oa-banner ok" role="status">
                  <span>
                    {renderNoteWithCodePath(item.note, item.configPath)}
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {notDetected.length > 0 && (
        <details className="oa-details-box">
          <summary>
            Not detected ({notDetected.length}) ·{" "}
            {notDetected.map((c) => c.displayName).join(", ")}
          </summary>
          <div className="oa-details-inner">
            {notDetected.map((item) => (
              <div className="oa-sp-row" key={item.id}>
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 10,
                  }}
                >
                  <ConnectorMark id={item.id} size={16} theme={theme} />
                  <strong>{item.displayName}</strong>
                </span>
                <button
                  type="button"
                  className="oa-btn sm"
                  disabled={!onOpenDocs}
                  onClick={() => onOpenDocs?.(item.id)}
                >
                  Docs
                </button>
              </div>
            ))}
          </div>
        </details>
      )}

      <div
        style={{
          borderRadius: 10,
          border: "1px solid var(--oa-divider)",
          background: "var(--oa-surface-2)",
          padding: "11px 14px",
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          fontSize: 12,
        }}
      >
        <span>
          <strong>Other agents &amp; skill folders:</strong> Global{" "}
          <code>~/.agents/skills</code> synced · or copy MCP config
        </span>
        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            className="oa-btn sm"
            disabled={!onAddProjectFolder}
            onClick={onAddProjectFolder}
          >
            Add project folder...
          </button>
          <button
            type="button"
            className="oa-btn sm"
            disabled={!onCopyMcpConfig}
            onClick={onCopyMcpConfig}
          >
            Copy MCP config
          </button>
        </div>
      </div>
    </section>
  );
}
