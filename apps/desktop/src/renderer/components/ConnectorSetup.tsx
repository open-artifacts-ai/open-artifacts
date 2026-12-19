import type { ConnectorAction, ConnectorId } from "@oa/desktop-core";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { displayConfigPath } from "../connector-outcomes.ts";
import type { ConnectorItemState, DesktopOs, DesktopTheme } from "../types.ts";
import { ConnectorMark } from "./ConnectorMark.tsx";
import { OaMark } from "./Icons.tsx";
import { renderNoteWithCodePath } from "./NoteWithPath.tsx";
import "./connector-setup.css";

export type SetupAction = ConnectorAction | "retry";
export type OnSetup = (
  id: ConnectorId,
  action?: SetupAction,
) => undefined | Promise<boolean>;

export interface SwitchProps {
  checkingApps?: boolean;
  theme: DesktopTheme;
  os?: DesktopOs;
  onConnect: OnSetup;
  onDisconnect?: (id: ConnectorId) => void;
  onRestartApp?: (id: ConnectorId) => void;
  onRedetect: () => void;
  selectedFolderPath?: string | null;
  localSyncEnabled?: boolean;
  onPickFolder?: () => void;
}

export const WORKSPACE_ERROR_RE =
  /^(?:This workspace needs an update|Machine limit reached|This computer is linked to a different account|This workspace’s plan does not allow new machines|The bus is disabled on this workspace|The workspace could not enroll this computer|Could not enroll this computer|The workspace took too long to enroll this computer)/;

function isWorkspaceError(error: string | undefined): error is string {
  return Boolean(error && WORKSPACE_ERROR_RE.test(error));
}

export function workspaceName(host: string) {
  return host === "hq.open-artifacts.app" ? "Open Artifacts HQ" : host;
}

function repairIssue(item: ConnectorItemState) {
  switch (item.status) {
    case "config_error":
      return `Invalid ${item.id === "codex" ? "TOML" : "JSON"} in ${item.configPath ? displayConfigPath(item.configPath) : "this file"}. Nothing was changed.`;
    case "copyfail":
      return "Couldn’t save a backup. Your settings haven’t changed.";
    case "changed":
      return "Another app changed these settings. Re-check the file and try again.";
    case "restored":
      return "Couldn’t repair the file. Your original settings were restored.";
    case "restorefail":
      return "Couldn’t restore your settings. Your backup is safe. Keep it and restore it manually.";
    case "unreadable":
      return "Couldn’t read this file. Check its permissions and try again.";
    case "failed":
      return (
        item.error ||
        item.note ||
        "Setup failed. Check this app’s settings and try again."
      );
    default:
      return item.error || (item.disconnectFailed ? item.note : undefined);
  }
}

function RepairConfirmation({
  item,
  onConnect,
}: {
  item: ConnectorItemState;
  onConnect: OnSetup;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const cancel = () => onConnect(item.id, "cancel");
  return (
    <fieldset
      className="oa-row-bar bad"
      aria-label={`Back up and repair ${item.displayName} settings?`}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }
      }}
    >
      <span>
        We’ll save a copy before replacing the damaged file. You may need to set
        up other connections again.
      </span>
      <button type="button" ref={ref} className="oa-btn sm" onClick={cancel}>
        Cancel
      </button>
      <button
        type="button"
        className="oa-btn sm"
        onClick={() => onConnect(item.id, "repair")}
      >
        Back up &amp; fix
      </button>
    </fieldset>
  );
}

function verified(item: ConnectorItemState) {
  return item.status === "connected" && item.localVerified === true;
}

// Leo's capability order (DoR v6). Keep the Claude apps adjacent across
// the group boundary. A completed check never moves the row under a pointer.
const delivery: readonly ConnectorId[] = [
  "codex",
  "antigravity",
  "opencode",
  "claude-code",
];
const publishOnly: readonly ConnectorId[] = [
  "claude-desktop",
  "cursor",
  "vscode",
  "windsurf",
];

