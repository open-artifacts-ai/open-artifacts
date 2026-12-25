// Settings > Plan and billing (#953, Design's Screens A, option 1A): one plan
// card with its status and the two billing buttons, then the plan cards and
// comparison with a Monthly/Yearly toggle (#2007, PlanCompare.tsx).
// Owners and admins only, and they reach it even while the plan locks the
// instance. The card shows only what Me.instance.billing carries: no invoice
// or card data (that is the Stripe portal).

import {
  type BillingCheckoutInput,
  type BillingTier,
  BillingUrlSchema,
  GRANDFATHERED_PRICING_FLAG,
  HOSTED_AI_FLAG,
  type PlanView,
  R,
} from "@oa/shared";
import { Badge, Button } from "@oa/ui/shadcn";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";
import { AiCreditsCard } from "../ai/AiCreditsCard";
import { ApiClientError, api } from "../api/client";
import { errorCopy } from "../api/errorCopy";
import { qk } from "../api/queries";
import { useReferralsOn } from "../api/referrals";
import { useFlag } from "../api/useFlag";
import { useRedirect } from "../auth/redirect";
import { refreshMePlan, useMe } from "../auth/useMe";
import { Notice } from "../layout/Notice";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { businessContactHref } from "./businessContact";
import { formatDate, formatShortDate } from "./date";
import { InvitesSection } from "./Invites";
import { type Column, PlanCompare } from "./PlanCompare";
import { PricedPlan } from "./PricedPlan";
import { boughtOffer } from "./pricing";
import { muted, SettingsCard, STACK } from "./ui";

/** The public docs page on leaving hosted (#2108). */
const LEAVE_HOSTED_URL =
  "https://docs.open-artifacts.com/technical-details/hosted";

type Buy = Pick<BillingCheckoutInput, "tier" | "interval" | "seats">;

const NAME: Record<BillingTier, string> = {
  free: "Solo",
  solo: "Solo",
  trial: "Team trial",
  team: "Team",
  business: "Business",
};
const PRICE: Record<BillingTier, string> = {
  free: "$5 a month or $50 a year",
  solo: "$5 a month or $50 a year",
  trial: "Free for 30 days",
  team: "$10 per creator per month",
  business: "$25 per creator per month",
};
/** The tier's column in the comparison; the invite trial is Team until it ends (#2113). */
const COLUMN: Record<BillingTier, Column> = {
  free: "solo",
  solo: "solo",
  trial: "team",
  team: "team",
  business: "business",
};
const date = formatDate;

type Status = {
  label: string;
  tone: "ok" | "warn" | "bad" | "info";
};

/** A scheduled cancel that has not taken effect yet (#2138). */
const cancelsInFuture = (b: PlanView): boolean =>
  !!b.cancelsAt && Date.parse(b.cancelsAt) > Date.now();

/** What each tier bills per interval (#2135); Team and Business are per creator. */
const PRICE_BY_INTERVAL: Record<
  "solo" | "team" | "business",
  Record<"month" | "year", string>
> = {
  solo: { month: "$5 a month", year: "$50 a year" },
  team: {
    month: "$10 per creator per month",
    year: "$100 per creator per year",
  },
  business: {
    month: "$25 per creator per month",
    year: "$250 per creator per year",
  },
};

/** The warning under a plan set to cancel. */
const CANCEL_NOTE = (b: PlanView): string =>
  `Your plan ends on ${date(b.cancelsAt as string)}. After that you can still read everything, but nothing new can be published or edited. To keep it, resume in Manage billing.`;

