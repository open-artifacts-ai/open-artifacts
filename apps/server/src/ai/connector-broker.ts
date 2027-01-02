import {
  brokerConnectorRefreshRequest,
  type StaticOAuthConnectorPreset,
} from "@oa/auth-core";
import {
  BrokerGateRefusedError,
  BrokerGateStaleError,
  BrokerUnavailableError,
  brokerFetch,
  brokerTransportKind,
} from "../auth/broker-transport.js";
import {
  type ConnectorOAuthConfig,
  connectorOAuthConfig,
} from "../auth/config.js";
import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import { assistant } from "./assistant-stub.js";
import type { OAuthTokens } from "./remote.js";

export const TRANSIENT_BROKER_REFRESH_MESSAGE =
  "Temporarily unable to refresh connector credentials. Please retry.";

export type BrokerRefreshNeedsReconnectReason =
  | "missing_refresh_token"
  | "revoked";

export type BrokerRefreshTransientReason =
  | "aborted"
  | "not_broker_config"
  | "do_read_failed"
  | "save_failed"
  | "broker_unavailable"
  | "gate_stale"
  | "gate_refused"
  | "stale_assertion"
  | "exchange_failed"
  | "broker_unauthorized"
  | "rate_limited"
  | "upstream_5xx"
  | "unexpected_status"
  | "malformed_response"
  | "network_error";

export type BrokerRefreshFailure =
  | {
      ok: false;
      kind: "needs_reconnect";
      reason: BrokerRefreshNeedsReconnectReason;
      status?: number;
    }
  | {
      ok: false;
      kind: "transient";
      reason: BrokerRefreshTransientReason;
      status?: number;
    };

export type BrokerRefreshResult = { ok: true } | BrokerRefreshFailure;

export type BrokerTokenExchangeResult =
  | { ok: true; tokens: OAuthTokens }
  | BrokerRefreshFailure;

/** Thrown by RemoteConnectors when an inline broker refresh fails transiently. */
export class BrokerRefreshTransientError extends Error {
  constructor(
    public reason: BrokerRefreshTransientReason,
    public status?: number,
  ) {
    super(TRANSIENT_BROKER_REFRESH_MESSAGE);
    this.name = "BrokerRefreshTransientError";
  }
}

/** Thrown by RemoteConnectors when an inline broker refresh confirms revocation. */
export class BrokerRefreshRevokedError extends Error {
  constructor(
    public reason: BrokerRefreshNeedsReconnectReason,
    public status?: number,
  ) {
    super("Reconnect this account.");
    this.name = "BrokerRefreshRevokedError";
  }
}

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
 * Calls the auth broker refresh endpoint for a connector and classifies the
 * outcome without ever logging tokens, secrets, or raw upstream response text.
 */
export async function exchangeBrokerConnectorTokens(
  env: Env,
  cfg: Extract<ConnectorOAuthConfig, { kind: "broker" }>,
  connectorId: string,
  presetId: StaticOAuthConnectorPreset,
  refreshToken: string,
  signal?: AbortSignal,
): Promise<BrokerTokenExchangeResult> {
  if (signal?.aborted) {
    return { ok: false, kind: "transient", reason: "aborted" };
  }
  const transport = brokerTransportKind(env, "auth");
  const fail = <T extends BrokerRefreshFailure>(
    result: T,
    err?: unknown,
  ): T => {
    logWarn("connector_broker_refresh_failed", err, {
      connectorId,
      presetId,
      transport: transport ?? "none",
      kind: result.kind,
      reason: result.reason,
      ...(result.status !== undefined ? { status: result.status } : {}),
    });
    return result;
  };
  try {
    const req = await brokerConnectorRefreshRequest(cfg, presetId, {
      refreshToken,
    });
    if (signal?.aborted) {
      return { ok: false, kind: "transient", reason: "aborted" };
    }
    const res = await brokerFetch(
      env,
      "auth",
      signal ? new Request(req, { signal }) : req,
    );
    if (res.ok) {
      const tokens = parseOAuthTokens(await res.json().catch(() => null));
      if (signal?.aborted) {
        return { ok: false, kind: "transient", reason: "aborted" };
      }
      if (!tokens) {
        return fail({
          ok: false,
          kind: "transient",
          reason: "malformed_response",
          status: res.status,
        });
      }
      return { ok: true, tokens };
    }
    const body = (await res.json().catch(() => null)) as {
      error?: unknown;
    } | null;
    const errCode = typeof body?.error === "string" ? body.error : undefined;
    if (
      (res.status === 400 || res.status === 401) &&
      errCode === "invalid_grant"
    ) {
      return fail({
        ok: false,
        kind: "needs_reconnect",
        reason: "revoked",
        status: res.status,
      });
    }
    if (res.status === 401 && errCode === "stale") {
      return fail({
        ok: false,
        kind: "transient",
        reason: "stale_assertion",
        status: res.status,
      });
    }
    if (res.status === 400 && errCode === "exchange_failed") {
      return fail({
        ok: false,
        kind: "transient",
        reason: "exchange_failed",
        status: res.status,
      });
    }
    if (res.status === 401) {
      return fail({
        ok: false,
        kind: "transient",
        reason: "broker_unauthorized",
        status: res.status,
      });
    }
    if (res.status === 429) {
      return fail({
        ok: false,
        kind: "transient",
        reason: "rate_limited",
        status: res.status,
      });
    }
    if (res.status >= 500) {
      return fail({
        ok: false,
        kind: "transient",
        reason: "upstream_5xx",
        status: res.status,
      });
    }
    return fail({
      ok: false,
      kind: "transient",
      reason: "unexpected_status",
      status: res.status,
    });
  } catch (err) {
    if (
      signal?.aborted ||
      (err instanceof Error && err.name === "AbortError")
    ) {
      return { ok: false, kind: "transient", reason: "aborted" };
    }
    if (err instanceof BrokerUnavailableError) {
      return fail(
        { ok: false, kind: "transient", reason: "broker_unavailable" },
        err,
      );
    }
    if (err instanceof BrokerGateStaleError) {
      return fail({ ok: false, kind: "transient", reason: "gate_stale" }, err);
    }
    if (err instanceof BrokerGateRefusedError) {
      return fail(
        {
          ok: false,
          kind: "transient",
          reason: "gate_refused",
          status: err.status,
        },
        err,
      );
    }
    return fail({ ok: false, kind: "transient", reason: "network_error" }, err);
  }
}

