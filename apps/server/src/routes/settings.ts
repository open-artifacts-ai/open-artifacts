import {
  type DomainUnprovenDetails,
  EarlyAccessPatchSchema,
  LoginProviderPutSchema,
  LoginSeatLimitPutSchema,
  LoginSettingsPutSchema,
  R,
  SettingsPatchSchema,
} from "@oa/shared";
import {
  caller,
  capOfCaller,
  planOfMember,
  requireUser,
} from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { setProviderEnabled } from "../auth/provider-sessions.js";
import { requireFreshReauth } from "../auth/reauth.js";
import { flagUserOf } from "../flags/index.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { execCtx } from "../http/middleware.js";
import { userActor } from "../services/audit.js";
import { earlyAccessView, patchEarlyAccess } from "../services/early-access.js";
import {
  firstUnproven,
  loginEditable,
  loginSettings,
  markFirstInviteSeen,
  soloPlan,
} from "../services/login.js";
import { applyLoginChange } from "../services/login-apply.js";
import { patchSettings, settingsView } from "../services/members.js";
import { ensureSeatLimit, setSeatLimit } from "../services/seat-limit.js";
import { spacesOn } from "../services/spaces.js";
import type { AppType } from "./index.js";
import { requireManager } from "./members.js";

// C0, DEL, C1, and bidi controls (ALM, LRM/RLM, LRE..RLO, LRI..PDI).
const isControl = (cp: number) =>
  cp <= 0x1f ||
  (cp >= 0x7f && cp <= 0x9f) ||
  cp === 0x061c ||
  cp === 0x200e ||
  cp === 0x200f ||
  (cp >= 0x202a && cp <= 0x202e) ||
  (cp >= 0x2066 && cp <= 0x2069);

/** Trimmed instance name; 400 if blank or containing control characters. */
function cleanName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new ApiError("bad_request", "Name must not be blank");
  if ([...name].some((ch) => isControl(ch.codePointAt(0) ?? 0)))
    throw new ApiError("bad_request", "Name contains control characters");
  return name;
}

/** #4308: Early Access is the owner's and admins' (403 admins_only, as the route gate). */
function requireEarlyAccessAdmin(c: Parameters<typeof requireUser>[0]) {
  const user = requireUser(c);
  if (
    !orgCan(user, "settings.manage", {
      cap: capOfCaller(caller(c)),
      read: c.req.method === "GET",
    })
  )
    throw new ApiError(
      "admins_only",
      "Only workspace owners and admins can change this",
    );
  return user;
}

