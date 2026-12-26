import { ChromeExtensionStatusPutInputSchema, R } from "@oa/shared";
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
  getChromeExtensionStatus,
  updateChromeExtensionStatus,
} from "../services/chrome-extension.js";
import type { AppType } from "./index.js";

// #6011: Chrome extension account status & Save-from-URL offer dismissal.
// Route policy enforces `capture.chrome_extension` flag (404 when off), auth,
// and INTERACTIVE_ROUTES (browser sessions only).

function requireMemberSession(c: Context<AppEnv>) {
  c.header("Cache-Control", "private, no-store");
  if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
  const user = requireUser(c);
  if (isGuestRole(user.role) || capOfCaller(callerOf(user)) !== null) {
    throw new ApiError(
      "forbidden",
      "Only members can manage Chrome extension settings.",
    );
  }
  return user;
}

export function mountCaptureChromeExtension(app: AppType): void {
  app.get(R.captureChromeExtension, async (c) => {
    const user = requireMemberSession(c);
    return c.json(await getChromeExtensionStatus(c.env, user.id));
  });

  app.put(R.captureChromeExtension, async (c) => {
    const user = requireMemberSession(c);
    const input = await cappedJson(
      c,
      ChromeExtensionStatusPutInputSchema,
      JSON_BODY_MAX,
    );
    return c.json(await updateChromeExtensionStatus(c.env, user.id, input));
  });
}
