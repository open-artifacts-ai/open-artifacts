import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { connectDaemon } from "@oa/bus-ipc";
import {
  ArtifactsMcpProxy,
  artifactsAuthLock,
  enrolledProxyTargets,
  originOf,
  type ResolveSessionDeps,
  readSafeMachineToken,
  resolveArtifactsLinkSession,
  SingleFlightTokenStore,
} from "./artifacts-proxy.ts";
import { memoryMcpUrl } from "./forward.ts";
import {
  createMemoryTokenStore,
  desktopMemoryHome,
  type MemoryTokenStoreOpts,
  storedMemoryCredentialOrigins,
} from "./memory-auth.ts";
import { busHome } from "./session.ts";
import { daemonSocketPath, socketDirProblem } from "./socket-path.ts";

async function serveProxyOnStdio(opts: {
  serverName: string;
  origin?: string;
  requireHello?: boolean;
  proxy: ArtifactsMcpProxy;
}): Promise<void> {
  const hello = opts.proxy.hello(AbortSignal.timeout(3000));
  // A Desktop Memory check must prove upstream initialize, even if a
  // subsequent tools/list would work without the always-on instructions.
  const instructions = (
    await (opts.requireHello ? hello : hello.catch(() => undefined))
  )?.instructions;
  const server = new Server(
    {
      name: opts.serverName,
      version: "0.1.0",
      ...(opts.origin ? { websiteUrl: opts.origin } : {}),
    },
    { capabilities: { tools: {} }, ...(instructions ? { instructions } : {}) },
  );
  server.setRequestHandler(
    ListToolsRequestSchema,
    async (req, extra) =>
      (await opts.proxy.list(req.params, extra.signal)) as { tools: never[] },
  );
  server.setRequestHandler(
    CallToolRequestSchema,
    async (req, extra) =>
      (await opts.proxy.call(req.params, extra.signal)) as { content: never[] },
  );
  server.oninitialized = () => {
    void opts.proxy
      .desktopInitialized(server.getClientVersion()?.name)
      .catch(() => {});
  };
  await server.connect(new StdioServerTransport());
}

/**
 * Starts the per-machine local stdio MCP proxy for Open Artifacts (`/mcp`, #3995).
 * Pin the machine credential file and upstream origin for the lifetime of the proxy.
 */
export async function startArtifactsProxy(
  opts: {
    instance?: string;
    home?: string;
    openCodeHello?: ResolveSessionDeps["openCodeHello"];
  } = {},
): Promise<void> {
  const home = opts.home ?? busHome();
  const target = enrolledProxyTargets(home).find((t) =>
    opts.instance ? t.origin === originOf(opts.instance) : !t.name,
  );
  if (!target)
    throw new Error(
      "No matching private, enrolled Open Artifacts credential. Check the instance, permissions and revocation state.",
    );
  const expectedOrigin = target.origin;
  const tokens = new SingleFlightTokenStore({
    getToken: () => {
      const token = readSafeMachineToken(
        home,
        expectedOrigin,
        undefined,
        target.name,
      );
      if (!token)
        throw new Error(
          "Open Artifacts credential unavailable for the enrolled origin.",
        );
      return token;
    },
    lockPath: artifactsAuthLock(home, expectedOrigin),
  });
  const proxy = new ArtifactsMcpProxy({
    instance: expectedOrigin,
    desktopAttempt: process.env.OA_DESKTOP_SETUP,
    desktopClient: process.env.OA_DESKTOP_CLIENT,
    endpoint: "/mcp",
    instanceName: target.name,
    tokens,
    agyGuard: { home },
    connect: (hello) => {
      // A short socket folder another user could reach is never dialed.
      const problem = socketDirProblem(home);
      return problem
        ? Promise.reject(new Error(problem))
        : connectDaemon({ path: daemonSocketPath(home), hello });
    },
    resolveSession: (meta, onKind) =>
      resolveArtifactsLinkSession(meta, {
        home,
        onKind,
        openCodeHello: opts.openCodeHello,
      }),
  });
  await serveProxyOnStdio({
    serverName: "open-artifacts",
    origin: expectedOrigin,
    proxy,
  });
}