/**
 * Refreshes a brokered static OAuth connector's access token (using
 * ctx.props.AUTH_BROKER on HTTP requests or per-tenant env.BROKER inside DO
 * alarms on HOSTED=1), then persists the refreshed tokens back into the user's
 * AssistantAgent DO.
 */
export async function refreshBrokerConnectorTokens(
  env: Env,
  userId: string,
  connectorId: string,
  presetId: StaticOAuthConnectorPreset,
  signal?: AbortSignal,
): Promise<BrokerRefreshResult> {
  if (signal?.aborted) {
    return { ok: false, kind: "transient", reason: "aborted" };
  }
  const cfg = connectorOAuthConfig(env, presetId);
  if (cfg.kind !== "broker") {
    logWarn("connector_broker_refresh_failed", undefined, {
      connectorId,
      presetId,
      kind: "transient",
      reason: "not_broker_config",
    });
    return { ok: false, kind: "transient", reason: "not_broker_config" };
  }
  const stub = assistant(env, userId);
  let stored: Awaited<ReturnType<typeof stub.manage>>;
  try {
    stored = await stub.manage({
      op: "broker_refresh_token",
      id: connectorId,
    });
  } catch (err) {
    logWarn("connector_broker_refresh_failed", err, {
      connectorId,
      presetId,
      kind: "transient",
      reason: "do_read_failed",
    });
    return { ok: false, kind: "transient", reason: "do_read_failed" };
  }
  if (signal?.aborted) {
    return { ok: false, kind: "transient", reason: "aborted" };
  }
  if (stored.error || !stored.data || !("token" in stored.data)) {
    logWarn("connector_broker_refresh_failed", undefined, {
      connectorId,
      presetId,
      kind: "transient",
      reason: "do_read_failed",
    });
    return { ok: false, kind: "transient", reason: "do_read_failed" };
  }
  const refreshToken = stored.data.token?.refreshToken;
  if (!refreshToken) {
    logWarn("connector_broker_refresh_failed", undefined, {
      connectorId,
      presetId,
      kind: "needs_reconnect",
      reason: "missing_refresh_token",
    });
    return {
      ok: false,
      kind: "needs_reconnect",
      reason: "missing_refresh_token",
    };
  }
  const exchanged = await exchangeBrokerConnectorTokens(
    env,
    cfg,
    connectorId,
    presetId,
    refreshToken,
    signal,
  );
  if (!exchanged.ok) return exchanged;
  if (signal?.aborted) {
    return { ok: false, kind: "transient", reason: "aborted" };
  }
  try {
    const saved = await stub.manage({
      op: "save_broker_tokens",
      id: connectorId,
      tokens: exchanged.tokens,
    });
    if (saved.error) {
      logWarn("connector_broker_refresh_failed", undefined, {
        connectorId,
        presetId,
        kind: "transient",
        reason: "save_failed",
      });
      return { ok: false, kind: "transient", reason: "save_failed" };
    }
    return { ok: true };
  } catch (err) {
    logWarn("connector_broker_refresh_failed", err, {
      connectorId,
      presetId,
      kind: "transient",
      reason: "save_failed",
    });
    return { ok: false, kind: "transient", reason: "save_failed" };
  }
}
