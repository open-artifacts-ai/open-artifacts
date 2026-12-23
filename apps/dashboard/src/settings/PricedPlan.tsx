// #5702, Design's "Solo pricing and renewals" (oX7wNozswPuaX4u8 v3): Plan and
// billing with `billing.grandfathered_pricing` on. The plan card shows the rate
// billing verified for this subscription, AI packs and Current offers show what
// is on sale, and every purchase is confirmed against that offer's own quote.
// A rate that isn't verified says so, and an offer that isn't there has no
// button: no list price ever stands in. Plan.tsx draws the page while it's off.
import {
  type BillingCheckoutInput,
  BillingUrlSchema,
  type Me,
  type PlanOffer,
  type PlanView,
  R,
} from "@oa/shared";
import { Badge, Button, Skeleton } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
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
import { Notice } from "../layout/Notice";
import { businessContactHref } from "./businessContact";
import { formatDate } from "./date";
import { InvitesSection } from "./Invites";
import {
  OFFER_ROW,
  OfferReview,
  OfferRow,
  OUTLINE,
  type Review,
  TOUCH,
} from "./OfferReview";
import { type Column, FeatureTable, SeatStep } from "./PlanCompare";
import {
  boughtOffer,
  cancelScheduled,
  lastDay,
  legacyEnds,
  offersStale,
  planOffers,
  portalOnly,
  rateText,
  rateUnverified,
  renewalText,
  reviewBody,
  reviewLead,
  soloState,
  trialText,
  verifiedRate,
} from "./pricing";
import { muted, SettingsCard, STACK } from "./ui";

const OFFERS_ID = "current-offers";
const PLAN_ID = "plan-card";
const soft =
  "m-0 text-[length:var(--oa-text-sm)] text-muted-foreground tabular-nums";
const strong = "text-[length:var(--oa-text-lg)] font-semibold";
const row =
  "flex flex-wrap items-center gap-[var(--oa-space-2)] max-[600px]:gap-y-[var(--oa-space-4)]";
const actions = `${row} max-[600px]:my-[var(--oa-space-2)]`;

/** The drawn neutral tag: the plan's status and "Legacy rate". */
function Tag({ children }: { children: ReactNode }) {
  return (
    <Badge
      variant="outline"
      className="border-[var(--oa-divider)] bg-[var(--oa-bg)] font-normal"
    >
      {children}
    </Badge>
  );
}

