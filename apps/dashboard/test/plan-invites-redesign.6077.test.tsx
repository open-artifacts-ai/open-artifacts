// #6077: Unified Settings -> Plan & Invites redesign (DoR JdYjVtvwyDxKe9Ms v2)
// and removal of the redundant "← Workspace" Settings header button.

import {
  GRANDFATHERED_PRICING_FLAG,
  HOSTED_AI_FLAG,
  type Me,
  type PlanView,
  REFERRAL_INVITES_FLAG,
} from "@oa/shared";
import {
  PRICED_AI_CREDITS,
  PRICED_BILLING,
  REFERRALS_PARTIAL,
} from "@oa/shared/mocks";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type HttpHandler, HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calls, installHarness, lastRedirect, mountHosted } from "./harness";

installHarness();
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-23T12:00:00.000Z"));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mountRedesigned(
  billing: PlanView,
  opts: {
    invites?: boolean;
    ai?: boolean;
    memberCredits?: boolean;
    role?: Me["user"]["role"];
    handlers?: HttpHandler[];
  } = {},
) {
  return mountHosted(
    "/settings/plan",
    {
      billing,
      aiCredits: PRICED_AI_CREDITS,
      referrals: opts.invites ? REFERRALS_PARTIAL : undefined,
    },
    (m: Me) => ({
      ...m,
      user: { ...m.user, role: opts.role ?? "owner" },
      flags: {
        ...m.flags,
        [GRANDFATHERED_PRICING_FLAG]: true,
        [HOSTED_AI_FLAG]: opts.ai ?? true,
        ...(opts.memberCredits ? { "ai.member_credits": true } : {}),
        [REFERRAL_INVITES_FLAG]: opts.invites ?? true,
      },
      instance: { ...m.instance, billing },
    }),
    opts.handlers,
  );
}

describe("Settings header ← Workspace removal (#6077, Leo directive t3CHTGisSyxtn5Ai)", () => {
  it("omits the ← Workspace button on hosted Settings", async () => {
    mountRedesigned(PRICED_BILLING["price-legacy"]);
    await screen.findByRole("heading", { name: "Settings" });
    expect(screen.queryByRole("button", { name: "← Workspace" })).toBeNull();
  });

  it("omits the ← Workspace button on self-hosted Settings", async () => {
    mountHosted("/settings/profile", { selfHosted: true });
    await screen.findByRole("heading", { name: "Settings" });
    expect(screen.queryByRole("button", { name: "← Workspace" })).toBeNull();
  });
});

