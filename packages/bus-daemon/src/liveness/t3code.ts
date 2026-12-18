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
import { parseProcNetTcp } from "../presence/attached.ts";
import { lstartEpoch } from "../presence/opencode.ts";
import { isRunning } from "./claude.ts";
import {
  defaultFreehandCurrentUid,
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

/** Maximum bytes accepted from a single T3 Code MCP HTTP response body. */
export const MAX_MCP_RESPONSE_BYTES = 4 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export type T3CodeListenFamilies = {
  ipv4: boolean;
  ipv6: boolean;
  /** True when another process (not the T3 server PID) is listening on loopback/wildcard IPv4 on the same port. */
  otherIpv4?: boolean;
  /** True when another process (not the T3 server PID) is listening on loopback/wildcard IPv6 on the same port. */
  otherIpv6?: boolean;
};

export type T3CodeServerRuntime = {
  version: 1;
  pid: number;
  port: number;
  origin: string;
  /**
   * Verified literal loopback origin matching the server PID's listening IP
   * family (`http://127.0.0.1:<port>` or `http://[::1]:<port>` when `origin`
   * uses `http://localhost`, otherwise identical to `origin`).
   */
  connectOrigin?: string;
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
  /**
   * #4299: the access T3 granted at sign-in (`read-only` or a runtime mode),
   * when known: from the token's signed claims, or the OAuth `scope` for an
   * opaque token.
   */
  access?: T3CodeAccess;
};

/** What a T3 Code MCP token may do: read only, or send up to a runtime mode. */
export type T3CodeAccess =
  | "read-only"
  | "approval-required"
  | "auto-accept-edits"
  | "auto"
  | "full-access";

const T3CODE_ACCESS_LEVELS: readonly string[] = [
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

export const isT3CodeAccess = (v: unknown): v is T3CodeAccess =>
  typeof v === "string" && T3CODE_ACCESS_LEVELS.includes(v);

export type T3CodeTokenInspect =
  | { state: "ok"; record: T3CodeTokenRecord; path: string }
  | { state: "none"; path: string }
  | { state: "open"; path: string; reason: string }
  | { state: "invalid"; path: string; reason: string };

export type T3CodeThreadInfo = {
  threadId: string;
  title?: string;
  /** The thread's own worktree (`worktreePath`); absent for a project-root thread. */
  cwd?: string;
  /** The T3 project the thread belongs to; a project-root thread runs in its `workspaceRoot`. */
  projectId?: string;
  /** T3 marks a title a person (or a naming launch) set, not a generated one. */
  titleRenamed?: boolean;
  /** The thread's runtime mode (`approval-required` … `full-access`), when T3 names one. */
  runtimeMode?: string;
  provider?: string;
  status?: string;
};

export type T3CodeTokenEnvelope =
  | {
      kind: "session";
      /** Exact (untrimmed) `sub` claim from the T3 session envelope. */
      sub: string;
      /** Exact `rtc` / `runtimeModeCeiling` claim when present, else `null`. */
      runtimeModeCeiling: string | null;
      /** The signed `scopes` claim when present (T3 grants `orchestration:operate` to all but read-only). */
      scopes: string[] | null;
    }
  | { kind: "opaque" }
  | { kind: "malformed" };

/**
 * T3 Code's runtime modes, least to most access (`RUNTIME_MODE_RANK` in T3).
 * A send to a thread whose mode ranks above the token's ceiling is refused
 * with `runtime_mode_escalation_denied`.
 */
export const T3CODE_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;

/**
 * Whether a thread in `mode` is above `ceiling` (a token ceiling, or
 * `read-only`, which can send to no thread). Null when either is unknown.
 */
export function t3codeModeAboveCeiling(
  mode: string,
  ceiling: string,
): boolean | null {
  const m = (T3CODE_RUNTIME_MODES as readonly string[]).indexOf(mode);
  if (m === -1) return null;
  if (ceiling === "read-only") return true;
  const c = (T3CODE_RUNTIME_MODES as readonly string[]).indexOf(ceiling);
  return c === -1 ? null : m > c;
}

export type T3CodeTokenCeiling =
  | { state: "full"; ceiling: "full-access" }
  | { state: "limited"; ceiling: string; inferredFromCli: boolean }
  | { state: "unknown" };

export type T3CodeFetchResponse = {
  ok: boolean;
  status: number;
  type?: string;
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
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
        | "capability_denied"
        | "runtime_mode_escalation_denied"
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
  /** Verifies that `pid` is actively listening on TCP `port` (and optional `host`). Fail-closed (`true` required). */
  isListeningOnPort?: (
    pid: number,
    port: number,
    host?: string,
  ) => boolean | null;
  /** Returns verified loopback IPv4/IPv6 listening families for `pid` on TCP `port`. */
  listeningFamilies?: (
    pid: number,
    port: number,
  ) => T3CodeListenFamilies | null;
  /** Reads process start time (`ps -o lstart=` in UTC) to reject recycled PIDs newer than `startedAt`. */
  procStart?: (pid: number) => string | null;
  /** Reads process real/effective UID to reject foreign-owned PIDs. */
  procUid?: (pid: number) => FreeHandProcUid | null;
  /** Override current Windows user SID on win32 (defaults to `winCurrentUserSid()`). */
  currentWinSid?: string | null;
  /** Override reading a Windows PID's owner SID via `Win32_Process.GetOwnerSid()`. */
  winProcessOwnerSid?: (pid: number) => string | null;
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
const IPV4_LISTEN_HOSTS = new Set(["127.0.0.1", "0.0.0.0"]);
const IPV6_LISTEN_HOSTS = new Set([
  "[::1]",
  "[::]",
  "[0:0:0:0:0:0:0:1]",
  "[0:0:0:0:0:0:0:0]",
]);
const V4_MAPPED_V6_HOST = /^\[::ffff:(\d+\.\d+\.\d+\.\d+)\]$/i;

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
 * Parses Linux `/proc/net/tcp` and `/proc/net/tcp6` tables for listening
 * sockets on TCP `port`, separating verified IPv4 and IPv6 loopback/wildcard
 * listeners owned by `inodes` from listeners owned by any other process.
 * IPv6 `[::]` sockets only satisfy IPv6 (never IPv4, because `IPV6_V6ONLY`
 * may be enabled).
 *
 * Unreadable tables (`null`) are never treated as empty: a `null` `tcpText`
 * sets `otherIpv4 = true`, and a `null` `tcp6Text` sets `otherIpv6 = true`
 * unless `opts.ipv6Absent` is `true` (`ENOENT` on `/proc/net/tcp6`, meaning
 * IPv6 is disabled in the kernel).
 */
export function parseLinuxListeningFamilies(
  tcpText: string | null,
  tcp6Text: string | null,
  inodes: ReadonlySet<string>,
  port: number,
  opts?: { ipv6Absent?: boolean },
): T3CodeListenFamilies | null {
  if (tcpText === null && tcp6Text === null) return null;
  let ipv4 = false;
  let ipv6 = false;
  let otherIpv4 = tcpText === null;
  let otherIpv6 = tcp6Text === null && !opts?.ipv6Absent;
  if (tcpText !== null) {
    for (const r of parseProcNetTcp(tcpText)) {
      if (r.state !== "0A") continue;
      const parsed = splitHostPort(r.local);
      if (
        parsed &&
        parsed.port === port &&
        IPV4_LISTEN_HOSTS.has(parsed.host)
      ) {
        if (inodes.has(r.inode)) ipv4 = true;
        else otherIpv4 = true;
      }
    }
  }
  if (tcp6Text !== null) {
    for (const r of parseProcNetTcp(tcp6Text)) {
      if (r.state !== "0A") continue;
      const parsed = splitHostPort(r.local);
      if (!parsed || parsed.port !== port) continue;
      if (IPV4_LISTEN_HOSTS.has(parsed.host)) {
        // ::ffff:127.0.0.1 / ::ffff:0.0.0.0 folded to IPv4 by parseProcNetTcp
        if (inodes.has(r.inode)) ipv4 = true;
        else otherIpv4 = true;
      } else if (IPV6_LISTEN_HOSTS.has(parsed.host)) {
        if (inodes.has(r.inode)) ipv6 = true;
        else otherIpv6 = true;
      }
    }
  }
  return {
    ipv4,
    ipv6,
    ...(otherIpv4 ? { otherIpv4: true } : {}),
    ...(otherIpv6 ? { otherIpv6: true } : {}),
  };
}

/**
 * Parses `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fptn` output into verified IPv4
 * and IPv6 loopback/wildcard listener families. When `targetPid` is supplied,
 * listeners belonging to other PIDs are recorded in `otherIpv4`/`otherIpv6`.
 * Wildcard `*` satisfies only its explicit `tIPv4` or `tIPv6` record family.
 */
export function parseLsofListeningFamilies(
  stdout: string,
  port: number,
  targetPid?: number,
): T3CodeListenFamilies {
  let ipv4 = false;
  let ipv6 = false;
  let otherIpv4 = false;
  let otherIpv6 = false;
  let curPid: number | null = null;
  let curType: "IPv4" | "IPv6" | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === "p") {
      const parsedPid = Number(val);
      curPid =
        Number.isSafeInteger(parsedPid) && parsedPid > 0 ? parsedPid : null;
      curType = null;
      continue;
    }
    if (tag === "f") {
      curType = null;
      continue;
    }
    if (tag === "t") {
      curType = val === "IPv4" || val === "IPv6" ? val : null;
      continue;
    }
    if (tag !== "n") continue;
    const parsed = splitHostPort(val);
    if (!parsed || parsed.port !== port) continue;
    const isOwner = targetPid === undefined || curPid === targetPid;
    const mapped = V4_MAPPED_V6_HOST.exec(parsed.host);
    if (mapped?.[1]) {
      if (IPV4_LISTEN_HOSTS.has(mapped[1])) {
        if (isOwner) ipv4 = true;
        else otherIpv4 = true;
      }
      continue;
    }
    if (IPV4_LISTEN_HOSTS.has(parsed.host)) {
      if (isOwner) ipv4 = true;
      else otherIpv4 = true;
    } else if (IPV6_LISTEN_HOSTS.has(parsed.host)) {
      if (isOwner) ipv6 = true;
      else otherIpv6 = true;
    } else if (parsed.host === "*") {
      if (curType === "IPv4") {
        if (isOwner) ipv4 = true;
        else otherIpv4 = true;
      } else if (curType === "IPv6") {
        if (isOwner) ipv6 = true;
        else otherIpv6 = true;
      } else if (!isOwner) {
        otherIpv4 = true;
        otherIpv6 = true;
      }
    }
  }
  return {
    ipv4,
    ipv6,
    ...(otherIpv4 ? { otherIpv4: true } : {}),
    ...(otherIpv6 ? { otherIpv6: true } : {}),
  };
}

/**
 * Matches a validated loopback `origin` against the server PID's verified
 * listening IP families and returns the exact loopback origin to connect to.
 * - Literal `127.0.0.1` / `[::1]` origins require the PID to own that exact
 *   family without a conflicting foreign listener on that family.
 * - `http://localhost` pins to a verified literal IP (`127.0.0.1` or `[::1]`)
 *   owned exclusively by the server PID.
 * - `https://localhost` keeps `https://localhost` for TLS SNI/certificate
 *   verification and accepts single-family (IPv4-only or IPv6-only) or
 *   dual-stack listeners only when no other process owns either loopback
 *   family on that port (rejecting dual-stack split-ownership).
 */
export function matchOriginToListenFamilies(
  origin: string,
  families: T3CodeListenFamilies,
): { ok: true; connectOrigin: string } | { ok: false } {
  const safe = isLoopbackT3Origin(origin);
  if (!safe) return { ok: false };
  const u = new URL(safe);
  const host = u.hostname.toLowerCase();
  const portPart = u.port ? `:${u.port}` : "";
  if (host === "127.0.0.1") {
    return families.ipv4 && !families.otherIpv4
      ? { ok: true, connectOrigin: safe }
      : { ok: false };
  }
  if (host === "[::1]" || host === "::1") {
    return families.ipv6 && !families.otherIpv6
      ? { ok: true, connectOrigin: safe }
      : { ok: false };
  }
  if (host === "localhost") {
    if (u.protocol === "http:") {
      if (families.ipv4 && !families.otherIpv4) {
        return { ok: true, connectOrigin: `http://127.0.0.1${portPart}` };
      }
      if (families.ipv6 && !families.otherIpv6) {
        return { ok: true, connectOrigin: `http://[::1]${portPart}` };
      }
      return { ok: false };
    }
    if (families.otherIpv4 || families.otherIpv6) {
      return { ok: false };
    }
    return families.ipv4 || families.ipv6
      ? { ok: true, connectOrigin: safe }
      : { ok: false };
  }
  return { ok: false };
}

/**
 * Probes the OS for which loopback IP families (IPv4 / IPv6) `pid` is actively
 * listening on TCP `port`, as well as whether any other process is listening
 * on loopback IPv4/IPv6 on the same port. Returns `null` when the OS probe fails.
 */
export function defaultListeningFamilies(
  pid: number,
  port: number,
  platform: NodeJS.Platform = process.platform,
  linuxProc?: {
    readdir?: (path: string) => string[];
    readlink?: (path: string) => string;
    readFile?: (path: string) => string;
  },
): T3CodeListenFamilies | null {
  if (platform === "linux") {
    const ls = linuxProc?.readdir ?? ((p: string) => readdirSync(p));
    const rl = linuxProc?.readlink ?? ((p: string) => readlinkSync(p));
    const rf = linuxProc?.readFile ?? ((p: string) => readFileSync(p, "utf8"));
    const inodes = new Set<string>();
    try {
      for (const fd of ls(`/proc/${pid}/fd`)) {
        try {
          const m = /^socket:\[(\d+)\]$/.exec(rl(`/proc/${pid}/fd/${fd}`));
          if (m?.[1]) inodes.add(m[1]);
        } catch {
          // fd closed concurrently
        }
      }
    } catch {
      return null;
    }
    let tcpText: string | null = null;
    let tcp6Text: string | null = null;
    let ipv6Absent = false;
    try {
      tcpText = rf("/proc/net/tcp");
    } catch {
      // Unreadable /proc/net/tcp: fail closed on IPv4 (otherIpv4 = true).
    }
    try {
      tcp6Text = rf("/proc/net/tcp6");
    } catch (e) {
      // Distinguish ENOENT (IPv6 disabled in kernel) from read errors (EACCES/EIO/etc.).
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        ipv6Absent = true;
      }
    }
    return parseLinuxListeningFamilies(tcpText, tcp6Text, inodes, port, {
      ipv6Absent,
    });
  }

  const r = spawnSync(
    systemTool("lsof"),
    ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fptn"],
    {
      encoding: "utf8",
      timeout: PROC_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (r.error !== undefined || r.signal !== null) return null;
  if (r.status === 0) {
    return parseLsofListeningFamilies(r.stdout ?? "", port, pid);
  }
  if (r.status === 1 && !(r.stdout ?? "").trim() && !(r.stderr ?? "").trim()) {
    return { ipv4: false, ipv6: false };
  }
  return null;
}

/**
 * Checks whether `pid` is actively listening on loopback (or wildcard) TCP
 * `port` for the requested `host` (or either loopback family when `host` is
 * omitted). Returns `true` when verified, `false` when not listening on that
 * address family/port, and `null` when the OS probe failed.
 */
export function defaultIsListeningOnPort(
  pid: number,
  port: number,
  platform: NodeJS.Platform = process.platform,
  host?: string,
): boolean | null {
  const families = defaultListeningFamilies(pid, port, platform);
  if (families === null) return null;
  if (host === undefined) return families.ipv4 || families.ipv6;
  const norm = host.toLowerCase();
  if (norm === "127.0.0.1") return families.ipv4;
  if (norm === "[::1]" || norm === "::1") return families.ipv6;
  if (norm === "localhost") return families.ipv4 || families.ipv6;
  return false;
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
  const platform = deps.platform ?? process.platform;
  const expectedUid =
    platform === "win32" ? undefined : (deps.uid ?? process.getuid?.());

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
  const pStart = (deps.procStart ?? procStartOf)(pid);
  const procExpectedUid =
    deps.uid ??
    defaultFreehandCurrentUid({
      platform,
      currentWinSid: deps.currentWinSid,
    });
  if (platform === "win32") {
    if (procExpectedUid === undefined) {
      return {
        state: "invalid",
        reason: `T3 Code server process ${pid} owner could not be verified`,
        path: runtimeFile,
      };
    }
    const pUid = (
      deps.procUid ??
      ((p: number) =>
        defaultFreehandProcUid(p, {
          platform,
          currentWinSid: deps.currentWinSid,
          winProcessOwnerSid: deps.winProcessOwnerSid,
          procStart: pStart,
        }))
    )(pid);
    if (!freehandUidMatches(pUid, procExpectedUid)) {
      return {
        state: "invalid",
        reason:
          pUid === null
            ? `T3 Code server process ${pid} owner could not be verified`
            : `T3 Code server process ${pid} is not owned by the current user`,
        path: runtimeFile,
      };
    }
  } else if (procExpectedUid !== undefined) {
    const pUid = (
      deps.procUid ??
      ((p: number) =>
        defaultFreehandProcUid(p, { platform, procStart: pStart }))
    )(pid);
    if (pUid !== null && !freehandUidMatches(pUid, procExpectedUid)) {
      return {
        state: "invalid",
        reason: `T3 Code server process ${pid} is not owned by the current user`,
        path: runtimeFile,
      };
    }
  }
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
  const originUrl = new URL(origin);
  const originHost = originUrl.hostname.toLowerCase();
  let connectOrigin = origin;
  if (deps.isListeningOnPort !== undefined) {
    if (originHost === "localhost") {
      const v4 = deps.isListeningOnPort(pid, port, "127.0.0.1");
      const v6 = deps.isListeningOnPort(pid, port, "[::1]");
      if (originUrl.protocol === "http:") {
        const portPart = originUrl.port ? `:${originUrl.port}` : "";
        if (v4 === true) {
          connectOrigin = `http://127.0.0.1${portPart}`;
        } else if (v6 === true) {
          connectOrigin = `http://[::1]${portPart}`;
        } else {
          return {
            state: "invalid",
            reason:
              v4 === false && v6 === false
                ? `T3 Code server process ${pid} is not listening on ${originHost}:${port}`
                : `could not verify that T3 Code server process ${pid} is listening on ${originHost}:${port}`,
            path: runtimeFile,
          };
        }
      } else if (v4 !== true || v6 !== true) {
        return {
          state: "invalid",
          reason:
            v4 === false || v6 === false
              ? `T3 Code server process ${pid} is not listening on ${originHost}:${port}`
              : `could not verify that T3 Code server process ${pid} is listening on ${originHost}:${port}`,
          path: runtimeFile,
        };
      }
    } else {
      const listening = deps.isListeningOnPort(pid, port, originHost);
      if (listening !== true) {
        return {
          state: "invalid",
          reason:
            listening === false
              ? `T3 Code server process ${pid} is not listening on ${originHost}:${port}`
              : `could not verify that T3 Code server process ${pid} is listening on ${originHost}:${port}`,
          path: runtimeFile,
        };
      }
    }
  } else {
    const families = (
      deps.listeningFamilies ??
      ((p: number, pt: number) =>
        defaultListeningFamilies(p, pt, deps.platform))
    )(pid, port);
    if (families === null) {
      return {
        state: "invalid",
        reason: `could not verify that T3 Code server process ${pid} is listening on ${originHost}:${port}`,
        path: runtimeFile,
      };
    }
    const matched = matchOriginToListenFamilies(origin, families);
    if (!matched.ok) {
      return {
        state: "invalid",
        reason: `T3 Code server process ${pid} is not listening on ${originHost}:${port}`,
        path: runtimeFile,
      };
    }
    connectOrigin = matched.connectOrigin;
  }
  return {
    state: "ok",
    runtime: { ...runtime, connectOrigin },
    path: runtimeFile,
  };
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
  if (inspectT3CodeTokenEnvelope(obj.token).kind === "malformed") {
    return {
      state: "invalid",
      path: file,
      reason: "t3code-token.json contains a malformed T3 session token",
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
  const access = isT3CodeAccess(obj.access) ? obj.access : undefined;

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
      ...(access ? { access } : {}),
    },
  };
}

/** Used by both the token checks and the daemon's event keys. */
export const T3CODE_TOKEN_BINDING_ERRORS = {
  t3code_token_unbound:
    "t3code-token.json is not bound to a verified T3 Code origin or instance. Run 'oa-bus install --t3code-oauth'",
  t3code_token_origin_mismatch:
    "t3code-token.json origin does not match running T3 Code server. Run 'oa-bus install --t3code-oauth'",
  t3code_token_home_mismatch:
    "t3code-token.json instance home does not match T3CODE_HOME. Run 'oa-bus install --t3code-oauth'",
} as const;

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
      reason: T3CODE_TOKEN_BINDING_ERRORS.t3code_token_unbound,
    };
  }
  if (record.origin !== undefined) {
    const safeTokenOrigin = isLoopbackT3Origin(record.origin, runtime.port);
    if (!safeTokenOrigin || safeTokenOrigin !== safeRuntimeOrigin) {
      return {
        ok: false,
        reason: T3CODE_TOKEN_BINDING_ERRORS.t3code_token_origin_mismatch,
      };
    }
  }
  if (record.t3_home !== undefined && t3Home !== undefined) {
    if (canonicalT3Path(record.t3_home) !== canonicalT3Path(t3Home)) {
      return {
        ok: false,
        reason: T3CODE_TOKEN_BINDING_ERRORS.t3code_token_home_mismatch,
      };
    }
  }
  return { ok: true };
}

