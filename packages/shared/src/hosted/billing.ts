// Self-serve billing (post-M1): the plan an install is on, as GET R.me
// reports it (Me.instance.billing), and the enforcement codes. Hosted only:
// self-hosted installs keep TIER/FEATURES and never carry a plan. Index:
// packages/shared/HOSTED_CONTRACT.md "Self-serve billing".
import { z } from "zod";

/**
 * The tier billing stores (oa-<p>-billing `tiers.tier`): solo is one person
 * and their agents ($5/month or $50/year after a 30-day no-card trial), trial
 * is everything in Business for 30 days from the first invite, team and
 * business are paid per creator. free is the pre-Solo value: hosted billing
 * that predates Solo still answers it, and it keeps today's rules (the solo
 * lock, the first invite starts the trial). Billing must report a Solo whose
 * 30-day trial ended with no card as status lapsed.
 */
export const BillingTierSchema = z.enum([
  "free",
  "solo",
  "trial",
  "team",
  "business",
]);
export type BillingTier = z.infer<typeof BillingTierSchema>;

/** Billing's status column: past_due runs a grace period, lapsed is unpaid. */
export const BillingStatusSchema = z.enum([
  "active",
  "past_due",
  "lapsed",
  "suspended",
]);
export type BillingStatus = z.infer<typeof BillingStatusSchema>;

/**
 * Why team features are read-only (PlanView.reason), or why a free instance
 * refuses them:
 * - solo: a Solo instance (one person); team features need a plan.
 * - solo_unpaid: no paid Solo subscription (lapsed, past due after the
 *   grace period, on tier solo): view-only for everyone, the owner too.
 * - trial_ended: the 30-day trial is over and no plan was bought.
 * - lapsed: the subscription ended or was never paid (billing said lapsed).
 * - payment_failed: past due and the grace period is over.
 * - suspended: an operator suspended the instance.
 * - billing_unreachable: OUR outage: the tier couldn't be read for over 7
 *   days (PLAN_STALE_MS). The last good tier applies until then.
 */
export const PlanReasonSchema = z.enum([
  "solo",
  "solo_unpaid",
  "trial_ended",
  "lapsed",
  "payment_failed",
  "suspended",
  "billing_unreachable",
]);
export type PlanReason = z.infer<typeof PlanReasonSchema>;

/** How often a subscription or an offer bills. */
export const BillingIntervalSchema = z.enum(["month", "year"]);
export type BillingInterval = z.infer<typeof BillingIntervalSchema>;

/**
 * What one unit of a price is: the whole plan (flat), a member or a creator.
 * contract is an agreement with no single unit price to show.
 */
export const PriceBasisSchema = z.enum([
  "flat",
  "per_member",
  "per_creator",
  "contract",
]);
export type PriceBasis = z.infer<typeof PriceBasisSchema>;

/** Minor units of an ISO 4217 currency, never a float. */
const amountCents = z.number().int().nonnegative();
const currency = z.string().regex(/^[a-z]{3}$/i);
const intervalCount = z.number().int().min(1).max(36);
/** The opaque quote billing issued with an offer: sent back as is at Checkout. */
export const BillingQuoteSchema = z.string().min(1).max(1024);

/**
 * The recurring price billing verified on this install's own subscription
 * (#5702), never a list price. ISO times. The server's tolerant /tier parser
 * is apps/server/src/billing/pricing.ts.
 */
export const SubscriptionPriceSchema = z.object({
  /** null only on a contract, which has no single unit price. */
  amountCents: amountCents.nullable(),
  currency,
  interval: BillingIntervalSchema,
  intervalCount,
  basis: PriceBasisSchema,
  quantity: z.number().int().positive(),
  /** Bought at a price that is no longer on sale. */
  legacy: z.boolean(),
  /** End of the fixed transition window for a legacy rate; null is unknown. */
  transitionEndsAt: z.string().nullable(),
  currentPeriodEnd: z.string().nullable(),
  /** Set only once the customer was told about the change. */
  nextPrice: z
    .object({
      amountCents,
      currency,
      interval: BillingIntervalSchema,
      intervalCount,
      effectiveAt: z.string(),
    })
    .nullable(),
});
export type SubscriptionPrice = z.infer<typeof SubscriptionPriceSchema>;

/** One plan offer as Me.instance.billing carries it. */
export const PlanOfferSchema = z.object({
  tier: z.enum(["solo", "team"]),
  interval: BillingIntervalSchema,
  amountCents,
  currency,
  basis: PriceBasisSchema,
  quote: BillingQuoteSchema,
  /** ISO; null is charged at Checkout; absent is unknown. */
  firstChargeAt: z.string().nullable().optional(),
});
export type PlanOffer = z.infer<typeof PlanOfferSchema>;

