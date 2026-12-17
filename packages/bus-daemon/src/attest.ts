import { execFileSync } from "node:child_process";
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { endianness } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import {
  ancestorChain,
  claudeProcStartOf,
  claudeSessionsDir,
  isAgy,
  notASession,
  parseT3CodeAgentRef,
  parseT3CodeThreadId,
  procStartOf,
  readSessionFile,
} from "@oa/bus-adapter-claude-code";
import {
  ADAPTER_CAPS,
  type Hello,
  SPAWNED_SOURCES,
  splitWindowsCommandLine,
  systemTool,
  winAncestorChain,
  winBasename,
  winProcessInfo,
} from "@oa/bus-ipc";
import { cwdOfPid } from "./agy-procs.ts";
import {
  CODEX_REFUSALS,
  type CodexAttestor,
  codexAttestor,
  devParts,
  holdingFiles,
  holdingLinux,
  lockHoldersLinux,
  parseLsofLockedHolders,
} from "./codex-attest.ts";
import { home as defaultBusHome } from "./config.ts";
import { isRunning } from "./liveness/claude.ts";
import {
  defaultFreehandCurrentUid,
  defaultFreehandProcArgv,
  defaultFreehandProcUid,
  type FreeHandPersistentDeps,
  type FreeHandProcUid,
  freehandHome,
  freehandProcStartOf,
  freehandSessionAlive,
  freehandSessionLockPath,
  freehandSessionsDir,
  freehandUidMatches,
  linuxProcEnv,
  parseFreehandMcpDaemonArgv,
  readFreeHandSession,
  readFreeHandWebJson,
  verifyFreehandPersistentDaemon,
} from "./liveness/freehand.ts";
import {
  inspectT3CodeRuntime,
  inspectT3CodeToken,
  readT3CodeThread,
  resolveT3CodeThreadWorkspace,
  T3CODE_READ_TIMEOUT_MS,
  type T3CodeFetch,
  type T3CodeLivenessDeps,
  t3codeHome,
  verifyT3CodeTokenForRuntime,
} from "./liveness/t3code.ts";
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
  /** Seam for finding all PIDs actively holding `<sessionDir>/.state/session.lock` (detached `_daemon` PID-less sessions). */
  freehandLockHolders?: (sessionDir: string) => number[] | null;
  /** OS inspection seams for detached `freehand mcp _daemon` verification. */
  freehandPersistent?: FreeHandPersistentDeps;
  /** Process liveness seam for tests; defaults to `isRunning`. */
  isRunning?: (pid: number) => boolean;
  /** Override `$T3CODE_HOME` for T3 Code attestation. */
  t3codeHome?: string;
  /** Override `<OA_BUS_HOME>` for reading `t3code-token.json` during T3 Code attestation. */
  t3codeBusHome?: string;
  /** HTTP client seam for `t3_thread_read` attestation. */
  t3codeFetch?: T3CodeFetch;
  /** Timeout for `t3_thread_read` attestation (ms). */
  t3codeReadTimeoutMs?: number;
  /** Verifies that the T3 Code server PID is listening on its declared host/port. */
  t3codeIsListeningOnPort?: (
    pid: number,
    port: number,
    host?: string,
  ) => boolean | null;
  /** Returns verified loopback IPv4/IPv6 listening families for the T3 Code server PID. */
  t3codeListeningFamilies?: T3CodeLivenessDeps["listeningFamilies"];
  /** Reads process start time for T3 Code server PID freshness checks. */
  t3codeProcStart?: (pid: number) => string | null;
  /** Reads process UID for T3 Code server PID ownership checks. */
  t3codeProcUid?: (pid: number) => FreeHandProcUid | null;
  /** Reads caller process environment (`T3CODE_THREAD_ID`) for thread binding. */
  t3codeProcEnv?: (pid: number) => Record<string, string> | null;
  /** Reads caller process working directory for workspace binding. */
  t3codeProcCwd?: (pid: number) => string | null;
  /** Platform override for T3 Code attestation tests. */
  t3codePlatform?: NodeJS.Platform;
};

/**
 * `cwd` is the session's own working directory, when the harness records one;
 * `pid` is the session's process when it is not the adapter (Claude's MCP server).
 */
export type Attest =
  | {
      ok: true;
      cwd?: string;
      pid?: number;
      title?: string;
      /** #4299: T3 Code says a person (or a naming launch) set the title. */
      titleChosen?: true;
      linkOnly?: true;
      webHosted?: true;
    }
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
    // Runtime-hosted plugins and stdio servers use their process start time.
    // The daemon also binds the ref to the socket with a reconnect token.
    case "pi":
    case "omp":
    case "hermes":
    case "kimi-work":
    case "gemini-cli":
    case "openclaw": {
      const kind = hello.kind;
      if (
        (kind === "kimi-work" || kind === "gemini-cli") &&
        (!hello.agent_ref.startsWith(`${kind}:`) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
            hello.agent_ref.slice(kind.length + 1),
          ))
      )
        return { ok: false, reason: `invalid ${kind} process reference` };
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
    case "t3code":
      return attestT3CodeSync(hello, deps);
  }
}

const CLOSED_T3_STATUSES = new Set(["deleted", "archived", "closed"]);
const T3_PS_TIMEOUT_MS = 1500;
const T3_PS_MAX_BUFFER = 4 * 1024 * 1024;
const DARWIN_CTL_KERN = 1;
const DARWIN_KERN_PROCARGS2 = 49;
const DARWIN_PROCARGS2_MAX_ARGC = 65_536;
const DARWIN_PROCARGS2_MAX_BYTES = 2 * 1024 * 1024;

const DARWIN_PROCARGS2_JXA = [
  'ObjC["import"]("Foundation");',
  'ObjC.bindFunction("sysctl", ["int", ["void *", "unsigned int", "void *", "unsigned long *", "void *", "unsigned long"]]);',
  "function run(argv) {",
  '  if (!argv || argv.length < 1) return "";',
  "  var mib = $.NSData.alloc.initWithBase64EncodedStringOptions(argv[0], 0);",
  '  if (!mib || Number(mib.length) !== 12) return "";',
  '  var size = Ref("unsigned long");',
  "  size[0] = 0;",
  '  if ($.sysctl(mib.bytes, 3, null, size, null, 0) !== 0) return "";',
  "  var needed = Number(size[0]);",
  `  var cap = ${DARWIN_PROCARGS2_MAX_BYTES};`,
  '  if (!needed || needed <= 0 || needed > cap) return "";',
  "  var buf = $.NSMutableData.dataWithLength(needed);",
  '  if (!buf) return "";',
  "  size[0] = needed;",
  '  if ($.sysctl(mib.bytes, 3, buf.mutableBytes, size, null, 0) !== 0) return "";',
  "  var actual = Number(size[0]);",
  '  if (!actual || actual <= 0 || actual > needed) return "";',
  "  return ObjC.unwrap(buf.subdataWithRange($.NSMakeRange(0, actual)).base64EncodedStringWithOptions(0));",
  "}",
].join("\n");

