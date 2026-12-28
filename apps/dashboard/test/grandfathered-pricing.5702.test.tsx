// #5702: Plan and billing with billing.grandfathered_pricing off and on: the
// verified rate, the offers on sale, and Checkout bound to the confirmed quote.

import type { Me, PlanView } from "@oa/shared";
import {
  createHandlers,
  PRICED_AI_CREDITS,
  PRICED_BILLING,
} from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getResponse, type HttpHandler, HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { HostedAiCreditsExhaustedCard } from "../src/ai/HostedAiBits";
import { ApiClientError } from "../src/api/client";
import { billingContext, errorCopy, readOnlyCopy } from "../src/api/errorCopy";
import { qk } from "../src/api/queries";
import { RedirectProvider } from "../src/auth/redirect";
import {
  planOffers,
  rateText,
  renewalText,
  reviewBody,
  reviewLead,
  trialText,
} from "../src/settings/pricing";
import {
  calls,
  installHarness,
  lastRedirect,
  mountHosted,
  server,
} from "./harness";

installHarness();
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

beforeEach(() => {
  // The fixtures are seen from late December 2026; timers stay real.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-23T12:00:00.000Z"));
  onTestFinished(() => {
    vi.useRealTimers();
  });
});

type Cohort = keyof typeof PRICED_BILLING;
const priced = (c: Cohort): PlanView => PRICED_BILLING[c];

/** The plan page on a cohort; `billing()` is read on every /me. */
function mountPlan(
  billing: PlanView | (() => PlanView),
  o: {
    on?: boolean;
    role?: "owner" | "member";
    path?: string;
    handlers?: HttpHandler[];
    credits?: typeof PRICED_AI_CREDITS;
  } = {},
) {
  const read = typeof billing === "function" ? billing : () => billing;
  const posts = calls("POST");
  const gets = calls("GET");
  mountHosted(
    o.path ?? "/settings/plan",
    { billing: read(), aiCredits: o.credits ?? PRICED_AI_CREDITS },
    (m: Me) => ({
      ...m,
      user: { ...m.user, role: o.role ?? "owner" },
      flags: {
        ...m.flags,
        "agents.hosted_ai": true,
        "billing.grandfathered_pricing": o.on ?? true,
      },
      instance: { ...m.instance, billing: read() },
    }),
    o.handlers ?? [ok("checkout"), ok("ai-credits/checkout")],
  );
  return {
    checkouts: () =>
      posts.filter((c) => c.path.endsWith("/checkout")).map((c) => c.body),
    forced: () =>
      gets.filter(
        (c) => c.path === "/api/v1/me" && c.search.get("refreshPlan") === "1",
      ).length,
  };
}
const ok = (path: string) =>
  http.post(`*/api/v1/billing/${path}`, () =>
    HttpResponse.json({ url: "https://checkout.stripe.com/c/pay/cs_test_1" }),
  );
const refuse = (path: string) =>
  http.post(`*/api/v1/billing/${path}`, () =>
    HttpResponse.json(
      { error: { code: "quote_mismatch", message: "This offer expired." } },
      { status: 409 },
    ),
  );
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const press = async (name: string | RegExp) =>
  fireEvent.click(await button(name));
const dialog = async () => within(await screen.findByRole("dialog"));

describe("flag off", () => {
  it("keeps the list-price page and a Checkout with no quote, whatever /me carries", async () => {
    const t = mountPlan(priced("price-trial"), { on: false });
    expect(await screen.findByTestId("plan-card-team")).toBeVisible();
    expect(screen.getByText("Free month")).toBeVisible();
    expect(screen.queryByText("Current offers")).toBeNull();
    expect(screen.queryByTestId("plan-reminder")).toBeNull();
    expect(await button("Buy 1,500 credits ($10)")).toBeVisible();
    await press("Pay $5/month");
    await waitFor(() =>
      expect(t.checkouts()).toEqual([{ tier: "solo", interval: "month" }]),
    );
    expect(t.forced()).toBe(0);
  });

  it("keeps the priced paused copy", () => {
    expect(readOnlyCopy("solo_unpaid", true)).toBe(
      "Your Solo plan is paused. Keep publishing for $5/month or $50/year.",
    );
  });
});

