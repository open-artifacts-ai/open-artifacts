import type { ConnectorAction, ConnectorId } from "@oa/desktop-core";
import {
  CONNECTOR_REGISTRY,
  GUIDED_APPS,
  type GuidedId,
} from "@oa/desktop-core/connector-registry";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { displayConfigPath } from "../connector-outcomes.ts";
import type { ConnectorItemState, DesktopOs, DesktopTheme } from "../types.ts";
import { ConnectorMark } from "./ConnectorMark.tsx";
import { renderNoteWithCodePath } from "./NoteWithPath.tsx";
import "./connector-setup.css";

export type SetupAction = ConnectorAction | "retry";
export type OnSetup = (
  id: ConnectorId,
  action?: SetupAction,
) => undefined | Promise<boolean>;

export interface SwitchProps {
  checkingApps?: boolean;
  scanFailed?: boolean;
  guided?: readonly GuidedId[];
  theme: DesktopTheme;
  os?: DesktopOs;
  onConnect: OnSetup;
  onDisconnect?: (id: ConnectorId) => void;
  onRestartApp?: (id: ConnectorId) => void;
  onRedetect: () => void;
  selectedFolderPath?: string | null;
  localSyncEnabled?: boolean;
  onPickFolder?: () => void;
  redesigned?: boolean;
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

const order = [
  "codex",
  "antigravity",
  "opencode",
  "claude-code",
  "t3code",
  "pi",
  "claude-desktop",
  "cursor",
  "vscode",
  "windsurf",
  "orca",
];
const localApps = [
  ...CONNECTOR_REGISTRY.filter((app) => app.category !== "web-app"),
  ...GUIDED_APPS,
].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
type LocalApp = (typeof localApps)[number];

function AppIdentity({
  app,
  theme,
  note,
  badge,
}: {
  app: Pick<LocalApp, "id" | "displayName">;
  theme: DesktopTheme;
  note?: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <>
      <div className="oa-logo">
        <ConnectorMark id={app.id} theme={theme} />
      </div>
      <div className="oa-grow">
        <div className="oa-app-title">
          <span>{app.displayName}</span>
          {badge}
        </div>
        {note && <div className="oa-app-note">{note}</div>}
      </div>
    </>
  );
}

function GuidedRow({
  app,
  found,
  host,
  theme,
  os,
  checkingApps,
  onRedetect,
  scanFailed,
}: SwitchProps & { app: LocalApp; found: boolean; host: string }) {
  const { id, displayName: name } = app;
  const [step, setStep] = useState<"idle" | "guide" | "checking" | "failed">(
    "idle",
  );
  const action = useRef<HTMLButtonElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (step === "checking" && !checkingApps) {
      setStep(found && !scanFailed ? "guide" : "failed");
      if (
        (!found || scanFailed) &&
        retry.current?.ownerDocument.activeElement === retry.current
      )
        action.current?.focus();
    }
  }, [step, checkingApps, found, scanFailed]);
  useEffect(() => {
    if (step === "guide") retry.current?.focus();
  }, [step]);
  if (id === "t3code" && os === "win") {
    return (
      <div className="oa-row-wrap" data-setup-row={id}>
        <div className="oa-connector">
          <AppIdentity app={app} theme={theme} note="Unavailable on Windows" />
        </div>
        <div className="oa-app-message">
          Run T3 Code and oa-bus together on Linux or macOS.
        </div>
      </div>
    );
  }
  const failed = step === "failed";
  const label = failed ? "Try again" : "Set up";
  return (
    <div className="oa-row-wrap" data-setup-row={id}>
      <div className="oa-connector">
        <AppIdentity
          app={app}
          theme={theme}
          note={found ? undefined : "Not detected"}
        />
        <button
          type="button"
          className="oa-btn sm"
          ref={action}
          aria-label={`${label} ${name}`}
          onClick={() => {
            setStep("guide");
            retry.current?.focus();
          }}
        >
          {label}
        </button>
      </div>
      {failed && (
        <div className="oa-app-message" role="alert">
          {scanFailed
            ? `Couldn’t check ${name}. Try again.`
            : `Couldn’t find ${name}. Check that it’s installed, then try again.`}
        </div>
      )}
      {(step === "guide" || step === "checking") && (
        <div className="oa-app-message">
          <span>
            {!found && <>Check that {name} is installed on this computer. </>}
            {id === "pi" && (
              <>
                Make sure <code>pi</code> is on your PATH. Run{" "}
                <code>oa-bus install</code>, then <code>oa-bus doctor</code> in
                a terminal.
              </>
            )}
            {id === "t3code" && (
              <>
                Start T3 Code, then run{" "}
                <code>oa-bus install --t3code-oauth</code> and{" "}
                <code>oa-bus doctor</code> in a terminal.
              </>
            )}
            {id === "orca" && (
              <>
                In Orca, open Settings → MCP servers and add{" "}
                <code>{`https://${host}/mcp`}</code>. For live comments in Orca
                worktrees, connect Claude Code, Codex, or OpenCode above
                instead.
              </>
            )}
            {(id === "pi" || id === "t3code") && (
              <>
                {" "}
                If <code>oa-bus</code> isn’t on your PATH, use Settings →
                Advanced → Install CLI tools first.
              </>
            )}
          </span>
          {!found && (
            <button
              ref={retry}
              type="button"
              className="oa-btn sm"
              aria-busy={checkingApps}
              onClick={() => {
                if (!checkingApps) {
                  setStep("checking");
                  onRedetect();
                }
              }}
            >
              Re-check {name}
            </button>
          )}
          <button
            ref={found ? retry : undefined}
            type="button"
            className="oa-btn sm"
            onClick={() => {
              setStep("idle");
              action.current?.focus();
            }}
          >
            {found ? "Done" : "Cancel"}
          </button>
        </div>
      )}
    </div>
  );
}

