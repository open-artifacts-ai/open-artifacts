// #5702: billing's verified rate and offers on /me, and quote-bound Checkout,
// behind billing.grandfathered_pricing (off by default, fail closed).
import { env } from "cloudflare:workers";
import { type Me, MeSchema, newId, type PlanView, R } from "@oa/shared";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import {
  effectivePlan,
  PLAN_KEY,
  TierAnswerSchema,
} from "../src/billing/plan.js";
import type { Env } from "../src/env.js";
import {
  type BillingRow,
  cachePlan,
  clearBilling,
  fakeBilling,
  H,
  send,
} from "./billing-helpers.js";
import { errOf, login } from "./helpers.js";

const tag = newId().slice(0, 6).toLowerCase();
const FLAG = "billing.grandfathered_pricing=true";
const ON = { ...H, FLAG_OVERRIDES: `${FLAG},agents.hosted_ai=true` } as Env;
const OFF = { ...H, FLAG_OVERRIDES: "agents.hosted_ai=true" } as Env;
type U = Awaited<ReturnType<typeof login>>;
let owner: U;
let admin: U;
let member: U;

beforeAll(async () => {
  owner = await login(`o5702-${tag}@a.com`, "owner");
  admin = await login(`a5702-${tag}@a.com`, "admin");
  member = await login(`m5702-${tag}@a.com`, "member");
});

const T = Date.UTC(2027, 0, 1);
const offer = (
  interval: "month" | "year",
  amountCents: number,
  quote: string,
) => ({
  amountCents,
  currency: "usd",
  interval,
  intervalCount: 1,
  basis: "flat",
  quote,
  firstChargeAt: null,
});
const PRICE = {
  amountCents: 100,
  currency: "usd",
  interval: "month",
  intervalCount: 1,
  basis: "flat",
  quantity: 1,
  legacy: true,
  transitionEndsAt: T + 1,
  currentPeriodEnd: T,
  nextPrice: null,
  observedAt: T - 1,
};
const OFFERS = {
  revision: "r1",
  expiresAt: T,
  solo: { year: offer("year", 5000, "q-solo-year") },
  team: { month: { ...offer("month", 1000, "q-team"), basis: "per_creator" } },
  aiTopups: {
    pack10: {
      packUsd: 10,
      amountCents: 1000,
      currency: "usd",
      credits: 1500,
      creditMicroUsd: 7_500_000,
      quote: "q-10",
    },
  },
};
const SOLO = {
  tier: "solo",
  status: "active",
  trialEndsAt: null,
  graceUntil: null,
  hasCustomer: true,
  version: 5,
} satisfies BillingRow & Record<string, unknown>;
const PRICED = {
  ...SOLO,
  subscriptionPrice: PRICE,
  hasPaymentMethod: true,
  offers: OFFERS,
};

let billing: ReturnType<typeof fakeBilling>;
/** When set, billing answers this path 409 with this code. */
let refuse: { path: string; code: string } | null;
let props: Record<string, unknown>;

beforeEach(async () => {
  await clearBilling();
  billing = fakeBilling();
  billing.s.row = PRICED;
  refuse = null;
  props = {
    BILLING: {
      async fetch(req: Request): Promise<Response> {
        const { pathname } = new URL(req.url);
        if (refuse?.path === pathname)
          return Response.json({ error: refuse.code }, { status: 409 });
        if (pathname === "/ai/topup-checkout") {
          const body = (await req.json()) as Record<string, unknown>;
          billing.s.calls.push({ path: pathname, body, status: 200 });
          return Response.json({
            url: "https://checkout.stripe.com/c/pay/cs_test_ai",
          });
        }
        return billing.gate.fetch(req);
      },
    },
  };
  await withBrokerProps({ props }, () => cachePlan(PRICED));
});

const view = async (auth: string, e: Env): Promise<PlanView> => {
  const res = await send(props, R.me, auth, { e });
  expect(res.status).toBe(200);
  const me: Me = MeSchema.parse(await res.json());
  return me.instance.billing as PlanView;
};
const post = (path: string, body: unknown, e: Env, auth = owner.cookie) =>
  send(props, path, auth, { method: "POST", body, e });
