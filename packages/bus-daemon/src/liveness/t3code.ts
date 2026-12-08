import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  parseT3CodeThreadId,
  procStartOf,
  resolveT3CodeHome,
} from "@oa/bus-adapter-claude-code";
import { systemTool } from "@oa/bus-ipc";
import { parseLsofNames, parseProcNetTcp } from "../presence/attached.ts";
import { lstartEpoch } from "../presence/opencode.ts";
import { isRunning } from "./claude.ts";
import {
  defaultFreehandProcUid,
  type FreeHandProcUid,
  freehandUidMatches,
} from "./freehand.ts";

/** Scoped T3 Code bearer token file inside `<OA_BUS_HOME>` (mode `0600`). */
export const T3CODE_TOKEN_FILE = "t3code-token.json";

/** Default HTTP timeout for `t3_thread_read` / `t3_thread_list` (ms). */
export const T3CODE_READ_TIMEOUT_MS = 5_000;

/** Default HTTP timeout for `t3_thread_send` (ms). */
export const T3CODE_SEND_TIMEOUT_MS = 10_000;

/** Default HTTP timeout for `t3_thread_launch` (ms). */
export const T3CODE_LAUNCH_TIMEOUT_MS = 15_000;

const MAX_MCP_RESPONSE_BYTES = 4 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export type T3CodeServerRuntime = {
  version: 1;
  pid: number;
  port: number;
  origin: string;
  mcpUrl: string;
  startedAt: string;
};

export type T3CodeRuntimeInspect =
  | { state: "ok"; runtime: T3CodeServerRuntime; path: string }
  | { state: "dead_pid"; runtime: T3CodeServerRuntime; path: string }
  | { state: "none"; path: string }
  | { state: "invalid"; reason: string; path: string };

export type T3CodeTokenRecord = {
  v: 1;
  token: string;
  origin?: string;
  /** Canonical `$T3CODE_HOME` directory this token was issued for. */
  t3_home?: string;
  label?: string;
  issued_at: string;
  source: "cli" | "oauth";
};

export type T3CodeTokenInspect =
  | { state: "ok"; record: T3CodeTokenRecord; path: string }
  | { state: "none"; path: string }
  | { state: "open"; path: string; reason: string }
  | { state: "invalid"; path: string; reason: string };

export type T3CodeThreadInfo = {
  threadId: string;
  title?: string;
  cwd?: string;
  provider?: string;
  status?: string;
};

export type T3CodeFetchResponse = {
  ok: boolean;
  status: number;
  type?: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
};

export type T3CodeFetch = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    redirect: "manual";
    signal?: AbortSignal;
  },
) => Promise<T3CodeFetchResponse>;

export type T3CodeProjectInfo = {
  projectId: string;
  cwd?: string;
  name?: string;
};

export type T3CodeMcpResult =
  | { ok: true; data: unknown; rawText?: string }
  | {
      ok: false;
      kind:
        | "invalid_origin"
        | "redirect"
        | "unauthorized"
        | "not_found"
        | "http_error"
        | "rpc_error"
        | "tool_error"
        | "network"
        | "timeout"
        | "bad_response";
      status?: number;
      rpcCode?: number;
      message: string;
    };

export type T3CodeLivenessDeps = {
  isRunning?: (pid: number) => boolean;
  uid?: number;
  /** Verifies that `pid` is actively listening on TCP `port`. Fail-closed (`true` required). */
  isListeningOnPort?: (pid: number, port: number) => boolean | null;
  /** Reads process start time (`ps -o lstart=` in UTC) to reject recycled PIDs newer than `startedAt`. */
  procStart?: (pid: number) => string | null;
  /** Reads process real/effective UID to reject foreign-owned PIDs. */
  procUid?: (pid: number) => FreeHandProcUid | null;
  /** Platform override for tests. */
  platform?: NodeJS.Platform;
};

/** Resolves `$T3CODE_HOME` (default `~/.t3`). */
export const t3codeHome = (
  env: Record<string, string | undefined> = process.env,
  userHome: string = homedir(),
): string => resolveT3CodeHome(env, userHome);

/** `<T3CODE_HOME>/userdata/server-runtime.json`. */
export const t3codeRuntimePath = (t3Home: string = t3codeHome()): string =>
  join(t3Home, "userdata", "server-runtime.json");

/** `<OA_BUS_HOME>/t3code-token.json`. */
export const t3codeTokenPath = (busHome: string): string =>
  join(busHome, T3CODE_TOKEN_FILE);

/**
 * Strict loopback-only origin validator for `<T3CODE_HOME>/userdata/server-runtime.json`
 * (SSRF guard). Rejects non-loopback hosts, embedded credentials, non-root
 * paths/queries/fragments, invalid ports, and mismatches against `expectedPort`.
 */
