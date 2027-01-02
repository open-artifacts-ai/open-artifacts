import type { ConnectorId } from "@oa/desktop-core";
import { useState } from "react";
import type { ConnectorItemState } from "../types.ts";
import { ConnectorMark } from "./ConnectorMark.tsx";
import { ConnectorSetup, type SwitchProps } from "./ConnectorSetup.tsx";

export interface ConnectorsPanelProps extends SwitchProps {
  connectors: readonly ConnectorItemState[];
  mcpUrl?: string;
  onCopy?: (id?: ConnectorId) => Promise<unknown>;
  onDownload?: (id: ConnectorId) => void;
}

export function ConnectorsPanel({
  connectors,
  mcpUrl,
  onCopy,
  onDownload,
  ...props
}: ConnectorsPanelProps) {
  const [notice, setNotice] = useState("");
  const host = mcpUrl
    ? (URL.parse(mcpUrl)?.host ?? "your workspace")
    : "your workspace";
  const remote = connectors.filter((c) => c.status === "remote_only");
  async function copy(id: ConnectorId) {
    try {
      await onCopy?.(id);
      setNotice("Copied to clipboard");
    } catch {
      setNotice("Could not copy. Check clipboard access and try again.");
    }
  }
  return (
    <div className="dsetup oa-connectors">
      <ConnectorSetup
        heading="h3"
        host={host}
        connectors={connectors}
        {...props}
        empty={
          <div className="chunk">
            <div className="grow">
              <strong>No desktop AI apps found</strong>
              <div className="sub">You can connect a web app below.</div>
              {onDownload && (
                <div className="actions">
                  {connectors.map(
                    ({ id, displayName, status }) =>
                      id !== "gemini" &&
                      status === "not_installed" && (
                        <button
                          type="button"
                          className="link"
                          key={id}
                          onClick={() => onDownload(id)}
                        >
                          Get {displayName}
                        </button>
                      ),
                  )}
                </div>
              )}
            </div>
          </div>
        }
      />
      {remote.length > 0 &&
        (props.redesigned ? (
          <section className="oa-d-card" aria-label="Web apps">
            <div className="oa-d-card-head">
              <div className="oa-d-card-head-text">
                <h2>Web apps</h2>
                <p>Connect browser-based AI apps with your workspace link.</p>
              </div>
            </div>
            <div className="box">
              {remote.map(
                ({ id, displayName }) =>
                  id !== "gemini" && (
                    <div key={id} className="chunk">
                      <span className="logo">
                        <ConnectorMark id={id} theme={props.theme} size={20} />
                      </span>
                      <div className="grow">
                        <strong>{displayName}</strong>
                        <div className="sub">
                          Add a connection from {displayName} Settings.
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn"
                        disabled={!onCopy || !mcpUrl}
                        onClick={() => void copy(id)}
                      >
                        Copy connection link
                      </button>
                    </div>
                  ),
              )}
            </div>
          </section>
        ) : (
          <>
            <h4>Web apps</h4>
            <div className="box">
              {remote.map(
                ({ id, displayName }) =>
                  id !== "gemini" && (
                    <div key={id} className="chunk">
                      <span className="logo">
                        <ConnectorMark id={id} theme={props.theme} size={20} />
                      </span>
                      <div className="grow">
                        <strong>{displayName}</strong>
                        <div className="sub">
                          Add a connection from {displayName} Settings.
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn"
                        disabled={!onCopy || !mcpUrl}
                        onClick={() => void copy(id)}
                      >
                        Copy connection link
                      </button>
                    </div>
                  ),
              )}
            </div>
          </>
        ))}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}