/**
 * Verifies that a stored T3 Code token is explicitly bound to `t3Home`,
 * independent of whether the T3 Code server is currently reachable.
 */
export function verifyT3CodeTokenHome(
  record: Pick<T3CodeTokenRecord, "t3_home">,
  t3Home: string,
): { ok: true } | { ok: false; reason: string } {
  if (record.t3_home === undefined) {
    return {
      ok: false,
      reason:
        "t3code-token.json is not bound to T3CODE_HOME. Run 'oa-bus install --t3code-oauth'",
    };
  }
  if (canonicalT3Path(record.t3_home) !== canonicalT3Path(t3Home)) {
    return {
      ok: false,
      reason: T3CODE_TOKEN_BINDING_ERRORS.t3code_token_home_mismatch,
    };
  }
  return { ok: true };
}

const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;
const MIN_T3_TOKEN_SIG_BYTES = 16;

function decodeValidBase64Url(seg: string): Buffer | null {
  if (!seg || seg.length % 4 === 1 || !BASE64URL_SEGMENT.test(seg)) {
    return null;
  }
  const buf = Buffer.from(seg, "base64url");
  if (buf.toString("base64url") !== seg) {
    return null;
  }
  return buf;
}

/**
 * Classifies a T3 Code bearer token as:
 * - `"session"`: valid 2-segment `<base64url-json>.<sig>` T3 session envelope,
 *   returning the exact (untrimmed) `sub` claim and optional `rtc` / `runtimeModeCeiling`.
 * - `"opaque"`: a non-dotted opaque token string.
 * - `"malformed"`: unsafe characters or a dotted string that is not a valid
 *   2-segment T3 session envelope.
 */