export function isLoopbackT3Origin(
  raw: string,
  expectedPort?: number,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (u.pathname !== "/" || u.search !== "" || u.hash !== "") return null;
  if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null;
  const effectivePort = u.port
    ? Number(u.port)
    : u.protocol === "https:"
      ? 443
      : 80;
  if (
    !Number.isSafeInteger(effectivePort) ||
    effectivePort < 1 ||
    effectivePort > 65535
  ) {
    return null;
  }
  if (expectedPort !== undefined && effectivePort !== expectedPort) {
    return null;
  }
  return u.origin;
}

const MAX_PID_START_SKEW_SEC = 60;
const PROC_TIMEOUT_MS = 1500;
const LISTEN_LOOPBACK_OR_ANY_HOSTS = new Set([
  "127.0.0.1",
  "0.0.0.0",
  "[::1]",
  "[::]",
  "[0:0:0:0:0:0:0:1]",
  "[0:0:0:0:0:0:0:0]",
]);

function canonicalT3Path(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function splitHostPort(
  endpoint: string,
): { host: string; port: number } | null {
  const idx = endpoint.lastIndexOf(":");
  if (idx <= 0) return null;
  const host = endpoint.slice(0, idx).toLowerCase();
  const port = Number(endpoint.slice(idx + 1));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/**
 * Checks whether `pid` is actively listening on loopback (or wildcard) TCP `port`.
 * Returns `true` when verified, `false` when the process is not listening on `port`,
 * and `null` when the OS probe failed.
 */
export function defaultIsListeningOnPort(
  pid: number,
  port: number,
  platform: NodeJS.Platform = process.platform,
): boolean | null {
  if (platform === "linux") {
    const inodes = new Set<string>();
    try {
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        try {
          const m = /^socket:\[(\d+)\]$/.exec(
            readlinkSync(`/proc/${pid}/fd/${fd}`),
          );
          if (m?.[1]) inodes.add(m[1]);
        } catch {
          // fd closed concurrently
        }
      }
    } catch {
      return null;
    }
    const rows = [];
    let readAny = false;
    for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      try {
        rows.push(...parseProcNetTcp(readFileSync(table, "utf8")));
        readAny = true;
      } catch {
        // tcp6 may be absent on IPv4-only kernels
      }
    }
    if (!readAny) return null;
    for (const r of rows) {
      if (r.state !== "0A" || !inodes.has(r.inode)) continue;
      const parsed = splitHostPort(r.local);
      if (
        parsed &&
        parsed.port === port &&
        LISTEN_LOOPBACK_OR_ANY_HOSTS.has(parsed.host)
      ) {
        return true;
      }
    }
    return false;
  }

  const r = spawnSync(
    systemTool("lsof"),
    ["-nP", "-a", "-p", String(pid), `-iTCP:${port}`, "-sTCP:LISTEN", "-Fn"],
    {
      encoding: "utf8",
      timeout: PROC_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (r.error !== undefined || r.signal !== null) return null;
  if (r.status === 0) {
    return parseLsofNames(r.stdout ?? "").some((n) => {
      const parsed = splitHostPort(n);
      if (!parsed || parsed.port !== port) return false;
      return (
        parsed.host === "*" ||
        parsed.host === "localhost" ||
        LISTEN_LOOPBACK_OR_ANY_HOSTS.has(parsed.host)
      );
    });
  }
  if (r.status === 1 && !(r.stdout ?? "").trim() && !(r.stderr ?? "").trim()) {
    return false;
  }
  return null;
}

const READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NONBLOCK ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

/**
 * Inspects `<T3CODE_HOME>/userdata/server-runtime.json` with strict symlink,
 * ownership, schema, port, loopback-only origin, and PID liveness checks.
 */
export function inspectT3CodeRuntime(
  t3Home: string = t3codeHome(),
  deps: T3CodeLivenessDeps = {},
): T3CodeRuntimeInspect {
  const userdataDir = join(t3Home, "userdata");
  const runtimeFile = join(userdataDir, "server-runtime.json");
  const expectedUid = deps.uid ?? process.getuid?.();

  // Check userdata directory first: reject symlinks or non-directories.
  try {
    const dirStat = lstatSync(userdataDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        state: "invalid",
        reason: "T3 Code userdata directory is a symlink or not a directory",
        path: runtimeFile,
      };
    }
    if (expectedUid !== undefined && dirStat.uid !== expectedUid) {
      return {
        state: "invalid",
        reason: "T3 Code userdata directory is not owned by the current user",
        path: runtimeFile,
      };
    }
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "none", path: runtimeFile }
      : {
          state: "invalid",
          reason: "T3 Code userdata directory could not be read",
          path: runtimeFile,
        };
  }

  let text: string;
  let fd: number;
  try {
    fd = openSync(runtimeFile, READ_FLAGS);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { state: "none", path: runtimeFile };
    if (code === "ELOOP") {
      return {
        state: "invalid",
        reason: "server-runtime.json must not be a symlink",
        path: runtimeFile,
      };
    }
    return {
      state: "invalid",
      reason: "server-runtime.json could not be opened",
      path: runtimeFile,
    };
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return {
        state: "invalid",
        reason: "server-runtime.json is not a regular file",
        path: runtimeFile,
      };
    }
    if (expectedUid !== undefined && st.uid !== expectedUid) {
      return {
        state: "invalid",
        reason: "server-runtime.json is not owned by the current user",
        path: runtimeFile,
      };
    }
    if (st.size > 64 * 1024) {
      return {
        state: "invalid",
        reason: "server-runtime.json is unexpectedly large",
        path: runtimeFile,
      };
    }
    text = readFileSync(fd, "utf8");
  } catch {
    return {
      state: "invalid",
      reason: "server-runtime.json could not be read",
      path: runtimeFile,
    };
  } finally {
    closeSync(fd);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {
      state: "invalid",
      reason: "server-runtime.json is not valid JSON",
      path: runtimeFile,
    };
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      state: "invalid",
      reason: "server-runtime.json must be a JSON object",
      path: runtimeFile,
    };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    return {
      state: "invalid",
      reason: `unsupported server-runtime.json version (${String(obj.version)})`,
      path: runtimeFile,
    };
  }
  const pid = obj.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) {
    return {
      state: "invalid",
      reason: "server-runtime.json has an invalid pid",
      path: runtimeFile,
    };
  }
  const port = obj.port;
  if (
    typeof port !== "number" ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return {
      state: "invalid",
      reason: "server-runtime.json has an invalid port",
      path: runtimeFile,
    };
  }
  const origin =
    typeof obj.origin === "string"
      ? isLoopbackT3Origin(obj.origin, port)
      : null;
  if (!origin) {
    return {
      state: "invalid",
      reason:
        "server-runtime.json origin must be a loopback http(s) origin matching port",
      path: runtimeFile,
    };
  }
  const startedAt =
    typeof obj.startedAt === "string" && obj.startedAt.trim() !== ""
      ? obj.startedAt.trim()
      : typeof obj.startedAt === "number" &&
          Number.isFinite(obj.startedAt) &&
          obj.startedAt > 0
        ? new Date(obj.startedAt).toISOString()
        : null;
  const startedAtMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  if (!startedAt || !Number.isFinite(startedAtMs) || startedAtMs <= 0) {
    return {
      state: "invalid",
      reason: "server-runtime.json is missing a valid startedAt timestamp",
      path: runtimeFile,
    };
  }

  const runtime: T3CodeServerRuntime = {
    version: 1,
    pid,
    port,
    origin,
    mcpUrl: `${origin}/mcp`,
    startedAt,
  };
  const alive = (deps.isRunning ?? isRunning)(pid);
  if (!alive) {
    return { state: "dead_pid", runtime, path: runtimeFile };
  }
  if (expectedUid !== undefined) {
    const pUid = (
      deps.procUid ??
      ((p: number) => defaultFreehandProcUid(p, { platform: deps.platform }))
    )(pid);
    if (pUid !== null && !freehandUidMatches(pUid, expectedUid)) {
      return {
        state: "invalid",
        reason: `T3 Code server process ${pid} is not owned by the current user`,
        path: runtimeFile,
      };
    }
  }
  const pStart = (deps.procStart ?? procStartOf)(pid);
  const startSec = lstartEpoch(pStart);
  if (
    startSec !== null &&
    startSec > startedAtMs / 1000 + MAX_PID_START_SKEW_SEC
  ) {
    return {
      state: "invalid",
      reason: `T3 Code server process ${pid} started after server-runtime.json startedAt`,
      path: runtimeFile,
    };
  }
  const listening = (
    deps.isListeningOnPort ??
    ((p: number, pt: number) => defaultIsListeningOnPort(p, pt, deps.platform))
  )(pid, port);
  if (listening !== true) {
    return {
      state: "invalid",
      reason:
        listening === false
          ? `T3 Code server process ${pid} is not listening on port ${port}`
          : `could not verify that T3 Code server process ${pid} is listening on port ${port}`,
      path: runtimeFile,
    };
  }
  return { state: "ok", runtime, path: runtimeFile };
}

