import {
  OnboardingEventSchema,
  OnboardingPatchSchema,
  R,
  RATE_PREFIX,
} from "@oa/shared";
import type { Context } from "hono";
import {
  caller,
  capOfCaller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { cappedJson, jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import {
  analyticsOn,
  onboardingAnalyticsOn,
  trackOnboardingEvent,
} from "../services/analytics.js";
import {
  ensureWelcome,
  getOnboarding,
  setOnboarding,
} from "../services/onboarding.js";
import type { AppType } from "./index.js";

/** The caller's own checklist (#2632): any non-guest member; a guest gets 403. */
function member(c: Context<AppEnv>) {
  const user = requireUser(c);
  if (
    !orgCan(user, "onboarding.own", {
      cap: capOfCaller(caller(c)),
      read: c.req.method === "GET",
    })
  )
    throw new ApiError("members_only", "The checklist is for members");
  return user;
}

// Library progress follows ordinary pages. Only an interactive session can
// include Memory, and it still does by default.
const excludeMemory = (c: Context<AppEnv>) =>
  !interactiveSession(c) || c.req.query("excludeMemory") === "true";

export function mountOnboarding(app: AppType): void {
  app.post(R.onboardingEvents, async (c) => {
    const user = member(c);
    // Authenticate even on a disabled install. Don't read bodies, evaluate
    // flags, spend the rate limit or schedule work when there is no sink.
    if (!analyticsOn(c.env)) return c.body(null, 204);
    const ctx = execCtx(c);
    if (!(await onboardingAnalyticsOn(c.env, user, ctx)))
      throw new ApiError("not_found", "Not found");
    // Separate from OAuth and sign-in budgets. Drop rather than forward
    // unmetered telemetry when the limiter isn't available.
    const limit = c.env.RL_ANON;
    if (!limit) return c.body(null, 204);
    if (!(await limit.limit({ key: RATE_PREFIX.onboarding + user.id })).success)
      throw new ApiError("rate_limited", "Too many requests", undefined, {
        "retry-after": "60",
      });
    const event = await cappedJson(c, OnboardingEventSchema, 1024);
    trackOnboardingEvent(c.env, user, event, ctx);
    return c.body(null, 204);
  });

  app.get(R.onboarding, async (c) => {
    const user = member(c);
    // The Welcome is seeded after sign-in: a first read waits for it (#2632).
    await ensureWelcome(c.env, user, capOfCaller(caller(c)) !== null);
    return c.json(
      await getOnboarding(c.env, user, {
        excludeMemory: excludeMemory(c),
      }),
    );
  });

  app.put(R.onboarding, async (c) => {
    const user = member(c);
    const patch = await jsonBody(c, OnboardingPatchSchema);
    return c.json(
      await setOnboarding(c.env, user, patch, {
        excludeMemory: excludeMemory(c),
      }),
    );
  });
}
