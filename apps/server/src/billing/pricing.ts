// #5702: the pricing part of billing's GET /tier answer: the rate this
// install's own subscription really pays (subscriptionPrice), and what is on
// sale now with a quote that binds Checkout to the price shown (offers).
//
// Pricing never costs access: a missing or malformed field reads as absent,
// per field and per offer, and the tier, status and lock are unaffected. An
// absent rate is "unverified" and an absent offer is not for sale. Nothing
// here falls back to a list price.
import {
  type AiCreditPackUsd,
  type BillingInterval,
  BillingIntervalSchema,
  type BillingOffers,
  BillingQuoteSchema,
  getAiCreditPack,
  type PlanOffer,
  type PlanView,
  PriceBasisSchema,
  type SubscriptionPrice,
} from "@oa/shared";
import { z } from "zod";

/** The largest ms time a Date holds: anything above has no ISO form. */
const ms = z.number().int().positive().max(8.64e15);
const amountCents = z.number().int().nonnegative();
const currency = z.string().regex(/^[a-z]{3}$/i);
const intervalCount = z.number().int().min(1).max(36);

const lenient = <T extends z.ZodType>(schema: T) =>
  schema.optional().catch(undefined);

const SubscriptionPriceFields = z.object({
  amountCents: amountCents.nullable(),
  currency,
  interval: BillingIntervalSchema,
  intervalCount,
  basis: PriceBasisSchema,
  quantity: z.number().int().positive(),
  legacy: z.boolean(),
  transitionEndsAt: lenient(ms.nullable()),
  currentPeriodEnd: lenient(ms.nullable()),
  /** Billing sets it only once the advance notice went out. */
  nextPrice: lenient(
    z
      .object({
        amountCents,
        currency,
        interval: BillingIntervalSchema,
        intervalCount,
        effectiveAt: ms,
      })
      .nullable(),
  ),
  observedAt: ms,
});
/** Only a contract may come with no unit price; on any other basis it is unverified. */
const SubscriptionPriceWire = SubscriptionPriceFields.refine(
  (p) => p.basis === "contract" || p.amountCents !== null,
);
type SubscriptionPriceWire = z.infer<typeof SubscriptionPriceWire>;

const offer = <I extends BillingInterval>(interval: I) =>
  lenient(
    z.object({
      amountCents: amountCents.positive(),
      currency: z.literal("usd"),
      interval: z.literal(interval),
      intervalCount: z.literal(1),
      basis: z.enum(["flat", "per_member", "per_creator"]),
      quote: BillingQuoteSchema,
      /** null: charged at Checkout. Absent: unknown, so nothing is promised. */
      firstChargeAt: lenient(ms.nullable()),
    }),
  );
const offers = lenient(
  z.object({ month: offer("month"), year: offer("year") }),
);

/**
 * A pack must be exactly the one this version sells: the server sends its own
 * amounts to billing and grants only its own credits (ai-credits-sync.ts).
 */
const pack = (packUsd: AiCreditPackUsd) => {
  const spec = getAiCreditPack(packUsd);
  return lenient(
    z.object({
      packUsd: z.literal(packUsd),
      amountCents: z.literal(spec.amountCents),
      currency: z.literal("usd"),
      credits: z.literal(spec.packCredits),
      creditMicroUsd: z.literal(spec.creditMicroUsd),
      quote: BillingQuoteSchema,
    }),
  );
};

const OffersWire = z.object({
  revision: z.string().min(1).max(128),
  expiresAt: ms,
  solo: offers,
  team: offers,
  aiTopups: lenient(z.object({ pack10: pack(10), pack24: pack(24) })),
});
type OffersWire = z.infer<typeof OffersWire>;

/** The optional pricing fields of GET /tier (spread into TierAnswerSchema). */
export const TIER_PRICING = {
  /** null: billing could not verify one (or an uncommitted trial). */
  subscriptionPrice: lenient(SubscriptionPriceWire.nullable()),
  /** A payment method is on file, by Checkout or the portal. */
  hasPaymentMethod: lenient(z.boolean()),
  offers: lenient(OffersWire),
};

export type PlanPricing = {
  subscriptionPrice?: SubscriptionPriceWire | null;
  hasPaymentMethod?: boolean;
  offers?: OffersWire;
};

/** `pricing` for EffectivePlan: only the fields the answer carried, or nothing. */
export const pricingPart = (a: PlanPricing): { pricing?: PlanPricing } => {
  const pricing: PlanPricing = {
    ...(a.subscriptionPrice !== undefined
      ? { subscriptionPrice: a.subscriptionPrice }
      : {}),
    ...(a.hasPaymentMethod !== undefined
      ? { hasPaymentMethod: a.hasPaymentMethod }
      : {}),
    ...(a.offers !== undefined ? { offers: a.offers } : {}),
  };
  return Object.keys(pricing).length ? { pricing } : {};
};

const iso = (t: number) => new Date(t).toISOString();
const isoOrNull = (t: number | null | undefined) => (t == null ? null : iso(t));

const priceView = (p: SubscriptionPriceWire): SubscriptionPrice => ({
  amountCents: p.amountCents,
  currency: p.currency.toLowerCase(),
  interval: p.interval,
  intervalCount: p.intervalCount,
  basis: p.basis,
  quantity: p.quantity,
  legacy: p.legacy,
  transitionEndsAt: isoOrNull(p.transitionEndsAt),
  currentPeriodEnd: isoOrNull(p.currentPeriodEnd),
  nextPrice: p.nextPrice
    ? {
        ...p.nextPrice,
        currency: p.nextPrice.currency.toLowerCase(),
        effectiveAt: iso(p.nextPrice.effectiveAt),
      }
    : null,
});

const offersView = (o: OffersWire): BillingOffers => ({
  revision: o.revision,
  expiresAt: iso(o.expiresAt),
  plans: (["solo", "team"] as const).flatMap((tier) =>
    (["month", "year"] as const).flatMap((interval): PlanOffer[] => {
      const x = o[tier]?.[interval];
      return x
        ? [
            {
              tier,
              interval,
              amountCents: x.amountCents,
              currency: x.currency,
              basis: x.basis,
              quote: x.quote,
              ...(x.firstChargeAt !== undefined
                ? { firstChargeAt: isoOrNull(x.firstChargeAt) }
                : {}),
            },
          ]
        : [];
    }),
  ),
  packs: [o.aiTopups?.pack10, o.aiTopups?.pack24].flatMap((x) =>
    x
      ? [
          {
            packUsd: x.packUsd,
            amountCents: x.amountCents,
            currency: x.currency,
            credits: x.credits,
            quote: x.quote,
          },
        ]
      : [],
  ),
});

/** The pricing fields of Me.instance.billing. No Stripe id is ever in them. */
export const pricingView = (
  p: PlanPricing = {},
): Pick<PlanView, "subscriptionPrice" | "hasPaymentMethod" | "offers"> => ({
  ...(p.subscriptionPrice !== undefined
    ? {
        subscriptionPrice:
          p.subscriptionPrice && priceView(p.subscriptionPrice),
      }
    : {}),
  ...(p.hasPaymentMethod !== undefined
    ? { hasPaymentMethod: p.hasPaymentMethod }
    : {}),
  ...(p.offers ? { offers: offersView(p.offers) } : {}),
});