describe("flag on: what the page says", () => {
  it("a legacy rate, its renewal and its protection, with no list price near it", async () => {
    mountPlan(priced("price-legacy"));
    expect(
      await screen.findByText("$1/month, renews Jan 1, 2027"),
    ).toBeVisible();
    expect(screen.getAllByText("Legacy rate").length).toBeGreaterThan(0);
    expect(
      screen.getByText(
        "Renews Jan 1, 2027 at $1/month. Your rate is protected through Dec 31, 2027. We’ll notify you before it changes.",
      ),
    ).toBeVisible();
    // On Monthly, Solo shows their verified legacy rate ($1 a month), never $5/month.
    fireEvent.click(screen.getByRole("button", { name: "Monthly" }));
    expect(screen.queryByText("$5/month")).toBeNull();
    expect(screen.getByTestId("plan-card-solo")).toHaveTextContent(
      "$1 a month",
    );
    expect(screen.queryByText("$5 / mo")).toBeNull();
    expect(
      await screen.findByText("Solo includes 200 credits each month"),
    ).toBeVisible();
  });

  it("the advance notice names the next price; the reminder names none", async () => {
    mountPlan(priced("price-notice"));
    expect(
      await screen.findByText(
        "Your next renewal on Feb 1, 2027 will be $5/month. Your current rate applies through Jan 31, 2027.",
      ),
    ).toBeVisible();
    expect(screen.getByText("Transition ending")).toBeVisible();
    const reminder = screen.getByTestId("plan-reminder");
    expect(reminder).toHaveTextContent("Your legacy rate ends Jan 31, 2027.");
    expect(reminder.textContent).not.toContain("$");
  });

  it("an unverified rate is read once, then says so, and sells no plan until Try again finds it", async () => {
    let billing = priced("price-unavailable");
    const t = mountPlan(() => billing);
    const alertText = await screen.findByText(
      "We couldn’t verify your rate. Check billing or try again.",
    );
    expect(alertText.closest('[role="alert"]')).not.toBeNull();
    expect(t.forced()).toBe(1);
    expect(
      screen.getByText(
        "Plan changes are unavailable until we verify your rate.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /^Review (Solo|Team)/ }),
    ).toBeNull();
    expect(document.body.textContent).not.toMatch(/\$5\/month|\$50\/year/);
    billing = priced("price-legacy");
    await press("Try again");
    expect(
      await screen.findByText("$1/month, renews Jan 1, 2027"),
    ).toBeVisible();
    expect(await button("Review Solo $50/year")).toBeVisible();
    expect(t.forced()).toBe(2);
  });

  it("billing from before the pricing fields: no purchase button and no guessed price", async () => {
    const {
      subscriptionPrice: _,
      offers: __,
      ...older
    } = priced("price-trial");
    mountPlan(older);
    expect(
      await screen.findByText(
        "Billing isn't reachable right now. Try again in a minute.",
      ),
    ).toBeVisible();
    expect(screen.getByText("Free through Jan 14, 2027.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Review/ })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Choose an offer" }),
    ).toBeNull();
  });

  it("a paying Team changes in the portal: no Checkout row, its verified rate only", async () => {
    mountPlan(priced("price-team"));
    expect(
      await screen.findByText("$10/creator/month, renews Jan 1, 2027"),
    ).toBeVisible();
    expect(await button("Manage billing")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /^Review (Solo|Team)/ }),
    ).toBeNull();
  });

  it("the paused banner is price-free, and a member is told whom to ask", async () => {
    mountPlan(priced("price-paused"), { path: "/" });
    const banner = await screen.findByTestId("plan-banner");
    expect(banner).toHaveTextContent(
      "Solo is paused. This workspace is read-only.",
    );
    expect(banner.textContent).not.toContain("$");
    expect(
      within(banner).getByRole("link", { name: "View plan" }),
    ).toBeVisible();
  });

  it("a paused or lapsed plan promises no credits and no reset, and keeps its balance", async () => {
    const none = {
      ...PRICED_AI_CREDITS,
      includedCredits: 0,
      includedRemainingCredits: 0,
    };
    for (const c of ["price-paused", "price-team-lapsed"] as const) {
      mountPlan(priced(c), { credits: none });
      expect(await screen.findByText("No monthly allowance")).toBeVisible();
      expect(screen.queryByText(/Resets/)).toBeNull();
      expect(screen.queryByText("0 / 0 credits")).toBeNull();
      expect(
        screen.getByText("1,500 credits", {
          selector: "[data-ai-credits-prepaid]",
        }),
      ).toBeVisible();
      expect(
        screen.queryByText("Solo includes 200 credits each month"),
      ).toBeNull();
      expect(
        screen.queryAllByText("Restart Solo to get 200 credits each month."),
      ).toHaveLength(c === "price-paused" ? 1 : 0);
      cleanup();
    }
    mountPlan(priced("price-paused"), { credits: none, on: false });
    expect(await screen.findByText("0 / 0 credits")).toBeVisible();
    expect(screen.getByText(/Resets/)).toBeVisible();
  });

  it("a member's paused banner has no link", async () => {
    mountPlan(priced("price-paused"), { path: "/", role: "member" });
    const banner = await screen.findByTestId("plan-banner");
    expect(banner).toHaveTextContent(
      "Solo is paused. This workspace is read-only. Ask a workspace admin.",
    );
    expect(within(banner).queryByRole("link")).toBeNull();
  });
});

