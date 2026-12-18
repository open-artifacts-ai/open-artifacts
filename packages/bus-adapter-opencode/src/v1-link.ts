import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  daemonFailure,
  daemonSocketPath,
  socketDirProblem,
} from "@oa/bus-adapter-claude-code";
import {
  ADAPTER_CAPS,
  CLIENT_VERSION,
  connectDaemon,
  type DaemonClient,
  type Hello,
  systemTool,
  winBasename,
  winProcessInfo,
} from "@oa/bus-ipc";
import { procStartOf } from "@oa/bus-ipc/process-start";

/** Written by `oa-bus install`: `{ "origin": "<instance origin>" }` for v1 MCP linking. */
export const OPENCODE_V1_ORIGIN_FILE = "opencode-v1-mcp-origin.json";

export type V1Kind = "opencode" | "cyberstrike";

export type V1Root = {
  /** Root OpenCode v1 / CyberStrike session id (parentID walked to top). */
  id: string;
  /** Session working directory (absolute path). */
  directory: string;
  /** Optional non-placeholder session title for bus naming. */
  proposedName?: string;
};

export type V1Connect = (root: V1Root) => Promise<DaemonClient>;

/** A hello the daemon refused, or a daemon that could not be reached. */
export class V1LinkError extends Error {
  readonly refused: boolean;
  constructor(message: string, refused = false) {
    super(message);
    this.name = "V1LinkError";
    this.refused = refused;
  }
}

/** Process start time matching what bus-daemon re-reads to attest this process. */
export function procStart(pid: number = process.pid): string | undefined {
  if (process.platform === "win32") {
    try {
      return procStartOf(pid) ?? undefined;
    } catch {
      return undefined;
    }
  }
  try {
    return (
      execFileSync(systemTool("ps"), ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
        timeout: 5000,
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

/** Executable name used to distinguish `cyberstrike` from `opencode` at runtime. */
export function procComm(pid: number = process.pid): string | undefined {
  if (process.platform === "win32") {
    const info = winProcessInfo(pid);
    return info ? (info.executablePath ?? (info.name || undefined)) : undefined;
  }
  try {
    return (
      execFileSync(systemTool("ps"), ["-o", "comm=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1500,
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

/**
 * Determines which host binary loaded the shared v1 plugin:
 * CyberStrike (`cyberstrike`) vs OpenCode v1 (`opencode`).
 */
export function detectV1Kind(
  opts: {
    env?: Record<string, string | undefined>;
    comm?: string;
    execPath?: string;
    pluginUrl?: string;
  } = {},
): V1Kind {
  const envKind = opts.env?.OA_BUS_OPENCODE_KIND;
  if (envKind === "cyberstrike" || envKind === "opencode") return envKind;
  const commBase = opts.comm ? winBasename(opts.comm, true).toLowerCase() : "";
  if (commBase === "cyberstrike") return "cyberstrike";
  if (commBase === "opencode") return "opencode";
  const execBase = opts.execPath
    ? winBasename(opts.execPath, true).toLowerCase()
    : "";
  if (execBase === "cyberstrike") return "cyberstrike";
  if (opts.pluginUrl && /(?:^|\/)cyberstrike(?:\/|$)/i.test(opts.pluginUrl)) {
    return "cyberstrike";
  }
  return "opencode";
}

/** Resolves the bus home directory (`OA_BUS_HOME`, else `~/.oa-bus`). */
export function busHomeDir(
  env: Record<string, string | undefined> = process.env,
): string {
  return resolve(env.OA_BUS_HOME || join(homedir(), ".oa-bus"));
}

/**
 * Reads `<busHome>/opencode-v1-mcp-origin.json` (fail closed: never follows a
 * symlink or accepts a non-origin value).
 */
export function readV1Origins(home: string): string[] {
  try {
    const file = join(home, OPENCODE_V1_ORIGIN_FILE);
    if (!lstatSync(file).isFile()) return [];
    const { origin, origins = [] } = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(origins)) return [];
    const values: unknown[] = [origin, ...origins];
    return [
      ...new Set(
        values.filter((value): value is string => {
          if (typeof value !== "string") return false;
          const parsed = new URL(value);
          return (
            ["https:", "http:"].includes(parsed.protocol) &&
            parsed.origin === value
          );
        }),
      ),
    ];
  } catch {
    return [];
  }
}

export function readV1Origin(home: string): string | undefined {
  return readV1Origins(home)[0];
}

/**
 * Real daemon connector: one persistent Unix socket connection per root session,
 * attested by process start time (and verified by `comm` on the daemon side).
 */
export function realConnect(
  opts: {
    kind: V1Kind;
    env?: Record<string, string | undefined>;
    clientVersion?: string;
  } = { kind: "opencode" },
): V1Connect {
  const env = opts.env ?? process.env;
  const start = procStart();
  /** #1608: daemon binding token per root session ref, kept in memory only. */
  const tokens = new Map<string, string>();
  return async (root) => {
    const home = busHomeDir(env);
    const problem = socketDirProblem(home);
    if (problem)
      throw new V1LinkError(
        "The bus socket folder is unsafe. Run `oa-bus doctor`.",
      );
    const token = tokens.get(root.id);
    const hello: Hello = {
      v: 1,
      id: "hello",
      type: "hello",
      client_version: opts.clientVersion ?? CLIENT_VERSION,
      kind: opts.kind,
      agent_ref: root.id,
      pid: process.pid,
      cwd: root.directory,
      ...(root.proposedName ? { proposed_name: root.proposedName } : {}),
      caps: [
        "mailbox",
        "pending",
        ADAPTER_CAPS.rename,
        ADAPTER_CAPS.follow,
        ADAPTER_CAPS.reach,
        ADAPTER_CAPS.link,
        ADAPTER_CAPS.linkOrigin,
      ],
      ...(token !== undefined ? { bind_token: token } : {}),
      attest: start ? { proc_start: start } : {},
    };
    try {
      const client = await connectDaemon({
        path: daemonSocketPath(home),
        hello,
        onError: () => {},
        // One-shot CLI runs (e.g. `cyberstrike run`) must exit when done.
        unref: true,
      });
      if (client.welcome.bind_token !== undefined) {
        tokens.set(root.id, client.welcome.bind_token);
      }
      return client;
    } catch (e) {
      const refused = typeof e === "object" && e !== null && "frame" in e;
      throw new V1LinkError(daemonFailure(e, home), refused);
    }
  };
}