/** The status pill and the one note under it, from the plan alone. */
export const planStatus = (
  b: PlanView,
): { pill: Status; note?: { tone: "warning" | "info"; text: string } } => {
  const solo = b.tier === "solo" || b.tier === "free";
  // Read-only states: the app-wide banner already says why, so the card
  // shows only the status.
  if (b.reason === "solo_unpaid")
    return { pill: { label: "Paused", tone: "warn" } };
  // PlanView carries no end date for a lapsed plan (trialEndsAt and graceUntil
  // are the trial's and the grace period's), so the note names none.
  if (b.status === "lapsed" && (b.tier === "team" || b.tier === "business"))
    return {
      pill: { label: "Read-only", tone: "bad" },
      note: {
        tone: "warning",
        text: `Your ${NAME[b.tier]} plan ended. Restart it to edit again.`,
      },
    };
  if (b.readOnly)
    return {
      pill: {
        label: b.reason === "suspended" ? "Suspended" : "Read-only",
        tone: "bad",
      },
    };
  if (b.status === "past_due")
    return {
      pill: { label: "Past due", tone: "warn" },
      note: {
        tone: "warning",
        text: `Payment failed. Update your card${
          b.graceUntil ? ` by ${date(b.graceUntil)}` : ""
        }. After that, this instance becomes read-only.`,
      },
    };
  // A scheduled cancel (#2138): the plan stays on until then, but it ends.
  if (cancelsInFuture(b) && b.cancelsAt)
    return {
      pill: { label: `Ends ${formatShortDate(b.cancelsAt)}`, tone: "warn" },
      note: { tone: "warning", text: CANCEL_NOTE(b) },
    };
  // trialEndsAt is the Team trial's only: a Solo row with one is a used
  // Team trial and shows no note. The Solo month has its own date, and a
  // date already past (a paid Solo) shows nothing.
  if (b.tier === "trial" && b.trialEndsAt)
    return {
      pill: { label: "Trial", tone: "info" },
      note: {
        tone: "info",
        text: `Trial ends ${date(b.trialEndsAt)}. Everything in Team is on.`,
      },
    };
  if (solo && b.soloTrialEndsAt && Date.parse(b.soloTrialEndsAt) > Date.now())
    return {
      // Not "Trial": that is the Team trial's word.
      pill: { label: "Free month", tone: "info" },
      note: {
        tone: "info",
        // With a card on file the charge line under it names the first charge.
        text: b.soloCheckedOut
          ? `Your free month ends ${date(b.soloTrialEndsAt)}.`
          : `Your free month ends ${date(b.soloTrialEndsAt)}. Then $5/month or $50/year.`,
      },
    };
  return { pill: { label: "Active", tone: "ok" } };
};

const PILL: Record<Status["tone"], string> = {
  ok: "bg-[var(--oa-success-soft)] text-[var(--oa-success)]",
  warn: "bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]",
  bad: "bg-[var(--oa-danger-soft)] text-[var(--oa-danger)]",
  info: "bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)]",
};

/** The waits between re-reads while Stripe's webhook is still on its way. */
export const CHECKOUT_RETRY_MS = [2_500, 4_000, 8_000];

/**
 * The paid plan has reached this instance: nothing left to wait for. A Solo
 * already paying looks settled before its change lands, so when this tab knows
 * what was bought (#5702), that has to be there.
 */
const checkoutSettled = (b: PlanView | null | undefined): boolean => {
  if (!b || b.status === "lapsed") return false;
  const paid =
    b.tier === "team" || b.tier === "business" || b.soloCheckedOut === true;
  const bought = boughtOffer.read();
  if (!paid || !bought) return paid;
  return (
    (bought.tier === "solo" || b.tier === bought.tier) &&
    (!b.interval || b.interval === bought.interval)
  );
};

/**
 * Back from Stripe Checkout (`?checkout=done`, #5694): the cached plan may
 * still say unpaid, so read it fresh, retry while it hasn't changed, then
 * drop the parameter.
 */
