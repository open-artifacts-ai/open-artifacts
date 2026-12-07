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
  originOf,
  type ResolveSessionDeps,
  readMachineCredential,
  readSafeMachineToken,
  resolveArtifactsLinkSession,
  SingleFlightTokenStore,
} from "./artifacts-proxy.ts";
import { busHome } from "./session.ts";
import { daemonSocketPath, socketDirProblem } from "./socket-path.ts";

/**
 * Starts the per-machine local stdio MCP proxy for Open Artifacts (#3995).
 * Reads the machine-scoped credential from `<OA_BUS_HOME>/machine.json` (0600)
 * and forwards MCP tool calls to `<instance>/mcp`.
 */
export async function startArtifactsProxy(
  opts: {
    instance?: string;
    home?: string;
    openCodeHello?: ResolveSessionDeps["openCodeHello"];
  } = {},
): Promise<void> {
  const home = opts.home ?? busHome();
  const initial = readMachineCredential(home);
  const instance =
    opts.instance ?? (initial ? originOf(initial.hub) : undefined);
  if (!instance) {
    throw new Error(
      "No Open Artifacts instance configured. Run 'oa-bus install' or pass --instance <url>.",
    );
  }
  const expectedOrigin = originOf(instance);
  if (initial) {
    if (initial.open) {
      throw new Error(
        `Refusing to use ${join(home, "machine.json")}: file permissions are too open. Run 'chmod 600 ${join(home, "machine.json")}'.`,
      );
    }
    const credOrigin = originOf(initial.hub);
    if (credOrigin !== expectedOrigin) {
      throw new Error(
        `--instance origin (${expectedOrigin}) does not match machine.json hub origin (${credOrigin}). Refusing to send machine credentials to a different origin.`,
      );
    }
  }
  const tokens = new SingleFlightTokenStore({
    getToken: () =>
      readSafeMachineToken(home, expectedOrigin, (msg) => {
        process.stderr.write(`${msg}\n`);
      }),
    lockPath: join(home, "mcp-auth.lock"),
  });
  const socket = daemonSocketPath(home);
  const proxy = new ArtifactsMcpProxy({
    instance: expectedOrigin,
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
    { name: "open-artifacts", version: "0.1.0" },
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