const sent = (path: string) =>
  billing.s.calls.filter((c) => c.path === path).map((c) => c.body);
const count = (path: string) =>
  billing.s.calls.filter((c) => c.path === path).length;

describe("the /tier answer", () => {
  const base = { ...SOLO, asOf: T };

  it("an older billing answer has no pricing and parses as before", () => {
    const row = TierAnswerSchema.parse(base);
    expect(row).not.toHaveProperty("subscriptionPrice");
    expect(row).not.toHaveProperty("offers");
  });

  it("a malformed pricing field reads as absent and never costs the plan", () => {
    for (const bad of [
      { subscriptionPrice: { ...PRICE, amountCents: 1.5 } },
      { subscriptionPrice: { ...PRICE, basis: "per_seat" } },
      { subscriptionPrice: "free" },
      { hasPaymentMethod: "yes" },
      { offers: { revision: "r", expiresAt: "soon" } },
      { offers: [] },
    ]) {
      const row = TierAnswerSchema.parse({ ...base, ...bad });
      expect(row).toMatchObject({ tier: "solo", status: "active" });
      const [key] = Object.keys(bad) as [keyof typeof row];
      expect(row[key], JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("only a contract may come with no unit price", () => {
    const parse = (basis: string) =>
      TierAnswerSchema.parse({
        ...base,
        subscriptionPrice: { ...PRICE, basis, amountCents: null },
      }).subscriptionPrice;
    expect(parse("contract")).toMatchObject({ amountCents: null });
    for (const basis of ["flat", "per_member", "per_creator"])
      expect(parse(basis), basis).toBeUndefined();
  });

  it("one bad offer drops that offer only", () => {
    const row = TierAnswerSchema.parse({
      ...base,
      offers: {
        ...OFFERS,
        solo: {
          month: { ...offer("month", 500, "q"), currency: "eur" },
          // A yearly price in the monthly slot, or no quote, sells nothing.
          year: { ...offer("year", 5000, "") },
        },
        aiTopups: {
          // Not the pack this version grants.
          pack10: { ...OFFERS.aiTopups.pack10, credits: 9999 },
          pack24: {
            packUsd: 24,
            amountCents: 2400,
            currency: "usd",
            credits: 4000,
            creditMicroUsd: 20_000_000,
            quote: "q-24",
          },
        },
      },
    });
    expect(row.offers?.solo?.month).toBeUndefined();
    expect(row.offers?.solo?.year).toBeUndefined();
    expect(row.offers?.team?.month?.quote).toBe("q-team");
    expect(row.offers?.aiTopups?.pack10).toBeUndefined();
    expect(row.offers?.aiTopups?.pack24?.quote).toBe("q-24");
  });

  it("pricing never moves access", () => {
    const now = T + 1000;
    const plan = (row: object) => {
      const { pricing: _, ...rest } = effectivePlan(
        TierAnswerSchema.parse({ ...base, asOf: now, ...row }),
        { checkedAt: now, failingSince: null, lastGoodAt: now },
        undefined,
        now,
      ) as unknown as Record<string, unknown>;
      return rest;
    };
    expect(
      plan({
        subscriptionPrice: PRICE,
        offers: OFFERS,
        hasPaymentMethod: true,
      }),
    ).toEqual(plan({}));
  });
});

describe("GET /me", () => {
  it("flag off: the billing view has none of the new fields", async () => {
    const b = await view(owner.cookie, OFF);
    expect(b.tier).toBe("solo");
    for (const k of ["subscriptionPrice", "hasPaymentMethod", "offers"])
      expect(b).not.toHaveProperty(k);
  });

  it("flag on: owner and admin read the rate and the offers, in ISO times", async () => {
    for (const u of [owner, admin]) {
      const b = await view(u.cookie, ON);
      expect(b.subscriptionPrice).toEqual({
        amountCents: 100,
        currency: "usd",
        interval: "month",
        intervalCount: 1,
        basis: "flat",
        quantity: 1,
        legacy: true,
        transitionEndsAt: new Date(T + 1).toISOString(),
        currentPeriodEnd: new Date(T).toISOString(),
        nextPrice: null,
      });
      expect(b.hasPaymentMethod).toBe(true);
      expect(b.offers).toMatchObject({
        revision: "r1",
        expiresAt: new Date(T).toISOString(),
        plans: [
          { tier: "solo", interval: "year", quote: "q-solo-year" },
          { tier: "team", interval: "month", basis: "per_creator" },
        ],
        packs: [{ packUsd: 10, credits: 1500, quote: "q-10" }],
      });
    }
  });

  it("flag on: a member never reads the rate, the offers or a quote", async () => {
    const b = await view(member.cookie, ON);
    for (const k of ["subscriptionPrice", "hasPaymentMethod", "offers"])
      expect(b).not.toHaveProperty(k);
    expect(JSON.stringify(b)).not.toContain("q-");
  });

  it("flag on: a contract with no unit price reaches the page as one", async () => {
    await withBrokerProps({ props }, () =>
      cachePlan({
        ...PRICED,
        tier: "business",
        subscriptionPrice: { ...PRICE, basis: "contract", amountCents: null },
        version: 6,
      } as never),
    );
    expect((await view(owner.cookie, ON)).subscriptionPrice).toMatchObject({
      basis: "contract",
      amountCents: null,
    });
  });

  it("flag on: an unverified rate stays null, and older billing stays absent", async () => {
    await withBrokerProps({ props }, () =>
      cachePlan({ ...PRICED, subscriptionPrice: null, version: 6 } as never),
    );
    expect((await view(owner.cookie, ON)).subscriptionPrice).toBeNull();
    await clearBilling();
    await withBrokerProps({ props }, () => cachePlan({ ...SOLO, version: 7 }));
    const b = await view(owner.cookie, ON);
    expect(b).not.toHaveProperty("subscriptionPrice");
    expect(b).not.toHaveProperty("offers");
  });
});

describe("POST /billing/checkout", () => {
  const solo = { tier: "solo", interval: "year", quote: "q-solo-year" };

  it("flag on: the quote reaches billing as it was issued", async () => {
    const res = await post(R.billingCheckout, solo, ON);
    expect(res.status).toBe(200);
    expect(sent("/checkout")).toEqual([
      expect.objectContaining({
        plan: "solo",
        interval: "year",
        quote: "q-solo-year",
      }),
    ]);
  });

  it("flag off: a quote is refused before billing, and no quote works as before", async () => {
    const res = await post(R.billingCheckout, solo, OFF);
    expect(res.status).toBe(400);
    expect((await errOf(res)).code).toBe("bad_request");
    expect(count("/checkout")).toBe(0);
    const { quote: _, ...plain } = solo;
    expect((await post(R.billingCheckout, plain, OFF)).status).toBe(200);
    expect(sent("/checkout")[0]).not.toHaveProperty("quote");
  });

  it("flag on: a checkout with no quote never reaches billing; fresh offers are read", async () => {
    billing.s.row = {
      ...PRICED,
      offers: { ...OFFERS, revision: "r2" },
    } as BillingRow;
    for (const body of [
      { tier: "solo", interval: "year" },
      { tier: "team" },
      { tier: "team", interval: "year", seats: 3 },
    ]) {
      const res = await post(R.billingCheckout, body, ON);
      expect(res.status, JSON.stringify(body)).toBe(409);
      expect((await errOf(res)).code).toBe("quote_mismatch");
    }
    expect(count("/checkout")).toBe(0);
    expect(count("/tier")).toBe(3);
    expect((await view(owner.cookie, ON)).offers?.revision).toBe("r2");
  });

  it("flag off: a quote is a bad request before any plan rule", async () => {
    await withBrokerProps({ props }, () =>
      cachePlan({ ...PRICED, tier: "team", version: 6 } as never),
    );
    const res = await post(R.billingCheckout, solo, OFF);
    expect(res.status).toBe(400);
    const { quote: _, ...plain } = solo;
    expect((await post(R.billingCheckout, plain, OFF)).status).toBe(409);
    const business = { tier: "business", quote: "q" };
    expect((await post(R.billingCheckout, business, OFF)).status).toBe(400);
  });

  it("flag on: Business is still by contact, not an expired offer", async () => {
    const res = await post(R.billingCheckout, { tier: "business" }, ON);
    expect((await errOf(res)).code).toBe("business_contact_only");
    expect(count("/tier")).toBe(0);
  });

  it("quote_mismatch: 409, the offers read again, and never retried", async () => {
    refuse = { path: "/checkout", code: "quote_mismatch" };
    // Quotes move without a new plan version: the later answer still lands.
    billing.s.row = {
      ...PRICED,
      offers: { ...OFFERS, revision: "r2" },
    } as BillingRow;
    // The plan was read a moment ago (seeded): no burst guard may skip this read,
    // or the page is handed the refused quote again.
    const res = await post(R.billingCheckout, solo, ON);
    expect(res.status).toBe(409);
    expect((await errOf(res)).code).toBe("quote_mismatch");
    expect(count("/tier")).toBe(1);
    expect((await view(owner.cookie, ON)).offers?.revision).toBe("r2");
  });

  it("an older billing that refuses the body is never retried without the quote", async () => {
    billing.s.legacy = true;
    const bodies: unknown[] = [];
    const gate = props.BILLING as { fetch(r: Request): Promise<Response> };
    props = {
      BILLING: {
        async fetch(req: Request) {
          if (new URL(req.url).pathname !== "/checkout") return gate.fetch(req);
          bodies.push(await req.json());
          return Response.json({ error: "bad_body" }, { status: 400 });
        },
      },
    };
    const res = await post(
      R.billingCheckout,
      { tier: "team", quote: "q-team" },
      ON,
    );
    expect(res.status).toBe(503);
    expect(bodies.length).toBeGreaterThan(0);
    for (const b of bodies) expect(b).toMatchObject({ quote: "q-team" });
  });

  it("a member cannot check out, quote or not", async () => {
    const res = await post(R.billingCheckout, solo, ON, member.cookie);
    expect(res.status).toBe(404);
    expect(count("/checkout")).toBe(0);
  });
});

describe("POST /billing/ai-credits/checkout", () => {
  const PATH = R.billingAiCreditsCheckout;

  it("flag on: the pack's quote reaches billing", async () => {
    const res = await post(PATH, { packUsd: 10, quote: "q-10" }, ON);
    expect(res.status).toBe(200);
    expect(sent("/ai/topup-checkout")).toEqual([
      expect.objectContaining({ quote: "q-10" }),
    ]);
  });

  it("flag off: a quote is refused, and no quote works as before", async () => {
    const res = await post(PATH, { packUsd: 10, quote: "q-10" }, OFF);
    expect(res.status).toBe(400);
    expect(count("/ai/topup-checkout")).toBe(0);
    expect((await post(PATH, { packUsd: 10 }, OFF)).status).toBe(200);
    expect(sent("/ai/topup-checkout")[0]).not.toHaveProperty("quote");
  });

  it("flag on: a pack with no quote never reaches billing; fresh offers are read", async () => {
    const res = await post(PATH, { packUsd: 10 }, ON);
    expect(res.status).toBe(409);
    expect((await errOf(res)).code).toBe("quote_mismatch");
    expect(count("/ai/topup-checkout")).toBe(0);
    expect(count("/tier")).toBe(1);
  });

  it("quote_mismatch: 409; any other 409 stays billing_unavailable", async () => {
    refuse = { path: "/ai/topup-checkout", code: "quote_mismatch" };
    const res = await post(PATH, { packUsd: 10, quote: "q-10" }, ON);
    expect(res.status).toBe(409);
    expect((await errOf(res)).code).toBe("quote_mismatch");
    expect(count("/tier")).toBe(1);
    refuse = { path: "/ai/topup-checkout", code: "subscription_exists" };
    const other = await post(PATH, { packUsd: 10, quote: "q-10" }, ON);
    expect(other.status).toBe(503);
  });
});