/** Move to a card's heading, for the keyboard and screen readers too. */
const goTo = (id: string) => {
  const el = document.getElementById(id);
  el?.focus({ preventScroll: true });
  el?.scrollIntoView?.({ block: "start" });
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
    // A failed read leaves the cached plan: the page then says unavailable.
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

const NAMES = { solo: "Solo", team: "Team" } as const;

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
  /** The pill and note for the plans this design leaves as they are. */
  status: {
    label: string;
    className: string;
    note?: { tone: "warning" | "info"; text: string };
  };
  /** Open Artifacts set this plan up: nothing to pay or manage. */
  operatorPlan: boolean;
  /** Back from Checkout: Plan.tsx is already reading the plan fresh. */
  returning: boolean;
  busy: boolean;
  onPortal: () => void;
  hostedAi: boolean;
  invites: boolean;
  leave: ReactNode;
}) {
  const solo = soloState(b);
  const cancelling = cancelScheduled(b);
  const unverified = rateUnverified(b);
  const sells = !operatorPlan && !portalOnly(b);
  const stale = offersStale(b);
  const { checked, retry } = useFreshPricing(
    !returning && !operatorPlan && (unverified || stale),
  );
  const [review, setReview] = useState<Review | null>(null);
  const [counting, setCounting] = useState<PlanOffer | null>(null);
  const opener = useRef<HTMLElement | null>(null);

  const rate = verifiedRate(b);
  const offers = operatorPlan ? [] : planOffers(b);
  const ends = legacyEnds(b);
  const creators = Math.max(1, b.creatorsThisMonth ?? 1);
  const lapsedPaid = !solo && b.status === "lapsed";
  const teamMonthly = offers.find(
    (o) => o.tier === "team" && o.interval === "month",
  );

  const confirm = (o: PlanOffer, seats?: number) => {
    if (!b.offers) return;
    setReview({
      title: "Review plan change",
      lead: reviewLead(
        o,
        o.interval === "year"
          ? seats
          : b.creatorsThisMonth === undefined
            ? undefined
            : creators,
      ),
      body: reviewBody(b, o),
      expiresAt: b.offers.expiresAt,
      buy: () =>
        checkout({
          tier: o.tier,
          interval: o.interval,
          // Monthly Team never sends a count: the server adds its own.
          ...(seats !== undefined ? { seats } : {}),
          quote: o.quote,
        }),
    });
  };
  const start = (o: PlanOffer, from: HTMLElement) => {
    opener.current = from;
    if (o.tier === "team" && o.interval === "year") setCounting(o);
    else confirm(o);
  };

  const banner =
    solo === "trial"
      ? `Your Solo trial ends ${lastDay(b.soloTrialEndsAt as string)}.`
      : ends
        ? `Your legacy rate ends ${lastDay(ends)}.`
        : undefined;
  // Past due, a scheduled cancel and every other tier keep their card; only the
  // price line changes, to the verified rate or to nothing.
  const drawn = solo !== undefined && solo !== "other" && !cancelling;
  const pill = !drawn
    ? undefined
    : solo === "paused"
      ? "Paused"
      : solo === "trial" || solo === "committed"
        ? "Trial"
        : ends
          ? "Transition ending"
          : b.readOnly
            ? undefined
            : "Active";
  const manage = operatorPlan
    ? false
    : solo === undefined
      ? !lapsedPaid && (b.tier === "team" || b.tier === "business")
      : (solo === "committed" || solo === "paying" || solo === "other") &&
        b.hasCustomer !== false;
  // #2404: Business has no checkout; it is by contact only.
  const contact = !operatorPlan && !lapsedPaid && column !== "business";
  const offersUnavailable = sells && !unverified && stale;

  return (
    <div className={STACK}>
      {banner && (
        <section
          data-testid="plan-reminder"
          className="rounded-[var(--oa-radius-lg)] border bg-card p-[var(--oa-space-5)] text-[length:var(--oa-text-sm)] max-[600px]:p-[var(--oa-space-4)]"
        >
          <div className={row}>
            <span>{banner}</span>
            <Button
              size="sm"
              variant="outline"
              className={OUTLINE}
              onClick={() => goTo(PLAN_ID)}
            >
              View plan
            </Button>
          </div>
        </section>
      )}
      <SettingsCard id={PLAN_ID} title="Plan and billing" focusable>
        <div className={row}>
          <b className={strong}>{name}</b>
          {pill ? (
            <Tag>{pill}</Tag>
          ) : (
            <Badge variant="outline" className={status.className}>
              {status.label}
            </Badge>
          )}
        </div>
        {drawn ? (
          solo === "paused" ? (
            <p className={soft}>Choose a current offer to restart Solo.</p>
          ) : solo === "trial" || solo === "unpaid" ? (
            <>
              <b className="text-[length:var(--oa-text-sm)] font-semibold">
                No payment scheduled
              </b>
              {solo === "trial" && (
                <p className={soft}>
                  {trialText(
                    b,
                    offers.filter((o) => o.tier === "solo"),
                  )}
                </p>
              )}
            </>
          ) : rate ? (
            <>
              {solo === "committed" ? (
                <strong className={strong}>
                  {rateText(rate)}
                  {rate.legacy && " · Legacy rate"}
                </strong>
              ) : (
                <div className={row}>
                  <strong className={strong}>{rateText(rate)}</strong>
                  {rate.legacy && <Tag>Legacy rate</Tag>}
                </div>
              )}
              <p className={`${soft} empty:hidden`}>{renewalText(b)}</p>
            </>
          ) : checked ? (
            <p role="alert" className={soft}>
              We couldn’t verify your rate. Check billing or try again.
            </p>
          ) : (
            <p role="status" className={soft}>
              Verifying your recurring rate…
            </p>
          )
        ) : (
          <>
            {status.note && (
              <Notice tone={status.note.tone}>{status.note.text}</Notice>
            )}
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-[var(--oa-space-4)] gap-y-[var(--oa-space-1)] empty:hidden">
              {!solo && b.creatorsThisMonth !== undefined && (
                <>
                  <dt className={muted}>Creators this month</dt>
                  <dd className="m-0">{b.creatorsThisMonth}</dd>
                </>
              )}
              {rate && !operatorPlan && !b.readOnly && (
                <>
                  <dt className={muted}>Price</dt>
                  <dd className="m-0">
                    {cancelling &&
                      `Ends ${formatDate(b.cancelsAt as string)} · `}
                    {rateText(rate)}
                  </dd>
                </>
              )}
            </dl>
          </>
        )}
        <div className={`${actions} empty:hidden`}>
          {operatorPlan && (
            <span className={muted}>
              Open Artifacts set up this plan for you, so there&apos;s nothing
              to pay or manage here.
            </span>
          )}
          {drawn && unverified && checked && (
            <Button
              size="sm"
              variant="outline"
              className={OUTLINE}
              onClick={retry}
            >
              Try again
            </Button>
          )}
          {manage && (
            <Button
              size="sm"
              className={TOUCH}
              disabled={busy}
              onClick={onPortal}
            >
              Manage billing
            </Button>
          )}
          {drawn && !manage && offers.length > 0 && (
            <Button size="sm" className={TOUCH} onClick={() => goTo(OFFERS_ID)}>
              {solo === "paused" ? "Restart Solo" : "Choose an offer"}
            </Button>
          )}
          {/* The portal can't revive a canceled subscription: Checkout does. */}
          {lapsedPaid && teamMonthly && (
            <Button
              size="sm"
              variant={b.tier === "team" ? "default" : "outline"}
              className={b.tier === "team" ? TOUCH : OUTLINE}
              onClick={(e) => start(teamMonthly, e.currentTarget)}
            >
              {b.tier === "team" ? "Restart Team" : "Switch to Team"}
            </Button>
          )}
          {lapsedPaid && (
            <Button size="sm" variant="outline" className={OUTLINE} asChild>
              <a href={businessContactHref(me)}>Contact us</a>
            </Button>
          )}
          {manage && !solo && (
            <span className={muted}>
              Invoices and card are in the billing portal.
            </span>
          )}
        </div>
        {leave}
      </SettingsCard>
      {hostedAi && <AiCreditsCard />}
      {(offers.length > 0 || contact || (sells && (unverified || stale))) && (
        <SettingsCard id={OFFERS_ID} title="Current offers" focusable>
          <p className={soft}>
            For new purchases and plan changes. These prices don’t change your
            existing subscription.
          </p>
          {sells && unverified ? (
            <p className={soft}>
              Plan changes are unavailable until we verify your rate.
            </p>
          ) : offersUnavailable && !checked ? (
            <Skeleton
              aria-busy="true"
              className="h-14 rounded-[var(--oa-radius-md)]"
            />
          ) : offersUnavailable && !offers.length ? (
            <div className={row}>
              <p role="alert" className={soft}>
                Billing isn&apos;t reachable right now. Try again in a minute.
              </p>
              <Button
                size="sm"
                variant="outline"
                className={OUTLINE}
                onClick={retry}
              >
                Try again
              </Button>
            </div>
          ) : (
            offers.map((o) => (
              <OfferRow
                key={`${o.tier}-${o.interval}`}
                name={NAMES[o.tier]}
                price={rateText(o)}
                label={`Review ${NAMES[o.tier]} ${rateText(o)}`}
                onReview={(from) => start(o, from)}
              />
            ))
          )}
          {contact && !(sells && unverified) && (
            <div className={OFFER_ROW}>
              <b className="font-semibold">Business</b>
              <Button size="sm" variant="outline" className={OUTLINE} asChild>
                <a href={businessContactHref(me)}>Contact us</a>
              </Button>
            </div>
          )}
        </SettingsCard>
      )}
      {invites && <InvitesSection noBilling={false} />}
      <section
        aria-label="Compare plans"
        className="grid min-w-0 gap-[var(--oa-space-4)]"
      >
        <FeatureTable column={column} />
      </section>
      {counting && (
        <SeatStep
          tier="team"
          offer={`Team · ${rateText(counting)}`}
          initial={creators}
          busy={false}
          onCancel={() => setCounting(null)}
          onClosed={() => {
            if (!review) opener.current?.focus();
          }}
          onContinue={(seats) => {
            setCounting(null);
            confirm(counting, seats);
          }}
        />
      )}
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
