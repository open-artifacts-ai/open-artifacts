import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  ArtifactsMcpProxy,
  readMachineCredential,
  SingleFlightTokenStore,
} from "./artifacts-proxy.ts";
import { busHome } from "./session.ts";

function originOf(hub: string): string {
  return new URL(hub.replace(/^ws(s?):/, "http$1:")).origin;
}

/**
 * Starts the per-machine local stdio MCP proxy for Open Artifacts (#3995).
 * Reads the machine-scoped credential from `<OA_BUS_HOME>/machine.json` (0600)
 * and forwards MCP tool calls to `<instance>/mcp`.
 */
export async function startArtifactsProxy(
  opts: { instance?: string; home?: string } = {},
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
  const tokens = new SingleFlightTokenStore({
    getToken: () => readMachineCredential(home)?.token,
    lockPath: join(home, "mcp-auth.lock"),
  });
  const proxy = new ArtifactsMcpProxy({
    instance,
    tokens,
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
