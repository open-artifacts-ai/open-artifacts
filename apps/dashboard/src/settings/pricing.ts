// #5702: what Plan and billing says about money when
// `billing.grandfathered_pricing` is on. Every amount and date comes from
// Me.instance.billing (the rate billing verified, the offers on sale): never a
// price table here, never a date worked out from the default notice period.
import {
  type AiPackOffer,
  formatCents,
  type PlanOffer,
  type PlanView,
  type SubscriptionPrice,
} from "@oa/shared";
import { formatDate } from "./date";

type Amount = { amountCents: number; currency: string };
type Rate = Amount & {
  interval: "month" | "year";
  intervalCount?: number;
  basis?: SubscriptionPrice["basis"];
};

export const money = ({ amountCents, currency }: Amount): string =>
  currency.toLowerCase() === "usd"
    ? formatCents(amountCents)
    : new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
      }).format(amountCents / 100);

const UNIT: Partial<Record<SubscriptionPrice["basis"], string>> = {
  per_creator: "/creator",
  per_member: "/member",
};

/** "$5/month", "$10/creator/month", "$12 every 3 months". */
export const rateText = (r: Rate): string => {
  const unit = `${money(r)}${(r.basis && UNIT[r.basis]) ?? ""}`;
  const n = r.intervalCount ?? 1;
  return n === 1
    ? `${unit}/${r.interval}`
    : `${unit} every ${n} ${r.interval}s`;
};

const future = (iso: string | null | undefined): iso is string =>
  !!iso && Date.parse(iso) > Date.now();

/** The last day before `iso`: a window that ends as Jan 1 starts runs through Dec 31. */
export const lastDay = (iso: string) => formatDate(Date.parse(iso) - 1);

/**
 * The rate billing verified, when it can be shown: a contract has no single
 * unit price. Undefined is "not verified", which is never a list price.
 */
export const verifiedRate = (
  b: PlanView,
): (SubscriptionPrice & { amountCents: number }) | undefined => {
  const p = b.subscriptionPrice;
  return p && p.basis !== "contract" && p.amountCents !== null
    ? { ...p, amountCents: p.amountCents }
    : undefined;
};

const isSolo = (b: PlanView) => b.tier === "solo" || b.tier === "free";
export const cancelScheduled = (b: PlanView) => future(b.cancelsAt);
export const soloTrialing = (b: PlanView) =>
  isSolo(b) && future(b.soloTrialEndsAt);

export type SoloState =
  | "paused"
  /** In the free days with nothing to charge. */
  | "trial"
  /** In the free days with a payment method on file. */
  | "committed"
  | "paying"
  /** Never paid, and no free days left to run. */
  | "unpaid"
  /** Past due, suspended or otherwise read-only: the existing card. */
  | "other";

/** Where a Solo stands with payment; undefined for the other tiers. */
export const soloState = (b: PlanView): SoloState | undefined => {
  if (!isSolo(b)) return undefined;
  if (b.reason === "solo_unpaid") return "paused";
  if (b.reason === "trial_ended") return "unpaid";
  if (b.readOnly || (b.status === "past_due" && b.hasCustomer !== false))
    return "other";
  const committed =
    b.hasPaymentMethod === true ||
    b.soloCheckedOut === true ||
    !!b.subscriptionPrice;
  if (soloTrialing(b)) return committed ? "committed" : "trial";
  return !committed && b.hasCustomer === false ? "unpaid" : "paying";
};

/** The rate has to be known before anything about it is said or changed. */
export const rateUnverified = (b: PlanView): boolean => {
  const s = soloState(b);
  if (s === "committed" || s === "paying") return !verifiedRate(b);
  if (
    s === undefined &&
    (b.tier === "team" || b.tier === "business") &&
    b.status !== "lapsed" &&
    !b.readOnly &&
    b.hasCustomer !== false &&
    b.subscriptionPrice?.basis !== "contract"
  )
    return !verifiedRate(b);
  return false;
};

/** No offers, or a set whose quotes billing would refuse by now. */
export const offersStale = (b: PlanView): boolean =>
  !b.offers || !future(b.offers.expiresAt);

/** A live paid plan, or a Solo the portal has to settle first: no Checkout. */
export const portalOnly = (b: PlanView): boolean =>
  ((b.tier === "team" || b.tier === "business") && b.status !== "lapsed") ||
  soloState(b) === "other";

/** The advance notice went out: the legacy rate has a verified end. */
export const legacyEnds = (b: PlanView): string | undefined => {
  const p = verifiedRate(b);
  return p?.legacy && p.nextPrice && future(p.nextPrice.effectiveAt)
    ? p.nextPrice.effectiveAt
    : undefined;
};

