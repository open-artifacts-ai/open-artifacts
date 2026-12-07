import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { claudeProcStartOf } from "@oa/bus-adapter-claude-code";
import { systemTool } from "@oa/bus-ipc";
import { AgentRefSchema } from "@oa/bus-protocol";
import { devParts } from "../codex-attest.ts";
import { type GroupCheck, ownGroup, readOwnFile } from "../own-file.ts";
import { isRunning } from "./claude.ts";

export type FreeHandSessionRecord = {
  id: string;
  cwd: string;
  title?: string;
  pid?: number;
  /** Linux `/proc/<pid>/stat` field 22 or macOS/BSD `ps -o lstart=`; null/absent on older builds. */
  procStart: string | null;
  /** True when `session.json` carries `"inbox": 1` (FreeHand PR #179). */
  inbox: boolean;
  sessionDir: string;
};

export type FreeHandSessionRead =
  | { state: "ok"; rec: FreeHandSessionRecord }
  | { state: "none" }
  | { state: "unreadable" };

export type FreeHandLivenessDeps = {
  isRunning?: (pid: number) => boolean;
  procStart?: (pid: number) => string | null;
};

export type FreeHandWebInfo = {
  url: string;
  token: string;
  pid: number;
};

/**
 * Resolves `$FREEHAND_HOME` (expanding leading `~`), defaulting to `~/.freehand`.
 */
export function freehandHome(
  env: Record<string, string | undefined> = process.env,
  userHome: string = homedir(),
): string {
  const raw = env.FREEHAND_HOME?.trim();
  if (!raw) return join(userHome, ".freehand");
  if (raw === "~") return userHome;
  if (raw.startsWith("~/")) return resolve(join(userHome, raw.slice(2)));
  return resolve(raw);
}

/** `<FREEHAND_HOME>/sessions`. */
export const freehandSessionsDir = (fhHome: string = freehandHome()): string =>
  join(fhHome, "sessions");

/**
 * FreeHand writes Linux `/proc/self/stat` field 22 or macOS/BSD `ps -o lstart=`
 * into `session.json`'s `proc_start`, matching `claudeProcStartOf`.
 */
export const freehandProcStartOf = (pid: number): string | null =>
  claudeProcStartOf(pid);

const isSafeSegment = (s: string): boolean =>
  s.length > 0 &&
  s !== "." &&
  s !== ".." &&
  !/[/\\\0]/.test(s) &&
  AgentRefSchema.safeParse(s).success;

/**
 * Validates that `<sessionsDir>/<sessionId>` is a real directory strictly
 * inside `sessionsDir` (no path traversal, no symlink escape).
 * Returns the resolved directory path, or `null` when missing or unsafe.
 */
export function safeFreehandSessionDir(
  sessionsDir: string,
  sessionId: string,
): string | null {
  if (!isSafeSegment(sessionId)) return null;
  let realRoot: string;
  try {
    realRoot = realpathSync(sessionsDir);
  } catch {
    return null;
  }
  const candidate = join(realRoot, sessionId);
  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    const realCand = realpathSync(candidate);
    const rel = relative(realRoot, realCand);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || /[/\\]/.test(rel)) {
      return null;
    }
    return realCand;
  } catch {
    return null;
  }
}

/**
 * Validates an externally supplied `FREEHAND_SESSION` directory path against
 * `sessionsDir`: must be a direct, non-symlink child directory inside
 * `sessionsDir` whose basename is a valid `AgentRefSchema` session id.
 */
export function validateFreehandSessionDir(
  sessionsDir: string,
  sessionDir: string,
): { sessionId: string; sessionDir: string } | null {
  if (!sessionDir || !isAbsolute(sessionDir)) return null;
  let realRoot: string;
  try {
    realRoot = realpathSync(sessionsDir);
  } catch {
    return null;
  }
  try {
    const lst = lstatSync(sessionDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    const realCand = realpathSync(sessionDir);
    const rel = relative(realRoot, realCand);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || /[/\\]/.test(rel)) {
      return null;
    }
    if (!isSafeSegment(rel)) return null;
    return { sessionId: rel, sessionDir: realCand };
  } catch {
    return null;
  }
}

/**
 * Reads and validates `<sessionsDir>/<sessionId>/session.json`.
 * Refuses symlink escapes and path traversal.
 */
export function readFreeHandSession(
  sessionsDir: string,
  sessionId: string,
): FreeHandSessionRead {
  if (!isSafeSegment(sessionId)) return { state: "none" };
  let realRoot: string;
  try {
    realRoot = realpathSync(sessionsDir);
  } catch {
    return { state: "none" };
  }
  const candidate = join(realRoot, sessionId);
  let dirStat: ReturnType<typeof lstatSync>;
  try {
    dirStat = lstatSync(candidate);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "none" }
      : { state: "unreadable" };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { state: "unreadable" };
  }
  const sessionDir = safeFreehandSessionDir(sessionsDir, sessionId);
  if (!sessionDir) return { state: "unreadable" };

  const metaPath = join(sessionDir, "session.json");
  try {
    const mst = lstatSync(metaPath);
    if (mst.isSymbolicLink() || !mst.isFile()) return { state: "unreadable" };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "none" }
      : { state: "unreadable" };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(metaPath, "utf8"));
  } catch {
    return { state: "unreadable" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { state: "unreadable" };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id !== sessionId) {
    return { state: "unreadable" };
  }
  if (typeof obj.cwd !== "string" || !isAbsolute(obj.cwd)) {
    return { state: "unreadable" };
  }
  const pid =
    typeof obj.pid === "number" && Number.isSafeInteger(obj.pid) && obj.pid > 1
      ? obj.pid
      : undefined;
  const procStart =
    typeof obj.proc_start === "string" && obj.proc_start.trim() !== ""
      ? obj.proc_start.trim()
      : null;
  const title =
    typeof obj.title === "string" && obj.title.trim() !== ""
      ? obj.title.trim()
      : undefined;
  return {
    state: "ok",
    rec: {
      id: obj.id,
      cwd: obj.cwd,
      ...(title !== undefined ? { title } : {}),
      ...(pid !== undefined ? { pid } : {}),
      procStart,
      inbox: obj.inbox === 1,
      sessionDir,
    },
  };
}

/**
 * Compares a `proc_start` recorded by FreeHand against a live `proc_start` read
 * by `freehandProcStartOf` (`claudeProcStartOf`).
 * - Linux `/proc/<pid>/stat` field 22 ticks (pure digits) require exact equality.
 * - macOS/BSD `ps -o lstart=` is recorded by FreeHand in local time, while
 *   `procStartOf` forces `TZ=UTC LC_ALL=C`. Parse `recorded` strictly as local
 *   time and `live` strictly as UTC, requiring exact second equality.
 */
export function freehandProcStartsMatch(
  recorded: string,
  live: string,
  opts: { parseLocal?: (s: string) => number } = {},
): boolean {
  const a = recorded.trim();
  const b = live.trim();
  if (!a || !b) return false;
  if (/^\d+$/.test(a) || /^\d+$/.test(b)) return a === b;

  const parseLocal = opts.parseLocal ?? ((s: string) => new Date(s).getTime());
  const recLocalMs = parseLocal(a);
  const liveUtcMs = new Date(`${b} UTC`).getTime();
  if (Number.isNaN(recLocalMs) || Number.isNaN(liveUtcMs)) return false;
  return Math.trunc(recLocalMs / 1000) === Math.trunc(liveUtcMs / 1000);
}

/** `<sessionDir>/.state/session.lock` (FreeHand's per-session flock file). */
export const freehandSessionLockPath = (sessionDir: string): string =>
  join(sessionDir, ".state", "session.lock");

/**
 * Checks whether a FreeHand session's process is still live:
 * - If `pid` is absent (older FreeHand), returns `"unknown"`.
 * - If `pid` is not running, returns `"no"`.
 * - If `proc_start` is present, compares against live `procStart(pid)` (`"unknown"` if OS read returns null).
 * - If `proc_start` is null/absent on an older build, trusts running `pid` (`"yes"`).
 */