describe("flag on: Checkout is bound to the confirmed offer", () => {
  it("Review shows the amount and charges nothing until it is confirmed", async () => {
    const t = mountPlan(priced("price-legacy"));
    await press("Review Solo $50/year");
    const d = await dialog();
    expect(d.getByText("Solo · Yearly")).toBeVisible();
    expect(d.getByText("$50 billed yearly")).toBeVisible();
    expect(
      d.getByText(
        "Your current rate of $1/month ends when you switch. You can’t return to that legacy rate. Checkout shows the effective date and any adjustment.",
      ),
    ).toBeVisible();
    fireEvent.click(d.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(t.checkouts()).toEqual([]);
    await press("Review Solo $50/year");
    await press("Continue to checkout");
    await waitFor(() =>
      expect(t.checkouts()).toEqual([
        { tier: "solo", interval: "year", quote: "quote_solo_year" },
      ]),
    );
    await waitFor(() =>
      expect(lastRedirect).toHaveBeenCalledWith(
        "https://checkout.stripe.com/c/pay/cs_test_1",
      ),
    );
  });

  it("monthly Team shows the counted creators and never sends a count", async () => {
    const t = mountPlan(priced("price-team-trial"));
    await press("Monthly");
    await press("Review Team $10/creator/month");
    expect(
      (await dialog()).getByText("$30/month for 3 creators"),
    ).toBeVisible();
    await press("Continue to checkout");
    await waitFor(() =>
      expect(t.checkouts()).toEqual([
        { tier: "team", interval: "month", quote: "quote_team_month" },
      ]),
    );
  });

  it("yearly Team asks for a count, then confirms its total", async () => {
    const t = mountPlan(priced("price-legacy"));
    await press("Review Team $100/creator/year");
    const d = await dialog();
    const count = d.getByLabelText("Creators");
    fireEvent.change(count, { target: { value: "0" } });
    await press("Continue to checkout");
    expect(d.getByText("Enter a whole number from 1 to 10,000.")).toBeVisible();
    expect(t.checkouts()).toEqual([]);
    fireEvent.change(count, { target: { value: "3" } });
    expect(d.getByText("3 creators × $100 = $300 a year")).toBeVisible();
    expect(d.getByText("$300 billed yearly")).toBeVisible();
    await press("Continue to checkout");
    await waitFor(() =>
      expect(t.checkouts()).toEqual([
        { tier: "team", interval: "year", seats: 3, quote: "quote_team_year" },
      ]),
    );
  });

  it("a stale quote: Offer expired, /me read again, and only a fresh Review sends the new quote", async () => {
    const base = priced("price-legacy");
    let billing = base;
    let stale = true;
    const t = mountPlan(() => billing, {
      handlers: [
        http.post("*/api/v1/billing/checkout", () => {
          if (!stale)
            return HttpResponse.json({
              url: "https://checkout.stripe.com/c/pay/cs_test_2",
            });
          stale = false;
          const offers = base.offers as NonNullable<PlanView["offers"]>;
          billing = {
            ...base,
            offers: {
              ...offers,
              plans: offers.plans.map((p) =>
                p.tier === "solo"
                  ? { ...p, amountCents: 6000, quote: "fresh" }
                  : p,
              ),
            },
          };
          return HttpResponse.json(
            { error: { code: "quote_mismatch", message: "x" } },
            { status: 409 },
          );
        }),
      ],
    });
    await press("Review Solo $50/year");
    await press("Continue to checkout");
    expect(
      await screen.findByText(
        "No charge was made. Get a fresh quote and confirm it before continuing.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Continue to checkout" }),
    ).toBeNull();
    await press("Refresh offer");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(t.forced()).toBe(1);
    expect(t.checkouts()).toHaveLength(1);
    await press("Review Solo $60/year");
    expect((await dialog()).getByText("$60 billed yearly")).toBeVisible();
    await press("Continue to checkout");
    await waitFor(() =>
      expect(t.checkouts()[1]).toMatchObject({ quote: "fresh" }),
    );
  });

  it("an offer past its expiry is never sent", async () => {
    const t = mountPlan(priced("price-legacy"));
    await press("Review Solo $50/year");
    await dialog();
    vi.setSystemTime(new Date("2099-06-01T00:00:00.000Z"));
    await press("Continue to checkout");
    expect(await screen.findByText("Offer expired")).toBeVisible();
    expect(t.checkouts()).toEqual([]);
  });

  it("each AI pack sends its own quote; a stale one asks again", async () => {
    const t = mountPlan(priced("price-legacy"), {
      handlers: [refuse("ai-credits/checkout")],
    });
    await press("Review 4,000 credits $24 once");
    const d = await dialog();
    expect(d.getByText("4,000 credits · $24 once")).toBeVisible();
    expect(
      d.getByText("One-time purchase. Your subscription stays the same."),
    ).toBeVisible();
    await press("Continue to checkout");
    expect(await screen.findByText("Offer expired")).toBeVisible();
    expect(t.checkouts()).toEqual([{ packUsd: 24, quote: "quote_24" }]);
  });
});

