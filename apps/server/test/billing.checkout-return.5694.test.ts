// #5694: the return from Stripe Checkout, checkout's 409 subscription_exists,
// and billing POSTs that must read their request body before answering.
import { env } from "cloudflare:workers";
import { type Me, MeSchema, newId, R } from "@oa/shared";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { createPat } from "../src/auth/pat.js";
import { CHECK_KEY, PLAN_KEY } from "../src/billing/plan.js";
import { ON_DEMAND_MS, refreshPlan } from "../src/billing/store.js";
import {
  type BillingRow,
  cachePlan,
  clearBilling,
  fakeBilling,
  H,
  send,
} from "./billing-helpers.js";
import { errOf, fetchAndWait, login } from "./helpers.js";

const tag = newId().slice(0, 6).toLowerCase();
type U = Awaited<ReturnType<typeof login>>;
let owner: U;
let admin: U;
let member: U;

beforeAll(async () => {
  owner = await login(`o5694-${tag}@a.com`, "owner");
  admin = await login(`a5694-${tag}@a.com`, "admin");
  member = await login(`m5694-${tag}@a.com`, "member");
});

const PAUSED = {
  tier: "solo",
  status: "lapsed",
  trialEndsAt: null,
  graceUntil: null,
  version: 10,
} satisfies BillingRow;
const PAID = {
  ...PAUSED,
  status: "active",
  soloCheckedOut: true,
  hasCustomer: true,
  version: 11,
} satisfies BillingRow & Record<string, unknown>;

let billing: ReturnType<typeof fakeBilling>;
/** When set, billing answers POST /checkout 409 with this code. */
let refuse: string | null;
let props: Record<string, unknown>;

beforeEach(async () => {
  await clearBilling();
  billing = fakeBilling();
  refuse = null;
  props = {
    BILLING: {
      async fetch(req: Request): Promise<Response> {
        if (refuse && new URL(req.url).pathname === "/checkout")
          return Response.json({ error: refuse }, { status: 409 });
        return billing.gate.fetch(req);
      },
    },
  };
});

/** Billing has moved on; the cache is `age` ms old, inside ON_DEMAND_MS. */
async function stale(age = 5_000) {
  await withBrokerProps({ props }, () => cachePlan(PAUSED, Date.now() - age));
  billing.s.row = PAID;
}

const tierReads = () =>
  billing.s.calls.filter((c) => c.path === "/tier").length;

const me = async (auth: string, query = ""): Promise<Me> => {
  const res = await send(props, `${R.me}${query}`, auth);
  expect(res.status).toBe(200);
  return MeSchema.parse(await res.json());
};

const storedStatus = async () => {
  const r = await env.DB.prepare("select value from settings where key = ?1")
    .bind(PLAN_KEY)
    .first<{ value: string }>();
  return (JSON.parse(r?.value ?? "null") as { status?: string } | null)?.status;
};

describe("refreshPlan force", () => {
  it("skips the 60 s on-demand throttle, with a 2 s burst guard", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "insert into settings (key, value) values (?1, json_object('checkedAt', ?2, 'failingSince', null, 'lastGoodAt', ?2))",
    )
      .bind(CHECK_KEY, now)
      .run();
    const run = (at: number, o: { onDemand?: boolean; force?: boolean }) =>
      withBrokerProps({ props }, () => refreshPlan(H, at, o));
    expect(await run(now + 2_000, { onDemand: true })).toBe("skipped");
    expect(await run(now + 1_999, { force: true })).toBe("skipped");
    expect(tierReads()).toBe(0);
    expect(await run(now + 2_000, { force: true })).toBe("stored");
    expect(await run(now + 3_000, { force: true })).toBe("skipped");
    expect(tierReads()).toBe(1);
    expect(ON_DEMAND_MS).toBe(60_000);
  });
});

describe("GET /api/v1/me?refreshPlan=1", () => {
  it("answers the owner with the plan read from billing in this request", async () => {
    await stale();
    expect((await me(owner.cookie)).instance.billing?.status).toBe("lapsed");
    expect(tierReads()).toBe(0);
    const out = await me(owner.cookie, "?refreshPlan=1");
    expect(out.instance.billing).toMatchObject({
      status: "active",
      soloCheckedOut: true,
      readOnly: false,
    });
    expect(tierReads()).toBe(1);
  });

  it("lifts an admin's plan cap in the same answer", async () => {
    await stale();
    expect((await me(admin.cookie)).auth?.cap).toBe("plan");
    const out = await me(admin.cookie, "?refreshPlan=1");
    expect(out.instance.billing?.status).toBe("active");
  });

  it("ignores the parameter from a member", async () => {
    await stale();
    await me(member.cookie, "?refreshPlan=1");
    expect(tierReads()).toBe(0);
    expect(await storedStatus()).toBe("lapsed");
  });

  it("ignores the parameter from an owner's PAT", async () => {
    const pat = (await createPat(env, owner.userId, "5694")).token;
    await stale();
    await me(pat, "?refreshPlan=1");
    expect(tierReads()).toBe(0);
    expect(await storedStatus()).toBe("lapsed");
  });
});

describe("POST /api/v1/billing/checkout, billing answers 409", () => {
  const pay = () =>
    send(props, R.billingCheckout, owner.cookie, {
      method: "POST",
      body: { tier: "solo", interval: "month" },
    });

  it("subscription_exists: refreshes the plan and answers 409, not 503", async () => {
    await stale();
    refuse = "subscription_exists";
    const res = await pay();
    expect(res.status).toBe(409);
    expect((await errOf(res)).code).toBe("subscription_exists");
    expect(tierReads()).toBe(1);
    expect(await storedStatus()).toBe("active");
  });

  it("any other code stays 503 billing_unavailable", async () => {
    await stale();
    refuse = "something_else";
    const res = await pay();
    expect(res.status).toBe(503);
    expect((await errOf(res)).code).toBe("billing_unavailable");
    expect(tierReads()).toBe(0);
  });
});

describe("billing POSTs read the request body before answering", () => {
  const app = createApp();
  /** A streamed body that records whether it was read to its end. */
  async function post(path: string, cookie: string, text: string | null) {
    let drained = false;
    const chunks = text ? [new TextEncoder().encode(text)] : [];
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          const next = chunks.shift();
          if (next) c.enqueue(next);
          else {
            drained = true;
            c.close();
          }
        },
      },
      { highWaterMark: 0 },
    );
    const res = await fetchAndWait(
      app,
      new Request(`http://app.localhost${path}`, {
        method: "POST",
        headers: {
          cookie,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body,
      }),
      H,
      props,
    );
    return { status: res.status, drained };
  }

  for (const route of [R.billingPortal, R.billingUsage]) {
    for (const [name, text] of [
      ["a {} body", "{}"],
      ["an empty body", null],
    ] as const) {
      it(`${route} with ${name}`, async () => {
        expect(await post(route, owner.cookie, text)).toEqual({
          status: 200,
          drained: true,
        });
      });
    }
  }

  it("the portal answers a request with no body at all", async () => {
    const res = await send(props, R.billingPortal, owner.cookie, {
      method: "POST",
    });
    expect(res.status).toBe(200);
  });
});
