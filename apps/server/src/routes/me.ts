import {
  DASHBOARD_AUTO_RELOAD_FLAG,
  GRANDFATHERED_PRICING_FLAG,
  InboxLaterBodySchema,
  InboxMuteBodySchema,
  InboxMuteKindSchema,
  InboxReadBodySchema,
  LEGACY_GA_WIRE_FLAGS,
  LIMITS,
  MCP_PATH,
  type Me,
  type Member,
  MePatchSchema,
  type NoticeId,
  PersonHandleSchema,
  parseTier,
  R,
  SETTINGS_DIRECTORY_FLAG,
  SYSTEM_ASKS_FLAG,
  type Tier,
  workerPlanOf,
} from "@oa/shared";
import type { Context } from "hono";
import { isAssistantPersonalizationEnabled } from "../ai/personalization.js";
import { canConnect } from "../auth/agents.js";
import {
  caller,
  capOfCaller,
  interactiveSession,
  planOfMember,
  requireUser,
} from "../auth/authz.js";
import { authConfig } from "../auth/config.js";
import { isGuestRole, orgCan } from "../auth/policy.js";
import { requireFreshReauth } from "../auth/reauth.js";
import { clearSessionCookie } from "../auth/session.js";
import { instanceFeatures, instanceSignIn } from "../auth/sign-in.js";
import { creatorCount, monthOf } from "../billing/creators.js";
import { pricingView } from "../billing/pricing.js";
import { refreshPlan } from "../billing/store.js";
import { connectAvailable } from "../directory/connect.js";
import {
  instanceDirectory,
  readHealth,
  readHealthBound,
  readThawNotice,
} from "../directory/health.js";
import { emailEnabled, takeAll } from "../email/send.js";
import { runtimeFlags } from "../flags/index.js";
import { jsonBody } from "../http/body.js";
import { ApiError, appOrigin } from "../http/errors.js";
import {
  type AppEnv,
  execCtx,
  requestCaller,
  setUser,
} from "../http/middleware.js";
import { logWarn } from "../log.js";
import { markArtifactInboxUpdatesRead } from "../page-reads/index.js";
import { busHub, busOn } from "../services/bus.js";
import { listMyDecisions } from "../services/decisions.js";
import { docsState } from "../services/docs-available.js";
import { listSignInMethods, removeSignInMethod } from "../services/identity.js";
import { deferItem, inboxOf, meInboxCounts } from "../services/inbox.js";
import { markAllRead, markRead } from "../services/inbox-items.js";
import {
  addMute,
  listMutes,
  removeMute,
  removeMuteBy,
} from "../services/inbox-mutes.js";
import { getSettingsKv, toSettings } from "../services/members.js";
import { dismissNotice, meNotices } from "../services/notices.js";
import { getPrefs, putPrefs } from "../services/notification-prefs.js";
import {
  getOnboarding,
  instanceOwnerName,
  markListensAsked,
} from "../services/onboarding.js";
import { OUTSIDE_SHARING_KEY, outsideSharingOn } from "../services/outside.js";
import { handleAvailability } from "../services/person-handles.js";
import { instanceUpdate, RELEASE_KEY } from "../services/release.js";
import { directoryMode, mySharedSpaces, spacesOn } from "../services/spaces.js";
import { systemAsksOn } from "../services/system-ask-bindings.js";
import { systemInboxAccess } from "../services/system-asks.js";
import { listTeammates } from "../services/teammates.js";
import {
  getProfile,
  getUser,
  type Profile,
  setDisplayName,
} from "../services/users.js";
import { sharingHome } from "../services/xshare-in.js";
import { isBillingManager } from "./billing.js";
import { addContinuationDetails } from "./inbox-continuations.js";
import type { AppType } from "./index.js";

/**
 * A hosted install's TIER (trial | team | business), or null. Unset is null
 * quietly; any other value is a provisioning mistake: null and a log line
 * (the event only, never the value).
 */
