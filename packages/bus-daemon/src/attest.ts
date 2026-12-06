import { execFileSync } from "node:child_process";
import { lstatSync, readlinkSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import {
  ancestorChain,
  claudeProcStartOf,
  claudeSessionsDir,
  isAgy,
  notASession,
  procStartOf,
  readSessionFile,
} from "@oa/bus-adapter-claude-code";
import { ADAPTER_CAPS, type Hello, systemTool } from "@oa/bus-ipc";
import {
  type CodexAttestor,
  codexAttestor,
  holdingFiles,
} from "./codex-attest.ts";
import { isRunning } from "./liveness/claude.ts";
import {
  freehandHome,
  freehandProcStartOf,
  freehandSessionAlive,
  freehandSessionLockPath,
  freehandSessionsDir,
  readFreeHandSession,
  readFreeHandWebJson,
} from "./liveness/freehand.ts";
import {
  type AttachDeps,
  attachedTo,
  defaultAttachDeps,
} from "./presence/attached.ts";
import {
  lstartEpoch,
  opencodePresenceDir,
  openState,
} from "./presence/opencode.ts";

export { ancestorChain, claudeProcStartOf, procStartOf };

export type AttestDeps = {
  sessionsDir?: string;
  ancestors?: (pid: number) => number[];
  /**
   * Overrides both checks, which use different formats on Linux: Claude's
   * /proc start ticks (default claudeProcStartOf) and Pi's lstart (procStartOf).
   */
  procStart?: (pid: number) => string | null;
  /** Root sessions open in TUIs; `service` limits them to TUIs attached to that service pid. */
  openSessions?: (service: number, ref: string) => Set<string>;
  /** OS reads that tie a TUI to its service (exe, ppid, sockets). */
  attach?: AttachDeps;
  /** The executable a pid runs (`ps -o comm=`), null when it cannot be told. */
  comm?: (pid: number) => string | null;
  /** The daemon's codex attestor: it pins state across hellos, so one per daemon. */
  codex?: CodexAttestor;
  /** Override `$FREEHAND_HOME` for FreeHand attestation (`web.json` fallback). */
  freehandHome?: string;
  /** Override `<FREEHAND_HOME>/sessions` for FreeHand attestation. */
  freehandSessionsDir?: string;
  /** Seam for checking which ancestor pid holds `<sessionDir>/.state/session.lock`. */
  freehandLockHolder?: (
    sessionDir: string,
    candidates: number[],
  ) => number | null;
  /** Process liveness seam for tests; defaults to `isRunning`. */
  isRunning?: (pid: number) => boolean;
};

/**
 * `cwd` is the session's own working directory, when the harness records one;
 * `pid` is the session's process when it is not the adapter (Claude's MCP server).
 */
export type Attest =
  | { ok: true; cwd?: string; pid?: number; linkOnly?: true; webHosted?: true }
  | { ok: false; reason: string };

let defaultCodex: CodexAttestor | undefined;

/** Verifies the adapter's claimed identity locally; the hello alone is never trusted. */
export function attest(hello: Hello, deps: AttestDeps = {}): Attest {
  switch (hello.kind) {
    case "claude-code":
      return attestClaude(hello, deps);
    case "opencode":
      return isSocketOpenCodeHello(hello)
        ? attestProcBinary(hello, "opencode", deps)
        : attestOpenCode(hello, deps);
    case "cyberstrike":
      return attestProcBinary(hello, "cyberstrike", deps);
    // omp runs under bun and Hermes under python, OpenClaw under node, so comm is never read: the start time is the check.
    case "pi":
    case "omp":
    case "hermes":
    case "openclaw": {
      const kind = hello.kind;
      if (!hello.attest.proc_start) {
        return { ok: false, reason: `${kind} hello has no proc_start` };
      }
      const start = (deps.procStart ?? procStartOf)(hello.pid);
      if (!start)
        return { ok: false, reason: `${kind} process is not running` };
      if (hello.attest.proc_start !== start) {
        return { ok: false, reason: `${kind} process start time moved` };
      }
      return { ok: true };
    }
    case "antigravity":
      return isAgyWatcher(hello)
        ? attestAgyWatcher(hello, deps)
        : attestAntigravity(hello, deps);
    case "codex":
      // Without the daemon's one wait for a late call line: runDaemon awaits `attest` itself.
      if (deps.codex) return deps.codex.attestNow(hello);
      defaultCodex ??= codexAttestor();
      return defaultCodex.attestNow(hello);
    case "freehand":
      return attestFreeHand(hello, deps);
  }
}

export type FreeHandSessionLockState =
  | { state: "held"; pid: number }
  | { state: "not_held" }
  | { state: "unknown" };

/**
 * Checks whether any candidate PID holds an advisory lock on
 * `<sessionDir>/.state/session.lock` (matching FreeHand's `fcntl.flock` in
 * `freehand/runtime/agent.py`). Returns `"unknown"` only if the OS lock probe
 * (`lsof` on macOS) fails transiently, never when the lock file is missing or
 * unheld.
 */
export function freehandSessionLockState(
  sessionDir: string,
  candidates: number[],
): FreeHandSessionLockState {
  if (candidates.length === 0) return { state: "not_held" };
  const stateDir = join(sessionDir, ".state");
  const lockPath = freehandSessionLockPath(sessionDir);
  try {
    const dirSt = lstatSync(stateDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return { state: "not_held" };
    }
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { state: "not_held" };
    }
  } catch {
    return { state: "not_held" };
  }
  const held = holdingFiles(candidates.map((pid) => ({ pid, file: lockPath })));
  if (!held) return { state: "unknown" };
  const idx = held.findIndex(Boolean);
  if (idx === -1) return { state: "not_held" };
  const pid = candidates[idx];
  return pid !== undefined ? { state: "held", pid } : { state: "not_held" };
}