export function freehandSessionAlive(
  rec: Pick<FreeHandSessionRecord, "pid" | "procStart">,
  deps: FreeHandLivenessDeps = {},
): "yes" | "unknown" | "no" {
  if (rec.pid === undefined) return "unknown";
  const running = deps.isRunning ?? isRunning;
  if (!running(rec.pid)) return "no";
  if (rec.procStart !== null) {
    const start = (deps.procStart ?? freehandProcStartOf)(rec.pid);
    if (start === null) return "unknown";
    return freehandProcStartsMatch(rec.procStart, start) ? "yes" : "no";
  }
  return "yes";
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Strict loopback-only URL check for `~/.freehand/web.json` to prevent SSRF.
 * Allows only `http:` or `https:` to loopback hosts, with no embedded credentials.
 */
export function isLoopbackWebUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null;
  // Strip trailing slashes so joining `/api/sessions/...` is clean.
  return u.origin + u.pathname.replace(/\/+$/, "");
}

/**
 * Reads `<fhHome>/web.json` (`{ url, token, pid }`) and verifies:
 * - regular file (no symlink),
 * - strict loopback URL (SSRF guard),
 * - non-empty token,
 * - live `pid`.
 */
export function readFreeHandWebJson(
  fhHome: string = freehandHome(),
  deps: Pick<FreeHandLivenessDeps, "isRunning"> = {},
): FreeHandWebInfo | null {
  const webPath = join(fhHome, "web.json");
  try {
    const st = lstatSync(webPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(webPath, "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.url !== "string" || typeof obj.token !== "string") return null;
  const url = isLoopbackWebUrl(obj.url);
  if (!url) return null;
  const token = obj.token.trim();
  if (!token) return null;
  if (
    typeof obj.pid !== "number" ||
    !Number.isSafeInteger(obj.pid) ||
    obj.pid <= 1
  ) {
    return null;
  }
  const running = deps.isRunning ?? isRunning;
  if (!running(obj.pid)) return null;
  return { url, token, pid: obj.pid };
}

// ---- Persistent MCP daemon (`freehand mcp _daemon <name>`) attestation ----

const FREEHAND_PROC_TIMEOUT_MS = 1500;
/**
 * Maximum strict ancestor distance from `hello.pid` to `freehand mcp _daemon`.
 * Normally distance 1 (`[oa-bus, _daemon]`); allows up to 3 thin wrapper shims.
 */
const FREEHAND_DAEMON_MAX_ANCESTOR_DEPTH = 4;
const FREEHAND_SOCK_PATH_MAX_BYTES = 96;
const FREEHAND_SERVER_NAME_MAX = 128;
const FREEHAND_CONFIG_MAX_BYTES = 2 * 1024 * 1024;
const MAC_USER_TMP_RE = /^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/;

const SAFE_NODE_BOOL_FLAGS = new Set([
  "--experimental-strip-types",
  "--experimental-transform-types",
  "--no-experimental-strip-types",
  "--no-warnings",
  "--enable-source-maps",
]);

export type FreeHandPersistentRole = "bus" | "artifacts";

export type FreeHandPersistentEnvValue = string | number | boolean | null;

export type FreeHandPersistentSpec = {
  command: string;
  args: string[];
  cwd: string | null;
  env: Record<string, FreeHandPersistentEnvValue>;
  role: FreeHandPersistentRole;
};

export type FreeHandProcUid = number | { ruid: number; euid: number };

export type FreeHandSocketCandidate = {
  path: string;
  insideMcpDir: boolean;
  mcpDir?: string;
};

export type FreeHandListeningSocket = {
  path: string;
  /**
   * Filesystem VFS inode (`lstat(path).ino`) when reported by the OS probe
   * (Linux `ss -xlneHO` `UNIX_DIAG` `udiag_vfs_ino`, or `lsof -F i` when present).
   */
  inode?: bigint;
  /**
   * True when `inode` is a 32-bit unsigned VFS inode (Linux
   * `struct unix_diag_vfs.udiag_vfs_ino` is `__u32`), compared against
   * `st.ino & 0xffffffffn`.
   */
  inode32?: boolean;
  /**
   * Filesystem device (`lstat(path).dev`) when reported (`lsof -F D`, or Linux
   * `ss -xlneHO` `dev:<hi>/<lo>`).
   */
  dev?: bigint | { hi: bigint; lo: bigint };
  /** Linux sockfs inode from `/proc/<pid>/fd` + `/proc/net/unix`. */
  socketInode?: string;
};

export type FreeHandPersistentDeps = {
  platform?: NodeJS.Platform;
  /** Override expected UID (defaults to `process.getuid?.()`). */
  currentUid?: number;
  /** Override reading a PID's argv vector (`null` when gone/unreadable). */
  procArgv?: (pid: number) => string[] | null;
  /** Override reading a PID's real/effective UID (`null` when gone/unreadable). */
  procUid?: (pid: number) => FreeHandProcUid | null;
  /**
   * Override reading a PID's environment map. Required on Linux
   * (`/proc/<pid>/environ`); optional cross-check on macOS (`null` falls back
   * to the SHA-256 socket signature proof).
   */
  procEnv?: (pid: number) => Record<string, string> | null;
  /** Override listing a PID's bound listening `AF_UNIX` sockets. */
  listeningUnixSockets?: (
    pid: number,
  ) => readonly (string | FreeHandListeningSocket)[] | null;
  /** Override fallback temp directories when `<fhHome>/mcp/<short>-<sig>.sock` exceeds 96 bytes. */
  tmpDirs?: readonly string[];
  /** Override fallback env used to expand auxiliary `${VAR}` when `procEnv` is unavailable. */
  fallbackEnv?: Record<string, string | undefined>;
  /** Daemon's own `$OA_BUS_HOME`, used to reject entries pinned to a different bus home. */
  busHome?: string;
  /** Override Linux `/proc` root for fixture tests. */
  procRoot?: string;
  /** Override group-privacy check for `config.json` and temp-dir mode checks in tests. */
  group?: GroupCheck;
};

export type FreeHandPersistentVerify =
  | { state: "not_daemon" }
  | {
      state: "ok";
      daemonPid: number;
      serverName: string;
      role: FreeHandPersistentRole;
    }
  | { state: "invalid"; reason: string };

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether `got` (single UID or `{ ruid, euid }`) matches `expectedUid`. */
export const freehandUidMatches = (
  got: FreeHandProcUid | null,
  expectedUid: number,
): boolean =>
  got !== null &&
  (typeof got === "number"
    ? got === expectedUid
    : got.ruid === expectedUid && got.euid === expectedUid);

/** Matches Python interpreter basenames spawned by `sys.executable` in `freehand/mcp.py`. */
export const isPythonExecutable = (bin: string): boolean =>
  bin.length > 0 && /^python(\d+(\.\d+)*)?t?$/i.test(basename(bin));

const isValidServerName = (name: string): boolean =>
  name.length > 0 &&
  name.length <= FREEHAND_SERVER_NAME_MAX &&
  !name.includes("\0");

/**
 * Parses an exact process `argv` vector against FreeHand's `PersistentClient._ensure()`
 * command: `[sys.executable, "-m", "freehand", "mcp", "_daemon", serverName]`.
 * Returns `serverName`, or `null` when `argv` is not a FreeHand MCP daemon.
 */
export function parseFreehandMcpDaemonArgv(
  argv: readonly string[],
): string | null {
  if (argv.length !== 6) return null;
  const [exe, mFlag, mod, mcpSub, daemonSub, name] = argv as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (!isPythonExecutable(exe)) return null;
  if (mFlag !== "-m" || mod !== "freehand") return null;
  if (mcpSub !== "mcp" || daemonSub !== "_daemon") return null;
  return isValidServerName(name) ? name : null;
}

const defaultIsFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * Parses a POSIX `ps -o args=` command line for `[python, "-m", "freehand", "mcp", "_daemon", name]`.
 * Supports spaces inside an actual Python executable path while rejecting injected flags
 * such as `python3 -c /tmp/python3 -m freehand mcp _daemon oa_bus`.
 */
export function parseFreehandMcpDaemonCommandLine(
  line: string,
  isFile: (p: string) => boolean = defaultIsFile,
): string | null {
  const marker = " -m freehand mcp _daemon ";
  const trimmed = line.replace(/^\s+/, "").replace(/[\r\n]+$/, "");
  const idx = trimmed.indexOf(marker);
  if (idx <= 0) return null;
  const exe = trimmed.slice(0, idx);
  if (!isPythonExecutable(exe)) return null;
  if (/\s/.test(exe) && (!isAbsolute(exe) || !isFile(exe))) return null;
  const name = trimmed.slice(idx + marker.length).trimEnd();
  return isValidServerName(name) ? name : null;
}

const isOaBusBin = (cmd: string): boolean =>
  /^oa-bus(\.exe|\.cmd)?$/i.test(basename(cmd));

const isNodeBin = (cmd: string): boolean =>
  /^node(\d+)?(\.exe)?$/i.test(basename(cmd));

const isSafeNodeFlag = (tok: string): boolean =>
  SAFE_NODE_BOOL_FLAGS.has(tok) ||
  /^--disable-warning=[A-Za-z0-9_-]+$/.test(tok);

function parseFreehandOaBusCommand(
  command: string,
  args: readonly string[],
): { role: FreeHandPersistentRole; home?: string } | null {
  let start = 0;
  if (isOaBusBin(command)) {
    start = 0;
  } else if (isNodeBin(command)) {
    while (start < args.length && isSafeNodeFlag(args[start] as string)) {
      start += 1;
    }
    const script = args[start];
    if (!script || script.startsWith("-")) return null;
    start += 1;
  } else {
    return null;
  }

  const positional: string[] = [];
  let sawInstance = false;
  let homeArg: string | undefined;
  for (let i = start; i < args.length; i += 1) {
    const tok = args[i] as string;
    if (tok === "--home") {
      const val = args[i + 1];
      if (!val) return null;
      homeArg = val;
      i += 1;
      continue;
    }
    if (tok.startsWith("--home=")) {
      const val = tok.slice("--home=".length);
      if (!val) return null;
      homeArg = val;
      continue;
    }
    if (tok === "--instance") {
      const val = args[i + 1];
      if (!val) return null;
      sawInstance = true;
      i += 1;
      continue;
    }
    if (tok.startsWith("--instance=")) {
      if (tok.length === "--instance=".length) return null;
      sawInstance = true;
      continue;
    }
    if (tok.startsWith("-")) return null;
    positional.push(tok);
  }

  if (
    positional.length === 2 &&
    positional[0] === "mcp" &&
    positional[1] === "freehand" &&
    !sawInstance
  ) {
    return homeArg !== undefined
      ? { role: "bus", home: homeArg }
      : { role: "bus" };
  }
  if (
    (positional.length === 1 && positional[0] === "mcp-artifacts") ||
    (positional.length === 2 &&
      positional[0] === "mcp" &&
      positional[1] === "open-artifacts")
  ) {
    return homeArg !== undefined
      ? { role: "artifacts", home: homeArg }
      : { role: "artifacts" };
  }
  return null;
}

/**
 * Classifies a FreeHand `mcp_servers.<name>` command+args tuple as either:
 * - `"bus"`: `oa-bus mcp freehand` (full bus MCP adapter),
 * - `"artifacts"`: `oa-bus mcp-artifacts` / `oa-bus mcp open-artifacts` (`linkOnly` proxy),
 * - `null`: any other command (third-party MCP servers, `node -e`, unexpected args).
 */
export function classifyFreehandOaBusCommand(
  command: string,
  args: readonly string[],
): FreeHandPersistentRole | null {
  return parseFreehandOaBusCommand(command, args)?.role ?? null;
}

const pyStr = (v: FreeHandPersistentEnvValue): string => {
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "True" : "False";
  if (v === null) return "None";
  return String(v);
};

const expandFreehandEnv = (
  value: FreeHandPersistentEnvValue,
  env: Record<string, string | undefined>,
): string =>
  pyStr(value).replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
    (_m, key: string) => env[key] ?? "",
  );

const realpathOrResolve = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/**
 * Reads and validates `<fhHome>/config.json`'s `mcp_servers[serverName]` entry
 * for persistent `oa-bus` attestation. Opens once with `O_NOFOLLOW | O_NONBLOCK`
 * via `readOwnFile` and verifies owner, mode (refusing world-writable and
 * shared-group-writable files), regular-file type, and size on the opened fd
 * before reading from that same fd (no path TOCTOU). Also refuses non-persistent
 * or HTTP entries, non-`oa-bus` commands, entries missing
 * `env.FREEHAND_SESSION === "${FREEHAND_SESSION}"`, and entries explicitly pinned
 * to a different `OA_BUS_HOME`.
 */
export function readFreeHandMcpServerSpec(
  fhHome: string,
  serverName: string,
  opts: {
    expectedUid?: number;
    busHome?: string;
    daemonEnv?: Record<string, string> | null;
    fallbackEnv?: Record<string, string | undefined>;
    group?: GroupCheck;
  } = {},
): { ok: true; spec: FreeHandPersistentSpec } | { ok: false; reason: string } {
  const invalidEntry = {
    ok: false as const,
    reason:
      "FreeHand persistent MCP server is not a valid persistent oa-bus entry in config.json",
  };
  if (!isValidServerName(serverName)) return invalidEntry;
  const cfgPath = join(fhHome, "config.json");
  const own = readOwnFile(cfgPath, opts.expectedUid, {
    allowGroupWrite: true,
    maxBytes: FREEHAND_CONFIG_MAX_BYTES,
    ...(opts.group !== undefined ? { group: opts.group } : {}),
  });
  if (own.state === "unsafe" && own.why === "belongs to another user") {
    return {
      ok: false,
      reason: "FreeHand persistent MCP daemon uid mismatch",
    };
  }
  if (own.state !== "ok") return invalidEntry;

  let doc: unknown;
  try {
    doc = JSON.parse(own.text);
  } catch {
    return invalidEntry;
  }
  if (!isPlainObject(doc) || !isPlainObject(doc.mcp_servers)) {
    return invalidEntry;
  }
  if (!Object.hasOwn(doc.mcp_servers, serverName)) return invalidEntry;
  const raw = doc.mcp_servers[serverName];
  if (!isPlainObject(raw)) return invalidEntry;
  if (raw.persistent !== true) return invalidEntry;
  if (raw.url !== undefined && raw.url !== null && raw.url !== "") {
    return invalidEntry;
  }
  if (typeof raw.command !== "string" || raw.command.length === 0) {
    return invalidEntry;
  }
  if (
    !Array.isArray(raw.args) ||
    !raw.args.every((a): a is string => typeof a === "string")
  ) {
    return invalidEntry;
  }
  if (
    raw.cwd !== undefined &&
    raw.cwd !== null &&
    typeof raw.cwd !== "string"
  ) {
    return invalidEntry;
  }
  const parsedCmd = parseFreehandOaBusCommand(raw.command, raw.args);
  if (!parsedCmd) return invalidEntry;
  const { role } = parsedCmd;

  if (
    !isPlainObject(raw.env) ||
    !Object.hasOwn(raw.env, "FREEHAND_SESSION") ||
    raw.env.FREEHAND_SESSION !== "${FREEHAND_SESSION}"
  ) {
    return {
      ok: false,
      reason:
        "FreeHand persistent MCP server must pin FREEHAND_SESSION in env for session isolation",
    };
  }
  const env: Record<string, FreeHandPersistentEnvValue> = {};
  for (const [k, v] of Object.entries(raw.env)) {
    if (
      typeof v === "string" ||
      typeof v === "boolean" ||
      v === null ||
      (typeof v === "number" && Number.isFinite(v))
    ) {
      env[k] = v;
    } else {
      return invalidEntry;
    }
  }

  if (opts.busHome !== undefined) {
    const configuredHome =
      parsedCmd.home?.trim() ||
      (Object.hasOwn(env, "OA_BUS_HOME")
        ? expandFreehandEnv(
            env.OA_BUS_HOME as FreeHandPersistentEnvValue,
            opts.daemonEnv ?? opts.fallbackEnv ?? process.env,
          ).trim()
        : "");
    if (
      configuredHome &&
      realpathOrResolve(configuredHome) !== realpathOrResolve(opts.busHome)
    ) {
      return {
        ok: false,
        reason:
          "FreeHand persistent MCP server OA_BUS_HOME does not match this daemon",
      };
    }
  }

  return {
    ok: true,
    spec: {
      command: raw.command,
      args: [...raw.args],
      cwd: raw.cwd ?? null,
      env,
      role,
    },
  };
}

/** Matches Python `json.dumps(s, ensure_ascii=True)` byte-for-byte. */
function pyJsonString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    switch (code) {
      case 0x22:
        out += '\\"';
        break;
      case 0x5c:
        out += "\\\\";
        break;
      case 0x08:
        out += "\\b";
        break;
      case 0x0c:
        out += "\\f";
        break;
      case 0x0a:
        out += "\\n";
        break;
      case 0x0d:
        out += "\\r";
        break;
      case 0x09:
        out += "\\t";
        break;
      default:
        if (code < 0x20 || code >= 0x7f) {
          out += `\\u${code.toString(16).padStart(4, "0")}`;
        } else {
          out += s[i] as string;
        }
    }
  }
  return `${out}"`;
}

