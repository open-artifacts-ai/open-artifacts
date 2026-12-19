import { execFile } from "node:child_process";
import type { ConnectorId } from "@oa/desktop-core";

/**
 * Quits and reopens an AI app after Open Artifacts was added to its config, so
 * the app picks the new tools up. Product's rules for this (#4270):
 *
 * - Only on an explicit click, never on its own.
 * - Only desktop apps with a window. Never a terminal or a CLI session: quitting
 *   one would take the person's work with it.
 * - A polite quit, the same as choosing Quit from the app's menu, so the app can
 *   save or ask first. Never a forced kill.
 * - If the app does not quit within a few seconds, or macOS refuses, give up and
 *   let the screen tell the person to do it by hand.
 */
export interface RestartableApp {
  /** Absolute path of the app bundle. Used to address it and to reopen it. */
  readonly appPath: string;
}

/** The only apps this may touch. Fixed here; nothing from the renderer reaches a command line. */
export const MAC_RESTARTABLE_APPS: Readonly<
  Partial<Record<ConnectorId, RestartableApp>>
> = {
  "claude-desktop": { appPath: "/Applications/Claude.app" },
};

export function canRestartConnectorApp(
  id: ConnectorId,
  platform: NodeJS.Platform = process.platform,
  apps: Readonly<
    Partial<Record<ConnectorId, RestartableApp>>
  > = MAC_RESTARTABLE_APPS,
): boolean {
  return platform === "darwin" && Boolean(apps[id]);
}

export type RestartConnectorAppFailure =
  | "unsupported"
  | "quit_refused"
  | "quit_timeout"
  | "launch_failed";

export type RestartConnectorAppResult =
  | { readonly ok: true; readonly id: ConnectorId }
  | {
      readonly ok: false;
      readonly id: ConnectorId;
      readonly reason: RestartConnectorAppFailure;
    };

export interface RestartConnectorAppOptions {
  platform?: NodeJS.Platform;
  /**
   * Runs a program without a shell and resolves with its stdout; rejects on a
   * non-zero exit, or when it runs longer than `timeoutMs`.
   */
  run?: (
    file: string,
    args: readonly string[],
    timeoutMs?: number,
  ) => Promise<string>;
  /** Waits between checks that the app has quit. */
  wait?: (ms: number) => Promise<void>;
  quitTimeoutMs?: number;
  pollMs?: number;
  apps?: Readonly<Partial<Record<ConnectorId, RestartableApp>>>;
}

const OSASCRIPT = "/usr/bin/osascript";
const OPEN = "/usr/bin/open";
const DEFAULT_QUIT_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_MS = 250;
const COMMAND_TIMEOUT_MS = 10_000;
/**
 * The first quit makes macOS ask the person whether Open Artifacts may control
 * the app, and the command waits on their answer. Give them time to read it.
 */
export const QUIT_COMMAND_TIMEOUT_MS = 60_000;

function runFile(
  file: string,
  args: readonly string[],
  timeoutMs: number = COMMAND_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout));
      },
    );
  });
}

/** AppleScript string literal: the path is fixed in this file, but quote it anyway. */
function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export async function restartConnectorApp(
  id: ConnectorId,
  opts: RestartConnectorAppOptions = {},
): Promise<RestartConnectorAppResult> {
  const platform = opts.platform ?? process.platform;
  const apps = opts.apps ?? MAC_RESTARTABLE_APPS;
  const app = apps[id];
  // Windows has no detected app path to reopen yet, so the screen falls back
  // to asking the person to restart the app.
  if (!canRestartConnectorApp(id, platform, apps) || !app) {
    return { ok: false, id, reason: "unsupported" };
  }

  const run = opts.run ?? runFile;
  const wait =
    opts.wait ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const quitTimeoutMs = opts.quitTimeoutMs ?? DEFAULT_QUIT_TIMEOUT_MS;
  const pollMs = Math.max(1, opts.pollMs ?? DEFAULT_POLL_MS);
  const target = `application ${appleScriptString(app.appPath)}`;
  const isRunning = async () =>
    (await run(OSASCRIPT, ["-e", `${target} is running`])).trim() === "true";

  try {
    if (await isRunning()) {
      await run(
        OSASCRIPT,
        ["-e", `tell ${target} to quit`],
        QUIT_COMMAND_TIMEOUT_MS,
      );
      let waited = 0;
      while (await isRunning()) {
        if (waited >= quitTimeoutMs) {
          return { ok: false, id, reason: "quit_timeout" };
        }
        await wait(pollMs);
        waited += pollMs;
      }
    }
  } catch {
    // macOS refused (no permission to control the app), or the app refused.
    return { ok: false, id, reason: "quit_refused" };
  }

  try {
    await run(OPEN, ["-a", app.appPath]);
  } catch {
    return { ok: false, id, reason: "launch_failed" };
  }
  return { ok: true, id };
}

// A process check never quits, activates or opens the app. If the OS cannot
// answer, wait for the real app's receipt before counting this connection.
export async function claudeDesktopRunning(
  opts: RestartConnectorAppOptions = {},
) {
  const run = opts.run ?? runFile;
  const platform = opts.platform ?? process.platform;
  try {
    if (platform === "win32")
      return /"Claude\.exe"/i.test(
        await run(
          "tasklist.exe",
          ["/FI", "IMAGENAME eq Claude.exe", "/FO", "CSV", "/NH"],
          2000,
        ),
      );
    // macOS ps reports an absolute executable path, even for an app moved
    // out of /Applications. Querying Launch Services by id can prompt for
    // the app's location on a machine that only has an old config file.
    // Claude Code uses the lowercase executable name "claude".
    return /^(?:.*\/)?(?:Claude|claude-desktop)$/m.test(
      await run(
        platform === "darwin" ? "/bin/ps" : "/usr/bin/ps",
        ["-A", "-o", "comm="],
        2000,
      ),
    );
  } catch {
    return true;
  }
}
