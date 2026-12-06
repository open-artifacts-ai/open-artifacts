import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  ADAPTER_CAPS,
  type DaemonClient,
  type Hello,
  LINK_PROOF_HEADER,
} from "@oa/bus-ipc";
import {
  AGY_META_CONVERSATION,
  type AgyConversation,
  agyHello,
  currentAgyConversations,
  findAgy,
  isAgyConversationId,
  type Proc,
  readAgyConversation,
  readProc,
} from "./antigravity.ts";
import { codexCall, codexHello, TURN_META } from "./codex.ts";
import {
  LINK_MS,
  mcpUrl,
  PROOF_MS,
  PROOFS_MAX,
  UPSTREAM_MS,
  within,
} from "./forward.ts";
import { discoverFreeHandSession, freehandHello } from "./freehand.ts";
import {
  ancestorChain,
  busHome,
  claudeProcStartOf,
  claudeSessionsDir,
  lookupSession,
  procStartOf,
  sessionHello,
} from "./session.ts";

/** The call id Codex mints for each call an `exec` makes (the daemon's own test). */
const EXEC_CALL = /^exec-[0-9a-f-]{36}$/;

const MAX_BODY = 16 * 1024 * 1024;
const LOCK_STALE_MS = 30_000;
const LOCK_MAX_ATTEMPTS = 40;
const LOCK_RETRY_MS = 50;

type Rpc = { id?: unknown; result?: unknown; error?: unknown };

function parseAnswer(text: string, sse: boolean): Rpc | undefined {
  if (!sse) return JSON.parse(text) as Rpc;
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const m = JSON.parse(data) as Rpc;
      if (m.id === 1 && (m.result !== undefined || m.error !== undefined))
        return m;
    } catch {}
  }
  return undefined;
}

export type MachineCredential = {
  hub: string;
  label: string;
  token: string;
  /** True when the file is readable by group or others (not 0600). */
  open: boolean;
};

export function originOf(hub: string): string {
  return new URL(hub.replace(/^ws(s?):/, "http$1:")).origin;
}

/**
 * Reads `~/.oa-bus/machine.json` and returns the machine credential if valid
 * and not marked revoked (`~/.oa-bus/revoked`).
 * Never logs or prints `token`.
 */
export function readMachineCredential(
  home: string,
): MachineCredential | undefined {
  if (existsSync(join(home, "revoked"))) return undefined;
  const file = join(home, "machine.json");
  let text: string;
  let mode: number;
  try {
    mode = statSync(file).mode;
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    const m = JSON.parse(text) as Record<string, unknown>;
    if (
      typeof m.hub === "string" &&
      typeof m.label === "string" &&
      typeof m.machine_token === "string" &&
      m.machine_token.startsWith("oa_machine_")
    ) {
      return {
        hub: m.hub,
        label: m.label,
        token: m.machine_token,
        open: process.platform !== "win32" && (mode & 0o077) !== 0,
      };
    }
  } catch {}
  return undefined;
}

/**
 * Reads the machine token only if `machine.json` exists, is not revoked, is not
 * group/world-readable (`open === false`), and its `hub` origin matches
 * `expectedOrigin`. Prevents leaking `oa_machine_...` tokens to mismatched
 * origins or trusting insecurely permissioned files.
 */
