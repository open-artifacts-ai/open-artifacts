// Local entry point for the dashboard's hosted smoke. Wrangler has no
// dispatch Worker to supply ctx.props.BILLING. Without it /me omits billing
// and even the old Team chip would be hidden. Only stub the upstream tier.
import worker, { type Env } from "../src/index.js";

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

export default {
  fetch(req, env, ctx) {
    Object.assign(ctx.props, { BILLING: billing });
    return worker.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env, unknown, unknown, Record<string, unknown>>;
