// #2007 & #6077: Plans grid, Monthly/Yearly toggle ("2 months free"), and
// collapsible grouped feature comparison table mirroring apps/landing's
// Pricing.astro and Design of Record JdYjVtvwyDxKe9Ms v2.

import { formatCents, PLAN_PRICES, planPriceDisplay } from "@oa/shared";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from "@oa/ui/shadcn";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { businessContactHref } from "./businessContact";
import { DIALOG, DIALOG_TITLE, OUTLINE, TOUCH } from "./OfferReview";
import { muted } from "./ui";
import "./plan-invites.css";

export type Column = "solo" | "team" | "business";
export type Interval = "month" | "year";

const SEATS_MAX = 10_000;

export const ORDER: readonly Column[] = ["solo", "team", "business"];
export const TIER_NAMES: Record<Column, string> = {
  solo: "Solo",
  team: "Team",
  business: "Business",
};
export const TIER_BLURBS: Record<Column, string> = {
  solo: "You and your agents",
  team: "Invite your team",
  business: "Controls for your company",
};
export const TIER_CREDITS_LABEL: Record<Column, string> = {
  solo: "200 credits per month",
  team: "400 credits per creator / month",
  business: "1,000 credits per creator / month",
};
export const TIER_FEATURES: Record<Column, string[]> = {
  solo: [
    "Artifacts, versions and restore",
    "Comments, asks and live artifacts",
    "Share with anyone, viewers free",
    "200 AI credits per month",
  ],
  team: [
    "Everything in Solo",
    "Invite people; viewers are free",
    "Shared folders and company login",
    "Audit log (30 days)",
  ],
  business: [
    "Everything in Team",
    "Google group sync",
    "Audit log (400 days)",
    "Custom domain (coming soon)",
  ],
};

/** Exact 18x18 plan tier icons from Design of Record JdYjVtvwyDxKe9Ms v2. */
export function PlanTierIcon({ tier }: { tier: Column }) {
  if (tier === "solo")
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="4" y="4" width="16" height="16" rx="4" />
      </svg>
    );
  if (tier === "team")
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="3" y="7" width="14" height="14" rx="3" />
        <path d="M7 4a3 3 0 0 1 2-1h9a3 3 0 0 1 3 3v9a3 3 0 0 1-1 2" />
      </svg>
    );
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </svg>
  );
}

/**
 * Landing-page segmented pill toggle: Monthly | Yearly 2 months free.
 */
export function BillingPeriodToggle({
  value,
  onChange,
  saveLabel = "2 months free",
}: {
  value: Interval;
  onChange: (v: Interval) => void;
  saveLabel?: string | null;
}) {
  return (
    <fieldset className="oa-plan-toggle m-0">
      <legend className="sr-only">Billing period</legend>
      <button
        type="button"
        aria-pressed={value === "month"}
        onClick={() => onChange("month")}
      >
        Monthly
      </button>
      <button
        type="button"
        aria-pressed={value === "year"}
        onClick={() => onChange("year")}
      >
        Yearly
        {saveLabel ? (
          <>
            {" "}
            <span className="oa-plan-toggle-save">{saveLabel}</span>
          </>
        ) : null}
      </button>
    </fieldset>
  );
}

/**
 * A card's price from the shared table (#2237, used only when grandfathered_pricing is off).
 */
const cardPrice = (
  c: Column,
  interval: Interval,
  yearlyOn: boolean,
): { amount: string; unit: string; sub: string; saving: boolean } => {
  const yearly = interval === "year" && (c === "solo" || yearlyOn);
  const d = planPriceDisplay(c, yearly ? "year" : "month");
  if (yearly)
    return {
      amount: d.big,
      unit: d.unit,
      sub: d.sub ?? "",
      saving: true,
    };
  const hasYearly = c === "solo" || yearlyOn;
  return {
    amount: d.big,
    unit: d.unit,
    sub: hasYearly
      ? `Billed monthly · or ${formatCents(PLAN_PRICES[c].year)}${c === "solo" ? "" : " per creator"} a year`
      : "Billed monthly",
    saving: false,
  };
};

type CompareRow =
  | { row: string; on: Column[]; cells?: undefined }
  | { row: string; cells: Partial<Record<Column, string>>; on?: undefined };

