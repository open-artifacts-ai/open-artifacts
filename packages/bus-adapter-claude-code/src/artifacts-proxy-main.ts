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
  type MemoryTokenStoreOpts,
  storedMemoryCredentialOrigins,
} from "./memory-auth.ts";
import { busHome } from "./session.ts";
import { daemonSocketPath, socketDirProblem } from "./socket-path.ts";

async function serveProxyOnStdio(opts: {
  serverName: string;
  proxy: ArtifactsMcpProxy;
}): Promise<void> {
  const instructions = await opts.proxy
    .hello(AbortSignal.timeout(3000))
    .then((h) => h.instructions)
    .catch(() => undefined);
  const server = new Server(
    { name: opts.serverName, version: "0.1.0" },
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
  const socket = daemonSocketPath(home);
  const proxy = new ArtifactsMcpProxy({
    instance: expectedOrigin,
    endpoint: "/mcp",
    instanceName: target.name,
    tokens,
    connect: (hello) => {
      // A short socket folder another user could reach is never dialed.
      const problem = socketDirProblem(home);
      return problem
        ? Promise.reject(new Error(problem))
        : connectDaemon({ path: socket, hello });
    },
    resolveSession: (meta, onKind) =>
      resolveArtifactsLinkSession(meta, {
        home,
        onKind,
        openCodeHello: opts.openCodeHello,
      }),
  });
  await serveProxyOnStdio({ serverName: "open-artifacts", proxy });
}

/**
 * Resolves the target origin for `oa-bus mcp-memory` without ever reading a
 * main `/mcp` machine token (#3847). Prefers explicit `--instance`, then a sole
 * stored memory credential in `<home>/memory-credentials/`, then the enrolled
 * instance origin as a routing hint only.
 */
export function resolveMemoryProxyOrigin(
  home: string,
  instance?: string,
): { origin: string; instanceName?: string } {
  const targets = enrolledProxyTargets(home);
  if (instance) {
    const origin = memoryMcpUrl(originOf(instance)).origin;
    const matched = targets.find((t) => t.origin === origin);
    return { origin, ...(matched?.name ? { instanceName: matched.name } : {}) };
  }
  const stored = storedMemoryCredentialOrigins(home);
  if (stored.length === 1 && stored[0]) {
    const origin = stored[0];
    const matched = targets.find((t) => t.origin === origin);
    return { origin, ...(matched?.name ? { instanceName: matched.name } : {}) };
  }
  const primary = targets.find((t) => !t.name);
  if (primary) return { origin: primary.origin };
  throw new Error(
    "No Open Artifacts instance origin found for /memory/mcp. Pass --instance <origin> or store a memory credential.",
  );
}

/**
 * Builds the configured `ArtifactsMcpProxy` for `/memory/mcp` backed by a
 * memory-scoped OAuth/PAT credential store (NEVER reading or sending the main
 * `/mcp` machine token, #3847 / #1218).
 *
 * When `interactiveAuth` is enabled (default `true` for `oa-bus mcp-memory`),
 * missing credentials start the interactive `/memory/mcp` OAuth 2.1 flow
 * cleanly on first use instead of exiting without auth.
 */
export function createMemoryMcpProxy(opts: {
  instance?: string;
  home?: string;
  tokenFile?: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  interactiveAuth?: MemoryTokenStoreOpts["interactiveAuth"];
  openCodeHello?: ResolveSessionDeps["openCodeHello"];
}): ArtifactsMcpProxy {
  const home = opts.home ?? busHome();
  const { origin, instanceName } = resolveMemoryProxyOrigin(
    home,
    opts.instance,
  );
  const interactiveAuth = opts.interactiveAuth ?? true;
  const tokens = createMemoryTokenStore({
    home,
    origin,
    tokenFile: opts.tokenFile,
    env: opts.env,
    fetch: opts.fetch,
    interactiveAuth,
  });
  if (!interactiveAuth && !tokens.get()) {
    throw new Error(
      `No memory-scoped credential found for ${origin}/memory/mcp. Authenticate a memory OAuth grant or PAT (main /mcp machine tokens are not accepted on /memory/mcp).`,
    );
  }
  const socket = daemonSocketPath(home);
  return new ArtifactsMcpProxy({
    instance: origin,
    endpoint: "/memory/mcp",
    instanceName,
    tokens,
    fetch: opts.fetch,
    connect: (hello) => {
      const problem = socketDirProblem(home);
      return problem
        ? Promise.reject(new Error(problem))
        : connectDaemon({ path: socket, hello });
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
  opts: Parameters<typeof createMemoryMcpProxy>[0] = {},
): Promise<ArtifactsMcpProxy> {
  const home = opts.home ?? busHome();
  const { origin } = resolveMemoryProxyOrigin(home, opts.instance);
  const interactiveAuth = opts.interactiveAuth ?? true;
  const tokens = createMemoryTokenStore({
    home,
    origin,
    tokenFile: opts.tokenFile,
    env: opts.env,
    fetch: opts.fetch,
    interactiveAuth,
  });
  if (!tokens.get() && interactiveAuth) {
    const token = await tokens.refresh(undefined);
    if (!token) {
      throw new Error(
        `No memory-scoped credential obtained for ${origin}/memory/mcp.`,
      );
    }
  }
  return createMemoryMcpProxy({ ...opts, interactiveAuth });
}

/**
 * Starts the per-machine local stdio MCP proxy for Open Artifacts Shared Memory
 * (`/memory/mcp`, #1218). Uses its own memory-scoped credential/OAuth refresh
 * store, launches interactive `/memory/mcp` OAuth cleanly on first use, and
 * NEVER sends the main `/mcp` machine token.
 */
export async function startMemoryProxy(
  opts: {
    instance?: string;
    home?: string;
    tokenFile?: string;
    env?: Record<string, string | undefined>;
    fetch?: typeof fetch;
    interactiveAuth?: MemoryTokenStoreOpts["interactiveAuth"];
    openCodeHello?: ResolveSessionDeps["openCodeHello"];
  } = {},
): Promise<void> {
  const proxy = await ensureMemoryMcpProxy(opts);
  await serveProxyOnStdio({ serverName: "open-artifacts-memory", proxy });
}