/**
 * Returns the live, validated T3 Code server runtime, or `null` when missing,
 * invalid, non-loopback, symlinked, or pointing to a dead PID.
 */
export function readT3CodeRuntime(
  t3Home: string = t3codeHome(),
  deps: T3CodeLivenessDeps = {},
): T3CodeServerRuntime | null {
  const inspected = inspectT3CodeRuntime(t3Home, deps);
  return inspected.state === "ok" ? inspected.runtime : null;
}

const isSafeTokenString = (raw: unknown): raw is string =>
  typeof raw === "string" &&
  raw.length > 0 &&
  raw.length <= 4096 &&
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting header/control injection
  !/[\u0000-\u001f\u007f\r\n]/.test(raw);

/**
 * Inspects `<busHome>/t3code-token.json`, refusing symlinks, foreign owners,
 * and non-`0600` permissions on POSIX. Never exposes the token in reason text.
 */
export function inspectT3CodeToken(
  busHome: string,
  opts: { uid?: number; platform?: NodeJS.Platform } = {},
): T3CodeTokenInspect {
  const file = t3codeTokenPath(busHome);
  const expectedUid = opts.uid ?? process.getuid?.();
  const platform = opts.platform ?? process.platform;

  let fd: number;
  try {
    fd = openSync(file, READ_FLAGS);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { state: "none", path: file };
    if (code === "ELOOP") {
      return {
        state: "invalid",
        path: file,
        reason: "t3code-token.json must not be a symlink",
      };
    }
    return {
      state: "invalid",
      path: file,
      reason: "t3code-token.json could not be opened",
    };
  }

  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return {
        state: "invalid",
        path: file,
        reason: "t3code-token.json is not a regular file",
      };
    }
    if (expectedUid !== undefined && st.uid !== expectedUid) {
      return {
        state: "invalid",
        path: file,
        reason: "t3code-token.json is not owned by the current user",
      };
    }
    if (platform !== "win32" && (st.mode & 0o777) !== 0o600) {
      return {
        state: "open",
        path: file,
        reason: "t3code-token.json must have mode 0600 (run chmod 600)",
      };
    }
    text = readFileSync(fd, "utf8");
  } catch {
    return {
      state: "invalid",
      path: file,
      reason: "t3code-token.json could not be read",
    };
  } finally {
    closeSync(fd);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {
      state: "invalid",
      path: file,
      reason: "t3code-token.json is not valid JSON",
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      state: "invalid",
      path: file,
      reason: "t3code-token.json must be a JSON object",
    };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || !isSafeTokenString(obj.token)) {
    return {
      state: "invalid",
      path: file,
      reason: "t3code-token.json has an invalid token schema",
    };
  }
  const source =
    obj.source === "cli" || obj.source === "oauth" ? obj.source : "cli";
  const issuedAt =
    typeof obj.issued_at === "string" && obj.issued_at.trim() !== ""
      ? obj.issued_at
      : new Date(0).toISOString();
  let origin: string | undefined;
  if (obj.origin !== undefined) {
    const parsedOrigin =
      typeof obj.origin === "string" ? isLoopbackT3Origin(obj.origin) : null;
    if (!parsedOrigin) {
      return {
        state: "invalid",
        path: file,
        reason: "t3code-token.json has a non-loopback or invalid origin",
      };
    }
    origin = parsedOrigin;
  }
  let t3HomeBound: string | undefined;
  if (obj.t3_home !== undefined) {
    if (
      typeof obj.t3_home !== "string" ||
      !obj.t3_home.trim() ||
      obj.t3_home.includes("\0") ||
      !isAbsolute(obj.t3_home.trim())
    ) {
      return {
        state: "invalid",
        path: file,
        reason: "t3code-token.json has an invalid t3_home path",
      };
    }
    t3HomeBound = obj.t3_home.trim();
  }
  const label =
    typeof obj.label === "string" && obj.label.trim() !== ""
      ? obj.label.trim().slice(0, 128)
      : undefined;

  return {
    state: "ok",
    path: file,
    record: {
      v: 1,
      token: obj.token,
      ...(origin ? { origin } : {}),
      ...(t3HomeBound ? { t3_home: t3HomeBound } : {}),
      ...(label ? { label } : {}),
      issued_at: issuedAt,
      source,
    },
  };
}

