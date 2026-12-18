import type { ConnectorItemState } from "./types.ts";

/** Never let a click mint a connection. Only detection can do that. */
export interface ConnectorOutcome {
  readonly status:
    | "starting"
    | "retrying"
    | "stopped"
    | "confirm"
    | "backup"
    | "repairing"
    | "copyfail"
    | "changed"
    | "restored"
    | "restorefail"
    | "checking_request"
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
  return `Quit and reopen ${restartTargetName(item)} to finish setup.`;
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
    switch (res.error) {
      case "confirm":
      case "changed":
      case "copyfail":
      case "restored":
      case "restorefail":
      case "stopped":
        return { status: res.error };
      case "cancel":
      case "checked":
        return null;
    }
    return {
      status: "failed",
      note: failedNote(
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

/** Forget completed repair prompts once a scan no longer finds damage.
 * Hiding the prompt alone would resurrect it if the file broke again. */
export function reconcileRepairs(
  connectors: readonly ConnectorItemState[],
  outcomes: ConnectorOutcomes,
): ConnectorOutcomes {
  let next: Record<string, ConnectorOutcome> | undefined;
  for (const { id, status } of connectors) {
    if (status === "config_error") continue;
    switch (outcomes[id]?.status) {
      case "confirm":
      case "changed":
      case "copyfail":
      case "restored":
      case "restorefail":
        next ??= { ...outcomes };
        delete next[id];
    }
  }
  return next ?? outcomes;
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
    // The review reply can arrive after a newer scan.
    if (outcome.status === "confirm" && item.status !== "config_error")
      return item;
    if (
      outcome.status === "failed" &&
      ["config_error", "unreadable"].includes(item.status)
    )
      return item;
    if (item.status === "needs_reconnect" || item.status === "wrong")
      return item;
    if (outcome.status === "disconnect_failed")
      return { ...item, note: outcome.note, disconnectFailed: true };
    if (outcome.status === "restart_needed" && item.status !== "restart_needed")
      return item;
    if (outcome.status === "connected") return item;
    if (outcome.status === "failed" && item.status === "connected") {
      return item;
    }
    return {
      ...item,
      detectedStatus: item.status,
      status: outcome.status,
      note: outcome.note,
      manualSnippet: outcome.manualSnippet ?? item.manualSnippet,
      restartFailed: outcome.restartFailed,
    };
  });
}