const DARWIN_ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

function unclosedEnvQuote(value: string): '"' | "'" | null {
  if (value.length === 0) return null;
  const first = value[0];
  if (first !== '"' && first !== "'") return null;
  if (
    value.length >= 2 &&
    value.endsWith(first) &&
    !value.endsWith(`\\${first}`)
  ) {
    return null;
  }
  return first;
}

/**
 * Extracts `T3CODE_THREAD_ID` from macOS `ps eww -p <pid> -o args=` output
 * by first stripping the exact argv prefix from `ps -ww -p <pid> -o args=`,
 * then parsing the environment tail along POSIX `^[A-Za-z_][A-Za-z0-9_]*=`
 * assignment boundaries. Fails closed (`null`) if the argv prefix does not
 * match, the env tail does not start with a valid assignment, `T3CODE_THREAD_ID`
 * is ambiguous or immediately adjacent to space-containing continuation text,
 * or multiple `T3CODE_THREAD_ID=` occurrences appear.
 *
 * Note: macOS `ps eww` flattens NUL env separators to spaces (so parsing is
 * inherently best-effort against adversarial same-UID env values). Within the
 * same-UID local trust boundary, `attestT3Code` layers server-PID ancestry,
 * workspace `cwd` binding, explicit `t3_thread_read` thread-ID verification,
 * and strict `T3CODE_THREAD_ID` matching rather than relying on `ps eww` alone.
 */
export function parseDarwinPsEnv(
  psWithEnv: string,
  psWithoutEnv: string,
): Record<string, string> | null {
  const withEnv = psWithEnv.replace(/\r?\n$/, "");
  const withoutEnv = psWithoutEnv.replace(/\r?\n$/, "");
  if (!withoutEnv) return null;
  if (withEnv === withoutEnv) return {};
  if (!withEnv.startsWith(`${withoutEnv} `)) return null;
  const envTail = withEnv.slice(withoutEnv.length + 1);
  if (!envTail) return null;

  type ParsedEnvEntry = {
    key: string;
    value: string;
    hasSpace: boolean;
    openQuote: '"' | "'" | null;
    precededByMultiWord: boolean;
  };

  const tokens = envTail.split(" ");
  const entries: ParsedEnvEntry[] = [];
  for (const token of tokens) {
    const cur = entries.at(-1);
    if (cur && cur.openQuote !== null) {
      cur.value = `${cur.value} ${token}`;
      cur.hasSpace = true;
      if (
        token.endsWith(cur.openQuote) &&
        !token.endsWith(`\\${cur.openQuote}`)
      ) {
        cur.openQuote = null;
      }
      continue;
    }
    const assign = DARWIN_ENV_ASSIGN_RE.exec(token);
    if (assign?.[1] !== undefined && assign[2] !== undefined) {
      entries.push({
        key: assign[1],
        value: assign[2],
        hasSpace: false,
        openQuote: unclosedEnvQuote(assign[2]),
        precededByMultiWord: cur?.hasSpace ?? false,
      });
      continue;
    }
    if (!cur) {
      // Env tail did not start with a valid POSIX KEY=VALUE assignment
      // (e.g. argv drift or leading space). Fail closed.
      return null;
    }
    cur.value = `${cur.value} ${token}`;
    cur.hasSpace = true;
  }

  const matches = entries.filter((e) => e.key === "T3CODE_THREAD_ID");
  if (matches.length === 0) return {};
  if (matches.length > 1) return null;
  const match = matches[0];
  if (!match) return {};
  if (
    match.hasSpace ||
    match.precededByMultiWord ||
    match.openQuote !== null ||
    /\s/.test(match.value) ||
    match.value.includes('"') ||
    match.value.includes("'")
  ) {
    return null;
  }
  // If another variable's space-containing value also holds a T3CODE_THREAD_ID=
  // token, fail closed rather than guessing which assignment is real.
  if (
    entries.some(
      (e) =>
        e !== match && e.hasSpace && /(?:^|\s)T3CODE_THREAD_ID=/.test(e.value),
    )
  ) {
    return null;
  }
  return { T3CODE_THREAD_ID: match.value };
}

/**
 * Parses a raw macOS `KERN_PROCARGS2` buffer (`sysctl([CTL_KERN=1,
 * KERN_PROCARGS2=49, pid])`) and extracts ONLY `T3CODE_THREAD_ID`.
 *
 * Exact XNU layout:
 *   - 4-byte signed native-endian `argc` (`0 <= argc <= 65536`)
 *   - NUL-terminated `exec_path` starting at offset 4 (`buf[execEnd] === 0`)
 *   - NUL padding up to the pointer-size alignment boundary relative to offset 4:
 *     `alignedStart = 4 + Math.ceil((execEnd - 4 + 1) / ptrSize) * ptrSize`
 *   - exactly `argc` NUL-terminated `argv` strings starting at `alignedStart`
 *     (each may be empty; never skip NUL bytes past `alignedStart`)
 *   - immediately after `argv[argc - 1]`'s NUL terminator, NUL-terminated
 *     `KEY=VALUE` `envp` strings. Because XNU `KERN_PROCARGS2` has no `envc`
 *     count, when `argv+envp` ends on an exact pointer-size boundary, XNU
 *     trailing `apple[]` startup strings (`ptr_munge=`, `pfz=`, `th_port=`,
 *     `security_config=`, etc.) can follow immediately with zero NUL gap.
 *
 * Restricting extraction to `T3CODE_THREAD_ID` (matching `parseDarwinPsEnv`)
 * guarantees Apple startup keys never leak into the returned map even on an
 * exact 8-byte aligned boundary with zero NUL gap. Returns `{}` if absent,
 * `{ T3CODE_THREAD_ID: value }` if exactly one valid `T3CODE_THREAD_ID`
 * appears before the first NUL separator, or `null` if the buffer is too
 * short, `argc` is invalid, padding bytes in `[execEnd, alignedStart)` are
 * non-zero, `exec_path`/`argv`/`envp` is truncated without a NUL terminator,
 * any entry before the terminating NUL lacks `=` or has an empty key, or
 * duplicate `T3CODE_THREAD_ID` keys appear.
 */