/** Compares two strings by Unicode code point (matching Python `str` ordering). */
function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i) as number;
    const cb = b.codePointAt(j) as number;
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/**
 * Computes FreeHand's exact 12-hex-char persistent MCP socket signature from
 * `freehand/mcp.py:_socket_path()`:
 * `sha256(json.dumps({"command": ..., "args": ..., "cwd": ..., "env": ...}, sort_keys=True))[:12]`.
 */
export function freehandMcpSocketSignature(
  spec: Pick<FreeHandPersistentSpec, "command" | "args" | "cwd" | "env">,
  env: Record<string, string | undefined>,
): string {
  const argsJson = `[${spec.args.map(pyJsonString).join(", ")}]`;
  const cmdJson = pyJsonString(spec.command);
  const cwdJson = spec.cwd === null ? "null" : pyJsonString(spec.cwd);
  const envKeys = Object.keys(spec.env).sort(compareCodePoints);
  const envJson = `{${envKeys
    .map(
      (k) =>
        `${pyJsonString(k)}: ${pyJsonString(expandFreehandEnv(spec.env[k] as FreeHandPersistentEnvValue, env))}`,
    )
    .join(", ")}}`;
  const payload = `{"args": ${argsJson}, "command": ${cmdJson}, "cwd": ${cwdJson}, "env": ${envJson}}`;
  return createHash("sha256")
    .update(payload, "utf8")
    .digest("hex")
    .slice(0, 12);
}

