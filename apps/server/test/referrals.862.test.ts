// open-artifacts-cloud#862 Slice 3: the owner's referral invites, read and
// changed through the LoginGate (cloud#881's three fixed paths). Fake gate
// only: no staging, no prod.
import { env } from "cloudflare:workers";
import { publicFromPkcs8, verifyRequest } from "@oa/auth-core";
import { R, ReferralsViewSchema } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import { inviterName } from "../src/routes/referrals.js";
import {
  REFERRAL_CREATE_PATH,
  REFERRAL_LIST_PATH,
  REFERRAL_REVOKE_PATH,
} from "../src/services/referrals.js";
import { direct, TEST_BROKER_KEY, uniq } from "./auth-helpers.js";
import { errOf, fetchAndWait, login } from "./helpers.js";

const app = createApp();
const FLAG_ON = "billing.referral_invites=true";
const hostedEnv = (over: Partial<Env> = {}) =>
  direct({
    HOSTED: "1",
    BROKER_SIGNING_KEY: TEST_BROKER_KEY,
    FLAG_OVERRIDES: FLAG_ON,
    ...over,
  }) as Env;
const H = hostedEnv();

/** A browser session cookie, as a Google sign-in makes. */
async function person(role: "owner" | "admin" | "member") {
  const u = await login(uniq(role, "acme.io"), role);
  const row = await env.DB.prepare(
    "select session_epoch e from users where id = ?",
  )
    .bind(u.userId)
    .first<{ e: number }>();
  const now = Date.now();
  return `${sessionCookieName(env)}=${await signSession(env, u.userId, now, {
    provider: "google",
    epoch: row?.e ?? 0,
    authAt: now,
  })}`;
}

type Seen = { path: string; body: Record<string, unknown>; ok: boolean };
type Answer = { status: number; body: unknown; gate?: true };
/** A fake gate: answers in order, then the default list; records each call and checks its signature. */
function gate(answers: Answer[] = [], list: unknown = LIST) {
  const seen: Seen[] = [];
  const g = {
    async fetch(req: Request): Promise<Response> {
      const path = new URL(req.url).pathname;
      const text = await req.text();
      const kid = req.headers.get("x-oa-kid") ?? "";
      const sig = req.headers.get("x-oa-sig") ?? "";
      const ok = await verifyRequest(
        await publicFromPkcs8(TEST_BROKER_KEY),
        path,
        kid,
        text,
        sig,
      ).catch(() => false);
      seen.push({ path, body: JSON.parse(text), ok: ok === true });
      const a = answers.shift() ?? { status: 200, body: list };
      return Response.json(a.body, {
        status: a.status,
        headers: a.gate ? { "x-oa-gate": "1" } : {},
      });
    },
  };
  return { g, seen };
}

const T = Date.UTC(2026, 11, 3);
const DAY = 86_400_000;
const LIST = {
  invites: [
    {
      code: "OA-AAAA",
      invited_email: null,
      status: "pending",
      created_at: T + 4 * DAY,
    },
    {
      code: "OA-BBBB",
      invited_email: "ana@studio.io",
      status: "pending",
      created_at: T,
    },
    {
      code: "OA-CCCC",
      invited_email: null,
      status: "claimed",
      created_at: T - DAY,
    },
    {
      code: "OA-DDDD",
      invited_email: "sam@x.io",
      status: "claimed",
      created_at: T - 2 * DAY,
    },
    {
      code: "OA-EEEE",
      invited_email: "old@x.io",
      status: "revoked",
      created_at: T - 3 * DAY,
    },
  ],
  claims: [
    {
      id: 7,
      code: "OA-CCCC",
      invitee_email: "kai@y.io",
      status: "joined",
      qualifying_event: null,
      qualified_at: null,
      created_at: T + 2 * DAY,
    },
    {
      id: 8,
      code: "OA-DDDD",
      invitee_email: "sam@x.io",
      status: "qualified",
      qualifying_event: "publish",
      qualified_at: T + DAY,
      created_at: T,
    },
  ],
  credits: [
    { claim_id: 8, amount_cents: 100, status: "banked", created_at: T + DAY },
  ],
  quota: { max: 6, used: 4, left: 2 },
  linkBase: "https://open-artifacts.com/i/",
};

