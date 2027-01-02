import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  ADAPTER_CAPS,
  type DaemonClient,
  Hello,
  HelloRefused,
  isMachineToken,
  LINK_KIND_HEADER,
  LINK_PROOF_ARG,
  LINK_PROOF_HEADER,
  splitWindowsCommandLine,
  systemTool,
  validatedInstanceOrigin,
  winBasename,
  winProcessInfoAsync,
} from "@oa/bus-ipc";
import { AGY_READ_TOOLS } from "./agy-read-tools.ts";
import {
  AGY_META_CONVERSATION,
  AGY_META_ROOT_CONVERSATION,
  type AgyConversation,
  agyHello,
  agySplitBrain,
  agySplitBrainText,
  currentAgyConversations,
  isAgy,
  isAgyConversationId,
  type Proc,
  pidAlive,
  readAgyConversation,
  readLinuxProc,
} from "./antigravity.ts";
import { codexCall, codexHello, TURN_META } from "./codex.ts";
import {
  CODEX_LINK_MS,
  LINK_MS,
  type McpEndpointPath,
  mcpEndpointUrl,
  mcpUrl,
  PROOF_MS,
  PROOFS_MAX,
  UPSTREAM_MS,
  within,
} from "./forward.ts";
import { discoverFreeHandSession, freehandHello } from "./freehand.ts";
import {
  inspectMachineCredential,
  type MachineCredential,
  privateInstanceDir,
} from "./machine-credential.ts";
import { parseAnswer, type Rpc } from "./parse-answer.ts";
import {
  bindPiArtifacts,
  type PiArtifactsPeer,
  piArtifactsPeer,
} from "./pi-artifacts.ts";
import {
  busHome,
  claudeSessionsDir,
  notASession,
  PS_TIMEOUT_MS,
  peerTokenFor,
  procStartOf,
  readSessionFile,
  sessionHello,
  statStartTicks,
} from "./session.ts";
import {
  detectT3CodeThread,
  hasAntigravityEnv,
  t3codeHello,
} from "./t3code.ts";

const execFileAsync = promisify(execFile);

/** OpenCode session id `_meta` key (mirrors server `nativeSessionOf`). */
const OPENCODE_META_SESSION = "ai.opencode/sessionID";

const PROXY_LINK_CAPS = [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin];

function carriesOpenCodeSession(meta: unknown): boolean {
  return (
    meta !== null &&
    typeof meta === "object" &&
    !Array.isArray(meta) &&
    Object.hasOwn(meta, OPENCODE_META_SESSION)
  );
}

/** The call id Codex mints for each call an `exec` makes (the daemon's own test). */
const EXEC_CALL = /^exec-[0-9a-f-]{36}$/;

const MAX_BODY = 16 * 1024 * 1024;
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 50;
// Discovery can make two 5s requests before the 10s token request.
const LOCK_MAX_ATTEMPTS = LOCK_STALE_MS / LOCK_RETRY_MS + 2;

export type { MachineCredential } from "./machine-credential.ts";

export function originOf(hub: string): string {
  const url = new URL(hub);
  if (
    !["ws:", "wss:", "http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error("Invalid Open Artifacts hub URL");
  return url.origin.replace(/^ws(s?):/, "http$1:");
}

export function artifactsAuthLock(home: string, origin: string): string {
  const suffix = createHash("sha256")
    .update(originOf(origin))
    .digest("hex")
    .slice(0, 32);
  return join(home, `mcp-auth-${suffix}.lock`);
}

export function readMachineCredential(
  home: string,
  name?: string,
): MachineCredential | undefined {
  const credential = inspectMachineCredential(home, name);
  return credential === "revoked" ? undefined : credential;
}

/** Diagnose skipped enrollments without including credentials in the report. */
export function instanceCredentialWarnings(home: string): string[] {
  const dir = join(home, "instances");
  const warnings: string[] = [];
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory()) return [`${dir} must be a real directory.`];
    if (process.getuid && st.uid !== process.getuid())
      return [`${dir} must belong to the current user.`];
    if (process.getuid && (st.mode & 0o777) !== 0o700)
      return [`${dir} must have mode 0700. Run chmod 700 on the directory.`];
    for (const file of readdirSync(dir).sort()) {
      if (!/^[a-z0-9-]{1,32}\.json$/.test(file) || file === "main.json")
        continue;
      const name = file.slice(0, -5);
      const path = join(dir, file);
      const stat = lstatSync(path);
      if (stat.isFile() && process.getuid && (stat.mode & 0o777) !== 0o600)
        warnings.push(
          `${path} must have mode 0600. Run chmod 600 on the credential file.`,
        );
      const credential = inspectMachineCredential(home, name);
      if (!credential)
        warnings.push(
          `Instance ${name} has an unreadable or invalid credential file.`,
        );
      if (credential === "revoked")
        warnings.push(
          `Instance ${name}'s credential is revoked. Enroll it again with oa-bus add.`,
        );
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
      warnings.push(`Could not inspect credential files in ${dir}.`);
  }
  return warnings;
}

/** First host label, reserving room for a collision suffix (oa-bus add). */
export function instanceSlug(origin: string): string {
  const host = URL.parse(origin)?.hostname.split(".")[0] ?? "";
  const fit = host
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  return fit && fit !== "main" ? fit : "instance";
}

/** Main wins duplicate origins. Return only routing information, never tokens. */
export function enrolledProxyTargets(
  home: string,
): { origin: string; name?: string }[] {
  const dir = join(home, "instances");
  const names: (string | undefined)[] = [undefined];
  if (privateInstanceDir(dir)) {
    let files: string[] = [];
    try {
      files = readdirSync(dir).sort();
    } catch {
      /* The directory may have been removed. */
    }
    for (const file of files)
      if (/^[a-z0-9-]{1,32}\.json$/.test(file)) names.push(file.slice(0, -5));
  }
  const targets: { origin: string; name?: string }[] = [];
  for (const name of names) {
    const cred = readMachineCredential(home, name);
    if (!cred || cred.open) continue;
    try {
      const origin = mcpUrl(originOf(cred.hub)).origin;
      if (!targets.some((t) => t.origin === origin))
        targets.push({ origin, name });
    } catch {}
  }
  return targets;
}

/**
 * Reads the token only if its enrollment exists, is not revoked, is not
 * group/world-readable (`open === false`), and its `hub` origin matches
 * `expectedOrigin`. Prevents leaking `oa_machine_...` tokens to mismatched
 * origins or trusting insecurely permissioned files.
 */
export function readSafeMachineToken(
  home: string,
  expectedOrigin: string,
  onWarn?: (msg: string) => void,
  name?: string,
): string | undefined {
  const cred = readMachineCredential(home, name);
  if (!cred) return undefined;
  if (cred.open) {
    const file = name
      ? join(home, "instances", `${name}.json`)
      : join(home, "machine.json");
    onWarn?.(`Refusing to use ${file}: credential files must have mode 0600.`);
    return undefined;
  }
  let credOrigin: string;
  try {
    credOrigin = originOf(cred.hub);
  } catch {
    return undefined;
  }
  if (credOrigin !== expectedOrigin) {
    onWarn?.(
      `Refusing to send machine token for ${credOrigin} to mismatched instance ${expectedOrigin}.`,
    );
    return undefined;
  }
  return cred.token;
}

// A stale lock may have multiple waiters. Only the exact owner entry we
// observed can be removed. rmdir cannot remove a new, nonempty lock.
function releaseLock(dir: string, owner: string) {
  try {
    unlinkSync(join(dir, owner));
    rmdirSync(dir);
  } catch {
    // Already released or replaced.
  }
}

/** Reap only dead owners. A slow consent can outlive the stale interval. */
function recoverLock(path: string, staleBefore: number): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink())
      throw new Error(`Refusing to use symlink lockfile: ${path}`);
    if (stat.mtimeMs > staleBefore) return false;
    if (stat.isDirectory()) {
      const [owner, other] = readdirSync(path);
      if (!owner || other) return false;
      const pid = /^([1-9]\d*)-([a-f0-9]{32})$/.exec(owner)?.[1];
      if (!pid || pidAlive(Number(pid))) return false;
      releaseLock(path, owner);
    } else if (stat.isFile()) {
      // Older proxies used a 0600 file at this same path. unlink cannot
      // remove a directory installed by a concurrent waiter.
      const owner = readFileSync(path, "utf8");
      const pid = /^([1-9]\d*):[a-f0-9]{32}\n$/.exec(owner)?.[1];
      if (pid && pidAlive(Number(pid))) return false;
      unlinkSync(path);
    } else return false;
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw e;
  }
}