describe("no Checkout without a quote", () => {
  const without = (packs: number[]): PlanView => {
    const b = priced("price-legacy");
    const offers = b.offers as NonNullable<PlanView["offers"]>;
    return {
      ...b,
      offers: {
        ...offers,
        packs: offers.packs.filter((p) => packs.includes(p.packUsd)),
      },
    };
  };
  /** The out-of-credits card, over a /me that is already loaded. */
  function mountCard(
    billing: PlanView,
    o: { on?: boolean; compact?: boolean; canUpgrade?: boolean } = {},
  ) {
    const client = new QueryClient();
    client.setQueryData(qk.me, {
      flags: { "billing.grandfathered_pricing": o.on ?? true },
      instance: { billing },
    });
    const posts = calls("POST");
    server.use(ok("ai-credits/checkout"));
    render(
      <QueryClientProvider client={client}>
        <RedirectProvider value={vi.fn()}>
          <HostedAiCreditsExhaustedCard
            hosted
            canTopUp
            canUpgrade={o.canUpgrade ?? true}
            compact={o.compact}
          />
        </RedirectProvider>
      </QueryClientProvider>,
    );
    return {
      buys: () =>
        screen
          .queryAllByRole("button", { name: /^Buy/ })
          .map((b) => b.textContent),
      sent: () => posts.map((c) => c.body),
    };
  }

  it("the out-of-credits card sells only the packs on offer, each with its quote", async () => {
    const t = mountCard(without([24]));
    expect(t.buys()).toEqual(["Buy 4,000 credits ($24)"]);
    await press("Buy 4,000 credits ($24)");
    await waitFor(() =>
      expect(t.sent()).toEqual([{ packUsd: 24, quote: "quote_24" }]),
    );
  });

  it("with no offer it has no Buy button and points at Plan and billing", () => {
    const { offers: _, ...absent } = priced("price-legacy");
    for (const b of [absent as PlanView, without([])])
      for (const compact of [false, true]) {
        const t = mountCard(b, { compact });
        expect(t.buys()).toEqual([]);
        expect(screen.queryByText(/Buy a credit pack/)).toBeNull();
        expect(
          screen.getByRole("link", { name: "Plan and billing" }),
        ).toHaveAttribute("href", "/settings/plan");
        cleanup();
      }
  });

  it("flag off: the card keeps both list packs and sends no quote", async () => {
    const t = mountCard(priced("price-legacy"), { on: false });
    expect(t.buys()).toEqual([
      "Buy 1,500 credits ($10)",
      "Buy 4,000 credits ($24)",
    ]);
    await press("Buy 1,500 credits ($10)");
    await waitFor(() => expect(t.sent()).toEqual([{ packUsd: 10 }]));
  });

  it("a page from before the flag: the refusal swaps in the current offers", async () => {
    for (const [name, path] of [
      ["Pay $5/month", "checkout"],
      ["Buy 1,500 credits ($10)", "ai-credits/checkout"],
    ] as const) {
      let on = false;
      const posts = calls("POST");
      mountHosted(
        "/settings/plan",
        { billing: priced("price-trial"), aiCredits: PRICED_AI_CREDITS },
        (m: Me) => ({
          ...m,
          user: { ...m.user, role: "owner" },
          flags: {
            ...m.flags,
            "agents.hosted_ai": true,
            "billing.grandfathered_pricing": on,
          },
          instance: { ...m.instance, billing: priced("price-trial") },
        }),
        [
          http.post(`*/api/v1/billing/${path}`, () => {
            on = true;
            return HttpResponse.json(
              { error: { code: "quote_mismatch", message: "x" } },
              { status: 409 },
            );
          }),
        ],
      );
      await press(name);
      expect(await button("Review Solo $50/year")).toBeVisible();
      await press("Monthly");
      expect(await button("Review Solo $5/month")).toBeVisible();
      expect(posts).toHaveLength(1);
      cleanup();
    }
  });
});

