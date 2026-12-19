// #2580: the install's per-member count, POST /seats, goes through the real
// BillingGate (broker-core), not a test stand-in. Before this fix the gate's
// POST allowlist had no /seats, so every report was refused at the gate
// (404, x-oa-gate: 1) and never reached billing, on every install.
import {
  BILLING_GATE_ROUTES,
  type BillingGateProps,
  passBillingGate,
} from "@oa/broker-core/billing-gate";
import { describe, expect, it } from "vitest";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { sendSeats } from "../src/billing/seats.js";
import type { Env } from "../src/env.js";
import { fakeBilling, H } from "./billing-helpers.js";

/** An install id the gate accepts (i + 11 of a-z0-9). */
const ID = "iseats258000";
const E = { ...(H as object), INSTALL_ID: ID } as unknown as Env;
const gateProps: BillingGateProps = {
  installId: ID,
  appHost: "seats.open-artifacts-staging.app",
};

/** The real gate in front of the fake billing Worker. */
function realGate() {
  const billing = fakeBilling(ID);
  const gate = {
    fetch: (req: Request) =>
      passBillingGate(req, gateProps, {
        BILLING: billing.gate as unknown as Fetcher,
      }),
  };
  return { billing, props: { BILLING: gate } };
}

describe("billing gate: /seats (#2580)", () => {
  it("a signed POST /seats passes the real gate and billing applies it", async () => {
    const { billing, props } = realGate();
    const sent = await withBrokerProps({ props }, () =>
      sendSeats(E, Date.now()),
    );
    expect(billing.s.calls).toEqual([
      expect.objectContaining({
        path: "/seats",
        status: 200,
        body: expect.objectContaining({ install: ID, members: sent }),
      }),
    ]);
  });

  it("the POST allowlist is exactly the seven routes; GET stays /tier, /health, and /ai/topups", () => {
    expect(BILLING_GATE_ROUTES).toEqual({
      GET: ["/tier", "/health", "/ai/topups"],
      POST: [
        "/trial/start",
        "/usage",
        "/seats",
        "/checkout",
        "/portal",
        "/ai/topup-checkout",
        "/ai/auto-reload",
      ],
    });
  });

  it("everything else around /seats is still refused at the gate, never reaching billing", async () => {
    const { billing } = realGate();
    const fetchGate = (req: Request) =>
      passBillingGate(req, gateProps, {
        BILLING: billing.gate as unknown as Fetcher,
      });
    const body = JSON.stringify({ install: ID, ts: 1, members: 3 });
    const json = { "content-type": "application/json" };
    const cases: [Request, number][] = [
      [new Request("https://x.example/seats"), 404],
      [
        new Request("https://x.example/seats?x=1", {
          method: "POST",
          headers: json,
          body,
        }),
        404,
      ],
      [
        new Request("https://x.example/seats/x", {
          method: "POST",
          headers: json,
          body,
        }),
        404,
      ],
      [
        new Request("https://x.example/seats", {
          method: "PUT",
          headers: json,
          body,
        }),
        404,
      ],
      [
        new Request("https://x.example/seats", {
          method: "POST",
          headers: json,
          body: JSON.stringify({ install: "iother000000", ts: 1, members: 3 }),
        }),
        403,
      ],
    ];
    for (const [req, status] of cases) {
      const r = await fetchGate(req);
      expect(r.status, `${req.method} ${req.url}`).toBe(status);
      expect(r.headers.get("x-oa-gate")).toBe("1");
    }
    expect(billing.s.calls).toEqual([]);
  });
});