function hostedTier(raw: string | undefined): Tier | null {
  const t = parseTier(raw);
  if (t === null && (raw ?? "").trim() !== "") logWarn("tier_unknown");
  return t;
}

async function toMe(
  c: Context<AppEnv>,
  user: Member,
  profile: Profile,
): Promise<Me> {
  const kv = await getSettingsKv(c.env);
  const s = toSettings(kv);
  const appUrl = appOrigin(c.env);
  // #3947: evaluated runtime rollout flags (booleans only; no rules/secrets).
  const flags = await runtimeFlags(c.env, user, execCtx(c));
  c.set("staleTabReload", flags[DASHBOARD_AUTO_RELOAD_FLAG]);
  const me: Me = {
    // The user's own name stays raw to them (#1894); others see a fallback.
    user: {
      ...user,
      name: profile.displayName || profile.suggestedName || user.email,
    },
    instance: {
      name: s.name,
      defaultVisibility: s.defaultVisibility,
      appUrl,
      mcpUrl: appUrl + MCP_PATH,
      emailEnabled: emailEnabled(c.env),
      plan: workerPlanOf(c.env),
      ...(docsState(c.env, flags) ? { docs: docsState(c.env, flags) } : {}),
      // Hosted tenants are upgraded by the platform: no self-host nudge
      // (review item 39).
      update:
        c.env.HOSTED === "1"
          ? null
          : instanceUpdate(user.role, kv.get(RELEASE_KEY)),
    },
    ...profile,
    flags,
  };
  // #2632: for a guest's "ask {owner} to make you a member"; nobody else gets the key.
  if (isGuestRole(user.role)) me.instanceOwner = await instanceOwnerName(c.env);
  const who0 = caller(c);
  const cap = capOfCaller(who0);
  const imp = c.var.impersonation;
  // Parity 2: one-time notices of guest shares, Access-only installs only.
  if (!imp) {
    const notices = await meNotices(c.env, user, cap, kv);
    if (notices) me.notices = notices;
  }
  // #2512: a badge failure leaves it out of /me without failing the request.
  const memoryOpts = {
    excludeMemory: !interactiveSession(c),
    systemAsks: systemInboxAccess(c, flags[SYSTEM_ASKS_FLAG]),
  };
  const whoReq = requestCaller(c);
  if (whoReq.kind === "user") {
    try {
      me.inbox = await meInboxCounts(c.env, whoReq, memoryOpts);
    } catch (e) {
      logWarn("me_inbox_count_failed", e);
    }
  }
  const exp = c.var.sessionExp;
  const isReadOnlyToken =
    c.var.tokenScope === "read" || c.var.tokenScopes !== null;
  // Hosted billing: the plan as this request's user load read it (null off
  // hosted billing).
  const plan = planOfMember(user);
  // Every install (parity 2): guests_read_only and the caller's cap reach an
  // Access-only dashboard too, or a guest sees no view-only state.
  me.instance.features = instanceFeatures(c.env);
  // P3 T13: only while a directory mode is on; health for owners and admins.
  const mode = directoryMode(c.env);
  if (mode !== "off" && !imp) {
    const admin = !isReadOnlyToken && orgCan(user, "members.manage", { cap });
    // Owners and admins also learn whether a binding exists (#2149, the same
    // D1 statement as health) and what the thaw puts back or put back (#2150,
    // its own read, run alongside).
    if (admin) {
      const [{ h, bound }, thaw] = await Promise.all([
        readHealthBound(c.env),
        readThawNotice(c.env, mode),
      ]);
      me.instance.directory = instanceDirectory(
        mode,
        h,
        true,
        Date.now(),
        bound,
        thaw,
        flags[SETTINGS_DIRECTORY_FLAG] === true && connectAvailable(c.env),
      );
    } else
      me.instance.directory = instanceDirectory(
        mode,
        await readHealth(c.env),
        false,
      );
  }
  me.auth = {
    method: c.var.authMethod ?? "access",
    readOnly: cap !== null || isReadOnlyToken || imp !== null,
    cap,
    expiresAt: exp === null ? null : new Date(exp).toISOString(),
    ...(imp
      ? {
          impersonatedBy: {
            operator: imp.operator,
            expiresAt: new Date(imp.expiresAt).toISOString(),
          },
        }
      : {}),
  };
  // Hosted M1 item 2: the caller's spaces, only with the spaces feature.
  if (spacesOn(c.env)) {
    me.personalSpaceId = user.id;
    me.spaces = await mySharedSpaces(c.env, caller(c));
  }
  // Self-serve billing (hosted only): the plan as this request's user load
  // read it. Billing details for the uncapped owner and admins, who also
  // refresh the tier on demand (at most once a minute, after the response).
  if (plan && !imp) {
    const details = !isReadOnlyToken && orgCan(user, "billing.manage", { cap });
    me.instance.billing = {
      tier: plan.tier,
      status: details ? plan.status : null,
      trialEndsAt:
        details && plan.trialEndsAt !== null
          ? new Date(plan.trialEndsAt).toISOString()
          : null,
      // Solo's trial end: only when the answer carried one.
      ...(plan.soloTrialEndsAt !== undefined
        ? {
            soloTrialEndsAt:
              details && plan.soloTrialEndsAt !== null
                ? new Date(plan.soloTrialEndsAt).toISOString()
                : null,
          }
        : {}),
      ...(details && plan.hasCustomer !== undefined
        ? { hasCustomer: plan.hasCustomer }
        : {}),
      ...(details && plan.yearlyTeamBusiness !== undefined
        ? { yearlyTeamBusiness: plan.yearlyTeamBusiness }
        : {}),
      ...(details && plan.cancelsAt !== undefined
        ? {
            cancelsAt:
              plan.cancelsAt === null
                ? null
                : new Date(plan.cancelsAt).toISOString(),
          }
        : {}),
      ...(details && plan.interval !== undefined
        ? { interval: plan.interval }
        : {}),
      ...(details && plan.renewsAt !== undefined
        ? {
            renewsAt:
              plan.renewsAt === null
                ? null
                : new Date(plan.renewsAt).toISOString(),
          }
        : {}),
      ...(details && plan.soloCheckedOut !== undefined
        ? { soloCheckedOut: plan.soloCheckedOut }
        : {}),
      ...(details && plan.overageDue ? { overageDue: plan.overageDue } : {}),
      ...(details && flags[GRANDFATHERED_PRICING_FLAG]
        ? pricingView(plan.pricing)
        : {}),
      graceUntil:
        details && plan.graceUntil !== null
          ? new Date(plan.graceUntil).toISOString()
          : null,
      ...(details
        ? {
            creatorsThisMonth: await creatorCount(c.env, monthOf(Date.now())),
          }
        : {}),
      readOnly: plan.readOnly,
      ...(plan.reason ? { reason: plan.reason } : {}),
    };
    if (details) {
      const run = refreshPlan(c.env, Date.now(), { onDemand: true });
      const ctx = execCtx(c);
      if (ctx) ctx.waitUntil(run);
      else await run;
    }
  }
  // Hosted M1 (#359): in every sign-in mode (Access-only included, parity 1),
  // so the dashboard reads one shape.
  me.instance.hosted = c.env.HOSTED === "1";
  if (me.instance.hosted && flags["sharing.cross_instance"]) {
    me.instance.outsideSharing = kv.has(OUTSIDE_SHARING_KEY)
      ? kv.get(OUTSIDE_SHARING_KEY) === "true"
      : await outsideSharingOn(c.env);
    if (me.instance.outsideSharing && interactiveSession(c)) {
      const home = await sharingHome(c.env, user.id, execCtx(c));
      if (home) me.instance.sharingHomeUrl = home.url;
    }
  }
  // Hosted: the billing plan's tier when there is one (the same tier as
  // Me.instance.billing.tier; null for free, which has no Tier), else the
  // provisioned TIER. Features follow the same tier (featuresOf). Null off
  // hosted.
  // Read even when the plan rules: an unknown TIER is still logged.
  const provisioned = me.instance.hosted ? hostedTier(c.env.TIER) : null;
  me.instance.tier = !me.instance.hosted
    ? null
    : plan
      ? plan.tier === "free" || plan.tier === "solo"
        ? null
        : plan.tier
      : provisioned;
  // Owners also see why configured sign-in is off (AuthConfig.problems).
  if (!imp) {
    me.instance.signIn = await instanceSignIn(
      c.env,
      !isReadOnlyToken && orgCan(user, "signin.problems", { cap }),
    );
  }
  // #1291: the dashboard's bus tab follows the server's rule, never its own.
  // The request's member (it carries the cap), never PATCH's response-only
  // copy, which has none and would throw.
  const who = c.var.user;
  me.canConnect = !imp && who ? canConnect(who) : false;
  // #1293: the dashboard's bus pages show only while the bus answers.
  me.busOn = !imp && busOn(c.env);
  // Keep removed GA flags pinned true on the /me wire payload for older clients.
  me.flags = { ...(me.flags ?? flags), ...LEGACY_GA_WIRE_FLAGS } as Me["flags"];
  return me;
}

