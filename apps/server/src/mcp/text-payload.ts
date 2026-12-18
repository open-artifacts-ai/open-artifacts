import type { AgentAttr } from "../services/agent-usage.js";

/** MCP protocol revision that introduced structuredContent. */
const STRUCTURED_CONTENT_PROTOCOL = "2025-06-18";
const PROTOCOL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const AGY_NAME = /antigravity|^agy(?:$|[^a-z0-9])/i;
// The claude.ai OAuth client is "Claude". Its per-request name can be
// "Anthropic/ClaudeAI" or "claude-ai", and the relay sends "Claude-User".
// Do not match "Claude Code", "claude-code" or arbitrary names containing Claude.
const CLAUDE_CONNECTOR =
  /^(?:anthropic\/)?claude(?:$|(?:[ ._-]?ai|-user)(?:$|[ /]))/i;
const UA_PREFIX_MAX = 512;

/**
 * Stateless /mcp cannot rely on a previous initialize, and even current
 * protocols have no capability for forwarding structuredContent to the model.
 * Use only signals on this call. They affect presentation, never access.
 */
export function needsTextPayload({
  agent,
  clientVersion,
  clientInfoName,
  headers,
  meta,
  protocolVersion,
}: {
  agent?: AgentAttr | null;
  clientVersion?: boolean;
  clientInfoName?: string;
  headers?: Headers;
  meta?: Record<string, unknown>;
  protocolVersion?: string;
}): boolean {
  // Streamable HTTP defaults to 2025-03-26 when neither the protocol header
  // nor a negotiated version is available (March SDK 1.12.1, #3521).
  const protocol = (
    headers?.get("mcp-protocol-version") ?? protocolVersion
  )?.trim();
  if (!protocol && headers) return true;
  if (
    protocol &&
    PROTOCOL_DATE.test(protocol) &&
    protocol < STRUCTURED_CONTENT_PROTOCOL
  )
    return true;

  // Never infer the client from a user-chosen PAT or machine label.
  const oauthName =
    agent && (agent.via ? agent.via.kind === "grant" : clientVersion)
      ? agent.name.trim()
      : "";
  const name = clientInfoName?.trim() ?? "";
  const ua = headers?.get("user-agent")?.slice(0, UA_PREFIX_MAX) ?? "";
  // Antigravity's _meta keys survive even on subagent calls with a generic
  // Go HTTP User-Agent (#3473).
  if (
    (meta &&
      Object.keys(meta).some((key) => key.startsWith("antigravity.google/"))) ||
    agent?.identity?.kind === "antigravity" ||
    AGY_NAME.test(oauthName) ||
    AGY_NAME.test(name) ||
    /antigravity/i.test(ua)
  )
    return true;

  // Web and Code can share both the OAuth registration and Claude-User UA.
  // The relay's per-call product distinguishes them (#4985).
  const product = headers?.get("x-anthropic-client") ?? "";
  if (/^claudecode$/i.test(product)) return false;
  return (
    /^(?:claudeai|cowork)$/i.test(product) ||
    CLAUDE_CONNECTOR.test(oauthName) ||
    CLAUDE_CONNECTOR.test(name) ||
    CLAUDE_CONNECTOR.test(ua)
  );
}