/**
 * Publish a private directory with a unique owner entry in one rename.
 * A rename cannot replace a nonempty directory. No waiter can observe a
 * half-written PID or steal a live lock because a request took too long.
 */
export async function withCrossProcessLock<T>(
  lockPath: string | undefined,
  fn: () => Promise<T>,
  opts: {
    now?: () => number;
    wait?: (ms: number) => Promise<void>;
    staleMs?: number;
    maxAttempts?: number;
  } = {},
): Promise<T> {
  if (!lockPath) return fn();
  const now = opts.now ?? Date.now;
  const staleMs = opts.staleMs ?? LOCK_STALE_MS;
  const maxAttempts = opts.maxAttempts ?? LOCK_MAX_ATTEMPTS;
  // The timer may be the only handle while the CLI waits for a peer.
  const wait =
    opts.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const owner = `${process.pid}-${randomBytes(16).toString("hex")}`;
  const claim = `${lockPath}.${owner}`;
  mkdirSync(claim, { mode: 0o700 });
  let acquired = false;
  try {
    writeFileSync(join(claim, owner), "", { flag: "wx", mode: 0o600 });
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        renameSync(claim, lockPath);
        acquired = true;
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? "";
        // Existing directory, legacy lockfile, or Windows directory rename.
        if (
          !["EEXIST", "ENOTEMPTY", "ENOTDIR", "EPERM", "EACCES"].includes(code)
        )
          throw e;
        if (!recoverLock(lockPath, now() - staleMs)) await wait(LOCK_RETRY_MS);
      }
    }
    if (!acquired)
      throw new Error(
        `Timed out waiting for cross-process MCP auth lock: ${lockPath}`,
      );
    return await fn();
  } finally {
    releaseLock(acquired ? lockPath : claim, owner);
  }
}

export type TokenStoreDeps = {
  /** Returns the current cached or on-disk token. */
  getToken: () => string | undefined;
  /**
   * Refreshes or reloads the token after a 401 or expiry.
   * Receives the token that failed so the refresher can detect whether another
   * process already rotated the credential on disk.
   */
  refreshToken?: (
    failedToken: string | undefined,
  ) => Promise<string | undefined>;
  /** Optional cross-process lock path for this credential origin. */
  lockPath?: string;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
};

/**
 * Serializes token refreshes across concurrent calls (in-process single-flight)
 * and across concurrent proxy processes (exclusive per-origin lock).
 */
export class SingleFlightTokenStore {
  private current: string | undefined;
  private inFlight: Promise<string | undefined> | null = null;

  constructor(private readonly deps: TokenStoreDeps) {
    this.current = deps.getToken();
  }

  get(): string | undefined {
    const latest = this.deps.getToken();
    if (latest !== this.current) {
      this.current = latest;
    }
    return this.current;
  }

  /**
   * Refreshes the token if it has not already moved past `failedToken`.
   * Concurrent callers share the exact same in-flight refresh Promise.
   */
  async refresh(failedToken: string | undefined): Promise<string | undefined> {
    const latest = this.get();
    if (latest !== undefined && latest !== failedToken) {
      return latest;
    }
    if (this.inFlight) return this.inFlight;

    const run = withCrossProcessLock(
      this.deps.lockPath,
      async () => {
        // Re-check disk after acquiring the cross-process lock: another proxy
        // process may have already refreshed or re-approved the credential.
        const onDisk = this.deps.getToken();
        if (onDisk !== undefined && onDisk !== failedToken) {
          this.current = onDisk;
          return onDisk;
        }
        if (!this.deps.refreshToken) return undefined;
        const next = await this.deps.refreshToken(failedToken);
        if (next && next !== failedToken) {
          this.current = next;
          return next;
        }
        return undefined;
      },
      { now: this.deps.now, wait: this.deps.wait },
    ).finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });

    this.inFlight = run;
    return run;
  }
}

export class MachineRevokedError extends McpError {
  constructor(
    message = "Open Artifacts machine credential was revoked or is invalid. Run 'oa-bus login' to re-approve this machine.",
  ) {
    super(-32001, message);
    this.name = "MachineRevokedError";
  }
}

export class MemoryAuthRequiredError extends McpError {
  constructor(
    message = "Open Artifacts memory credential is missing, expired, or revoked. Authenticate a memory-scoped OAuth grant or PAT for /memory/mcp (main /mcp machine tokens are not accepted on /memory/mcp).",
  ) {
    super(-32001, message);
    this.name = "MemoryAuthRequiredError";
  }
}

export type ArtifactsLinkSession =
  | PiArtifactsPeer
  | {
      /** Stable per-session key used to cache the in-memory proof token (never written to disk). */
      key: string;
      /** Hello frame identifying this exact session to the local oa-bus daemon. */
      hello: Hello;
    };

export type AsyncProc = (
  pid: number,
) =>
  | { ppid: number; name: string }
  | null
  | Promise<{ ppid: number; name: string } | null>;

/** Non-blocking process lookup: Linux `/proc` first, Windows CIM on win32, async `ps` elsewhere. */
async function readProcAsync(
  pid: number,
): Promise<{ ppid: number; name: string } | null> {
  if (process.platform === "win32") {
    const info = await winProcessInfoAsync(pid);
    if (!info) return null;
    const name = info.executablePath ?? info.name;
    return name ? { ppid: info.ppid, name } : null;
  }
  const linux = readLinuxProc(pid);
  if (linux) return linux;
  try {
    const { stdout } = await execFileAsync(
      systemTool("ps"),
      ["-o", "ppid=,comm=", "-p", String(pid)],
      {
        encoding: "utf8",
        timeout: PS_TIMEOUT_MS,
      },
    );
    const m = /^(\d+)\s+(.+)$/.exec(stdout.trim());
    return m ? { ppid: Number(m[1]), name: m[2] as string } : null;
  } catch {
    return null;
  }
}

