import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  BUS_CMD,
  BUS_RECOVERY,
  CODEX_REFUSALS,
  DaemonSilentError,
  HelloRefused,
  SESSION_CHECK,
  T3CODE_EXTRA_REFUSALS,
  T3CODE_REFUSALS,
} from "@oa/bus-ipc";
import { inspectMachineCredential } from "./machine-credential.ts";
import {
  busHome,
  type ClaudeSession,
  NOT_UNDER_CLAUDE,
  type NoSessionReason,
  RECOVERABLE_REASONS,
  type SessionLookup,
} from "./session.ts";

export const RESTARTING_MESSAGE =
  "The bus daemon may be restarting. Retry in a few seconds. If it stays down, run `oa-bus doctor` or `oa-bus daemon start` in a separate terminal.";

/** How long a call waits for a daemon that is restarting (#2364). */
export const RESTART_WAIT_MS = 2000;
const RESTART_STEP_MS = 200;

export const UNREACHABLE_MESSAGE =
  "The bus lost track of this session. Retry in a few seconds, then run `oa-bus status` if it is still missing.";

export const NOT_CONNECTED_MESSAGE = `The bus couldn't identify this Claude session. ${SESSION_CHECK}`;

export const RESTART_REFUSAL = `The bus adapter and daemon may be running different versions. ${SESSION_CHECK}`;

/** A main-instance revocation stops the daemon. A stale marker after login
 * must not turn a routine restart into a request to re-approve the machine. */
function revoked(home: string): boolean {
  if (!existsSync(join(home, "revoked"))) return false;
  // The CLI also refuses to start when it cannot check a marker against
  // a readable enrollment. Only a newer valid credential clears the block.
  const current = inspectMachineCredential(home);
  return current === undefined || current === "revoked";
}

const T3CODE_KNOWN_REFUSALS = new Set<string>([
  ...Object.values(T3CODE_REFUSALS),
  ...T3CODE_EXTRA_REFUSALS,
]);

/** All MCP harnesses use this for socket and handshake errors. Never echo a
 * thrown message, the full hello or any unrecognized daemon refusal. */
export function daemonFailure(error: unknown, home = busHome()): string {
  if (error instanceof HelloRefused) {
    if (error.frame.type !== "error") return BUS_RECOVERY.invalid;
    const { code, message } = error.frame;
    if (code === "bad_frame") return RESTART_REFUSAL;
    if (code === "machine_revoked" || code === "revoked")
      return BUS_RECOVERY.revoked;
    if (code === "instance_revoked") return BUS_RECOVERY.secondaryRevoked;
    if (code === "hub_unavailable") return BUS_RECOVERY.instance;
    if (code === "internal") return BUS_RECOVERY.daemon;
    if (typeof message === "string" && T3CODE_KNOWN_REFUSALS.has(message))
      return `Open Artifacts bus did not accept this thread: ${message}`;
    switch (message) {
      case CODEX_REFUSALS.dynamicLookup:
      case CODEX_REFUSALS.oneExec:
      case CODEX_REFUSALS.subagent:
      case CODEX_REFUSALS.restarted:
      case CODEX_REFUSALS.procUnknown:
        return `Open Artifacts bus did not accept this thread: ${message}`;
      case CODEX_REFUSALS.lockMissing:
      case CODEX_REFUSALS.lockUnknown:
      case CODEX_REFUSALS.notLoaded:
      case CODEX_REFUSALS.callNotFound:
        return `The daemon could not verify this Codex session yet. Codex may still be writing its first turn. Retry the tool. ${SESSION_CHECK}`;
      default:
        return `The bus daemon did not recognize this session. ${SESSION_CHECK}`;
    }
  }
  if (revoked(home)) return BUS_RECOVERY.revoked;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ECONNREFUSED") return BUS_RECOVERY.stopped;
  if (code === "ETIMEDOUT" || error instanceof DaemonSilentError)
    return `The bus daemon timed out. Run \`${BUS_CMD} doctor\` to check the connection.`;
  return BUS_RECOVERY.daemon;
}

/** True once this process has connected: a later miss is transient, not a missing install. */
let connectedBefore = false;
/** For tests. */
export function resetConnectedBefore(): void {
  connectedBefore = false;
}

export const BUSY_MESSAGE = BUS_RECOVERY.daemon;

