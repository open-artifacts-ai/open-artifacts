import {
  CAPTURE_MEETING_LIMITS,
  MeetingCaptureInputSchema,
  R,
} from "@oa/shared";
import type { Context } from "hono";
import {
  callerOf,
  capOfCaller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import { cappedJson } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import { execCtx } from "../http/middleware.js";
import { captureMeetingTranscript } from "../services/meeting-capture.js";
import type { AppType } from "./index.js";

// #5723: zero-bot meeting transcript capture.
// Route policy enforces `capture.meetings` flag (404 when off), auth, and
// INTERACTIVE_ROUTES (browser sessions only).

function requireMemberSession(c: Context<AppEnv>) {
  c.header("Cache-Control", "private, no-store");
  if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
  const user = requireUser(c);
  if (isGuestRole(user.role) || capOfCaller(callerOf(user)) !== null) {
    throw new ApiError(
      "forbidden",
      "Only members can capture meeting transcripts.",
    );
  }
  return user;
}

export function mountCaptureMeetings(app: AppType): void {
  app.post(R.captureMeeting, async (c) => {
    const user = requireMemberSession(c);
    const input = await cappedJson(
      c,
      MeetingCaptureInputSchema,
      CAPTURE_MEETING_LIMITS.maxBodyBytes,
    );
    const result = await captureMeetingTranscript(
      c.env,
      user,
      input,
      execCtx(c),
    );
    return c.json(result, 201);
  });
}
