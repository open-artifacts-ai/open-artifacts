import type { ConnectorAction, ConnectorId } from "@oa/desktop-core";
import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import type { ConnectorItemState } from "../types.ts";

export type SetupAction = ConnectorAction | "retry";
export type OnSetup = (id: ConnectorId, action?: SetupAction) => void;

function Confirmation({
  cancel,
  repair,
}: {
  cancel: () => void;
  repair: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <fieldset
      className="oa-setup-actions"
      aria-label="Review repair"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          cancel();
        }
      }}
    >
      <button type="button" ref={ref} className="oa-btn sm" onClick={cancel}>
        Cancel
      </button>
      <button type="button" className="oa-btn sm accent" onClick={repair}>
        Back up and repair
      </button>
    </fieldset>
  );
}

// FEqckB6dsFn8xKQa v1. Both surfaces use the same labels and next steps.
export function connectorSetup(
  item: ConnectorItemState,
  host: string,
  onConnect: OnSetup,
  onRestart?: (id: ConnectorId) => void,
) {
  const { id, displayName: name, status } = item;
  const workspace = <strong>{host}</strong>;
  const button = (label: string, action: SetupAction) => (
    <button
      type="button"
      className="oa-btn sm"
      onClick={() => onConnect(id, action)}
    >
      {label}
    </button>
  );
  const check = button("Check again", "check");
  const retry = button("Try again", "retry");
  const show = button("Show backup", "show-backup");
  function view(
    label: string,
    message?: ReactNode,
    actions?: ReactNode,
    tone = "acc",
    busy = false,
  ) {
    return {
      pill: (
        <span className={`oa-pill ${tone}`}>
          {busy && <i aria-hidden="true" className="oa-setup-spin" />}
          {label}
        </span>
      ),
      note: message && (
        <div
          className={`oa-ob-note ${tone === "acc" ? "tip" : tone}`}
          role={tone === "err" ? "alert" : "status"}
        >
          <span>{message}</span>
          {actions && <div className="oa-setup-actions">{actions}</div>}
        </div>
      ),
    };
  }
  const wait = (label: string, message?: ReactNode) =>
    view(label, message, null, "acc", true);
  const saved = "Settings added";
  switch (status) {
    case "connecting":
      return wait("Adding settings");
    case "connected":
      return view("✓ Connected", undefined, undefined, "ok");
    case "settings_added":
      return view(
        saved,
        <>
          {item.backup && "Backup saved. "}Open {name} and sign in to{" "}
          {workspace}.
        </>,
        <>
          {check}
          {item.backup && show}
        </>,
      );
    case "auth":
      return view(
        saved,
        <>
          Finish signing in to {workspace} in {name}.
        </>,
        check,
      );
    case "wrong":
    case "needs_reconnect":
      return view(
        "Switch workspace",
        <>
          {name} is using a different workspace. In {name}, sign in to{" "}
          {workspace}.
        </>,
        status === "wrong" ? (
          check
        ) : (
          <button
            type="button"
            className="oa-btn sm"
            onClick={() => onConnect(id)}
          >
            Reconnect
          </button>
        ),
        "warn",
      );
    case "restart_needed":
      return view(
        saved,
        <>
          {item.backup && "Backup saved. "}
          {item.restartFailed
            ? item.note
            : `Quit and reopen ${name} to finish setup.`}
        </>,
        <>
          <button
            type="button"
            className="oa-btn sm"
            disabled={!onRestart}
            onClick={() => onRestart?.(id)}
          >
            Restart
          </button>
          {item.backup && show}
        </>,
      );
    case "checking":
      return wait(
        "Checking connection",
        `${name} reached your workspace. Waiting for a reply.`,
      );
    case "checking_request":
      return wait("Checking connection");
    case "timeout":
      return view(
        "No reply yet",
        `We haven’t heard back. Keep ${name} open and try again.`,
        check,
        "warn",
      );
    case "starting":
      return wait(
        "Starting helper",
        "Open Artifacts is getting ready. We’ll try again automatically.",
      );
    case "retrying":
      return wait("Trying again", "The helper is ready. Continuing setup.");
    case "stopped":
      return view(
        "Setup paused",
        "The Open Artifacts helper didn’t start. Try again or reopen Open Artifacts.",
        <button
          type="button"
          className="oa-btn sm"
          onClick={() => onConnect(id)}
        >
          Try again
        </button>,
        "warn",
      );
    case "unreadable":
      return view(
        "Needs attention",
        "We couldn’t read the settings for " +
          name +
          ". Nothing was changed. Close " +
          name +
          " and try again.",
        retry,
        "warn",
      );
    case "config_error":
      return view(
        "Needs attention",
        `${name} can’t use its current settings. Nothing was changed.`,
        <>
          {button("Review repair", "review")}
          {retry}
        </>,
        "warn",
      );
    case "confirm":
      return view(
        "Review repair",
        <>
          <strong>Back up and repair {name} settings?</strong>
          <br />
          We’ll save a dated copy, then replace the damaged file. You may need
          to set up other connections again.
        </>,
        <Confirmation
          cancel={() => onConnect(id, "cancel")}
          repair={() => onConnect(id, "repair")}
        />,
        "warn",
      );
    case "backup":
      return wait(
        "Saving a copy",
        "Backing up your existing settings before making changes.",
      );
    case "repairing":
      return wait(
        "Repairing",
        `Backup saved. Preparing new settings for ${name}.`,
      );
    case "copyfail":
      return view(
        "Backup failed",
        "We couldn’t save a backup. Your settings haven’t changed.",
        retry,
        "err",
      );
    case "changed":
      return view(
        "Settings changed",
        "Another app changed these settings. We stopped before replacing them.",
        button("Check again", "retry"),
        "warn",
      );
    case "restored":
      return view(
        "Repair stopped",
        "We couldn’t finish the repair. Your original settings were restored.",
        <>
          {show}
          {retry}
        </>,
        "err",
      );
    case "restorefail":
      return view(
        "Repair stopped",
        "We couldn’t restore your settings. Your backup is safe. Keep it and contact support.",
        show,
        "err",
      );
    default:
      return null;
  }
}
