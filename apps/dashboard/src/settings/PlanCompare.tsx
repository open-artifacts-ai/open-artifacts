// #2007, Design's pricing A (Settings version): a Monthly/Yearly toggle, three
// plan cards, then the grouped comparison table with Team tinted. The current
// plan's card says so; higher plans offer the existing upgrade; lower plans
// have no button. Yearly Team and Business prices are proposed until the user
// confirms them and Billing makes them: until then they show monthly prices.

import { formatCents, PLAN_PRICES, planPriceDisplay } from "@oa/shared";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@oa/ui/shadcn";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { businessContactHref } from "./businessContact";
import { DIALOG, DIALOG_TITLE, OUTLINE, TOUCH } from "./OfferReview";
import { muted } from "./ui";

export type Column = "solo" | "team" | "business";
export type Interval = "month" | "year";

const SEATS_MAX = 10_000;

const ORDER: readonly Column[] = ["solo", "team", "business"];
const NAMES: Record<Column, string> = {
  solo: "Solo",
  team: "Team",
  business: "Business",
};
const WHO: Record<Column, string> = {
  solo: "You and your agents",
  team: "Invite your team",
  business: "Controls for your company",
};
/**
 * A card's price from the shared table (#2237). Yearly leads with the monthly
 * figure and says what is billed; monthly points at the yearly price when
 * there is one. Team and Business have no yearly price until billing reports them.
 */
const cardPrice = (
  c: Column,
  interval: Interval,
  yearlyOn: boolean,
): { amount: string; unit: string; lines: string[] } => {
  const yearly = interval === "year" && (c === "solo" || yearlyOn);
  const d = planPriceDisplay(c, yearly ? "year" : "month");
  if (yearly)
    return {
      amount: d.big,
      unit: d.unit,
      lines: [d.sub ?? "", "2 months free"],
    };
  const hasYearly = c === "solo" || yearlyOn;
  return {
    amount: d.big,
    unit: d.unit,
    lines: [
      hasYearly
        ? `or ${formatCents(PLAN_PRICES[c].year)}${c === "solo" ? "" : " per creator"} a year`
        : "Billed monthly",
    ],
  };
};
const POINTS: Record<Column, string[]> = {
  solo: [
    "Artifacts, versions and restore",
    "Comments, asks and live artifacts",
    "Share with anyone",
    "200 AI credits / mo",
    "Standard GDPR DPA and $0-overage cap",
  ],
  team: [
    "Everything in Solo",
    "Invite people; viewers are free",
    "Shared folders and company login",
    "Audit log (30 days)",
    "400 AI credits / creator / mo",
    "Standard GDPR DPA and $0-overage cap",
  ],
  business: [
    "Everything in Team",
    "Google group sync",
    "Audit log (400 days)",
    "Custom domain (coming)",
    "1,000 AI credits / creator / mo",
    "Standard GDPR DPA and $0-overage cap",
  ],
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
        row: "Comments, @-mentions and asks",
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
      { row: "Custom domain (coming)", on: ["business"] },
    ],
  },
];
/** Team is the plan for most teams: its card is marked and its column tinted. */
const TINT = "bg-[var(--oa-accent-soft)]";

