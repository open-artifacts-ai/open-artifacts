// #5702 & #6077: Unified Settings -> Plan & Invites when
// `billing.grandfathered_pricing` is on. Ported from Design of Record
// JdYjVtvwyDxKe9Ms v2: mirrors the landing pricing page (Monthly / Yearly
// "2 months free" toggle + 3 plan cards + collapsible feature comparison),
// unites Current plan, AI credits, Plans, Invites & referrals, and the quiet
// "Leaving? Here's how." footer, while strictly preserving #5702 safety rules:
// - Never substitute a hardcoded list price for a self-serve rate or offer
//   when billing hasn't verified it.
// - Keep the "Legacy rate" badge and protection copy on grandfathered plans.
// - Confirm every purchase/switch through the quote-verified Review modal.
import {
  type BillingCheckoutInput,
  BillingUrlSchema,
  type Me,
  type PlanOffer,
  type PlanView,
  planPriceDisplay,
  R,
  type SubscriptionPrice,
} from "@oa/shared";
import { Skeleton } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { AiCreditsCard } from "../ai/AiCreditsCard";
import { api } from "../api/client";
import { refreshMePlan } from "../auth/useMe";
import { businessContactHref } from "./businessContact";
import { formatDate } from "./date";
import { InvitesSection } from "./Invites";
import { OfferReview, type Review } from "./OfferReview";
import {
  BillingPeriodToggle,
  type Column,
  FeatureTable,
  type Interval,
  ORDER,
  PlanTierIcon,
  TIER_BLURBS,
  TIER_CREDITS_LABEL,
  TIER_FEATURES,
  TIER_NAMES,
} from "./PlanCompare";
import {
  boughtOffer,
  cancelScheduled,
  lastDay,
  legacyEnds,
  money,
  offersStale,
  planOffers,
  portalOnly,
  rateText,
  rateUnverified,
  renewalText,
  reviewBody,
  reviewLead,
  soloState,
  soloTrialing,
  trialText,
  verifiedRate,
} from "./pricing";
import { SettingsCard, STACK } from "./ui";
import "./plan-invites.css";

const PLAN_ID = "plan-card";
const PLANS_HEADING_ID = "plans-heading";

/** Move to a section's heading, for keyboard and screen readers too. */
const goTo = (id: string) => {
  const el = document.getElementById(id);
  el?.focus({ preventScroll: true });
  el?.scrollIntoView?.({ block: "start", behavior: "smooth" });
};

/**
 * Reads the plan fresh from billing once when the page needs pricing it doesn't
 * have (an unverified rate; offers absent or expired). `checked` turns true when
 * that read is over: what is still missing then is unavailable, not on its way.
 */
function useFreshPricing(needed: boolean) {
  const client = useQueryClient();
  const [phase, setPhase] = useState<"idle" | "reading" | "checked">("idle");
  const read = useCallback(async () => {
    setPhase("reading");
    await refreshMePlan(client).catch(() => null);
    setPhase("checked");
  }, [client]);
  useEffect(() => {
    if (needed && phase === "idle") void read();
  }, [needed, phase, read]);
  return { checked: phase === "checked", retry: () => void read() };
}

type Buy = Pick<BillingCheckoutInput, "tier" | "interval" | "seats" | "quote">;
const checkout = async (body: Buy & Pick<PlanOffer, "tier" | "interval">) => {
  const url = await api.send("POST", R.billingCheckout, body, BillingUrlSchema);
  boughtOffer.save(body);
  return url;
};

type BadgeTone = "ok" | "warn" | "bad" | "info" | "legacy";

function perMonthEquiv(amountCents: number, currency: string): string {
  return money({ amountCents: Math.floor(amountCents / 12), currency });
}

function unitForBasis(basis: SubscriptionPrice["basis"] | undefined): string {
  if (basis === "per_creator") return "per creator a month";
  if (basis === "per_member") return "per member a month";
  return "a month";
}