export function inspectT3CodeTokenEnvelope(token: string): T3CodeTokenEnvelope {
  if (!isSafeTokenString(token)) return { kind: "malformed" };
  if (!token.includes(".")) return { kind: "opaque" };
  const parts = token.split(".");
  if (parts.length !== 2) return { kind: "malformed" };
  const [payloadSeg, sigSeg] = parts;
  if (!payloadSeg || !sigSeg) return { kind: "malformed" };
  const payloadBuf = decodeValidBase64Url(payloadSeg);
  const sigBuf = decodeValidBase64Url(sigSeg);
  if (!payloadBuf || !sigBuf || sigBuf.length < MIN_T3_TOKEN_SIG_BYTES) {
    return { kind: "malformed" };
  }
  try {
    const decoded = JSON.parse(payloadBuf.toString("utf8")) as unknown;
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      return { kind: "malformed" };
    }
    const obj = decoded as Record<string, unknown>;
    if (
      typeof obj.v !== "number" ||
      !Number.isSafeInteger(obj.v) ||
      obj.v < 1 ||
      obj.kind !== "session" ||
      typeof obj.sid !== "string" ||
      obj.sid.trim().length === 0 ||
      typeof obj.sub !== "string" ||
      obj.sub.length === 0
    ) {
      return { kind: "malformed" };
    }
    for (const key of [
      "rtc",
      "runtimeModeCeiling",
      "runtime_mode_ceiling",
    ] as const) {
      const val = obj[key];
      if (val !== undefined && (typeof val !== "string" || val.length === 0)) {
        return { kind: "malformed" };
      }
    }
    const scopes =
      Array.isArray(obj.scopes) &&
      obj.scopes.every((x): x is string => typeof x === "string")
        ? (obj.scopes as string[])
        : null;
    const rawRtc =
      typeof obj.rtc === "string"
        ? obj.rtc
        : typeof obj.runtimeModeCeiling === "string"
          ? obj.runtimeModeCeiling
          : typeof obj.runtime_mode_ceiling === "string"
            ? obj.runtime_mode_ceiling
            : null;
    return {
      kind: "session",
      sub: obj.sub,
      runtimeModeCeiling: rawRtc,
      scopes,
    };
  } catch {
    return { kind: "malformed" };
  }
}