const stripTrailingSlash = (p: string): string =>
  p.length > 1 ? p.replace(/\/+$/, "") || "/" : p;

type ProbedTempDir = {
  canonical: string;
  safe: boolean;
  ownerPrivate: boolean;
};

function probeTempDir(
  rawDir: string,
  uid: number,
  group: GroupCheck,
): ProbedTempDir | null {
  if (!rawDir || rawDir.includes("\0") || !isAbsolute(rawDir)) return null;
  try {
    const canonical = stripTrailingSlash(realpathSync(rawDir));
    const st = statSync(canonical);
    if (!st.isDirectory()) return null;
    accessSync(canonical, constants.R_OK | constants.W_OK | constants.X_OK);
    const isStickyRoot = st.uid === 0 && (st.mode & 0o1000) !== 0;
    const isOwnerSafe =
      st.uid === uid &&
      (st.mode & 0o002) === 0 &&
      ((st.mode & 0o020) === 0 ||
        (st.gid === group.gid && group.isPrivate(st.gid)));
    const ownerPrivate = st.uid === uid && (st.mode & 0o077) === 0;
    return {
      canonical,
      safe: isStickyRoot || isOwnerSafe,
      ownerPrivate,
    };
  } catch {
    return null;
  }
}

/**
 * Whether `canonDir` (already resolved via `realpathSync`) is a valid platform
 * temp root matching Python `tempfile.gettempdir()` on POSIX.
 * Rejects arbitrary directories (e.g. an attacker-supplied `TMPDIR=/home/...` or
 * `/tmp/arbitrary-subdir`) unless `ownPrivateTmpSubdir` explicitly matches the
 * bus daemon's own mode-`0700` user-owned temp subdir under `/tmp`, `/var/tmp`,
 * or `/run/user/<uid>` (such as `libpam-tmpdir` `/tmp/user/<uid>`).
 */
export function isAllowedPlatformTempRoot(
  canonDir: string,
  platform: NodeJS.Platform,
  uid: number,
  ownPrivateTmpSubdir?: string | null,
): boolean {
  const dir = stripTrailingSlash(canonDir);
  if (platform === "darwin") {
    return (
      dir === "/private/tmp" ||
      dir === "/private/var/tmp" ||
      MAC_USER_TMP_RE.test(dir)
    );
  }
  if (
    dir === "/tmp" ||
    dir === "/var/tmp" ||
    dir === "/usr/tmp" ||
    dir === `/run/user/${uid}`
  ) {
    return true;
  }
  if (ownPrivateTmpSubdir) {
    const own = stripTrailingSlash(ownPrivateTmpSubdir);
    if (
      dir === own &&
      (own.startsWith("/tmp/") ||
        own.startsWith("/var/tmp/") ||
        own.startsWith(`/run/user/${uid}/`))
    ) {
      return true;
    }
  }
  return false;
}

const PY_TEMP_ENV_KEYS = ["TMPDIR", "TEMP", "TMP"] as const;
const POSIX_TEMP_DEFAULTS = ["/tmp", "/var/tmp", "/usr/tmp"] as const;

function resolveFreehandTempDirs(
  platform: NodeJS.Platform,
  uid: number,
  daemonEnv: Record<string, string> | null | undefined,
  fallbackEnv: Record<string, string | undefined> | undefined,
  group: GroupCheck,
): string[] {
  const ownEnv = fallbackEnv ?? process.env;
  let ownEnvEntry: ProbedTempDir | null = null;
  for (const key of PY_TEMP_ENV_KEYS) {
    const raw = ownEnv[key];
    if (!raw) continue;
    const probed = probeTempDir(raw, uid, group);
    if (probed) {
      ownEnvEntry = probed;
      break;
    }
  }
  const ownPrivateTmpSubdir =
    platform !== "darwin" &&
    ownEnvEntry?.ownerPrivate &&
    (ownEnvEntry.canonical.startsWith("/tmp/") ||
      ownEnvEntry.canonical.startsWith("/var/tmp/") ||
      ownEnvEntry.canonical.startsWith(`/run/user/${uid}/`))
      ? ownEnvEntry.canonical
      : null;

  let defaultPosixRoot: string | null = null;
  for (const def of POSIX_TEMP_DEFAULTS) {
    const probed = probeTempDir(def, uid, group);
    if (
      probed?.safe &&
      isAllowedPlatformTempRoot(probed.canonical, platform, uid, null)
    ) {
      defaultPosixRoot = probed.canonical;
      break;
    }
  }

  // When `daemonEnv` is available (mandatory on Linux), mirror Python
  // `tempfile.gettempdir()` exactly: pick ONLY the first usable directory in
  // `[TMPDIR, TEMP, TMP, /tmp, /var/tmp, /usr/tmp]`, and fail closed (`[]`) if
  // the daemon's selected directory is relative, unsafe, or outside valid
  // platform temp roots (never widening to a union or silently falling back).
  if (daemonEnv !== null && daemonEnv !== undefined) {
    for (const key of PY_TEMP_ENV_KEYS) {
      const raw = daemonEnv[key];
      if (!raw) continue;
      if (raw.includes("\0") || !isAbsolute(raw)) return [];
      const probed = probeTempDir(raw, uid, group);
      if (!probed) continue;
      if (
        probed.safe &&
        isAllowedPlatformTempRoot(
          probed.canonical,
          platform,
          uid,
          ownPrivateTmpSubdir,
        )
      ) {
        return [probed.canonical];
      }
      return [];
    }
    return defaultPosixRoot ? [defaultPosixRoot] : [];
  }

  // When `daemonEnv` is unavailable (macOS without `/proc/<pid>/environ`),
  // accept only the daemon's own validated platform user temp dir (e.g.
  // `/private/var/folders/<xx>/<id>/T`) and the single POSIX default (`/private/tmp`).
  const out: string[] = [];
  if (
    ownEnvEntry?.safe &&
    isAllowedPlatformTempRoot(
      ownEnvEntry.canonical,
      platform,
      uid,
      ownPrivateTmpSubdir,
    )
  ) {
    out.push(ownEnvEntry.canonical);
  }
  if (defaultPosixRoot && !out.includes(defaultPosixRoot)) {
    out.push(defaultPosixRoot);
  }
  return out;
}

