import {
  brokerConnectorRedeemRequest,
  brokerConnectorRefreshRequest,
  isStaticOAuthConnectorPreset,
} from "@oa/auth-core";
import {
  ConnectorAssistantKeySchema,
  ConnectorAttachmentSchema,
  ConnectorCreateInputSchema,
  ConnectorHandoffCompleteSchema,
  ConnectorOAuthStartSchema,
  ConnectorPatchSchema,
  ConnectorTestInputSchema,
  R,
} from "@oa/shared";
import type { Context } from "hono";
import type { ConnectorAction } from "../ai/assistant-agent.js";
import { assistant } from "../ai/assistant-stub.js";
import {
  catalogWithAvailability,
  unavailablePresets,
} from "../ai/connector-availability.js";
import type { OAuthTokens } from "../ai/remote.js";
import { interactiveSession } from "../auth/authz.js";
import { brokerFetch } from "../auth/broker-transport.js";
import { connectorOAuthConfig } from "../auth/config.js";
import { cappedJson, JSON_BODY_MAX, type Parser } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, execCtx, sameOrigin } from "../http/middleware.js";
import {
  cancelConnectorHandoff,
  completeConnectorHandoff,
  getConnectorHandoff,
} from "../services/instance-config.js";
import type { AppType } from "./index.js";