export function parseDarwinProcargs2(
  buf: Buffer,
  endian: "LE" | "BE" = endianness(),
  ptrSize = 8,
): Record<string, string> | null {
  if (buf.length < 8) return null;
  if (!Number.isSafeInteger(ptrSize) || ptrSize <= 0) return null;
  const argc = endian === "BE" ? buf.readInt32BE(0) : buf.readInt32LE(0);
  if (argc < 0 || argc > DARWIN_PROCARGS2_MAX_ARGC) return null;

  // 1. NUL-terminated exec_path starting at offset 4.
  const execEnd = buf.indexOf(0, 4);
  if (execEnd === -1) return null;

  // 2. XNU pads exec_path + its NUL terminator with 0x00 bytes ONLY up to the
  // pointer alignment boundary relative to offset 4. Never skip NULs past
  // alignedStart because an empty argv[0] begins right at alignedStart.
  const alignedStart = 4 + Math.ceil((execEnd - 4 + 1) / ptrSize) * ptrSize;
  if (alignedStart > buf.length) return null;
  for (let i = execEnd; i < alignedStart; i += 1) {
    if (buf[i] !== 0) return null;
  }
  let offset = alignedStart;

  // 3. Walk exactly argc NUL-terminated argv strings (each may be empty).
  for (let i = 0; i < argc; i += 1) {
    if (offset >= buf.length) return null;
    const end = buf.indexOf(0, offset);
    if (end === -1) return null;
    offset = end + 1;
  }

  // 4. Immediately after argv[argc - 1]'s NUL terminator, walk envp entries
  // until the first 0x00 separator (or end of buffer), extracting ONLY
  // T3CODE_THREAD_ID so trailing XNU apple[] keys (e.g. pfz=, ptr_munge=) on
  // an exact 8-byte aligned boundary with zero NUL gap never leak into env.
  const env: Record<string, string> = {};
  let seenT3ThreadId = false;
  while (offset < buf.length) {
    if (buf[offset] === 0) break;
    const end = buf.indexOf(0, offset);
    if (end === -1) return null;
    const entry = buf.subarray(offset, end).toString("utf8");
    offset = end + 1;
    const eq = entry.indexOf("=");
    if (eq <= 0) return null;
    const key = entry.slice(0, eq);
    if (key === "T3CODE_THREAD_ID") {
      if (seenT3ThreadId) return null;
      seenT3ThreadId = true;
      env.T3CODE_THREAD_ID = entry.slice(eq + 1);
    }
  }
  return env;
}

/**
 * Reads an own-UID process's exact NUL-delimited `T3CODE_THREAD_ID` env entry
 * on macOS via `sysctl([CTL_KERN=1, KERN_PROCARGS2=49, pid])` using stock macOS
 * `/usr/bin/osascript -l JavaScript`. Passes the 12-byte native-endian Int32
 * MIB base64-encoded as `argv[0]` (never interpolating `pid` into the script).
 * Returns `null` on any failure so callers fail closed.
 */
export function darwinProcEnv(
  pid: number,
  runOsascript?: (args: string[]) => string | null,
): Record<string, string> | null {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null;
  const mib = Buffer.alloc(12);
  if (endianness() === "BE") {
    mib.writeInt32BE(DARWIN_CTL_KERN, 0);
    mib.writeInt32BE(DARWIN_KERN_PROCARGS2, 4);
    mib.writeInt32BE(pid, 8);
  } else {
    mib.writeInt32LE(DARWIN_CTL_KERN, 0);
    mib.writeInt32LE(DARWIN_KERN_PROCARGS2, 4);
    mib.writeInt32LE(pid, 8);
  }
  const args = [
    "-l",
    "JavaScript",
    "-e",
    DARWIN_PROCARGS2_JXA,
    "--",
    mib.toString("base64"),
  ];
  const execOsascript =
    runOsascript ??
    ((argv: string[]): string | null => {
      try {
        return execFileSync(systemTool("osascript"), argv, {
          encoding: "utf8",
          timeout: T3_PS_TIMEOUT_MS,
          maxBuffer: T3_PS_MAX_BUFFER,
          stdio: ["ignore", "pipe", "ignore"],
        });
      } catch {
        return null;
      }
    });
  const raw = execOsascript(args);
  if (raw === null) return null;
  const b64 = raw.trim();
  if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return null;
  }
  const buf = Buffer.from(b64, "base64");
  if (buf.length < 8 || buf.length > DARWIN_PROCARGS2_MAX_BYTES) return null;
  return parseDarwinProcargs2(buf);
}

function defaultT3CodeProcEnv(
  pid: number,
  platform: NodeJS.Platform,
): Record<string, string> | null {
  if (platform === "linux") return linuxProcEnv(pid);
  if (platform === "darwin") return darwinProcEnv(pid);
  return null;
}

/**
 * #4299: whether `pid` is a provider process T3 Code started for a thread.
 * Claude Code under T3 still writes `~/.claude/sessions/<pid>.json`, so the
 * session scan would otherwise register a second, `claude-code` agent for the
 * same thread. The process env carries `T3CODE_THREAD_ID`; where it cannot be
 * read, the live T3 server among its ancestors says the same.
 */