/**
 * Returns the exact (untrimmed) unverified `sub` claim from a valid 2-segment
 * T3 session token, or `null` for opaque or malformed tokens.
 */
export function t3codeTokenSubject(token: string): string | null {
  const env = inspectT3CodeTokenEnvelope(token);
  return env.kind === "session" ? env.sub : null;
}

/**
 * Determines whether a T3 Code bearer token carries a full-access runtime mode
 * ceiling (`rtc` / `runtimeModeCeiling`) or is capped (e.g. CLI-issued tokens
 * in T3 0.1.13 lack `rtc` and are capped at `approval-required`, causing
 * `t3_thread_send` on `auto-accept-edits` / `full-access` threads to fail with
 * `runtime_mode_escalation_denied`).
 */
export function inspectT3CodeTokenCeiling(
  token: string,
  source: "cli" | "oauth",
  /** #4299: the access recorded at sign-in; read only for an opaque token, whose claims cannot be read. */
  recorded?: T3CodeAccess,
): T3CodeTokenCeiling {
  const env = inspectT3CodeTokenEnvelope(token);
  if (env.kind === "session") {
    // #4299: T3 gives a token without `orchestration:operate` read-only
    // access, whatever its ceiling claim: it can list and read, never send.
    if (env.scopes !== null && !env.scopes.includes("orchestration:operate")) {
      return { state: "limited", ceiling: "read-only", inferredFromCli: false };
    }
    if (env.runtimeModeCeiling === "full-access") {
      return { state: "full", ceiling: "full-access" };
    }
    if (env.runtimeModeCeiling !== null) {
      return {
        state: "limited",
        ceiling: env.runtimeModeCeiling,
        inferredFromCli: false,
      };
    }
    return {
      state: "limited",
      ceiling: "approval-required",
      inferredFromCli: source === "cli",
    };
  }
  if (env.kind === "opaque" && recorded !== undefined) {
    return recorded === "full-access"
      ? { state: "full", ceiling: "full-access" }
      : { state: "limited", ceiling: recorded, inferredFromCli: false };
  }
  if (env.kind === "opaque" && source === "cli") {
    return {
      state: "limited",
      ceiling: "approval-required",
      inferredFromCli: true,
    };
  }
  return { state: "unknown" };
}

/**
 * #4299: the access a freshly issued token carries: its signed claims when it
 * is a T3 session envelope, else the OAuth response's `scope` (T3 grants
 * `orchestration:operate` to all but read-only, and `settings:write` plus
 * `source-control:write` only to full access). Undefined when unknown.
 */
export function t3codeTokenAccess(
  token: string,
  oauthScope?: string,
): T3CodeAccess | undefined {
  const env = inspectT3CodeTokenEnvelope(token);
  if (env.kind === "session") {
    if (env.scopes !== null && !env.scopes.includes("orchestration:operate"))
      return "read-only";
    if (env.runtimeModeCeiling !== null)
      return isT3CodeAccess(env.runtimeModeCeiling)
        ? env.runtimeModeCeiling
        : undefined;
    return env.scopes !== null ? "approval-required" : undefined;
  }
  if (env.kind !== "opaque" || oauthScope === undefined) return undefined;
  const scopes = oauthScope.split(/\s+/).filter(Boolean);
  if (!scopes.includes("orchestration:operate")) return "read-only";
  if (
    scopes.includes("settings:write") &&
    scopes.includes("source-control:write")
  )
    return "full-access";
  return undefined;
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
    access?: T3CodeAccess;
  },
): string {
  const trimmed = input.token.trim();
  if (!isSafeTokenString(trimmed)) {
    throw new Error("T3 Code token is empty or contains invalid characters");
  }
  if (inspectT3CodeTokenEnvelope(trimmed).kind === "malformed") {
    throw new Error("T3 Code token is a malformed T3 session envelope");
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
    ...(input.access ? { access: input.access } : {}),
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

let nextMcpRpcId = 1;
const allocateMcpRpcId = (): number => {
  const id = nextMcpRpcId;
  nextMcpRpcId = nextMcpRpcId >= Number.MAX_SAFE_INTEGER ? 1 : nextMcpRpcId + 1;
  return id;
};

const isJsonRpcResponseForId = (
  val: unknown,
  expectedId: number,
): val is JsonRpcMsg => {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const m = val as JsonRpcMsg;
  return (
    m.id === expectedId && (m.result !== undefined || m.error !== undefined)
  );
};

function parseMcpRpcResponse(
  text: string,
  isSse: boolean,
  expectedId: number,
): JsonRpcMsg | undefined {
  if (!isSse) {
    const parsed = JSON.parse(text) as unknown;
    return isJsonRpcResponseForId(parsed, expectedId) ? parsed : undefined;
  }
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const m = JSON.parse(data) as unknown;
      if (isJsonRpcResponseForId(m, expectedId)) {
        return m;
      }
    } catch {}
  }
  return undefined;
}

