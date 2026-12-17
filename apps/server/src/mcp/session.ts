// The stateless SDK needs no session to authorize a request. Only the viewer
// roster uses this signed identifier, and only for legacy MCP clients.
import {
  type Member,
  type RuntimeFlags,
  VIEWER_PRESENCE_FLAG,
} from "@oa/shared";
import { deriveKey } from "../auth/keys.js";
import type { Env } from "../env.js";
import { logError } from "../log.js";
import {
  type ViewerAgent,
  viewerAgent,
} from "../runtime/viewer-presence-agent.js";
import type { AgentAttr } from "../services/agent-usage.js";
import type { McpEnvelope } from "../services/bus.js";
import { b64urlEncode, hmacSign, hmacVerify } from "../util/crypto.js";

export const MCP_SESSION_HEADER = "Mcp-Session-Id";
const LEGACY = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);

export async function issueMcpSession(env: Env, userId: string) {
  const id = `ms_${b64urlEncode(crypto.getRandomValues(new Uint8Array(16)))}`;
  const key = await deriveKey(env, "oa:mcp-session");
  return `${id}.${await hmacSign(key, `${userId}\0${id}`)}`;
}

export async function verifyMcpSession(
  env: Env,
  userId: string,
  value: string | null,
) {
  const match = value?.match(/^(ms_[\w-]{22})\.([\w-]{43})$/);
  if (!match?.[1] || !match[2]) return null;
  const key = await deriveKey(env, "oa:mcp-session");
  return (await hmacVerify(key, `${userId}\0${match[1]}`, match[2]))
    ? match[1]
    : null;
}

type Session = { viewer?: ViewerAgent; issue?: string };

export async function mcpSession(
  { req, initializeVersion, perRequest }: McpEnvelope & { req: Request },
  env: Env,
  flags: RuntimeFlags,
  user: Member,
  agent: AgentAttr,
  authzAt: number,
  connection?: string,
): Promise<Session> {
  if (!flags[VIEWER_PRESENCE_FLAG]) return {};
  try {
    const protocol = req.headers.get("MCP-Protocol-Version");
    const legacy = !perRequest && (protocol === null || LEGACY.has(protocol));
    const issue =
      legacy && initializeVersion && LEGACY.has(initializeVersion)
        ? await issueMcpSession(env, user.id)
        : undefined;
    const session = legacy
      ? await verifyMcpSession(
          env,
          user.id,
          req.headers.get(MCP_SESSION_HEADER),
        )
      : null;
    return {
      viewer: viewerAgent(user, agent, authzAt, session, connection),
      issue,
    };
  } catch (e) {
    logError("viewer_presence_session_failed", e);
    return {};
  }
}

export function sessionResponse(res: Response, session: Session): Response {
  if (!session.issue || !res.ok) return res;
  const out = new Response(res.body, res);
  out.headers.set(MCP_SESSION_HEADER, session.issue);
  return out;
}
