import { EmailCapturePutInputSchema, R } from "@oa/shared";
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
import {
  getCaptureEmailConfig,
  rotateCaptureEmailToken,
  updateCaptureEmailConfig,
} from "../services/email-capture.js";
import type { AppType } from "./index.js";

// #5725: personal inbound email capture address settings.
// Route policy enforces `capture.email` flag (404 when off), auth, and
// INTERACTIVE_ROUTES (browser sessions only).

function requireMemberSession(c: Context<AppEnv>) {
  c.header("Cache-Control", "private, no-store");
  if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
  const user = requireUser(c);
  if (isGuestRole(user.role) || capOfCaller(callerOf(user)) !== null) {
    throw new ApiError("forbidden", "Only members can use email capture.");
  }
  return user;
}

export function mountCaptureEmail(app: AppType): void {
  app.get(R.captureEmail, async (c) => {
    const user = requireMemberSession(c);
    return c.json(await getCaptureEmailConfig(c.env, user.id));
  });

  app.put(R.captureEmail, async (c) => {
    const user = requireMemberSession(c);
    const input = await cappedJson(
      c,
      EmailCapturePutInputSchema,
      JSON_BODY_MAX,
    );
    return c.json(await updateCaptureEmailConfig(c.env, user.id, input));
  });

  app.post(R.captureEmailRotate, async (c) => {
    const user = requireMemberSession(c);
    return c.json(await rotateCaptureEmailToken(c.env, user.id));
  });
}