/** One AI credit pack offer as Me.instance.billing carries it. */
export const AiPackOfferSchema = z.object({
  // AiCreditPackUsd (ai-credits.ts imports this file).
  packUsd: z.union([z.literal(10), z.literal(24)]),
  amountCents,
  currency,
  credits: z.number().int().positive(),
  quote: BillingQuoteSchema,
});
export type AiPackOffer = z.infer<typeof AiPackOfferSchema>;

export const BillingOffersSchema = z.object({
  revision: z.string(),
  /** ISO; the quotes are refused after this. */
  expiresAt: z.string(),
  plans: z.array(PlanOfferSchema),
  packs: z.array(AiPackOfferSchema),
});
export type BillingOffers = z.infer<typeof BillingOffersSchema>;

/**
 * Me.instance.billing (hosted only; absent self-hosted and on older servers).
 * Everyone sees tier, readOnly and reason (the banner). status, trialEndsAt,
 * soloTrialEndsAt, graceUntil and creatorsThisMonth are billing details: the org owner and
 * admins only; null (creatorsThisMonth absent) for everyone else.
 */
export const PlanViewSchema = z.object({
  tier: BillingTierSchema,
  /** Owner and admins; null for others. */
  status: BillingStatusSchema.nullable(),
  /** ISO; the trial's end (set once a trial started). Owner and admins; null for others. */
  trialEndsAt: z.string().nullable(),
  /**
   * ISO; the Solo trial's end. Separate from trialEndsAt, which is the
   * Team trial's only. Owner and admins; null for others; absent when
   * billing's answer predates it.
   */
  soloTrialEndsAt: z.string().nullable().optional(),
  /** ISO; while past_due, the grace period's end. Owner and admins; null for others. */
  graceUntil: z.string().nullable(),
  /**
   * Whether billing has a Stripe customer for this instance (the portal needs
   * one). Owner and admins only; absent for others and when billing's answer
   * predates it (unknown: the dashboard keeps showing Manage billing).
   */
  hasCustomer: z.boolean().optional(),
  /**
   * Billing sets this true when yearly Team and Business prices are configured
   * in this environment; absent or false hides yearly Team and Business.
   * Owner and admins only.
   */
  yearlyTeamBusiness: z.boolean().optional(),
  /**
   * Billing says a Checkout already put a card on file (a Solo that paid during
   * its free days: it is charged when the trial ends). Absent (an older answer)
   * or false: the Pay buttons stay. Owner and admins only.
   */
  soloCheckedOut: z.boolean().optional(),
  /**
   * ISO date a scheduled cancel (cancel at period end) takes effect, or null
   * when none; absent from an older answer. Owner and admins only.
   */
  cancelsAt: z.string().nullable().optional(),
  /**
   * The interval a paying subscription bills on, and the ISO date it renews
   * (null while a cancel is scheduled). Absent from an older answer. Owner and
   * admins only.
   */
  interval: z.enum(["month", "year"]).nullable().optional(),
  renewsAt: z.string().nullable().optional(),
  /**
   * Extra-creator charges that failed and are unpaid: the total in cents and
   * the months ("YYYY-MM"), oldest first. Absent when nothing is due. A notice
   * only: it never moves tier or access. Owner and admins only.
   */
  overageDue: z
    .object({
      amountCents: z.number().int().nonnegative(),
      months: z.array(z.string().regex(/^\d{4}-\d{2}$/)).min(1),
    })
    .optional(),
  /**
   * #5702, only with `billing.grandfathered_pricing` on, owner and admins only:
   * the verified recurring rate (null or absent on a paying plan: unverified),
   * whether a payment method is on file (by Checkout or the portal), and what
   * is on sale now.
   */
  subscriptionPrice: SubscriptionPriceSchema.nullable().optional(),
  hasPaymentMethod: z.boolean().optional(),
  offers: BillingOffersSchema.optional(),
  /** Distinct creators this UTC calendar month so far (CREATOR definition). Owner and admins only. */
  creatorsThisMonth: z.number().int().nonnegative().optional(),
  /**
   * Team features are read-only (spaces, invites, every write by anyone but
   * the org owner), except sharing, which is free on every plan: sharing an
   * artifact and changing who can open it always work. Nothing is deleted;
   * the owner's own artifacts stay readable and writable.
   */
  readOnly: z.boolean(),
  /** Why readOnly, or why a free instance refuses team features ("solo"). */
  reason: PlanReasonSchema.optional(),
});
export type PlanView = z.infer<typeof PlanViewSchema>;