/**
 * Wraps a shadcn Table: a right-edge fade shows only while the table's scroll
 * box overflows and isn't scrolled to the end, so it says "more this way" and
 * never dims the last column once it is in view.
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
    // A content-width change (a font swap) resizes the table, not the box.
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
          className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-[var(--oa-bg)] to-transparent"
        />
      )}
    </div>
  );
}

function Toggle({
  value,
  onChange,
  yearly,
}: {
  value: Interval;
  onChange: (v: Interval) => void;
  yearly: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
      <fieldset className="m-0 inline-flex rounded-full border border-[var(--oa-border)] p-[2px]">
        <legend className="sr-only">Billing period</legend>
        {(["month", "year"] as const).map((v) => (
          <button
            key={v}
            type="button"
            aria-pressed={value === v}
            onClick={() => onChange(v)}
            className="cursor-pointer rounded-full border-0 bg-transparent px-[var(--oa-space-3)] py-[4px] text-[length:var(--oa-text-sm)] font-medium text-muted-foreground aria-pressed:bg-foreground aria-pressed:text-background"
          >
            {v === "month" ? "Monthly" : "Yearly"}
          </button>
        ))}
      </fieldset>
      <span className="text-[length:var(--oa-text-sm)] font-medium text-[var(--oa-success)]">
        {yearly ? "2 months free" : "2 months free on Solo"}
      </span>
    </div>
  );
}

const parseSeats = (raw: string): number | null => {
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= SEATS_MAX ? n : null;
};

/** The yearly seat count: yearly Team and Business bill a fixed number of creators. */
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
  /**
   * #5702: the offer being bought ("Team · $100/creator/year"). Its total is
   * confirmed in the review that follows, so this step names no list price.
   */
  offer?: string;
  initial: number;
  busy: boolean;
  onCancel: () => void;
  /** After the dialog closes: put focus back on the button that opened it. */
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
      {/* Phones: pinned near the top so the field stays above the keyboard. */}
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
              <DialogTitle>How many creators on {NAMES[tier]}?</DialogTitle>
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