export function readSafeMachineToken(
  home: string,
  expectedOrigin: string,
  onWarn?: (msg: string) => void,
): string | undefined {
  const cred = readMachineCredential(home);
  if (!cred) return undefined;
  if (cred.open) {
    onWarn?.(
      `Refusing to use ${join(home, "machine.json")}: file permissions are too open. Run 'chmod 600 ${join(home, "machine.json")}'.`,
    );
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

/**
 * Acquires an exclusive lockfile (mode 0600) across processes so concurrent
 * proxy instances on the same machine serialize token refreshes.
 * Fails closed on timeout or symlink lockfiles; verifies ownership nonce
 * before unlinking and recovers stale locks via atomic rename.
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
  const wait =
    opts.wait ??
    ((ms: number) =>
      new Promise<void>((r) => {
        const t = setTimeout(r, ms);
        t.unref?.();
      }));

  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const nonce = `${process.pid}:${randomBytes(16).toString("hex")}\n`;
  const flags =
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_WRONLY |
    (constants.O_NOFOLLOW ?? 0);

  let acquired = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const fd = openSync(lockPath, flags, 0o600);
      try {
        writeSync(fd, nonce);
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new Error(`Refusing to use symlink lockfile: ${lockPath}`);
      }
      if (code !== "EEXIST") throw e;
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(lockPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to use symlink lockfile: ${lockPath}`);
      }
      if (now() - st.mtimeMs >= staleMs) {
        const stalePath = `${lockPath}.stale.${randomBytes(8).toString("hex")}`;
        try {
          renameSync(lockPath, stalePath);
          try {
            unlinkSync(stalePath);
          } catch {}
        } catch {
          // Another waiter already recovered or unlocked it.
        }
        continue;
      }
      await wait(LOCK_RETRY_MS);
    }
  }
  if (!acquired) {
    throw new Error(
      `Timed out waiting for cross-process MCP auth lock: ${lockPath}`,
    );
  }
  try {
    return await fn();
  } finally {
    try {
      const st = lstatSync(lockPath);
      if (!st.isSymbolicLink() && readFileSync(lockPath, "utf8") === nonce) {
        unlinkSync(lockPath);
      }
    } catch {}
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
  /** Optional cross-process lockfile path (e.g. `~/.oa-bus/mcp-auth.lock`). */
  lockPath?: string;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
};

/**
 * Serializes token refreshes across concurrent calls (in-process single-flight)
 * and across concurrent proxy processes (exclusive 0600 lockfile).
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
    if (this.current !== undefined && this.current !== failedToken) {
      return this.current;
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

export type ArtifactsLinkSession = {
  /** Stable per-session key used to cache the in-memory proof token (never written to disk). */
  key: string;
  /** Hello frame identifying this exact session to the local oa-bus daemon. */
  hello: Hello;
};

export type ResolveSessionDeps = {
  home?: string;
  pid?: number;
  ppid?: number;
  proc?: Proc;
  procStart?: (pid: number) => string | null;
  claudeProcStart?: (pid: number) => string | null;
  sessionsDir?: string;
  ancestors?: (pid: number) => number[];
  env?: Record<string, string | undefined>;
  userHome?: string;
  cwd?: string;
};

/**
 * Identifies the calling harness session (Codex, Antigravity, FreeHand, or
 * Claude Code) so `ArtifactsMcpProxy` can bind a per-session `link_proof`
 * with the local `oa-bus` daemon. Returns `undefined` when no unambiguous
 * session can be attributed (e.g. Codex subagent/code-mode exec, or multiple
 * live Antigravity conversations with no conversation_id in `_meta`).
 */