export type ConnectOutcome<C> =
  | { kind: "ok"; client: C }
  /** No session above this process, or an unsafe socket folder; `reason` says which. */
  | { kind: "no-session"; reason: NoSessionReason; priorSuccess?: boolean }
  /**
   * A session, but no daemon answered within the wait. `seen` is true when a
   * socket file existed at some point (a daemon that may be restarting).
   */
  | { kind: "no-socket"; seen: boolean; priorSuccess?: boolean }
  /** A session and a socket, but the connect or hello timed out or was reset. */
  | { kind: "busy" }
  /** Only the safe recovery text crosses into a tool result. */
  | { kind: "refused"; reason: string };

export type ConnectDeps<C> = {
  findSession: () => SessionLookup;
  socketDirProblem: () => unknown;
  socketExists: () => boolean;
  connect: (session: ClaudeSession) => Promise<C>;
  /** Injected by tests; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
};

export async function connectOutcome<C>(
  deps: ConnectDeps<C>,
): Promise<ConnectOutcome<C>> {
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitMs = deps.waitMs ?? RESTART_WAIT_MS;
  // A restarting daemon leaves its socket absent or refusing for a moment.
  // Every attempt looks everything up again, so nothing stale survives.
  let seen = false;
  for (let waited = 0; ; waited += RESTART_STEP_MS) {
    const out = await attempt(deps);
    if (out.kind === "ok") connectedBefore = true;
    if (out.kind === "no-session") {
      // After a success, a missing session file is a transient miss: look again.
      const recoverable =
        RECOVERABLE_REASONS.includes(out.reason) ||
        (out.reason === "none" && connectedBefore);
      if (!recoverable || waited >= waitMs)
        return connectedBefore ? { ...out, priorSuccess: true } : out;
      await sleep(RESTART_STEP_MS);
      continue;
    }
    if (out.kind !== "no-socket") return out;
    seen ||= out.seen;
    if (waited >= waitMs)
      return connectedBefore
        ? { kind: "no-socket", seen, priorSuccess: true }
        : { kind: "no-socket", seen };
    await sleep(RESTART_STEP_MS);
  }
}

async function attempt<C>(deps: ConnectDeps<C>): Promise<ConnectOutcome<C>> {
  let session: ClaudeSession;
  try {
    const found = deps.findSession();
    if (!found.ok) return { kind: "no-session", reason: found.reason };
    session = found.session;
    if (deps.socketDirProblem())
      return { kind: "no-session", reason: "socket_dir" };
    if (!deps.socketExists()) return { kind: "no-socket", seen: false };
  } catch {
    // ps did not answer in time (ProcStartUnknownError): a loaded machine, not a missing install.
    return { kind: "busy" };
  }
  // From here the socket file existed, so a vanished one means a daemon going down or restarting.
  try {
    return { kind: "ok", client: await deps.connect(session) };
  } catch (e) {
    if (e instanceof HelloRefused)
      return { kind: "refused", reason: daemonFailure(e) };
    const code = (e as NodeJS.ErrnoException)?.code;
    // The socket file exists but nothing is listening (or it vanished): a daemon coming up or going down.
    if (code === "ECONNREFUSED" || code === "ENOENT")
      return { kind: "no-socket", seen: true };
    // A timeout, a reset, a dropped connection: a daemon that exists but is not answering.
    return { kind: "busy" };
  }
}

/** The text for a failed Claude connection, after the restart grace period. */
export function noSessionMessage(
  out: Exclude<ConnectOutcome<unknown>, { kind: "ok" }>,
  underClaude: boolean,
  home = busHome(),
): string {
  if (out.kind === "refused") return out.reason;
  if (out.kind === "no-socket" || out.kind === "busy") {
    if (revoked(home)) return BUS_RECOVERY.revoked;
  }
  if (out.kind === "busy") return BUSY_MESSAGE;
  if (out.kind === "no-socket")
    return out.seen || out.priorSuccess
      ? RESTARTING_MESSAGE
      : BUS_RECOVERY.stopped;
  if (out.kind === "no-session" && out.reason === "socket_dir")
    return `oa-bus: the bus socket folder isn't safe to use; run \`${BUS_CMD} doctor\`.`;
  if (out.kind === "no-session" && out.reason !== "none")
    return underClaude
      ? `The bus couldn't verify this Claude session (${out.reason}). Run \`${BUS_CMD} status\`, then use /mcp to reconnect oa_bus.`
      : NOT_UNDER_CLAUDE;
  if (!underClaude) return NOT_UNDER_CLAUDE;
  return "priorSuccess" in out && out.priorSuccess
    ? UNREACHABLE_MESSAGE
    : NOT_CONNECTED_MESSAGE;
}
