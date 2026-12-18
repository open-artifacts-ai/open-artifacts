import type { RefObject } from "react";
import { useDialogFocusTrap } from "../hooks/useDialogFocusTrap.ts";
import type { BusState } from "../types.ts";

export function HelperPopover({
  state,
  host,
  offline,
  panel,
  close,
  advanced,
  check,
}: {
  state?: BusState;
  host: string;
  offline: boolean;
  panel: RefObject<HTMLDivElement | null>;
  close: () => void;
  advanced: () => void;
  check?: () => void;
}) {
  useDialogFocusTrap(panel, true, close);
  const running = state === "running" && !offline;
  const starting = state === "starting" || state === "restarting";
  const unverified = !state || state === "offline";
  return (
    <div
      ref={panel}
      role="dialog"
      aria-label="Desktop helper"
      className="helperpop"
    >
      <strong role="status">
        {offline
          ? "You’re offline"
          : running
            ? "Helper connected"
            : starting
              ? "Starting helper"
              : unverified
                ? "Checking helper"
                : state === "error"
                  ? "Couldn’t start the helper"
                  : "Helper offline"}
      </strong>
      <p>
        The helper delivers messages and comments to agents on {host}. You can
        connect apps while it starts.
      </p>
      <small>
        {running
          ? "Your helper is ready. Connected apps use this workspace’s sign-in."
          : starting
            ? "We’ll check again automatically."
            : offline
              ? "Reconnect to check the helper."
              : unverified
                ? "We haven’t verified the connection to this workspace yet."
                : state === "error"
                  ? "Check that this computer is signed in to this workspace. Existing app settings are safe."
                  : "The helper is stopped. Existing app settings are safe."}
      </small>
      {!running && !starting && (
        <button
          type="button"
          className="minor"
          disabled={!check}
          onClick={check}
        >
          {offline || unverified
            ? "Recheck"
            : state === "stopped"
              ? "Start helper"
              : "Retry"}
        </button>
      )}
      <button type="button" className="minor" onClick={advanced}>
        Advanced
      </button>
      <button type="button" className="minor" onClick={close}>
        Close
      </button>
    </div>
  );
}