async function psFieldAsync(
  field: string,
  pid: number,
): Promise<string | null> {
  if (process.platform === "win32") {
    const info = await winProcessInfoAsync(pid);
    if (!info) return null;
    if (field === "lstart") return info.creationDate;
    if (field === "args") return info.commandLine;
    if (field === "comm") return info.executablePath ?? (info.name || null);
    if (field === "ppid") return String(info.ppid);
    return null;
  }
  try {
    const { stdout } = await execFileAsync(
      systemTool("ps"),
      ["-o", `${field}=`, "-p", String(pid)],
      {
        encoding: "utf8",
        timeout: PS_TIMEOUT_MS,
        env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

const pythonExecutable = (path: string) =>
  /^python(?:\d+(?:\.\d+)*)?t?$/i.test(winBasename(path, true));

/** A routing hint. The daemon independently attests ownership of the configured server socket. */
async function isPersistentFreehand(pid: number): Promise<boolean> {
  if (process.platform === "win32") {
    const info = await winProcessInfoAsync(pid);
    if (!info?.commandLine) return false;
    const [exe, moduleFlag, module, mcp, daemon, server, ...extra] =
      splitWindowsCommandLine(info.commandLine);
    return (
      !!exe &&
      pythonExecutable(exe) &&
      moduleFlag === "-m" &&
      module === "freehand" &&
      mcp === "mcp" &&
      daemon === "_daemon" &&
      !!server &&
      extra.length === 0
    );
  }
  if (process.platform === "linux") {
    try {
      const [exe, moduleFlag, module, mcp, daemon, server, end, ...extra] =
        readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      return (
        !!exe &&
        pythonExecutable(exe) &&
        moduleFlag === "-m" &&
        module === "freehand" &&
        mcp === "mcp" &&
        daemon === "_daemon" &&
        !!server &&
        end === "" &&
        extra.length === 0
      );
    } catch {
      return false;
    }
  }
  const args = await psFieldAsync("args", pid);
  const match = args && /^(.*?) -m freehand mcp _daemon (.+)$/.exec(args);
  return (
    !!match?.[1] &&
    pythonExecutable(match[1]) &&
    (!/\s/.test(match[1]) || isFile(match[1]))
  );
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

async function procStartAsync(pid: number): Promise<string | null> {
  return psFieldAsync("lstart", pid);
}

async function claudeProcStartAsync(pid: number): Promise<string | null> {
  if (process.platform !== "linux") return procStartAsync(pid);
  try {
    return statStartTicks(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return null;
  }
}

type AncestorNode = { pid: number; name: string; distance: number };

async function walkAncestorsAsync(
  fromPpid: number,
  proc: Proc | AsyncProc,
): Promise<AncestorNode[]> {
  const out: AncestorNode[] = [];
  let cur = fromPpid;
  for (let i = 0; i < 12 && cur > 1; i += 1) {
    const p = await proc(cur);
    if (!p) break;
    out.push({ pid: cur, name: p.name, distance: i + 1 });
    if (!p.ppid || p.ppid === cur) break;
    cur = p.ppid;
  }
  return out;
}

export type ResolveSessionDeps = {
  home?: string;
  pid?: number;
  ppid?: number;
  proc?: Proc | AsyncProc;
  procStart?: (pid: number) => string | null | Promise<string | null>;
  claudeProcStart?: (pid: number) => string | null | Promise<string | null>;
  sessionsDir?: string;
  ancestors?: (pid: number) => number[] | Promise<number[]>;
  env?: Record<string, string | undefined>;
  onKind?: (kind: string) => void;
  openCodeHello?: (sessionId: string) => Promise<Hello | undefined>;
  persistentFreehand?: (pid: number) => Promise<boolean>;
  userHome?: string;
  cwd?: string;
};

async function resolveAgySession(
  agyPid: number,
  metaRec: Record<string, unknown> | undefined,
  home: string,
  procStart: (pid: number) => string | null | Promise<string | null>,
): Promise<ArtifactsLinkSession | undefined> {
  const hasRoot =
    metaRec !== undefined && Object.hasOwn(metaRec, AGY_META_ROOT_CONVERSATION);
  const named = metaRec?.[AGY_META_CONVERSATION];
  if (named !== undefined && !isAgyConversationId(named)) return undefined;
  // Mirror server `nativeSessionOf`: refuse Antigravity subagents where
  // `root_conversation_id` is present and differs from `conversation_id`,
  // and NEVER fall back to binding the parent conversation when
  // `conversation_id` is omitted alongside `root_conversation_id`.
  if (hasRoot) {
    if (typeof named !== "string") return undefined;
    const root = metaRec?.[AGY_META_ROOT_CONVERSATION];
    if (root !== undefined && root !== named) return undefined;
  }
  const start = await procStart(agyPid);
  let conv: AgyConversation | undefined;
  if (typeof named === "string") {
    conv = readAgyConversation(home, agyPid, named);
  } else if (start !== null) {
    const live = currentAgyConversations(home, agyPid, start);
    if (live.length > 1) return undefined;
    conv = live[0];
  }
  if (!conv || start === null || conv.procStart !== start) return undefined;
  const hello = agyHello(conv, PROXY_LINK_CAPS);
  return hello ? { key: `agy:${conv.conversationId}`, hello } : undefined;
}

async function resolveClaudeSession(
  pid: number,
  claudeAncestors: number[],
  sessionsDir: string,
  claudeProcStart: (pid: number) => string | null | Promise<string | null>,
  cwd: string,
): Promise<ArtifactsLinkSession | undefined> {
  for (const anc of claudeAncestors) {
    const file = readSessionFile(sessionsDir, anc);
    if (file.state === "none") continue;
    // The nearest file owns this process, even when it is not a session or unreadable.
    if (file.state === "unreadable") return undefined;
    const { rec } = file;
    if (notASession(rec)) return undefined;
    if (typeof rec.procStart !== "string") return undefined;
    const start = await claudeProcStart(anc);
    if (!start || rec.procStart !== start) return undefined;
    const socketPath =
      typeof rec.messagingSocketPath === "string"
        ? rec.messagingSocketPath
        : null;
    const peerToken =
      socketPath && peerTokenFor(anc, socketPath, sessionsDir, start);
    const session = {
      pid: anc,
      sessionId: rec.sessionId,
      socketPath,
      peerToken,
      name: typeof rec.name === "string" ? rec.name : `claude-${anc}`,
    };
    const hello = sessionHello(session, pid, cwd, PROXY_LINK_CAPS);
    return { key: `claude:${session.sessionId}`, hello };
  }
  return undefined;
}

/**
 * Identifies the calling harness session so `ArtifactsMcpProxy` can bind a per-session `link_proof`
 * with the local `oa-bus` daemon. Returns `undefined` when no unambiguous
 * session can be attributed (e.g. mixed harness `_meta` keys, Codex
 * subagent/code-mode exec, Antigravity subagent with mismatched
 * `root_conversation_id`, or multiple live Antigravity conversations with no
 * `conversation_id` in `_meta`).
 *
 * When `_meta` carries no harness-specific keys, compares ancestor distance
 * across Claude Code, Antigravity, and FreeHand so a nested harness (e.g.
 * Claude Code inside an Antigravity or FreeHand shell) always resolves to the
 * innermost owning harness and never hijacks an outer harness's identity.
 */
export async function resolveArtifactsLinkSession(
  meta: unknown,
  deps: ResolveSessionDeps = {},
): Promise<ArtifactsLinkSession | undefined> {
  const pid = deps.pid ?? process.pid;
  const ppid = deps.ppid ?? process.ppid;
  const env = deps.env ?? process.env;
  const home = deps.home ?? busHome(env);
  const proc = deps.proc ?? readProcAsync;
  const procStart = deps.procStart ?? procStartAsync;
  const claudeProcStart = deps.claudeProcStart ?? claudeProcStartAsync;
  const sessionsDir = deps.sessionsDir ?? claudeSessionsDir(env);
  const cwd = deps.cwd ?? process.cwd();
  const metaRec =
    meta && typeof meta === "object" && !Array.isArray(meta)
      ? (meta as Record<string, unknown>)
      : undefined;

  // #4110: T3 Code exports T3CODE_THREAD_ID into every provider runtime
  // (Claude SDK, Codex, Pi, ACP/Antigravity, Muse, OpenCode, FreeHand).
  // Attribute the call to `t3code:<threadId>` while still refusing Codex or
  // Antigravity subagents running inside the thread.
  const t3 = detectT3CodeThread(env);
  if (t3) {
    const hasAgyMeta =
      metaRec !== undefined &&
      (Object.hasOwn(metaRec, AGY_META_CONVERSATION) ||
        Object.hasOwn(metaRec, AGY_META_ROOT_CONVERSATION));
    const hasCodexMeta =
      metaRec !== undefined &&
      (Object.hasOwn(metaRec, "threadId") || Object.hasOwn(metaRec, TURN_META));
    const hasOpencodeMeta = carriesOpenCodeSession(metaRec);
    if (Number(hasAgyMeta) + Number(hasCodexMeta) + Number(hasOpencodeMeta) > 1)
      return undefined;
    let codexPayload: Hello["codex"] | undefined;
    let codexCwd: string | undefined;
    if (hasCodexMeta) {
      if (!metaRec || !(TURN_META in metaRec)) return undefined;
      const call = codexCall(meta);
      if ("refuse" in call) return undefined;
      if (EXEC_CALL.test(call.callId)) return undefined;
      codexCwd = call.cwd;
      codexPayload = {
        thread_id: call.threadId,
        call_id: call.callId,
        ppid,
        ...(call.threadSource ? { thread_source: call.threadSource } : {}),
        ...(call.itemId ? { item_id: call.itemId } : {}),
        ...(call.turnId ? { turn_id: call.turnId } : {}),
      };
    }
    if (hasAgyMeta && metaRec) {
      const hasRoot = Object.hasOwn(metaRec, AGY_META_ROOT_CONVERSATION);
      const named = metaRec[AGY_META_CONVERSATION];
      if (named !== undefined && !isAgyConversationId(named)) return undefined;
      if (hasRoot) {
        if (typeof named !== "string") return undefined;
        const root = metaRec[AGY_META_ROOT_CONVERSATION];
        if (root !== undefined && root !== named) return undefined;
      }
    }
    const provider = hasCodexMeta
      ? "codex"
      : hasAgyMeta
        ? "antigravity"
        : hasOpencodeMeta
          ? "opencode"
          : env.OA_BUS_ARTIFACTS_PLUGIN ||
            (hasAntigravityEnv(env)
              ? "antigravity"
              : discoverFreeHandSession(env, deps.userHome ?? homedir())
                ? "freehand"
                : undefined);
    const hello = t3codeHello({
      threadId: t3.threadId,
      pid,
      cwd: codexCwd ?? cwd,
      provider,
      caps: PROXY_LINK_CAPS,
      ...(codexPayload ? { codex: codexPayload } : {}),
    });
    if (hello) {
      deps.onKind?.("t3code");
      return { key: t3.agentRef, hello };
    }
    return undefined;
  }

  // Shared plugin hosts already bind proofs on their session-specific bus
  // connections. Their stdio server can be a descendant of another harness.
  const plugin = env.OA_BUS_ARTIFACTS_PLUGIN;
  if (plugin === "hermes" || plugin === "openclaw") {
    deps.onKind?.(plugin);
    return undefined;
  }

  // Pi and omp only authorize their own MCP children through the extension
  // socket. A shared omp daemon can descend from a different harness.
  if (plugin === "pi" || plugin === "omp") {
    const peer = await piArtifactsPeer(home, ppid);
    deps.onKind?.(peer?.kind ?? plugin);
    return peer;
  }

  // 0. Check explicit harness `_meta` keys first (mirroring server `nativeSessionOf`).
  const hasAgyMeta =
    metaRec !== undefined &&
    (Object.hasOwn(metaRec, AGY_META_CONVERSATION) ||
      Object.hasOwn(metaRec, AGY_META_ROOT_CONVERSATION));
  const hasCodexMeta =
    metaRec !== undefined &&
    (Object.hasOwn(metaRec, "threadId") || Object.hasOwn(metaRec, TURN_META));
  const hasOpencodeMeta = carriesOpenCodeSession(metaRec);

  const metaHarnesses =
    Number(hasAgyMeta) + Number(hasCodexMeta) + Number(hasOpencodeMeta);
  if (metaHarnesses > 1) return undefined;

  // 1. Explicit Codex `_meta`.
  if (hasCodexMeta) {
    if (!metaRec || !(TURN_META in metaRec)) return undefined;
    const call = codexCall(meta);
    if ("refuse" in call) return undefined;
    if (EXEC_CALL.test(call.callId)) return undefined;
    const hello = codexHello(call, pid, ppid, PROXY_LINK_CAPS);
    return hello ? { key: `codex:${call.threadId}`, hello } : undefined;
  }

  if (metaHarnesses === 0) {
    const peer = await piArtifactsPeer(home, ppid);
    if (peer) return peer;
  }

  // Walk process ancestry once (non-blocking) for distance-ordered resolution.
  const chain = await walkAncestorsAsync(ppid, proc);
  if (hasOpencodeMeta) {
    const id = Hello.shape.agent_ref.safeParse(
      metaRec?.[OPENCODE_META_SESSION],
    );
    if (!id.success || !chain.some((n) => basename(n.name) === "opencode"))
      return undefined;
    deps.onKind?.("opencode");
    const hello = await deps.openCodeHello?.(id.data);
    return hello ? { key: `opencode:${hello.agent_ref}`, hello } : undefined;
  }
  // The v1 plugins supply the root session's proof on each tools/call. A
  // shared service can run inside another harness, whose identity is unrelated.
  const parentName = chain[0] && winBasename(chain[0].name, true);
  if (
    !metaHarnesses &&
    (parentName === "opencode" || parentName === "cyberstrike")
  ) {
    deps.onKind?.(parentName);
    return undefined;
  }
  const agyNode = chain.find((n) => isAgy(n.name));

  // 3. Explicit Antigravity `_meta`.
  if (hasAgyMeta) {
    if (!agyNode) return undefined;
    return resolveAgySession(agyNode.pid, metaRec, home, procStart);
  }

  // 4. Process-tree / env resolution ordered by nearest ancestor distance from `pid`.
  const claudePids = deps.ancestors
    ? await deps.ancestors(pid)
    : [pid, ...chain.map((n) => n.pid)];

  let claudeDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < claudePids.length; i += 1) {
    const anc = claudePids[i];
    if (
      anc !== undefined &&
      readSessionFile(sessionsDir, anc).state !== "none"
    ) {
      claudeDist = i;
      break;
    }
  }

  const agyDist = agyNode ? agyNode.distance : Number.POSITIVE_INFINITY;

  const fh = discoverFreeHandSession(env, deps.userHome ?? homedir());
  let freehandDist = Number.POSITIVE_INFINITY;
  if (fh && fh.pid !== undefined) {
    if (fh.pid === pid) {
      freehandDist = 0;
    } else {
      const fhNode = chain.find((n) => n.pid === fh.pid);
      if (fhNode) freehandDist = fhNode.distance;
    }
  }

  // FreeHand spawns persistent servers under python -m freehand mcp _daemon.
  // Its session owner can be outside this tree. The daemon verifies the owner,
  // configured entry and listening Unix socket before accepting the hello.
  if (fh && !Number.isFinite(freehandDist)) {
    for (const node of chain) {
      if (
        pythonExecutable(node.name) &&
        (await (deps.persistentFreehand ?? isPersistentFreehand)(node.pid))
      ) {
        freehandDist = node.distance;
        break;
      }
    }
  }

  const minDist = Math.min(claudeDist, agyDist, freehandDist);

  if (minDist < Number.POSITIVE_INFINITY) {
    if (claudeDist === minDist) {
      return resolveClaudeSession(
        pid,
        claudePids,
        sessionsDir,
        claudeProcStart,
        cwd,
      );
    }
    if (agyDist === minDist && agyNode) {
      return resolveAgySession(agyNode.pid, metaRec, home, procStart);
    }
    if (freehandDist === minDist && fh) {
      const hello = freehandHello(fh, pid, PROXY_LINK_CAPS);
      return { key: `freehand:${fh.id}`, hello };
    }
  }

  // PID-less FreeHand session (e.g. FreeHand Web) when no closer ancestor harness matched.
  if (fh && fh.pid === undefined) {
    const hello = freehandHello(fh, pid, PROXY_LINK_CAPS);
    return { key: `freehand:${fh.id}`, hello };
  }

  return undefined;
}

/** #3520: how the proxy finds the agy above it, and the daemon's record. */
export type AgyGuardDeps = Pick<
  ResolveSessionDeps,
  "home" | "ppid" | "proc" | "procStart"
>;

/** The refusal for a write from a split-brain agy copy, else undefined. */
async function agySplitBrainRefusal(
  params: Record<string, unknown> & { _meta?: unknown },
  deps: AgyGuardDeps,
): Promise<string | undefined> {
  const tool = params.name;
  if (typeof tool === "string" && AGY_READ_TOOLS.has(tool)) return undefined;
  const meta = params._meta as Record<string, unknown> | undefined;
  const ids = [
    meta?.[AGY_META_CONVERSATION],
    meta?.[AGY_META_ROOT_CONVERSATION],
  ];
  // Only agy sends these: other harnesses never pay the process walk.
  if (ids.every((id) => id === undefined)) return undefined;
  const chain = await walkAncestorsAsync(
    deps.ppid ?? process.ppid,
    deps.proc ?? readProcAsync,
  );
  const agy = chain.find((n) => isAgy(n.name));
  if (!agy) return undefined;
  const split = await agySplitBrain(
    deps.home ?? busHome(),
    agy.pid,
    ids,
    deps.procStart ?? procStartOf,
  );
  return (
    split &&
    agySplitBrainText(split, typeof tool === "string" ? tool : "This call")
  );
}

export type ArtifactsProxyDeps = {
  /** #3520: set on the stdio proxies; refuses writes from a split-brain agy. */
  agyGuard?: AgyGuardDeps;
  /** The Open Artifacts instance origin (https, or http on loopback). */
  instance: string;
  /** Target MCP endpoint path (default: `/mcp`; `/memory/mcp` for shared memory #1218). */
  endpoint?: McpEndpointPath;
  instanceName?: string;
  /** Token store (shared machine credential + single-flight refresh). */
  tokens: SingleFlightTokenStore;
  fetch?: typeof fetch;
  upstreamMs?: number;
  desktopAttempt?: string;
  desktopClient?: string;
  clientName?: string;
  /** Called when the server rejects the credential with 401 and refresh cannot recover. */
  onRevoked?: (token: string | undefined) => void;
  /**
   * Connects to the local `oa-bus` daemon for per-session `link_proof` binding.
   * When omitted, calls are forwarded without `X-OA-Agent-Proof-Token`.
   */
  connect?: (hello: Hello) => Promise<DaemonClient>;
  /**
   * Resolves the calling harness session from `tools/call` `_meta` and process
   * context. Defaults to `resolveArtifactsLinkSession`.
   */
  resolveSession?: (
    meta: unknown,
    onKind: (kind: string) => void,
  ) =>
    | ArtifactsLinkSession
    | undefined
    | Promise<ArtifactsLinkSession | undefined>;
  /** Test seam: 32 random bytes for a per-session proof. */
  random?: () => Buffer;
  /** Test seam: daemon `link_proof` reply timeout (default: PROOF_MS). */
  proofMs?: number;
  /** Test seam: total link step timeout (default: LINK_MS). */
  linkMs?: number;
};

type LinkRefusalReason = "wrong_instance" | "not_added" | "revoked";

type LinkRefusal = {
  reason: LinkRefusalReason;
  activeInstance?: string;
  activeOrigin?: string;
  targetInstance?: string;
  targetOrigin?: string;
};

type LinkOutcome = {
  proof?: string;
  kind?: string;
  refusal?: LinkRefusal;
};

function isLinkRefusalReason(reason: unknown): reason is LinkRefusalReason {
  return (
    reason === "wrong_instance" ||
    reason === "not_added" ||
    reason === "revoked"
  );
}

function isReadOnlyMcpTool(name: unknown): boolean {
  return typeof name === "string" && AGY_READ_TOOLS.has(name);
}

function formatEndpoint(name?: string, origin?: string): string | undefined {
  if (name && origin) return `${name} (${origin})`;
  return name ?? origin;
}

function linkRefusalResult(
  refusal: LinkRefusal,
  toolName: unknown,
): {
  isError: true;
  content: [{ type: "text"; text: string }];
  structuredContent: Record<string, string>;
} {
  const toolLabel =
    typeof toolName === "string" && toolName
      ? `Write tool \`${toolName}\` refused`
      : "Write refused";
  const distinctTargetInstance =
    refusal.targetInstance &&
    (refusal.reason !== "wrong_instance" ||
      refusal.targetInstance !== refusal.activeInstance)
      ? refusal.targetInstance
      : undefined;
  const activeOrigin = validatedInstanceOrigin(refusal.activeOrigin);
  const targetOrigin = validatedInstanceOrigin(refusal.targetOrigin);
  const active = formatEndpoint(refusal.activeInstance, activeOrigin);
  const target = formatEndpoint(distinctTargetInstance, targetOrigin);
  let text: string;
  if (refusal.reason === "wrong_instance") {
    const activeLabel = active ?? "a different instance";
    const targetLabel = target ?? "another instance";
    const fix = distinctTargetInstance
      ? `Run \`oa-bus use ${distinctTargetInstance}\` in this folder, switch to a workspace folder bound to \`${distinctTargetInstance}\`, or use the MCP server for \`${refusal.activeInstance ?? "this session's instance"}\`.`
      : targetOrigin
        ? `Enroll ${targetOrigin} with \`oa-bus add ${targetOrigin}\` (or \`oa-bus setup\`), then run \`oa-bus use <instance>\` in this folder or switch to a workspace folder bound to that instance.`
        : `Run \`oa-bus use <instance>\` in this folder (or enroll the target instance with \`oa-bus setup\`), or switch to a workspace folder bound to the target instance.`;
    text = `wrong_instance: ${toolLabel} because this session's active oa-bus instance is ${activeLabel}, not ${targetLabel}. Nothing was written. ${fix}`;
  } else if (refusal.reason === "not_added") {
    const targetLabel = target ?? "the target instance";
    const addArg = targetOrigin ?? "<url>";
    const useHint = distinctTargetInstance
      ? ` and \`oa-bus use ${distinctTargetInstance}\` in this folder`
      : "";
    text = `not_added: ${toolLabel} because target instance ${targetLabel} is not added to oa-bus on this machine${active ? ` (this session's active instance is ${active})` : ""}. Nothing was written. Run \`oa-bus add ${addArg}\` to enroll it${useHint}, or switch to a configured instance.`;
  } else {
    const targetLabel = target ?? "the target instance";
    const addArg = targetOrigin ?? "<url>";
    text = `revoked: ${toolLabel} because this machine's access to ${targetLabel} was revoked${active ? ` (this session's active instance is ${active})` : ""}. Nothing was written. Re-enroll it with \`oa-bus add ${addArg}\` (or \`oa-bus install\`), then retry.`;
  }
  return {
    isError: true,
    content: [{ type: "text", text }],
    structuredContent: {
      error: refusal.reason,
      ...(refusal.activeInstance
        ? { active_instance: refusal.activeInstance }
        : {}),
      ...(activeOrigin ? { active_origin: activeOrigin } : {}),
      ...(distinctTargetInstance
        ? { target_instance: distinctTargetInstance }
        : {}),
      ...(targetOrigin ? { target_origin: targetOrigin } : {}),
    },
  };
}

/** #4443: what one link attempt learned, even when it ran past its budget. */
type LinkSeen = { key?: string; refused?: boolean };

/**
 * Per-machine local stdio MCP proxy for Open Artifacts (#3995).
 *
 * Multiple concurrent harness sessions on the same machine (e.g. two
 * Antigravity sessions or two Claude Code sessions on one Mac) forward `/mcp`
 * calls through this proxy using the single machine-scoped credential stored
 * mode 0600 in `~/.oa-bus/`.
 *
 * On each `tools/call`, when a machine token is available and a local `oa-bus`
 * daemon connector is configured, the proxy resolves the calling session
 * and binds an in-memory
 * per-session proof hash with the daemon within `LINK_MS`/`PROOF_MS` (verifying
 * the daemon lane's hub origin matches `this.url.origin`), and attaches
 * `X-OA-Agent-Proof-Token` and `X-OA-Agent-Link-Kind` to that request (and any
 * 401 refresh retry). Proofs are kept in memory only (never written to disk or
 * logged) and never cross-contaminate concurrent sessions.
 *
 * Scoped must-link invariant (#3593 / #3995): once a harness on `machine:<id>`
 * links, the server marks `machine:<id>:<kind>` as must-link (without locking
 * out unrelated unlinked harnesses or headless callers on the same machine). If
 * the daemon is temporarily down for that harness, the proxy degrades within
 * `LINK_MS` and forwards `X-OA-Agent-Link-Kind` without a proof: reads still
 * succeed, while writes fail closed on the server with a retryable `not_linked`
 * error until a valid proof is bound on a subsequent call. Once the daemon has
 * confirmed a session's proof, a later transient bind failure still sends that
 * same proof (#4443). Only a missing answer counts as transient: any daemon
 * answer that does not bind (including a refused hello) withdraws it.
 *
 * Token refreshes are serialized via SingleFlightTokenStore so concurrent
 * sessions never race or invalidate each other's tokens, and revoking the
 * machine in `Settings > Machines` takes effect immediately.
 */
export class ArtifactsMcpProxy {
  private readonly url: URL;
  private readonly fetchFn: typeof fetch;
  private readonly clientName: string;
  // Per-stdio-process correlation only, never a credential or a link proof.
  private desktopSession?: string;
  /** session key -> its proof; in memory only, never written or logged. */
  private readonly proofs = new Map<string, string>();
  /**
   * #4443: session keys whose proof the daemon confirmed bound. A later
   * re-bind with no answer (slow or unreachable daemon) still sends that
   * proof; the server stays the judge. Any non-binding answer forgets it.
   */
  private readonly confirmed = new Set<string>();

  constructor(private readonly deps: ArtifactsProxyDeps) {
    const endpoint = deps.endpoint ?? "/mcp";
    this.url = mcpEndpointUrl(deps.instance, endpoint);
    this.fetchFn = deps.fetch ?? fetch;
    this.clientName =
      deps.clientName ??
      (endpoint === "/memory/mcp"
        ? "oa-bus-memory-proxy"
        : "oa-bus-artifacts-proxy");
  }

  // A startup hello fetches instructions. Tag only after a real stdio
  // client has initialized and identified itself as the configured app.
  async desktopInitialized(client: string | undefined) {
    const attempt = this.deps.desktopAttempt;
    if (
      !attempt ||
      this.url.pathname !== "/mcp" ||
      !/^[a-f0-9-]{36}$/.test(attempt) ||
      !client
    )
      return;
    const target = this.deps.desktopClient ?? "claude-desktop";
    const names = new Map([
      ["claude-desktop", /^claude(?:[ _-]+(?:for[ _-]+)?desktop|[ _-]+ai)$/i],
      ["claude-code", /^claude[ _-]+code\b/i],
      ["vscode", /^(?:vs\s?code|visual studio code)\b/i],
      ["opencode", /^open[ _-]?code(?:$|[\s_-])/i],
      ["windsurf", /^windsurf(?:$|[\s_-])/i],
      ["cursor", /^cursor(?:$|[\s_-])/i],
      ["codex", /^codex(?:$|[\s_-])/i],
      ["antigravity", /^(?:(?:google )?antigravity|agy)(?:$|[\s_-])/i],
    ]);
    if (!names.get(target)?.test(client)) return;
    this.desktopSession = randomBytes(16).toString("hex");
    this.url.searchParams.set("oa_setup", attempt);
    await this.hello(AbortSignal.timeout(3000), target);
  }

  async hello(
    signal?: AbortSignal,
    clientName = this.clientName,
  ): Promise<{ instructions?: string }> {
    const r = (await this.rpc(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: clientName, version: "0.1.0" },
      },
      signal,
    )) as { instructions?: unknown };
    return typeof r?.instructions === "string"
      ? { instructions: r.instructions }
      : {};
  }

  list(params: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.rpc("tools/list", params, signal);
  }

  async call(
    params: { _meta?: unknown } & Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const refusal =
      this.deps.agyGuard &&
      (await agySplitBrainRefusal(params, this.deps.agyGuard));
    if (refusal)
      return { content: [{ type: "text", text: refusal }], isError: true };
    const firstToken = this.deps.tokens.get();
    // Never dial the daemon or bind/send a proof when no valid machine token is available.
    const link = firstToken ? await this.link(params?._meta) : undefined;
    if (link?.refusal && !isReadOnlyMcpTool(params.name)) {
      return linkRefusalResult(link.refusal, params.name);
    }
    return this.rpc("tools/call", params, signal, link, { token: firstToken });
  }

  private proofFor(sessionKey: string): string {
    let p = this.proofs.get(sessionKey);
    if (p === undefined) {
      p = (this.deps.random?.() ?? randomBytes(32)).toString("base64url");
      if (this.proofs.size >= PROOFS_MAX) {
        const oldest = this.proofs.keys().next().value;
        if (oldest !== undefined) {
          this.proofs.delete(oldest);
          this.confirmed.delete(oldest);
        }
      }
      this.proofs.set(sessionKey, p);
    }
    return p;
  }

  /**
   * Acquires this session's proof once the local daemon confirms `link_proof`
   * was bound on the matching instance origin; returns `{ kind }` (no proof) if
   * a linkable harness session was identified but binding failed or timed out
   * within `LINK_MS`, or `{}` when no linkable harness session applies.
   * Never throws and never logs the proof.
   */
  private async link(meta: unknown): Promise<LinkOutcome> {
    if (!this.deps.connect) return {};
    let resolvedKind: string | undefined;
    const seen: LinkSeen = {};
    const budget =
      meta && typeof meta === "object" && Object.hasOwn(meta, TURN_META)
        ? CODEX_LINK_MS
        : LINK_MS;
    const result = await within<
      Pick<DaemonClient, "close">,
      LinkOutcome | undefined
    >(this.deps.linkMs ?? budget, (st) =>
      this.openLink(
        meta,
        st,
        (k) => {
          resolvedKind = k;
        },
        seen,
      ),
    );
    if (result?.proof) return result;
    const out = result ?? (resolvedKind ? { kind: resolvedKind } : {});
    // #4443: a slow or unreachable daemon is not a refusal. Keep sending the
    // proof this session already bound instead of none at all.
    const key = seen.key;
    if (key === undefined || seen.refused) return out;
    const proof = this.confirmed.has(key) ? this.proofs.get(key) : undefined;
    return proof ? { ...out, proof } : out;
  }

  /** #4443: the daemon answered and did not bind; stop vouching for this session. */
  private refuse(key: string, seen: LinkSeen): void {
    seen.refused = true;
    this.confirmed.delete(key);
  }

  private async openLink(
    meta: unknown,
    st: { client?: Pick<DaemonClient, "close">; late?: boolean },
    onKind: (kind: string) => void,
    seen: LinkSeen = {},
  ): Promise<LinkOutcome> {
    const connect = this.deps.connect;
    if (!connect) return {};
    let kind: string | undefined;
    try {
      const recognized = (k: string) => {
        kind = k;
        onKind(k);
      };
      const session = this.deps.resolveSession
        ? await this.deps.resolveSession(meta, recognized)
        : await resolveArtifactsLinkSession(meta, { onKind: recognized });
      if (!session) return kind ? { kind } : {};
      if ("socket" in session) {
        recognized(session.kind);
        if (st.late) return { kind };
        const controller = new AbortController();
        st.client = { close: () => controller.abort() };
        const r = await bindPiArtifacts(
          session,
          this.url.origin,
          (key) => {
            // #4463: known once the host named its generation.
            seen.key = key;
            return this.proofFor(key);
          },
          controller.signal,
        );
        if (r.proof && seen.key !== undefined) {
          this.confirmed.add(seen.key);
          return st.late ? { kind } : { kind, proof: r.proof };
        }
        if (r.refused && seen.key !== undefined) this.refuse(seen.key, seen);
        return { kind };
      }
      kind = session.hello.kind;
      onKind(kind);
      seen.key = session.key;
      if (st.late) return { kind };
      const client = await connect(session.hello);
      st.client = client;
      if (st.late) {
        client.close();
        return { kind };
      }
      const caps = client.welcome.caps;
      if (
        !Array.isArray(caps) ||
        !PROXY_LINK_CAPS.every((cap) => caps.includes(cap))
      ) {
        return { kind };
      }
      const proof = this.proofFor(session.key);
      const hash = createHash("sha256").update(proof).digest("hex");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const r = await Promise.race([
          client.request({
            type: "link_proof",
            hash,
            origin: this.url.origin,
            instance: this.deps.instanceName ?? "main",
          }),
          new Promise<never>((_, rej) => {
            timer = setTimeout(
              () => rej(new Error("slow")),
              this.deps.proofMs ?? PROOF_MS,
            );
            timer.unref?.();
          }),
        ]);
        if (r.type === "link_proofed" && r.bound) {
          // Bound even when it lands after the budget: the next call can use it.
          this.confirmed.add(session.key);
          return st.late ? { kind } : { proof, kind };
        }
        // Any answer but a bind is a refusal, even one that lands late.
        this.refuse(session.key, seen);
        if (r.type === "link_proofed" && isLinkRefusalReason(r.reason)) {
          // Only fall back to this.deps.instanceName when talking to an older
          // daemon that omitted active_instance, and never fall back to "main"
          // on wrong_instance (the session may already be on main targeting an
          // unenrolled origin).
          const fallbackTargetInstance =
            r.active_instance === undefined &&
            (r.reason !== "wrong_instance" || this.deps.instanceName !== "main")
              ? this.deps.instanceName
              : undefined;
          const candidateTarget = r.target_instance ?? fallbackTargetInstance;
          const targetInstance =
            r.reason === "wrong_instance" &&
            candidateTarget !== undefined &&
            candidateTarget === r.active_instance
              ? undefined
              : candidateTarget;
          const activeOrigin = validatedInstanceOrigin(r.active_origin);
          const targetOrigin =
            validatedInstanceOrigin(r.target_origin) ??
            validatedInstanceOrigin(this.url.origin);
          const refusal: LinkRefusal = {
            reason: r.reason,
            ...(r.active_instance ? { activeInstance: r.active_instance } : {}),
            ...(activeOrigin ? { activeOrigin } : {}),
            ...(targetInstance ? { targetInstance } : {}),
            ...(targetOrigin ? { targetOrigin } : {}),
          };
          return { kind, refusal };
        }
        return { kind };
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      // The daemon no longer attests this session: never fall back (#4443).
      if (e instanceof HelloRefused && seen.key !== undefined)
        this.refuse(seen.key, seen);
      return kind ? { kind } : {};
    } finally {
      st.client?.close();
    }
  }

  private async rpc(
    method: string,
    params: unknown,
    signal?: AbortSignal,
    link?: LinkOutcome,
    prechecked?: { token: string | undefined },
  ): Promise<unknown> {
    const firstToken = prechecked ? prechecked.token : this.deps.tokens.get();
    const res = await this.send(method, params, firstToken, signal, link);
    if (res.status === 401) {
      const nextToken = await this.deps.tokens.refresh(firstToken);
      if (nextToken && nextToken !== firstToken) {
        const retryLink =
          link === undefined && method === "tools/call"
            ? await this.link(
                (params as { _meta?: unknown } | undefined)?._meta,
              )
            : link;
        if (
          method === "tools/call" &&
          retryLink?.refusal &&
          !isReadOnlyMcpTool((params as { name?: unknown } | undefined)?.name)
        ) {
          return linkRefusalResult(
            retryLink.refusal,
            (params as { name?: unknown } | undefined)?.name,
          );
        }
        const retry = await this.send(
          method,
          params,
          nextToken,
          signal,
          retryLink,
        );
        if (retry.status === 401) {
          this.deps.onRevoked?.(nextToken);
          throw this.url.pathname === "/memory/mcp"
            ? new MemoryAuthRequiredError()
            : new MachineRevokedError();
        }
        return this.decode(retry);
      }
      this.deps.onRevoked?.(firstToken);
      throw this.url.pathname === "/memory/mcp"
        ? new MemoryAuthRequiredError()
        : new MachineRevokedError();
    }
    return this.decode(res);
  }

  private async send(
    method: string,
    params: unknown,
    token: string | undefined,
    signal?: AbortSignal,
    link?: LinkOutcome,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const trimmedToken = token?.trim();
    if (trimmedToken) {
      // #3847: never send main /mcp machine credentials to /memory/mcp
      // (trim whitespace first so whitespace-prefixed machine tokens can never bypass).
      if (
        this.url.pathname === "/memory/mcp" &&
        (trimmedToken.startsWith("oa_machine_") || isMachineToken(trimmedToken))
      ) {
        throw new MemoryAuthRequiredError(
          "Refusing to send a main /mcp machine token to /memory/mcp; configure a memory-scoped OAuth credential or PAT.",
        );
      }
      headers.authorization = `Bearer ${trimmedToken}`;
      if (link?.proof) headers[LINK_PROOF_HEADER] = link.proof;
      if (link?.kind) headers[LINK_KIND_HEADER] = link.kind;
    }
    // Native OpenCode plugins bind on their long-lived daemon connection and
    // attach a bearer proof to this single call. Send it only with machine auth.
    if (
      method === "tools/call" &&
      params &&
      typeof params === "object" &&
      "arguments" in params
    ) {
      const args = params.arguments;
      if (args && typeof args === "object" && LINK_PROOF_ARG in args) {
        const { [LINK_PROOF_ARG]: native, ...rest } = args;
        const meta = "_meta" in params ? params._meta : undefined;
        const openCodeV2 = carriesOpenCodeSession(meta);
        const nativeHost =
          link?.kind === "opencode" ||
          link?.kind === "cyberstrike" ||
          link?.kind === "hermes" ||
          link?.kind === "openclaw";
        // The plugin binds this audience on its attested daemon connection.
        const proof =
          native &&
          typeof native === "object" &&
          "origin" in native &&
          native.origin === this.url.origin &&
          "proof" in native &&
          typeof native.proof === "string"
            ? native.proof
            : undefined;
        const promote =
          token &&
          !link?.proof &&
          !openCodeV2 &&
          nativeHost &&
          proof !== undefined &&
          /^[A-Za-z0-9_-]{43}$/.test(proof);
        params = { ...params, arguments: rest };
        if (promote) headers[LINK_PROOF_HEADER] = proof;
      }
    }
    const timeout = AbortSignal.timeout(this.deps.upstreamMs ?? UPSTREAM_MS);
    if (this.desktopSession && method === "tools/call")
      headers["X-OA-Desktop-Session"] = this.desktopSession;
    const res = await this.fetchFn(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (
      res.type === "opaqueredirect" ||
      (res.status >= 300 && res.status < 400)
    ) {
      throw new Error(
        `Open Artifacts answered with a redirect, but ${this.url.pathname} never redirects. Check your oa-bus instance URL.`,
      );
    }
    return res;
  }

  private async decode(res: Response): Promise<unknown> {
    if (!res.ok)
      throw new Error(`Open Artifacts answered with HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_BODY)
      throw new Error("Open Artifacts' answer is too large");
    let msg: Rpc | undefined;
    try {
      msg = parseAnswer(
        text,
        (res.headers.get("content-type") ?? "").includes("text/event-stream"),
      );
    } catch {}
    if (!msg)
      throw new Error("Open Artifacts' answer was not a JSON-RPC message");
    if (msg.error !== undefined) {
      const e = msg.error as {
        code?: number;
        message?: string;
        data?: unknown;
      };
      throw new McpError(e.code ?? -32603, e.message ?? "error", e.data);
    }
    return msg.result;
  }
}

/**
 * Probes whether an Open Artifacts instance exposes `/memory/mcp`.
 * Checks RFC 9728 protected-resource metadata at
 * `/.well-known/oauth-protected-resource/memory/mcp` with `redirect: "manual"`
 * and fails closed (`false`) on 404, non-200, redirect, timeout, or bad JSON
 * so older installs without `/memory/mcp` have zero regressions (#1218).
 */
export async function probeMemoryEndpoint(
  instance: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 2000,
): Promise<boolean> {
  let memoryUrl: URL;
  try {
    memoryUrl = mcpEndpointUrl(instance, "/memory/mcp");
  } catch {
    return false;
  }
  const metaUrl = new URL(
    "/.well-known/oauth-protected-resource/memory/mcp",
    memoryUrl.origin,
  );
  try {
    const res = await fetchFn(metaUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { resource?: unknown };
    return body?.resource === memoryUrl.href;
  } catch {
    return false;
  }
}