function useCheckoutReturn(signedIn: boolean): boolean {
  const client = useQueryClient();
  const navigate = useNavigate();
  const search = useRouterState({ select: (s) => s.location.searchStr });
  const returning =
    new URLSearchParams(search).get("checkout") === "done" && signedIn;
  useEffect(() => {
    if (!returning) return;
    const abort = new AbortController();
    let timer: number | undefined;
    const read = async (tries: number) => {
      const me = await refreshMePlan(client, abort.signal).catch(() => null);
      if (abort.signal.aborted) return;
      const wait = CHECKOUT_RETRY_MS[tries];
      // An install with no plan has nothing to wait for.
      const done =
        !!me && (!me.instance.billing || checkoutSettled(me.instance.billing));
      if (!done && wait !== undefined) {
        timer = window.setTimeout(() => void read(tries + 1), wait);
        return;
      }
      boughtOffer.clear();
      // Everything else the plan gates (features, lists) reads again too.
      void client.invalidateQueries({ queryKey: qk.me });
      const params = new URLSearchParams(window.location.search);
      params.delete("checkout");
      void navigate({
        to: "/settings/plan",
        replace: true,
        search: Object.fromEntries(params),
        hash: true,
      });
    };
    void read(0);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [returning, client, navigate]);
  return returning;
}

export function Plan() {
  // cloud#862 Slice 3: the owner's invites live on this page too.
  const invites = useReferralsOn();
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const priced = useFlag(GRANDFATHERED_PRICING_FLAG);
  useDocumentTitle(invites ? "Plan & Invites" : "Plan and billing");
  const state = useMe();
  const redirect = useRedirect();
  const client = useQueryClient();
  const returning = useCheckoutReturn(state.status === "authed");
  // Checkout and the portal answer a Stripe-hosted URL; we only open it.
  const go = useMutation({
    mutationFn: (to: Buy | "portal") =>
      to === "portal"
        ? api.send("POST", R.billingPortal, undefined, BillingUrlSchema)
        : api.send("POST", R.billingCheckout, to, BillingUrlSchema),
    onSuccess: ({ url }) => redirect(url),
    onError: (e: unknown) => {
      // Billing already has the subscription, or the offers page replaced this
      // one under it (#5702): show the plan as it is now.
      if (
        e instanceof ApiClientError &&
        (e.code === "subscription_exists" || e.code === "quote_mismatch")
      )
        void client.invalidateQueries({ queryKey: qk.me });
      toast({
        title: errorCopy(e, "Billing isn't reachable right now."),
        tone: "danger",
      });
    },
  });
  const me = state.status === "authed" ? state.me : null;
  const billing = me?.instance.billing;
  if (!billing) {
    // A hosted install with no billing answer has no way to pay yet (#2326).
    // Self-hosted installs have no plan; there is nothing to show.
    const hosted = state.status === "authed" && state.me.instance.hosted;
    return (
      <div className={STACK}>
        {hostedAiOn && <AiCreditsCard />}
        {invites && hosted && <InvitesSection noBilling />}
        <p className={muted}>
          {hosted
            ? "Paid plans open soon. We'll email you before anything changes."
            : "This install has no plan to manage."}
        </p>
      </div>
    );
  }
  const { pill, note } = planStatus(billing);
  const column = COLUMN[billing.tier];
  const solo = column === "solo";
  const ended = billing.readOnly && billing.reason === "trial_ended";
  const paid = billing.tier === "team" || billing.tier === "business";
  // A lapsed paid plan restarts through Checkout: the portal can't revive a
  // canceled subscription.
  const lapsedPaid = paid && billing.status === "lapsed";
  const busy = go.isPending;
  // The portal needs a Stripe customer. A provisioned or comped plan has
  // none (hasCustomer false): no Manage billing, since billing would refuse.
  // Absent means billing's answer predates the field: keep the button.
  // A Solo with no Stripe customer (its free month ended unpaid) has no portal
  // to go to: it pays through the Pay buttons below (#2137).
  const soloNoCustomer = solo && billing.hasCustomer === false;
  const portal =
    (paid && !lapsedPaid) || (billing.status === "past_due" && !soloNoCustomer);
  // Only a Team or Business plan can be set up by Open Artifacts; a Solo with
  // no customer simply hasn't paid yet (#2137).
  const operatorPlan = portal && !solo && billing.hasCustomer === false;
  // A paying Solo (a Stripe customer, active or past_due, past its free month)
  // manages its plan in the portal and sees no Pay buttons. During the free
  // month the Pay buttons stay: they are the way to start paying or pick yearly,
  // unless billing says a card is already on file (soloCheckedOut).
  const cancelling = cancelsInFuture(billing);
  const soloTrialing =
    !!billing.soloTrialEndsAt &&
    Date.parse(billing.soloTrialEndsAt) > Date.now();
  const soloPaid =
    billing.tier === "solo" &&
    billing.hasCustomer === true &&
    (billing.status === "active" || billing.status === "past_due") &&
    // Still in the free days, but a Checkout already put a card on file (#2138):
    // a second Pay would only replace that subscription.
    (!soloTrialing || billing.soloCheckedOut === true || cancelling);
  // The price a paying plan pays and when it renews (#2135): a paid tier, or a
  // Solo with a card on file. A no-card Solo trial cancels at its end with no
  // charge, so it never shows a renewal. Billing sends renewsAt null while a
  // cancel is scheduled, which leaves the plain price.
  const pays =
    paid ||
    (billing.tier === "solo" && (billing.soloCheckedOut === true || soloPaid));
  const tierKey = billing.tier === "free" ? "solo" : billing.tier;
  const priceText =
    pays &&
    billing.interval &&
    billing.renewsAt &&
    (tierKey === "solo" || tierKey === "team" || tierKey === "business")
      ? billing.tier === "solo" && soloTrialing
        ? // A free month with a card on file: "First charge on" gives the date.
          PRICE_BY_INTERVAL[tierKey][billing.interval]
        : `${PRICE_BY_INTERVAL[tierKey][billing.interval]}, renews ${date(billing.renewsAt)}`
      : PRICE[billing.tier];
  const leave = (
    <p className={muted}>
      <a
        className="text-[var(--oa-accent-fg)] underline underline-offset-2"
        href={LEAVE_HOSTED_URL}
        target="_blank"
        rel="noopener"
      >
        Leaving? Here&apos;s how.
        <span className="sr-only"> (opens in new tab)</span>
      </a>
    </p>
  );
  // #5702: verified rates, current offers and quote-bound Checkout.
  if (priced && me)
    return (
      <PricedPlan
        me={me}
        billing={billing}
        name={ended ? "Trial ended" : NAME[billing.tier]}
        column={column}
        status={{ label: pill.label, className: PILL[pill.tone], note }}
        operatorPlan={operatorPlan}
        returning={returning}
        busy={busy}
        onPortal={() => go.mutate("portal")}
        hostedAi={hostedAiOn}
        invites={invites}
        leave={leave}
      />
    );
  return (
    <div className={STACK}>
      <SettingsCard id="plan-card" title="Plan and billing">
        <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
          <b className="text-[length:var(--oa-text-lg)]">
            {ended ? "Trial ended" : NAME[billing.tier]}
          </b>
          <Badge variant="outline" className={PILL[pill.tone]}>
            {pill.label}
          </Badge>
        </div>
        {note && <Notice tone={note.tone}>{note.text}</Notice>}
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-[var(--oa-space-4)] gap-y-[var(--oa-space-1)]">
          {!solo && billing.creatorsThisMonth !== undefined && (
            <>
              <dt className={muted}>Creators this month</dt>
              <dd className="m-0">{billing.creatorsThisMonth}</dd>
            </>
          )}
          {!ended && !operatorPlan && (
            <>
              <dt className={muted}>Price</dt>
              <dd className="m-0">{priceText}</dd>
            </>
          )}
        </dl>
        <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
          {operatorPlan ? (
            <span className={muted}>
              Open Artifacts set up this plan for you, so there&apos;s nothing
              to pay or manage here.
            </span>
          ) : portal ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => go.mutate("portal")}
            >
              Manage billing
            </Button>
          ) : lapsedPaid ? (
            (["team", "business"] as const).map((t) =>
              t === "business" ? (
                // #2404: Business has no checkout; it is by contact only.
                <Button key={t} size="sm" variant="outline" asChild>
                  <a href={businessContactHref(me)}>Contact us</a>
                </Button>
              ) : (
                <Button
                  key={t}
                  size="sm"
                  variant={t === billing.tier ? "default" : "outline"}
                  disabled={busy}
                  onClick={() => go.mutate({ tier: t })}
                >
                  {t === billing.tier
                    ? `Restart ${NAME[t]}`
                    : `Switch to ${NAME[t]}`}
                </Button>
              ),
            )
          ) : (
            <>
              {column === "solo" && soloPaid && (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => go.mutate("portal")}
                >
                  Manage billing
                </Button>
              )}
              {column === "solo" && soloPaid && soloTrialing && !cancelling && (
                <span className={muted}>
                  First charge on {date(billing.soloTrialEndsAt as string)}.
                </span>
              )}
              {column === "solo" && !soloPaid && (
                <>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      go.mutate({ tier: "solo", interval: "month" })
                    }
                  >
                    Pay $5/month
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      go.mutate({ tier: "solo", interval: "year" })
                    }
                  >
                    Pay $50/year
                  </Button>
                </>
              )}
            </>
          )}
          {paid && !lapsedPaid && !operatorPlan && (
            <span className={muted}>
              Invoices and card are in the billing portal.
            </span>
          )}
        </div>
        {leave}
      </SettingsCard>
      {/* #5213: AI credits meter, plan allowances, top-ups, auto-reload, and usage ledger. */}
      {hostedAiOn && <AiCreditsCard />}
      {/* Design, 2026-12-12: under the plan card, above the comparison. */}
      {invites && <InvitesSection noBilling={false} />}
      <PlanCompare
        contactHref={businessContactHref(me)}
        column={column}
        trial={billing.tier === "trial"}
        busy={busy}
        yearly={billing.yearlyTeamBusiness === true}
        upgrade={
          operatorPlan || lapsedPaid
            ? undefined
            : // A paid plan changes in the billing portal, never a second checkout.
              portal
              ? () => go.mutate("portal")
              : // Seats come only from the yearly step; the schema needs them with year.
                (tier, seats) =>
                  go.mutate(
                    seats === undefined
                      ? { tier }
                      : { tier, interval: "year", seats },
                  )
        }
        seatsDefault={
          operatorPlan || lapsedPaid || portal
            ? undefined
            : Math.max(1, billing.creatorsThisMonth ?? 1)
        }
      />
    </div>
  );
}
