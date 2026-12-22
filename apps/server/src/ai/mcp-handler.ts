import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { withoutCred } from "../auth/cred.js";

// Use the same SDK request handler as the HTTP transport, including the
// registered schema, enabled check, TOOL_POLICY and page authorization.
// Keep this private SDK boundary beside the equivalent one in mcp/analytics.
export async function callRegisteredTool(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
  onErrorCode?: (code: string) => void,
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
  if (!result.isError) return result;
  // Only surface a machine code to adapters. Error text and details may
  // include untrusted input or internal information.
  const first = result.content[0];
  const code = first?.type === "text" && /^([a-z_]+): /.exec(first.text)?.[1];
  if (code) onErrorCode?.(code);
  return null;
}
