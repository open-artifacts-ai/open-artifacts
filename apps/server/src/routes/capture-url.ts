import {
  R,
  UrlCaptureInputSchema,
  UrlCapturePreviewInputSchema,
} from "@oa/shared";
import type { Context } from "hono";
import {
  callerOf,
  capOfCaller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import { cappedJson, JSON_BODY_MAX } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import { execCtx } from "../http/middleware.js";
import { capturePublicUrl, previewPublicUrl } from "../services/url-capture.js";
import type { AppType } from "./index.js";

// #5722: URL Quick Capture endpoints.
// Route policy enforces `capture.url` flag (404 when off), auth, and
// INTERACTIVE_ROUTES (browser sessions only).

function requireMemberSession(c: Context<AppEnv>) {
  c.header("Cache-Control", "private, no-store");
  if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
  const user = requireUser(c);
  if (isGuestRole(user.role) || capOfCaller(callerOf(user)) !== null) {
    throw new ApiError("forbidden", "Only members can use URL capture.");
  }
  return user;
}

export function mountCaptureUrl(app: AppType): void {
  app.post(R.captureUrlPreview, async (c) => {
    const user = requireMemberSession(c);
    const input = await cappedJson(
      c,
      UrlCapturePreviewInputSchema,
      JSON_BODY_MAX,
    );
    const preview = await previewPublicUrl(c.env, user, input);
    return c.json(preview, 200);
  });

  app.post(R.captureUrl, async (c) => {
    const user = requireMemberSession(c);
    const input = await cappedJson(c, UrlCaptureInputSchema, JSON_BODY_MAX);
    const result = await capturePublicUrl(c.env, user, input, execCtx(c));
    return c.json(result, 201);
  });
}