const GROUPS: { title: string; rows: CompareRow[] }[] = [
  {
    title: "Work with agents",
    rows: [
      {
        row: "Artifacts, versions and restore",
        on: ["solo", "team", "business"],
      },
      {
        row: "Comments and @-mentions",
        on: ["solo", "team", "business"],
      },
      {
        row: "Live artifacts (polls, checklists, trackers)",
        on: ["solo", "team", "business"],
      },
      {
        row: "Agents that work together (the bus)",
        on: ["solo", "team", "business"],
      },
      {
        row: "Asks: your agent asks, you pick",
        on: ["solo", "team", "business"],
      },
      {
        row: "Teammates decide and weigh in",
        on: ["team", "business"],
      },
      {
        row: "Included AI credits",
        cells: {
          solo: "200 / mo",
          team: "400 / creator",
          business: "1,000 / creator",
        },
      },
    ],
  },
  {
    title: "People",
    rows: [
      {
        row: "Share with anyone, viewers free",
        on: ["solo", "team", "business"],
      },
      { row: "Invite people as members", on: ["team", "business"] },
      { row: "Shared folders", on: ["team", "business"] },
      { row: "Company login", on: ["team", "business"] },
    ],
  },
  {
    title: "Admin and security",
    rows: [
      { row: "Standard GDPR DPA", on: ["solo", "team", "business"] },
      {
        row: "Default $0-overage hard spend cap",
        on: ["solo", "team", "business"],
      },
      { row: "Google group sync", on: ["business"] },
      { row: "Audit log", cells: { team: "30 days", business: "400 days" } },
      { row: "Custom domain", cells: { business: "Soon" } },
    ],
  },
];

/**
 * Wraps the comparison table: a right-edge fade shows only while the scroll
 * box overflows and isn't scrolled to the end.
 */
function ScrollFade({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const el = box.current?.querySelector<HTMLElement>(
      '[data-slot="table-container"]',
    );
    if (!el) return;
    const update = () =>
      setMore(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    const t = el.querySelector("table");
    if (t) ro.observe(t);
    return () => {
      el.removeEventListener("scroll", update);
      ro.disconnect();
    };
  }, []);
  return (
    <div ref={box} className="relative">
      {children}
      {more && (
        <div
          aria-hidden="true"
          data-testid="table-fade"
          className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-[var(--oa-surface)] to-transparent"
        />
      )}
    </div>
  );
}

const parseSeats = (raw: string): number | null => {
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= SEATS_MAX ? n : null;
};

