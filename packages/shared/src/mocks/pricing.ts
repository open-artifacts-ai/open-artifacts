/**
 * #5702: billing fixtures for Plan and billing with
 * `billing.grandfathered_pricing` on, one per cohort of the design
 * (oX7wNozswPuaX4u8 v3), seen from late December 2026. Every amount and date is
 * made up. The mock server sends them only while the flag is on.
 */
import {
  AI_CREDIT_PACKS,
  AI_MODEL_CREDIT_WEIGHTS,
  type AiCreditsView,
} from "../hosted/ai-credits.js";
import type {
  BillingOffers,
  PlanOffer,
  PlanView,
  SubscriptionPrice,
} from "../hosted/billing.js";

const usd = { currency: "usd" } as const;
const plan = (
  tier: PlanOffer["tier"],
  interval: PlanOffer["interval"],
  amountCents: number,
  firstChargeAt: string | null = null,
): PlanOffer => ({
  tier,
  interval,
  amountCents,
  ...usd,
  basis: tier === "solo" ? "flat" : "per_creator",
  quote: `quote_${tier}_${interval}`,
  firstChargeAt,
});
const PACKS: BillingOffers["packs"] = [
  { packUsd: 10, amountCents: 1000, ...usd, credits: 1500, quote: "quote_10" },
  { packUsd: 24, amountCents: 2400, ...usd, credits: 4000, quote: "quote_24" },
];
const offers = (
  plans: PlanOffer[],
  expiresAt = "2099-01-01T00:00:00.000Z",
): BillingOffers => ({ revision: "mock_1", expiresAt, plans, packs: PACKS });

const SOLO_MONTH = plan("solo", "month", 500);
const SOLO_YEAR = plan("solo", "year", 5000);
const TEAM = [plan("team", "month", 1000), plan("team", "year", 10_000)];

const rate = (over: Partial<SubscriptionPrice> = {}): SubscriptionPrice => ({
  amountCents: 100,
  ...usd,
  interval: "month",
  intervalCount: 1,
  basis: "flat",
  quantity: 1,
  legacy: true,
  transitionEndsAt: "2028-01-01T00:00:00.000Z",
  currentPeriodEnd: "2027-01-01T00:00:00.000Z",
  nextPrice: null,
  ...over,
});

const SOLO: PlanView = {
  tier: "solo",
  status: "active",
  trialEndsAt: null,
  soloTrialEndsAt: null,
  graceUntil: null,
  hasCustomer: true,
  hasPaymentMethod: true,
  creatorsThisMonth: 1,
  readOnly: false,
};
const TRIAL_END = "2027-01-15T00:00:00.000Z";

