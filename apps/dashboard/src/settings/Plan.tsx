// Settings > Plan & Invites (#953, #2007, #5702, #6077):
// Unified billing status, AI credits, landing-style Plans grid with
// Monthly/Yearly ("2 months free") toggle, Invites & referrals, and a quiet
// "Leaving? Here's how." footer (Design of Record JdYjVtvwyDxKe9Ms v2).
// Self-hosted instances render a clean "Self-hosted workspace" summary card
// with no hosted billing cards, portal actions, or leaving callout.

import {
  type BillingCheckoutInput,
  type BillingTier,
  BillingUrlSchema,
  GRANDFATHERED_PRICING_FLAG,
  HOSTED_AI_FLAG,
  type PlanView,
  R,
  SETTINGS_REDESIGN_FLAG,
} from "@oa/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { AlertCircle } from "lucide-react";
import { useEffect } from "react";
import { AiCreditsCard } from "../ai/AiCreditsCard";
import { ApiClientError, api } from "../api/client";
import { hasFeature } from "../api/contract";
import { errorCopy } from "../api/errorCopy";
import { qk } from "../api/queries";
import { useReferralsOn } from "../api/referrals";
import { useFlag } from "../api/useFlag";
import { useRedirect } from "../auth/redirect";
import { refreshMePlan, useMe } from "../auth/useMe";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import { businessContactHref } from "./businessContact";
import { formatDate, formatShortDate } from "./date";
import { InvitesSection } from "./Invites";
import { type Column, PlanCompare, TIER_CREDITS_LABEL } from "./PlanCompare";
import { PricedPlan } from "./PricedPlan";
import { boughtOffer, rateUnverified } from "./pricing";
import { Usage } from "./Usage";
import { muted, SettingsCard, SettingsPageHead, STACK } from "./ui";
import "./plan-invites.css";

/** The public docs page on leaving hosted (#2108). */
const LEAVE_HOSTED_URL =
  "https://docs.open-artifacts.com/technical-details/hosted";
const SELF_HOST_DOCS_URL =
  "https://docs.open-artifacts.com/technical-details/self-hosting-set-up";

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
  if (b.reason === "solo_unpaid")
    return { pill: { label: "Paused", tone: "warn" } };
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
  if (cancelsInFuture(b) && b.cancelsAt)
    return {
      pill: { label: `Ends ${formatShortDate(b.cancelsAt)}`, tone: "warn" },
      note: { tone: "warning", text: CANCEL_NOTE(b) },
    };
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
      pill: { label: "Free month", tone: "info" },
      note: {
        tone: "info",
        text: b.soloCheckedOut
          ? `Your free month ends ${date(b.soloTrialEndsAt)}.`
          : `Your free month ends ${date(b.soloTrialEndsAt)}. Then $5/month or $50/year.`,
      },
    };
  return { pill: { label: "Active", tone: "ok" } };
};

/** The waits between re-reads while Stripe's webhook is still on its way. */
export const CHECKOUT_RETRY_MS = [2_500, 4_000, 8_000];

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
      const done =
        !!me && (!me.instance.billing || checkoutSettled(me.instance.billing));
      if (!done && wait !== undefined) {
        timer = window.setTimeout(() => void read(tries + 1), wait);
        return;
      }
      boughtOffer.clear();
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

/** Quiet secondary footer at the bottom of hosted Settings -> Plan & Invites (#6077). */
function LeavingFooter({
  canCancel,
  busy,
  onCancel,
}: {
  canCancel: boolean;
  busy: boolean;
  onCancel: () => void;
}) {
  return (
    <section
      className="oa-leaving-footer"
      id="leaving-card"
      aria-labelledby="leaving-title"
    >
      <div>
        <h3 className="oa-leaving-title" id="leaving-title">
          Leaving? Here&apos;s how.
        </h3>
        <p className="oa-leaving-desc">
          Export your artifacts, download your data, or cancel at any time. Your
          pages remain readable if you cancel.
        </p>
      </div>
      <div className="oa-leaving-links">
        <a
          className="oa-leaving-link"
          href={LEAVE_HOSTED_URL}
          target="_blank"
          rel="noopener"
        >
          Leaving guide ↗<span className="sr-only"> (opens in new tab)</span>
        </a>
        {canCancel && (
          <button
            type="button"
            className="oa-leaving-link-subtle"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel plan
          </button>
        )}
      </div>
    </section>
  );
}

