import {
  brokerConnectorRedeemRequest,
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
  LocalStdioToolCallInputSchema,
  R,
} from "@oa/shared";
import type { Context } from "hono";
import type { ConnectorAction } from "../ai/assistant-agent.js";
import { assistant } from "../ai/assistant-stub.js";
import {
  catalogWithAvailability,
  unavailablePresets,
} from "../ai/connector-availability.js";
import {
  parseOAuthTokens,
  refreshBrokerConnectorTokens,
  TRANSIENT_BROKER_REFRESH_MESSAGE,
} from "../ai/connector-broker.js";
import {
  callLocalStdioConnectorTool,
  listLocalStdioConnectors,
  listLocalStdioConnectorTools,
} from "../ai/local-stdio-connectors.js";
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
    // this install has no app for it, the sign-in relay holds none, or the
    // provider blocks connection.
    const unavailable = await unavailablePresets(c.env);
    const reason = input.presetId ? unavailable[input.presetId] : undefined;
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
    let result = await run(c, { op: "refresh", id, allowBrokerRefresh: true });
    const brokerRefresh =
      result &&
      "brokerRefresh" in result &&
      result.brokerRefresh &&
      typeof result.brokerRefresh === "object" &&
      "connectorId" in result.brokerRefresh &&
      "presetId" in result.brokerRefresh &&
      typeof result.brokerRefresh.connectorId === "string" &&
      typeof result.brokerRefresh.presetId === "string" &&
      isStaticOAuthConnectorPreset(result.brokerRefresh.presetId)
        ? {
            connectorId: result.brokerRefresh.connectorId,
            presetId: result.brokerRefresh.presetId,
          }
        : null;
    if (brokerRefresh && c.var.user) {
      const { connectorId, presetId } = brokerRefresh;
      const refreshed = await refreshBrokerConnectorTokens(
        c.env,
        c.var.user.id,
        connectorId,
        presetId,
      );
      if (refreshed.ok) {
        result = await run(c, {
          op: "refresh",
          id,
          allowBrokerRefresh: false,
        });
      } else if (refreshed.kind === "needs_reconnect") {
        const marked = await run(c, {
          op: "mark_needs_reconnect",
          id: connectorId,
        });
        return c.json({
          ok: false,
          ...(marked && "connector" in marked
            ? { connector: marked.connector }
            : {}),
          error: "Reconnect this account.",
        });
      } else {
        return c.json({
          ok: false,
          ...(result && "connector" in result
            ? { connector: result.connector }
            : {}),
          error: TRANSIENT_BROKER_REFRESH_MESSAGE,
        });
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
  // Local stdio MCP connectors via Desktop helper relay (#5309), behind ai.local_stdio_connectors.
  app.get(R.aiLocalStdioConnectors, async (c) => {
    const user = c.var.user;
    if (!user) throw new ApiError("unauthorized", "Login required");
    c.header("cache-control", "no-store");
    return c.json(await listLocalStdioConnectors(c.env, user, execCtx(c)));
  });
  app.get("/api/v1/ai/connectors/local/:id/tools", async (c) => {
    const user = c.var.user;
    if (!user) throw new ApiError("unauthorized", "Login required");
    c.header("cache-control", "no-store");
    return c.json(
      await listLocalStdioConnectorTools(
        c.env,
        user,
        c.req.param("id"),
        c.req.query("machineId") || undefined,
        execCtx(c),
      ),
    );
  });
  app.post("/api/v1/ai/connectors/local/:id/call", sameOrigin(), async (c) => {
    const user = c.var.user;
    if (!user) throw new ApiError("unauthorized", "Login required");
    c.header("cache-control", "no-store");
    const input = await body(c, LocalStdioToolCallInputSchema);
    return c.json(
      await callLocalStdioConnectorTool(
        c.env,
        user,
        c.req.param("id"),
        input,
        execCtx(c),
      ),
    );
  });
}