/**
 * Builds candidate Unix socket paths matching `freehand/mcp.py:_socket_path()`,
 * accounting for un-resolved vs `realpath` parent directories (e.g. macOS `/var`
 * -> `/private/var`) and FreeHand's `> 96`-byte fallback into `tempfile.gettempdir()`.
 */
export function freehandMcpSocketCandidates(
  fhHome: string,
  serverName: string,
  spec: Pick<FreeHandPersistentSpec, "command" | "args" | "cwd" | "env">,
  sessionDirs: readonly string[],
  uid: number,
  opts: {
    platform?: NodeJS.Platform;
    daemonEnv?: Record<string, string> | null;
    fallbackEnv?: Record<string, string | undefined>;
    tmpDirs?: readonly string[];
    group?: GroupCheck;
  } = {},
): FreeHandSocketCandidate[] {
  const short = serverName.replace(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 20);
  const baseEnv = opts.daemonEnv ?? opts.fallbackEnv ?? process.env;
  const platform = opts.platform ?? process.platform;

  const rootHomes = new Set<string>([stripTrailingSlash(fhHome)]);
  const resolvedFhHome = realpathOrResolve(fhHome);
  rootHomes.add(stripTrailingSlash(resolvedFhHome));
  const envFhHome = opts.daemonEnv?.FREEHAND_HOME?.trim();
  if (
    envFhHome &&
    isAbsolute(envFhHome) &&
    realpathOrResolve(envFhHome) === resolvedFhHome
  ) {
    rootHomes.add(stripTrailingSlash(envFhHome));
  }

  const sDirs = new Set<string>();
  for (const d of sessionDirs) {
    if (d && isAbsolute(d)) sDirs.add(stripTrailingSlash(d));
  }

  let tmpDirs: string[] | null = null;
  const getTmpDirs = (): readonly string[] => {
    if (tmpDirs !== null) return tmpDirs;
    if (opts.tmpDirs !== undefined) {
      const explicit = new Set<string>();
      for (const td of opts.tmpDirs) {
        if (
          typeof td === "string" &&
          td.length > 0 &&
          !td.includes("\0") &&
          isAbsolute(td)
        ) {
          explicit.add(stripTrailingSlash(td));
        }
      }
      tmpDirs = [...explicit];
    } else {
      tmpDirs = resolveFreehandTempDirs(
        platform,
        uid,
        opts.daemonEnv,
        opts.fallbackEnv,
        opts.group ?? ownGroup(),
      );
    }
    return tmpDirs;
  };

  const seen = new Set<string>();
  const out: FreeHandSocketCandidate[] = [];
  const add = (cand: FreeHandSocketCandidate) => {
    if (seen.has(cand.path)) return;
    seen.add(cand.path);
    out.push(cand);
  };

  for (const sDir of sDirs) {
    const sig = freehandMcpSocketSignature(spec, {
      ...baseEnv,
      FREEHAND_SESSION: sDir,
    });
    for (const root of rootHomes) {
      const mcpDir = join(root, "mcp");
      const primary = join(mcpDir, `${short}-${sig}.sock`);
      if (Buffer.byteLength(primary, "utf8") <= FREEHAND_SOCK_PATH_MAX_BYTES) {
        add({ path: primary, insideMcpDir: true, mcpDir });
      } else {
        for (const td of getTmpDirs()) {
          add({
            path: join(td, `fh-mcp-${uid}-${sig}.sock`),
            insideMcpDir: false,
          });
        }
      }
    }
  }
  return out;
}

/** Reads `/proc/<pid>/cmdline` on Linux without dropping interior empty args. */
export function linuxProcArgv(
  pid: number,
  procRoot = "/proc",
): string[] | null {
  try {
    const raw = readFileSync(join(procRoot, String(pid), "cmdline"), "utf8");
    if (!raw) return null;
    const trimmed = raw.endsWith("\0") ? raw.slice(0, -1) : raw;
    return trimmed.split("\0");
  } catch {
    return null;
  }
}

/** Reads real and effective UID from `/proc/<pid>/status` on Linux. */
export function linuxProcUid(
  pid: number,
  procRoot = "/proc",
): { ruid: number; euid: number } | null {
  try {
    const text = readFileSync(join(procRoot, String(pid), "status"), "utf8");
    for (const line of text.split("\n")) {
      if (!line.startsWith("Uid:")) continue;
      const parts = line.slice(4).trim().split(/\s+/);
      if (parts.length < 2) return null;
      const ruid = Number(parts[0]);
      const euid = Number(parts[1]);
      if (!Number.isSafeInteger(ruid) || !Number.isSafeInteger(euid)) {
        return null;
      }
      if (ruid < 0 || euid < 0) return null;
      return { ruid, euid };
    }
    return null;
  } catch {
    return null;
  }
}

