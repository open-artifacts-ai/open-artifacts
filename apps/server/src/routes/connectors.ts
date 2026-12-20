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
import { interactiveSession } from "../auth/authz.js";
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
  app.get(R.aiConnectors, async (c) => c.json(await run(c, { op: "list" })));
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
  app.post(R.aiConnectorsOAuthStart, async (c) =>
    c.json(
      await run(c, {
        op: "start",
        input: await body(c, ConnectorOAuthStartSchema),
      }),
    ),
  );
  app.get(R.aiConnectorsOAuthCallback, async (c) => {
    const { state, code, error, iss } = c.req.query();
    const result = await run(c, {
      op: "callback",
      state: state ?? "",
      code: error ? undefined : code,
      iss,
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
  app.post("/api/v1/ai/connectors/:id/refresh", async (c) =>
    c.json(await run(c, { op: "refresh", id: c.req.param("id") })),
  );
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
