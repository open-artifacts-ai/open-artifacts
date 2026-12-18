// Cloud #883 (install side): the owner's first publish or agent connection
// tells the platform once, through the LoginGate (POST /referrals/qualify),
// in waitUntil. Any 200 settles it for good; a refusal cools down for an hour
// and is never an error to the user. Fake gate and a fake clock; no sleeps.
import { env } from "cloudflare:workers";
import { R } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import {
  COOLDOWN_MS,
  NEXT_KEY,
  noteReferralStep,
  REFERRAL_QUALIFY_PATH,
  type ReferralEvent,
  referralClock,
  resetReferralQualifyMemo,
  SETTLED_KEY,
} from "../src/services/referral-qualify.js";
import { getUser } from "../src/services/users.js";
import { direct, TEST_BROKER_KEY, uniq } from "./auth-helpers.js";
import {
  createTrackedExecutionContext,
  deferred,
  fetchAndWait,
  login,
} from "./helpers.js";

const app = createApp();
const E = direct({ BROKER_SIGNING_KEY: TEST_BROKER_KEY }) as Env;
const T0 = 1_800_000_000_000;
let now = T0;

type Answer = { status: number; body: unknown } | "throw";
const ok = (result: string) => ({
  status: 200,
  body: { ok: true, result },
});
const refuse = (status: number, error: string) => ({
  status,
  body: { error },
});

/** A fake gate that answers in order (the last answer repeats) and records each call. */
function gate(...answers: Answer[]) {
  const seen: { path: string; body: Record<string, unknown> }[] = [];
  const g = {
    async fetch(req: Request): Promise<Response> {
      seen.push({
        path: new URL(req.url).pathname,
        body: JSON.parse(await req.text()),
      });
      const a = (answers.length > 1 ? answers.shift() : answers[0]) as Answer;
      if (a === "throw") throw new Error("boom");
      return Response.json(a.body, { status: a.status });
    },
  };
  return { g, seen };
}

let held: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void held.push(p) };
const flush = async () => {
  await Promise.all(held);
  held = [];
};

/** One hook call, as the real call sites make it, inside a gated invocation. */
async function step(
  userId: string,
  event: ReferralEvent,
  g: { fetch: (r: Request) => Promise<Response> } | null,
) {
  withBrokerProps(g ? { props: { LOGIN: g } } : null, () =>
    noteReferralStep(E, userId, event, ctx),
  );
  await flush();
}

const owner = async () => {
  const u = await login(uniq("own", "a.com"), "owner");
  await realPage(u.userId);
  return u.userId;
};
async function realPage(userId: string) {
  const user = await getUser(env, userId);
  if (!user) throw new Error("no user");
  await publish(
    env,
    user,
    { title: "Plan", format: "markdown", content: "x" } as never,
    null,
    undefined,
    "create",
  );
}
const marker = (key: string) =>
  env.DB.prepare("select value from settings where key = ?")
    .bind(key)
    .first<{ value: string }>();

beforeEach(async () => {
  now = T0;
  referralClock.now = () => now;
  resetReferralQualifyMemo();
  held = [];
  await env.DB.prepare(
    "delete from settings where key like 'referral:%'",
  ).run();
});
afterEach(() => {
  referralClock.now = () => Date.now();
  vi.useRealTimers();
});

describe("a 200 is final", () => {
  for (const result of ["qualified", "already_qualified", "not_referred"]) {
    it(`${result}: settles, and no later publish or connect calls`, async () => {
      const id = await owner();
      const { g, seen } = gate(ok(result));
      await step(id, "published_artifact", g);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.path).toBe(REFERRAL_QUALIFY_PATH);
      expect(seen[0]?.body.event).toBe("published_artifact");
      expect(Object.keys(seen[0]?.body ?? {}).sort()).toEqual([
        "event",
        "nonce",
        "ts",
      ]);
      expect((await marker(SETTLED_KEY))?.value).toBe(String(T0));
      await step(id, "published_artifact", g);
      await step(id, "connected_agent", g);
      now += 10 * COOLDOWN_MS;
      await step(id, "connected_agent", g);
      expect(seen).toHaveLength(1);
      // A fresh isolate reads the marker from D1: still no call.
      resetReferralQualifyMemo();
      await step(id, "connected_agent", g);
      expect(seen).toHaveLength(1);
    });
  }

  it("a connect event carries connected_agent", async () => {
    const id = await owner();
    const { g, seen } = gate(ok("qualified"));
    await step(id, "connected_agent", g);
    expect(seen[0]?.body.event).toBe("connected_agent");
  });
});