export function runsUnderT3Code(
  pid: number,
  deps: {
    procEnv?: (pid: number) => Record<string, string> | null;
    ancestors?: (pid: number) => number[];
    /** The live T3 Code server's pid, when one runs. */
    t3ServerPid?: number | null;
    platform?: NodeJS.Platform;
  } = {},
): boolean {
  const readEnv =
    deps.procEnv ??
    ((p: number) => defaultT3CodeProcEnv(p, deps.platform ?? process.platform));
  const env = readEnv(pid);
  if (parseT3CodeThreadId(env?.T3CODE_THREAD_ID?.trim())) return true;
  // A readable env without the thread id is a process T3 did not start, such
  // as a standalone claude in T3's integrated terminal: its ancestors say nothing.
  if (env) return false;
  if (deps.t3ServerPid === undefined || deps.t3ServerPid === null) return false;
  return (deps.ancestors ?? ancestorChain)(pid)
    .slice(1)
    .includes(deps.t3ServerPid);
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isSameOrSubdir(candidate: string, root: string): boolean {
  const canonCandidate = canonicalPath(candidate);
  const canonRoot = canonicalPath(root);
  if (canonCandidate === canonRoot) return true;
  const rel = relative(canonRoot, canonCandidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function inspectT3RuntimeForAttest(t3Home: string, deps: AttestDeps) {
  return inspectT3CodeRuntime(t3Home, {
    isRunning: deps.isRunning ?? isRunning,
    ...(deps.t3codeIsListeningOnPort !== undefined
      ? { isListeningOnPort: deps.t3codeIsListeningOnPort }
      : {}),
    ...(deps.t3codeListeningFamilies !== undefined
      ? { listeningFamilies: deps.t3codeListeningFamilies }
      : {}),
    ...(deps.t3codeProcStart !== undefined
      ? { procStart: deps.t3codeProcStart }
      : deps.procStart !== undefined
        ? { procStart: deps.procStart }
        : {}),
    ...(deps.t3codeProcUid !== undefined
      ? { procUid: deps.t3codeProcUid }
      : {}),
    ...(deps.t3codePlatform !== undefined
      ? { platform: deps.t3codePlatform }
      : {}),
  });
}

/** Canonical T3 Code refusal messages logged under stable event keys. */
export const T3CODE_REFUSALS = {
  t3code_bad_ref: "T3 Code hello agent_ref must be t3code:<threadId>",
  t3code_thread_id_mismatch: "T3 Code hello thread_id mismatch",
  t3code_session_id_mismatch: "T3 Code hello session_id mismatch",
  t3code_missing_codex_meta:
    "T3 Code Codex hello is missing Codex identity metadata",
  t3code_not_running:
    "T3 Code server is not running (missing server-runtime.json)",
  t3code_not_running_short: "T3 Code server is not running",
  t3code_not_descendant:
    "caller is not a descendant of the T3 Code server process",
  t3code_env_unreadable:
    "could not verify caller process T3CODE_THREAD_ID environment",
  t3code_thread_mismatch:
    "caller process T3CODE_THREAD_ID does not match claimed T3 Code thread",
  t3code_token_missing:
    "T3 Code session token is missing; run 'oa-bus install'",
  t3code_token_rejected:
    "T3 Code session token was rejected; run 'oa-bus install'",
  t3code_thread_not_found: "T3 Code thread was not found",
  t3code_cwd_mismatch:
    "caller working directory does not match T3 Code thread workspace",
  t3code_proc_cwd_mismatch:
    "caller process cwd does not match T3 Code thread workspace",
  t3code_no_workspace:
    "could not resolve the T3 Code thread's workspace (no worktreePath, and its project's workspaceRoot was not found)",
} as const;

/** Maps a T3 Code attestation refusal message to a safe, secret-free event key. */
export function t3codeRefusalKey(reason: string): string | undefined {
  for (const [key, text] of Object.entries(T3CODE_REFUSALS)) {
    if (text === reason) {
      if (key === "t3code_not_running_short") return "t3code_not_running";
      if (key === "t3code_proc_cwd_mismatch") return "t3code_cwd_mismatch";
      return key;
    }
  }
  if (
    reason ===
    "t3code-token.json is not bound to a verified T3 Code origin or instance; run 'oa-bus install'"
  ) {
    return "t3code_token_unbound";
  }
  if (
    reason ===
    "t3code-token.json origin does not match running T3 Code server; run 'oa-bus install'"
  ) {
    return "t3code_token_origin_mismatch";
  }
  if (
    reason ===
    "t3code-token.json instance home does not match T3CODE_HOME; run 'oa-bus install'"
  ) {
    return "t3code_token_home_mismatch";
  }
  if (reason === "t3code-token.json must have mode 0600 (run chmod 600)") {
    return "t3code_token_open";
  }
  if (reason.startsWith("t3code-token.json ")) {
    return "t3code_token_invalid";
  }
  if (/^T3 Code server process \d+ is not running$/.test(reason)) {
    return "t3code_not_running";
  }
  if (
    /^T3 Code server process \d+ is not listening /.test(reason) ||
    /^could not verify that T3 Code server process \d+ is listening /.test(
      reason,
    )
  ) {
    return "t3code_not_listening";
  }
  if (
    reason.startsWith("server-runtime.json ") ||
    reason.startsWith("T3 Code userdata ") ||
    reason.startsWith("T3 Code server process ") ||
    reason.startsWith("unsupported server-runtime.json")
  ) {
    return "t3code_runtime_invalid";
  }
  if (
    reason.startsWith("could not verify T3 Code thread via t3_thread_read (")
  ) {
    return "t3code_read_failed";
  }
  if (reason.startsWith("T3 Code thread is ")) {
    return "t3code_thread_closed";
  }
  return undefined;
}

/**
 * Synchronous pre-check for T3 Code attestation: verifies `agent_ref` shape
 * (`t3code:<threadId>`), optional metadata consistency, a live verified
 * `<T3CODE_HOME>/userdata/server-runtime.json`, caller process ancestry under
 * the T3 Code server PID, and caller `T3CODE_THREAD_ID` env binding.
 */
export function attestT3CodeSync(hello: Hello, deps: AttestDeps = {}): Attest {
  const threadId = parseT3CodeAgentRef(hello.agent_ref);
  if (!threadId) {
    return {
      ok: false,
      reason: T3CODE_REFUSALS.t3code_bad_ref,
    };
  }
  if (
    hello.t3code?.thread_id !== undefined &&
    hello.t3code.thread_id !== threadId
  ) {
    return { ok: false, reason: T3CODE_REFUSALS.t3code_thread_id_mismatch };
  }
  if (
    hello.attest.session_id !== undefined &&
    hello.attest.session_id !== threadId &&
    hello.attest.session_id !== hello.agent_ref
  ) {
    return { ok: false, reason: T3CODE_REFUSALS.t3code_session_id_mismatch };
  }
  if (hello.t3code?.provider === "codex" && !hello.codex) {
    return {
      ok: false,
      reason: T3CODE_REFUSALS.t3code_missing_codex_meta,
    };
  }
  if (
    hello.codex?.thread_source &&
    SPAWNED_SOURCES.has(hello.codex.thread_source)
  ) {
    return { ok: false, reason: CODEX_REFUSALS.subagent };
  }
  const t3Home = deps.t3codeHome ?? t3codeHome();
  const runtime = inspectT3RuntimeForAttest(t3Home, deps);
  if (runtime.state === "none") {
    return {
      ok: false,
      reason: T3CODE_REFUSALS.t3code_not_running,
    };
  }
  if (runtime.state === "dead_pid") {
    return {
      ok: false,
      reason: `T3 Code server process ${runtime.runtime.pid} is not running`,
    };
  }
  if (runtime.state === "invalid") {
    return { ok: false, reason: runtime.reason };
  }

  const chain = (deps.ancestors ?? ancestorChain)(hello.pid);
  if (!chain.includes(runtime.runtime.pid)) {
    return {
      ok: false,
      reason: T3CODE_REFUSALS.t3code_not_descendant,
    };
  }

  const platform = deps.t3codePlatform ?? process.platform;
  const readEnv =
    deps.t3codeProcEnv ??
    ((pid: number) => defaultT3CodeProcEnv(pid, platform));
  const callerEnv = readEnv(hello.pid);
  if (callerEnv === null) {
    return {
      ok: false,
      reason: T3CODE_REFUSALS.t3code_env_unreadable,
    };
  }
  if (callerEnv.T3CODE_THREAD_ID?.trim() !== threadId) {
    return {
      ok: false,
      reason: T3CODE_REFUSALS.t3code_thread_mismatch,
    };
  }

  return { ok: true, pid: runtime.runtime.pid };
}

/**
 * Full async T3 Code attestation: verifies the live T3 server PID and listening
 * port from `server-runtime.json`, caller process ancestry and env binding,
 * origin/instance-bound mode-`0600` bearer token, Codex subagent checks when
 * running under Codex, and explicit thread match + workspace binding via
 * `t3_thread_read`. No TTY required.
 */
export async function attestT3Code(
  hello: Hello,
  deps: AttestDeps = {},
): Promise<Attest> {
  const pre = attestT3CodeSync(hello, deps);
  if (!pre.ok) return pre;

  const threadId = parseT3CodeAgentRef(hello.agent_ref);
  if (!threadId) {
    return {
      ok: false,
      reason: T3CODE_REFUSALS.t3code_bad_ref,
    };
  }

  const t3Home = deps.t3codeHome ?? t3codeHome();
  const runtime = inspectT3RuntimeForAttest(t3Home, deps);
  if (runtime.state !== "ok") {
    return {
      ok: false,
      reason:
        runtime.state === "invalid"
          ? runtime.reason
          : T3CODE_REFUSALS.t3code_not_running_short,
    };
  }

  // Preserve full daemon Codex subagent & call attestation even under T3 Code.
  if (hello.t3code?.provider === "codex" || hello.codex !== undefined) {
    if (!hello.codex) {
      return {
        ok: false,
        reason: T3CODE_REFUSALS.t3code_missing_codex_meta,
      };
    }
    let codexCheck = deps.codex;
    if (!codexCheck) {
      defaultCodex ??= codexAttestor();
      codexCheck = defaultCodex;
    }
    const cxAttest = await codexCheck.attest({
      ...hello,
      kind: "codex",
      agent_ref: hello.codex.thread_id,
    });
    if (!cxAttest.ok) {
      return { ok: false, reason: cxAttest.reason };
    }
  }

  const busHomeDir = deps.t3codeBusHome ?? defaultBusHome();
  const tokenInfo = inspectT3CodeToken(busHomeDir);
  if (tokenInfo.state !== "ok") {
    return {
      ok: false,
      reason:
        tokenInfo.state === "none"
          ? T3CODE_REFUSALS.t3code_token_missing
          : tokenInfo.reason,
    };
  }
  const binding = verifyT3CodeTokenForRuntime(
    tokenInfo.record,
    runtime.runtime,
    t3Home,
  );
  if (!binding.ok) {
    return { ok: false, reason: binding.reason };
  }

  const read = await readT3CodeThread({
    runtime: runtime.runtime,
    expectedOrigin: tokenInfo.record.origin,
    token: tokenInfo.record.token,
    threadId,
    timeoutMs: deps.t3codeReadTimeoutMs ?? T3CODE_READ_TIMEOUT_MS,
    fetch: deps.t3codeFetch,
  });
  if (!read.ok) {
    if (read.kind === "unauthorized") {
      return {
        ok: false,
        reason: T3CODE_REFUSALS.t3code_token_rejected,
      };
    }
    if (read.kind === "not_found") {
      return { ok: false, reason: T3CODE_REFUSALS.t3code_thread_not_found };
    }
    return {
      ok: false,
      reason: `could not verify T3 Code thread via t3_thread_read (${read.kind})`,
    };
  }

  if (
    read.thread.status &&
    CLOSED_T3_STATUSES.has(read.thread.status.toLowerCase())
  ) {
    return {
      ok: false,
      reason: `T3 Code thread is ${read.thread.status}`,
    };
  }

  // #4299: the namespace comes from T3's own record of where the thread
  // works, never from the caller's hello.cwd: a project-root thread
  // (worktreePath null) runs in its project's workspaceRoot.
  const workspace = await resolveT3CodeThreadWorkspace({
    runtime: runtime.runtime,
    expectedOrigin: tokenInfo.record.origin,
    token: tokenInfo.record.token,
    thread: read.thread,
    timeoutMs: deps.t3codeReadTimeoutMs ?? T3CODE_READ_TIMEOUT_MS,
    fetch: deps.t3codeFetch,
  });
  if (!workspace.ok) {
    if (workspace.kind === "unauthorized") {
      return { ok: false, reason: T3CODE_REFUSALS.t3code_token_rejected };
    }
    return { ok: false, reason: T3CODE_REFUSALS.t3code_no_workspace };
  }
  const procCwd = deps.t3codeProcCwd ?? cwdOfPid;

  if (workspace.source === "worktree") {
    if (hello.cwd && !isSameOrSubdir(hello.cwd, workspace.cwd)) {
      return {
        ok: false,
        reason: T3CODE_REFUSALS.t3code_cwd_mismatch,
      };
    }
    const osCwd = procCwd(hello.pid);
    if (osCwd !== null && !isSameOrSubdir(osCwd, workspace.cwd)) {
      return {
        ok: false,
        reason: T3CODE_REFUSALS.t3code_proc_cwd_mismatch,
      };
    }
  } else {
    // The MCP process may start in another folder (it can inherit
    // ~/.claude), so hello.cwd says nothing here. The provider process T3
    // started for the thread runs in the workspace: some process between the
    // caller and the T3 server must be in it, by the OS's own word.
    const chain = (deps.ancestors ?? ancestorChain)(hello.pid);
    const serverAt = chain.indexOf(runtime.runtime.pid);
    const below = serverAt === -1 ? [] : chain.slice(0, serverAt);
    const inWorkspace = below.some((p) => {
      const c = procCwd(p);
      return c !== null && isSameOrSubdir(c, workspace.cwd);
    });
    if (!inWorkspace) {
      return {
        ok: false,
        reason: T3CODE_REFUSALS.t3code_proc_cwd_mismatch,
      };
    }
  }

  return {
    ok: true,
    pid: runtime.runtime.pid,
    cwd: workspace.cwd,
    ...(read.thread.title ? { title: read.thread.title } : {}),
    ...(read.thread.titleRenamed === true ? { titleChosen: true } : {}),
  };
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

const FREEHAND_REAL_LOCKS = new Set(["FLOCK", "POSIX", "OFDLCK"]);

/**
 * Returns all PIDs actively holding an advisory lock on
 * `<sessionDir>/.state/session.lock`, `[]` when the file is missing/unheld, or
 * `null` when the OS lock probe fails transiently.
 * On Linux, checks `/proc/locks` first and verifies direct owners via
 * `holdingLinux` (avoiding a full `/proc` fd walk in the common case), falling
 * back to `lockHoldersLinux` only for OFD or inherited locks.
 */
export function freehandSessionLockHolders(
  sessionDir: string,
  opts: { platform?: NodeJS.Platform; procRoot?: string } = {},
): number[] | null {
  const stateDir = join(sessionDir, ".state");
  const lockPath = freehandSessionLockPath(sessionDir);
  try {
    const dirSt = lstatSync(stateDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return [];
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) return [];
  } catch {
    return [];
  }

  const platform = opts.platform ?? process.platform;
  if (platform === "linux") {
    const procRoot = opts.procRoot ?? "/proc";
    let st: { dev: bigint; ino: bigint };
    try {
      st = statSync(lockPath, { bigint: true });
    } catch {
      return [];
    }
    const { major, minor } = devParts(st.dev);
    const want = `${major}:${minor}:${st.ino}`;
    let locksText: string;
    try {
      locksText = readFileSync(join(procRoot, "locks"), "utf8");
    } catch {
      return null;
    }
    const directPids = new Set<number>();
    let matchedAny = false;
    let needsFullScan = false;
    for (const line of locksText.split("\n")) {
      const f = line.trim().split(/\s+/);
      if (!FREEHAND_REAL_LOCKS.has(f[1] ?? "")) continue;
      const [maj, min, ino] = (f[5] ?? "").split(":");
      if (!maj || !min || !ino) continue;
      if (!/^[0-9a-f]+$/i.test(maj + min) || !/^\d+$/.test(ino)) continue;
      if (`${BigInt(`0x${maj}`)}:${BigInt(`0x${min}`)}:${ino}` !== want) {
        continue;
      }
      matchedAny = true;
      const ownerPid = Number(f[4]);
      if (Number.isSafeInteger(ownerPid) && ownerPid > 1) {
        directPids.add(ownerPid);
      } else {
        needsFullScan = true;
      }
    }
    if (!matchedAny) return [];
    const pids = [...directPids];
    const verified = pids.length
      ? holdingLinux(
          pids.map((pid) => ({ pid, file: lockPath })),
          procRoot,
        )
      : [];
    const confirmed: number[] = [];
    pids.forEach((pid, i) => {
      if (verified[i]) confirmed.push(pid);
      else needsFullScan = true;
    });
    if (!needsFullScan) return confirmed;
    const scanned = lockHoldersLinux([lockPath], procRoot);
    return scanned ? (scanned.get(lockPath) ?? []) : null;
  }

  if (platform === "win32") return null;

  let realLock: string;
  try {
    realLock = realpathSync(lockPath);
  } catch {
    return [];
  }
  let out: string;
  try {
    out = execFileSync(systemTool("lsof"), ["-F", "pfnl", lockPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: process.platform === "darwin" ? 6000 : 2000,
    });
  } catch (e) {
    const err = e as {
      status?: number | null;
      signal?: string | null;
      stdout?: unknown;
    };
    if (err.status !== 1 || err.signal !== null) return null;
    out = String(err.stdout ?? "");
  }
  return [...(parseLsofLockedHolders(out).get(realLock) ?? [])];
}

/**
 * Verifies a FreeHand session against `<FREEHAND_HOME>/sessions/<id>/session.json`
 * within the daemon's same-uid local socket trust model (see `bus-daemon/README.md`,
 * matching `attestClaude` and `attestOpenCode`):
 * - Validates `hello.attest.session_id === hello.agent_ref` and that `agent_ref`
 *   is safely inside `FREEHAND_HOME/sessions` (no traversal or symlink escape).
 * - When `pid` is recorded in `session.json`: checks `pid` + `proc_start` (with
 *   strict local-vs-UTC `lstart` matching on macOS) AND either:
 *   (a) direct ancestry to `rec.pid` (hooks, `persistent: false`, or first call before detach), or
 *   (b) a verified detached `python -m freehand mcp _daemon <server>` ancestor bound to this
 *       exact session (same UID, valid persistent `oa-bus` entry in `config.json` pinning
 *       `FREEHAND_SESSION: "${FREEHAND_SESSION}"`, matching `FREEHAND_SESSION` env on Linux,
 *       and an active listening mode-`0600` Unix socket matching the session signature).
 * - When `pid` is absent (older Web/Desktop/CLI builds where `session.lock` is
 *   released between turns and before the first turn): accepts either direct
 *   ancestry to a live loopback `web.json` server or `session.lock` holder, OR
 *   a verified detached `freehand mcp _daemon` ancestor paired with an active
 *   same-UID `session.lock` holder or live loopback `web.json` server.
 * - Always returns the live session/server/lock-holder PID (never `_daemon`),
 *   so exiting sessions are still swept even while `_daemon` idles for 300 s.
 */
function attestFreeHand(hello: Hello, deps: AttestDeps): Attest {
  if (hello.attest.session_id !== hello.agent_ref) {
    return { ok: false, reason: "FreeHand hello session_id mismatch" };
  }
  const fhHome =
    deps.freehandHome ??
    (deps.freehandSessionsDir !== undefined
      ? dirname(deps.freehandSessionsDir)
      : freehandHome());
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
  const rawProcStart = deps.procStart ?? freehandProcStartOf;
  const ancestorsFn = deps.ancestors ?? ancestorChain;
  const persistentDeps = deps.freehandPersistent ?? {};
  const argvCache = new Map<number, string[] | null>();
  const startCache = new Map<number, string | null>();
  const uidCache = new Map<number, FreeHandProcUid | null>();
  let chain: number[];
  if (
    !deps.ancestors &&
    (persistentDeps.platform ?? process.platform) === "win32"
  ) {
    const winChain = winAncestorChain(hello.pid, 12);
    chain = winChain.map((p) => p.pid);
    for (const p of winChain) {
      if (p.creationDate !== null && !startCache.has(p.pid)) {
        startCache.set(p.pid, p.creationDate);
      }
      if (!persistentDeps.procArgv && !argvCache.has(p.pid)) {
        argvCache.set(
          p.pid,
          p.commandLine ? splitWindowsCommandLine(p.commandLine) : null,
        );
      }
    }
  } else {
    chain = ancestorsFn(hello.pid);
  }
  const cachedProcStart = (pid: number): string | null => {
    if (startCache.has(pid)) return startCache.get(pid) ?? null;
    const start = rawProcStart(pid);
    startCache.set(pid, start);
    return start;
  };
  const rawProcUid =
    persistentDeps.procUid ??
    ((pid: number) =>
      defaultFreehandProcUid(pid, {
        ...persistentDeps,
        procStart: cachedProcStart(pid),
      }));
  const procUid = (pid: number): FreeHandProcUid | null => {
    if (uidCache.has(pid)) return uidCache.get(pid) ?? null;
    const uid = rawProcUid(pid);
    uidCache.set(pid, uid);
    return uid;
  };
  const rawProcArgv =
    persistentDeps.procArgv ??
    ((pid: number) => defaultFreehandProcArgv(pid, persistentDeps));
  const cachedProcArgv = (pid: number): string[] | null => {
    if (argvCache.has(pid)) return argvCache.get(pid) ?? null;
    const argv = rawProcArgv(pid);
    argvCache.set(pid, argv);
    return argv;
  };
  const effectivePersistentDeps: FreeHandPersistentDeps = {
    ...persistentDeps,
    procArgv: cachedProcArgv,
    procUid,
    procStart: cachedProcStart,
  };
  const isDaemonPid = (pid: number): boolean => {
    if (pid <= 1) return false;
    const argv = cachedProcArgv(pid);
    return argv !== null && parseFreehandMcpDaemonArgv(argv) !== null;
  };

  const checkPersistent = () =>
    verifyFreehandPersistentDaemon({
      callerPid: hello.pid,
      chain,
      fhHome,
      sessionsDir: dir,
      sessionId: rec.id,
      sessionDir: rec.sessionDir,
      deps: effectivePersistentDeps,
    });

  if (rec.pid !== undefined) {
    const alive = freehandSessionAlive(rec, {
      isRunning: running,
      procStart: cachedProcStart,
    });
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
    if (chain.includes(rec.pid)) {
      if (isDaemonPid(rec.pid)) {
        return {
          ok: false,
          reason: "FreeHand session pid cannot be a persistent MCP daemon",
        };
      }
      const verified = checkPersistent();
      if (verified.state === "invalid") {
        return { ok: false, reason: verified.reason };
      }
      if (verified.state === "ok") {
        const expectedUid = defaultFreehandCurrentUid(persistentDeps);
        if (
          expectedUid === undefined ||
          !freehandUidMatches(procUid(rec.pid), expectedUid)
        ) {
          return {
            ok: false,
            reason: "FreeHand persistent MCP daemon uid mismatch",
          };
        }
        return {
          ok: true,
          cwd: rec.cwd,
          pid: rec.pid,
          ...(verified.role === "artifacts" ? { linkOnly: true as const } : {}),
        };
      }
      if (chain.some((pid) => isDaemonPid(pid))) {
        return {
          ok: false,
          reason:
            "FreeHand persistent MCP daemon is not a valid direct ancestor",
        };
      }
      return { ok: true, cwd: rec.cwd, pid: rec.pid };
    }
    const verified = checkPersistent();
    if (verified.state === "not_daemon") {
      return {
        ok: false,
        reason: "caller is not a descendant of the FreeHand session process",
      };
    }
    if (verified.state === "invalid") {
      return { ok: false, reason: verified.reason };
    }
    if (rec.pid === verified.daemonPid || isDaemonPid(rec.pid)) {
      return {
        ok: false,
        reason: "FreeHand session pid cannot be a persistent MCP daemon",
      };
    }
    const expectedUid = defaultFreehandCurrentUid(persistentDeps);
    if (
      expectedUid === undefined ||
      !freehandUidMatches(procUid(rec.pid), expectedUid)
    ) {
      return {
        ok: false,
        reason: "FreeHand persistent MCP daemon uid mismatch",
      };
    }
    return {
      ok: true,
      cwd: rec.cwd,
      pid: rec.pid,
      ...(verified.role === "artifacts" ? { linkOnly: true as const } : {}),
    };
  }

  // Older FreeHand without `pid` in session.json:
  // Check persistent `_daemon` session binding FIRST — before accepting shared
  // `web.pid` ancestry or ancestral `session.lock` — so Session B's `_daemon`
  // running under the same `freehand web` server can never pass attestation for
  // Session A, and so `_daemon`'s PID can never be attributed as liveness PID.
  const web = readFreeHandWebJson(fhHome, { isRunning: running });
  const verified = checkPersistent();
  if (verified.state === "invalid") {
    return { ok: false, reason: verified.reason };
  }

  if (verified.state === "not_daemon") {
    // Reject if the caller itself is `_daemon` or descends from `_daemon` beyond
    // the max ancestor window, so it cannot bypass session binding via shared
    // `web.pid` or an ancestral lock holder.
    if (chain.some((pid) => isDaemonPid(pid))) {
      return {
        ok: false,
        reason: "FreeHand persistent MCP daemon is not a valid direct ancestor",
      };
    }

    // 1. Direct non-daemon ancestry to live loopback `web.json` server first so
    // `freehandWebRefs` marks the session as Web-hosted even if a server child
    // currently holds `session.lock`.
    if (web !== null && chain.includes(web.pid) && !isDaemonPid(web.pid)) {
      return { ok: true, cwd: rec.cwd, pid: web.pid, webHosted: true };
    }

    // 2. Direct non-daemon ancestry to an active `<sessionDir>/.state/session.lock`
    // holder, strictly excluding any `freehand mcp _daemon` PID.
    const lockCandidates = chain.filter((pid) => pid > 1 && !isDaemonPid(pid));
    const lockHolder =
      lockCandidates.length > 0
        ? (deps.freehandLockHolder ?? defaultFreehandLockHolder)(
            rec.sessionDir,
            lockCandidates,
          )
        : null;
    if (
      lockHolder !== null &&
      lockHolder > 1 &&
      !isDaemonPid(lockHolder) &&
      running(lockHolder)
    ) {
      return { ok: true, cwd: rec.cwd, pid: lockHolder };
    }

    return {
      ok: false,
      reason:
        "FreeHand session has no pid and caller neither holds session lock nor descends from live web.json server",
    };
  }

  // 3. Verified `freehand mcp _daemon <server>` child (either still under
  // `web.pid` / session lock holder or reparented after `freehand mcp` exits):
  // bind liveness to a live same-UID non-daemon `web.json` server or
  // `session.lock` holder (NEVER `verified.daemonPid` or any `_daemon`).
  const expectedUid = defaultFreehandCurrentUid(persistentDeps);
  if (expectedUid === undefined) {
    return {
      ok: false,
      reason: "FreeHand persistent MCP daemon uid mismatch",
    };
  }
  const linkOnly =
    verified.role === "artifacts" ? { linkOnly: true as const } : {};
  const webNonDaemon =
    web !== null && web.pid !== verified.daemonPid && !isDaemonPid(web.pid)
      ? web
      : null;
  const webUidOk =
    webNonDaemon !== null &&
    freehandUidMatches(procUid(webNonDaemon.pid), expectedUid);

  if (webNonDaemon !== null && chain.includes(webNonDaemon.pid)) {
    if (!webUidOk) {
      return {
        ok: false,
        reason: "FreeHand persistent MCP daemon uid mismatch",
      };
    }
    return {
      ok: true,
      cwd: rec.cwd,
      pid: webNonDaemon.pid,
      webHosted: true,
      ...linkOnly,
    };
  }

  const nonDaemonAncestors = chain.filter(
    (pid) =>
      pid > 1 &&
      pid !== hello.pid &&
      pid !== verified.daemonPid &&
      !isDaemonPid(pid),
  );
  if (nonDaemonAncestors.length > 0) {
    const ancestralHolder = (
      deps.freehandLockHolder ?? defaultFreehandLockHolder
    )(rec.sessionDir, nonDaemonAncestors);
    if (
      ancestralHolder !== null &&
      ancestralHolder > 1 &&
      ancestralHolder !== hello.pid &&
      ancestralHolder !== verified.daemonPid &&
      !isDaemonPid(ancestralHolder) &&
      running(ancestralHolder)
    ) {
      if (!freehandUidMatches(procUid(ancestralHolder), expectedUid)) {
        return {
          ok: false,
          reason: "FreeHand persistent MCP daemon uid mismatch",
        };
      }
      if (
        webNonDaemon !== null &&
        webUidOk &&
        (ancestralHolder === webNonDaemon.pid ||
          ancestorsFn(ancestralHolder).includes(webNonDaemon.pid))
      ) {
        return {
          ok: true,
          cwd: rec.cwd,
          pid: webNonDaemon.pid,
          webHosted: true,
          ...linkOnly,
        };
      }
      return { ok: true, cwd: rec.cwd, pid: ancestralHolder, ...linkOnly };
    }
  }

  const rawHolders = (
    deps.freehandLockHolders ??
    ((sd: string) =>
      freehandSessionLockHolders(sd, {
        ...(persistentDeps.platform !== undefined
          ? { platform: persistentDeps.platform }
          : {}),
        ...(persistentDeps.procRoot !== undefined
          ? { procRoot: persistentDeps.procRoot }
          : {}),
      }))
  )(rec.sessionDir);
  if (rawHolders === null) {
    return { ok: false, reason: "FreeHand session lock state unknown" };
  }
  const liveHolders = rawHolders.filter(
    (pid) =>
      pid > 1 &&
      pid !== hello.pid &&
      pid !== verified.daemonPid &&
      !isDaemonPid(pid) &&
      running(pid) &&
      freehandUidMatches(procUid(pid), expectedUid),
  );
  if (webNonDaemon !== null && webUidOk) {
    const webHolder = liveHolders.find(
      (pid) =>
        pid === webNonDaemon.pid || ancestorsFn(pid).includes(webNonDaemon.pid),
    );
    if (webHolder !== undefined) {
      return {
        ok: true,
        cwd: rec.cwd,
        pid: webNonDaemon.pid,
        webHosted: true,
        ...linkOnly,
      };
    }
    const separateHolder = liveHolders[0];
    if (separateHolder !== undefined) {
      return { ok: true, cwd: rec.cwd, pid: separateHolder, ...linkOnly };
    }
    return {
      ok: true,
      cwd: rec.cwd,
      pid: webNonDaemon.pid,
      webHosted: true,
      ...linkOnly,
    };
  }
  const holder = liveHolders[0];
  if (holder !== undefined) {
    return { ok: true, cwd: rec.cwd, pid: holder, ...linkOnly };
  }
  if (webNonDaemon !== null && !webUidOk) {
    return {
      ok: false,
      reason: "FreeHand persistent MCP daemon uid mismatch",
    };
  }
  return {
    ok: false,
    reason:
      "FreeHand session has no pid and neither has an active session lock holder nor a live web.json server",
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
  if (
    winBasename((deps.comm ?? commOf)(hello.pid) ?? "", true) !== expectedComm
  ) {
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
    (pid) => winBasename(comm(pid) ?? "", true) === "opencode",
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

export function commOf(
  pid: number,
  platform: string = process.platform,
): string | null {
  if (platform.startsWith("win32")) {
    const info = winProcessInfo(pid);
    return info ? (info.executablePath ?? (info.name || null)) : null;
  }
  try {
    return (
      execFileSync(systemTool("ps"), ["-o", "comm=", "-p", String(pid)], {
        encoding: "utf8",
        // A timeout reads as null, which ocServiceGone treats as unknown, not gone.
        timeout: platform === "darwin" ? 8000 : 1500,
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
