// #5694: back from Stripe Checkout the plan is read fresh and retried until
// the webhook lands; checkout's 409 subscription_exists says so and refetches;
// the billing portal is posted with no body.

import type { Me, PlanView } from "@oa/shared";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { boughtOffer } from "../src/settings/pricing";
import { installClock, settle } from "./clock";
import {
  calls,
  findVisibleToast,
  installHarness,
  mountHosted,
} from "./harness";

installHarness();
installClock();

const PAUSED = {
  tier: "solo" as const,
  status: "lapsed" as const,
  trialEndsAt: null,
  graceUntil: null,
  creatorsThisMonth: 1,
  readOnly: true,
  reason: "solo_unpaid" as const,
};
const PAID = {
  tier: "solo" as const,
  status: "active" as const,
  trialEndsAt: null,
  graceUntil: null,
  hasCustomer: true,
  soloCheckedOut: true,
  creatorsThisMonth: 1,
  readOnly: false,
};

/** Forced /me reads so far; `paidFrom` is the read billing first answers paid. */
function mountReturn(path: string, paidFrom = Number.POSITIVE_INFINITY) {
  const gets = calls("GET");
  const forced = () =>
    gets.filter(
      (c) => c.path === "/api/v1/me" && c.search.get("refreshPlan") === "1",
    ).length;
  const router = mountHosted(path, { billing: PAUSED }, (m: Me) => ({
    ...m,
    instance: {
      ...m.instance,
      billing: forced() >= paidFrom ? PAID : PAUSED,
    },
  }));
  return { forced, search: () => router.state.location.searchStr };
}

const paused = () => screen.queryAllByText("Paused").length;
const manage = () => screen.queryByRole("button", { name: "Manage billing" });

describe("Plan and billing: back from Checkout", () => {
  it("retries until the plan is paid, then drops ?checkout=done", async () => {
    const t = mountReturn("/settings/plan?checkout=done", 2);
    await waitFor(() => expect(t.forced()).toBe(1));
    await settle();
    expect(paused()).toBeGreaterThan(0);
    expect(t.search()).toContain("checkout=done");
    await settle(2_300);
    expect(t.forced()).toBe(1);
    await settle(300);
    await waitFor(() => expect(manage()).not.toBeNull());
    await waitFor(() => expect(t.search()).not.toContain("checkout"));
    expect(paused()).toBe(0);
    await settle(30_000);
    expect(t.forced()).toBe(2);
  });

  it("gives up after three retries and drops the parameter", async () => {
    const t = mountReturn("/settings/plan?checkout=done");
    await waitFor(() => expect(t.forced()).toBe(1));
    for (const [n, ms] of [2_500, 4_000, 8_000].entries()) {
      await settle();
      expect(t.search()).toContain("checkout=done");
      await settle(ms);
      await waitFor(() => expect(t.forced()).toBe(n + 2));
    }
    await waitFor(() => expect(t.search()).not.toContain("checkout"));
    await settle(60_000);
    expect(t.forced()).toBe(4);
  });

  it("stops retrying once the page is gone", async () => {
    const t = mountReturn("/settings/plan?checkout=done");
    await waitFor(() => expect(t.forced()).toBe(1));
    await settle();
    cleanup();
    await settle(60_000);
    expect(t.forced()).toBe(1);
  });

  it("an install with no plan drops the parameter after one read", async () => {
    const gets = calls("GET");
    const router = mountHosted(
      "/settings/plan?checkout=done",
      true,
      (m: Me) => ({ ...m, instance: { ...m.instance, billing: undefined } }),
    );
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("checkout"),
    );
    await settle(20_000);
    expect(gets.filter((c) => c.search.has("refreshPlan"))).toHaveLength(1);
  });

  it("reads nothing extra without the parameter", async () => {
    const t = mountReturn("/settings/plan");
    await screen.findByRole("heading", { name: "Plan and billing" });
    await settle(20_000);
    expect(t.forced()).toBe(0);
  });
});

describe("back from a change the Solo already pays for (#5702)", () => {
  /** A paying monthly Solo; the change lands on forced read `from`. */
  function mountChange(landed: Partial<PlanView>, from: number) {
    const gets = calls("GET");
    const forced = () =>
      gets.filter((c) => c.search.get("refreshPlan") === "1").length;
    const router = mountHosted(
      "/settings/plan?checkout=done",
      { billing: PAID },
      (m: Me) => ({
        ...m,
        instance: {
          ...m.instance,
          billing: {
            ...PAID,
            interval: "month",
            ...(forced() >= from ? landed : {}),
          },
        },
      }),
    );
    return { forced, search: () => router.state.location.searchStr };
  }

  for (const [bought, landed] of [
    [{ tier: "solo", interval: "year" }, { interval: "year" }],
    [{ tier: "team", interval: "month" }, { tier: "team" }],
  ] as const)
    it(`waits for ${bought.tier} by the ${bought.interval}, then forgets it`, async () => {
      boughtOffer.save(bought);
      const t = mountChange(landed, 2);
      await waitFor(() => expect(t.forced()).toBe(1));
      await settle();
      expect(t.search()).toContain("checkout=done");
      await settle(2_600);
      await waitFor(() => expect(t.search()).not.toContain("checkout"));
      expect(t.forced()).toBe(2);
      expect(boughtOffer.read()).toBeUndefined();
    });

  it("settles at once when this tab bought nothing it knows of", async () => {
    const t = mountChange({}, 99);
    await waitFor(() => expect(t.search()).not.toContain("checkout"));
    expect(t.forced()).toBe(1);
  });
});

it("checkout answering subscription_exists refetches /me and says so", async () => {
  let billing: typeof PAUSED | typeof PAID = PAUSED;
  mountHosted(
    "/settings/plan",
    { billing: PAUSED },
    (m) => ({ ...m, instance: { ...m.instance, billing } }),
    [
      http.post("*/api/v1/billing/checkout", () => {
        billing = PAID;
        return HttpResponse.json(
          {
            error: {
              code: "subscription_exists",
              message: "Your subscription is already active.",
            },
          },
          { status: 409 },
        );
      }),
    ],
  );
  fireEvent.click(await screen.findByRole("button", { name: "Pay $5/month" }));
  await findVisibleToast("Your subscription is already active.");
  await waitFor(() => expect(manage()).not.toBeNull());
  expect(screen.queryByText(/Billing isn't reachable/)).toBeNull();
});

it("Manage billing posts the portal with no body", async () => {
  const posts = calls("POST");
  mountHosted("/settings/plan", { billing: PAID });
  fireEvent.click(
    await screen.findByRole("button", { name: "Manage billing" }),
  );
  await waitFor(() => expect(posts.length).toBeGreaterThan(0));
  await settle();
  const portal = posts.find((c) => c.path.endsWith("/billing/portal"));
  expect(portal).toBeDefined();
  expect(portal?.body).toBeUndefined();
});
