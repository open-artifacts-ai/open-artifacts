import {
  brokerConnectorRefreshRequest,
  type StaticOAuthConnectorPreset,
} from "@oa/auth-core";
import { brokerFetch } from "../auth/broker-transport.js";
import { connectorOAuthConfig } from "../auth/config.js";
import type { Env } from "../env.js";
import { assistant } from "./assistant-stub.js";
import type { OAuthTokens } from "./remote.js";

/** Validates an OAuth token payload returned by the sign-in relay. */
export function parseOAuthTokens(raw: unknown): OAuthTokens | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.access_token !== "string" || !o.access_token) return null;
  const out: OAuthTokens = {
    access_token: o.access_token,
    token_type:
      typeof o.token_type === "string" && o.token_type
        ? o.token_type
        : "bearer",
  };
  if (typeof o.expires_in === "number" && Number.isFinite(o.expires_in))
    out.expires_in = o.expires_in;
  if (typeof o.refresh_token === "string" && o.refresh_token)
    out.refresh_token = o.refresh_token;
  if (typeof o.scope === "string" && o.scope) out.scope = o.scope;
  return out;
}

/**
 * Refreshes a brokered static OAuth connector's access token from the Worker
 * invocation context (where ctx.props.AUTH_BROKER is available on HOSTED=1),
 * then persists the refreshed tokens back into the user's AssistantAgent DO.
 */
export async function refreshBrokerConnectorTokens(
  env: Env,
  userId: string,
  connectorId: string,
  presetId: StaticOAuthConnectorPreset,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const cfg = connectorOAuthConfig(env, presetId);
  if (cfg.kind !== "broker") return false;
  const stub = assistant(env, userId);
  const stored = await stub.manage({
    op: "broker_refresh_token",
    id: connectorId,
  });
  if (signal?.aborted) return false;
  if (stored.error || !stored.data || !("token" in stored.data)) return false;
  const refreshToken = stored.data.token?.refreshToken;
  if (!refreshToken) return false;
  try {
    const req = await brokerConnectorRefreshRequest(cfg, presetId, {
      refreshToken,
    });
    if (signal?.aborted) return false;
    const res = await brokerFetch(
      env,
      "auth",
      signal ? new Request(req, { signal }) : req,
    );
    let tokens: OAuthTokens | null = null;
    if (res.ok) {
      tokens = parseOAuthTokens(await res.json().catch(() => null));
    } else {
      await res.body?.cancel();
    }
    if (!tokens || signal?.aborted) return false;
    const saved = await stub.manage({
      op: "save_broker_tokens",
      id: connectorId,
      tokens,
    });
    return !saved.error;
  } catch {
    return false;
  }
}
