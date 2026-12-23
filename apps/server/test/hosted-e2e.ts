// Local entry point for the dashboard's hosted smoke. Wrangler has no
// dispatch Worker to supply ctx.props.BILLING. Without it /me omits billing
// and even the old Team chip would be hidden. Only stub the upstream tier.
// With billing.grandfathered_pricing on (OA_E2E_FLAG_OVERRIDES) it stands in for
// a legacy Solo with quotes instead (#5702). No Stripe, no real key.
import worker, { type Env } from "../src/index.js";
import { TEST_BROKER_KEY } from "./auth-helpers.js";

export * from "../src/index.js";

const billing = {
  async fetch(req: Request) {
    if (req.method !== "GET" || new URL(req.url).pathname !== "/tier")
      return new Response(null, { status: 404 });
    return Response.json({
      tier: "team",
      status: "active",
      trialEndsAt: null,
      graceUntil: null,
      version: 1,
      asOf: Date.now(),
    });
  },
};

/** Moves once, at the first refused quote: prices changed under an open page. */
let revision = 1;
const quote = (slot: string) => `${slot}-r${revision}`;
const pricing = {
  async fetch(req: Request) {
    const { pathname } = new URL(req.url);
    const now = Date.now();
    if (req.method === "GET" && pathname === "/tier") {
      const offer = (interval: string, amountCents: number, basis: string) => ({
        amountCents,
        currency: "usd",
        interval,
        intervalCount: 1,
        basis,
        quote: quote(`${basis}-${interval}`),
        firstChargeAt: null,
      });
      return Response.json({
        tier: "solo",
        status: "active",
        trialEndsAt: null,
        graceUntil: null,
        hasCustomer: true,
        hasPaymentMethod: true,
        subscriptionPrice: {
          amountCents: 100,
          currency: "usd",
          interval: "month",
          intervalCount: 1,
          basis: "flat",
          quantity: 1,
          legacy: true,
          transitionEndsAt: now + 300 * 86_400_000,
          currentPeriodEnd: now + 9 * 86_400_000,
          nextPrice: null,
          observedAt: now,
        },
        offers: {
          revision: String(revision),
          expiresAt: now + 45 * 60_000,
          solo: { year: offer("year", 5000, "flat") },
          team: { month: offer("month", 1000, "per_creator") },
        },
        version: 1,
        asOf: now,
      });
    }
    if (pathname === "/checkout") {
      const body = (await req.json()) as { quote?: string };
      if (revision === 1 || body.quote !== quote("flat-year")) {
        revision = 2;
        return Response.json({ error: "quote_mismatch" }, { status: 409 });
      }
      return Response.json({
        url: `https://checkout.stripe.com/c/pay/${body.quote}`,
      });
    }
    return new Response(null, { status: 404 });
  },
};

export default {
  fetch(req, env, ctx) {
    const priced = env.FLAG_OVERRIDES?.split(",").includes(
      "billing.grandfathered_pricing=true",
    );
    Object.assign(ctx.props, { BILLING: priced ? pricing : billing });
    return worker.fetch(
      req,
      priced
        ? {
            ...env,
            INSTALL_ID: "ie2epricing01",
            BROKER_SIGNING_KEY: TEST_BROKER_KEY,
          }
        : env,
      ctx,
    );
  },
} satisfies ExportedHandler<Env, unknown, unknown, Record<string, unknown>>;
