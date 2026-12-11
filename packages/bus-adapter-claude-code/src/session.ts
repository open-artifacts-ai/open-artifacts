import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  ADAPTER_CAPS,
  CLIENT_VERSION,
  fitName,
  Hello,
  winAncestorChain,
} from "@oa/bus-ipc";

import { procStartOf, psField } from "@oa/bus-ipc/process-start";

export {
  ProcStartUnknownError,
  PS_TIMEOUT_MS,
  procStartOf,
} from "@oa/bus-ipc/process-start";

export type ClaudeSession = {
  pid: number;
  sessionId: string;
  /** Null when cross-session messaging is off: the session can send, not receive. */
  socketPath: string | null;
  peerToken: string | null;
  name: string;
};

export type SessionDeps = {
  sessionsDir: string;
  ancestors: (pid: number) => number[];
  procStart: (pid: number) => string | null;
  sha256?: (s: string) => string;
};

/** The one place the Claude sessions dir is chosen: MCP server, attestation and liveness. */
export const claudeSessionsDir = (
  env: Record<string, string | undefined> = process.env,
): string =>
  env.OA_BUS_CLAUDE_SESSIONS_DIR ||
  join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "sessions");

/** OA_BUS_HOME, absolute; empty means unset. Daemon, CLI and MCP servers all read it here. */
export const busHome = (
  env: Record<string, string | undefined> = process.env,
): string => resolve(env.OA_BUS_HOME || join(homedir(), ".oa-bus"));

/**
 * A session file that is not a session: a parked background job, or a peer
 * agent-bus published. Liveness, attestation and findSession all skip it alike.
 */
export const notASession = (rec: Record<string, unknown>): boolean =>
  rec.parkedJobId !== undefined ||
  Boolean(rec.agentBus) ||
  (isHeadlessEntrypoint(rec) && !nameWasChosen(rec));

/** Claude Code entrypoints a user sits in. `kind` cannot tell: `claude -p` writes "interactive" too. */
const USER_ENTRYPOINTS: ReadonlySet<string> = new Set(["cli", "claude-vscode"]);

/**
 * #2311: a session started by `claude -p` or an SDK (entrypoint `sdk-cli`,
 * `sdk-ts`, ...): a child of some other session or program, never one the
 * user sits in. A file with no entrypoint (an older Claude) still counts.
 * One a user or peer named (nameSource) is an app the user set up and joins
 * (notASession). The VS Code extension's chat (`claude-vscode`) is a session
 * the user sits in, as `cli` is; its name is derived, and stays derived when
 * VS Code reopens it, so the name test alone never admits it.
 */
export const isHeadlessEntrypoint = (rec: Record<string, unknown>): boolean =>
  typeof rec.entrypoint === "string" && !USER_ENTRYPOINTS.has(rec.entrypoint);

/** #2311: the session file says the user (or a peer) named the session, not Claude's derived title. */
export const nameWasChosen = (rec: Record<string, unknown>): boolean =>
  rec.nameSource === "user" || rec.nameSource === "peer";

/**
 * An ancestor's `<pid>.json`: "none" only when there is no such file. One that
 * exists but cannot be read, parsed, or has no sessionId (Claude may be mid
 * write) is "unreadable": the walk stops there, never claiming an outer session.
 */
