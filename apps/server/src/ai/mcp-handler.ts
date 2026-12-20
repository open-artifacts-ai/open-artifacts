import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { withoutCred } from "../auth/cred.js";

// Use the same SDK request handler as the HTTP transport, including the
// registered schema, enabled check, TOOL_POLICY and page authorization.
// Keep this private SDK boundary beside the equivalent one in mcp/analytics.
export async function callRegisteredTool(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
) {
  type Requests = {
    _requestHandlers: Map<
      string,
      (request: unknown, extra: unknown) => Promise<CallToolResult>
    >;
  };
  const handler = (server.server as unknown as Requests)._requestHandlers.get(
    "tools/call",
  );
  if (!handler) return null;
  const result = await withoutCred(() =>
    handler(
      { method: "tools/call", params: { name, arguments: args } },
      { mcpReq: { requestState: () => undefined } },
    ),
  );
  return result.isError ? null : result;
}