type Ctx = Context<AppEnv>;
async function body<T>(c: Ctx, schema: Parser<T>) {
  try {
    return await cappedJson(c, schema, JSON_BODY_MAX);
  } catch (e) {
    if (e instanceof ApiError && e.code === "bad_request")
      throw new ApiError("validation_error", "Check the connector settings.");
    throw e;
  }
}
async function run(c: Ctx, action: ConnectorAction) {
  const user = c.var.user;
  if (!user) throw new ApiError("unauthorized", "Login required");
  const res = await assistant(c.env, user.id).manage(action);
  if (res.error) throw new ApiError(res.error.code, res.error.message);
  return res.data;
}
function parseOAuthTokens(raw: unknown): OAuthTokens | null {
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
export function mountConnectors(app: AppType) {
  app.get(R.aiConnectors, async (c) => {
    const data = await run(c, { op: "list" });
    return c.json({
      ...(data && "connectors" in data ? { connectors: data.connectors } : {}),
      catalog: await catalogWithAvailability(c.env),
    });
  });
  app.post(R.aiConnectorsTest, async (c) =>
    c.json(
      await run(c, {
        op: "test",
        input: await body(c, ConnectorTestInputSchema),
      }),
    ),
  );
  app.post(R.aiConnectors, async (c) => {
    const data = await run(c, {
      op: "create",
      input: await body(c, ConnectorCreateInputSchema),
    });
    if (!data || !("connector" in data))
      throw new ApiError("connector_unreachable", "Connection failed.");
    return c.json(
      {
        connector: data.connector,
        ...("authorizeUrl" in data ? { authorizeUrl: data.authorizeUrl } : {}),
      },
      201,
    );
  });
  app.post(R.aiConnectorsOAuthStart, async (c) => {
    const input = await body(c, ConnectorOAuthStartSchema);
    // Say no before any row is made when the preset can't be connected here:
    // this install has no app for it, or the sign-in relay holds none.
    const unavailable = await unavailablePresets(c.env);
    const reason = isStaticOAuthConnectorPreset(input.presetId)
      ? unavailable[input.presetId]
      : undefined;
    if (reason) throw new ApiError("connector_oauth_unavailable", reason);
    return c.json(await run(c, { op: "start", input, unavailable }));
  });
  app.get(R.aiConnectorsOAuthCallback, async (c) => {
    const { state, code, error, iss, bstate } = c.req.query();
    if (bstate && code && !error) {
      const prepared = await run(c, {
        op: "prepare_broker_callback",
        state: state ?? "",
      });
      if (prepared && "redirect" in prepared && prepared.redirect)
        return c.redirect(prepared.redirect, 302);
      if (
        prepared &&
        "connectorId" in prepared &&
        "presetId" in prepared &&
        "verifier" in prepared &&
        "nonce" in prepared &&
        "flowId" in prepared
      ) {
        const cfg = connectorOAuthConfig(c.env, prepared.presetId);
        let tokens: OAuthTokens | undefined;
        let failure = "authorization_failed";
        if (cfg.kind === "broker") {
          try {
            const req = await brokerConnectorRedeemRequest(
              cfg,
              prepared.presetId,
              {
                code,
                verifier: prepared.verifier,
                nonce: prepared.nonce,
                bstate,
              },
            );
            // Runs inside withBrokerProps so hosted installs use ctx.props.AUTH_BROKER.
            const res = await brokerFetch(c.env, "auth", req);
            if (res.ok)
              tokens =
                parseOAuthTokens(await res.json().catch(() => null)) ??
                undefined;
            else {
              // The relay answers 503 when it holds no app for this preset.
              if (res.status === 503) failure = "not_configured";
              await res.body?.cancel();
            }
          } catch {
            tokens = undefined;
          }
        }
        const finished = await run(c, {
          op: "finish_broker_callback",
          connectorId: prepared.connectorId,
          flowId: prepared.flowId,
          tokens,
          returnTo: prepared.returnTo,
          error: tokens ? undefined : failure,
        });
        return c.redirect(
          (finished && "redirect" in finished ? finished.redirect : null) ??
            "/settings/connectors?oauth_error=authorization_failed",
          302,
        );
      }
    }
    const result = await run(c, {
      op: "callback",
      state: state ?? "",
      code: error ? undefined : code,
      iss,
      error,
    });
    return c.redirect(
      (result && "redirect" in result ? result.redirect : null) ??
        "/settings/connectors?oauth_error=invalid_state",
      302,
    );
  });
  app.patch("/api/v1/ai/connectors/:id", async (c) =>
    c.json(
      await run(c, {
        op: "patch",
        id: c.req.param("id"),
        input: await body(c, ConnectorPatchSchema),
      }),
    ),
  );
  app.put("/api/v1/ai/connectors/:id/assistants/:assistantKey", async (c) => {
    const key = ConnectorAssistantKeySchema.safeParse(
      c.req.param("assistantKey"),
    );
    if (!key.success)
      throw new ApiError("validation_error", "Invalid assistant.");
    const { enabled } = await body(c, ConnectorAttachmentSchema);
    return c.json(
      await run(c, {
        op: "attach",
        id: c.req.param("id"),
        key: key.data,
        enabled,
      }),
    );
  });
  app.post("/api/v1/ai/connectors/:id/refresh", async (c) => {
    const id = c.req.param("id");
    let result = await run(c, { op: "refresh", id });
    if (
      result &&
      "connector" in result &&
      result.connector &&
      result.connector.status === "needs_reconnect" &&
      isStaticOAuthConnectorPreset(result.connector.presetId)
    ) {
      const cfg = connectorOAuthConfig(c.env, result.connector.presetId);
      if (cfg.kind === "broker") {
        const stored = await run(c, { op: "broker_refresh_token", id });
        const rt =
          stored && "token" in stored ? stored.token?.refreshToken : null;
        if (rt) {
          try {
            const req = await brokerConnectorRefreshRequest(
              cfg,
              result.connector.presetId,
              { refreshToken: rt },
            );
            const res = await brokerFetch(c.env, "auth", req);
            let tokens: OAuthTokens | null = null;
            if (res.ok) {
              tokens = parseOAuthTokens(await res.json().catch(() => null));
            } else {
              await res.body?.cancel();
            }
            if (tokens) {
              await run(c, { op: "save_broker_tokens", id, tokens });
              result = await run(c, { op: "refresh", id });
            }
          } catch {
            // Fall through with original needs_reconnect result.
          }
        }
      }
    }
    return c.json(result);
  });
  app.delete("/api/v1/ai/connectors/:id", async (c) =>
    c.json(await run(c, { op: "delete", id: c.req.param("id") })),
  );
  // Zero-secret browser handoffs for staged custom connectors (#5431).
  app.get("/api/v1/ai/connectors/handoffs/:token", async (c) => {
    const user = c.var.user;
    if (!user || !interactiveSession(c)) {
      throw new ApiError(
        "forbidden",
        "Open this handoff link in your browser while signed in.",
      );
    }
    c.header("cache-control", "no-store");
    return c.json(
      await getConnectorHandoff(c.env, user, c.req.param("token"), execCtx(c)),
    );
  });
  app.post(
    "/api/v1/ai/connectors/handoffs/:token/complete",
    sameOrigin(),
    async (c) => {
      const user = c.var.user;
      if (!user || !interactiveSession(c)) {
        throw new ApiError(
          "forbidden",
          "Open this handoff link in your browser while signed in.",
        );
      }
      c.header("cache-control", "no-store");
      const input = await body(c, ConnectorHandoffCompleteSchema);
      return c.json(
        await completeConnectorHandoff(
          c.env,
          user,
          c.req.param("token"),
          input,
          execCtx(c),
        ),
        201,
      );
    },
  );
  app.delete(
    "/api/v1/ai/connectors/handoffs/:token",
    sameOrigin(),
    async (c) => {
      const user = c.var.user;
      if (!user || !interactiveSession(c)) {
        throw new ApiError(
          "forbidden",
          "Open this handoff link in your browser while signed in.",
        );
      }
      c.header("cache-control", "no-store");
      return c.json(
        await cancelConnectorHandoff(
          c.env,
          user,
          c.req.param("token"),
          execCtx(c),
        ),
      );
    },
  );
}