describe("a refusal or an error is never settled and cools down", () => {
  const cases: [string, Answer][] = [
    ["404 not_found (flag off)", refuse(404, "not_found")],
    ["404 no_owner", refuse(404, "no_owner")],
    ["429", refuse(429, "rate_limited")],
    ["500", { status: 500, body: { error: "oops" } }],
    ["503", { status: 503, body: "down" }],
    ["a network error", "throw"],
  ];
  for (const [name, answer] of cases) {
    it(`${name}: no settle, cooldown blocks a repeat, then calls again`, async () => {
      const id = await owner();
      const { g, seen } = gate(answer, ok("qualified"));
      await step(id, "published_artifact", g);
      expect(seen).toHaveLength(1);
      expect(await marker(SETTLED_KEY)).toBeNull();
      expect((await marker(NEXT_KEY))?.value).toBe(String(T0 + COOLDOWN_MS));
      // Immediately, and just before the end: no call.
      await step(id, "published_artifact", g);
      now = T0 + COOLDOWN_MS - 1;
      await step(id, "connected_agent", g);
      expect(seen).toHaveLength(1);
      // Another isolate shares the cooldown through D1.
      resetReferralQualifyMemo();
      await step(id, "connected_agent", g);
      expect(seen).toHaveLength(1);
      // After the cooldown: calls again, and the 200 settles.
      now = T0 + COOLDOWN_MS;
      await step(id, "published_artifact", g);
      expect(seen).toHaveLength(2);
      expect((await marker(SETTLED_KEY))?.value).toBe(String(now));
    });
  }

  it("a timeout counts as no answer: cooldown, no settle", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const id = await owner();
    const called = deferred<void>();
    const hang = {
      fetch: () => {
        called.resolve();
        return new Promise<Response>(() => {});
      },
    };
    withBrokerProps({ props: { LOGIN: hang } }, () =>
      noteReferralStep(E, id, "published_artifact", ctx),
    );
    await called.promise;
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(await marker(SETTLED_KEY)).toBeNull();
    expect((await marker(NEXT_KEY))?.value).toBe(String(T0 + COOLDOWN_MS));
    const { g, seen } = gate(ok("qualified"));
    await step(id, "published_artifact", g);
    expect(seen).toHaveLength(0);
    now = T0 + COOLDOWN_MS;
    await step(id, "published_artifact", g);
    expect(seen).toHaveLength(1);
  });

  it("no gate (self-hosted): a no-op, no marker, no error", async () => {
    const id = await owner();
    await step(id, "published_artifact", null);
    await step(id, "connected_agent", null);
    expect(await marker(SETTLED_KEY)).toBeNull();
    expect(await marker(NEXT_KEY)).toBeNull();
    // A gate that shows up later is called at once: nothing was held off.
    const { g, seen } = gate(ok("not_referred"));
    await step(id, "published_artifact", g);
    expect(seen).toHaveLength(1);
  });

  it("no signing key behaves like no gate: no call, no settle", async () => {
    const id = await owner();
    const { g, seen } = gate(ok("qualified"));
    const bare = { ...E, BROKER_SIGNING_KEY: "" } as Env;
    withBrokerProps({ props: { LOGIN: g } }, () =>
      noteReferralStep(bare, id, "published_artifact", ctx),
    );
    await flush();
    expect(seen).toHaveLength(0);
    expect(await marker(SETTLED_KEY)).toBeNull();
  });
});

