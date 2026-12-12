import {
  R,
  ReferralCreateInputSchema,
  ReferralRevokeInputSchema,
} from "@oa/shared";
import type { Context } from "hono";
import {
  caller,
  capOfCaller,
  interactiveSession,
  requireUser,
} from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { billingOn } from "../billing/plan.js";
import { jsonBody } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import {
  createReferral,
  listReferrals,
  revokeReferral,
} from "../services/referrals.js";
import type { AppType } from "./index.js";

// Settings > Plan & Invites (open-artifacts-cloud#862 Slice 3). The route
// gate already answered 404 while `billing.referral_invites` is off
// (ROUTE_POLICY runtimeFlag). The six invites are the instance owner's
// (the platform keys them by the install's owner), so only the owner, on a
// hosted install, in a browser session reaches them; anyone else gets 404
// (route hidden), as billing does.

function requireReferralOwner(c: Context<AppEnv>) {
  const user = requireUser(c);
  if (
    !billingOn(c.env) ||
    !interactiveSession(c) ||
    !orgCan(user, "referrals.manage", { cap: capOfCaller(caller(c)) })
  )
    throw new ApiError("not_found", "Not found");
  return user;
}

/**
 * The name the invite email shows: never the owner's address (cloud#881). A
 * person with no display name has their address as `name`, so a name that
 * holds an "@" is not used.
 */
export const inviterName = (u: { name?: string | null }): string => {
  // The platform takes text only: no control characters, no angle brackets
  // (cloud#882 NAME_TEXT), at most 80 characters.
  const name = (u.name ?? "")
    .replace(/[\p{Cc}<>]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
  return name && !name.includes("@") ? name : "A friend";
};

export function mountReferrals(app: AppType): void {
  app.get(R.referrals, async (c) => {
    requireReferralOwner(c);
    return c.json(await listReferrals(c.env));
  });

  app.post(R.referralInvites, async (c) => {
    const user = requireReferralOwner(c);
    const { email } = await jsonBody(c, ReferralCreateInputSchema);
    return c.json(
      await createReferral(c.env, {
        ...(email ? { email } : {}),
        inviterName: inviterName(user),
      }),
      201,
    );
  });

  app.post(R.referralRevoke, async (c) => {
    requireReferralOwner(c);
    const { code } = await jsonBody(c, ReferralRevokeInputSchema);
    return c.json(await revokeReferral(c.env, code));
  });
}