export function defaultFreehandLockHolder(
  sessionDir: string,
  candidates: number[],
): number | null {
  const res = freehandSessionLockState(sessionDir, candidates);
  return res.state === "held" ? res.pid : null;
}

/**
 * Verifies a FreeHand session against `<FREEHAND_HOME>/sessions/<id>/session.json`
 * within the daemon's same-uid local socket trust model (see `bus-daemon/README.md`,
 * matching `attestClaude` and `attestOpenCode`):
 * - Validates `hello.attest.session_id === hello.agent_ref` and that `agent_ref`
 *   is safely inside `FREEHAND_HOME/sessions` (no traversal or symlink escape).
 * - When `pid` is recorded in `session.json`: checks `pid` + `proc_start` (with
 *   strict local-vs-UTC `lstart` matching on macOS) AND binds the caller's
 *   ancestry to `rec.pid`.
 * - When `pid` is absent (older Web/Desktop builds where `session.lock` is
 *   released between turns and before the first turn): accepts either an
 *   ancestor in `chain` actively holding `<sessionDir>/.state/session.lock`,
 *   OR a live loopback `web.json` server whose `pid` is in `chain`.
 */
function attestFreeHand(hello: Hello, deps: AttestDeps): Attest {
  if (hello.attest.session_id !== hello.agent_ref) {
    return { ok: false, reason: "FreeHand hello session_id mismatch" };
  }
  const fhHome = deps.freehandHome ?? freehandHome();
  const dir = deps.freehandSessionsDir ?? freehandSessionsDir(fhHome);
  const read = readFreeHandSession(dir, hello.agent_ref);
  if (read.state === "none") {
    return { ok: false, reason: "no FreeHand session for agent_ref" };
  }
  if (read.state === "unreadable") {
    return { ok: false, reason: "FreeHand session file unreadable" };
  }
  const { rec } = read;
  const running = deps.isRunning ?? isRunning;
  const procStart = deps.procStart ?? freehandProcStartOf;
  const chain = (deps.ancestors ?? ancestorChain)(hello.pid);

  if (rec.pid !== undefined) {
    const alive = freehandSessionAlive(rec, { isRunning: running, procStart });
    if (alive === "no") {
      return {
        ok: false,
        reason: "FreeHand session process is not running or start time moved",
      };
    }
    if (alive === "unknown") {
      return {
        ok: false,
        reason: "FreeHand session process start time unknown",
      };
    }
    if (
      hello.attest.proc_start &&
      rec.procStart !== null &&
      hello.attest.proc_start.trim() !== rec.procStart.trim()
    ) {
      return { ok: false, reason: "FreeHand proc_start mismatch" };
    }
    if (!chain.includes(rec.pid)) {
      return {
        ok: false,
        reason: "caller is not a descendant of the FreeHand session process",
      };
    }
    return { ok: true, cwd: rec.cwd, pid: rec.pid };
  }

  // Older FreeHand without `pid` in session.json:
  // 1. When hosted by `freehand web`, check `web.json` (loopback URL, token,
  // live `pid`) first and record `web.pid` as the attested owner whenever
  // `web.pid` is in the caller's ancestry — even if a server child currently
  // holds `session.lock`. That ensures `freehandWebRefs` marks the session as
  // Web-hosted so removing or replacing `web.json` sweeps it even if a child
  // stays alive, and idle lock release between turns does not evict it.
  const web = readFreeHandWebJson(fhHome, { isRunning: running });
  if (web !== null && chain.includes(web.pid)) {
    return { ok: true, cwd: rec.cwd, pid: web.pid, webHosted: true };
  }

  // 2. Otherwise (non-Web PID-less session), require an ancestor actively
  // holding `<sessionDir>/.state/session.lock`.
  const lockHolder = (deps.freehandLockHolder ?? defaultFreehandLockHolder)(
    rec.sessionDir,
    chain,
  );
  if (lockHolder !== null && running(lockHolder)) {
    return { ok: true, cwd: rec.cwd, pid: lockHolder };
  }

  return {
    ok: false,
    reason:
      "FreeHand session has no pid and caller neither holds session lock nor descends from live web.json server",
  };
}