describe("the mock server", () => {
  it("answers as the server does: no pricing with the flag off", async () => {
    const read = async (flags: Record<string, boolean>) => {
      const res = await getResponse(
        createHandlers({ flags, hosted: { billing: priced("price-legacy") } }),
        new Request("http://localhost/api/v1/me", {
          headers: { cookie: "oa_session=test" },
        }),
      );
      return ((await (res as Response).json()) as Me).instance.billing;
    };
    expect(await read({})).not.toHaveProperty("offers");
    expect(
      await read({ "billing.grandfathered_pricing": true }),
    ).toHaveProperty("offers");
  });

  it("refuses a Checkout with no quote only with the flag on", async () => {
    const buy = async (on: boolean) =>
      (
        (await getResponse(
          createHandlers({
            flags: { "billing.grandfathered_pricing": on },
            hosted: { billing: priced("price-legacy") },
          }),
          new Request("http://localhost/api/v1/billing/checkout", {
            method: "POST",
            headers: {
              cookie: "oa_session=test",
              "content-type": "application/json",
              "X-OA-Request": "1",
            },
            body: JSON.stringify({ tier: "solo", interval: "year" }),
          }),
        )) as Response
      ).status;
    expect(await buy(true)).toBe(409);
    expect(await buy(false)).toBe(200);
  });
});

