// Referral invites (open-artifacts-cloud#862 Slice 3): the instance owner's six
// invites live on the platform. This install reaches them only through the
// LoginGate (ctx.props.LOGIN), on three fixed signed paths (cloud#881); the
// gate stamps the install and the platform resolves its owner. Nothing here
// names the owner, and nothing is stored on the install.
//
// Every failure the owner can't act on (no gate, an older platform's 404,
// the platform's flag off, a timeout, an answer of the wrong shape) is one
// 503 referrals_unavailable: never a 500, and never a guess.
import {
  type ReferralCredit,
  type ReferralInvite,
  type ReferralInviteState,
  type ReferralsView,
  ReferralsViewSchema,
} from "@oa/shared";
import { z } from "zod";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import { LoginGateError, loginGateCall } from "./login-gate.js";

export const REFERRAL_LIST_PATH = "/referrals/list";
export const REFERRAL_CREATE_PATH = "/referrals/create";
export const REFERRAL_REVOKE_PATH = "/referrals/revoke";

const ms = z.number().int().nonnegative();
const iso = (n: number | null | undefined): string | null =>
  typeof n === "number" ? new Date(n).toISOString() : null;

/** The platform's list answer (cloud#863 listInvites plus cloud#881's fields). */
const PlatformListSchema = z.object({
  invites: z.array(
    z.object({
      code: z.string().min(1).max(100),
      invited_email: z.string().nullable().optional(),
      status: z.enum(["pending", "claimed", "revoked"]),
      created_at: ms,
    }),
  ),
  claims: z.array(
    z.object({
      id: z.number().int(),
      code: z.string(),
      invitee_email: z.string(),
      status: z.enum(["joined", "qualified"]),
      qualifying_event: z.string().nullable().optional(),
      qualified_at: ms.nullable().optional(),
      created_at: ms,
    }),
  ),
  credits: z.array(
    z.object({
      claim_id: z.number().int(),
      amount_cents: z.number().int().nonnegative(),
      status: z.enum(["banked", "applied"]),
      created_at: ms,
    }),
  ),
  quota: z.object({
    max: z.number().int().nonnegative(),
    used: z.number().int().nonnegative(),
    left: z.number().int().nonnegative(),
  }),
  linkBase: z
    .string()
    .regex(
      /^https:\/\/[a-z0-9.-]+(:\d+)?\/i\/$/i,
      "an https origin ending /i/",
    ),
});
type PlatformList = z.infer<typeof PlatformListSchema>;

/** The platform's answer, reshaped for the dashboard: newest first, as listed. */
export function toReferralsView(p: PlatformList): ReferralsView {
  const claimOf = new Map(p.claims.map((c) => [c.code, c]));
  const invites: ReferralInvite[] = p.invites.map((i) => {
    const claim = claimOf.get(i.code);
    let state: ReferralInviteState = "unused";
    if (i.status === "revoked") state = "revoked";
    else if (claim?.status === "qualified") state = "earned";
    else if (claim || i.status === "claimed") state = "joined";
    return {
      code: i.code,
      sentTo: i.invited_email ?? null,
      joinedAs: claim?.invitee_email ?? null,
      state,
      event: claim?.qualifying_event ?? null,
      createdAt: iso(i.created_at) as string,
      joinedAt: iso(claim?.created_at),
      earnedAt: iso(claim?.qualified_at),
      link: `${p.linkBase}${encodeURIComponent(i.code)}`,
    };
  });
  const claimById = new Map(p.claims.map((c) => [c.id, c]));
  const credits: ReferralCredit[] = p.credits.map((c) => {
    const claim = claimById.get(c.claim_id);
    return {
      id: String(c.claim_id),
      status: c.status,
      amountCents: c.amount_cents,
      earnedAt: iso(c.created_at) as string,
      who: claim?.invitee_email ?? null,
      event: claim?.qualifying_event ?? null,
    };
  });
  return ReferralsViewSchema.parse({ quota: p.quota, invites, credits });
}

/** The platform's refusal codes (cloud#881) the owner can act on, as our own. */
const REFUSALS: Record<string, () => ApiError> = {
  invites_used: () => new ApiError("invites_used", "All 6 invites are used."),
  bad_email: () =>
    new ApiError("bad_request", "That doesn't look like an email address."),
  self_invite: () =>
    new ApiError("self_invite", "You can't invite your own address."),
  already_invited: () =>
    new ApiError("already_invited", "You already invited that address."),
  invite_not_found: () => new ApiError("not_found", "Invite not found."),
  not_pending: () =>
    new ApiError(
      "invite_not_pending",
      "Someone already signed up with that invite, or it was taken back.",
    ),
};

const unavailable = () =>
  new ApiError(
    "referrals_unavailable",
    "Invites aren't available right now. Try again in a minute.",
  );

async function call(
  env: Env,
  path: string,
  fields: Record<string, unknown>,
): Promise<unknown> {
  try {
    return await loginGateCall(env, path, fields);
  } catch (e) {
    if (e instanceof LoginGateError) {
      // A platform refusal answers with its own code; never the gate's.
      const known =
        e.why !== "gate_refused" && e.code ? REFUSALS[e.code] : undefined;
      if (known) throw known();
      logWarn("referrals_unavailable", undefined, {
        route: path,
        why: e.why,
        ...(e.code ? { code: e.code } : {}),
      });
      throw unavailable();
    }
    logWarn("referrals_unavailable", undefined, { route: path, why: "error" });
    throw unavailable();
  }
}

/** The owner's invites, credits and quota. */
export async function listReferrals(env: Env): Promise<ReferralsView> {
  const answer = await call(env, REFERRAL_LIST_PATH, {});
  const p = PlatformListSchema.safeParse(answer);
  if (!p.success) {
    logWarn("referrals_unavailable", undefined, {
      route: REFERRAL_LIST_PATH,
      why: "bad_answer",
    });
    throw unavailable();
  }
  return toReferralsView(p.data);
}

/**
 * A new invite. `inviterName` is the name the invite email shows (never the
 * owner's address, cloud#881). Answers the refreshed list.
 */
export async function createReferral(
  env: Env,
  input: { email?: string; inviterName: string },
): Promise<ReferralsView> {
  await call(env, REFERRAL_CREATE_PATH, {
    inviterName: input.inviterName.slice(0, 80),
    ...(input.email ? { email: input.email } : {}),
  });
  return listReferrals(env);
}

/** Takes back an unused invite. Answers the refreshed list. */
export async function revokeReferral(
  env: Env,
  code: string,
): Promise<ReferralsView> {
  await call(env, REFERRAL_REVOKE_PATH, { code });
  return listReferrals(env);
}
