import {
  ONBOARDING_DESKTOP_FIRST_FLAG,
  ONBOARDING_WIZARD_V1_FLAG,
  OnboardingEventSchema,
  OnboardingPatchSchema,
  OnboardingStarterCreateSchema,
  OnboardingWizardPatchSchema,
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
import { runtimeFlags } from "../flags/index.js";
import { cappedJson, jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, execCtx, requestCaller } from "../http/middleware.js";
import { analyticsOn, trackOnboardingEvent } from "../services/analytics.js";
import {
  ensureWelcome,
  getOnboarding,
  setOnboarding,
} from "../services/onboarding.js";
import {
  createOnboardingStarter,
  getOnboardingWizardState,
  patchOnboardingWizard,
} from "../services/onboarding-wizard.js";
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

/** Fail-closed guard for `onboarding.wizard_v1` (#6109): 404 with zero DB reads/writes when off. */
async function requireWizardEnabled(
  c: Context<AppEnv>,
  user: ReturnType<typeof member>,
): Promise<void> {
  const flags = await runtimeFlags(c.env, user, execCtx(c), {
    allowStale: false,
    only: [ONBOARDING_WIZARD_V1_FLAG],
  });
  if (flags[ONBOARDING_WIZARD_V1_FLAG] !== true) {
    throw new ApiError("not_found", "Not found");
  }
}

// Library progress follows ordinary pages. Only an interactive session can
// include Memory, and it still does by default.
const excludeMemory = (c: Context<AppEnv>) =>
  !interactiveSession(c) || c.req.query("excludeMemory") === "true";

export function mountOnboarding(app: AppType): void {
  app.post(R.onboardingEvents, async (c) => {
    const user = member(c);
    // Authenticate even on a disabled install. Don't read bodies, spend the
    // rate limit or schedule work when there is no sink.
    if (!analyticsOn(c.env)) return c.body(null, 204);
    const ctx = execCtx(c);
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
    const flags = await runtimeFlags(c.env, user, execCtx(c), {
      allowStale: false,
      only: [ONBOARDING_DESKTOP_FIRST_FLAG, ONBOARDING_WIZARD_V1_FLAG],
    });
    const desktopFirst = flags[ONBOARDING_DESKTOP_FIRST_FLAG];
    const wizardOn = flags[ONBOARDING_WIZARD_V1_FLAG];
    const noMemory = excludeMemory(c);
    // The Welcome is seeded after sign-in: a first read waits for it (#2632).
    await ensureWelcome(c.env, user, capOfCaller(caller(c)) !== null);
    const legacy = await getOnboarding(c.env, user, {
      excludeMemory: noMemory,
      desktopFirst,
    });
    if (!wizardOn) return c.json(legacy);
    const wizard = await getOnboardingWizardState(c.env, user, {
      excludeMemory: noMemory,
    });
    return c.json({ ...legacy, wizard });
  });

  app.put(R.onboarding, async (c) => {
    const user = member(c);
    const desktopFirst = (
      await runtimeFlags(c.env, user, execCtx(c), {
        allowStale: false,
        only: [ONBOARDING_DESKTOP_FIRST_FLAG],
      })
    )[ONBOARDING_DESKTOP_FIRST_FLAG];
    const patch = await jsonBody(c, OnboardingPatchSchema);
    if (patch.desktopNudgeDismissed !== undefined && !desktopFirst) {
      throw new ApiError("not_found", "Not found");
    }
    return c.json(
      await setOnboarding(c.env, user, patch, {
        excludeMemory: excludeMemory(c),
        desktopFirst,
      }),
    );
  });

  // #6109: 5-screen onboarding wizard endpoints (fail closed 404 when off).
  app.get(R.onboardingWizard, async (c) => {
    const user = member(c);
    await requireWizardEnabled(c, user);
    return c.json(
      await getOnboardingWizardState(c.env, user, {
        excludeMemory: excludeMemory(c),
      }),
    );
  });

  app.patch(R.onboarding, async (c) => {
    const user = member(c);
    await requireWizardEnabled(c, user);
    const patch = await jsonBody(c, OnboardingWizardPatchSchema);
    return c.json(
      await patchOnboardingWizard(c.env, user, patch, {
        ctx: execCtx(c),
        surface: c.req.header("x-oa-surface"),
        excludeMemory: excludeMemory(c),
      }),
    );
  });

  app.post(R.onboardingStarter, async (c) => {
    const user = member(c);
    await requireWizardEnabled(c, user);
    const input = await jsonBody(c, OnboardingStarterCreateSchema);
    const out = await createOnboardingStarter(
      c.env,
      user,
      requestCaller(c),
      input,
      {
        ctx: execCtx(c),
        surface: c.req.header("x-oa-surface"),
        excludeMemory: excludeMemory(c),
      },
    );
    return c.json(out, out.created ? 201 : 200);
  });
}
