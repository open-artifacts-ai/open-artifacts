import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { busHome } from "@oa/bus-adapter-claude-code";
import { createServer } from "./server.ts";

export async function start(brief?: string) {
  const server = createServer(busHome(), brief);
  await server.connect(new StdioServerTransport());
}