const configReadFlags =
  constants.O_RDONLY |
  (constants.O_NONBLOCK ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

/**
 * Reads only non-secret instance routing info from `<home>/config.json` (never
 * opening `machine.json` or `instances/*.json` machine-token files).
 */
function readConfiguredMemoryOrigin(
  home: string,
): { origin: string; instanceName?: string } | undefined {
  let raw: string;
  try {
    const fd = openSync(join(home, "config.json"), configReadFlags);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || (process.getuid && st.uid !== process.getuid())) {
        return undefined;
      }
      raw = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  try {
    const cfg = JSON.parse(raw) as Record<string, unknown>;
    const candidate =
      typeof cfg.instance === "string"
        ? cfg.instance
        : typeof cfg.origin === "string"
          ? cfg.origin
          : typeof cfg.hub === "string"
            ? cfg.hub
            : undefined;
    if (!candidate) return undefined;
    const origin = memoryMcpUrl(originOf(candidate)).origin;
    const instanceName =
      typeof cfg.instanceName === "string" &&
      /^[a-z0-9-]{1,32}$/.test(cfg.instanceName) &&
      cfg.instanceName !== "main"
        ? cfg.instanceName
        : undefined;
    return { origin, ...(instanceName ? { instanceName } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * Resolves the target origin for `oa-bus mcp-memory` WITHOUT ever opening or
 * reading enrolled machine-token files (`machine.json` / `instances/*.json`,
 * #3847). Prefers explicit `--instance`, then `OA_MEMORY_ORIGIN`, then a sole
 * stored memory credential in `<home>/memory-credentials/`, then non-secret
 * `<home>/config.json`.
 */
export function resolveMemoryProxyOrigin(
  home: string,
  instance?: string,
  env: Record<string, string | undefined> = process.env,
): { origin: string; instanceName?: string } {
  if (instance) {
    return { origin: memoryMcpUrl(originOf(instance)).origin };
  }
  const envOrigin = env?.OA_MEMORY_ORIGIN?.trim();
  if (envOrigin) {
    return { origin: memoryMcpUrl(originOf(envOrigin)).origin };
  }
  const stored = storedMemoryCredentialOrigins(home);
  if (stored.length === 1 && stored[0]) {
    return { origin: stored[0] };
  }
  const configured = readConfiguredMemoryOrigin(home);
  if (configured) return configured;
  throw new Error(
    "No Open Artifacts instance origin found for /memory/mcp. Pass --instance <origin> or store a memory credential.",
  );
}

interface MemoryProxyOptions {
  instance?: string;
  home?: string;
  tokenFile?: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  interactiveAuth?: MemoryTokenStoreOpts["interactiveAuth"];
  openCodeHello?: ResolveSessionDeps["openCodeHello"];
}

function memoryProxyConfig(opts: MemoryProxyOptions) {
  const home = opts.home ?? busHome();
  const envMap = opts.env ?? process.env;
  const profile = envMap.OA_DESKTOP_MEMORY;
  const desktop = profile !== undefined;
  if (desktop && !opts.instance)
    throw new Error("Desktop Memory requires an explicit workspace.");
  const { origin, instanceName: configured } = resolveMemoryProxyOrigin(
    home,
    opts.instance,
    envMap,
  );
  // The daemon validates both this non-secret lane and the pinned origin.
  const instanceName = desktop ? envMap.OA_DESKTOP_MEMORY_INSTANCE : configured;
  if (instanceName !== undefined && !/^[a-z0-9-]{1,32}$/.test(instanceName))
    throw new Error("Invalid Memory instance name.");
  // Desktop owns consent. App startup (including a background self-test)
  // must never open a browser, adopt a CLI token or read a machine file.
  const interactiveAuth = !desktop && (opts.interactiveAuth ?? true);
  const tokens = createMemoryTokenStore({
    home: desktop ? desktopMemoryHome(home, profile) : home,
    origin,
    desktop,
    tokenFile: desktop ? undefined : opts.tokenFile,
    env: desktop ? {} : envMap,
    fetch: opts.fetch,
    interactiveAuth,
  });
  return { home, origin, instanceName, interactiveAuth, tokens, desktop };
}

/** Builds the isolated Memory proxy without reading machine credentials. */
export function createMemoryMcpProxy(
  opts: MemoryProxyOptions,
): ArtifactsMcpProxy {
  return memoryProxy(opts, memoryProxyConfig(opts));
}

function memoryProxy(
  opts: MemoryProxyOptions,
  config: ReturnType<typeof memoryProxyConfig>,
) {
  const { home, origin, instanceName, interactiveAuth, tokens } = config;
  if (!interactiveAuth && !tokens.get()) {
    throw new Error(
      `No memory-scoped credential found for ${origin}/memory/mcp. Authenticate a memory OAuth grant or PAT (main /mcp machine tokens are not accepted on /memory/mcp).`,
    );
  }
  return new ArtifactsMcpProxy({
    instance: origin,
    endpoint: "/memory/mcp",
    instanceName,
    tokens,
    fetch: opts.fetch,
    agyGuard: { home },
    connect: (hello) => {
      const problem = socketDirProblem(home);
      return problem
        ? Promise.reject(new Error(problem))
        : connectDaemon({ path: daemonSocketPath(home), hello });
    },
    resolveSession: (meta, onKind) =>
      resolveArtifactsLinkSession(meta, {
        home,
        onKind,
        openCodeHello: opts.openCodeHello,
      }),
  });
}

/**
 * Ensures the memory proxy has a memory-scoped credential on first use by
 * starting the interactive `/memory/mcp` OAuth 2.1 flow cleanly before stdio
 * serving begins (so `hello()`'s 3s startup timeout never aborts browser login).
 */
export async function ensureMemoryMcpProxy(
  opts: MemoryProxyOptions = {},
): Promise<ArtifactsMcpProxy> {
  return prepareMemoryProxy(opts, memoryProxyConfig(opts));
}

async function prepareMemoryProxy(
  opts: MemoryProxyOptions,
  config: ReturnType<typeof memoryProxyConfig>,
) {
  const { origin, interactiveAuth, tokens } = config;
  if (!tokens.get() && interactiveAuth) {
    const token = await tokens.refresh(undefined);
    if (!token) {
      throw new Error(
        `No memory-scoped credential obtained for ${origin}/memory/mcp.`,
      );
    }
  }
  return memoryProxy(opts, config);
}

/**
 * Starts the per-machine local stdio MCP proxy for Open Artifacts Shared Memory
 * (`/memory/mcp`, #1218). Uses its own memory-scoped credential/OAuth refresh
 * store, launches interactive `/memory/mcp` OAuth cleanly on first use, and
 * NEVER sends the main `/mcp` machine token.
 */
export async function startMemoryProxy(
  opts: MemoryProxyOptions = {},
): Promise<void> {
  const config = memoryProxyConfig(opts);
  const proxy = await prepareMemoryProxy(opts, config);
  await serveProxyOnStdio({
    serverName: "open-artifacts-memory",
    origin: config.origin,
    requireHello: config.desktop,
    proxy,
  });
}
