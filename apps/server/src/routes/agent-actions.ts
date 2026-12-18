import { AgentActionPostSchema, isId } from "@oa/shared";
import type { Context } from "hono";
import { interactiveSession } from "../auth/authz.js";
import { cappedJson, JSON_BODY_MAX } from "../http/body.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, requestCaller } from "../http/middleware.js";
import { agentAction, authorizePage } from "../page-reads/index.js";
import type { AppType } from "./index.js";

const PATH = "/api/v1/artifacts/:id/agent-actions";

function editor(c: Context<AppEnv>) {
  if (isEmbedRequest(c.req.raw) || !interactiveSession(c))
    throw new ApiError(
      "forbidden",
      "Agent actions require an interactive session",
    );
  return authorizePage(
    c.env,
    requestCaller(c),
    c.req.param("id") ?? "",
    "publish",
  );
}

function runId(c: Context<AppEnv>) {
  const id = c.req.param("runId") ?? "";
  if (!isId(id)) throw new ApiError("not_found", "Not found");
  return id;
}

/** #5034. The route-policy gate checks the flag before authentication. No
 * corresponding dispatch tool or iframe HTTP proxy exists. */
export function mountAgentActions(app: AppType) {
  app.post(PATH, async (c) => {
    const proof = await editor(c);
    const body = await cappedJson(c, AgentActionPostSchema, JSON_BODY_MAX);
    return c.json(await agentAction(c.env, proof, { kind: "send", body }), 201);
  });
  app.get(PATH, async (c) =>
    c.json(await agentAction(c.env, await editor(c), { kind: "list" })),
  );
  app.get(`${PATH}/:runId`, async (c) =>
    c.json(
      await agentAction(c.env, await editor(c), {
        kind: "get",
        runId: runId(c),
      }),
    ),
  );
  app.post(`${PATH}/:runId/cancel`, async (c) =>
    c.json(
      await agentAction(c.env, await editor(c), {
        kind: "cancel",
        runId: runId(c),
      }),
    ),
  );
}
