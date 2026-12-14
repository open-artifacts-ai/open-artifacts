import type { ConnectorId } from "@oa/desktop-core";
import { useState } from "react";
import type { ConnectorItemState } from "../types.ts";
import { ConnectorMark } from "./ConnectorMark.tsx";
import {
  CheckingApps,
  ConnectorSwitch,
  SetupIssue,
  type SwitchProps,
} from "./ConnectorSetup.tsx";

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
  const detected = connectors.filter(
    (c) => c.detected && c.status !== "remote_only",
  );
  const remote = connectors.filter((c) => c.status === "remote_only");
  const paused =
    !!props.offline || detected.some((c) => c.status === "stopped");
  async function copy(id: ConnectorId) {
    try {
      await onCopy?.(id);
      setNotice("Copied to clipboard");
    } catch {
      setNotice("Could not copy. Check clipboard access and try again.");
    }
  }
  return (
    <div className="dsetup">
      <div className="s-head">
        <div className="grow">
          <h3>Connected AI apps</h3>
          <div className="sub">
            {props.checkingApps || detected.length
              ? `Turn on the apps you want to use with ${host}.`
              : "On this computer"}
          </div>
        </div>
        <button
          type="button"
          className="btn"
          aria-busy={props.checkingApps}
          disabled={props.checkingApps}
          onClick={props.onRedetect}
        >
          Re-detect
        </button>
      </div>
      {!props.checkingApps && paused && <SetupIssue {...props} />}
      <div className="box">
        {props.checkingApps ? (
          <CheckingApps />
        ) : detected.length ? (
          detected.map((item) => (
            <ConnectorSwitch
              {...props}
              key={item.id}
              item={item}
              host={host}
              paused={paused}
              onCopyManualSnippet={onCopy ? (id) => void copy(id) : undefined}
            />
          ))
        ) : (
          <div className="chunk">
            <div className="grow">
              <strong>No desktop AI apps found</strong>
              <div className="sub">
                Install a supported app, then select Re-detect. You can connect
                a web app below.
              </div>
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
        )}
      </div>
      {remote.length > 0 && (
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
      )}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}