export function mountMe(app: AppType): void {
  app.get(R.me, async (c) => {
    let user = requireUser(c);
    // Back from Checkout (#5694): a billing manager's ?refreshPlan=1 reads
    // the plan before answering, and the member is loaded again so the plan
    // and its cap are the new ones. Ignored from anyone else.
    if (c.req.query("refreshPlan") === "1" && isBillingManager(c)) {
      const read = await refreshPlan(c.env, Date.now(), {
        force: true,
        ctx: execCtx(c),
      });
      const fresh = read === "stored" ? await getUser(c.env, user.id) : null;
      if (fresh) {
        setUser(c, fresh);
        user = fresh;
      }
    }
    return c.json(await toMe(c, user, await getProfile(c.env, user.id)));
  });

  // #3087 slice 7: the caller's own sign-in methods. Any signed-in user,
  // guests included; DELETE takes an interactive cookie session (a PAT or
  // OAuth grant gets 404).
  app.get(R.meSignInMethods, async (c) => {
    const user = requireUser(c);
    return c.json(
      await listSignInMethods(c.env, authConfig(c.env), user, {
        method: c.var.authMethod,
      }),
    );
  });
  app.delete("/api/v1/me/sign-in-methods/:provider", async (c) => {
    const user = requireUser(c);
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    // #3774: changing how you sign in needs a fresh sign-in.
    requireFreshReauth(c);
    const out = await removeSignInMethod(
      c.env,
      authConfig(c.env),
      user,
      {
        method: c.var.authMethod,
        epoch: c.var.sessionEpoch,
        generation: c.var.sessionGeneration ?? null,
      },
      c.req.param("provider"),
      execCtx(c),
    );
    if (out.signedOut) c.header("Set-Cookie", clearSessionCookie(c.env));
    return c.json(out);
  });

  // #2512: the "For you" inbox. Signed-in callers only, like /me; the list is
  // the caller's own, so no one reads another person's.
  app.get(R.meInbox, async (c) => {
    const user = requireUser(c);
    const who = requestCaller(c);
    if (who.kind !== "user")
      throw new ApiError("unauthorized", "Login required");
    const flags = await runtimeFlags(c.env, user, execCtx(c));
    const result = await inboxOf(c.env, who, c.req.query("cursor"), {
      permalinks: flags["comments.permalinks"],
      excludeMemory: !interactiveSession(c),
      systemAsks: systemInboxAccess(c, flags[SYSTEM_ASKS_FLAG]),
      unreadOnly: c.req.query("unread") === "1",
    });
    await addContinuationDetails(c, who, result.updates);
    return c.json(result);
  });

  // #2456 Phase 2 Slice A: the caller's decisions and open asks across pages.
  app.get(R.meDecisions, async (c) => {
    requireUser(c);
    const who = requestCaller(c);
    if (who.kind !== "user")
      throw new ApiError("unauthorized", "Login required");
    return c.json(
      await listMyDecisions(c.env, who, {
        excludeMemory: !interactiveSession(c),
      }),
    );
  });

  // Mark items read by id (an update, or a mention), or unread updates for a
  // viewed artifact/thread: another person's ids and asks match nothing.
  // Read-all clears updates only; a mention clears by id.
  app.post(R.meInboxRead, async (c) => {
    const user = requireUser(c);
    // A person in a browser only: never a personal token or an agent grant.
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    const body = await jsonBody(c, InboxReadBodySchema);
    if ("ids" in body) {
      return c.json({ read: await markRead(c.env, user.id, body.ids) });
    }
    const who = requestCaller(c);
    if (who.kind !== "user")
      throw new ApiError("unauthorized", "Login required");
    return c.json({
      read: await markArtifactInboxUpdatesRead(c.env, who, body),
    });
  });
  // #2577: the other team members (id, name, initials; never an email), for
  // the person picker. Members only: a guest, or a capped caller, gets 403.
  app.get(R.meTeammates, async (c) => {
    const user = requireUser(c);
    if (!orgCan(user, "teammates.read", { cap: capOfCaller(caller(c)) }))
      throw new ApiError("members_only", "The team list is for members");
    // A person in a browser only: never a token, a grant or an agent.
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    return c.json(await listTeammates(c.env, user.id));
  });
  // #2577: the caller was asked about "listens to". Once; a repeat changes
  // nothing. A person in a browser only; the checklist's own rules for who.
  app.post(R.meOnboardingListensAsked, async (c) => {
    const user = requireUser(c);
    if (
      !orgCan(user, "onboarding.own", {
        cap: capOfCaller(caller(c)),
        read: false,
      })
    )
      throw new ApiError("members_only", "The checklist is for members");
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    await markListensAsked(c.env, user.id);
    return c.json(await getOnboarding(c.env, user));
  });
  // #2512 S4: the caller's own notification choices. Reading is any signed-in
  // person's; saving takes a person in a browser (never a token, a grant or an
  // agent), so no agent can open the lock screen or turn off quiet hours.
  app.get(R.meNotificationPrefs, async (c) => {
    const user = requireUser(c);
    return c.json(await getPrefs(c.env, user.id));
  });
  app.put(R.meNotificationPrefs, async (c) => {
    const user = requireUser(c);
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new ApiError("bad_request", "Invalid JSON body");
    }
    const saved = await putPrefs(c.env, user.id, body);
    // #2759: their own agents on the bus hear of a changed quiet-hours window.
    // Their own hub only; a failure never fails the save.
    try {
      await busHub(c.env, user.id)?.ownerAwayChanged();
    } catch (e) {
      logWarn("bus_owner_away_changed_failed", e);
    }
    return c.json(saved);
  });
  // #2512 S4: what the caller muted from browser notifications. A mute stops
  // push only. Reading is the caller's own; changing takes a person in a
  // browser (never a token, a grant or an agent).
  app.get(R.meInboxMutes, async (c) => {
    const user = requireUser(c);
    return c.json(
      await listMutes(c.env, user, { excludeMemory: !interactiveSession(c) }),
    );
  });
  app.post(R.meInboxMutes, async (c) => {
    const user = requireUser(c);
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    return c.json(
      await addMute(c.env, user, await jsonBody(c, InboxMuteBodySchema)),
    );
  });
  // #2921: unmute a thread agent without its id (the page never has one).
  app.delete(R.meInboxMutes, async (c) => {
    const user = requireUser(c);
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    await removeMuteBy(c.env, user, await jsonBody(c, InboxMuteBodySchema));
    return c.body(null, 204);
  });
  app.delete("/api/v1/me/inbox/mutes/:kind/:id", async (c) => {
    const user = requireUser(c);
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    const kind = InboxMuteKindSchema.safeParse(c.req.param("kind"));
    if (!kind.success) throw new ApiError("bad_request", "Unknown kind");
    await removeMute(c.env, user.id, kind.data, c.req.param("id"));
    return c.body(null, 204);
  });
  // #2762 "Later": set or replace a Needs-you wake time. A person in a browser only.
  app.post("/api/v1/me/inbox/:id/later", async (c) => {
    const user = requireUser(c);
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    const who = requestCaller(c);
    if (who.kind !== "user")
      throw new ApiError("unauthorized", "Login required");
    const { until, timeZone } = await jsonBody(c, InboxLaterBodySchema);
    const minute = new Date().toISOString().slice(0, 16);
    if (
      (await takeAll(c.env, [
        [`later:${user.id}`, LIMITS.viewerWritesPerMin, minute],
      ])) !== -1
    )
      throw new ApiError(
        "rate_limited",
        "Too many changes. Try again shortly.",
      );
    const id = c.req.param("id");
    const access = /^(request|role|system):/.test(id)
      ? systemInboxAccess(c, await systemAsksOn(c.env, user))
      : undefined;
    return c.json(
      await deferItem(c.env, who, id, until, timeZone, Date.now(), access),
    );
  });
  app.post(R.meInboxReadAll, async (c) => {
    const user = requireUser(c);
    if (!interactiveSession(c)) throw new ApiError("not_found", "Not found");
    return c.json({ read: await markAllRead(c.env, user.id) });
  });

  // Session (CSRF-guarded by csrf() in createApp) or PAT; guests included.
  app.get(R.meHandle, async (c) => {
    const user = requireUser(c);
    const parsed = PersonHandleSchema.safeParse(c.req.query("handle"));
    if (!parsed.success) throw new ApiError("bad_request", "Invalid handle");
    const checkAssistantHandles = await isAssistantPersonalizationEnabled(
      c.env,
      user,
      execCtx(c),
    );
    return c.json(
      await handleAvailability(c.env, user.id, parsed.data, {
        checkAssistantHandles,
      }),
    );
  });
  app.patch(R.me, async (c) => {
    const user = requireUser(c);
    const patch = await jsonBody(c, MePatchSchema);
    const checkAssistantHandles =
      patch.handle !== undefined
        ? await isAssistantPersonalizationEnabled(c.env, user, execCtx(c))
        : false;
    const { member, profile } = await setDisplayName(c.env, user.id, patch, {
      checkAssistantHandles,
    });
    return c.json(await toMe(c, member, profile));
  });

  // Parity 2: dismiss a notice (R.noticeDismiss). Literal per id, so each
  // has its own gate rule; an unknown id has no route (404).
  const dismiss =
    (id: NoticeId, action: "notices.own" | "notices.manage") =>
    async (c: Context<AppEnv>) => {
      const user = requireUser(c);
      // The gate already refused anyone else (404); belt and braces.
      if (!orgCan(user, action, { cap: capOfCaller(caller(c)) }))
        throw new ApiError("not_found", "Not found");
      await dismissNotice(c.env, user.id, id);
      return c.body(null, 204);
    };
  // The caller's own list, per user: any non-guest member.
  app.post(
    "/api/v1/notices/guest_shares/dismiss",
    dismiss("guest_shares", "notices.own"),
  );
  // The install-wide summary: the uncapped org owner.
  app.post(
    "/api/v1/notices/guest_summary/dismiss",
    dismiss("guest_summary", "notices.manage"),
  );
}