/** Self-hosted view: clean summary card with zero hosted billing controls (#6077). */
function SelfHostedPlan({ redesign = false }: { redesign?: boolean }) {
  return (
    <div className={STACK} data-testid="selfhosted-plan-view">
      <SettingsCard
        id="sh-title"
        title="Self-hosted workspace"
        subtitle="Open source edition running on your own infrastructure"
        action={
          <span className="oa-plan-badge" data-tone="ok">
            Open source, MIT
          </span>
        }
      >
        <p className="oa-sh-note">
          This install has no hosted subscription, no credit packs, and no
          payment method to manage. All core workspace features, shared folders,
          company login, and audit logs are included.
        </p>
        <dl className="oa-plan-dl">
          <dt>Plan</dt>
          <dd>Self-hosted (Free)</dd>
          <dt>AI credits</dt>
          <dd>
            Connect your own model provider key in{" "}
            {redesign ? "Integrations & AI" : "Integrations"}
          </dd>
          <dt>Invites</dt>
          <dd>Invite teammates directly from Members with no seat limits</dd>
        </dl>
        <div className="oa-plan-actions">
          <a
            className="oa-plan-btn"
            href={SELF_HOST_DOCS_URL}
            target="_blank"
            rel="noopener"
          >
            Self-hosting docs ↗
            <span className="sr-only"> (opens in new tab)</span>
          </a>
          <AppLink
            className="oa-plan-btn"
            href={
              redesign
                ? "/settings/workspace-ai#integrations"
                : "/settings/integrations"
            }
          >
            Manage integrations
          </AppLink>
        </div>
      </SettingsCard>
    </div>
  );
}

