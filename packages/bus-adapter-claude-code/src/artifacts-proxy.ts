import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { mcpUrl, UPSTREAM_MS } from "./forward.ts";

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

/**
 * Reads `~/.oa-bus/machine.json` and returns the machine credential if valid.
 * Never logs or prints `token`.
 */
export function readMachineCredential(
  home: string,
): MachineCredential | undefined {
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
 * Acquires an exclusive lockfile (mode 0600) across processes so concurrent
 * proxy instances on the same machine serialize token refreshes.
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
  let acquired = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        const st = statSync(lockPath);
        if (now() - st.mtimeMs >= staleMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      await wait(LOCK_RETRY_MS);
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      try {
        unlinkSync(lockPath);
      } catch {}
    }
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
    if (latest !== undefined && latest !== this.current) {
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
};

/**
 * Per-machine local stdio MCP proxy for Open Artifacts (#3995).
 *
 * Multiple concurrent harness sessions on the same machine (e.g. two
 * Antigravity sessions on one Mac) forward `/mcp` calls through this proxy
 * using the single machine-scoped credential stored mode 0600 in `~/.oa-bus/`.
 * Token refreshes are serialized via SingleFlightTokenStore so concurrent
 * sessions never race or invalidate each other's tokens, and revoking the
 * machine in `Settings > Machines` takes effect immediately.
 */
export class ArtifactsMcpProxy {
  private readonly url: URL;
  private readonly fetchFn: typeof fetch;
  private readonly clientName: string;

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

  call(params: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.rpc("tools/call", params, signal);
  }

  private async rpc(
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const firstToken = this.deps.tokens.get();
    const res = await this.send(method, params, firstToken, signal);
    if (res.status === 401) {
      const nextToken = await this.deps.tokens.refresh(firstToken);
      if (nextToken && nextToken !== firstToken) {
        const retry = await this.send(method, params, nextToken, signal);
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
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (token) headers.authorization = `Bearer ${token}`;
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