function attestClaude(hello: Hello, deps: AttestDeps): Attest {
  const dir = deps.sessionsDir ?? claudeSessionsDir();
  for (const pid of (deps.ancestors ?? ancestorChain)(hello.pid)) {
    const file = readSessionFile(dir, pid);
    if (file.state === "none") continue;
    // The nearest session owns this process; an outer (ancestor) session is never claimable.
    if (file.state === "unreadable")
      return { ok: false, reason: "session file unreadable; retry" };
    const raw = file.rec;
    // Liveness never counts a parked job or an agent-bus peer: attesting one would flap.
    if (raw.sessionId !== hello.agent_ref || notASession(raw)) {
      return {
        ok: false,
        reason: "agent_ref does not match a live Claude session",
      };
    }
    // Without procStart a reused pid is indistinguishable from the session.
    if (typeof raw.procStart !== "string") {
      return { ok: false, reason: "Claude session has no procStart" };
    }
    const start = (deps.procStart ?? claudeProcStartOf)(pid);
    if (!start) return { ok: false, reason: "session process is not running" };
    if (raw.procStart !== start) {
      return { ok: false, reason: "session process start time moved" };
    }
    if (typeof raw.cwd !== "string" || !isAbsolute(raw.cwd)) {
      return { ok: false, reason: "Claude session has no absolute cwd" };
    }
    return { ok: true, cwd: raw.cwd, pid };
  }
  return { ok: false, reason: "no Claude session in the ancestry" };
}

/**
 * Antigravity runs as either the `agy` CLI binary (`~/.local/bin/agy`) or the
 * Antigravity Desktop app's `language_server`, so the pid must run one of
 * those, and its start time must match.
 */
function attestAntigravity(hello: Hello, deps: AttestDeps): Attest {
  if (!hello.attest.proc_start)
    return { ok: false, reason: "antigravity hello has no proc_start" };
  if (!isAgy((deps.comm ?? agyCommOf)(hello.pid) ?? ""))
    return { ok: false, reason: "antigravity pid does not run agy" };
  const start = (deps.procStart ?? procStartOf)(hello.pid);
  if (!start)
    return { ok: false, reason: "antigravity process is not running" };
  if (hello.attest.proc_start !== start)
    return { ok: false, reason: "antigravity process start time moved" };
  return { ok: true };
}

/** agy S3: a hello from `oa-bus agy-watch`, not from a conversation. */
export const isAgyWatcher = (hello: Hello): boolean =>
  hello.kind === "antigravity" &&
  (hello.caps?.includes(ADAPTER_CAPS.agyWatch) ?? false);

/**
 * agy S3: the watcher names its own pid and its agy process's start time. The
 * agy process is the nearest agy binary among the watcher's parents (the
 * shell agy ran it in, then agy), never a pid the hello names, and its start
 * time must match. `pid` in the answer is that agy process.
 */