async function discardResponseBody(res: T3CodeFetchResponse): Promise<void> {
  if (res.body && typeof res.body.cancel === "function") {
    await res.body.cancel().catch(() => {});
  }
}

async function readResponseTextBounded(
  res: T3CodeFetchResponse,
  maxBytes: number = MAX_MCP_RESPONSE_BYTES,
): Promise<{ ok: true; text: string } | { ok: false; reason: "too_large" }> {
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    const declared = Number(contentLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await discardResponseBody(res);
      return { ok: false, reason: "too_large" };
    }
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return { ok: false, reason: "too_large" };
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return { ok: false, reason: "too_large" };
  }
  return { ok: true, text };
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
    body: res.body,
    text: () => res.text(),
  };
};

type CachedMcpSession = {
  sessionId?: string;
  protocolVersion: string;
};

type InitSessionOutcome =
  | { ok: true; session: CachedMcpSession }
  | { ok: false; result: Extract<T3CodeMcpResult, { ok: false }> };

type McpSessionStore = {
  sessions: Map<string, CachedMcpSession>;
  inFlight: Map<string, Promise<InitSessionOutcome>>;
};

const MAX_MCP_SESSIONS = 64;
const MCP_PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);
const mcpStores = new WeakMap<T3CodeFetch, McpSessionStore>();

const getMcpStore = (httpFetch: T3CodeFetch): McpSessionStore => {
  let store = mcpStores.get(httpFetch);
  if (!store) {
    store = {
      sessions: new Map(),
      inFlight: new Map(),
    };
    mcpStores.set(httpFetch, store);
  }
  return store;
};

const mcpSessionKey = (origin: string, token: string): string =>
  `${origin}\0${token}`;

const rememberMcpSession = (
  sessions: Map<string, CachedMcpSession>,
  key: string,
  session: CachedMcpSession,
): void => {
  sessions.delete(key);
  if (sessions.size >= MAX_MCP_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined) sessions.delete(oldest);
  }
  sessions.set(key, session);
};

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ??
        Object.assign(new Error("Aborted"), { name: "AbortError" }),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason ??
          Object.assign(new Error("Aborted"), { name: "AbortError" }),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

// T3 0.1.13 reports Read only as capability_denied, separately from
// runtime_mode_escalation_denied. Neither means the bearer was revoked.
function permissionError(
  code: string,
  text: string,
  status: number,
  rpcCode?: number,
): Extract<T3CodeMcpResult, { ok: false }> | undefined {
  const kind =
    code === "capability_denied" || text === "capability_denied"
      ? "capability_denied"
      : /runtime_mode_escalation_denied/i.test(`${text} ${code}`)
        ? "runtime_mode_escalation_denied"
        : undefined;
  if (!kind) return;
  return {
    ok: false,
    kind,
    status,
    ...(rpcCode !== undefined ? { rpcCode } : {}),
    message:
      kind === "capability_denied"
        ? "T3 Code did not grant permission for this action (capability_denied)"
        : "T3 Code refused this action because the thread runs above the granted access (runtime_mode_escalation_denied)",
  };
}

function classifyMcpJsonRpcError(
  err: unknown,
  status: number,
): Extract<T3CodeMcpResult, { ok: false }> {
  const errObj =
    err && typeof err === "object"
      ? (err as { code?: unknown; message?: unknown; data?: unknown })
      : {};
  const rpcCode =
    typeof errObj.code === "number" && Number.isSafeInteger(errObj.code)
      ? errObj.code
      : undefined;
  const rawErrMsg = typeof errObj.message === "string" ? errObj.message : "";
  const rawDataCode =
    errObj.data && typeof errObj.data === "object"
      ? String((errObj.data as { code?: unknown }).code ?? "")
      : "";
  const denied = permissionError(rawDataCode, rawErrMsg, status, rpcCode);
  if (denied) return denied;
  const rpcSuffix = rpcCode !== undefined ? ` (RPC ${rpcCode})` : "";
  if (/unauthorized|forbidden|invalid token|revoked/i.test(rawErrMsg)) {
    return {
      ok: false,
      kind: "unauthorized",
      status,
      ...(rpcCode !== undefined ? { rpcCode } : {}),
      message: `T3 Code MCP unauthorized${rpcSuffix}`,
    };
  }
  if (/not\s*found|unknown thread|no such thread/i.test(rawErrMsg)) {
    return {
      ok: false,
      kind: "not_found",
      status,
      ...(rpcCode !== undefined ? { rpcCode } : {}),
      message: `T3 Code MCP thread not found${rpcSuffix}`,
    };
  }
  return {
    ok: false,
    kind: "rpc_error",
    status,
    ...(rpcCode !== undefined ? { rpcCode } : {}),
    message: `T3 Code MCP JSON-RPC error${rpcSuffix}`,
  };
}

