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
import type { McpEndpointPath } from "./forward.ts";
import { busHome } from "./session.ts";
import { daemonSocketPath, socketDirProblem } from "./socket-path.ts";

async function startMachineMcpProxy(opts: {
  endpoint: McpEndpointPath;
  serverName: string;
  instance?: string;
  home?: string;
  openCodeHello?: ResolveSessionDeps["openCodeHello"];
}): Promise<void> {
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
    endpoint: opts.endpoint,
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
  const instructions = await proxy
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
      (await proxy.list(req.params, extra.signal)) as { tools: never[] },
  );
  server.setRequestHandler(
    CallToolRequestSchema,
    async (req, extra) =>
      (await proxy.call(req.params, extra.signal)) as { content: never[] },
  );
  await server.connect(new StdioServerTransport());
}

/**
 * Starts the per-machine local stdio MCP proxy for Open Artifacts (#3995).
 * Pin the credential file and upstream origin for the lifetime of the proxy.
 */
export async function startArtifactsProxy(
  opts: {
    instance?: string;
    home?: string;
    openCodeHello?: ResolveSessionDeps["openCodeHello"];
  } = {},
): Promise<void> {
  return startMachineMcpProxy({
    ...opts,
    endpoint: "/mcp",
    serverName: "open-artifacts",
  });
}

/**
 * Starts the per-machine local stdio MCP proxy for Open Artifacts Shared Memory
 * (`/memory/mcp`, #1218). Fails safely when the instance has `memory.enabled` off.
 */
export async function startMemoryProxy(
  opts: {
    instance?: string;
    home?: string;
    openCodeHello?: ResolveSessionDeps["openCodeHello"];
  } = {},
): Promise<void> {
  return startMachineMcpProxy({
    ...opts,
    endpoint: "/memory/mcp",
    serverName: "open-artifacts-memory",
  });
}