/** The yearly seat count dialog (used when grandfathered_pricing is off). */
export function SeatStep({
  tier,
  offer,
  initial,
  busy,
  onCancel,
  onClosed,
  onContinue,
}: {
  tier: "team" | "business";
  offer?: string;
  initial: number;
  busy: boolean;
  onCancel: () => void;
  onClosed: () => void;
  onContinue: (seats: number) => void;
}) {
  const [raw, setRaw] = useState(String(Math.max(1, initial)));
  const [invalid, setInvalid] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const seats = parseSeats(raw);
  const each = PLAN_PRICES[tier].year / 100;
  const showError = invalid && seats === null;
  const outOfRange = `Enter a whole number from 1 to ${SEATS_MAX.toLocaleString("en-US")}.`;
  return (
    <Dialog open onOpenChange={(o) => !o && onCancel()}>
      <DialogContent
        className={`max-sm:top-4 max-sm:translate-y-0 ${offer ? DIALOG : ""}`}
        showCloseButton={!offer}
        {...(offer ? { "aria-describedby": undefined } : {})}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          input.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          onClosed();
        }}
      >
        <form
          noValidate
          className={`grid ${offer ? "gap-[var(--oa-space-3)]" : "gap-[var(--oa-space-2)]"}`}
          onSubmit={(e) => {
            e.preventDefault();
            if (busy) return;
            if (seats === null) {
              setInvalid(true);
              return;
            }
            onContinue(seats);
          }}
        >
          {offer ? (
            <DialogTitle className={DIALOG_TITLE}>{offer}</DialogTitle>
          ) : (
            <DialogHeader>
              <DialogTitle>
                How many creators on {TIER_NAMES[tier]}?
              </DialogTitle>
              <DialogDescription>
                Creators are people who publish or edit live data. Viewers are
                free. You can change this later in billing.
              </DialogDescription>
            </DialogHeader>
          )}
          <Label htmlFor="seat-count">Creators</Label>
          <Input
            id="seat-count"
            ref={input}
            type="number"
            inputMode="numeric"
            min={1}
            max={SEATS_MAX}
            step={1}
            value={raw}
            aria-invalid={showError}
            aria-describedby="seat-help"
            onChange={(e) => {
              setRaw(e.target.value);
              setInvalid(false);
            }}
            className="max-w-[10rem]"
          />
          <p
            id="seat-help"
            role={showError ? "alert" : undefined}
            className={`m-0 empty:hidden ${showError ? "text-[var(--oa-danger)]" : muted}`}
          >
            {showError
              ? outOfRange
              : offer
                ? null
                : seats !== null
                  ? `${seats.toLocaleString("en-US")} ${seats === 1 ? "creator" : "creators"} × $${each} = $${(seats * each).toLocaleString("en-US")} a year`
                  : "Whole numbers from 1 to 10,000."}
          </p>
          <DialogFooter
            className={offer ? "flex-row flex-wrap sm:justify-start" : ""}
          >
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={offer ? OUTLINE : ""}
              onClick={onCancel}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              className={offer ? TOUCH : ""}
              disabled={busy}
            >
              {offer ? "Review total" : "Continue"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Collapsible (or open) grouped feature comparison table and per-creator note.
 * Names no price.
 */
export function FeatureTable({
  column,
  collapsible = true,
  defaultOpen = false,
}: {
  column: Column | null;
  collapsible?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(!collapsible || defaultOpen);
  const table = (
    <ScrollFade>
      <section
        className="oa-cmp-tw"
        data-slot="table-container"
        aria-label="Plan comparison table"
      >
        <table className="oa-cmp">
          <thead>
            <tr>
              <th scope="col">Compare plans</th>
              {ORDER.map((c) => (
                <th
                  key={c}
                  scope="col"
                  aria-current={c === column ? "true" : undefined}
                  className={c === "team" ? "col-pop" : undefined}
                >
                  {TIER_NAMES[c]}
                  {c === column && (
                    <span className="sr-only"> (your plan)</span>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {GROUPS.map((g) => (
              <Fragment key={g.title}>
                <tr className="oa-cmp-group">
                  <th scope="colgroup" colSpan={4}>
                    {g.title}
                  </th>
                </tr>
                {g.rows.map((r) => (
                  <tr key={r.row}>
                    <th scope="row">{r.row}</th>
                    {ORDER.map((c) => {
                      const text = r.cells?.[c];
                      const isSoon = text === "Soon";
                      return (
                        <td
                          key={c}
                          className={c === "team" ? "col-pop" : undefined}
                        >
                          {text ? (
                            isSoon ? (
                              <>
                                <span aria-hidden="true" className="oa-cmp-no">
                                  Soon
                                </span>
                                <span className="sr-only">Coming soon</span>
                              </>
                            ) : (
                              <span className="oa-cmp-yes">{text}</span>
                            )
                          ) : r.on?.includes(c) ? (
                            <>
                              <span aria-hidden="true" className="oa-cmp-yes">
                                ✓
                              </span>
                              <span className="sr-only">Included</span>
                            </>
                          ) : (
                            <>
                              <span aria-hidden="true" className="oa-cmp-no">
                                –
                              </span>
                              <span className="sr-only">Not included</span>
                            </>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </section>
    </ScrollFade>
  );

  return (
    <>
      {collapsible ? (
        <div className="oa-cmp-wrap">
          <button
            type="button"
            className="oa-cmp-toggle"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            <span>
              {open
                ? "Hide feature comparison"
                : "Show full feature comparison"}
            </span>
            <span aria-hidden="true">{open ? "▴" : "▾"}</span>
          </button>
          {open && table}
        </div>
      ) : (
        table
      )}
      <p className="oa-plan-note">
        Solo is per account; Team and Business are per creator. A creator is
        someone who publishes or edits; viewers and commenters are free.
      </p>
    </>
  );
}

export function PlanCompare({
  column,
  contactHref = businessContactHref(),
  upgrade,
  busy,
  trial = false,
  seatsDefault,
  yearly: yearlyOn = false,
}: {
  /** The current plan's column (the invite trial is Team, #2113). */
  column: Column;
  contactHref?: string;
  /** Start the existing upgrade flow; absent: no buttons (can't buy here). */
  upgrade?: (tier: "team", seats?: number) => void;
  busy: boolean;
  /** The Team trial: nothing is paid yet, so both upgrades show and Team says "Your trial". */
  trial?: boolean;
  seatsDefault?: number;
  /** Billing says yearly Team and Business prices exist (billing.yearlyTeamBusiness); off: Solo only. */
  yearly?: boolean;
}) {
  const [interval, setInterval] = useState<Interval>("year");
  const [asking, setAsking] = useState<"team" | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const canBuy = upgrade !== undefined && seatsDefault !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are the triggers
  useEffect(() => {
    setAsking(null);
  }, [column, trial, canBuy]);
  const start = (c: "team") => {
    if (yearlyOn && interval === "year" && seatsDefault !== undefined) {
      setAsking(c);
      return;
    }
    upgrade?.(c);
  };
  const rank = trial ? 0 : ORDER.indexOf(column);
  return (
    <section
      id="plans-section"
      aria-labelledby="plans-heading"
      className="oa-plans-section"
    >
      <div className="oa-plans-top">
        <div>
          <h2 id="plans-heading" tabIndex={-1}>
            Plans
          </h2>
          <p>Viewers and sharing are free on every plan.</p>
        </div>
        <BillingPeriodToggle
          value={interval}
          onChange={(v) => {
            setInterval(v);
            setAsking(null);
          }}
          saveLabel={yearlyOn ? "2 months free" : "2 months free on Solo"}
        />
      </div>
      <div className="oa-plan-grid">
        {ORDER.map((c, i) => {
          const p = cardPrice(c, interval, yearlyOn);
          const current = c === column;
          const isPop = c === "team";
          return (
            <article
              key={c}
              aria-labelledby={`plan-${c}`}
              aria-current={current ? "true" : undefined}
              data-testid={`plan-card-${c}`}
              className={`oa-tier-card${isPop ? " is-pop" : ""}${current ? " is-current" : ""}`}
            >
              <div className="oa-tier-head">
                <h3 id={`plan-${c}`} className="oa-tier-name">
                  <PlanTierIcon tier={c} />
                  <span>{TIER_NAMES[c]}</span>
                </h3>
                {trial && current ? (
                  <span className="oa-plan-badge" data-tone="info">
                    Your trial
                  </span>
                ) : isPop ? (
                  <span className="oa-plan-badge" data-tone="info">
                    For most teams
                  </span>
                ) : null}
              </div>
              <p className="oa-tier-blurb">{TIER_BLURBS[c]}</p>
              <div className="oa-tier-price-block">
                <div className="oa-tier-price-line">
                  <span className="oa-tier-price-num">{p.amount}</span>{" "}
                  <span className="oa-tier-price-unit">{p.unit}</span>
                </div>
                <div
                  className={`oa-tier-price-sub${p.saving ? " is-saving" : ""}`}
                >
                  {p.sub}
                </div>
              </div>
              {upgrade && (
                <div className="oa-tier-cta">
                  {current && !trial ? (
                    <button type="button" className="oa-plan-btn" disabled>
                      Current plan
                    </button>
                  ) : i > rank && c === "business" ? (
                    <a
                      href={contactHref}
                      className="oa-plan-btn"
                      data-variant="outline"
                    >
                      Contact us
                    </a>
                  ) : i > rank && c === "team" ? (
                    <button
                      type="button"
                      className="oa-plan-btn oa-plan-btn-primary"
                      data-variant="default"
                      disabled={busy}
                      onClick={(e) => {
                        opener.current = e.currentTarget;
                        start(c);
                      }}
                    >
                      Upgrade to {TIER_NAMES[c]}
                    </button>
                  ) : null}
                </div>
              )}
              <ul className="oa-tier-features">
                {TIER_FEATURES[c].map((t) => (
                  <li key={t}>
                    <span aria-hidden="true" className="oa-tier-check">
                      ✓
                    </span>
                    <span>{t}</span>
                  </li>
                ))}
              </ul>
            </article>
          );
        })}
      </div>
      {asking && upgrade && (
        <SeatStep
          tier={asking}
          initial={seatsDefault ?? 1}
          busy={busy}
          onCancel={() => setAsking(null)}
          onClosed={() => opener.current?.focus()}
          onContinue={(seats) => upgrade(asking, seats)}
        />
      )}
      <FeatureTable column={column} />
    </section>
  );
}
