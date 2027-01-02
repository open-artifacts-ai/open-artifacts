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

export type BrokerRefreshOutcome =
  | { ok: true }
  | { ok: false; kind: "needs_reconnect" | "transient" };

export const TRANSIENT_BROKER_REFRESH_MESSAGE =
  "Connector authentication is temporarily unavailable. Try again in a moment.";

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
  onOutcome?: (outcome: BrokerRefreshOutcome) => void,
): Promise<boolean> {
  const report = (outcome: BrokerRefreshOutcome) => {
    onOutcome?.(outcome);
    return outcome.ok;
  };
  if (signal?.aborted) return report({ ok: false, kind: "transient" });
  const cfg = connectorOAuthConfig(env, presetId);
  if (cfg.kind !== "broker") return report({ ok: false, kind: "transient" });
  const stub = assistant(env, userId);
  let stored: Awaited<ReturnType<typeof stub.manage>>;
  try {
    stored = await stub.manage({
      op: "broker_refresh_token",
      id: connectorId,
    });
  } catch {
    return report({ ok: false, kind: "transient" });
  }
  if (signal?.aborted) return report({ ok: false, kind: "transient" });
  if (stored.error || !stored.data || !("token" in stored.data)) {
    return report({ ok: false, kind: "transient" });
  }
  const refreshToken = stored.data.token?.refreshToken;
  if (!refreshToken) return report({ ok: false, kind: "needs_reconnect" });
  try {
    const req = await brokerConnectorRefreshRequest(cfg, presetId, {
      refreshToken,
    });
    if (signal?.aborted) return report({ ok: false, kind: "transient" });
    const res = await brokerFetch(
      env,
      "auth",
      signal ? new Request(req, { signal }) : req,
    );
    let tokens: OAuthTokens | null = null;
    if (res.ok) {
      tokens = parseOAuthTokens(await res.json().catch(() => null));
      if (!tokens || signal?.aborted) {
        return report({ ok: false, kind: "transient" });
      }
    } else {
      await res.body?.cancel();
      // Only explicit 400/401 OAuth rejections indicate a revoked/expired refresh token.
      // 408/429/5xx and network/broker transport failures are transient and must not
      // mark the connector needs_reconnect or attach a reconnect prompt (#6217, #6219).
      const kind =
        res.status === 400 || res.status === 401
          ? "needs_reconnect"
          : "transient";
      return report({ ok: false, kind });
    }
    const saved = await stub.manage({
      op: "save_broker_tokens",
      id: connectorId,
      tokens,
    });
    if (saved.error) return report({ ok: false, kind: "transient" });
    return report({ ok: true });
  } catch {
    return report({ ok: false, kind: "transient" });
  }
}
