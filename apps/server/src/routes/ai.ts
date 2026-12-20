import {
  HostedAiAskInputSchema,
  HostedAiDraftInputSchema,
  R,
} from "@oa/shared";
import { runHostedAiAsk, runHostedAiDraft } from "../ai/dispatch.js";
import { interactiveSession } from "../auth/authz.js";
import { cappedJson, JSON_BODY_MAX } from "../http/body.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError } from "../http/errors.js";
import { execCtx, requestCaller } from "../http/middleware.js";
import { authorizePage } from "../page-reads/index.js";
import { mountAssistantGithub } from "./ai-github.js";
import { mountWatches } from "./ai-watches.js";
import type { AppType } from "./index.js";

const ARTIFACT_AI_ASK = "/api/v1/artifacts/:id/ai/ask";

/**
 * Hosted built-in agent REST endpoints (#5211), both fail-closed behind
 * Quonfig `agents.hosted_ai` in ROUTE_POLICY (404 when off).
 */
export function mountAi(app: AppType): void {
  mountWatches(app);
  mountAssistantGithub(app);
  // "Draft with AI": creates a v1 artifact/doc from a user prompt.
  app.post(R.aiDraft, async (c) => {
    const user = c.var.user;
    if (!user) throw new ApiError("unauthorized", "Login required");
    if (isEmbedRequest(c.req.raw) || c.req.header("x-oa-embed") === "1") {
      throw new ApiError("forbidden", "Hosted AI is not available in an embed");
    }
    const input = await cappedJson(c, HostedAiDraftInputSchema, JSON_BODY_MAX);
    const result = await runHostedAiDraft({
      env: c.env,
      user,
      caller: requestCaller(c),
      input,
      exec: execCtx(c),
    });
    return c.json(result, 201);
  });

  // Live Docs "Ask Agent" / artifact invocation targeting @Assistant.
  app.post(ARTIFACT_AI_ASK, async (c) => {
    const user = c.var.user;
    if (!user) throw new ApiError("unauthorized", "Login required");
    if (isEmbedRequest(c.req.raw) || c.req.header("x-oa-embed") === "1") {
      throw new ApiError("forbidden", "Hosted AI is not available in an embed");
    }
    const id = c.req.param("id") ?? "";
    const caller = requestCaller(c);
    const proof = await authorizePage(c.env, caller, id, "comments.write");
    const input = await cappedJson(c, HostedAiAskInputSchema, JSON_BODY_MAX);
    const result = await runHostedAiAsk({
      env: c.env,
      user,
      caller,
      proof,
      interactive: interactiveSession(c),
      input,
      exec: execCtx(c),
    });
    return c.json(result, 200);
  });
}