/**
 * details of 403 plan_required and plan_read_only: the tier, and why. The
 * dashboard shows the paywall (plan_required) or the read-only banner.
 */
export const PlanRefusalDetailsSchema = z.object({
  tier: BillingTierSchema,
  reason: PlanReasonSchema,
});
export type PlanRefusalDetails = z.infer<typeof PlanRefusalDetailsSchema>;

/**
 * A free-tier cap (apps/server billing/caps.ts; each is off until the
 * operator sets it): storage_bytes (FREE_STORAGE_BYTES), data_docs per
 * artifact (FREE_DATA_DOCS), data_daily_writes per artifact per UTC day
 * (FREE_DATA_DAILY_WRITES), data_daily_writes_total per install per UTC day
 * across all artifacts (FREE_DATA_DAILY_WRITES_TOTAL).
 */
export const PlanLimitSchema = z.enum([
  "storage_bytes",
  "data_docs",
  "data_daily_writes",
  "data_daily_writes_total",
]);
export type PlanLimit = z.infer<typeof PlanLimitSchema>;

/**
 * details of 403 plan_limit: which cap, and its value. The paywall names it.
 * The server emits solo; free is still accepted because a server from before
 * Solo sent it.
 */
export const PlanLimitDetailsSchema = z.object({
  tier: z.enum(["solo", "free"]),
  limit: PlanLimitSchema,
  max: z.number().int().positive(),
});
export type PlanLimitDetails = z.infer<typeof PlanLimitDetailsSchema>;

/** Last good tier kept this long when billing is unreachable (OUR outage). */
export const PLAN_STALE_MS = 7 * 86_400_000;
/** The trial billing starts at the first invite. */
export const TRIAL_DAYS = 30;

/**
 * POST R.billingCheckout body: the plan to buy. Solo requires an interval
 * (month or year) and refuses seats. Team and Business may omit the interval
 * (older callers; absent means monthly) or send month, and refuse seats then.
 * Team and Business with interval "year" require seats, the prepaid seat
 * count (1..10000); seats beyond that bill as overage at the monthly price.
 * The answer is BillingUrl, the Stripe Checkout page to open; nothing else.
 */
export const BillingCheckoutInputSchema = z
  .strictObject({
    tier: z.enum(["solo", "team", "business"]),
    interval: BillingIntervalSchema.optional(),
    seats: z.number().int().min(1).max(10_000).optional(),
    /**
     * The quote of the offer the person confirmed (#5702): billing charges
     * that price or answers 409 quote_mismatch. Refused while
     * `billing.grandfathered_pricing` is off.
     */
    quote: BillingQuoteSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.tier === "solo") {
      if (v.interval === undefined)
        ctx.addIssue({
          code: "custom",
          path: ["interval"],
          message: "interval is required for solo",
        });
      if (v.seats !== undefined)
        ctx.addIssue({
          code: "custom",
          path: ["seats"],
          message: "seats is refused for solo",
        });
      return;
    }
    const yearly = v.interval === "year";
    if (yearly && v.seats === undefined)
      ctx.addIssue({
        code: "custom",
        path: ["seats"],
        message: "seats is required for a yearly team or business plan",
      });
    if (!yearly && v.seats !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["seats"],
        message: "seats is only for a yearly team or business plan",
      });
  });
export type BillingCheckoutInput = z.infer<typeof BillingCheckoutInputSchema>;

/** R.billingCheckout and R.billingPortal answer: a Stripe-hosted URL only. */
export const BillingUrlSchema = z.object({ url: z.string() });
export type BillingUrl = z.infer<typeof BillingUrlSchema>;

/** POST R.billingUsage answer: the report just sent for this month. */
export const BillingUsageSchema = z.object({
  /** UTC calendar month, YYYY-MM. */
  month: z.string(),
  count: z.number().int().nonnegative(),
});
export type BillingUsage = z.infer<typeof BillingUsageSchema>;

/** POST /seats answer (#2580): the member count billing stored, and what it did with it. */
export const BillingSeatsSchema = z.object({
  members: z.number().int().nonnegative(),
  /** An outcome string (billing's own vocabulary); logged, never branched on. */
  applied: z.string().max(64),
  /** True when billing wants the count sent again soon (held, stale, failed); absent from older billing = false. */
  retry: z.boolean().optional(),
});
export type BillingSeats = z.infer<typeof BillingSeatsSchema>;
