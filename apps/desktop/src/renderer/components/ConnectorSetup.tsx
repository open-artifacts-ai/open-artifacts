import type { ConnectorAction, ConnectorId } from "@oa/desktop-core";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { ConnectorItemState, DesktopTheme } from "../types.ts";
import { ConnectorMark } from "./ConnectorMark.tsx";
import { renderNoteWithCodePath } from "./NoteWithPath.tsx";
import "./connector-setup.css";

export type SetupAction = ConnectorAction | "retry";
export type OnSetup = (id: ConnectorId, action?: SetupAction) => void;

export function CheckingApps() {
  return (
    <div role="status" aria-label="Checking apps">
      <i className="loading" />
      <i className="loading" />
      <i className="loading" />
    </div>
  );
}

export interface SwitchProps {
  checkingApps?: boolean;
  theme: DesktopTheme;
  onConnect: OnSetup;
  onDisconnect?: (id: ConnectorId) => void;
  onRestartApp?: (id: ConnectorId) => void;
  onCopyManualSnippet?: (id: ConnectorId, snippet: string) => void;
  onHelper?: () => void;
  offline?: boolean;
  onRedetect: () => void;
}

export function SetupIssue({
  offline,
  onHelper,
  onRedetect,
}: Pick<SwitchProps, "offline" | "onHelper" | "onRedetect">) {
  return (
    <div className="dsetup">
      <div className="box chunk" role="alert">
        <div className="grow">
          <strong>{offline ? "You’re offline" : "Setup paused"}</strong>
          <div className="sub">
            {offline
              ? "Showing saved settings. We’ll check your connections when you’re back online."
              : "The helper didn’t start. Your existing settings are unchanged."}
          </div>
        </div>
        <button
          type="button"
          className="btn prime"
          onClick={offline ? onRedetect : (onHelper ?? onRedetect)}
        >
          {offline ? "Try again" : "Review helper"}
        </button>
      </div>
    </div>
  );
}

function Confirmation({
  title,
  children,
  cancel,
  confirm,
  action,
}: {
  title: string;
  children: ReactNode;
  cancel: () => void;
  confirm: () => void;
  action: string;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <fieldset
      className="confirmBar"
      aria-label={title}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }
      }}
    >
      <strong>{title}</strong>
      <p className="sub">{children}</p>
      <div className="actions">
        <button
          type="button"
          className={action === "Turn off" ? "btn danger" : "btn prime"}
          onClick={confirm}
        >
          {action}
        </button>
        <button type="button" ref={ref} className="btn" onClick={cancel}>
          Cancel
        </button>
      </div>
    </fieldset>
  );
}

const configured = new Set([
  "connected",
  "settings_added",
  "restart_needed",
  "auth",
  "checking",
  "timeout",
  "update_available",
  "disconnecting",
]);