/** Reads `/proc/<pid>/environ` on Linux into a key/value map (mode 0400, same-UID). */
export function linuxProcEnv(
  pid: number,
  procRoot = "/proc",
): Record<string, string> | null {
  try {
    const text = readFileSync(join(procRoot, String(pid), "environ"), "utf8");
    const out: Record<string, string> = {};
    for (const entry of text.split("\0")) {
      if (!entry) continue;
      const eq = entry.indexOf("=");
      if (eq <= 0) continue;
      out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Parses listening `AF_UNIX` `SOCK_STREAM` sockets (`Type=0001`,
 * `Flags & 0x10000` `__SO_ACCEPTCON`, `St=01`) from Linux `/proc/net/unix`.
 * Returns both the entries whose sockfs inode belongs to `socketInodes` and a
 * table of every listening sockfs inode observed at each path (used to detect
 * duplicate/replaced listeners when `ss` is unavailable). Preserves spaces.
 */
export function parseProcNetUnixListeningEntries(
  text: string,
  socketInodes: ReadonlySet<string>,
): {
  owned: Array<{ path: string; socketInode: string }>;
  allByPath: Map<string, Set<string>>;
} {
  const owned: Array<{ path: string; socketInode: string }> = [];
  const allByPath = new Map<string, Set<string>>();
  if (socketInodes.size === 0) return { owned, allByPath };
  for (const raw of text.split("\n").slice(1)) {
    const line = raw.replace(/\r$/, "");
    if (!line) continue;
    const m =
      /^[0-9a-f]+:\s+[0-9a-f]+\s+[0-9a-f]+\s+([0-9a-f]+)\s+([0-9a-f]+)\s+([0-9a-f]+)\s+(\d+)\s+(.+)$/i.exec(
        line.trimStart(),
      );
    if (!m) continue;
    const flags = Number.parseInt(m[1] as string, 16);
    const type = Number.parseInt(m[2] as string, 16);
    const state = Number.parseInt(m[3] as string, 16);
    const inode = m[4] as string;
    const path = m[5] as string;
    if (
      type === 1 &&
      (flags & 0x10000) !== 0 &&
      state === 1 &&
      path.startsWith("/") &&
      !path.includes("\0")
    ) {
      let set = allByPath.get(path);
      if (!set) {
        set = new Set<string>();
        allByPath.set(path, set);
      }
      set.add(inode);
      if (socketInodes.has(inode)) {
        owned.push({ path, socketInode: inode });
      }
    }
  }
  return { owned, allByPath };
}

/**
 * Extracts filesystem paths of listening `AF_UNIX` `SOCK_STREAM` sockets
 * (`Type=0001`, `Flags & 0x10000` `__SO_ACCEPTCON`, `St=01`) from Linux
 * `/proc/net/unix` matching `socketInodes`. Preserves spaces in paths.
 */
export function parseProcNetUnixListening(
  text: string,
  socketInodes: ReadonlySet<string>,
): string[] {
  return parseProcNetUnixListeningEntries(text, socketInodes).owned.map(
    (e) => e.path,
  );
}

/**
 * Parses `ss -xlneHO` (Linux `NETLINK_SOCK_DIAG` `UNIX_DIAG` `UDIAG_SHOW_VFS`)
 * output into a map from sockfs inode -> `{ path, inode, dev }`, where `inode`
 * is `udiag_vfs_ino` (`__u32`, matching `lstat(path).ino & 0xffffffffn`) and
 * `dev` is `dev:<hi>/<lo>`. Uses greedy path capture so adversarial pathnames
 * containing `* 0` or `ino:` cannot spoof the trailing kernel fields.
 */
export function parseSsUnixListeningVfs(
  text: string,
  socketInodes: ReadonlySet<string>,
): Map<
  string,
  { path: string; inode: bigint; dev: { hi: bigint; lo: bigint } }
> {
  const out = new Map<
    string,
    { path: string; inode: bigint; dev: { hi: bigint; lo: bigint } }
  >();
  if (socketInodes.size === 0) return out;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (!line.startsWith("u_str")) continue;
    const m =
      /^u_str\s+LISTEN\s+\d+\s+\d+\s+(\/.+)\s+(\d+)\s+\*\s+0\b[^\n]*?\bino:(\d+)\s+dev:(\d+)\/(\d+)(?:\s|$)/.exec(
        line,
      );
    if (!m) continue;
    const path = m[1] as string;
    const sockInode = m[2] as string;
    if (!socketInodes.has(sockInode) || path.includes("\0")) continue;
    const vfsIno = BigInt(m[3] as string);
    const hi = BigInt(m[4] as string);
    const lo = BigInt(m[5] as string);
    out.set(sockInode, { path, inode: vfsIno, dev: { hi, lo } });
  }
  return out;
}

function readLinuxSsUnixListening():
  | { available: true; text: string }
  | { available: false }
  | null {
  const ssBin = systemTool("ss");
  for (const args of [["-xlneHO"], ["-xlneH"]] as const) {
    try {
      const text = execFileSync(ssBin, args, {
        encoding: "utf8",
        timeout: FREEHAND_PROC_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return { available: true, text };
    } catch (e) {
      const err = e as NodeJS.ErrnoException & {
        status?: number | null;
        signal?: string | null;
      };
      if (err.code === "ENOENT") {
        return { available: false };
      }
      if (
        args[0] === "-xlneHO" &&
        err.status !== null &&
        err.status !== undefined &&
        err.signal === null
      ) {
        continue;
      }
      return null;
    }
  }
  return null;
}

/**
 * Lists bound listening `AF_UNIX` `SOCK_STREAM` sockets held by `pid` on Linux,
 * verified via `/proc/<pid>/fd` + `/proc/net/unix` (`Type=0001`,
 * `Flags & 0x10000`, `St=01`). When `ss` (`iproute2` `NETLINK_SOCK_DIAG`) is
 * available, attaches each socket's kernel VFS `(inode, dev)` so unlinked and
 * replaced socket files at the same path are rejected. When `ss` is absent
 * (`ENOENT`) or inspecting a synthetic `procRoot`, rejects any path with a
 * competing non-owned listening sockfs inode in `/proc/net/unix`.
 */
export function linuxListeningUnixSockets(
  pid: number,
  procRoot = "/proc",
  opts: { ssOutput?: string | null } = {},
): FreeHandListeningSocket[] | null {
  const inodes = new Set<string>();
  try {
    const fdDir = join(procRoot, String(pid), "fd");
    for (const fd of readdirSync(fdDir)) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(join(fdDir, fd)));
        if (m?.[1]) inodes.add(m[1]);
      } catch {
        // fd closed concurrently
      }
    }
  } catch {
    return null;
  }
  if (inodes.size === 0) return [];
  let unixText: string;
  try {
    unixText = readFileSync(join(procRoot, "net", "unix"), "utf8");
  } catch {
    return null;
  }
  const { owned, allByPath } = parseProcNetUnixListeningEntries(
    unixText,
    inodes,
  );
  if (owned.length === 0) return [];

  const ssRes =
    opts.ssOutput !== undefined
      ? opts.ssOutput === null
        ? ({ available: false } as const)
        : ({ available: true, text: opts.ssOutput } as const)
      : procRoot === "/proc"
        ? readLinuxSsUnixListening()
        : ({ available: false } as const);
  if (ssRes === null) return null;

  if (ssRes.available) {
    const ownedInodes = new Set(owned.map((e) => e.socketInode));
    const vfsMap = parseSsUnixListeningVfs(ssRes.text, ownedInodes);
    const out: FreeHandListeningSocket[] = [];
    for (const entry of owned) {
      const vfs = vfsMap.get(entry.socketInode);
      if (!vfs || vfs.path !== entry.path) continue;
      out.push({
        path: entry.path,
        socketInode: entry.socketInode,
        inode: vfs.inode,
        inode32: true,
        dev: vfs.dev,
      });
    }
    return out;
  }

  // Fallback when `ss` is not installed (or synthetic `procRoot`): reject any
  // path where a competing listening sockfs inode (not held by `pid`) also
  // claims the same canonical path.
  const allByCanon = new Map<string, Set<string>>();
  for (const [p, set] of allByPath) {
    const key = canonicalSockPath(p) ?? p;
    let merged = allByCanon.get(key);
    if (!merged) {
      merged = new Set<string>();
      allByCanon.set(key, merged);
    }
    for (const ino of set) merged.add(ino);
  }
  const out: FreeHandListeningSocket[] = [];
  for (const entry of owned) {
    const key = canonicalSockPath(entry.path) ?? entry.path;
    const listeners = allByCanon.get(key);
    let hasForeignListener = false;
    if (listeners) {
      for (const ino of listeners) {
        if (!inodes.has(ino)) {
          hasForeignListener = true;
          break;
        }
      }
    }
    if (hasForeignListener) continue;
    out.push({ path: entry.path, socketInode: entry.socketInode });
  }
  return out;
}

const LSOF_ALLOWED_PROTOS = new Set(["STREAM", "UNIX", "LOCAL"]);
const LSOF_NON_LISTENING_STATE_SUFFIX =
  /\s+\((?:CONNECTED|ESTABLISHED|CLOSE|CLOSED|CLOSE_WAIT|CLOSING|LAST_ACK|FIN_WAIT_1|FIN_WAIT_2|SYN_SENT|SYN_RECV|TIME_WAIT|UNBOUND|BOUND)\)$/i;

/**
 * Extracts bound/listening filesystem `AF_UNIX` stream sockets from
 * `lsof -nP -a -p <pid> -U -F pftDiPTn`.
 * Strictly requires a numeric FD, explicit `tunix` file type (rejecting plain
 * files `tREG`, symlinks `tLINK`, FIFOs, dirs, IP sockets, and untyped entries),
 * rejects non-stream types/protocols, connected peer pointers (`->`), deleted
 * sockets, and non-`LISTEN` `TST=` states when reported, and preserves `inode`
 * (`i`) and `dev` (`D`) whenever `lsof` emits them.
 */
export function parseLsofUnixSockets(
  text: string,
  expectedPid?: number,
): FreeHandListeningSocket[] {
  const out: FreeHandListeningSocket[] = [];
  let currentPid: number | undefined;
  let fd: string | undefined;
  let fileType: string | undefined;
  let proto: string | undefined;
  let tpiState: string | undefined;
  let hasBadState = false;
  let inode: bigint | undefined;
  let dev: bigint | undefined;
  let name: string | undefined;

  const resetFd = () => {
    fd = undefined;
    fileType = undefined;
    proto = undefined;
    tpiState = undefined;
    hasBadState = false;
    inode = undefined;
    dev = undefined;
    name = undefined;
  };

  const flush = () => {
    if (fd === undefined || name === undefined) {
      resetFd();
      return;
    }
    if (expectedPid !== undefined && currentPid !== expectedPid) {
      resetFd();
      return;
    }
    if (!/^\d+$/.test(fd)) {
      resetFd();
      return;
    }
    if (fileType?.toLowerCase() !== "unix") {
      resetFd();
      return;
    }
    if (proto !== undefined && !LSOF_ALLOWED_PROTOS.has(proto.toUpperCase())) {
      resetFd();
      return;
    }
    if (
      hasBadState ||
      (tpiState !== undefined && tpiState.toUpperCase() !== "LISTEN")
    ) {
      resetFd();
      return;
    }
    let path = name;
    if (!path.startsWith("/") || path.includes("\0") || path.includes("->")) {
      resetFd();
      return;
    }
    if (path.endsWith(" (deleted)")) {
      resetFd();
      return;
    }
    if (LSOF_NON_LISTENING_STATE_SUFFIX.test(path)) {
      resetFd();
      return;
    }
    path = path.replace(/\s+\(LISTEN\)$/i, "");
    const typeSuffix = /\s+type=([A-Za-z0-9_]+)$/i.exec(path);
    if (typeSuffix) {
      if ((typeSuffix[1] as string).toUpperCase() !== "STREAM") {
        resetFd();
        return;
      }
      path = path.slice(0, typeSuffix.index);
    }
    if (!path.startsWith("/") || path.endsWith(" (deleted)")) {
      resetFd();
      return;
    }
    out.push({
      path,
      ...(inode !== undefined ? { inode } : {}),
      ...(dev !== undefined ? { dev } : {}),
    });
    resetFd();
  };

  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    switch (tag) {
      case "p": {
        flush();
        const parsed = Number(val);
        currentPid =
          /^\d+$/.test(val) && Number.isSafeInteger(parsed)
            ? parsed
            : undefined;
        break;
      }
      case "f":
        flush();
        fd = val;
        break;
      case "t":
        fileType = val;
        break;
      case "P":
        if (val.length > 0) proto = val;
        break;
      case "T":
        if (val.startsWith("ST=")) {
          const st = val.slice(3);
          if (tpiState !== undefined && tpiState !== st) {
            hasBadState = true;
          }
          tpiState = st;
        }
        break;
      case "i":
        if (/^\d+$/.test(val)) {
          inode = BigInt(val);
        }
        break;
      case "D":
        if (/^0x[0-9a-f]+$/i.test(val)) {
          const parsedDev = BigInt(val);
          if (parsedDev !== 0n) dev = parsedDev;
        }
        break;
      case "n":
        name = val;
        break;
      default:
        break;
    }
  }
  flush();
  return out;
}