function attestAgyWatcher(hello: Hello, deps: AttestDeps): Attest {
  if (!hello.attest.proc_start)
    return { ok: false, reason: "agy watcher hello has no proc_start" };
  const chain = (deps.ancestors ?? ancestorChain)(hello.pid);
  // The chain starts at the watcher; agy is one of its parents.
  const agy = chain
    .slice(1, 13)
    .find((pid) => isAgy((deps.comm ?? agyCommOf)(pid) ?? ""));
  if (agy === undefined)
    return { ok: false, reason: "agy watcher does not run under agy" };
  const start = (deps.procStart ?? procStartOf)(agy);
  if (!start)
    return { ok: false, reason: "antigravity process is not running" };
  if (hello.attest.proc_start !== start)
    return { ok: false, reason: "antigravity process start time moved" };
  return { ok: true, pid: agy };
}

/**
 * OpenCode v1 (and v1 forks) run as an in-process plugin that attests by
 * process start time, without an OpenCode v2 TUI `session_id`.
 */
export const isSocketOpenCodeHello = (hello: Hello): boolean =>
  hello.kind === "opencode" &&
  hello.attest.session_id === undefined &&
  hello.attest.proc_start !== undefined;

/**
 * In-process plugins whose host is a native binary of a known name (OpenCode v1
 * `opencode`, CyberStrike `cyberstrike`): verify both `comm` and `proc_start`.
 */
function attestProcBinary(
  hello: Hello,
  expectedComm: string,
  deps: AttestDeps,
): Attest {
  const kind = hello.kind;
  if (!hello.attest.proc_start) {
    return { ok: false, reason: `${kind} hello has no proc_start` };
  }
  if (basename((deps.comm ?? commOf)(hello.pid) ?? "") !== expectedComm) {
    return { ok: false, reason: `${kind} pid does not run ${expectedComm}` };
  }
  const start = (deps.procStart ?? procStartOf)(hello.pid);
  if (!start) return { ok: false, reason: `${kind} process is not running` };
  if (hello.attest.proc_start !== start) {
    return { ok: false, reason: `${kind} process start time moved` };
  }
  return { ok: true };
}

/**
 * The adapter must run under an OpenCode service, and the session a TUI lists.
 * `session_id` is the calling session; the adapter mapped it to `agent_ref`,
 * its root, and the daemon does not re-ask OpenCode (it would block every hello).
 * The service's pid is the identity: its MCP child may restart under it.
 */
function attestOpenCode(hello: Hello, deps: AttestDeps): Attest {
  if (!hello.attest.session_id)
    return { ok: false, reason: "opencode hello has no session_id" };
  const comm = deps.comm ?? commOf;
  const service = (deps.ancestors ?? ancestorChain)(hello.pid).find(
    (pid) => basename(comm(pid) ?? "") === "opencode",
  );
  if (service === undefined)
    return { ok: false, reason: "not running under an OpenCode service" };
  const open =
    deps.openSessions ?? ((s, ref) => defaultOpenSessions(s, ref, deps.attach));
  if (!open(service, hello.agent_ref).has(hello.agent_ref))
    return {
      ok: false,
      reason: "opencode session is not open in a TUI attached to this service",
    };
  return { ok: true, pid: service };
}

export function commOf(pid: number): string | null {
  try {
    return (
      execFileSync(systemTool("ps"), ["-o", "comm=", "-p", String(pid)], {
        encoding: "utf8",
        // A timeout reads as null, which ocServiceGone treats as unknown, not gone.
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

/**
 * Executable path or comm for Antigravity attestation. On macOS `ps -o comm=`
 * already returns the full path; on Linux it returns only the 15-char comm,
 * so `/proc/<pid>/exe` is read to identify Desktop `language_server`.
 */
export function agyCommOf(pid: number): string | null {
  const comm = commOf(pid);
  if (process.platform !== "linux") return comm;
  try {
    const exe = readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "");
    if (isAgy(exe) || !isAgy(comm ?? "")) return exe;
  } catch {}
  return comm;
}

function defaultOpenSessions(
  service: number,
  ref: string,
  attach?: AttachDeps,
): Set<string> {
  // Unknown (a failed OS read) is a refusal: fail closed.
  const open = openState(
    opencodePresenceDir(),
    {
      accept: attachedTo(service, attach ?? defaultAttachDeps),
      isRunning,
      procStartEpoch: (pid) => lstartEpoch(procStartOf(pid)),
    },
    ref,
  );
  return open === true ? new Set([ref]) : new Set();
}