/**
 * Verifies that a stored T3 Code bearer token is explicitly bound to the target
 * verified runtime origin and/or T3 Code instance home before sending the bearer
 * header. Rejects unbound tokens as well as origin or instance mismatches.
 */
export function verifyT3CodeTokenForRuntime(
  record: T3CodeTokenRecord,
  runtime: Pick<T3CodeServerRuntime, "origin" | "port">,
  t3Home?: string,
): { ok: true } | { ok: false; reason: string } {
  const safeRuntimeOrigin = isLoopbackT3Origin(runtime.origin, runtime.port);
  if (!safeRuntimeOrigin) {
    return { ok: false, reason: "Refusing non-loopback T3 Code origin" };
  }
  if (record.origin === undefined && record.t3_home === undefined) {
    return {
      ok: false,
      reason:
        "t3code-token.json is not bound to a verified T3 Code origin or instance; run 'oa-bus install'",
    };
  }
  if (record.origin !== undefined) {
    const safeTokenOrigin = isLoopbackT3Origin(record.origin, runtime.port);
    if (!safeTokenOrigin || safeTokenOrigin !== safeRuntimeOrigin) {
      return {
        ok: false,
        reason:
          "t3code-token.json origin does not match running T3 Code server; run 'oa-bus install'",
      };
    }
  }
  if (record.t3_home !== undefined && t3Home !== undefined) {
    if (canonicalT3Path(record.t3_home) !== canonicalT3Path(t3Home)) {
      return {
        ok: false,
        reason:
          "t3code-token.json instance home does not match T3CODE_HOME; run 'oa-bus install'",
      };
    }
  }
  return { ok: true };
}

/** Returns the validated `0600` T3 Code bearer token string, or `null`. */
export function readT3CodeToken(busHome: string): string | null {
  const inspected = inspectT3CodeToken(busHome);
  return inspected.state === "ok" ? inspected.record.token : null;
}