function psRun(args: string[]): string | null {
  try {
    return execFileSync(systemTool("ps"), args, {
      encoding: "utf8",
      timeout: FREEHAND_PROC_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function posixProcArgv(pid: number): string[] | null {
  const line = psRun(["-o", "args=", "-p", String(pid)]);
  if (!line) return null;
  const name = parseFreehandMcpDaemonCommandLine(line);
  if (!name) return null;
  return ["python", "-m", "freehand", "mcp", "_daemon", name];
}

function posixProcUid(pid: number): { ruid: number; euid: number } | null {
  const out = psRun(["-o", "ruid=,uid=", "-p", String(pid)])?.trim();
  if (!out) return null;
  const parts = out.split(/\s+/);
  if (parts.length < 2) return null;
  const ruid = Number(parts[0]);
  const euid = Number(parts[1]);
  if (
    !Number.isSafeInteger(ruid) ||
    !Number.isSafeInteger(euid) ||
    ruid < 0 ||
    euid < 0
  ) {
    return null;
  }
  return { ruid, euid };
}

function macListeningUnixSockets(
  pid: number,
): FreeHandListeningSocket[] | null {
  try {
    const out = execFileSync(
      systemTool("lsof"),
      ["-nP", "-a", "-p", String(pid), "-U", "-F", "pftDiPTn"],
      {
        encoding: "utf8",
        timeout: FREEHAND_PROC_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return parseLsofUnixSockets(out, pid);
  } catch (e) {
    const err = e as {
      status?: number | null;
      signal?: string | null;
      stdout?: unknown;
    };
    if (err.status === 1 && err.signal === null) {
      return parseLsofUnixSockets(String(err.stdout ?? ""), pid);
    }
    return null;
  }
}

/** Default per-PID argv reader matching `verifyFreehandPersistentDaemon`. */
export function defaultFreehandProcArgv(
  pid: number,
  deps: Pick<FreeHandPersistentDeps, "platform" | "procRoot"> = {},
): string[] | null {
  const platform = deps.platform ?? process.platform;
  return platform === "linux"
    ? linuxProcArgv(pid, deps.procRoot)
    : posixProcArgv(pid);
}

/** Default per-PID UID reader matching `verifyFreehandPersistentDaemon`. */
export function defaultFreehandProcUid(
  pid: number,
  deps: Pick<FreeHandPersistentDeps, "platform" | "procRoot"> = {},
): { ruid: number; euid: number } | null {
  const platform = deps.platform ?? process.platform;
  return platform === "linux"
    ? linuxProcUid(pid, deps.procRoot)
    : posixProcUid(pid);
}

function canonicalSockPath(p: string): string | null {
  if (!isAbsolute(p) || p.includes("\0")) return null;
  try {
    return join(realpathSync(dirname(p)), basename(p));
  } catch {
    return null;
  }
}

type VerifiedDiskSocket = {
  canonical: string;
  ino: bigint;
  dev: bigint;
};

function linuxSsDevMatches(
  reported: { hi: bigint; lo: bigint },
  stDev: bigint,
): boolean {
  const dev32 = stDev & 0xffffffffn;
  // iproute2 `ss` formats 32-bit `udiag_vfs_dev` (`new_encode_dev(s_dev)`) via
  // Linux `kdev_t` MAJOR/MINOR (`>> 20`, `& 0xfffff`).
  if (
    reported.lo < 0x100000n &&
    ((reported.hi << 20n) | reported.lo) === dev32
  ) {
    return true;
  }
  const { major, minor } = devParts(stDev);
  return reported.hi === major && reported.lo === minor;
}

function listeningSocketMatchesDisk(
  entry: FreeHandListeningSocket,
  entryCanon: string,
  disk: VerifiedDiskSocket,
): boolean {
  if (entryCanon !== disk.canonical) return false;
  if (entry.inode !== undefined) {
    const wantIno = entry.inode32 ? disk.ino & 0xffffffffn : disk.ino;
    if (entry.inode !== wantIno) return false;
  }
  if (entry.dev !== undefined) {
    if (typeof entry.dev === "bigint") {
      if (entry.dev !== disk.dev) return false;
    } else if (!linuxSsDevMatches(entry.dev, disk.dev)) {
      return false;
    }
  }
  return true;
}

function verifySocketFileOnDisk(
  cand: FreeHandSocketCandidate,
  expectedUid: number,
): VerifiedDiskSocket | null {
  try {
    if (cand.insideMcpDir && cand.mcpDir) {
      const dirSt = lstatSync(cand.mcpDir);
      if (
        dirSt.isSymbolicLink() ||
        !dirSt.isDirectory() ||
        dirSt.uid !== expectedUid ||
        (dirSt.mode & 0o002) !== 0
      ) {
        return null;
      }
    }
    const parentReal = realpathSync(dirname(cand.path));
    const canonical = join(parentReal, basename(cand.path));
    const st = lstatSync(cand.path, { bigint: true });
    if (
      st.isSymbolicLink() ||
      !st.isSocket() ||
      st.uid !== BigInt(expectedUid) ||
      (st.mode & 0o077n) !== 0n
    ) {
      return null;
    }
    if (canonical !== cand.path) {
      const canonSt = lstatSync(canonical, { bigint: true });
      if (
        canonSt.isSymbolicLink() ||
        !canonSt.isSocket() ||
        canonSt.uid !== BigInt(expectedUid) ||
        (canonSt.mode & 0o077n) !== 0n ||
        canonSt.ino !== st.ino ||
        canonSt.dev !== st.dev
      ) {
        return null;
      }
    }
    return { canonical, ino: st.ino, dev: st.dev };
  } catch {
    return null;
  }
}

/**
 * Verifies that a detached FreeHand MCP caller runs under a genuine, same-UID
 * `python -m freehand mcp _daemon <serverName>` process bound specifically to
 * the claimed session (`sessionId` / `sessionDir`):
 * 1. Nearest strict ancestor (depth 1..4, skipping `pid <= 1`) matches exact
 *    `freehand mcp _daemon <serverName>` argv.
 * 2. Both `callerPid` and `daemonPid` run with real & effective UID equal to
 *    the daemon's UID.
 * 3. `<fhHome>/config.json` (plain file, same UID, no symlink) defines
 *    `mcp_servers[serverName]` as `persistent: true`, stdio (no `url`), an
 *    `oa-bus` entrypoint (`mcp freehand` or `mcp-artifacts` / `mcp open-artifacts`),
 *    and `env.FREEHAND_SESSION === "${FREEHAND_SESSION}"` (plus matching
 *    `OA_BUS_HOME` when configured).
 * 4. On Linux (mandatory) and non-Linux when `procEnv` is available: `daemonPid`'s
 *    `FREEHAND_SESSION` validates inside `sessionsDir` to `sessionId`, and any
 *    `FREEHAND_HOME` resolves to `fhHome`.
 * 5. `daemonPid` actively holds a listening `AF_UNIX` `SOCK_STREAM` socket at the
 *    exact expected `<short>-<sig>.sock` (or `> 96`-byte `fh-mcp-<uid>-<sig>.sock`)
 *    path for `sessionDir`, and that file is a real non-symlink mode-`0600` socket
 *    owned by the daemon's UID.
 */
export function verifyFreehandPersistentDaemon(opts: {
  callerPid: number;
  chain: readonly number[];
  fhHome: string;
  sessionsDir: string;
  sessionId: string;
  sessionDir: string;
  deps?: FreeHandPersistentDeps;
}): FreeHandPersistentVerify {
  const deps = opts.deps ?? {};
  const platform = deps.platform ?? process.platform;
  const procArgv =
    deps.procArgv ?? ((pid: number) => defaultFreehandProcArgv(pid, deps));

  let daemonPid: number | undefined;
  let serverName: string | null = null;
  for (const cand of opts.chain.slice(
    1,
    FREEHAND_DAEMON_MAX_ANCESTOR_DEPTH + 1,
  )) {
    if (cand <= 1 || cand === opts.callerPid) continue;
    const argv = procArgv(cand);
    if (!argv) continue;
    const parsed = parseFreehandMcpDaemonArgv(argv);
    if (parsed !== null) {
      daemonPid = cand;
      serverName = parsed;
      break;
    }
  }
  if (daemonPid === undefined || serverName === null) {
    return { state: "not_daemon" };
  }

  const expectedUid = deps.currentUid ?? process.getuid?.();
  if (expectedUid === undefined) {
    return {
      state: "invalid",
      reason: "FreeHand persistent MCP daemon uid mismatch",
    };
  }
  const procUid =
    deps.procUid ?? ((pid: number) => defaultFreehandProcUid(pid, deps));
  if (
    !freehandUidMatches(procUid(opts.callerPid), expectedUid) ||
    !freehandUidMatches(procUid(daemonPid), expectedUid)
  ) {
    return {
      state: "invalid",
      reason: "FreeHand persistent MCP daemon uid mismatch",
    };
  }

  const procEnv =
    deps.procEnv ??
    ((pid: number) =>
      platform === "linux" ? linuxProcEnv(pid, deps.procRoot) : null);
  const daemonEnv = procEnv(daemonPid);
  if (platform === "linux" && daemonEnv === null) {
    return {
      state: "invalid",
      reason: "FreeHand persistent MCP daemon is bound to a different session",
    };
  }

  let validatedEnvSessionDir: string | undefined;
  if (daemonEnv !== null) {
    const rawEnvHome = daemonEnv.FREEHAND_HOME?.trim();
    if (rawEnvHome) {
      const resolvedEnvHome = realpathOrResolve(
        freehandHome({ FREEHAND_HOME: rawEnvHome }),
      );
      if (resolvedEnvHome !== realpathOrResolve(opts.fhHome)) {
        return {
          state: "invalid",
          reason:
            "FreeHand persistent MCP daemon is bound to a different session",
        };
      }
    }
    const rawEnvSession = daemonEnv.FREEHAND_SESSION?.trim();
    const validated = rawEnvSession
      ? validateFreehandSessionDir(opts.sessionsDir, rawEnvSession)
      : null;
    if (!validated || validated.sessionId !== opts.sessionId) {
      return {
        state: "invalid",
        reason:
          "FreeHand persistent MCP daemon is bound to a different session",
      };
    }
    validatedEnvSessionDir = rawEnvSession;
  }

  const specRead = readFreeHandMcpServerSpec(opts.fhHome, serverName, {
    expectedUid,
    ...(deps.busHome !== undefined ? { busHome: deps.busHome } : {}),
    daemonEnv,
    ...(deps.fallbackEnv !== undefined
      ? { fallbackEnv: deps.fallbackEnv }
      : {}),
    ...(deps.group !== undefined ? { group: deps.group } : {}),
  });
  if (!specRead.ok) {
    return { state: "invalid", reason: specRead.reason };
  }

  const badSocket = {
    state: "invalid" as const,
    reason:
      "FreeHand persistent MCP daemon is not listening on the expected 0600 session socket",
  };
  const sessionDirCandidates = [
    join(opts.fhHome, "sessions", opts.sessionId),
    join(opts.sessionsDir, opts.sessionId),
    opts.sessionDir,
    ...(validatedEnvSessionDir ? [validatedEnvSessionDir] : []),
  ];
  const candidates = freehandMcpSocketCandidates(
    opts.fhHome,
    serverName,
    specRead.spec,
    sessionDirCandidates,
    expectedUid,
    {
      platform,
      daemonEnv,
      ...(deps.fallbackEnv !== undefined
        ? { fallbackEnv: deps.fallbackEnv }
        : {}),
      ...(deps.tmpDirs !== undefined ? { tmpDirs: deps.tmpDirs } : {}),
      ...(deps.group !== undefined ? { group: deps.group } : {}),
    },
  );
  const beforeDisk = new Map<string, VerifiedDiskSocket>();
  for (const cand of candidates) {
    const disk = verifySocketFileOnDisk(cand, expectedUid);
    if (disk) beforeDisk.set(cand.path, disk);
  }
  if (beforeDisk.size === 0) {
    return badSocket;
  }

  const listeningFn =
    deps.listeningUnixSockets ??
    ((pid: number) =>
      platform === "linux"
        ? linuxListeningUnixSockets(pid, deps.procRoot)
        : macListeningUnixSockets(pid));
  const listening = listeningFn(daemonPid);
  if (!listening || listening.length === 0) {
    return badSocket;
  }
  const listeningEntries: Array<{
    entry: FreeHandListeningSocket;
    canon: string;
  }> = [];
  for (const raw of listening) {
    const entry: FreeHandListeningSocket =
      typeof raw === "string" ? { path: raw } : raw;
    const canon = canonicalSockPath(entry.path);
    if (canon) listeningEntries.push({ entry, canon });
  }
  if (listeningEntries.length === 0) {
    return badSocket;
  }

  const matched = candidates.some((cand) => {
    const before = beforeDisk.get(cand.path);
    if (!before) return false;
    const after = verifySocketFileOnDisk(cand, expectedUid);
    if (
      !after ||
      after.canonical !== before.canonical ||
      after.ino !== before.ino ||
      after.dev !== before.dev
    ) {
      return false;
    }
    return listeningEntries.some(({ entry, canon }) =>
      listeningSocketMatchesDisk(entry, canon, after),
    );
  });
  if (!matched) {
    return badSocket;
  }

  return {
    state: "ok",
    daemonPid,
    serverName,
    role: specRead.spec.role,
  };
}