export function resolveArtifactsLinkSession(
  meta: unknown,
  deps: ResolveSessionDeps = {},
): ArtifactsLinkSession | undefined {
  const pid = deps.pid ?? process.pid;
  const ppid = deps.ppid ?? process.ppid;
  const env = deps.env ?? process.env;
  const home = deps.home ?? busHome(env);
  const metaRec =
    meta && typeof meta === "object" && !Array.isArray(meta)
      ? (meta as Record<string, unknown>)
      : undefined;

  // 1. Codex: _meta carries x-codex-turn-metadata (plus threadId/callId).
  if (metaRec && TURN_META in metaRec) {
    const call = codexCall(meta);
    if ("refuse" in call) return undefined;
    if (EXEC_CALL.test(call.callId)) return undefined;
    const hello = codexHello(call, pid, ppid, [ADAPTER_CAPS.link]);
    return hello ? { key: `codex:${call.threadId}`, hello } : undefined;
  }

  // 2. Antigravity (agy CLI or Antigravity Desktop language_server).
  const proc = deps.proc ?? readProc;
  const agyPid = findAgy(ppid, proc);
  if (agyPid !== undefined) {
    const start = (deps.procStart ?? procStartOf)(agyPid);
    const named = metaRec?.[AGY_META_CONVERSATION];
    if (named !== undefined && !isAgyConversationId(named)) return undefined;
    let conv: AgyConversation | undefined;
    if (typeof named === "string") {
      conv = readAgyConversation(home, agyPid, named);
    } else if (start !== null) {
      const live = currentAgyConversations(home, agyPid, start);
      if (live.length > 1) return undefined;
      conv = live[0];
    }
    if (!conv || start === null || conv.procStart !== start) return undefined;
    const hello = agyHello(conv, [ADAPTER_CAPS.link]);
    return hello ? { key: `agy:${conv.conversationId}`, hello } : undefined;
  }

  // 3. FreeHand (FREEHAND_SESSION pointing inside $FREEHAND_HOME/sessions).
  const fh = discoverFreeHandSession(env, deps.userHome ?? homedir());
  if (fh) {
    const hello = freehandHello(fh, pid, [ADAPTER_CAPS.link]);
    return { key: `freehand:${fh.id}`, hello };
  }

  // 4. Claude Code (nearest ancestor session file in ~/.claude/sessions).
  const claude = lookupSession(pid, {
    sessionsDir: deps.sessionsDir ?? claudeSessionsDir(env),
    ancestors: deps.ancestors ?? ancestorChain,
    procStart: deps.claudeProcStart ?? claudeProcStartOf,
  });
  if (claude.ok) {
    const hello = sessionHello(claude.session, pid, deps.cwd ?? process.cwd(), [
      ADAPTER_CAPS.link,
    ]);
    return { key: `claude:${claude.session.sessionId}`, hello };
  }

  return undefined;
}

export type ArtifactsProxyDeps = {
  /** The Open Artifacts instance origin (https, or http on loopback). */
  instance: string;
  /** Token store (shared machine credential + single-flight refresh). */
  tokens: SingleFlightTokenStore;
  fetch?: typeof fetch;
  upstreamMs?: number;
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
  resolveSession?: (meta: unknown) => ArtifactsLinkSession | undefined;
  /** Test seam: 32 random bytes for a per-session proof. */
  random?: () => Buffer;
  /** Test seam: daemon `link_proof` reply timeout (default: PROOF_MS). */
  proofMs?: number;
  /** Test seam: total link step timeout (default: LINK_MS). */
  linkMs?: number;
};

/**
 * Per-machine local stdio MCP proxy for Open Artifacts (#3995).
 *
 * Multiple concurrent harness sessions on the same machine (e.g. two
 * Antigravity sessions or two Claude Code sessions on one Mac) forward `/mcp`
 * calls through this proxy using the single machine-scoped credential stored
 * mode 0600 in `~/.oa-bus/`.
 *
 * On each `tools/call`, when a local `oa-bus` daemon connector is configured,
 * the proxy resolves the calling session (Antigravity, Codex, FreeHand, or
 * Claude Code), binds an in-memory per-session proof hash with the daemon
 * within `LINK_MS`/`PROOF_MS`, and attaches `X-OA-Agent-Proof-Token` to that
 * request (and any 401 refresh retry). Proofs are kept in memory only (never
 * written to disk or logged) and never cross-contaminate concurrent sessions.
 *
 * Must-link invariant (#3593): once any session on `machine:<id>` links, the
 * server marks `machine:<id>` as must-link. If the daemon is temporarily down
 * or a session cannot be attributed, the proxy degrades within `LINK_MS` and
 * forwards without a proof header: reads still succeed, while writes fail
 * closed on the server with a retryable `not_linked` error until a valid proof
 * is bound on a subsequent call.
 *
 * Token refreshes are serialized via SingleFlightTokenStore so concurrent
 * sessions never race or invalidate each other's tokens, and revoking the
 * machine in `Settings > Machines` takes effect immediately.
 */
export class ArtifactsMcpProxy {
  private readonly url: URL;
  private readonly fetchFn: typeof fetch;
  private readonly clientName: string;
  /** session key -> its proof; in memory only, never written or logged. */
  private readonly proofs = new Map<string, string>();

