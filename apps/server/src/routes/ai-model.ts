import { AssistantModelPatchSchema, R } from "@oa/shared";
import type { Context } from "hono";
import { requireEligible } from "../ai/library.js";
import {
  getAssistantDefaultModel,
  updateAssistantDefaultModel,
} from "../ai/model-policy.js";
import { interactiveSession } from "../auth/authz.js";
import { cappedJson, JSON_BODY_MAX } from "../http/body.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import type { AppType } from "./index.js";

function ownerMember(c: Context<AppEnv>) {
  const user = c.var.user;
  if (!user) throw new ApiError("unauthorized", "Login required");
  if (isEmbedRequest(c.req.raw) || c.req.header("x-oa-embed") === "1") {
    throw new ApiError("forbidden", "Hosted AI is not available in an embed");
  }
  if (!interactiveSession(c)) {
    throw new ApiError(
      "forbidden",
      "Sign in from a browser to manage assistant model preferences.",
    );
  }
  requireEligible(c.env, user);
  return user;
}

/**
 * #6142: Per-member default hosted Assistant model preference routes, fail-closed
 * behind `[ai.frontier_models, agents.hosted_ai]` in ROUTE_POLICY (404 when off).
 */
export function mountAssistantModel(app: AppType): void {
  app.get(R.assistantModel, async (c) => {
    const user = ownerMember(c);
    return c.json(
      await getAssistantDefaultModel(c.env, user.id, { frontierOn: true }),
    );
  });

  app.patch(R.assistantModel, async (c) => {
    const user = ownerMember(c);
    const patch = await cappedJson(c, AssistantModelPatchSchema, JSON_BODY_MAX);
    return c.json(
      await updateAssistantDefaultModel(c.env, user.id, patch.model),
    );
  });
}