/** The line under the rate: when it bills next, and how long it is kept. */
export const renewalText = (b: PlanView): string => {
  const p = verifiedRate(b);
  if (!p) return "";
  if (p.nextPrice && future(p.nextPrice.effectiveAt)) {
    const at = p.nextPrice.effectiveAt;
    return `Your next renewal on ${formatDate(at)} will be ${rateText({ ...p.nextPrice, basis: p.basis })}. Your current rate applies through ${lastDay(at)}.`;
  }
  const out: string[] = [];
  if (soloTrialing(b))
    out.push(`First charge ${formatDate(b.soloTrialEndsAt as string)}.`);
  else if (future(p.currentPeriodEnd))
    out.push(`Renews ${formatDate(p.currentPeriodEnd)} at ${rateText(p)}.`);
  if (p.legacy) {
    if (future(p.transitionEndsAt))
      out.push(
        `Your rate is protected through ${lastDay(p.transitionEndsAt)}.`,
      );
    out.push("We’ll notify you before it changes.");
  }
  return out.join(" ");
};

const DUE_NOW = "Your first payment is due at checkout.";

/**
 * The no-card trial's line; its prices are the Solo offers on sale now. Near
 * the trial's end billing charges at Checkout (firstChargeAt null) and the line
 * says so. An offer that doesn't say when it charges promises neither.
 */
export const trialText = (b: PlanView, solo: PlanOffer[]): string =>
  [
    `Free through ${lastDay(b.soloTrialEndsAt as string)}.`,
    solo.length
      ? `Choose ${solo.map(rateText).join(" or ")} at checkout to continue.`
      : "",
    solo.length && solo.every((o) => o.firstChargeAt)
      ? "Your free days stay intact."
      : solo.length && solo.every((o) => o.firstChargeAt === null)
        ? DUE_NOW
        : "",
  ]
    .filter(Boolean)
    .join(" ");

/**
 * The offers this page sells. Billing sends only what Checkout would accept;
 * this keeps the product's own rules on top: Solo is sold to Solo, a plan the
 * billing portal manages never gets a second Checkout, and the rate already
 * paid is not a change.
 */
export const planOffers = (b: PlanView): PlanOffer[] => {
  if (!b.offers || rateUnverified(b) || portalOnly(b)) return [];
  const p = verifiedRate(b);
  return b.offers.plans.filter(
    (o) =>
      o.tier !== "solo" ||
      (isSolo(b) && !(p?.interval === o.interval && p.intervalCount === 1)),
  );
};

export const packText = (p: AiPackOffer) => ({
  credits: `${p.credits.toLocaleString("en-US")} credits`,
  price: `${money(p)} once`,
});

const TIER = { solo: "Solo", team: "Team" } as const;

/**
 * The amount the review dialog asks the person to confirm. Monthly Team bills
 * the creators counted this month; yearly Team the count they typed.
 */
export const reviewLead = (o: PlanOffer, creators?: number): string => {
  const name = TIER[o.tier];
  // Only creators are counted here: a monthly per-member total isn't known.
  if (
    creators === undefined ||
    o.basis === "flat" ||
    (o.interval === "month" && o.basis !== "per_creator")
  )
    return `${name} · ${rateText(o)}`;
  const total = money({ ...o, amountCents: o.amountCents * creators });
  return o.interval === "year"
    ? `${name} · ${creators.toLocaleString("en-US")} × ${money(o)} = ${total}/year`
    : `${name} · ${total}/month for ${creators.toLocaleString("en-US")} ${creators === 1 ? "creator" : "creators"}`;
};

/** What confirming does to the subscription they have. */
export const reviewBody = (b: PlanView, o: PlanOffer): string => {
  if (soloState(b) === "paused")
    return "Your subscription restarts at checkout.";
  const p = verifiedRate(b);
  const effect = "Checkout shows the effective date and any adjustment.";
  if (p?.legacy)
    return `Your current rate of ${rateText(p)} ends when you switch. You can’t return to that legacy rate. ${effect}`;
  if (o.firstChargeAt && soloTrialing(b))
    return `First charge ${formatDate(o.firstChargeAt)}. You keep all remaining free days.`;
  if (o.firstChargeAt === null && soloState(b) === "trial") return DUE_NOW;
  return effect;
};

const BOUGHT = "oa:checkout-offer";
type Bought = Pick<PlanOffer, "tier" | "interval">;
/** The offer this tab took to Checkout, so its return waits for that plan. */
export const boughtOffer = {
  save: ({ tier, interval }: Bought) => {
    try {
      sessionStorage.setItem(BOUGHT, `${tier}.${interval}`);
    } catch {
      // Storage off: the return settles on any paid plan.
    }
  },
  read: (): Bought | undefined => {
    try {
      const [tier, interval] = (sessionStorage.getItem(BOUGHT) ?? "").split(
        ".",
      );
      return (tier === "solo" || tier === "team") &&
        (interval === "month" || interval === "year")
        ? { tier, interval }
        : undefined;
    } catch {
      return undefined;
    }
  },
  clear: () => {
    try {
      sessionStorage.removeItem(BOUGHT);
    } catch {
      // Nothing was saved.
    }
  },
};