describe("owner only", () => {
  for (const role of ["member", "guest"] as const) {
    it(`a ${role} makes no call and holds nothing off for the owner`, async () => {
      const u = await login(uniq("p", "a.com"), role);
      await realPage(u.userId).catch(() => undefined);
      const { g, seen } = gate(ok("qualified"));
      await step(u.userId, "published_artifact", g);
      await step(u.userId, "connected_agent", g);
      expect(seen).toHaveLength(0);
      expect(await marker(NEXT_KEY)).toBeNull();
      expect(await marker(SETTLED_KEY)).toBeNull();
      await step(await owner(), "published_artifact", g);
      expect(seen).toHaveLength(1);
    });
  }

  it("the owner's seeded Welcome page is not a first publish", async () => {
    const u = await login(uniq("own", "a.com"), "owner");
    const { g, seen } = gate(ok("qualified"));
    await step(u.userId, "published_artifact", g);
    expect(seen).toHaveLength(0);
    await step(u.userId, "connected_agent", g);
    expect(seen).toHaveLength(1);
  });
});

describe("through the real routes", () => {
  const publishReq = (cookie: string) =>
    new Request(`http://app.localhost${R.artifacts}`, {
      method: "POST",
      headers: {
        cookie,
        "x-oa-request": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Hello",
        format: "markdown",
        content: "x",
      }),
    });

  it("a REST publish by the owner calls once, in waitUntil, and answers as before", async () => {
    const u = await login(uniq("own", "a.com"), "owner");
    const { g, seen } = gate(ok("qualified"));
    const c = createTrackedExecutionContext({ LOGIN: g });
    const waited: Promise<unknown>[] = [];
    const orig = c.waitUntil.bind(c);
    c.waitUntil = (p) => {
      waited.push(p);
      orig(p);
    };
    const r = await app.fetch(publishReq(u.cookie), E, c as never);
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ title: "Hello" });
    await Promise.all(waited);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body.event).toBe("published_artifact");
    expect((await marker(SETTLED_KEY))?.value).toBe(String(T0));
    // The next publish makes no call.
    const r2 = await fetchAndWait(app, publishReq(u.cookie), E, { LOGIN: g });
    expect(r2.status).toBe(201);
    expect(seen).toHaveLength(1);
  });

  it("a refusing gate never changes the publish response", async () => {
    const u = await login(uniq("own", "a.com"), "owner");
    for (const a of [refuse(404, "not_found"), "throw"] as Answer[]) {
      resetReferralQualifyMemo();
      await env.DB.prepare(
        "delete from settings where key like 'referral:%'",
      ).run();
      const { g, seen } = gate(a);
      const r = await fetchAndWait(app, publishReq(u.cookie), E, { LOGIN: g });
      expect(r.status).toBe(201);
      expect(seen).toHaveLength(1);
    }
  });

  it("a member's REST publish makes no call", async () => {
    const u = await login(uniq("mem", "a.com"), "member");
    const { g, seen } = gate(ok("qualified"));
    const r = await fetchAndWait(app, publishReq(u.cookie), E, { LOGIN: g });
    expect(r.status).toBe(201);
    expect(seen).toHaveLength(0);
  });

  it("an agent's first connect with the owner's token calls once; a member's token never", async () => {
    const o = await login(uniq("own", "a.com"), "owner");
    const m = await login(uniq("mem", "a.com"), "member");
    const get = (token: string, g: object) =>
      fetchAndWait(
        app,
        new Request(`http://app.localhost${R.artifacts}`, {
          headers: { authorization: `Bearer ${token}`, "x-oa-request": "1" },
        }),
        E,
        { LOGIN: g },
      );
    const { g, seen } = gate(ok("not_referred"));
    const mt = await createPat(env, m.userId, "m");
    expect((await get(mt.token, g)).status).toBe(200);
    expect(seen).toHaveLength(0);
    const ot = await createPat(env, o.userId, "o");
    expect((await get(ot.token, g)).status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body.event).toBe("connected_agent");
    expect((await get(ot.token, g)).status).toBe(200);
    expect(seen).toHaveLength(1);
  });
});