/**
 * Atomically writes `<busHome>/t3code-token.json` with mode `0600`, refusing
 * to overwrite a symlink target.
 */
export function writeT3CodeToken(
  busHome: string,
  input: {
    token: string;
    origin?: string;
    t3Home?: string;
    label?: string;
    source: "cli" | "oauth";
    issuedAt?: string;
  },
): string {
  const trimmed = input.token.trim();
  if (!isSafeTokenString(trimmed)) {
    throw new Error("T3 Code token is empty or contains invalid characters");
  }
  mkdirSync(busHome, { recursive: true, mode: 0o700 });
  const dest = t3codeTokenPath(busHome);
  try {
    const st = lstatSync(dest);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file: ${dest}`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }

  let origin: string | undefined;
  if (input.origin !== undefined) {
    const safeOrigin = isLoopbackT3Origin(input.origin);
    if (!safeOrigin) {
      throw new Error("T3 Code token origin must be a valid loopback origin");
    }
    origin = safeOrigin;
  }
  const t3HomeBound =
    input.t3Home !== undefined ? canonicalT3Path(input.t3Home) : undefined;
  const payload: T3CodeTokenRecord = {
    v: 1,
    token: trimmed,
    ...(origin ? { origin } : {}),
    ...(t3HomeBound ? { t3_home: t3HomeBound } : {}),
    ...(input.label ? { label: input.label.slice(0, 128) } : {}),
    issued_at: input.issuedAt ?? new Date().toISOString(),
    source: input.source,
  };
  const tmp = join(
    busHome,
    `.${T3CODE_TOKEN_FILE}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const flags =
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_WRONLY |
    (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(tmp, flags, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(payload, null, 2)}\n`, undefined, "utf8");
  } catch (e) {
    closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  closeSync(fd);
  try {
    renameSync(tmp, dest);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  return dest;
}

/** Removes `<busHome>/t3code-token.json` if present (never follows symlinks). */
export function removeT3CodeToken(busHome: string): boolean {
  const file = t3codeTokenPath(busHome);
  try {
    lstatSync(file);
    unlinkSync(file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

type JsonRpcMsg = { id?: unknown; result?: unknown; error?: unknown };

function parseMcpRpcResponse(
  text: string,
  isSse: boolean,
): JsonRpcMsg | undefined {
  if (!isSse) return JSON.parse(text) as JsonRpcMsg;
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const m = JSON.parse(data) as JsonRpcMsg;
      if (m.id === 1 && (m.result !== undefined || m.error !== undefined)) {
        return m;
      }
    } catch {}
  }
  return undefined;
}

function extractMcpToolPayload(result: Record<string, unknown>): {
  data: unknown;
  rawText?: string;
} {
  let rawText: string | undefined;
  if (Array.isArray(result.content)) {
    const textItem = result.content.find(
      (item): item is { type: string; text: string } =>
        Boolean(
          item &&
            typeof item === "object" &&
            (item as { type?: unknown }).type === "text" &&
            typeof (item as { text?: unknown }).text === "string",
        ),
    );
    if (textItem) rawText = textItem.text;
  }
  if (result.structuredContent !== undefined) {
    return { data: result.structuredContent, ...(rawText ? { rawText } : {}) };
  }
  if (rawText !== undefined) {
    try {
      return { data: JSON.parse(rawText), rawText };
    } catch {
      return { data: rawText, rawText };
    }
  }
  return { data: result };
}

const defaultFetch: T3CodeFetch = async (url, init) => {
  const res = await fetch(url, init);
  return {
    ok: res.ok,
    status: res.status,
    type: res.type,
    headers: res.headers,
    text: () => res.text(),
  };
};

/**
 * Invokes a local T3 Code MCP tool at `${origin}/mcp` over Streamable HTTP
 * JSON-RPC. Re-enforces loopback-only origin validation and `redirect: "manual"`.
 */
export async function callT3CodeMcpTool(opts: {
  origin: string;
  port?: number;
  expectedOrigin?: string;
  token: string;
  name: string;
  arguments: Record<string, unknown>;
  timeoutMs?: number;
  fetch?: T3CodeFetch;
}): Promise<T3CodeMcpResult> {
  const safeOrigin = isLoopbackT3Origin(opts.origin, opts.port);
  if (!safeOrigin) {
    return {
      ok: false,
      kind: "invalid_origin",
      message: "Refusing non-loopback T3 Code origin",
    };
  }
  if (opts.expectedOrigin !== undefined) {
    const safeExpected = isLoopbackT3Origin(opts.expectedOrigin, opts.port);
    if (!safeExpected || safeOrigin !== safeExpected) {
      return {
        ok: false,
        kind: "invalid_origin",
        message: "Refusing T3 Code origin mismatch",
      };
    }
  }
  if (!isSafeTokenString(opts.token)) {
    return {
      ok: false,
      kind: "unauthorized",
      message: "Missing or invalid T3 Code bearer token",
    };
  }
  const httpFetch = opts.fetch ?? defaultFetch;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    opts.timeoutMs ?? T3CODE_READ_TIMEOUT_MS,
  );
  timer.unref();

  try {
    const res = await httpFetch(`${safeOrigin}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: opts.name,
          arguments: opts.arguments,
        },
      }),
      redirect: "manual",
      signal: controller.signal,
    });

    if (
      res.type === "opaqueredirect" ||
      (res.status >= 300 && res.status < 400)
    ) {
      return {
        ok: false,
        kind: "redirect",
        status: res.status,
        message: `Refusing HTTP ${res.status} redirect from T3 Code MCP endpoint`,
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        kind: "unauthorized",
        status: res.status,
        message: `T3 Code MCP rejected bearer token (HTTP ${res.status})`,
      };
    }
    if (res.status === 404) {
      return {
        ok: false,
        kind: "not_found",
        status: res.status,
        message: "T3 Code MCP endpoint or thread not found (HTTP 404)",
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        kind: "http_error",
        status: res.status,
        message: `T3 Code MCP returned HTTP ${res.status}`,
      };
    }

    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > MAX_MCP_RESPONSE_BYTES) {
      return {
        ok: false,
        kind: "bad_response",
        message: "T3 Code MCP response exceeded size limit",
      };
    }
    const isSse = (res.headers.get("content-type") ?? "").includes(
      "text/event-stream",
    );
    let msg: JsonRpcMsg | undefined;
    try {
      msg = parseMcpRpcResponse(text, isSse);
    } catch {
      return {
        ok: false,
        kind: "bad_response",
        message: "T3 Code MCP response was not valid JSON-RPC",
      };
    }
    if (!msg) {
      return {
        ok: false,
        kind: "bad_response",
        message: "T3 Code MCP response contained no JSON-RPC payload",
      };
    }
    if (msg.error !== undefined) {
      const errObj =
        msg.error && typeof msg.error === "object"
          ? (msg.error as { code?: unknown; message?: unknown })
          : {};
      const rpcCode =
        typeof errObj.code === "number" && Number.isSafeInteger(errObj.code)
          ? errObj.code
          : undefined;
      const rawErrMsg =
        typeof errObj.message === "string" ? errObj.message : "";
      const rpcSuffix = rpcCode !== undefined ? ` (RPC ${rpcCode})` : "";
      if (/unauthorized|forbidden|invalid token|revoked/i.test(rawErrMsg)) {
        return {
          ok: false,
          kind: "unauthorized",
          status: res.status,
          ...(rpcCode !== undefined ? { rpcCode } : {}),
          message: `T3 Code MCP unauthorized${rpcSuffix}`,
        };
      }
      if (/not\s*found|unknown thread|no such thread/i.test(rawErrMsg)) {
        return {
          ok: false,
          kind: "not_found",
          status: res.status,
          ...(rpcCode !== undefined ? { rpcCode } : {}),
          message: `T3 Code MCP thread not found${rpcSuffix}`,
        };
      }
      return {
        ok: false,
        kind: "rpc_error",
        status: res.status,
        ...(rpcCode !== undefined ? { rpcCode } : {}),
        message: `T3 Code MCP JSON-RPC error${rpcSuffix}`,
      };
    }
    if (
      !msg.result ||
      typeof msg.result !== "object" ||
      Array.isArray(msg.result)
    ) {
      return {
        ok: false,
        kind: "bad_response",
        status: res.status,
        message: "T3 Code MCP result was not an object",
      };
    }
    const result = msg.result as Record<string, unknown>;
    const payload = extractMcpToolPayload(result);
    if (result.isError === true) {
      const rawErrText =
        payload.rawText ??
        (typeof payload.data === "string" ? payload.data : "");
      if (/unauthorized|forbidden|invalid token|revoked/i.test(rawErrText)) {
        return {
          ok: false,
          kind: "unauthorized",
          status: res.status,
          message: "T3 Code MCP tool rejected bearer token",
        };
      }
      if (/not\s*found|unknown thread|no such thread/i.test(rawErrText)) {
        return {
          ok: false,
          kind: "not_found",
          status: res.status,
          message: "T3 Code MCP tool reported thread not found",
        };
      }
      return {
        ok: false,
        kind: "tool_error",
        status: res.status,
        message: "T3 Code MCP tool returned an error",
      };
    }
    return {
      ok: true,
      data: payload.data,
      ...(payload.rawText !== undefined ? { rawText: payload.rawText } : {}),
    };
  } catch (e) {
    if (controller.signal.aborted) {
      return {
        ok: false,
        kind: "timeout",
        message: `T3 Code MCP tool ${opts.name} timed out`,
      };
    }
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    const safeCode =
      typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code)
        ? ` (${code})`
        : "";
    return {
      ok: false,
      kind: "network",
      message: `T3 Code MCP network error${safeCode}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

/**
 * Extracts normalized thread fields from a `t3_thread_read` / `t3_thread_list`
 * payload. Always requires an explicit `threadId` or `id` in the payload —
 * never substitutes a caller-requested fallback ID.
 */
export function extractT3CodeThreadInfo(raw: unknown): T3CodeThreadInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  const obj =
    root.thread &&
    typeof root.thread === "object" &&
    !Array.isArray(root.thread)
      ? (root.thread as Record<string, unknown>)
      : root;
  const rawId = str(obj.threadId) ?? str(obj.id);
  const threadId = rawId ? parseT3CodeThreadId(rawId) : null;
  if (!threadId) return null;

  const title = str(obj.title) ?? str(obj.name);
  const rawCwd =
    str(obj.worktreePath) ??
    str(obj.cwd) ??
    str(obj.workspacePath) ??
    str(obj.projectPath);
  const cwd = rawCwd && isAbsolute(rawCwd) ? rawCwd : undefined;
  const provider =
    str(obj.provider) ??
    str(obj.runtime) ??
    (obj.modelSelection &&
    typeof obj.modelSelection === "object" &&
    !Array.isArray(obj.modelSelection)
      ? str((obj.modelSelection as Record<string, unknown>).provider)
      : undefined);
  const status = str(obj.status) ?? str(obj.state);

  return {
    threadId,
    ...(title ? { title } : {}),
    ...(cwd ? { cwd } : {}),
    ...(provider ? { provider } : {}),
    ...(status ? { status } : {}),
  };
}

/** Calls `t3_thread_read({ threadId })` on the local T3 Code MCP server. */
export async function readT3CodeThread(opts: {
  runtime: Pick<T3CodeServerRuntime, "origin" | "port">;
  expectedOrigin?: string;
  token: string;
  threadId: string;
  timeoutMs?: number;
  fetch?: T3CodeFetch;
}): Promise<
  | { ok: true; thread: T3CodeThreadInfo }
  | {
      ok: false;
      kind: Extract<T3CodeMcpResult, { ok: false }>["kind"];
      status?: number;
      rpcCode?: number;
      message: string;
    }
> {
  const parsedId = parseT3CodeThreadId(opts.threadId);
  if (!parsedId) {
    return {
      ok: false,
      kind: "tool_error",
      message: "Invalid T3 Code thread id",
    };
  }
  const res = await callT3CodeMcpTool({
    origin: opts.runtime.origin,
    port: opts.runtime.port,
    expectedOrigin: opts.expectedOrigin,
    token: opts.token,
    name: "t3_thread_read",
    arguments: { threadId: parsedId },
    timeoutMs: opts.timeoutMs ?? T3CODE_READ_TIMEOUT_MS,
    fetch: opts.fetch,
  });
  if (!res.ok) return res;
  const thread = extractT3CodeThreadInfo(res.data);
  if (!thread || thread.threadId !== parsedId) {
    return {
      ok: false,
      kind: "not_found",
      message: "t3_thread_read did not return a matching thread",
    };
  }
  return { ok: true, thread };
}

/** Calls `t3_thread_list({})` on the local T3 Code MCP server. */
export async function listT3CodeThreads(opts: {
  runtime: Pick<T3CodeServerRuntime, "origin" | "port">;
  expectedOrigin?: string;
  token: string;
  timeoutMs?: number;
  fetch?: T3CodeFetch;
}): Promise<
  | { ok: true; threads: T3CodeThreadInfo[] }
  | {
      ok: false;
      kind: Extract<T3CodeMcpResult, { ok: false }>["kind"];
      status?: number;
      rpcCode?: number;
      message: string;
    }
> {
  const res = await callT3CodeMcpTool({
    origin: opts.runtime.origin,
    port: opts.runtime.port,
    expectedOrigin: opts.expectedOrigin,
    token: opts.token,
    name: "t3_thread_list",
    arguments: {},
    timeoutMs: opts.timeoutMs ?? T3CODE_READ_TIMEOUT_MS,
    fetch: opts.fetch,
  });
  if (!res.ok) return res;
  const items = Array.isArray(res.data)
    ? res.data
    : res.data &&
        typeof res.data === "object" &&
        Array.isArray((res.data as { threads?: unknown }).threads)
      ? (res.data as { threads: unknown[] }).threads
      : [];
  const threads: T3CodeThreadInfo[] = [];
  for (const item of items) {
    const info = extractT3CodeThreadInfo(item);
    if (info) threads.push(info);
  }
  return { ok: true, threads };
}

/** Extracts a normalized T3 Code project record from a `t3_project_list` entry. */
export function extractT3CodeProjectInfo(
  raw: unknown,
): T3CodeProjectInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  const obj =
    root.project &&
    typeof root.project === "object" &&
    !Array.isArray(root.project)
      ? (root.project as Record<string, unknown>)
      : root;
  const projectId = str(obj.projectId) ?? str(obj.id);
  if (!projectId) return null;
  const rawCwd =
    str(obj.workspaceRoot) ??
    str(obj.cwd) ??
    str(obj.path) ??
    str(obj.rootPath) ??
    str(obj.projectPath);
  const cwd = rawCwd && isAbsolute(rawCwd) ? rawCwd : undefined;
  const name = str(obj.name) ?? str(obj.title);
  return {
    projectId,
    ...(cwd ? { cwd } : {}),
    ...(name ? { name } : {}),
  };
}

/** Calls `t3_project_list({})` on the local T3 Code MCP server. */
export async function listT3CodeProjects(opts: {
  runtime: Pick<T3CodeServerRuntime, "origin" | "port">;
  expectedOrigin?: string;
  token: string;
  timeoutMs?: number;
  fetch?: T3CodeFetch;
}): Promise<
  | { ok: true; projects: T3CodeProjectInfo[] }
  | {
      ok: false;
      kind: Extract<T3CodeMcpResult, { ok: false }>["kind"];
      status?: number;
      rpcCode?: number;
      message: string;
    }
> {
  const res = await callT3CodeMcpTool({
    origin: opts.runtime.origin,
    port: opts.runtime.port,
    expectedOrigin: opts.expectedOrigin,
    token: opts.token,
    name: "t3_project_list",
    arguments: {},
    timeoutMs: opts.timeoutMs ?? T3CODE_READ_TIMEOUT_MS,
    fetch: opts.fetch,
  });
  if (!res.ok) return res;
  const items = Array.isArray(res.data)
    ? res.data
    : res.data &&
        typeof res.data === "object" &&
        Array.isArray((res.data as { projects?: unknown }).projects)
      ? (res.data as { projects: unknown[] }).projects
      : [];
  const projects: T3CodeProjectInfo[] = [];
  for (const item of items) {
    const info = extractT3CodeProjectInfo(item);
    if (info) projects.push(info);
  }
  return { ok: true, projects };
}

/**
 * Matches a working directory `cwd` against T3 Code projects (exact canonical
 * match first, then longest matching ancestor workspace root).
 */
export function resolveT3CodeProjectId(
  projects: readonly T3CodeProjectInfo[],
  cwd: string,
): string | null {
  const target = canonicalT3Path(cwd);
  let bestId: string | null = null;
  let bestLen = -1;
  for (const p of projects) {
    if (!p.cwd) continue;
    const root = canonicalT3Path(p.cwd);
    if (root === target) return p.projectId;
    const rel = relative(root, target);
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
      if (root.length > bestLen) {
        bestLen = root.length;
        bestId = p.projectId;
      }
    }
  }
  return bestId;
}

/**
 * Calls `t3_thread_launch(...)` on the local T3 Code MCP server (`oa-bus start --app t3code`).
 * Resolves `projectId` via `t3_project_list` for `cwd`, falling back to `"scratch"` when no
 * project matches — never sends raw `cwd` to `t3_thread_launch`.
 */
export async function launchT3CodeThread(opts: {
  runtime: Pick<T3CodeServerRuntime, "origin" | "port">;
  expectedOrigin?: string;
  token: string;
  cwd: string;
  projectId?: string;
  title: string;
  message: string;
  timeoutMs?: number;
  fetch?: T3CodeFetch;
}): Promise<
  | {
      ok: true;
      projectId: string;
      threadId?: string;
      title?: string;
      cwd?: string;
    }
  | {
      ok: false;
      kind: Extract<T3CodeMcpResult, { ok: false }>["kind"];
      status?: number;
      rpcCode?: number;
      message: string;
    }
> {
  let projectId = opts.projectId?.trim() || undefined;
  if (!projectId) {
    const listed = await listT3CodeProjects({
      runtime: opts.runtime,
      expectedOrigin: opts.expectedOrigin,
      token: opts.token,
      timeoutMs: opts.timeoutMs ?? T3CODE_READ_TIMEOUT_MS,
      fetch: opts.fetch,
    });
    if (!listed.ok) {
      if (
        listed.kind === "unauthorized" ||
        listed.kind === "invalid_origin" ||
        listed.kind === "redirect" ||
        listed.kind === "timeout" ||
        listed.kind === "network"
      ) {
        return listed;
      }
      projectId = "scratch";
    } else {
      projectId =
        resolveT3CodeProjectId(listed.projects, opts.cwd) ?? "scratch";
    }
  }

  const res = await callT3CodeMcpTool({
    origin: opts.runtime.origin,
    port: opts.runtime.port,
    expectedOrigin: opts.expectedOrigin,
    token: opts.token,
    name: "t3_thread_launch",
    arguments: {
      projectId,
      title: opts.title,
      message: opts.message,
    },
    timeoutMs: opts.timeoutMs ?? T3CODE_LAUNCH_TIMEOUT_MS,
    fetch: opts.fetch,
  });
  if (!res.ok) return res;
  const info = extractT3CodeThreadInfo(res.data);
  return {
    ok: true,
    projectId,
    ...(info?.threadId ? { threadId: info.threadId } : {}),
    ...(info?.title ? { title: info.title } : {}),
    ...(info?.cwd ? { cwd: info.cwd } : {}),
  };
}
