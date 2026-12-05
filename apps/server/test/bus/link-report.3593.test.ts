// #3593: GET R.busLinkReport is the member's own hub link report for
// `oa-bus doctor`. Only a bus machine token reads it; every other credential
// (none, a PAT, a revoked or unknown machine token, a cookie) is 401.
import { env } from "cloudflare:workers";
import { BUS_ROUTES } from "@oa/bus-protocol";
import { R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { ROUTE_POLICY } from "../../src/auth/route-policy.js";
import { fetchAndWait } from "../helpers.js";
import { hubOf, machine, member } from "./helpers.js";

const app = createApp();
const get = (auth?: string, cookie?: string) =>
  fetchAndWait(
    app,
    new Request(`http://app.localhost${R.busLinkReport}`, {
      headers: {
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        ...(cookie ? { cookie } : {}),
      },
    }),
    env,
  );

describe("link report route (#3593)", () => {
  it("the daemon's route is the server's, and it has a policy entry", () => {
    expect(BUS_ROUTES.linkReport).toBe(R.busLinkReport);
    expect(ROUTE_POLICY[`GET ${R.busLinkReport}`]).toMatchObject({
      signed: expect.stringContaining("machine token"),
    });
  });

  it("a machine token reads its own member's report", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const hub = await hubOf(m.userId);
    await hub.linkVerdict({
      cred: "token:t1",
      linked: true,
      ref: "id1",
      call: true,
    });
    await hub.linkVerdict({
      cred: "token:t1",
      linked: false,
      why: "no_proof",
      call: true,
    });
    const r = await get(mach.token);
    expect(r.status, await r.clone().text()).toBe(200);
    const j = (await r.json()) as {
      creds: { cred: string; last_ref: string }[];
      misses: { cred: string; why: string }[];
    };
    expect(j.creds).toMatchObject([{ cred: "token:t1", last_ref: "id1" }]);
    expect(j.misses).toMatchObject([{ cred: "token:t1", why: "no_proof" }]);
  });

  it("another member's machine token sees only its own member's hub", async () => {
    const a = await member();
    const b = await member();
    await (await hubOf(a.userId)).linkVerdict({
      cred: "token:a",
      linked: true,
      call: true,
    });
    const mb = await machine("B", b.userId);
    const r = await get(mb.token);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { creds: unknown[] }).creds).toEqual([]);
  });

  it("no credential, a PAT, an unknown machine token or a cookie is 401", async () => {
    const m = await member();
    const pat = await createPat(env as never, m.userId, "p");
    expect((await get()).status).toBe(401);
    expect((await get(pat.token)).status).toBe(401);
    expect((await get(`oa_machine_${"x".repeat(40)}`)).status).toBe(401);
    expect((await get(undefined, m.cookie)).status).toBe(401);
  });
});