export const PRICED_BILLING = {
  "price-legacy": {
    ...SOLO,
    subscriptionPrice: rate(),
    offers: offers([SOLO_YEAR, ...TEAM]),
  },
  "price-legacy-year": {
    ...SOLO,
    subscriptionPrice: rate({ amountCents: 1000, interval: "year" }),
    offers: offers([SOLO_MONTH, ...TEAM]),
  },
  "price-notice": {
    ...SOLO,
    subscriptionPrice: rate({
      transitionEndsAt: "2027-02-01T00:00:00.000Z",
      nextPrice: {
        amountCents: 500,
        ...usd,
        interval: "month",
        intervalCount: 1,
        effectiveAt: "2027-02-01T00:00:00.000Z",
      },
    }),
    offers: offers([SOLO_YEAR, ...TEAM]),
  },
  "price-current": {
    ...SOLO,
    subscriptionPrice: rate({
      amountCents: 500,
      legacy: false,
      transitionEndsAt: null,
    }),
    offers: offers([SOLO_YEAR, ...TEAM]),
  },
  "price-committed-trial": {
    ...SOLO,
    soloTrialEndsAt: TRIAL_END,
    soloCheckedOut: true,
    subscriptionPrice: rate({ currentPeriodEnd: TRIAL_END }),
    offers: offers([SOLO_YEAR, ...TEAM]),
  },
  "price-trial": {
    ...SOLO,
    soloTrialEndsAt: TRIAL_END,
    hasCustomer: false,
    hasPaymentMethod: false,
    subscriptionPrice: null,
    offers: offers([
      plan("solo", "month", 500, TRIAL_END),
      plan("solo", "year", 5000, TRIAL_END),
      ...TEAM,
    ]),
  },
  /** The trial's last hours: billing charges at Checkout. */
  "price-trial-last-day": {
    ...SOLO,
    soloTrialEndsAt: "2026-12-23T16:00:00.000Z",
    hasCustomer: false,
    hasPaymentMethod: false,
    subscriptionPrice: null,
    offers: offers([SOLO_MONTH, SOLO_YEAR, ...TEAM]),
  },
  "price-paused": {
    ...SOLO,
    status: "lapsed",
    readOnly: true,
    reason: "solo_unpaid",
    subscriptionPrice: null,
    offers: offers([SOLO_MONTH, SOLO_YEAR, ...TEAM]),
  },
  "price-unavailable": {
    ...SOLO,
    subscriptionPrice: null,
    offers: offers([SOLO_YEAR, ...TEAM]),
  },
  "price-cancel": {
    ...SOLO,
    cancelsAt: "2027-01-31T12:00:00.000Z",
    subscriptionPrice: rate({
      amountCents: 500,
      legacy: false,
      transitionEndsAt: null,
      currentPeriodEnd: "2027-01-31T12:00:00.000Z",
    }),
    offers: offers([SOLO_YEAR, ...TEAM]),
  },
  "price-past-due": {
    ...SOLO,
    status: "past_due",
    graceUntil: "2027-01-05T00:00:00.000Z",
    subscriptionPrice: rate({
      amountCents: 500,
      legacy: false,
      transitionEndsAt: null,
    }),
    offers: offers([]),
  },
  "price-team": {
    ...SOLO,
    tier: "team",
    creatorsThisMonth: 4,
    subscriptionPrice: rate({
      amountCents: 1000,
      basis: "per_creator",
      quantity: 4,
      legacy: false,
      transitionEndsAt: null,
    }),
    offers: offers([]),
  },
  "price-team-trial": {
    ...SOLO,
    tier: "trial",
    trialEndsAt: TRIAL_END,
    hasCustomer: false,
    hasPaymentMethod: false,
    creatorsThisMonth: 3,
    subscriptionPrice: null,
    offers: offers(TEAM),
  },
  "price-team-lapsed": {
    ...SOLO,
    tier: "team",
    status: "lapsed",
    readOnly: true,
    reason: "lapsed",
    creatorsThisMonth: 4,
    subscriptionPrice: null,
    offers: offers(TEAM),
  },
} satisfies Record<string, PlanView>;

/** The AI credits of the design's Solo: 188 of 200 left, one pack bought. */
export const PRICED_AI_CREDITS: AiCreditsView = {
  hosted: true,
  unmetered: false,
  planTier: "solo",
  seatCount: 1,
  periodKey: "2026-12",
  monthlyAllowanceMicroUsd: 1_000_000,
  includedUsedMicroUsd: 60_000,
  includedRemainingMicroUsd: 940_000,
  prepaidBalanceMicroUsd: 7_500_000,
  reservedMicroUsd: 0,
  availableMicroUsd: 8_440_000,
  includedCredits: 200,
  includedRemainingCredits: 188,
  prepaidCredits: 1500,
  totalRemainingCredits: 1688,
  modelCreditWeights: { ...AI_MODEL_CREDIT_WEIGHTS },
  autoReload: {
    enabled: false,
    thresholdMicroUsd: 1_000_000,
    packUsd: 10,
    monthlyCapMicroUsd: 24_000_000,
    monthlySpentMicroUsd: 0,
    monthlyPeriodKey: "2026-12",
  },
  packs: AI_CREDIT_PACKS.map((p) => ({ ...p })),
  recentLedger: [],
};