function ConnectorRow({
  item,
  host,
  theme,
  os,
  redesigned,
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
  const noteText = note();
  const redesignedBadge = busy ? (
    <span id={stateId} role="status" className="oa-d-pill accent">
      Setting up
    </span>
  ) : connected ? (
    <span id={stateId} role="status" className="oa-d-pill ok">
      Connected
    </span>
  ) : reopen ? (
    <span id={stateId} role="status" className="oa-d-pill accent">
      Reopen to finish
    </span>
  ) : issue ? (
    <span id={stateId} role="status" className="oa-d-pill bad">
      Needs attention
    </span>
  ) : (
    <span id={stateId} role="status" className="oa-d-pill muted">
      Not connected
    </span>
  );
  const redesignedNote =
    item.configPath || noteText ? (
      <>
        {item.configPath && (
          <div className="oa-d-mono">{displayConfigPath(item.configPath)}</div>
        )}
        {noteText && <div>{noteText}</div>}
      </>
    ) : null;
  return (
    <div className="oa-row-wrap" data-setup-row={id} tabIndex={-1}>
      <div className="oa-connector">
        {redesigned ? (
          <>
            <AppIdentity
              app={item}
              theme={theme}
              badge={redesignedBadge}
              note={redesignedNote}
            />
            <div className="oa-app-actions">
              {on ? (
                <button
                  type="button"
                  className="oa-btn sm oa-d-btn-ghost"
                  aria-label={`Disconnect ${name}`}
                  aria-describedby={stateId}
                  aria-busy={busy}
                  disabled={
                    busy ||
                    status === "confirm" ||
                    status === "restorefail" ||
                    !onDisconnect
                  }
                  onClick={toggle}
                >
                  Disconnect
                </button>
              ) : (
                <button
                  type="button"
                  className="oa-btn sm oa-d-btn-primary"
                  aria-label={`Connect ${name}`}
                  aria-describedby={stateId}
                  aria-busy={busy}
                  disabled={
                    busy || status === "confirm" || status === "restorefail"
                  }
                  onClick={toggle}
                >
                  Connect
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <AppIdentity app={item} theme={theme} note={noteText} />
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
              >
                <span className="oa-switch-thumb" aria-hidden="true" />
              </button>
            </div>
          </>
        )}
      </div>
      {reopen && (
        <div className="oa-row-bar ok">
          <span>
            {item.restartFailed
              ? item.note
              : canAutoRestart
                ? `${name} is open. Reopen it once so its new tools appear.`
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
            ? `Verified: your comment reached ${name}.`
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
  connectors,
  emptyFooter,
  host,
  heading,
  empty,
  children,
  ...props
}: SwitchProps & {
  connectors: readonly ConnectorItemState[];
  emptyFooter?: ReactNode;
  host: string;
  heading: "h1" | "h3";
  empty?: ReactNode;
  children?: ReactNode;
}) {
  const Heading = heading;
  const { guided = [], scanFailed } = props;
  const detected = connectors.filter(
    (c) =>
      c.detected &&
      c.status !== "remote_only" &&
      localApps.some((app) => app.supportsOneClick && app.id === c.id),
  );
  const connected = detected.filter(verified);
  const itemFor = (app: LocalApp) => detected.find((c) => c.id === app.id);
  const found = localApps.filter(
    (app) =>
      itemFor(app) ||
      (guided.some((id) => id === app.id) &&
        !(props.os === "win" && app.id === "t3code")),
  );
  const missing = localApps.filter((app) => !found.includes(app));
  const groups = [true, false]
    .map((delivery) => ({
      label: delivery ? "Publish and receive comments" : "Publish only",
      apps: found.filter((app) => app.receivesComments === delivery),
    }))
    .filter((group) => group.apps.length);
  const candidates = found.flatMap((app) => {
    const item = itemFor(app);
    return app.receivesComments && item && verified(item) ? [item] : [];
  });
  const [expanded, setExpanded] = useState(false);
  const moreId = useId();
  const root = useRef<HTMLDivElement>(null);
  const focus = useRef<string | null>(null);
  const [scanned, setScanned] = useState(!props.checkingApps);
  useEffect(() => {
    if (props.checkingApps) return;
    setScanned(true);
    const owner = root.current?.ownerDocument;
    if (focus.current && owner && owner.activeElement === owner.body) {
      const control =
        root.current?.querySelector<HTMLButtonElement>(focus.current) ??
        root.current?.querySelector<HTMLButtonElement>("[data-recheck]");
      control?.focus();
    }
    focus.current = null;
  }, [props.checkingApps]);
  function recheckApps() {
    if (props.checkingApps) return;
    const id =
      root.current?.ownerDocument.activeElement?.closest<HTMLElement>(
        "[data-setup-row]",
      )?.dataset.setupRow;
    focus.current = id ? `[data-setup-row="${id}"] button` : "[data-recheck]";
    props.onRedetect();
  }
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
    redesigned,
  } = props;
  const loading = checkingApps && !scanned && !found.length;
  const zero = !!emptyFooter && !loading && !found.length && !scanFailed;
  const scanError = scanFailed ? (
    <div className="oa-app-message" role="alert">
      Couldn’t check installed apps. Try again or choose an app below.
    </div>
  ) : null;
  const recheck = (
    <button
      type="button"
      className="oa-btn sm"
      aria-busy={checkingApps}
      data-recheck
      aria-disabled={checkingApps}
      onClick={recheckApps}
    >
      {redesigned ? "Rescan" : "Re-check"}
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
  const appListContent = (
    <div className="oa-onboard-box">
      {groups.length > 0 && scanError}
      {groups.length ? (
        redesigned ? (
          groups
            .flatMap(({ apps }) => apps)
            .map((app) => {
              const item = itemFor(app);
              return item ? (
                <ConnectorRow
                  key={item.id}
                  item={item}
                  host={host}
                  sharedError={sharedError}
                  {...props}
                />
              ) : (
                <GuidedRow
                  key={app.id}
                  app={app}
                  found
                  host={host}
                  {...props}
                  onRedetect={recheckApps}
                />
              );
            })
        ) : (
          groups.map(({ label, apps }, index) => (
            <fieldset className="oa-app-group" aria-label={label} key={label}>
              <div className="oa-onboard-box-h">
                <span>{label}</span>
                {index === 0 && recheck}
              </div>
              {apps.map((app) => {
                const item = itemFor(app);
                return item ? (
                  <ConnectorRow
                    key={item.id}
                    item={item}
                    host={host}
                    sharedError={sharedError}
                    {...props}
                  />
                ) : (
                  <GuidedRow
                    key={app.id}
                    app={app}
                    found
                    host={host}
                    {...props}
                    onRedetect={recheckApps}
                  />
                );
              })}
            </fieldset>
          ))
        )
      ) : (
        <>
          {!redesigned && (
            <div className="oa-onboard-box-h">
              <span>AI apps</span>
              {!loading && recheck}
            </div>
          )}
          {loading ? (
            <div role="status" aria-label="Checking apps">
              <i className="loading" />
              <i className="loading" />
              <i className="loading" />
            </div>
          ) : (
            (scanError ?? empty)
          )}
        </>
      )}
    </div>
  );
  return (
    <div className="oa-setup oa-onboard-body" ref={root}>
      {zero ? (
        <div className="oa-empty">
          <Heading className="oa-solo-h">
            No desktop AI apps found on this computer
          </Heading>
          <span className="oa-scan-status" role="status">
            {checkingApps ? "Checking apps" : "No desktop AI apps detected"}
          </span>
          <p>
            You can still open your workspace or connect web apps with your
            connection link.
          </p>
          {recheck}
        </div>
      ) : redesigned ? (
        <>
          {sharedError && (
            <div className="oa-row-bar bad" role="alert">
              <span>{sharedError}</span>
              <div className="oa-app-actions">
                <button
                  type="button"
                  className="oa-btn sm"
                  onClick={onRedetect}
                >
                  Rescan
                </button>
              </div>
            </div>
          )}
          <section
            className="oa-d-card"
            aria-label="Local harnesses detected"
            data-desktop-harnesses=""
          >
            <div className="oa-d-card-head">
              <div className="oa-d-card-head-text">
                <h2>Local harnesses detected</h2>
                <p>
                  Changes update local harness config files cleanly without
                  restarting Open Artifacts.
                </p>
              </div>
              {!loading && recheck}
            </div>
            {appListContent}
          </section>
        </>
      ) : (
        <>
          <div className="oa-onboard-head">
            <div className="oa-brand-row">
              <div className="oa-grow">
                <Heading className="oa-solo-h">Connect your AI apps</Heading>
                <div className="oa-solo-sub">
                  These apps use your Desktop sign-in for {workspaceName(host)}.
                </div>
              </div>
            </div>
            <span className="oa-pill acc" role="status">
              {checkingApps
                ? "Checking apps"
                : scanFailed
                  ? "Scan incomplete"
                  : connected.length
                    ? `${connected.length} of ${detected.length} connected`
                    : `${found.length} AI ${found.length === 1 ? "app" : "apps"} detected`}
            </span>
          </div>
          {sharedError && (
            <div className="oa-row-bar bad" role="alert">
              <span>{sharedError}</span>
              <div className="oa-app-actions">
                <button
                  type="button"
                  className="oa-btn sm"
                  onClick={onRedetect}
                >
                  Re-check
                </button>
              </div>
            </div>
          )}
          {appListContent}
        </>
      )}
      {!loading && missing.length > 0 && (
        <div className="oa-other">
          <button
            className="oa-disclosure"
            type="button"
            aria-expanded={expanded}
            aria-controls={moreId}
            onClick={() => setExpanded(!expanded)}
          >
            <span aria-hidden="true">{expanded ? "⌄" : "›"}</span>{" "}
            {expanded ? "Hide other apps" : "Show all supported apps"}
          </button>
          <div id={moreId} hidden={!expanded}>
            {expanded && (
              <div className="oa-onboard-box">
                <div className="oa-onboard-box-h">Other supported apps</div>
                {missing.map((app) => (
                  <GuidedRow
                    key={app.id}
                    app={app}
                    found={false}
                    host={host}
                    {...props}
                    onRedetect={recheckApps}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      {zero ? (
        emptyFooter
      ) : (
        <>
          {target && (
            <TryItNow
              key={target.id}
              item={target}
              onConnect={props.onConnect}
            />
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
                    <strong>Optional:</strong> Sync a local folder so saved
                    files become live artifacts
                  </span>
                )}
              </span>
              <button
                type="button"
                className="oa-btn sm"
                onClick={onPickFolder}
              >
                {selectedFolderPath ? "Change folder…" : "Choose folder…"}
              </button>
            </div>
          )}
          {children}
        </>
      )}
    </div>
  );
}
