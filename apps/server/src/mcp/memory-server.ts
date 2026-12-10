import { McpServer } from "@modelcontextprotocol/server";
import { VERSION } from "../version.gen.js";
import { memoryInstructions } from "./memory-instructions.js";

/**
 * The memory connection's MCP server (#1217): a fresh one per request, with no
 * tools yet. `capabilities: { tools: {} }` makes tools/list answer `[]`
 * instead of "method not found". Nothing loads always-on items yet (there is
 * no store), so the list is empty.
 */
export function createMemoryServer(): McpServer {
  return new McpServer(
    { name: "open-artifacts-memory", version: VERSION },
    {
      instructions: memoryInstructions({ alwaysOn: [] }),
      capabilities: { tools: {} },
    },
  );
}