describe("pricing text", () => {
  const legacy = priced("price-legacy");
  const price = {
    ...(legacy.subscriptionPrice as NonNullable<PlanView["subscriptionPrice"]>),
    amountCents: 100,
  };

  it("names units, odd amounts and intervals", () => {
    expect(rateText({ ...price, amountCents: 833 })).toBe("$8.33/month");
    expect(rateText({ ...price, basis: "per_member" })).toBe("$1/member/month");
    expect(rateText({ ...price, intervalCount: 3 })).toBe("$1 every 3 months");
  });

  it("promises no end date billing did not send", () => {
    expect(
      renewalText({
        ...legacy,
        subscriptionPrice: { ...price, transitionEndsAt: null },
      }),
    ).toBe(
      "Renews Jan 1, 2027 at $1/month. We’ll notify you before it changes.",
    );
    expect(
      renewalText({
        ...legacy,
        subscriptionPrice: { ...price, currentPeriodEnd: null },
      }),
    ).not.toContain("Renews");
  });

  it("a contract has no unit price, so nothing is shown or sold against it", () => {
    const b: PlanView = {
      ...legacy,
      subscriptionPrice: { ...price, basis: "contract", amountCents: null },
    };
    expect(renewalText(b)).toBe("");
    expect(planOffers(b)).toEqual([]);
  });

  it("each cohort's review says what confirming does", () => {
    const body = (c: Cohort) => {
      const b = priced(c);
      const [first] = planOffers(b);
      if (!first) throw new Error(`no offer for ${c}`);
      return reviewBody(b, first);
    };
    expect(body("price-trial")).toBe(
      "First charge Jan 15, 2027. You keep all remaining free days.",
    );
    expect(body("price-paused")).toBe(
      "Your subscription restarts at checkout.",
    );
    expect(body("price-current")).toBe(
      "Checkout shows the effective date and any adjustment.",
    );
  });

  it("an uncommitted trial says when the first payment is due, and never guesses", () => {
    const b = priced("price-trial");
    const at = (firstChargeAt: string | null | undefined) =>
      planOffers(b)
        .filter((o) => o.tier === "solo")
        .map((o) => ({ ...o, firstChargeAt }));
    const free =
      "Free through Jan 14, 2027. Choose $5/month or $50/year at checkout to continue.";
    const due = "Your first payment is due at checkout.";
    const text = (when: string | null | undefined) => {
      const offers = at(when);
      return [trialText(b, offers), ...offers.map((o) => reviewBody(b, o))];
    };
    const later =
      "First charge Jan 15, 2027. You keep all remaining free days.";
    expect(text(b.soloTrialEndsAt)).toEqual([
      `${free} Your free days stay intact.`,
      later,
      later,
    ]);
    expect(text(null)).toEqual([`${free} ${due}`, due, due]);
    const unknown = "Checkout shows the effective date and any adjustment.";
    expect(text(undefined)).toEqual([free, unknown, unknown]);
    // Only every offer charging now is said on the card.
    const mixed = [at(null)[0], at(b.soloTrialEndsAt)[1]].flatMap((o) =>
      o ? [o] : [],
    );
    expect(trialText(b, mixed)).toBe(free);
  });

  it("per-member Team totals the typed yearly count, never a monthly guess", () => {
    const team = (interval: "month" | "year") => {
      const o = planOffers(legacy).find(
        (x) => x.tier === "team" && x.interval === interval,
      );
      if (!o) throw new Error("no team offer");
      return { ...o, basis: "per_member" as const };
    };
    expect(reviewLead(team("year"), 3)).toBe("Team · 3 × $100 = $300/year");
    expect(reviewLead(team("month"), 3)).toBe("Team · $10/member/month");
  });

  it("one creator is singular", () => {
    const [team] = planOffers(legacy).filter((o) => o.tier === "team");
    if (!team) throw new Error("no team offer");
    expect(reviewLead(team, 1)).toBe("Team · $10/month for 1 creator");
  });

  it("refusal copy names no price, and the flag reaches it through /me", () => {
    const me = {
      user: { role: "owner" },
      auth: { cap: null },
      flags: { "billing.grandfathered_pricing": true },
      instance: { billing: priced("price-paused") },
    } as unknown as Me;
    const e = new ApiClientError("plan_read_only", "x", 403, {
      tier: "solo",
      reason: "solo_unpaid",
    });
    expect(errorCopy(e, "", billingContext(me))).toBe(
      "Solo is paused. This workspace is read-only.",
    );
  });
});