export function mountSettings(app: AppType): void {
  // Any member (owner/admin/member); guests get 404, anonymous 401.
  app.get(R.settings, async (c) => {
    const user = requireUser(c);
    if (!orgCan(user, "settings.read"))
      throw new ApiError("not_found", "Not found");
    return c.json(await settingsView(c.env, spacesOn(c.env)));
  });

  app.patch(R.settings, async (c) => {
    const actor = requireManager(c);
    const patch = await jsonBody(c, SettingsPatchSchema);
    if (patch.name !== undefined) patch.name = cleanName(patch.name);
    // #2590: only the owner turns outside sharing on or off.
    if (
      patch.outsideSharing !== undefined &&
      !orgCan(actor, "outside.manage", { cap: capOfCaller(caller(c)) })
    )
      throw new ApiError("owner_only", "Only the owner can change this");
    return c.json(
      await patchSettings(c.env, patch, {
        spaces: spacesOn(c.env),
        by: userActor(actor.id),
        ctx: execCtx(c),
      }),
    );
  });

  // #4308: Settings -> Early Access. The route policy is the gate: 404
  // while labs.early_access is off, then owner or admin (403 admins_only).
  app.get(R.settingsEarlyAccess, async (c) => {
    requireEarlyAccessAdmin(c);
    return c.json(
      await earlyAccessView(c.env, flagUserOf(caller(c)), execCtx(c)),
    );
  });

  app.patch(R.settingsEarlyAccess, async (c) => {
    const user = requireEarlyAccessAdmin(c);
    const patch = await jsonBody(c, EarlyAccessPatchSchema);
    return c.json(
      await patchEarlyAccess(
        c.env,
        flagUserOf(caller(c)),
        patch,
        userActor(user.id),
        execCtx(c),
      ),
    );
  });

  // #2520: login settings. Owner or admin read; the owner changes them.
  app.get(R.loginSettings, async (c) => {
    const user = requireManager(c);
    return c.json(
      await loginSettings(c.env, user.id, c.var.sessionHd, planOfMember(user)),
    );
  });

  app.post(R.loginFirstInviteSeen, async (c) => {
    const user = requireManager(c);
    await markFirstInviteSeen(c.env, user.id);
    return c.body(null, 204);
  });

  // #2580: the owner changes the domain join's seat limit. No fresh login:
  // it only narrows or widens who the join admits, never the domains.
  app.put(R.loginSeatLimit, async (c) => {
    const user = requireUser(c);
    if (!orgCan(user, "login.manage", { cap: capOfCaller(caller(c)) }))
      throw new ApiError("not_found", "Not found");
    const body = await jsonBody(c, LoginSeatLimitPutSchema);
    if (soloPlan(planOfMember(user)))
      throw new ApiError("forbidden", "Joining by domain is a Team feature.", {
        reason: "plan_required",
      });
    await setSeatLimit(c.env, body.seatLimit, userActor(user.id));
    return c.json(
      await loginSettings(c.env, user.id, c.var.sessionHd, planOfMember(user)),
    );
  });

  // Order: the body, a fresh login, the proof of every domain, then the
  // apply, which waits for a platform route (409 apply_pending until then).
  app.put(R.loginSettings, async (c) => {
    const user = requireUser(c);
    if (!orgCan(user, "login.manage", { cap: capOfCaller(caller(c)) }))
      throw new ApiError("not_found", "Not found");
    const body = await jsonBody(
      c,
      LoginSettingsPutSchema.or(LoginProviderPutSchema),
    );
    requireFreshReauth(c, "/settings/login");
    if ("provider" in body) {
      await setProviderEnabled(
        c.env,
        body.provider,
        body.enabled,
        userActor(user.id),
      );
      return c.json(
        await loginSettings(
          c.env,
          user.id,
          c.var.sessionHd,
          planOfMember(user),
        ),
      );
    }
    const domain = firstUnproven(body.domains, c.var.sessionHd);
    if (domain !== null) {
      const details: DomainUnprovenDetails = { domain };
      throw new ApiError(
        "domain_unproven",
        "Log in with Google as someone on that domain to add it.",
        details,
      );
    }
    if (soloPlan(planOfMember(user)) || !loginEditable(c.env))
      throw new ApiError(
        "apply_pending",
        "This instance can't apply a login change yet; try again later.",
      );
    // #2580: turning the join on stores its seat limit BEFORE the platform
    // is asked, so the join can never go live without it, even when the
    // platform accepts and the answer is lost (login_unavailable). The
    // owner's number, or the default (members + 10) when none is sent and
    // none is stored. It stays stored whatever the platform answers: the
    // limit only acts while the join is on, and a retry sends it again.
    if (body.autoJoin) {
      if (body.seatLimit !== undefined)
        await setSeatLimit(c.env, body.seatLimit, userActor(user.id));
      else await ensureSeatLimit(c.env);
    }
    // Hosted with the platform's gate: it applies the change (a redeploy in
    // about a minute). Fails closed: a refusal is its reason, no answer is
    // login_unavailable, and nothing else changes here either way.
    await applyLoginChange(c.env, {
      ownerUserId: user.id,
      hd: (c.var.sessionHd ?? "").toLowerCase(),
      domains: body.domains,
      autoJoin: body.autoJoin,
    });
    return c.json(
      await loginSettings(c.env, user.id, c.var.sessionHd, planOfMember(user)),
    );
  });
}