  constructor(private readonly deps: ArtifactsProxyDeps) {
    this.url = mcpUrl(deps.instance);
    this.fetchFn = deps.fetch ?? fetch;
    this.clientName = deps.clientName ?? "oa-bus-artifacts-proxy";
  }

  async hello(signal?: AbortSignal): Promise<{ instructions?: string }> {
    const r = (await this.rpc(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: this.clientName, version: "0.1.0" },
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
    const proof = await this.link(params?._meta);
    return this.rpc("tools/call", params, signal, proof);
  }

  private proofFor(sessionKey: string): string {
    let p = this.proofs.get(sessionKey);
    if (p === undefined) {
      p = (this.deps.random?.() ?? randomBytes(32)).toString("base64url");
      if (this.proofs.size >= PROOFS_MAX) {
        const oldest = this.proofs.keys().next().value;
        if (oldest !== undefined) this.proofs.delete(oldest);
      }
      this.proofs.set(sessionKey, p);
    }
    return p;
  }

  /**
   * Acquires this session's proof once the local daemon confirms `link_proof`
   * was bound; returns `undefined` on any failure or timeout within `LINK_MS`.
   * Never throws and never logs the proof.
   */
  private async link(meta: unknown): Promise<string | undefined> {
    if (!this.deps.connect) return undefined;
    return within<DaemonClient, string | undefined>(
      this.deps.linkMs ?? LINK_MS,
      (st) => this.openLink(meta, st),
    );
  }

  private async openLink(
    meta: unknown,
    st: { client?: DaemonClient; late?: boolean },
  ): Promise<string | undefined> {
    const connect = this.deps.connect;
    if (!connect) return undefined;
    try {
      const session = (this.deps.resolveSession ?? resolveArtifactsLinkSession)(
        meta,
      );
      if (!session || st.late) return undefined;
      const client = await connect(session.hello);
      st.client = client;
      if (st.late) {
        client.close();
        return undefined;
      }
      const caps = client.welcome.caps;
      if (!Array.isArray(caps) || !caps.includes(ADAPTER_CAPS.link)) {
        return undefined;
      }
      const proof = this.proofFor(session.key);
      const hash = createHash("sha256").update(proof).digest("hex");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const r = await Promise.race([
          client.request({ type: "link_proof", hash }),
          new Promise<never>((_, rej) => {
            timer = setTimeout(
              () => rej(new Error("slow")),
              this.deps.proofMs ?? PROOF_MS,
            );
            timer.unref?.();
          }),
        ]);
        return r.type === "link_proofed" && r.bound && !st.late
          ? proof
          : undefined;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return undefined;
    } finally {
      st.client?.close();
    }
  }

  private async rpc(
    method: string,
    params: unknown,
    signal?: AbortSignal,
    proof?: string,
  ): Promise<unknown> {
    const firstToken = this.deps.tokens.get();
    const res = await this.send(method, params, firstToken, signal, proof);
    if (res.status === 401) {
      const nextToken = await this.deps.tokens.refresh(firstToken);
      if (nextToken && nextToken !== firstToken) {
        const retry = await this.send(method, params, nextToken, signal, proof);
        if (retry.status === 401) {
          this.deps.onRevoked?.(nextToken);
          throw new MachineRevokedError();
        }
        return this.decode(retry);
      }
      this.deps.onRevoked?.(firstToken);
      throw new MachineRevokedError();
    }
    return this.decode(res);
  }

  private async send(
    method: string,
    params: unknown,
    token: string | undefined,
    signal?: AbortSignal,
    proof?: string,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (token) headers.authorization = `Bearer ${token}`;
    if (proof) headers[LINK_PROOF_HEADER] = proof;
    const timeout = AbortSignal.timeout(this.deps.upstreamMs ?? UPSTREAM_MS);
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
        "Open Artifacts answered with a redirect, but /mcp never redirects. Check your oa-bus instance URL.",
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