// A switch describes local configuration. Only detection can verify sign-in.
export function ConnectorSwitch({
  item,
  host,
  theme,
  onConnect,
  onRestartApp,
  onCopyManualSnippet,
  onDisconnect,
  paused,
  offline,
}: SwitchProps & { item: ConnectorItemState; host: string; paused: boolean }) {
  const { id, displayName: name } = item;
  const description = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<"disconnect" | "workspace">();
  const status =
    item.status === "stopped"
      ? (item.detectedStatus ?? "installed")
      : item.status;
  const on = configured.has(item.detectedStatus ?? status);
  const inert = id === "gemini";
  const mismatch = status === "needs_reconnect" || status === "wrong";
  // A new scan can invalidate a review while the dialog is open.
  if (review && (paused || (review === "workspace" ? !mismatch : !on)))
    setReview(undefined);
  const link = (label: string, action: () => void) => (
    <button type="button" className="link" onClick={action}>
      {label}
    </button>
  );
  const run = (action?: SetupAction) => {
    if (!inert) {
      if (action) onConnect(id, action);
      else onConnect(id);
    }
  };
  const check = link("Check again", () => run("check"));
  const retry = link("Try again", () => run("retry"));
  const show = link("Show backup", () => run("show-backup"));
  const close = () => {
    setReview(undefined);
    requestAnimationFrame(() => toggle.current?.focus({ preventScroll: true }));
  };
  const state = (
    label: string,
    note?: ReactNode,
    busy = false,
    locked = busy,
  ) => ({ label, note, busy, locked });
  function details() {
    if (offline)
      return state(
        on ? "On · Last saved" : "Off · Last saved",
        null,
        false,
        true,
      );
    if (item.disconnectFailed && on)
      return state(
        "Couldn’t turn off",
        <>
          This connection is still on.{" "}
          {link("Try again", () => setReview("disconnect"))}
        </>,
      );
    switch (status) {
      case "installed":
        return state("Off");
      case "connected":
        return state("Connected");
      case "connecting":
        return state("Setting up", null, true);
      case "settings_added":
        return state(
          "Settings added",
          <>
            {item.backup && "Backup saved. "}Open {name} and sign in to {host}.{" "}
            {check} {item.backup && show}
          </>,
        );
      case "auth":
        return state(
          "Settings added",
          <>
            Finish signing in to {host} in {name}. {check}
          </>,
        );
      case "restart_needed":
        return item.restartFailed
          ? state(
              "Restart needed",
              <>
                We couldn’t reopen {name}. Open it yourself, then check again.{" "}
                {check}
              </>,
            )
          : state(
              "Settings added",
              <>
                {item.backup && "Backup saved. "}Quit and reopen {name} to
                finish setup.{" "}
                {onRestartApp &&
                  !inert &&
                  link(`Restart ${name}`, () => onRestartApp(id))}{" "}
                {item.backup && show}
              </>,
            );
      case "update_available":
        return state(
          "Update available",
          <>
            Your connection still works. {link("Update settings", () => run())}
          </>,
        );
      case "checking":
      case "checking_request":
        return state(
          "Checking connection",
          `Waiting for ${name} to confirm the connection.`,
          true,
        );
      case "timeout":
        return state(
          "No reply yet",
          <>
            Keep {name} open and try again. {check}
          </>,
        );
      case "starting":
        return state(
          "Starting helper",
          "We’ll continue setup automatically.",
          true,
        );
      case "retrying":
        return state(
          "Trying again",
          "The helper is ready. Continuing setup.",
          true,
        );
      case "wrong":
      case "needs_reconnect":
        return state(
          review === "workspace"
            ? "Review workspace"
            : "Another workspace is set up",
          <>
            {item.workspaceHost
              ? `This app is connected to ${item.workspaceHost}.`
              : "This app uses another workspace."}{" "}
            Its settings are unchanged.{" "}
            {review !== "workspace" &&
              link("Review connection", () => setReview("workspace"))}
          </>,
          false,
          true,
        );
      case "unreadable":
        return state(
          "Needs attention",
          <>
            We couldn’t read the settings. Nothing changed. Close {name} and try
            again. {retry}
          </>,
          false,
          true,
        );
      case "config_error":
        return state(
          "Can’t read this app’s settings",
          <>
            Nothing changed. Review the backup before repairing.{" "}
            {link("Review repair", () => run("review"))}
          </>,
          false,
          true,
        );
      case "confirm":
        return state(
          "Review repair",
          "This app’s settings need repair.",
          false,
          true,
        );
      case "backup":
        return state(
          "Saving a copy",
          "Backing up your existing settings before making changes.",
          true,
        );
      case "repairing":
        return state(
          "Repairing",
          "Backup saved. Preparing new settings.",
          true,
        );
      case "copyfail":
        return state(
          "Backup failed",
          <>
            We couldn’t save a backup. Your settings haven’t changed. {retry}
          </>,
          false,
          true,
        );
      case "changed":
        return state(
          "Settings changed",
          <>
            Another app changed these settings. We stopped before replacing
            them. {link("Re-detect", () => run("retry"))}
          </>,
          false,
          true,
        );
      case "restored":
        return state(
          "Repair stopped",
          <>
            Your original settings were restored. {show} {retry}
          </>,
          false,
          true,
        );
      case "restorefail":
        return state(
          "Repair stopped",
          <>
            We couldn’t restore your settings. Your backup is safe. Keep it and
            contact support. {show}
          </>,
          false,
          true,
        );
      case "disconnecting":
        return state(
          "Turning off",
          "Removing this connection on this computer.",
          true,
        );
      case "failed":
        return state(
          "Couldn’t connect",
          <>
            {item.note
              ? renderNoteWithCodePath(item.note, item.configPath)
              : "Open " +
                name +
                " and try again. Your settings haven’t changed."}{" "}
            {link("Retry", () => run())}{" "}
            {item.manualSnippet &&
              onCopyManualSnippet &&
              !inert &&
              link("Copy config", () =>
                onCopyManualSnippet(id, item.manualSnippet ?? ""),
              )}
          </>,
        );
      default:
        return state(
          "Checking connection",
          <>Checking the existing setup before making any changes. {retry}</>,
          false,
          true,
        );
    }
  }
  const { label, note, busy, locked } = details();
  return (
    <div data-setup-row={id} tabIndex={-1}>
      <div className="chunk connector">
        <span className="logo">
          <ConnectorMark id={id} size={20} theme={theme} />
        </span>
        <div className="grow">
          <strong>{name}</strong>
          <div
            className="sub"
            id={description}
            role={
              status === "failed" || item.disconnectFailed ? "alert" : "status"
            }
          >
            <span
              className={
                "signal" +
                (status === "connected" && !offline && !item.disconnectFailed
                  ? " up"
                  : status === "failed"
                    ? " down"
                    : "")
              }
            >
              {label}
            </span>
            {!paused && note && <div className="sub">{note}</div>}
          </div>
        </div>
        <div className="actions">
          <button
            type="button"
            className="switch"
            ref={toggle}
            role="switch"
            aria-label={name}
            aria-checked={on}
            aria-describedby={description}
            aria-busy={busy || undefined}
            disabled={
              paused || inert || locked || !!review || (on && !onDisconnect)
            }
            onClick={() => (on ? setReview("disconnect") : run())}
          />
        </div>
      </div>
      {!paused && review === "disconnect" && on && !busy && (
        <Confirmation
          title={`Turn off ${name} for ${host}?`}
          action="Turn off"
          cancel={close}
          confirm={() => {
            close();
            if (!inert) onDisconnect?.(id);
          }}
        >
          This removes the connection on this computer. Your artifacts and other
          apps stay as they are.
        </Confirmation>
      )}
      {!paused && review === "workspace" && mismatch && (
        <Confirmation
          title={`Use ${host} in ${name}?`}
          action="Check again"
          cancel={close}
          confirm={() => {
            close();
            run(status === "wrong" ? "check" : "retry");
          }}
        >
          Open {name} and sign in to {host} to change workspaces. We won’t
          replace your existing settings.
        </Confirmation>
      )}
      {!paused && status === "confirm" && (
        <Confirmation
          title={`Back up and repair ${name} settings?`}
          action="Back up and repair"
          cancel={() => run("cancel")}
          confirm={() => run("repair")}
        >
          We’ll save a dated copy, then replace the damaged file. You may need
          to set up other connections again.
        </Confirmation>
      )}
    </div>
  );
}