export function readSessionFile(
  dir: string,
  pid: number,
):
  | { state: "none" }
  | { state: "unreadable" }
  | { state: "ok"; rec: Record<string, unknown> & { sessionId: string } } {
  let text: string;
  try {
    text = readFileSync(join(dir, `${pid}.json`), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "none" }
      : { state: "unreadable" };
  }
  try {
    const rec = JSON.parse(text) as Record<string, unknown> | null;
    if (typeof rec?.sessionId === "string")
      return { state: "ok", rec: rec as typeof rec & { sessionId: string } };
  } catch {}
  return { state: "unreadable" };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * The peerToken Claude published for this pid and socket, or null. The key
 * must name the session's own procStart: one left by an earlier process is stale.
 */
export function peerTokenFor(
  pid: number,
  socketPath: string,
  dir: string,
  procStart: string,
  hash: (s: string) => string = sha256,
): string | null {
  try {
    const key = JSON.parse(
      readFileSync(join(dir, `${pid}.${hash(socketPath)}.key`), "utf8"),
    ) as { peerToken?: unknown; procStart?: unknown };
    return typeof key.peerToken === "string" &&
      key.peerToken &&
      key.procStart === procStart
      ? key.peerToken
      : null;
  } catch {
    return null;
  }
}

/** Why no Claude session was found for this process (#2364); shown to the agent. */
export type NoSessionReason =
  | "none"
  | "unreadable"
  | "not_session"
  | "no_proc_start"
  | "proc_start_mismatch"
  | "proc_start_unknown"
  | "socket_dir";

/** The reasons a later look may find a session: a file mid-write, a slow `ps`; no_proc_start is permanent on an older Claude Code. */
export const RECOVERABLE_REASONS: readonly NoSessionReason[] = [
  "unreadable",
  "proc_start_mismatch",
  "proc_start_unknown",
];

export type SessionLookup =
  | { ok: true; session: ClaudeSession }
  | { ok: false; reason: NoSessionReason };

/**
 * The Claude session this process runs under. Like the daemon's attestation,
 * the nearest ancestor with a session file owns it; an outer one never does.
 */
export function lookupSession(pid: number, deps: SessionDeps): SessionLookup {
  for (const anc of deps.ancestors(pid)) {
    const file = readSessionFile(deps.sessionsDir, anc);
    if (file.state === "none") continue;
    // The nearest file owns this process, even when it is not a session or not readable yet.
    if (file.state === "unreadable") return { ok: false, reason: "unreadable" };
    const { rec } = file;
    if (notASession(rec)) return { ok: false, reason: "not_session" };
    // No procStart, no way to tell this process from a reused pid.
    if (typeof rec.procStart !== "string")
      return { ok: false, reason: "no_proc_start" };
    const start = deps.procStart(anc);
    if (!start) return { ok: false, reason: "proc_start_unknown" };
    if (rec.procStart !== start)
      return { ok: false, reason: "proc_start_mismatch" };
    const socketPath =
      typeof rec.messagingSocketPath === "string"
        ? rec.messagingSocketPath
        : null;
    const peerToken =
      socketPath &&
      peerTokenFor(anc, socketPath, deps.sessionsDir, start, deps.sha256);
    return {
      ok: true,
      session: {
        pid: anc,
        sessionId: rec.sessionId,
        socketPath,
        peerToken,
        name: typeof rec.name === "string" ? rec.name : `claude-${anc}`,
      },
    };
  }
  return { ok: false, reason: "none" };
}

export function findSession(
  pid: number,
  deps: SessionDeps,
): ClaudeSession | null {
  const r = lookupSession(pid, deps);
  return r.ok ? r.session : null;
}

/**
 * Whether any ancestor has a Claude session file, usable or not: whether a
 * Claude Code session launched this process at all. Another harness that
 * imports Claude's MCP config (Pi, say) runs it with none.
 */
export function hasClaudeAncestor(
  pid: number,
  deps: Pick<SessionDeps, "sessionsDir" | "ancestors">,
): boolean {
  return deps
    .ancestors(pid)
    .some((anc) => readSessionFile(deps.sessionsDir, anc).state !== "none");
}

/** A tool call with no Claude Code session above it: no install would help. */
export const NOT_UNDER_CLAUDE =
  "This MCP server is for Claude Code; use this harness's own bus tools.";

export function ancestorChain(
  pid: number,
  platform = process.platform,
): number[] {
  if (platform.startsWith("win32")) {
    return winAncestorChain(pid, 12).map((p) => p.pid);
  }
  const out: number[] = [];
  let cur = pid;
  for (let i = 0; i < 12 && cur > 1; i += 1) {
    out.push(cur);
    let ppid: number;
    try {
      // Linux exposes the parent in stat field 4. Avoid a chain of ps
      // subprocesses inside the MCP request's attestation deadline.
      let linuxParent: number | undefined;
      if (platform === "linux") {
        try {
          const stat = readFileSync(`/proc/${cur}/stat`, "utf8");
          linuxParent = Number(
            stat
              .slice(stat.lastIndexOf(")") + 1)
              .trim()
              .split(/\s+/)[1],
          );
        } catch {}
      }
      ppid = linuxParent ?? Number(psField("ppid", cur));
    } catch {
      break; // ps timed out: a shorter chain, not a thrown call
    }
    if (!ppid || ppid === cur) break;
    cur = ppid;
  }
  return out;
}

/**
 * Field 22 of a /proc/<pid>/stat line, `starttime`: clock ticks since boot.
 * comm (field 2) may hold spaces and ')', so fields are counted after the last ')'.
 */
export function statStartTicks(stat: string): string | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  // The rest starts at field 3 (state): field 22 is its 20th.
  const start = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)[19];
  return start && /^\d+$/.test(start) ? start : null;
}

export type ClaudeProcStartDeps = {
  platform?: NodeJS.Platform;
  readStat?: (pid: number) => string;
};

/**
 * The start time in the form Claude writes procStart: /proc starttime ticks on
 * Linux, `procStartOf`'s lstart elsewhere. Pi and OpenCode keep `procStartOf`.
 */
export function claudeProcStartOf(
  pid: number,
  deps: ClaudeProcStartDeps = {},
): string | null {
  if ((deps.platform ?? process.platform) !== "linux") return procStartOf(pid);
  try {
    return statStartTicks(
      (deps.readStat ?? ((p) => readFileSync(`/proc/${p}/stat`, "utf8")))(pid),
    );
  } catch {
    return null;
  }
}

/** The MCP server's hello for its session; a name that cannot go on the wire is fitted, never fatal. */
export function sessionHello(
  session: ClaudeSession,
  pid: number,
  cwd: string,
  caps: string[] = [
    ADAPTER_CAPS.mailbox,
    ADAPTER_CAPS.pending,
    ADAPTER_CAPS.follow,
    ADAPTER_CAPS.reach,
  ],
): Hello {
  return Hello.parse({
    v: 1,
    id: "hello",
    type: "hello",
    kind: "claude-code",
    client_version: CLIENT_VERSION,
    agent_ref: session.sessionId,
    pid,
    cwd,
    proposed_name: fitName(session.name, 64) || undefined,
    caps,
    attest: {
      session_id: session.sessionId,
      socket_path: session.socketPath ?? undefined,
    },
  });
}