function ConnectorRow({
  item,
  host,
  theme,
  os,
  onConnect,
  onDisconnect,
  onRestartApp,
  onRedetect,
  sharedError,
}: SwitchProps & {
  item: ConnectorItemState;
  host: string;
  sharedError?: string;
}) {
  const [details, setDetails] = useState(false);
  const stateId = useId();
  const { id, displayName: name, status, workspaceHost: other } = item;
  const busy = [
    "checking",
    "checking_request",
    "starting",
    "retrying",
    "connecting",
    "disconnecting",
    "backup",
    "repairing",
  ].includes(status);
  const connected = verified(item);
  const reopen = status === "restart_needed";
  const canAutoRestart =
    Boolean(onRestartApp) &&
    (item.canRestart !== undefined ? item.canRestart : os !== "win");
  const on = connected || reopen;
  const rawIssue =
    !busy &&
    (on && item.memoryFailed
      ? item.disconnectFailed
        ? item.note
        : undefined
      : repairIssue(item));
  const issue =
    rawIssue && !item.backup && sharedError && rawIssue === sharedError
      ? undefined
      : rawIssue;
  const damage =
    status === "config_error" || item.detectedStatus === "config_error";
  const toggle = () => {
    if (on) onDisconnect?.(id);
    else if (status === "unreadable") onRedetect();
    else if (damage) void onConnect(id, "review");
    else void onConnect(id);
  };
  function note() {
    if (busy) {
      if (status === "disconnecting") return "Removing this workspace…";
      if (status === "backup" || status === "repairing")
        return "Backing up and fixing this file…";
      return `Checking the connection to ${workspaceName(host)}…`;
    }
    if (other)
      return on
        ? `Also connected to ${other}`
        : `Add ${host === "hq.open-artifacts.app" ? "HQ" : host} alongside ${other}`;
    if (status === "settings_added" && !issue)
      return "Turn on to verify this workspace with the local MCP test";
    return null;
  }
  return (
    <div className="oa-row-wrap" data-setup-row={id} tabIndex={-1}>
      <div className="oa-connector">
        <div className="oa-logo">
          <ConnectorMark id={id} theme={theme} />
        </div>
        <div className="oa-grow">
          <div className="oa-app-title">{name}</div>
          <div className="oa-app-note">{note()}</div>
        </div>
        <div className="oa-app-actions">
          <span
            id={stateId}
            role="status"
            className={`oa-state-txt${connected ? " ok" : busy ? " busy" : ""}`}
          >
            {busy ? (
              <>
                <span className="oa-spinner" />
                Setting up
              </>
            ) : connected ? (
              "Connected"
            ) : reopen ? (
              "Setting up"
            ) : (
              "Off"
            )}
          </span>
          <button
            type="button"
            className="oa-switch"
            role="switch"
            aria-label={`Toggle ${name}`}
            aria-checked={on}
            aria-describedby={stateId}
            aria-busy={busy}
            data-busy={busy}
            disabled={
              busy ||
              status === "confirm" ||
              status === "restorefail" ||
              (on && !onDisconnect)
            }
            onClick={toggle}
          />
        </div>
      </div>
      {reopen && (
        <div className="oa-row-bar ok">
          <span>
            {item.restartFailed
              ? item.note
              : canAutoRestart
                ? `${name} is open — reopen it once so its new tools appear.`
                : `Quit and reopen ${name} so its new tools appear.`}
          </span>
          {canAutoRestart ? (
            <button
              type="button"
              className="oa-btn sm"
              onClick={() => onRestartApp?.(id)}
            >
              Reopen {id === "claude-desktop" ? "Claude" : name}
            </button>
          ) : (
            <button type="button" className="oa-btn sm" onClick={onRedetect}>
              Re-check
            </button>
          )}
        </div>
      )}
      {on && item.memoryFailed && (
        <div className="oa-row-bar bad">
          <span role="alert">App connected. Memory didn’t connect.</span>
          <button
            type="button"
            className="oa-btn sm"
            onClick={() => onConnect(id)}
          >
            Retry
          </button>
        </div>
      )}
      {status === "confirm" ? (
        <RepairConfirmation item={item} onConnect={onConnect} />
      ) : (
        issue && (
          <div className="oa-row-bar bad">
            <span role="alert">
              {renderNoteWithCodePath(issue, item.configPath)}
            </span>
            <div className="oa-app-actions">
              {status !== "restorefail" && (
                <button type="button" className="oa-btn sm" onClick={toggle}>
                  {damage ? "Back up & fix" : "Try again"}
                </button>
              )}
              {item.configPath && (
                <button
                  type="button"
                  className="oa-btn sm"
                  aria-expanded={details}
                  onClick={() => setDetails(!details)}
                >
                  Details
                </button>
              )}
              {details && !on && item.configured && onDisconnect && (
                <button
                  type="button"
                  className="oa-btn sm"
                  onClick={() => onDisconnect(id)}
                >
                  Remove setup
                </button>
              )}
              {item.backup && (
                <button
                  type="button"
                  className="oa-btn sm"
                  onClick={() => onConnect(id, "show-backup")}
                >
                  Show backup
                </button>
              )}
            </div>
            {details && item.configPath && <code>{item.configPath}</code>}
          </div>
        )
      )}
    </div>
  );
}

