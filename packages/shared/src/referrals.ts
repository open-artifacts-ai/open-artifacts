import { z } from "zod";

/**
 * Referral invites that earn free months (open-artifacts-cloud#862 Slice 3).
 * The install owner's view of their six invites, read from the platform
 * through the LoginGate (cloud#881) and reshaped here for the dashboard.
 * Behind `billing.referral_invites`; hosted and the instance owner only.
 */

/** Every owner gets this many invites in total (Leo's pick, 2026-12-02). */
export const REFERRAL_INVITE_MAX = 6;

export const ReferralQuotaSchema = z.object({
  max: z.number().int().nonnegative(),
  used: z.number().int().nonnegative(),
  left: z.number().int().nonnegative(),
});
export type ReferralQuota = z.infer<typeof ReferralQuotaSchema>;

/**
 * One invite: a code-only link, optionally sent to an address.
 * - `unused`: not signed up with yet (revocable).
 * - `joined`: someone signed up with it; no first step yet.
 * - `earned`: they published a page or connected an agent; a month was earned.
 * - `revoked`: taken back by the owner.
 */
export const ReferralInviteStateSchema = z.enum([
  "unused",
  "joined",
  "earned",
  "revoked",
]);
export type ReferralInviteState = z.infer<typeof ReferralInviteStateSchema>;

export const ReferralInviteSchema = z.object({
  code: z.string(),
  /** The address the invite was emailed to; null for a link invite. */
  sentTo: z.string().nullable(),
  /** The address the invitee signed up with, once they have. */
  joinedAs: z.string().nullable(),
  state: ReferralInviteStateSchema,
  /** The invitee's qualifying first step: "publish" or "agent" (others pass through). */
  event: z.string().nullable(),
  createdAt: z.string(),
  joinedAt: z.string().nullable(),
  earnedAt: z.string().nullable(),
  /** The public invite link (linkBase + code). */
  link: z.string(),
});
export type ReferralInvite = z.infer<typeof ReferralInviteSchema>;

/** One earned free month. `banked` waits for the next bill; `applied` is used. */
export const ReferralCreditSchema = z.object({
  id: z.string(),
  status: z.enum(["banked", "applied"]),
  amountCents: z.number().int().nonnegative(),
  earnedAt: z.string(),
  /** Who qualified for it, when the platform still knows. */
  who: z.string().nullable(),
  event: z.string().nullable(),
});
export type ReferralCredit = z.infer<typeof ReferralCreditSchema>;

/** GET R.referrals. */
export const ReferralsViewSchema = z.object({
  quota: ReferralQuotaSchema,
  invites: z.array(ReferralInviteSchema),
  credits: z.array(ReferralCreditSchema),
});
export type ReferralsView = z.infer<typeof ReferralsViewSchema>;

/** POST R.referralInvites: no email makes a link invite. */
export const ReferralCreateInputSchema = z.object({
  email: z.string().trim().max(320).optional(),
});
export type ReferralCreateInput = z.infer<typeof ReferralCreateInputSchema>;

/** POST R.referralRevoke. */
export const ReferralRevokeInputSchema = z.object({
  code: z.string().min(1).max(100),
});
export type ReferralRevokeInput = z.infer<typeof ReferralRevokeInputSchema>;

/** The tally the tracker and stat lines read. */
export function referralTally(v: ReferralsView): {
  joined: number;
  earned: number;
  banked: number;
} {
  const live = v.invites.filter((i) => i.state !== "revoked");
  return {
    joined: live.filter((i) => i.state === "joined" || i.state === "earned")
      .length,
    earned: v.credits.length,
    banked: v.credits.filter((c) => c.status === "banked").length,
  };
}