async function postT3CodeMcp(opts: {
  httpFetch: T3CodeFetch;
  fetchOrigin: string;
  token: string;
  sessionId?: string;
  protocolVersion?: string;
  payload: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<
  | {
      ok: true;
      res: T3CodeFetchResponse;
    }
  | {
      ok: false;
      result: Extract<T3CodeMcpResult, { ok: false }>;
    }
> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(opts.sessionId ? { "Mcp-Session-Id": opts.sessionId } : {}),
    ...(opts.protocolVersion
      ? { "MCP-Protocol-Version": opts.protocolVersion }
      : {}),
  };
  const res = await opts.httpFetch(`${opts.fetchOrigin}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(opts.payload),
    redirect: "manual",
    signal: opts.signal,
  });
  if (
    res.type === "opaqueredirect" ||
    (res.status >= 300 && res.status < 400)
  ) {
    await discardResponseBody(res);
    return {
      ok: false,
      result: {
        ok: false,
        kind: "redirect",
        status: res.status,
        message: `Refusing HTTP ${res.status} redirect from T3 Code MCP endpoint`,
      },
    };
  }
  if (res.status === 401 || res.status === 403) {
    await discardResponseBody(res);
    return {
      ok: false,
      result: {
        ok: false,
        kind: "unauthorized",
        status: res.status,
        message: `T3 Code MCP rejected bearer token (HTTP ${res.status})`,
      },
    };
  }
  return { ok: true, res };
}

async function initT3CodeMcpSession(opts: {
  httpFetch: T3CodeFetch;
  fetchOrigin: string;
  token: string;
  signal: AbortSignal;
  maxResponseBytes: number;
}): Promise<InitSessionOutcome> {
  for (let initAttempt = 0; initAttempt < 2; initAttempt++) {
    const initId = allocateMcpRpcId();
    const initPost = await postT3CodeMcp({
      httpFetch: opts.httpFetch,
      fetchOrigin: opts.fetchOrigin,
      token: opts.token,
      payload: {
        jsonrpc: "2.0",
        id: initId,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "oa-bus", version: "0.1.0" },
        },
      },
      signal: opts.signal,
    });
    if (!initPost.ok) return initPost;
    const initRes = initPost.res;
    if (!initRes.ok) {
      await discardResponseBody(initRes);
      return {
        ok: false,
        result: {
          ok: false,
          kind: "http_error",
          status: initRes.status,
          message:
            initRes.status === 404
              ? "T3 Code MCP endpoint not found (HTTP 404)"
              : `T3 Code MCP initialize returned HTTP ${initRes.status}`,
        },
      };
    }

    const initBody = await readResponseTextBounded(
      initRes,
      opts.maxResponseBytes,
    );
    if (!initBody.ok) {
      return {
        ok: false,
        result: {
          ok: false,
          kind: "bad_response",
          status: initRes.status,
          message: "T3 Code MCP initialize response exceeded size limit",
        },
      };
    }
    const initIsSse = (initRes.headers.get("content-type") ?? "").includes(
      "text/event-stream",
    );
    let initMsg: JsonRpcMsg | undefined;
    try {
      initMsg = parseMcpRpcResponse(initBody.text, initIsSse, initId);
    } catch {
      return {
        ok: false,
        result: {
          ok: false,
          kind: "bad_response",
          status: initRes.status,
          message: "T3 Code MCP initialize response was not valid JSON-RPC",
        },
      };
    }
    if (!initMsg) {
      return {
        ok: false,
        result: {
          ok: false,
          kind: "bad_response",
          status: initRes.status,
          message:
            "T3 Code MCP initialize response did not contain a matching JSON-RPC result",
        },
      };
    }
    if (initMsg.error !== undefined) {
      return {
        ok: false,
        result: classifyMcpJsonRpcError(initMsg.error, initRes.status),
      };
    }
    if (
      !initMsg.result ||
      typeof initMsg.result !== "object" ||
      Array.isArray(initMsg.result)
    ) {
      return {
        ok: false,
        result: {
          ok: false,
          kind: "bad_response",
          status: initRes.status,
          message: "T3 Code MCP initialize result was not an object",
        },
      };
    }
    const initResult = initMsg.result as Record<string, unknown>;
    const rawProto = initResult.protocolVersion;
    if (
      typeof rawProto !== "string" ||
      !SUPPORTED_MCP_PROTOCOL_VERSIONS.has(rawProto)
    ) {
      return {
        ok: false,
        result: {
          ok: false,
          kind: "bad_response",
          status: initRes.status,
          message:
            "T3 Code MCP initialize result returned an unsupported protocolVersion",
        },
      };
    }
    const rawCapabilities = initResult.capabilities;
    if (
      !rawCapabilities ||
      typeof rawCapabilities !== "object" ||
      Array.isArray(rawCapabilities)
    ) {
      return {
        ok: false,
        result: {
          ok: false,
          kind: "bad_response",
          status: initRes.status,
          message:
            "T3 Code MCP initialize result omitted a valid capabilities object",
        },
      };
    }
    const rawServerInfo = initResult.serverInfo;
    if (
      !rawServerInfo ||
      typeof rawServerInfo !== "object" ||
      Array.isArray(rawServerInfo) ||
      typeof (rawServerInfo as Record<string, unknown>).name !== "string" ||
      ((rawServerInfo as Record<string, unknown>).name as string).trim() === ""
    ) {
      return {
        ok: false,
        result: {
          ok: false,
          kind: "bad_response",
          status: initRes.status,
          message:
            "T3 Code MCP initialize result omitted a valid serverInfo.name",
        },
      };
    }

    const rawSid = initRes.headers.get("mcp-session-id");
    let sid: string | undefined;
    if (rawSid !== null) {
      const trimmedSid = rawSid.trim();
      if (!trimmedSid || !isSafeTokenString(trimmedSid)) {
        return {
          ok: false,
          result: {
            ok: false,
            kind: "bad_response",
            status: initRes.status,
            message:
              "T3 Code MCP initialize response had an invalid Mcp-Session-Id",
          },
        };
      }
      sid = trimmedSid;
    }

    const notifPost = await postT3CodeMcp({
      httpFetch: opts.httpFetch,
      fetchOrigin: opts.fetchOrigin,
      token: opts.token,
      ...(sid ? { sessionId: sid } : {}),
      protocolVersion: rawProto,
      payload: {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      },
      signal: opts.signal,
    });
    if (!notifPost.ok) return notifPost;
    if (!notifPost.res.ok) {
      await discardResponseBody(notifPost.res);
      if (notifPost.res.status === 404 && initAttempt === 0) {
        continue;
      }
      return {
        ok: false,
        result: {
          ok: false,
          kind: "http_error",
          status: notifPost.res.status,
          message: `T3 Code MCP notifications/initialized returned HTTP ${notifPost.res.status}`,
        },
      };
    }
    const notifBody = await readResponseTextBounded(
      notifPost.res,
      opts.maxResponseBytes,
    );
    if (!notifBody.ok) {
      return {
        ok: false,
        result: {
          ok: false,
          kind: "bad_response",
          status: notifPost.res.status,
          message:
            "T3 Code MCP notifications/initialized response exceeded size limit",
        },
      };
    }

    return {
      ok: true,
      session: {
        ...(sid ? { sessionId: sid } : {}),
        protocolVersion: rawProto,
      },
    };
  }
  return {
    ok: false,
    result: {
      ok: false,
      kind: "http_error",
      status: 404,
      message: "T3 Code MCP notifications/initialized returned HTTP 404",
    },
  };
}

function startSharedMcpInit(opts: {
  store: McpSessionStore;
  sessionKey: string;
  httpFetch: T3CodeFetch;
  fetchOrigin: string;
  token: string;
  timeoutMs: number;
  maxResponseBytes: number;
}): Promise<InitSessionOutcome> {
  const existing = opts.store.inFlight.get(opts.sessionKey);
  if (existing) return existing;

  const initController = new AbortController();
  const initTimer = setTimeout(() => initController.abort(), opts.timeoutMs);
  initTimer.unref();

  let run!: Promise<InitSessionOutcome>;
  run = (async (): Promise<InitSessionOutcome> => {
    try {
      const outcome = await initT3CodeMcpSession({
        httpFetch: opts.httpFetch,
        fetchOrigin: opts.fetchOrigin,
        token: opts.token,
        signal: initController.signal,
        maxResponseBytes: opts.maxResponseBytes,
      });
      if (outcome.ok) {
        rememberMcpSession(
          opts.store.sessions,
          opts.sessionKey,
          outcome.session,
        );
      }
      return outcome;
    } catch (e) {
      if (initController.signal.aborted) {
        return {
          ok: false,
          result: {
            ok: false,
            kind: "timeout",
            message: "T3 Code MCP initialize timed out",
          },
        };
      }
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      const safeCode =
        typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code)
          ? ` (${code})`
          : "";
      return {
        ok: false,
        result: {
          ok: false,
          kind: "network",
          message: `T3 Code MCP network error${safeCode}`,
        },
      };
    } finally {
      clearTimeout(initTimer);
      if (opts.store.inFlight.get(opts.sessionKey) === run) {
        opts.store.inFlight.delete(opts.sessionKey);
      }
    }
  })();

  opts.store.inFlight.set(opts.sessionKey, run);
  return run;
}

/**
 * Invokes a local T3 Code MCP tool at `${origin}/mcp` over Streamable HTTP
 * JSON-RPC. Re-enforces loopback-only origin validation and `redirect: "manual"`,
 * performs Streamable HTTP `initialize` + `notifications/initialized` +
 * `Mcp-Session-Id` / `MCP-Protocol-Version` negotiation on cold cache, and
 * refreshes once on HTTP 404 for an expired cached session.
 */
export async function callT3CodeMcpTool(opts: {
  origin: string;
  connectOrigin?: string;
  port?: number;
  expectedOrigin?: string;
  token: string;
  name: string;
  arguments: Record<string, unknown>;
  timeoutMs?: number;
  maxResponseBytes?: number;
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
  let fetchOrigin = safeOrigin;
  if (opts.connectOrigin !== undefined) {
    const safeConnect = isLoopbackT3Origin(opts.connectOrigin, opts.port);
    if (!safeConnect) {
      return {
        ok: false,
        kind: "invalid_origin",
        message: "Refusing non-loopback T3 Code connect origin",
      };
    }
    const origUrl = new URL(safeOrigin);
    const connUrl = new URL(safeConnect);
    const origHost = origUrl.hostname.toLowerCase();
    const connHost = connUrl.hostname.toLowerCase();
    const sameOrigin = safeConnect === safeOrigin;
    const validLocalhostPin =
      origHost === "localhost" &&
      origUrl.protocol === "http:" &&
      connUrl.protocol === origUrl.protocol &&
      connUrl.port === origUrl.port &&
      (connHost === "127.0.0.1" || connHost === "[::1]" || connHost === "::1");
    if (!sameOrigin && !validLocalhostPin) {
      return {
        ok: false,
        kind: "invalid_origin",
        message: "Refusing T3 Code connect origin mismatch",
      };
    }
    fetchOrigin = safeConnect;
  }
  if (!isSafeTokenString(opts.token)) {
    return {
      ok: false,
      kind: "unauthorized",
      message: "Missing or invalid T3 Code bearer token",
    };
  }
  const httpFetch = opts.fetch ?? defaultFetch;
  const timeoutMs = opts.timeoutMs ?? T3CODE_READ_TIMEOUT_MS;
  const maxResponseBytes = opts.maxResponseBytes ?? MAX_MCP_RESPONSE_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();

  try {
    const store = getMcpStore(httpFetch);
    const sessionKey = mcpSessionKey(fetchOrigin, opts.token);

    let session = store.sessions.get(sessionKey);
    const usedCachedSession = session !== undefined;
    if (!session) {
      const init = await raceWithSignal(
        startSharedMcpInit({
          store,
          sessionKey,
          httpFetch,
          fetchOrigin,
          token: opts.token,
          timeoutMs,
          maxResponseBytes,
        }),
        controller.signal,
      );
      if (!init.ok) return init.result;
      session = init.session;
    }

    const sendToolCall = async (
      activeSession: CachedMcpSession,
    ): Promise<
      | { ok: true; res: T3CodeFetchResponse; callId: number }
      | { ok: false; result: Extract<T3CodeMcpResult, { ok: false }> }
    > => {
      const callId = allocateMcpRpcId();
      const post = await postT3CodeMcp({
        httpFetch,
        fetchOrigin,
        token: opts.token,
        ...(activeSession.sessionId
          ? { sessionId: activeSession.sessionId }
          : {}),
        protocolVersion: activeSession.protocolVersion,
        payload: {
          jsonrpc: "2.0",
          id: callId,
          method: "tools/call",
          params: {
            name: opts.name,
            arguments: opts.arguments,
          },
        },
        signal: controller.signal,
      });
      if (!post.ok) return post;
      return { ok: true, res: post.res, callId };
    };

    let attempt = await sendToolCall(session);
    if (!attempt.ok) return attempt.result;
    let { res, callId } = attempt;

    let shouldRefresh = false;
    if (session.sessionId !== undefined && res.status === 404) {
      // MCP 2025-06-18: ANY HTTP 404 on a request sent with Mcp-Session-Id
      // indicates session expiry regardless of response body text.
      await discardResponseBody(res);
      shouldRefresh = true;
    } else if (res.status === 400) {
      if (usedCachedSession && session.sessionId === undefined) {
        await discardResponseBody(res);
        shouldRefresh = true;
      } else {
        const errBody = await readResponseTextBounded(
          res,
          Math.min(maxResponseBytes, 64 * 1024),
        );
        if (
          errBody.ok &&
          /mcp-session-id|session|initialize/i.test(errBody.text)
        ) {
          shouldRefresh = true;
        }
      }
    }

    if (shouldRefresh) {
      const failedSession = session;
      const current = store.sessions.get(sessionKey);
      const sameCachedEntry =
        current !== undefined &&
        (current === failedSession ||
          (failedSession.sessionId !== undefined &&
            current.sessionId === failedSession.sessionId));
      let nextSession: CachedMcpSession;
      if (current && !sameCachedEntry) {
        // Another concurrent caller already established a healthy replacement session.
        nextSession = current;
      } else {
        if (sameCachedEntry) {
          store.sessions.delete(sessionKey);
        }
        const reinit = await raceWithSignal(
          startSharedMcpInit({
            store,
            sessionKey,
            httpFetch,
            fetchOrigin,
            token: opts.token,
            timeoutMs,
            maxResponseBytes,
          }),
          controller.signal,
        );
        if (!reinit.ok) return reinit.result;
        nextSession = reinit.session;
      }

      session = nextSession;
      attempt = await sendToolCall(session);
      if (!attempt.ok) return attempt.result;
      res = attempt.res;
      callId = attempt.callId;
    }

    if (res.status === 404) {
      await discardResponseBody(res);
      if (session.sessionId !== undefined) {
        const current = store.sessions.get(sessionKey);
        if (
          current !== undefined &&
          (current === session ||
            (session.sessionId !== undefined &&
              current.sessionId === session.sessionId))
        ) {
          store.sessions.delete(sessionKey);
        }
        return {
          ok: false,
          kind: "http_error",
          status: res.status,
          message:
            "T3 Code MCP session expired or not found after retry (HTTP 404)",
        };
      }
      return {
        ok: false,
        kind: "not_found",
        status: res.status,
        message: "T3 Code MCP endpoint or thread not found (HTTP 404)",
      };
    }
    if (!res.ok) {
      await discardResponseBody(res);
      return {
        ok: false,
        kind: "http_error",
        status: res.status,
        message: `T3 Code MCP returned HTTP ${res.status}`,
      };
    }

    const bodyRead = await readResponseTextBounded(res, maxResponseBytes);
    if (!bodyRead.ok) {
      return {
        ok: false,
        kind: "bad_response",
        status: res.status,
        message: "T3 Code MCP response exceeded size limit",
      };
    }
    const text = bodyRead.text;
    const isSse = (res.headers.get("content-type") ?? "").includes(
      "text/event-stream",
    );
    let msg: JsonRpcMsg | undefined;
    try {
      msg = parseMcpRpcResponse(text, isSse, callId);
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
        message: "T3 Code MCP response contained no matching JSON-RPC payload",
      };
    }
    if (msg.error !== undefined) {
      return classifyMcpJsonRpcError(msg.error, res.status);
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
      const errDataCode =
        payload.data &&
        typeof payload.data === "object" &&
        !Array.isArray(payload.data)
          ? String((payload.data as { code?: unknown }).code ?? "")
          : "";
      const denied = permissionError(errDataCode, rawErrText, res.status);
      if (denied) return denied;
      if (
        opts.name === "t3_thread_launch" &&
        errDataCode === "invalid_request" &&
        /project has no default model/i.test(rawErrText)
      ) {
        return {
          ok: false,
          kind: "tool_error",
          status: res.status,
          message:
            "Choose a default model for this project in T3 Code, then try again.",
        };
      }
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
  const projectId = str(obj.projectId);
  const runtimeMode = str(obj.runtimeMode);

  return {
    threadId,
    ...(title ? { title } : {}),
    ...(cwd ? { cwd } : {}),
    ...(projectId ? { projectId } : {}),
    ...(obj.titleRenamed === true ? { titleRenamed: true } : {}),
    ...(runtimeMode ? { runtimeMode } : {}),
    ...(provider ? { provider } : {}),
    ...(status ? { status } : {}),
  };
}

/** Calls `t3_thread_read({ threadId })` on the local T3 Code MCP server. */
export async function readT3CodeThread(opts: {
  runtime: Pick<T3CodeServerRuntime, "origin" | "port" | "connectOrigin">;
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
    connectOrigin: opts.runtime.connectOrigin,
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

/** Bound list requests even if the server never returns a final page. */
const MAX_T3_LIST_PAGES = 20;

type T3ListOptions = {
  runtime: Pick<T3CodeServerRuntime, "origin" | "port" | "connectOrigin">;
  expectedOrigin?: string;
  token: string;
  allPages?: boolean;
  timeoutMs?: number;
  fetch?: T3CodeFetch;
};

type T3ListError = Extract<T3CodeMcpResult, { ok: false }>;

/**
 * T3 defaults to a short first page. Doctor and launch need complete results,
 * within a single timeout. Never report a partial list as complete.
 */
async function listT3CodeItems(
  key: "threads" | "projects",
  opts: T3ListOptions,
  cursor?: number,
): Promise<{ ok: true; items: unknown[]; nextCursor?: number } | T3ListError> {
  const name = key === "threads" ? "t3_thread_list" : "t3_project_list";
  const deadline = Date.now() + (opts.timeoutMs ?? T3CODE_READ_TIMEOUT_MS);
  const items: unknown[] = [];
  for (let page = 0; page < MAX_T3_LIST_PAGES; page++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      return { ok: false, kind: "timeout", message: `${name} timed out` };
    const res = await callT3CodeMcpTool({
      origin: opts.runtime.origin,
      connectOrigin: opts.runtime.connectOrigin,
      port: opts.runtime.port,
      expectedOrigin: opts.expectedOrigin,
      token: opts.token,
      name,
      arguments: {
        ...(key === "threads" ? { allProjects: true } : {}),
        ...(opts.allPages ? { limit: 100 } : {}),
        ...(cursor === undefined ? {} : { cursor }),
      },
      timeoutMs: remaining,
      fetch: opts.fetch,
    });
    if (!res.ok) return res;
    const data = res.data as Record<string, unknown> | null;
    const rows = Array.isArray(data) ? data : data?.[key];
    if (!Array.isArray(rows)) {
      return {
        ok: false,
        kind: "bad_response",
        message: `${name} returned a malformed list`,
      };
    }
    for (const row of rows) items.push(row);
    const next = data?.nextCursor;
    if (next == null) return { ok: true, items };
    if (
      typeof next !== "number" ||
      !Number.isSafeInteger(next) ||
      next <= (cursor ?? 0)
    ) {
      return {
        ok: false,
        kind: "bad_response",
        message: `${name} returned an invalid cursor`,
      };
    }
    if (!opts.allPages) return { ok: true, items, nextCursor: next };
    cursor = next;
  }
  return {
    ok: false,
    kind: "bad_response",
    message: `${name} exceeded the page limit`,
  };
}

/** Auth probes need one page. Doctor needs all visible threads to assess access. */
export async function listT3CodeThreads(
  opts: T3ListOptions,
): Promise<{ ok: true; threads: T3CodeThreadInfo[] } | T3ListError> {
  const res = await listT3CodeItems("threads", opts);
  if (!res.ok) return res;
  const threads: T3CodeThreadInfo[] = [];
  for (const item of res.items) {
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

/** Reads one project page for attestation, or all pages to match a launch folder. */
export async function listT3CodeProjects(
  opts: T3ListOptions & { cursor?: number },
): Promise<
  { ok: true; projects: T3CodeProjectInfo[]; nextCursor?: number } | T3ListError
> {
  const res = await listT3CodeItems("projects", opts, opts.cursor);
  if (!res.ok) return res;
  const projects: T3CodeProjectInfo[] = [];
  for (const item of res.items) {
    const info = extractT3CodeProjectInfo(item);
    if (!info) {
      return {
        ok: false,
        kind: "bad_response",
        message: "t3_project_list contained an invalid project entry",
      };
    }
    projects.push(info);
  }
  return {
    ok: true,
    projects,
    ...(res.nextCursor === undefined ? {} : { nextCursor: res.nextCursor }),
  };
}

/**
 * #4299: the folder a T3 Code thread works in. A worktree thread names its
 * own `worktreePath`; a project-root thread has `worktreePath: null` and runs
 * in its project's `workspaceRoot`, read from `t3_project_list`. Fails closed
 * when neither is known, so the caller never falls back to the folder the
 * MCP process happened to start in (such as `~/.claude`).
 */
export async function resolveT3CodeThreadWorkspace(opts: {
  runtime: Pick<T3CodeServerRuntime, "origin" | "port" | "connectOrigin">;
  expectedOrigin?: string;
  token: string;
  thread: T3CodeThreadInfo;
  timeoutMs?: number;
  fetch?: T3CodeFetch;
}): Promise<
  | { ok: true; cwd: string; source: "worktree" | "project" }
  | {
      ok: false;
      kind: Extract<T3CodeMcpResult, { ok: false }>["kind"] | "no_workspace";
      message: string;
    }
> {
  if (opts.thread.cwd) {
    return { ok: true, cwd: opts.thread.cwd, source: "worktree" };
  }
  const projectId = opts.thread.projectId;
  if (!projectId) {
    return {
      ok: false,
      kind: "no_workspace",
      message: "t3_thread_read named neither a worktreePath nor a projectId",
    };
  }
  let cursor: number | undefined;
  for (let page = 0; page < MAX_T3_LIST_PAGES; page++) {
    const listed = await listT3CodeProjects({
      runtime: opts.runtime,
      expectedOrigin: opts.expectedOrigin,
      token: opts.token,
      timeoutMs: opts.timeoutMs,
      fetch: opts.fetch,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (!listed.ok) return listed;
    const found = listed.projects.find((p) => p.projectId === projectId);
    if (found) {
      return found.cwd
        ? { ok: true, cwd: found.cwd, source: "project" }
        : {
            ok: false,
            kind: "no_workspace",
            message: "the thread's T3 Code project has no workspaceRoot",
          };
    }
    if (listed.nextCursor === undefined || listed.nextCursor === cursor) break;
    cursor = listed.nextCursor;
  }
  return {
    ok: false,
    kind: "no_workspace",
    message: "the thread's T3 Code project was not in t3_project_list",
  };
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
 * T3 accepts either a project ID or `scratch: true`, never the raw folder.
 * Only fall back to Scratch after checking every project page.
 */
export async function launchT3CodeThread(opts: {
  runtime: Pick<T3CodeServerRuntime, "origin" | "port" | "connectOrigin">;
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
      allPages: true,
      runtime: opts.runtime,
      expectedOrigin: opts.expectedOrigin,
      token: opts.token,
      timeoutMs: opts.timeoutMs ?? T3CODE_READ_TIMEOUT_MS,
      fetch: opts.fetch,
    });
    if (!listed.ok) {
      return listed;
    }
    projectId = resolveT3CodeProjectId(listed.projects, opts.cwd) ?? undefined;
  }

  const res = await callT3CodeMcpTool({
    origin: opts.runtime.origin,
    connectOrigin: opts.runtime.connectOrigin,
    port: opts.runtime.port,
    expectedOrigin: opts.expectedOrigin,
    token: opts.token,
    name: "t3_thread_launch",
    arguments: {
      ...(projectId ? { projectId } : { scratch: true }),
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
    projectId: info?.projectId ?? projectId ?? "scratch",
    ...(info?.threadId ? { threadId: info.threadId } : {}),
    ...(info?.title ? { title: info.title } : {}),
    ...(info?.cwd ? { cwd: info.cwd } : {}),
  };
}