export function Plan() {
  const invites = useReferralsOn();
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const priced = useFlag(GRANDFATHERED_PRICING_FLAG);
  const redesign = useFlag(SETTINGS_REDESIGN_FLAG);
  useDocumentTitle(
    redesign
      ? "Billing & Usage"
      : invites
        ? "Plan & Invites"
        : "Plan and billing",
  );
  const state = useMe();
  const redirect = useRedirect();
  const client = useQueryClient();
  const returning = useCheckoutReturn(state.status === "authed");

  const go = useMutation({
    mutationFn: (to: Buy | "portal") =>
      to === "portal"
        ? api.send("POST", R.billingPortal, undefined, BillingUrlSchema)
        : api.send("POST", R.billingCheckout, to, BillingUrlSchema),
    onSuccess: ({ url }) => redirect(url),
    onError: (e: unknown) => {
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
  const showEmbeddedUsage =
    redesign && Boolean(me) && !hasFeature(me, "usage_off");
  const usageSection = showEmbeddedUsage ? (
    <div
      id="usage"
      tabIndex={-1}
      className="min-w-0 scroll-mt-5 focus:outline-none"
    >
      <Usage embedded />
    </div>
  ) : null;

  if (!billing) {
    const hosted = state.status === "authed" && state.me.instance.hosted;
    if (!hosted) {
      return (
        <div className={STACK}>
          <SettingsPageHead
            title="Billing & Usage"
            subtitle="Usage meters for this self-hosted instance. Billing is not enabled on self-hosted installs."
          />
          {usageSection}
          <SelfHostedPlan redesign={redesign} />
        </div>
      );
    }
    return (
      <div className={STACK}>
        <SettingsPageHead
          title="Billing & Usage"
          subtitle="Manage your workspace plan, AI credit pool, usage meters, and referral invites."
        />
        {hostedAiOn && <AiCreditsCard />}
        {usageSection}
        {invites && <InvitesSection noBilling />}
        <p className={muted}>
          Paid plans open soon. We&apos;ll email you before anything changes.
        </p>
      </div>
    );
  }

  const { pill, note } = planStatus(billing);
  const column = COLUMN[billing.tier];
  const solo = column === "solo";
  const ended = billing.readOnly && billing.reason === "trial_ended";
  const paid = billing.tier === "team" || billing.tier === "business";
  const lapsedPaid = paid && billing.status === "lapsed";
  const busy = go.isPending;
  const soloNoCustomer = solo && billing.hasCustomer === false;
  const portal =
    (paid && !lapsedPaid) || (billing.status === "past_due" && !soloNoCustomer);
  const operatorPlan = portal && !solo && billing.hasCustomer === false;
  const cancelling = cancelsInFuture(billing);
  const soloTrialing =
    !!billing.soloTrialEndsAt &&
    Date.parse(billing.soloTrialEndsAt) > Date.now();
  const soloPaid =
    billing.tier === "solo" &&
    billing.hasCustomer === true &&
    (billing.status === "active" || billing.status === "past_due") &&
    (!soloTrialing || billing.soloCheckedOut === true || cancelling);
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
        ? PRICE_BY_INTERVAL[tierKey][billing.interval]
        : `${PRICE_BY_INTERVAL[tierKey][billing.interval]}, renews ${date(billing.renewsAt)}`
      : PRICE[billing.tier];

  const canCancelInFooter =
    !operatorPlan &&
    !cancelling &&
    !lapsedPaid &&
    !billing.readOnly &&
    !(priced && rateUnverified(billing)) &&
    (portal || soloPaid);

  const leave = (
    <LeavingFooter
      canCancel={canCancelInFooter}
      busy={busy}
      onCancel={() => go.mutate("portal")}
    />
  );

  // #5702: verified rates, current offers and quote-bound Checkout.
  if (priced && me)
    return (
      <div className={STACK}>
        <SettingsPageHead
          title="Billing & Usage"
          subtitle="Manage your workspace plan, AI credit pool, usage meters, and referral invites."
        />
        <PricedPlan
          me={me}
          billing={billing}
          name={ended ? "Trial ended" : NAME[billing.tier]}
          column={column}
          status={{ label: pill.label, tone: pill.tone, note }}
          operatorPlan={operatorPlan}
          returning={returning}
          busy={busy}
          onPortal={() => go.mutate("portal")}
          hostedAi={hostedAiOn}
          invites={invites}
          leave={leave}
        />
        {usageSection}
      </div>
    );

  return (
    <div className={STACK}>
      <SettingsPageHead
        title="Billing & Usage"
        subtitle="Manage your workspace plan, AI credit pool, usage meters, and referral invites."
      />
      <SettingsCard
        id="plan-card"
        title="Current plan"
        subtitle="Subscription status and billing details"
      >
        <div className="oa-plan-top">
          <span className="oa-plan-name">
            {ended ? "Trial ended" : NAME[billing.tier]}
          </span>
          <span className="oa-plan-badge" data-tone={pill.tone}>
            {pill.label}
          </span>
        </div>
        {note && (
          <div
            className="oa-plan-notice"
            data-tone={billing.readOnly ? "danger" : note.tone}
          >
            <AlertCircle size={15} aria-hidden="true" />
            <span>{note.text}</span>
          </div>
        )}
        <dl className="oa-plan-dl">
          {!ended && !operatorPlan && (
            <>
              <dt>Price</dt>
              <dd>{priceText}</dd>
            </>
          )}
          {!ended && (
            <>
              <dt>AI credits</dt>
              <dd>{TIER_CREDITS_LABEL[column]}</dd>
            </>
          )}
          {!solo && billing.creatorsThisMonth !== undefined && (
            <>
              <dt>Creators this month</dt>
              <dd>{billing.creatorsThisMonth}</dd>
            </>
          )}
        </dl>
        <div className="oa-plan-actions">
          {operatorPlan ? (
            <span className="oa-plan-muted">
              Open Artifacts set up this plan for you, so there&apos;s nothing
              to pay or manage here.
            </span>
          ) : portal ? (
            <button
              type="button"
              className="oa-plan-btn oa-plan-btn-primary"
              data-variant="default"
              disabled={busy}
              onClick={() => go.mutate("portal")}
            >
              Manage billing
            </button>
          ) : lapsedPaid ? (
            (["team", "business"] as const).map((t) =>
              t === "business" ? (
                <a
                  key={t}
                  className="oa-plan-btn"
                  data-variant="outline"
                  href={businessContactHref(me)}
                >
                  Contact us
                </a>
              ) : (
                <button
                  key={t}
                  type="button"
                  className={`oa-plan-btn${t === billing.tier ? " oa-plan-btn-primary" : ""}`}
                  data-variant={t === billing.tier ? "default" : "outline"}
                  disabled={busy}
                  onClick={() => go.mutate({ tier: t })}
                >
                  {t === billing.tier
                    ? `Restart ${NAME[t]}`
                    : `Switch to ${NAME[t]}`}
                </button>
              ),
            )
          ) : (
            <>
              {column === "solo" && soloPaid && (
                <button
                  type="button"
                  className="oa-plan-btn oa-plan-btn-primary"
                  data-variant="default"
                  disabled={busy}
                  onClick={() => go.mutate("portal")}
                >
                  Manage billing
                </button>
              )}
              {column === "solo" && soloPaid && soloTrialing && !cancelling && (
                <span className="oa-plan-muted">
                  First charge on {date(billing.soloTrialEndsAt as string)}.
                </span>
              )}
              {column === "solo" && !soloPaid && (
                <>
                  <button
                    type="button"
                    className="oa-plan-btn oa-plan-btn-primary"
                    data-variant="default"
                    disabled={busy}
                    onClick={() =>
                      go.mutate({ tier: "solo", interval: "month" })
                    }
                  >
                    Pay $5/month
                  </button>
                  <button
                    type="button"
                    className="oa-plan-btn"
                    data-variant="outline"
                    disabled={busy}
                    onClick={() =>
                      go.mutate({ tier: "solo", interval: "year" })
                    }
                  >
                    Pay $50/year
                  </button>
                </>
              )}
            </>
          )}
          {paid && !lapsedPaid && !operatorPlan && (
            <span className="oa-plan-muted">
              Invoices and payment method are in the billing portal.
            </span>
          )}
        </div>
      </SettingsCard>
      {hostedAiOn && <AiCreditsCard />}
      <PlanCompare
        contactHref={businessContactHref(me)}
        column={column}
        trial={billing.tier === "trial"}
        busy={busy}
        yearly={billing.yearlyTeamBusiness === true}
        upgrade={
          operatorPlan || lapsedPaid
            ? undefined
            : portal
              ? () => go.mutate("portal")
              : (tier, seats) =>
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
      {invites && <InvitesSection noBilling={false} />}
      {usageSection}
      {leave}
    </div>
  );
}
