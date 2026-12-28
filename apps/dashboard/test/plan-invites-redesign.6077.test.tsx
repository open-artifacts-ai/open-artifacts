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
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installHarness, mountHosted } from "./harness";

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
  opts: { invites?: boolean; ai?: boolean } = {},
) {
  mountHosted(
    "/settings/plan",
    {
      billing,
      aiCredits: PRICED_AI_CREDITS,
      referrals: opts.invites ? REFERRALS_PARTIAL : undefined,
    },
    (m: Me) => ({
      ...m,
      user: { ...m.user, role: "owner" },
      flags: {
        ...m.flags,
        [GRANDFATHERED_PRICING_FLAG]: true,
        [HOSTED_AI_FLAG]: opts.ai ?? true,
        [REFERRAL_INVITES_FLAG]: opts.invites ?? true,
      },
      instance: { ...m.instance, billing },
    }),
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

    // Zero em dashes and zero "Stripe" vendor names in user-facing copy
    const mainText = document.body.textContent ?? "";
    expect(mainText).not.toContain("—");
    expect(mainText).not.toMatch(/\bStripe\b/i);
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