function TryItNow({
  item,
  onConnect,
}: {
  item: ConnectorItemState;
  onConnect: OnSetup;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const { id, displayName: name, proof } = item;
  async function run(action: "prove" | "open-proof") {
    setPending(true);
    setError(false);
    try {
      if (!(await onConnect(id, action))) setError(true);
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }
  return (
    <section className="oa-try-card" aria-label={`Try it now in ${name}`}>
      <div className="oa-try-line">
        <strong>Prove publish &amp; comment delivery in {name}</strong>
        <span className="oa-pill ok">
          <span className="oa-dot" />
          Local MCP test passed
        </span>
      </div>
      <div className="oa-try-prompt">
        “Publish a hello page to Open Artifacts and wait for my comment on it.”
      </div>
      <div className="oa-try-line">
        <span role="status">
          {proof?.delivered
            ? `Verified — your comment reached ${name}.`
            : proof?.artifactId
              ? `Published from ${name}. Leave a comment on the page and ask that agent to read it.`
              : proof
                ? `Paste the copied prompt into ${name}. Waiting for the first artifact…`
                : `Paste this in ${name}. Open the page it creates and leave a comment. Check for your comment in ${name}.`}
        </span>
        {proof?.artifactId ? (
          <button
            className="oa-btn sm"
            type="button"
            disabled={pending}
            onClick={() => run("open-proof")}
          >
            Open artifact
          </button>
        ) : (
          <button
            className="oa-btn sm"
            type="button"
            disabled={pending}
            onClick={() => run("prove")}
          >
            {proof ? "Copy again" : "Copy test prompt"}
          </button>
        )}
      </div>
      {error && (
        <span role="alert">
          Couldn’t {proof?.artifactId ? "open the artifact" : "start the test"}.
          Check the workspace connection and retry.
        </span>
      )}
    </section>
  );
}
/**
 * The picked folder on one line. The home folder reads as `~`, and when the
 * path is longer than its row the middle gives way first, so the folder's own
 * name stays in view. The full path is in the tooltip.
 */
function FolderPath({ path }: { path: string }) {
  const shown = displayConfigPath(path);
  const cut = Math.max(shown.lastIndexOf("/"), shown.lastIndexOf("\\"));
  const head = cut > 0 ? shown.slice(0, cut) : "";
  const tail = cut > 0 ? shown.slice(cut) : shown;
  return (
    <span className="oa-onboard-path" title={path}>
      {head && (
        <span
          className={`oa-onboard-path-head${head.length > 3 ? " long" : ""}`}
        >
          {head}
        </span>
      )}
      <span className="oa-onboard-path-tail">{tail}</span>
    </span>
  );
}

/** Variation A v4 with the v6 capability order and shared sign-in explanation. */
export function ConnectorSetup({
  detected,
  host,
  heading,
  empty,
  children,
  ...props
}: SwitchProps & {
  detected: readonly ConnectorItemState[];
  host: string;
  heading: "h1" | "h3";
  empty?: ReactNode;
  children?: ReactNode;
}) {
  const Heading = heading;
  const connected = detected.filter(verified);
  const ordered = (ids: readonly ConnectorId[]) =>
    ids.flatMap((id) => detected.filter((item) => item.id === id));
  const groups = [
    { label: "Publish and receive comments", apps: ordered(delivery) },
    { label: "Publish only", apps: ordered(publishOnly) },
  ].filter((group) => group.apps.length);
  const candidates = ordered(delivery).filter(verified);
  const [selected, select] = useState<ConnectorId>();
  const target =
    candidates.find((item) => item.proof && !item.proof.delivered) ??
    candidates.find((item) => item.id === selected) ??
    candidates.find((item) => item.proof) ??
    candidates[0];
  useEffect(() => select(target?.id), [target?.id]);
  const {
    checkingApps,
    selectedFolderPath,
    onPickFolder,
    localSyncEnabled,
    onRedetect,
  } = props;
  const loading = checkingApps && !detected.length;
  const recheck = (
    <button
      type="button"
      className="oa-btn ghost sm"
      aria-busy={checkingApps}
      disabled={checkingApps}
      onClick={onRedetect}
    >
      Re-check
    </button>
  );
  const errorCounts = new Map<string, number>();
  for (const item of detected) {
    if (
      !isWorkspaceError(item.error) ||
      item.backup ||
      [
        "checking",
        "checking_request",
        "starting",
        "retrying",
        "connecting",
        "disconnecting",
        "backup",
        "repairing",
      ].includes(item.status)
    )
      continue;
    errorCounts.set(item.error, (errorCounts.get(item.error) ?? 0) + 1);
  }
  const sharedError = [...errorCounts.entries()].find(
    ([, count]) => count >= 2,
  )?.[0];
  return (
    <div className="oa-setup oa-onboard-body">
      <div className="oa-onboard-head">
        <div className="oa-brand-row">
          <div className="oa-app-tile">
            <OaMark size={24} />
          </div>
          <div className="oa-grow">
            <Heading className="oa-solo-h">Connect your AI apps</Heading>
            <div className="oa-solo-sub">
              These apps use your Desktop sign-in for {workspaceName(host)}.
            </div>
          </div>
        </div>
        {connected.length ? (
          <span className="oa-pill ok">
            <span className="oa-dot" />
            {connected.length} of {detected.length} connected
          </span>
        ) : (
          <span className="oa-pill acc">
            {loading
              ? "Checking apps"
              : `${detected.length} AI ${detected.length === 1 ? "app" : "apps"} detected`}
          </span>
        )}
      </div>
      {sharedError && (
        <div className="oa-row-bar bad" role="alert">
          <span>{sharedError}</span>
          <div className="oa-app-actions">
            <button type="button" className="oa-btn sm" onClick={onRedetect}>
              Re-check
            </button>
          </div>
        </div>
      )}
      <div className="oa-onboard-box">
        {groups.length ? (
          groups.map(({ label, apps }, index) => (
            <fieldset className="oa-app-group" aria-label={label} key={label}>
              <div className="oa-onboard-box-h">
                <span>{label}</span>
                {index === 0 && recheck}
              </div>
              {apps.map((item) => (
                <ConnectorRow
                  key={item.id}
                  item={item}
                  host={host}
                  sharedError={sharedError}
                  {...props}
                />
              ))}
            </fieldset>
          ))
        ) : (
          <>
            <div className="oa-onboard-box-h">
              <span>AI apps</span>
              {recheck}
            </div>
            {loading ? (
              <div role="status" aria-label="Checking apps">
                <i className="loading" />
                <i className="loading" />
                <i className="loading" />
              </div>
            ) : (
              empty
            )}
          </>
        )}
      </div>
      {target && (
        <TryItNow key={target.id} item={target} onConnect={props.onConnect} />
      )}
      {localSyncEnabled && onPickFolder && (
        <div className="oa-folder-bar">
          <span>
            <svg
              width="15"
              height="15"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M1.8 4.2A1.2 1.2 0 0 1 3 3h3l1.4 1.6H13a1.2 1.2 0 0 1 1.2 1.2v6a1.2 1.2 0 0 1-1.2 1.2H3a1.2 1.2 0 0 1-1.2-1.2V4.2Z" />
            </svg>
            {selectedFolderPath ? (
              <FolderPath path={selectedFolderPath} />
            ) : (
              <span>
                <strong>Optional:</strong> Sync a local folder so saved files
                become live artifacts
              </span>
            )}
          </span>
          <button type="button" className="oa-btn sm" onClick={onPickFolder}>
            {selectedFolderPath ? "Change folder…" : "Choose folder…"}
          </button>
        </div>
      )}
      {children}
    </div>
  );
}