describe("Settings -> Plan & Invites unified hierarchy (#6077)", () => {
  it("renders Current plan, AI credits, Plans (Monthly/Yearly 2 months free), Invites & referrals, and Leaving footer in order with zero em dashes or Stripe vendor copy", async () => {
    mountRedesigned(PRICED_BILLING["price-legacy"]);
    const planCard = await screen.findByRole("heading", {
      name: "Current plan",
    });
    const aiCard = screen.getByRole("heading", { name: "AI credits" });
    const plansHeading = screen.getByRole("heading", { name: "Plans" });
    const invitesHeading = await screen.findByRole("heading", {
      name: "Invites & referrals",
    });
    const leavingHeading = screen.getByRole("heading", {
      name: "Leaving? Here's how.",
    });

    const follows = (a: HTMLElement, b: HTMLElement) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(planCard, aiCard)).toBe(true);
    expect(follows(aiCard, plansHeading)).toBe(true);
    expect(follows(plansHeading, invitesHeading)).toBe(true);
    expect(follows(invitesHeading, leavingHeading)).toBe(true);

    // Monthly / Yearly toggle with "2 months free"
    const yearlyBtn = screen.getByRole("button", {
      name: /Yearly\s+2 months free/,
    });
    const monthlyBtn = screen.getByRole("button", { name: "Monthly" });
    expect(yearlyBtn).toHaveAttribute("aria-pressed", "true");
    expect(monthlyBtn).toHaveAttribute("aria-pressed", "false");

    // Legacy rate badge preserved in Current plan and Solo card
    expect(screen.getAllByText("Legacy rate").length).toBeGreaterThanOrEqual(2);

    // Collapsible feature comparison starts collapsed and opens on click
    const cmpBtn = screen.getByRole("button", {
      name: /Show full feature comparison/,
    });
    expect(cmpBtn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("table", { name: /Compare/i })).toBeNull();
    fireEvent.click(cmpBtn);
    expect(cmpBtn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Hide feature comparison")).toBeVisible();

    // Zero em dashes and zero vendor names ("Stripe", "DeepSeek") in user-facing copy
    const mainText = document.body.textContent ?? "";
    expect(mainText).not.toContain("—");
    expect(mainText).not.toMatch(/\b(Stripe|DeepSeek)\b/i);
  });

  it("switches Monthly / Yearly on Legacy Solo cleanly: Monthly shows verified $1 rate as Current plan, Yearly offers quote-verified Switch to Yearly", async () => {
    mountRedesigned(PRICED_BILLING["price-legacy"], { invites: false });
    const soloCard = await screen.findByTestId("plan-card-solo");
    // Yearly (default): Solo shows live $50/year offer + Switch to Yearly button
    expect(soloCard).toHaveTextContent("$4.16 a month");
    expect(soloCard).toHaveTextContent(
      "Currently $1/month (Legacy rate) · $50 billed yearly",
    );
    expect(
      within(soloCard).getByRole("button", { name: "Review Solo $50/year" }),
    ).toHaveTextContent("Switch to Yearly");

    // Toggle to Monthly: Solo shows verified $1/month rate and Current plan (disabled), never $5/month
    fireEvent.click(screen.getByRole("button", { name: "Monthly" }));
    expect(soloCard).toHaveTextContent("$1 a month");
    expect(soloCard).toHaveTextContent("Legacy rate · Same 200 credits/month");
    expect(
      within(soloCard).getByRole("button", { name: "Current plan" }),
    ).toBeDisabled();
    expect(soloCard.textContent).not.toContain("$5");
  });

  it("renders unavailable / unverified fallback with zero list prices and disabled Solo/Team CTAs, while Business keeps Contact us", async () => {
    mountRedesigned(PRICED_BILLING["price-unavailable"], { invites: false });
    await screen.findByText(
      "We couldn’t verify your rate. Check billing or try again.",
    );
    expect(
      screen.getByText(
        "Credit balance and top-up offers could not be verified right now. Purchase buttons are hidden until billing responds.",
      ),
    ).toBeVisible();
    const soloCard = screen.getByTestId("plan-card-solo");
    const teamCard = screen.getByTestId("plan-card-team");
    const bizCard = screen.getByTestId("plan-card-business");
    expect(soloCard).toHaveTextContent("Rate unavailable");
    expect(teamCard).toHaveTextContent("Rate unavailable");
    expect(bizCard).toHaveTextContent("Rate unavailable");
    expect(
      within(soloCard).getByRole("button", { name: "Unavailable" }),
    ).toBeDisabled();
    expect(
      within(teamCard).getByRole("button", { name: "Unavailable" }),
    ).toBeDisabled();
    expect(
      within(bizCard).getByRole("link", { name: "Contact us" }),
    ).toBeVisible();
    // Never advertise unverified "2 months free" savings when unavailable.
    expect(screen.queryByText("2 months free")).toBeNull();
  });

  it("never sends concurrent checkout POSTs across dialog/page remounts and ignores stale responses or rejections", async () => {
    const resolvers: Array<(res: Response) => void> = [];
    const posts = calls("POST");
    const checkoutHandler = http.post(
      "*/api/v1/billing/checkout",
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    // 1. Hold the first checkout POST and verify local controls lock.
    mountRedesigned(PRICED_BILLING["price-legacy"], {
      invites: false,
      handlers: [checkoutHandler],
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Review Team $100/creator/year",
      }),
    );
    const dialog1 = await screen.findByRole("dialog");
    const submitBtn1 = within(dialog1).getByRole("button", {
      name: "Continue to checkout",
    });
    const cancelBtn1 = within(dialog1).getByRole("button", { name: "Cancel" });
    const seatsInput1 = within(dialog1).getByLabelText("Creators");

    fireEvent.click(submitBtn1);
    await waitFor(() => {
      expect(submitBtn1).toBeDisabled();
      expect(cancelBtn1).toBeDisabled();
      expect(seatsInput1).toBeDisabled();
    });
    fireEvent.keyDown(dialog1, { key: "Escape" });
    fireEvent.click(cancelBtn1);
    fireEvent.click(submitBtn1);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(
      posts.filter((p) => p.path.endsWith("/billing/checkout")),
    ).toHaveLength(1);

    // 2. Unmount while checkout #1 is still in flight, then remount a fresh PricedPlan
    // and open a fresh review dialog: shared in-flight guard must keep submit disabled.
    cleanup();
    mountRedesigned(PRICED_BILLING["price-legacy"], {
      invites: false,
      handlers: [checkoutHandler],
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Review Solo $50/year",
      }),
    );
    const dialog2 = await screen.findByRole("dialog");
    const submitBtn2 = within(dialog2).getByRole("button", {
      name: "Continue to checkout",
    });
    expect(submitBtn2).toBeDisabled();
    fireEvent.click(submitBtn2);
    expect(
      posts.filter((p) => p.path.endsWith("/billing/checkout")),
    ).toHaveLength(1);

    // 3. Resolve the stale checkout #1: it must NOT redirect or dismiss dialog #2,
    // and dialog #2 must re-enable submit cleanly afterward.
    resolvers[0](
      HttpResponse.json({ url: "https://checkout.stripe.com/c/pay/cs_stale" }),
    );
    await waitFor(() => expect(submitBtn2).toBeEnabled());
    expect(lastRedirect).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // 4. Start checkout #2, unmount, remount a fresh PricedPlan, and reject stale #2
    // with quote_mismatch: dialog #3 must NOT flip to "Offer expired" or dismiss,
    // and must re-enable submit cleanly and succeed on its own submission.
    fireEvent.click(submitBtn2);
    await waitFor(() => expect(submitBtn2).toBeDisabled());
    expect(
      posts.filter((p) => p.path.endsWith("/billing/checkout")),
    ).toHaveLength(2);

    cleanup();
    mountRedesigned(PRICED_BILLING["price-legacy"], {
      invites: false,
      handlers: [checkoutHandler],
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Review Solo $50/year",
      }),
    );
    const dialog3 = await screen.findByRole("dialog");
    const submitBtn3 = within(dialog3).getByRole("button", {
      name: "Continue to checkout",
    });
    expect(submitBtn3).toBeDisabled();

    resolvers[1](
      HttpResponse.json(
        { error: { code: "quote_mismatch", message: "Offer expired" } },
        { status: 409 },
      ),
    );
    await waitFor(() => expect(submitBtn3).toBeEnabled());
    expect(within(dialog3).queryByText("Offer expired")).toBeNull();
    expect(lastRedirect).not.toHaveBeenCalled();

    fireEvent.click(submitBtn3);
    await waitFor(() => expect(resolvers).toHaveLength(3));
    resolvers[2](
      HttpResponse.json({ url: "https://checkout.stripe.com/c/pay/cs_fresh" }),
    );
    await waitFor(() =>
      expect(lastRedirect).toHaveBeenCalledWith(
        "https://checkout.stripe.com/c/pay/cs_fresh",
      ),
    );
    expect(
      posts.filter((p) => p.path.endsWith("/billing/checkout")),
    ).toHaveLength(3);
  });

  it("treats active Business with subscriptionPrice: null as unverified and never shows $250 list pricing", async () => {
    const bizUnverified: PlanView = {
      ...PRICED_BILLING["price-team"],
      tier: "business",
      subscriptionPrice: null,
    };
    mountRedesigned(bizUnverified, { invites: false });
    await screen.findByText(
      "We couldn’t verify your rate. Check billing or try again.",
    );
    const bizCard = screen.getByTestId("plan-card-business");
    expect(bizCard).toHaveTextContent("Rate unavailable");
    expect(bizCard.textContent).not.toMatch(/\$250|\$25|\$20\.83/);
    expect(
      within(bizCard).getByRole("link", { name: "Contact us" }),
    ).toBeVisible();
    expect(screen.queryByText("2 months free")).toBeNull();
  });

  it("emits one coherent renewal statement on price-notice transition accounts without conflicting renewal dates", async () => {
    mountRedesigned(PRICED_BILLING["price-notice"], { invites: false });
    expect(
      await screen.findByText(
        "Your next renewal on Feb 1, 2027 will be $5/month. Your current rate applies through Jan 31, 2027.",
      ),
    ).toBeVisible();
    const planCard = document
      .getElementById("plan-card")
      ?.closest("section") as HTMLElement;
    expect(planCard.textContent).toContain("$1/month");
    expect(planCard.textContent).not.toContain("renews Jan 1, 2027");
  });

  it("keeps monthly Team per-creator/per-member unit pricing without inventing a 1-creator count when creatorsThisMonth is unknown", async () => {
    const base = PRICED_BILLING["price-team-trial"];
    const { creatorsThisMonth: _, ...unknownCreators } = base;
    mountRedesigned(unknownCreators, { invites: false });
    fireEvent.click(await screen.findByRole("button", { name: "Monthly" }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Review Team $10/creator/month",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("$10/creator/month");
    expect(dialog.textContent).not.toContain("currently 1 creator");
    expect(dialog.textContent).not.toContain("$10 billed monthly");
    expect(dialog.textContent).toContain(
      "Monthly Team bills per server-counted creator each month.",
    );
    cleanup();

    const perMemberBilling: PlanView = {
      ...unknownCreators,
      offers: {
        ...(base.offers as NonNullable<PlanView["offers"]>),
        plans: (base.offers?.plans ?? []).map((p) =>
          p.tier === "team" && p.interval === "month"
            ? { ...p, basis: "per_member" as const }
            : p,
        ),
      },
    };
    mountRedesigned(perMemberBilling, { invites: false });
    fireEvent.click(await screen.findByRole("button", { name: "Monthly" }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Review Team $10/member/month",
      }),
    );
    const memberDialog = await screen.findByRole("dialog");
    expect(memberDialog.textContent).toContain("$10/member/month");
    expect(memberDialog.textContent).not.toContain("$10 billed monthly");
  });

  it("gates the top-card Upgrade to Team shortcut on live non-expired exact-interval offers", async () => {
    const base = PRICED_BILLING["price-team-trial"];
    // Expired offers: top-card shortcut must NOT appear while grid shows Unavailable.
    const expiredTrial: PlanView = {
      ...base,
      offers: {
        ...(base.offers as NonNullable<PlanView["offers"]>),
        expiresAt: "2020-01-01T00:00:00.000Z",
      },
    };
    mountRedesigned(expiredTrial, { invites: false });
    await screen.findByTestId("plan-card-team");
    const planCard = document
      .getElementById("plan-card")
      ?.closest("section") as HTMLElement;
    expect(
      within(planCard).queryByRole("button", { name: "Upgrade to Team" }),
    ).toBeNull();
    expect(
      within(screen.getByTestId("plan-card-team")).getByRole("button", {
        name: "Unavailable",
      }),
    ).toBeDisabled();
    cleanup();

    // Only monthly Team offer exists: Yearly view must NOT fall back to monthly on the top shortcut
    // and must NOT advertise "2 months free" when no live yearly offer is eligible.
    const monthlyOnlyTrial: PlanView = {
      ...base,
      offers: {
        ...(base.offers as NonNullable<PlanView["offers"]>),
        plans: (base.offers?.plans ?? []).filter((p) => p.interval === "month"),
      },
    };
    mountRedesigned(monthlyOnlyTrial, { invites: false });
    await screen.findByTestId("plan-card-team");
    const cardYearly = document
      .getElementById("plan-card")
      ?.closest("section") as HTMLElement;
    expect(
      within(cardYearly).queryByRole("button", { name: "Upgrade to Team" }),
    ).toBeNull();
    expect(screen.queryByText("2 months free")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Monthly" }));
    expect(
      within(cardYearly).getByRole("button", { name: "Upgrade to Team" }),
    ).toBeVisible();
  });

  it("renders non-owner AI credits explanation without DeepSeek or Stripe vendor names", async () => {
    mountRedesigned(PRICED_BILLING["price-team"], {
      invites: false,
      role: "admin",
      memberCredits: true,
    });
    expect(
      await screen.findByText(/1 credit = 1 standard model response\./),
    ).toBeVisible();
    const aiSection = document
      .getElementById("ai-credits-card")
      ?.closest("section") as HTMLElement;
    expect(aiSection.textContent ?? "").not.toMatch(/\b(DeepSeek|Stripe)\b/i);
  });

  it("renders cancelled-scheduled and past_due states with clear recovery CTAs", async () => {
    mountRedesigned(PRICED_BILLING["price-cancel"], { invites: false });
    expect(
      await screen.findByRole("button", { name: "Resume in Manage billing" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Cancel plan" })).toBeNull();
    cleanup();

    mountRedesigned(PRICED_BILLING["price-past-due"], { invites: false });
    expect(
      await screen.findByRole("button", { name: "Update payment method" }),
    ).toBeVisible();
  });

  it("renders clean Self-hosted workspace card with zero hosted billing, portal, or Leaving footer", async () => {
    mountHosted("/settings/plan", { selfHosted: true });
    expect(
      await screen.findByRole("heading", { name: "Self-hosted workspace" }),
    ).toBeVisible();
    expect(screen.getByText("Open source, MIT")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Manage integrations" }),
    ).toHaveAttribute("href", "/settings/integrations");
    expect(
      screen.getByRole("link", { name: /Self-hosting docs/ }),
    ).toHaveAttribute("target", "_blank");
    expect(screen.queryByRole("heading", { name: "Current plan" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Plans" })).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Leaving? Here's how." }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage billing" })).toBeNull();
  });
});