const req = (
  e: Env,
  cookie: string,
  method: "GET" | "POST",
  path: string,
  body?: object,
  props?: Record<string, unknown>,
) =>
  fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, {
      method,
      headers: {
        cookie,
        "x-oa-request": "1",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    e,
    props,
  );

describe("flag off (fail closed)", () => {
  it("404s every route for the owner, even with the gate, and never calls it", async () => {
    const cookie = await person("owner");
    const { g, seen } = gate();
    const off = hostedEnv({ FLAG_OVERRIDES: "" });
    for (const [m, p, b] of [
      ["GET", R.referrals, undefined],
      ["POST", R.referralInvites, {}],
      ["POST", R.referralRevoke, { code: "OA-AAAA" }],
    ] as const) {
      const r = await req(off, cookie, m, p, b, { LOGIN: g });
      expect(r.status).toBe(404);
    }
    expect(seen).toEqual([]);
  });
});

describe("flag on", () => {
  it("answers the owner's view: states, links and credits, from one signed /referrals/list call", async () => {
    const cookie = await person("owner");
    const { g, seen } = gate();
    const r = await req(H, cookie, "GET", R.referrals, undefined, { LOGIN: g });
    expect(r.status).toBe(200);
    const v = ReferralsViewSchema.parse(await r.json());
    expect(v.quota).toEqual({ max: 6, used: 4, left: 2 });
    expect(v.invites.map((i) => [i.code, i.state])).toEqual([
      ["OA-AAAA", "unused"],
      ["OA-BBBB", "unused"],
      ["OA-CCCC", "joined"],
      ["OA-DDDD", "earned"],
      ["OA-EEEE", "revoked"],
    ]);
    const sam = v.invites[3];
    expect(sam).toMatchObject({
      sentTo: "sam@x.io",
      joinedAs: "sam@x.io",
      event: "publish",
      link: "https://open-artifacts.com/i/OA-DDDD",
      earnedAt: new Date(T + DAY).toISOString(),
    });
    expect(v.invites[2]).toMatchObject({ sentTo: null, joinedAs: "kai@y.io" });
    expect(v.credits).toEqual([
      {
        id: "8",
        status: "banked",
        amountCents: 100,
        earnedAt: new Date(T + DAY).toISOString(),
        who: "sam@x.io",
        event: "publish",
      },
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe(REFERRAL_LIST_PATH);
    expect(seen[0]?.ok).toBe(true);
    // The gate stamps the install; the body names neither install nor owner.
    expect(Object.keys(seen[0]?.body ?? {}).sort()).toEqual(["nonce", "ts"]);
  });

  it("404s an admin, a member, and a self-hosted owner; never calls the gate", async () => {
    const { g, seen } = gate();
    for (const role of ["admin", "member"] as const) {
      const r = await req(
        H,
        await person(role),
        "GET",
        R.referrals,
        undefined,
        {
          LOGIN: g,
        },
      );
      expect(r.status).toBe(404);
    }
    const selfHost = hostedEnv({ HOSTED: undefined });
    const r = await req(
      selfHost,
      await person("owner"),
      "GET",
      R.referrals,
      undefined,
      { LOGIN: g },
    );
    expect(r.status).toBe(404);
    expect(seen).toEqual([]);
  });

  it("404s a bearer token, even the owner's", async () => {
    const { g, seen } = gate();
    const r = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.referrals}`, {
        headers: { authorization: "Bearer oa_pat_nope" },
      }),
      H,
      { LOGIN: g },
    );
    expect([401, 404]).toContain(r.status);
    expect(seen).toEqual([]);
  });

  it("is 503 referrals_unavailable with no gate, a platform 404, a gate refusal or a bad answer", async () => {
    const cookie = await person("owner");
    const noGate = await req(H, cookie, "GET", R.referrals);
    expect(noGate.status).toBe(503);
    expect(await errOf(noGate)).toMatchObject({
      code: "referrals_unavailable",
    });
    for (const a of [
      { status: 404, body: { error: "not_found" } },
      { status: 404, body: { error: "no_owner" } },
      { status: 404, body: { error: "not_found" }, gate: true as const },
      { status: 200, body: { invites: "nope" } },
      { status: 200, body: { ...LIST, linkBase: "javascript:alert(1)//i/" } },
    ]) {
      const { g } = gate([a]);
      const r = await req(H, cookie, "GET", R.referrals, undefined, {
        LOGIN: g,
      });
      expect(r.status).toBe(503);
      expect(await errOf(r)).toMatchObject({ code: "referrals_unavailable" });
    }
  });

  it("creates an emailed invite with the owner's name, never their address, and answers the fresh list", async () => {
    const cookie = await person("owner");
    const { g, seen } = gate([
      {
        status: 201,
        body: {
          code: "OA-NEW",
          email: "alex@co.io",
          quota: { max: 6, used: 5, left: 1 },
        },
      },
    ]);
    const r = await req(
      H,
      cookie,
      "POST",
      R.referralInvites,
      { email: " alex@co.io " },
      { LOGIN: g },
    );
    expect(r.status).toBe(201);
    ReferralsViewSchema.parse(await r.json());
    expect(seen.map((s) => s.path)).toEqual([
      REFERRAL_CREATE_PATH,
      REFERRAL_LIST_PATH,
    ]);
    const body = seen[0]?.body ?? {};
    expect(body.email).toBe("alex@co.io");
    expect(typeof body.inviterName).toBe("string");
    expect(String(body.inviterName)).not.toContain("@");
    expect(seen.every((s) => s.ok)).toBe(true);
  });

  it("inviterName keeps a real name and never passes an address", () => {
    expect(inviterName({ name: " Leo Urbina " })).toBe("Leo Urbina");
    expect(inviterName({ name: "leo@x.io" })).toBe("A friend");
    expect(inviterName({ name: "" })).toBe("A friend");
    expect(inviterName({ name: null })).toBe("A friend");
    expect(inviterName({ name: "Leo\n<b>Urbina</b>" })).toBe("Leo b Urbina /b");
    expect(inviterName({ name: "\u0000\u0007<>" })).toBe("A friend");
    expect(inviterName({ name: "x".repeat(100) })).toHaveLength(80);
  });

  it("creates a link invite with no email field", async () => {
    const cookie = await person("owner");
    const { g, seen } = gate([
      {
        status: 201,
        body: {
          code: "OA-LNK",
          email: null,
          quota: { max: 6, used: 5, left: 1 },
        },
      },
    ]);
    const r = await req(H, cookie, "POST", R.referralInvites, {}, { LOGIN: g });
    expect(r.status).toBe(201);
    expect(seen[0]?.body).not.toHaveProperty("email");
  });

  it("maps the platform's refusals to the owner's own codes", async () => {
    const cookie = await person("owner");
    for (const [error, status, code] of [
      ["invites_used", 409, "invites_used"],
      ["bad_email", 400, "bad_request"],
      ["self_invite", 400, "self_invite"],
      ["already_invited", 409, "already_invited"],
    ] as const) {
      const { g, seen } = gate([{ status, body: { error } }]);
      const r = await req(
        H,
        cookie,
        "POST",
        R.referralInvites,
        { email: "x@y.io" },
        { LOGIN: g },
      );
      expect(r.status).toBe(status);
      expect(await errOf(r)).toMatchObject({ code });
      expect(seen).toHaveLength(1);
    }
  });

  it("a gate refusal is never read as the platform's own code", async () => {
    const cookie = await person("owner");
    const { g } = gate([
      { status: 409, body: { error: "invites_used" }, gate: true },
    ]);
    const r = await req(H, cookie, "POST", R.referralInvites, {}, { LOGIN: g });
    expect(r.status).toBe(503);
  });

  it("revokes an unused invite and answers the fresh list; refuses a claimed one", async () => {
    const cookie = await person("owner");
    const ok = gate([
      { status: 200, body: { ok: true, quota: { max: 6, used: 3, left: 3 } } },
    ]);
    const r = await req(
      H,
      cookie,
      "POST",
      R.referralRevoke,
      { code: "OA-BBBB" },
      { LOGIN: ok.g },
    );
    expect(r.status).toBe(200);
    expect(ok.seen.map((s) => s.path)).toEqual([
      REFERRAL_REVOKE_PATH,
      REFERRAL_LIST_PATH,
    ]);
    expect(ok.seen[0]?.body.code).toBe("OA-BBBB");

    const claimed = gate([{ status: 409, body: { error: "not_pending" } }]);
    const c = await req(
      H,
      cookie,
      "POST",
      R.referralRevoke,
      { code: "OA-DDDD" },
      { LOGIN: claimed.g },
    );
    expect(c.status).toBe(409);
    expect(await errOf(c)).toMatchObject({ code: "invite_not_pending" });

    const missing = gate([
      { status: 404, body: { error: "invite_not_found" } },
    ]);
    const m = await req(
      H,
      cookie,
      "POST",
      R.referralRevoke,
      { code: "OA-ZZZZ" },
      { LOGIN: missing.g },
    );
    expect(m.status).toBe(404);
  });

  it("refuses a revoke with no code before calling the gate", async () => {
    const cookie = await person("owner");
    const { g, seen } = gate();
    const r = await req(H, cookie, "POST", R.referralRevoke, {}, { LOGIN: g });
    expect(r.status).toBe(400);
    expect(seen).toEqual([]);
  });
});