function currentFromLabel(
  b: PlanView,
  name: string,
  rate: (SubscriptionPrice & { amountCents: number }) | undefined,
): string {
  if (rate?.legacy) return `${name} (Legacy rate) · ${rateText(rate)}`;
  if (rate) return `${name} · ${rateText(rate)}`;
  if (soloState(b) === "trial") return "Solo (Free month)";
  if (soloState(b) === "paused") return "Solo (Paused)";
  if (b.status === "lapsed") return `${name} (Ended)`;
  return name;
}

export function PricedPlan({
  me,
  billing: b,
  name,
  column,
  status,
  operatorPlan,
  returning,
  busy,
  onPortal,
  hostedAi,
  invites,
  leave,
}: {
  me: Me;
  billing: PlanView;
  name: string;
  column: Column;
  status: {
    label: string;
    tone: "ok" | "warn" | "bad" | "info";
    note?: { tone: "warning" | "info"; text: string };
  };
  operatorPlan: boolean;
  returning: boolean;
  busy: boolean;
  onPortal: () => void;
  hostedAi: boolean;
  invites: boolean;
  leave: ReactNode;
}) {
  const solo = soloState(b);
  const cancelling = cancelScheduled(b);
  const rate = verifiedRate(b);
  const lapsedPaid = !solo && b.status === "lapsed";
  const isContractPlan = b.subscriptionPrice?.basis === "contract";
  const unverified = !operatorPlan && rateUnverified(b);
  const sells = !operatorPlan && !portalOnly(b);
  const stale = offersStale(b);
  const { checked, retry } = useFreshPricing(
    !returning && !operatorPlan && (unverified || stale),
  );
  const [interval, setInterval] = useState<Interval>("year");
  const [review, setReview] = useState<Review | null>(null);
  const opener = useRef<HTMLElement | null>(null);

  const offers = operatorPlan ? [] : planOffers(b);
  const liveOffers = unverified || stale ? [] : offers;
  const ends = legacyEnds(b);
  const knownCreators =
    b.creatorsThisMonth !== undefined
      ? Math.max(1, b.creatorsThisMonth)
      : undefined;
  const isTeamTrial = b.tier === "trial" && !b.readOnly;
  const offersUnavailable = sells && !unverified && stale;
  const pricingUnavailable = unverified || (offersUnavailable && checked);
  const hasEligibleYearlyOffers =
    sells &&
    !unverified &&
    !stale &&
    liveOffers.some((o) => o.interval === "year");

  const openReview = (o: PlanOffer, from: HTMLElement) => {
    if (!b.offers) return;
    opener.current = from;
    const isYearly = o.interval === "year";
    const isTeamYearly = o.tier === "team" && isYearly;
    const isTeamMonthly = o.tier === "team" && !isYearly;
    const perCreator = o.basis === "per_creator";
    const perMember = o.basis === "per_member";
    const destRate = isYearly
      ? `${perMonthEquiv(o.amountCents, o.currency)} ${unitForBasis(o.basis)}`
      : `${money(o)} ${unitForBasis(o.basis)}`;
    const billedText = (seats?: number): string => {
      if (isTeamYearly) {
        const count = seats ?? knownCreators ?? 1;
        const total = money({
          amountCents: o.amountCents * count,
          currency: o.currency,
        });
        return `${total} billed yearly`;
      }
      if (isYearly) return `${money(o)} billed yearly`;
      if (isTeamMonthly && perCreator && knownCreators !== undefined) {
        const total = money({
          amountCents: o.amountCents * knownCreators,
          currency: o.currency,
        });
        return `${total}/month for ${knownCreators.toLocaleString("en-US")} ${knownCreators === 1 ? "creator" : "creators"}`;
      }
      if (perCreator || perMember) return rateText(o);
      return `${money(o)} billed monthly`;
    };
    const body = reviewBody(b, o);
    const monthlyCreatorNote =
      isTeamMonthly && perCreator
        ? knownCreators !== undefined
          ? `Monthly Team uses server-counted creators this month (currently ${knownCreators.toLocaleString("en-US")} ${knownCreators === 1 ? "creator" : "creators"}). No manual seat count is needed.`
          : "Monthly Team bills per server-counted creator each month. No manual seat count is needed."
        : isTeamMonthly && perMember
          ? "Monthly Team bills per active member each month. No manual seat count is needed."
          : undefined;
    setReview({
      title: "Review your plan change",
      lead: reviewLead(o, isTeamYearly ? (knownCreators ?? 1) : knownCreators),
      body,
      expiresAt: b.offers.expiresAt,
      buy: (seats) =>
        checkout({
          tier: o.tier,
          interval: o.interval,
          // Monthly Team never sends a count: the server adds its own.
          ...(isTeamYearly && seats !== undefined ? { seats } : {}),
          quote: o.quote,
        }),
      planChange: {
        fromLabel: currentFromLabel(b, name, rate),
        toLabel: `${TIER_NAMES[o.tier]} · ${isYearly ? "Yearly" : "Monthly"}`,
        destinationRate: destRate,
        billedText,
        creditsAllowance: TIER_CREDITS_LABEL[o.tier],
        noticeTone: rate?.legacy
          ? "warning"
          : o.firstChargeAt && soloTrialing(b)
            ? "info"
            : undefined,
        monthlyCreatorNote,
        seatInput: isTeamYearly
          ? {
              initial: knownCreators ?? 1,
              amountCents: o.amountCents,
              currency: o.currency,
            }
          : undefined,
      },
    });
  };

  // Price-free top reminder banner (#5702).
  const banner =
    solo === "trial"
      ? `Your Solo trial ends ${lastDay(b.soloTrialEndsAt as string)}.`
      : ends
        ? `Your legacy rate ends ${lastDay(ends)}.`
        : undefined;

  const drawn = solo !== undefined && solo !== "other" && !cancelling;
  const statusPill: { label: string; tone: BadgeTone } = unverified
    ? { label: "Verifying", tone: "warn" }
    : !drawn
      ? { label: status.label, tone: status.tone }
      : solo === "paused"
        ? { label: "Paused", tone: "warn" }
        : solo === "trial"
          ? { label: "Free month", tone: "info" }
          : solo === "committed"
            ? { label: "Trial", tone: "info" }
            : ends
              ? { label: "Transition ending", tone: "warn" }
              : b.readOnly
                ? { label: status.label, tone: status.tone }
                : { label: "Active", tone: "ok" };

  const manage = operatorPlan
    ? false
    : solo === undefined
      ? !lapsedPaid && (b.tier === "team" || b.tier === "business")
      : (solo === "committed" || solo === "paying" || solo === "other") &&
        b.hasCustomer !== false;

  const selectedTeamOffer = liveOffers.find(
    (o) => o.tier === "team" && o.interval === interval,
  );

  // Inline notice for Section 1 (Current plan)
  let notice: {
    tone: "info" | "warning" | "danger";
    text: string;
    role?: "alert" | "status";
  } | null = null;
  if (unverified) {
    notice = checked
      ? {
          tone: "warning",
          text: "We couldn’t verify your rate. Check billing or try again.",
          role: "alert",
        }
      : {
          tone: "info",
          text: "Verifying your recurring rate…",
          role: "status",
        };
  } else if (drawn && solo === "paused") {
    notice = {
      tone: "warning",
      text: "Choose a plan below to restart Solo.",
    };
  } else if (drawn && solo === "trial") {
    notice = {
      tone: "info",
      text: trialText(
        b,
        liveOffers.filter((o) => o.tier === "solo"),
      ),
    };
  } else if (drawn && rate) {
    const rText = renewalText(b);
    if (rText) {
      notice = {
        tone: ends ? "warning" : "info",
        text: rText,
      };
    }
  } else if (!drawn && status.note) {
    notice = {
      tone: b.readOnly ? "danger" : status.note.tone,
      text: status.note.text,
    };
  }

  // Verified rate display line for Section 1 dl
  const hasFutureNextPrice = Boolean(
    rate?.nextPrice && Date.parse(rate.nextPrice.effectiveAt) > Date.now(),
  );
  let rateValue: string | null = null;
  let rateMuted = false;
  if (unverified) {
    rateValue = "Unavailable right now";
    rateMuted = true;
  } else if (isContractPlan && !operatorPlan && !b.readOnly) {
    rateValue = "Custom contract";
  } else if (solo === "paused" || lapsedPaid) {
    rateValue = "No active subscription";
    rateMuted = true;
  } else if (solo === "trial") {
    rateValue = `Free through ${lastDay(b.soloTrialEndsAt as string)}`;
  } else if (solo === "unpaid") {
    rateValue = "No payment scheduled";
    rateMuted = true;
  } else if (isTeamTrial) {
    rateValue = "Free for 30 days";
  } else if (rate && !operatorPlan && !b.readOnly) {
    if (cancelling) {
      rateValue = `${rateText(rate)} (final cycle)`;
    } else if (hasFutureNextPrice || b.status === "past_due") {
      // Transition notices name the exact next renewal date; past_due has a
      // failed payment, so never append a conflicting "renews <date>" clause.
      rateValue = rateText(rate);
    } else if (
      !soloTrialing(b) &&
      rate.currentPeriodEnd &&
      Date.parse(rate.currentPeriodEnd) > Date.now()
    ) {
      rateValue = `${rateText(rate)}, renews ${formatDate(rate.currentPeriodEnd)}`;
    } else {
      rateValue = rateText(rate);
    }
  }

  // AI credits summary line for Section 1 dl
  let creditsValue: string;
  let creditsMuted = false;
  if (unverified) {
    creditsValue = "Unavailable right now";
    creditsMuted = true;
  } else if (solo === "paused" || lapsedPaid || b.readOnly) {
    creditsValue = "Paused while workspace is read-only";
    creditsMuted = true;
  } else if (column === "solo") {
    creditsValue = rate?.legacy
      ? "200 credits per month (same Solo allowance)"
      : "200 credits per month";
  } else {
    creditsValue = TIER_CREDITS_LABEL[column];
  }

  const manageLabel =
    b.status === "past_due"
      ? "Update payment method"
      : cancelling
        ? "Resume in Manage billing"
        : "Manage billing";

  const showEndedTrial = b.readOnly && b.reason === "trial_ended";
  const currentCol: Column | null =
    unverified || showEndedTrial ? null : column;

  return (
    <div className={STACK}>
      {banner && (
        <section
          data-testid="plan-reminder"
          className="flex flex-wrap items-center justify-between gap-[var(--oa-space-3)] rounded-[var(--oa-radius-lg)] border border-[var(--oa-divider)] bg-card p-[var(--oa-space-4)] text-[length:var(--oa-text-sm)]"
        >
          <span>{banner}</span>
          <button
            type="button"
            className="oa-plan-btn oa-plan-btn-sm"
            onClick={() => goTo(PLAN_ID)}
          >
            View plan
          </button>
        </section>
      )}

      {/* 1. Current plan */}
      <SettingsCard
        id={PLAN_ID}
        title="Current plan"
        subtitle="Subscription status and verified renewal details"
        focusable
      >
        <div className="oa-plan-top">
          <span className="oa-plan-name">
            {unverified && checked ? "Plan status unavailable" : name}
          </span>
          <span className="oa-plan-badge" data-tone={statusPill.tone}>
            {statusPill.label}
          </span>
          {!unverified && rate?.legacy && (
            <span className="oa-plan-badge" data-tone="legacy">
              Legacy rate
            </span>
          )}
        </div>

        {notice && (
          <div
            className="oa-plan-notice"
            data-tone={notice.tone}
            role={notice.role}
          >
            <AlertCircle size={15} aria-hidden="true" />
            <span>{notice.text}</span>
          </div>
        )}

        <dl className="oa-plan-dl">
          {rateValue && !showEndedTrial && (
            <>
              <dt>Verified rate</dt>
              <dd className={rateMuted ? "is-muted" : undefined}>
                {rateValue}
              </dd>
            </>
          )}
          <dt>AI credits</dt>
          <dd className={creditsMuted ? "is-muted" : undefined}>
            {creditsValue}
          </dd>
          {!solo && b.creatorsThisMonth !== undefined && (
            <>
              <dt>Creators this month</dt>
              <dd>{b.creatorsThisMonth}</dd>
            </>
          )}
        </dl>

        <div className="oa-plan-actions empty:hidden">
          {operatorPlan && (
            <span className="oa-plan-muted">
              Open Artifacts set up this plan for you, so there&apos;s nothing
              to pay or manage here.
            </span>
          )}
          {unverified && checked && (
            <button type="button" className="oa-plan-btn" onClick={retry}>
              Try again
            </button>
          )}
          {manage && (
            <button
              type="button"
              className={`oa-plan-btn${unverified ? "" : " oa-plan-btn-primary"}`}
              disabled={busy}
              onClick={onPortal}
            >
              {manageLabel}
            </button>
          )}
          {drawn && !manage && liveOffers.length > 0 && (
            <button
              type="button"
              className="oa-plan-btn oa-plan-btn-primary"
              onClick={() => goTo(PLANS_HEADING_ID)}
            >
              {solo === "paused" ? "Restart Solo" : "Choose a plan"}
            </button>
          )}
          {isTeamTrial && selectedTeamOffer && (
            <>
              <button
                type="button"
                className="oa-plan-btn oa-plan-btn-primary"
                onClick={(e) => openReview(selectedTeamOffer, e.currentTarget)}
              >
                Upgrade to Team
              </button>
              <button
                type="button"
                className="oa-plan-btn"
                onClick={() => goTo(PLANS_HEADING_ID)}
              >
                Compare plans
              </button>
            </>
          )}
          {lapsedPaid && selectedTeamOffer && (
            <button
              type="button"
              className={`oa-plan-btn${b.tier === "team" ? " oa-plan-btn-primary" : ""}`}
              onClick={(e) => openReview(selectedTeamOffer, e.currentTarget)}
            >
              {b.tier === "team" ? "Restart Team" : "Switch to Team"}
            </button>
          )}
          {lapsedPaid && (
            <a className="oa-plan-btn" href={businessContactHref(me)}>
              Contact us
            </a>
          )}
          {manage && !cancelling && (
            <span className="oa-plan-muted">
              Invoices and payment method are in the billing portal.
            </span>
          )}
        </div>
      </SettingsCard>

      {/* 2. AI credits */}
      {hostedAi && <AiCreditsCard pricingUnavailable={pricingUnavailable} />}

      {/* 3. Plans grid (mirroring Pricing.astro) */}
      <section
        id="plans-section"
        aria-labelledby={PLANS_HEADING_ID}
        className="oa-plans-section"
      >
        <div className="oa-plans-top">
          <div>
            <h2 id={PLANS_HEADING_ID} tabIndex={-1}>
              Plans
            </h2>
            <p>Viewers and sharing are free on every plan.</p>
          </div>
          <BillingPeriodToggle
            value={interval}
            onChange={setInterval}
            saveLabel={hasEligibleYearlyOffers ? "2 months free" : null}
          />
        </div>

        {sells && unverified && (
          <div className="oa-plan-notice" data-tone="warning">
            <AlertCircle size={15} aria-hidden="true" />
            <span>Plan changes are unavailable until we verify your rate.</span>
          </div>
        )}

        {offersUnavailable && !checked && (
          <Skeleton
            aria-busy="true"
            className="h-24 rounded-[var(--oa-radius-lg)]"
          />
        )}

        {offersUnavailable && checked && (
          <div className="oa-plan-notice" data-tone="warning" role="alert">
            <AlertCircle size={15} aria-hidden="true" />
            <div className="flex flex-1 flex-wrap items-center justify-between gap-2">
              <span>
                Billing isn&apos;t reachable right now. Try again in a minute.
              </span>
              <button
                type="button"
                className="oa-plan-btn oa-plan-btn-sm"
                onClick={retry}
              >
                Try again
              </button>
            </div>
          </div>
        )}

        <div className="oa-plan-grid">
          {ORDER.map((c) => {
            const isPop = c === "team";
            const isCurrent = currentCol === c;
            const showLegacyBadge = Boolean(
              !unverified && rate?.legacy && isCurrent,
            );
            const isPaidSolo = solo === "paying" || solo === "committed";
            const isActiveCurrentInterval =
              isCurrent &&
              !isTeamTrial &&
              !lapsedPaid &&
              solo !== "paused" &&
              solo !== "trial" &&
              solo !== "unpaid" &&
              rate?.interval === interval &&
              (rate.intervalCount ?? 1) === 1;

            const offer =
              c === "solo" || c === "team"
                ? liveOffers.find(
                    (o) => o.tier === c && o.interval === interval,
                  )
                : undefined;

            // Price block — strictly verified prices only for Solo and Team (#5702).
            let priceBlock: ReactNode;
            let cta: ReactNode = null;

            if (pricingUnavailable || (offersUnavailable && !checked)) {
              priceBlock = (
                <>
                  <div className="oa-tier-price-line">
                    <span className="oa-tier-price-num is-unavailable">
                      Rate unavailable
                    </span>
                  </div>
                  <div className="oa-tier-price-sub">
                    No verified offer right now
                  </div>
                </>
              );
              cta =
                c === "business" ? (
                  <a className="oa-plan-btn" href={businessContactHref(me)}>
                    Contact us
                  </a>
                ) : (
                  <button type="button" className="oa-plan-btn" disabled>
                    Unavailable
                  </button>
                );
            } else if (c === "business") {
              if (isCurrent && !lapsedPaid) {
                if (rate) {
                  const isYearlyRate = rate.interval === "year";
                  priceBlock = (
                    <>
                      <div className="oa-tier-price-line">
                        <span className="oa-tier-price-num">
                          {isYearlyRate
                            ? perMonthEquiv(rate.amountCents, rate.currency)
                            : money(rate)}
                        </span>{" "}
                        <span className="oa-tier-price-unit">
                          {unitForBasis(rate.basis)}
                        </span>
                      </div>
                      <div
                        className={`oa-tier-price-sub${isYearlyRate ? " is-saving" : ""}`}
                      >
                        {isYearlyRate
                          ? `${money(rate)} per creator, billed yearly`
                          : "Billed monthly"}
                      </div>
                    </>
                  );
                  cta = isActiveCurrentInterval ? (
                    <button type="button" className="oa-plan-btn" disabled>
                      Current plan
                    </button>
                  ) : (
                    <a className="oa-plan-btn" href={businessContactHref(me)}>
                      Contact us
                    </a>
                  );
                } else {
                  priceBlock = (
                    <>
                      <div className="oa-tier-price-line">
                        <span className="oa-tier-price-num is-unavailable">
                          {isContractPlan
                            ? "Custom contract"
                            : operatorPlan
                              ? "Managed plan"
                              : "Rate unavailable"}
                        </span>
                      </div>
                      <div className="oa-tier-price-sub">
                        {isContractPlan
                          ? "Managed under your agreement"
                          : operatorPlan
                            ? "Set up by Open Artifacts"
                            : "No verified rate right now"}
                      </div>
                    </>
                  );
                  cta = (
                    <a className="oa-plan-btn" href={businessContactHref(me)}>
                      Contact us
                    </a>
                  );
                }
              } else {
                const d = planPriceDisplay("business", interval);
                priceBlock = (
                  <>
                    <div className="oa-tier-price-line">
                      <span className="oa-tier-price-num">{d.big}</span>{" "}
                      <span className="oa-tier-price-unit">{d.unit}</span>
                    </div>
                    <div
                      className={`oa-tier-price-sub${interval === "year" ? " is-saving" : ""}`}
                    >
                      {interval === "year"
                        ? (d.sub ?? "$250 per creator, billed yearly")
                        : "Billed monthly"}
                    </div>
                  </>
                );
                cta = (
                  <a className="oa-plan-btn" href={businessContactHref(me)}>
                    Contact us
                  </a>
                );
              }
            } else if (isActiveCurrentInterval && rate) {
              const isYearlyRate = rate.interval === "year";
              priceBlock = (
                <>
                  <div className="oa-tier-price-line">
                    <span className="oa-tier-price-num">
                      {isYearlyRate
                        ? perMonthEquiv(rate.amountCents, rate.currency)
                        : money(rate)}
                    </span>{" "}
                    <span className="oa-tier-price-unit">
                      {unitForBasis(rate.basis)}
                    </span>
                  </div>
                  <div
                    className={`oa-tier-price-sub${
                      rate.legacy
                        ? " is-legacy"
                        : isYearlyRate
                          ? " is-saving"
                          : ""
                    }`}
                  >
                    {rate.legacy
                      ? isYearlyRate
                        ? `${money(rate)} billed yearly · Legacy rate`
                        : "Legacy rate · Same 200 credits/month"
                      : isYearlyRate
                        ? `${money(rate)}${rate.basis === "per_creator" ? " per creator," : ""} billed yearly`
                        : "Billed monthly"}
                  </div>
                </>
              );
              cta = (
                <button type="button" className="oa-plan-btn" disabled>
                  Current plan
                </button>
              );
            } else if (offer) {
              const isYearlyOffer = offer.interval === "year";
              const perCreator = offer.basis === "per_creator";
              const billStr = isYearlyOffer
                ? `${money(offer)}${perCreator ? " per creator," : ""} billed yearly`
                : "Billed monthly";
              const legacySub =
                showLegacyBadge && rate
                  ? `Currently ${rateText(rate)} (Legacy rate) · ${billStr}`
                  : null;
              priceBlock = (
                <>
                  <div className="oa-tier-price-line">
                    <span className="oa-tier-price-num">
                      {isYearlyOffer
                        ? perMonthEquiv(offer.amountCents, offer.currency)
                        : money(offer)}
                    </span>{" "}
                    <span className="oa-tier-price-unit">
                      {unitForBasis(offer.basis)}
                    </span>
                  </div>
                  <div
                    className={`oa-tier-price-sub${
                      legacySub
                        ? " is-legacy"
                        : isYearlyOffer
                          ? " is-saving"
                          : ""
                    }`}
                  >
                    {legacySub ?? billStr}
                  </div>
                </>
              );

              const ctaLabel =
                c === "solo"
                  ? solo === "paused"
                    ? "Restart Solo"
                    : isPaidSolo
                      ? `Switch to ${isYearlyOffer ? "Yearly" : "Monthly"}`
                      : "Choose Solo"
                  : lapsedPaid && b.tier === "team"
                    ? "Restart Team"
                    : "Upgrade to Team";
              const btnClass =
                c === "team"
                  ? "oa-plan-btn oa-plan-btn-primary"
                  : isPaidSolo
                    ? "oa-plan-btn"
                    : "oa-plan-btn oa-plan-btn-ink";
              cta = (
                <button
                  type="button"
                  className={btnClass}
                  aria-label={`Review ${TIER_NAMES[c]} ${rateText(offer)}`}
                  onClick={(e) => openReview(offer, e.currentTarget)}
                >
                  {ctaLabel}
                </button>
              );
            } else if (portalOnly(b) && !operatorPlan) {
              priceBlock = (
                <>
                  <div className="oa-tier-price-line">
                    <span className="oa-tier-price-num is-unavailable">
                      Managed in portal
                    </span>
                  </div>
                  <div className="oa-tier-price-sub">
                    {isCurrent
                      ? "Switch billing period in the billing portal"
                      : "Change plans in the billing portal"}
                  </div>
                </>
              );
              cta = (
                <button
                  type="button"
                  className="oa-plan-btn"
                  disabled={busy}
                  onClick={onPortal}
                >
                  Manage in portal
                </button>
              );
            } else if (operatorPlan) {
              priceBlock = (
                <>
                  <div className="oa-tier-price-line">
                    <span className="oa-tier-price-num is-unavailable">
                      {isCurrent ? "Managed plan" : "Contact support"}
                    </span>
                  </div>
                  <div className="oa-tier-price-sub">
                    Set up by Open Artifacts
                  </div>
                </>
              );
              cta = isCurrent ? (
                <button type="button" className="oa-plan-btn" disabled>
                  Current plan
                </button>
              ) : null;
            } else {
              priceBlock = (
                <>
                  <div className="oa-tier-price-line">
                    <span className="oa-tier-price-num is-unavailable">
                      Rate unavailable
                    </span>
                  </div>
                  <div className="oa-tier-price-sub">
                    No verified offer right now
                  </div>
                </>
              );
              cta = (
                <button type="button" className="oa-plan-btn" disabled>
                  Unavailable
                </button>
              );
            }

            let badge: ReactNode = null;
            if (isCurrent && isTeamTrial) {
              badge = (
                <span className="oa-plan-badge" data-tone="info">
                  Your trial
                </span>
              );
            } else if (showLegacyBadge) {
              badge = (
                <span className="oa-plan-badge" data-tone="legacy">
                  Legacy rate
                </span>
              );
            } else if (isPop) {
              badge = (
                <span className="oa-plan-badge" data-tone="info">
                  For most teams
                </span>
              );
            }

            return (
              <article
                key={c}
                aria-labelledby={`plan-${c}`}
                aria-current={isCurrent ? "true" : undefined}
                data-testid={`plan-card-${c}`}
                className={`oa-tier-card${isPop ? " is-pop" : ""}${isCurrent ? " is-current" : ""}`}
              >
                <div className="oa-tier-head">
                  <h3 id={`plan-${c}`} className="oa-tier-name">
                    <PlanTierIcon tier={c} />
                    <span>{TIER_NAMES[c]}</span>
                  </h3>
                  {badge}
                </div>
                <p className="oa-tier-blurb">{TIER_BLURBS[c]}</p>
                <div className="oa-tier-price-block">{priceBlock}</div>
                {cta && <div className="oa-tier-cta">{cta}</div>}
                <ul className="oa-tier-features">
                  {TIER_FEATURES[c].map((feat) => (
                    <li key={feat}>
                      <span aria-hidden="true" className="oa-tier-check">
                        ✓
                      </span>
                      <span>{feat}</span>
                    </li>
                  ))}
                </ul>
              </article>
            );
          })}
        </div>

        <FeatureTable column={currentCol} collapsible />
      </section>

      {/* 4. Invites & referrals */}
      {invites && <InvitesSection noBilling={false} />}

      {/* 5. Secondary footer: Leaving? Here's how. */}
      {leave}

      {/* Unified verified-quote Review modal */}
      {review && (
        <OfferReview
          review={review}
          onClose={() => setReview(null)}
          onClosed={() => opener.current?.focus()}
        />
      )}
    </div>
  );
}