/** The feature comparison and the per-creator billing note. It names no price. */
export function FeatureTable({ column }: { column: Column }) {
  return (
    <>
      <ScrollFade>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>
                <span className="sr-only">Feature</span>
              </TableHead>
              {ORDER.map((c) => (
                <TableHead
                  key={c}
                  aria-current={c === column ? "true" : undefined}
                  className={`text-center ${c === "team" ? TINT : ""}`}
                >
                  {NAMES[c]}
                  {c === column && (
                    <span className="sr-only"> (your plan)</span>
                  )}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {GROUPS.map((g) => (
              <Fragment key={g.title}>
                <TableRow>
                  <TableHead
                    scope="colgroup"
                    colSpan={4}
                    className="pt-[var(--oa-space-4)] text-[length:var(--oa-text-xs)] font-semibold text-muted-foreground"
                  >
                    {g.title}
                  </TableHead>
                </TableRow>
                {g.rows.map((r) => (
                  <TableRow key={r.row}>
                    <TableHead
                      scope="row"
                      className="font-normal whitespace-normal"
                    >
                      {r.row}
                    </TableHead>
                    {ORDER.map((c) => {
                      const text = r.cells?.[c];
                      return (
                        <TableCell
                          key={c}
                          className={`whitespace-normal text-center ${c === "team" ? TINT : ""}`}
                        >
                          {text ? (
                            <span className="font-medium text-[var(--oa-success)] tabular-nums">
                              {text}
                            </span>
                          ) : r.on?.includes(c) ? (
                            <>
                              <span
                                aria-hidden="true"
                                className="text-[var(--oa-success)]"
                              >
                                ✓
                              </span>
                              <span className="sr-only">Included</span>
                            </>
                          ) : (
                            <>
                              <span
                                aria-hidden="true"
                                className="text-muted-foreground"
                              >
                                —
                              </span>
                              <span className="sr-only">Not included</span>
                            </>
                          )}
                        </TableCell>
                      );
                    })}
                  </TableRow>
                ))}
              </Fragment>
            ))}
          </TableBody>
        </Table>
      </ScrollFade>
      <p className={`m-0 ${muted}`}>
        Team and Business bill per creator: people who publish or edit live data
        in a month. Viewers are free.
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
  /**
   * Set when an upgrade goes to Checkout: with yearly Team or Business on, it
   * first asks how many creators, starting from this count. Absent (the portal
   * path) never asks.
   */
  seatsDefault?: number;
  /** Billing says yearly Team and Business prices exist (billing.yearlyTeamBusiness); off: Solo only. */
  yearly?: boolean;
}) {
  const [interval, setInterval] = useState<Interval>("year");
  const [asking, setAsking] = useState<"team" | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  // A plan change (a billing refetch made this Team) or a lost buy path ends the
  // step; reopening starts again from the default.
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
    // Monthly sends the tier alone: the server adds the creator count.
    upgrade?.(c);
  };
  // Buttons rank from what is paid for: a trial has paid for nothing yet.
  const rank = trial ? 0 : ORDER.indexOf(column);
  return (
    <section
      aria-label="Compare plans"
      className="grid min-w-0 gap-[var(--oa-space-4)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-[var(--oa-space-2)]">
        <p className={`m-0 ${muted}`}>
          Viewers and sharing are free on every plan.
        </p>
        <Toggle
          value={interval}
          onChange={(v) => {
            setInterval(v);
            setAsking(null);
          }}
          yearly={yearlyOn}
        />
      </div>
      <div className="grid gap-[var(--oa-space-3)] md:grid-cols-3">
        {ORDER.map((c, i) => {
          // Team and Business have no yearly price checkout can charge yet: monthly under both.
          const p = cardPrice(c, interval, yearlyOn);
          const current = c === column;
          return (
            <section
              key={c}
              aria-labelledby={`plan-${c}`}
              aria-current={current ? "true" : undefined}
              data-testid={`plan-card-${c}`}
              className={`flex min-w-0 flex-col gap-[var(--oa-space-3)] rounded-[var(--oa-radius-md)] border p-[var(--oa-space-4)] ${
                c === "team"
                  ? "border-[var(--oa-accent)]"
                  : "border-[var(--oa-border)]"
              } bg-card`}
            >
              {/* One min-height: Team's chips would otherwise push its price lower. */}
              <div className="flex min-h-7 flex-wrap items-center gap-[var(--oa-space-2)]">
                <h3
                  id={`plan-${c}`}
                  className="m-0 text-[length:var(--oa-text-lg)] font-semibold"
                >
                  {NAMES[c]}
                </h3>
                {trial && current && (
                  <Badge variant="outline">Your trial</Badge>
                )}
                {c === "team" && (
                  <Badge
                    variant="outline"
                    className={`${TINT} text-[var(--oa-accent-fg)]`}
                  >
                    For most teams
                  </Badge>
                )}
              </div>
              <p className={`m-0 ${muted}`}>{WHO[c]}</p>
              <div>
                <p className="m-0">
                  <b className="text-[length:var(--oa-text-xl)] tabular-nums">
                    {p.amount}
                  </b>{" "}
                  <span className={muted}>{p.unit}</span>
                </p>
                {p.lines.map((l) => (
                  <p key={l} className={`m-0 ${muted}`}>
                    {l}
                  </p>
                ))}
              </div>
              {upgrade &&
                (current && !trial ? (
                  <Button variant="outline" size="sm" disabled>
                    Current plan
                  </Button>
                ) : i > rank && c === "business" ? (
                  // #2404: Business has no checkout; it is by contact only.
                  <Button variant="outline" size="sm" asChild>
                    <a href={contactHref}>Contact us</a>
                  </Button>
                ) : i > rank && c === "team" ? (
                  <Button
                    variant="default"
                    size="sm"
                    disabled={busy}
                    onClick={(e) => {
                      opener.current = e.currentTarget;
                      start(c);
                    }}
                  >
                    Upgrade to {NAMES[c]}
                  </Button>
                ) : null)}
              <ul className="m-0 grid list-none gap-[var(--oa-space-1)] p-0 text-[length:var(--oa-text-sm)]">
                {POINTS[c].map((t) => (
                  <li key={t} className="flex gap-[var(--oa-space-2)]">
                    <span
                      aria-hidden="true"
                      className="text-[var(--oa-success)]"
                    >
                      ✓
                    </span>
                    {t}
                  </li>
                ))}
              </ul>
            </section>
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
