import type { ConnectorItemState } from "./types.ts";

/**
 * What the last Connect or Restart click did to one AI app.
 *
 * Detection only reads config files, so it can tell "connected" from "not
 * connected" and nothing else. A click that ended in "restart the app" or in a
 * failure is remembered here and laid over the detected list, so the screens
 * can show the Restart-needed and Setup-failed rows the designs draw.
 */
export interface ConnectorOutcome {
  readonly status:
    | "restart_needed"
    | "failed"
    | "connected"
    | "connecting"
    | "disconnecting"
    | "disconnect_failed";
  readonly note?: string;
  readonly manualSnippet?: string;
  /** The app was asked to restart and did not; ask the person to do it. */
  readonly restartFailed?: boolean;
}

export type ConnectorOutcomes = Readonly<Record<string, ConnectorOutcome>>;

/** `/Users/leo/.cursor/mcp.json` reads as `~/.cursor/mcp.json`. */
export function displayConfigPath(configPath: string): string {
  return configPath
    .replace(/^\/(?:Users|home)\/[^/]+(?=\/)/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\)/, "~");
}

function restartTargetName(item: { id: string; displayName: string }): string {
  return item.id === "claude-desktop" ? "Claude Desktop" : item.displayName;
}

export function restartNeededNote(item: {
  id: string;
  displayName: string;
}): string {
  return `Connected. Restart ${restartTargetName(item)} once for Open Artifacts tools to appear.`;
}

export function restartFailedNote(item: {
  id: string;
  displayName: string;
}): string {
  return `Couldn't restart automatically. Quit and reopen ${restartTargetName(item)} to finish connecting.`;
}

function failedNote(
  displayName: string,
  configPath: string | null,
  error: string,
): string {
  if (!configPath) return `Could not connect ${displayName}.`;
  const readOnly = /\b(EACCES|EPERM|EROFS)\b|read-only|permission denied/i.test(
    error,
  );
  return `Could not write ${displayConfigPath(configPath)}${readOnly ? " (read-only)" : ""}.`;
}

/**
 * Reads the reply of `connectors:connect`. `null` means the click left nothing
 * to remember: the app is connected, or it only connects by remote MCP link.
 */
export function outcomeFromConnectResult(
  raw: unknown,
  item: { id: string; displayName: string },
): ConnectorOutcome | null {
  if (!raw || typeof raw !== "object") return null;
  const res = raw as Record<string, unknown>;
  if (res.ok === true && res.status === "restart_needed") {
    return { status: "restart_needed", note: restartNeededNote(item) };
  }
  if (res.ok === false && res.status === "failed") {
    return {
      status: "failed",
      note:
        res.error === "Bus unavailable"
          ? "Wait for the bus to connect, then retry Claude Desktop setup."
          : failedNote(
              item.displayName,
              typeof res.configPath === "string" ? res.configPath : null,
              typeof res.error === "string" ? res.error : "",
            ),
      manualSnippet:
        typeof res.manualSnippet === "string" ? res.manualSnippet : undefined,
    };
  }
  return null;
}

/** A Connect click whose request itself failed (the reply never came). */
export function outcomeFromConnectError(item: {
  displayName: string;
}): ConnectorOutcome {
  return { status: "failed", note: `Could not connect ${item.displayName}.` };
}

/**
 * Reads the reply of `connectors:restart-app`. `null` means the app restarted,
 * so there is nothing left to do; otherwise the row keeps asking for a restart
 * and says the automatic one did not work.
 */
export function outcomeFromRestartResult(
  raw: unknown,
  item: { id: string; displayName: string },
): ConnectorOutcome | null {
  if (raw && typeof raw === "object" && (raw as { ok?: unknown }).ok === true) {
    return null;
  }
  return {
    status: "restart_needed",
    note: restartFailedNote(item),
    restartFailed: true,
  };
}

/**
 * Lays the remembered outcomes over a freshly detected list.
 *
 * - "Restart needed" only holds while the config is still in place.
 * - "Failed" clears itself once the app turns out to be connected.
 */
export function applyConnectorOutcomes(
  connectors: readonly ConnectorItemState[],
  outcomes: ConnectorOutcomes,
): ConnectorItemState[] {
  return connectors.map((item) => {
    const outcome = outcomes[item.id];
    if (!outcome || !item.detected) return item;
    if (item.status === "config_error" && outcome.status !== "failed")
      return item;
    if (outcome.status === "disconnect_failed")
      return { ...item, note: outcome.note, disconnectFailed: true };
    if (
      (outcome.status === "restart_needed" || outcome.status === "connected") &&
      item.status !== "connected"
    ) {
      return item;
    }
    if (outcome.status === "failed" && item.status === "connected") {
      return item;
    }
    return {
      ...item,
      status: outcome.status,
      note: outcome.note,
      manualSnippet: outcome.manualSnippet ?? item.manualSnippet,
      restartFailed: outcome.restartFailed,
    };
  });
}
