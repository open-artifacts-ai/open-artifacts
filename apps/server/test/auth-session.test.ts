import { env } from "cloudflare:workers";
import { AUTH, R } from "@oa/shared";
import type { Hono } from "hono";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { deriveKey, secretProblems } from "../src/auth/keys.js";
import {
  buildAuthorizeRedirect,
  handleCallback,
  LEGACY_KEY_UNTIL,
  OidcStateError,
  stateCookieName,
} from "../src/auth/oidc.js";
import type { OidcProvider } from "../src/auth/providers/types.js";
import { mw } from "../src/auth/route-policy.js";
import {
  REVOKED_SESSION_SWEEP_BATCH,
  readSession,
  sessionCookie,
  sessionCookieName,
  sessionGenerationValid,
  signSession,
  sweepRevokedSessions,
} from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import { type AppVariables, session } from "../src/http/middleware.js";
import { b64urlEncode, hmacSign, hmacVerify } from "../src/util/crypto.js";
import { direct, trial } from "./auth-helpers.js";
import { login } from "./helpers.js";

// P2 Task 2: provider interface, derived-key cookies, session epoch and tenant.
const UID = "abcdefghjkmnpqrs";
const now = 1_700_000_000_000;
it("provider-off ends only its sessions and re-enabling requires a fresh session", async () => {
  const { setProviderEnabled } = await import(
    "../src/auth/provider-sessions.js"
  );
  const e = direct({
    APPLE_CLIENT_ID: "com.example.oa",
    APPLE_CLIENT_SECRET: "apple-secret",
  });
  await setProviderEnabled(e, "apple", true, { kind: "user", id: UID });
  const apple = await signSession(e, UID, now, { provider: "apple", epoch: 0 });
  const google = await signSession(e, UID, now, {
    provider: "google",
    epoch: 0,
  });
  expect(await readSession(e, apple, now)).toBeTruthy();
  await setProviderEnabled(e, "apple", false, { kind: "user", id: UID });
  expect(await readSession(e, apple, now)).toBeNull();
  expect(await readSession(e, google, now)).toBeTruthy();
  await setProviderEnabled(e, "apple", true, { kind: "user", id: UID });
  expect(await readSession(e, apple, now)).toBeNull();
  expect(
    await readSession(
      e,
      await signSession(e, UID, now, { provider: "apple", epoch: 0 }),
      now,
    ),
  ).toBeTruthy();
});

it("removing a link-only provider secret fails closed in readSession and sessionGenerationValid even when listed in AUTH_PROVIDERS", async () => {
  await env.DB.prepare(
    "delete from settings where key = 'auth.provider-generation.github'",
  ).run();
  const configured = direct({
    AUTH_PROVIDERS: "google,email,github",
    GITHUB_CLIENT_ID: "gh-cid",
    GITHUB_CLIENT_SECRET: "gh-secret",
  });
  const token = await signSession(configured, UID, now, {
    provider: "github",
    epoch: 0,
  });
  const parsed = await readSession(configured, token, now);
  expect(parsed).toMatchObject({ uid: UID, p: "github", g: "env" });

  const secretRemoved = direct({
    AUTH_PROVIDERS: "google,email,github",
    GITHUB_CLIENT_ID: "gh-cid",
    GITHUB_CLIENT_SECRET: undefined,
  });
  expect(await readSession(secretRemoved, token, now)).toBeNull();
  expect(
    await sessionGenerationValid(
      secretRemoved,
      parsed as NonNullable<typeof parsed>,
    ),
  ).toBe(false);
  await expect(
    signSession(secretRemoved, UID, now, { provider: "github", epoch: 0 }),
  ).rejects.toThrow("Sign-in method is disabled");
});
const WEEK = 7 * 86400_000;
const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
const SESSION = sessionCookieName(env);

const legacySign = async (payload: object) => {
  const p = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  return `${p}.${await hmacSign(env.SESSION_SECRET, p)}`;
};
const derivedSign = async (payload: object) => {
  const p = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  return `${p}.${await hmacSign(await deriveKey(env, "oa:session"), p)}`;
};

const probe = createApp(
  (a) => {
    const g = a as unknown as Hono<{ Bindings: Env; Variables: AppVariables }>;
    g.use("/probe", mw(session()));
    g.get("/probe", (c) =>
      c.json({
        user: c.var.user?.id ?? null,
        method: c.var.authMethod,
        exp: c.var.sessionExp,
      }),
    );
  },
  // The route gate (P3 T5) needs a rule for a test-only route.
  { "GET /probe": { public: "test session probe" } },
);
const who = async (value: string, e: Env = env) =>
  (await (
    await probe.fetch(
      new Request("http://app.localhost/probe", {
        headers: { cookie: `${SESSION}=${value}` },
      }),
      e,
      ctx,
    )
  ).json()) as {
    user: string | null;
    method: string | null;
    exp: number | null;
  };

describe("session payload", () => {
  it("signSession keeps positional now and writes iat, p, e", async () => {
    const v = await signSession(env, UID, now, {
      provider: "access",
      epoch: 0,
    });
    expect(await readSession(env, v, now + 1)).toMatchObject({
      uid: UID,
      exp: now + 30 * 86400_000,
      iat: now,
      p: "access",
      e: 0,
    });
  });

  it("carries provider, tenant, epoch and a custom max age", async () => {
    const v = await signSession(env, UID, now, {
      provider: "google",
      tenant: "a.com",
      epoch: 3,
      maxAgeS: 86400,
    });
    expect(await readSession(env, v, now + 1)).toMatchObject({
      uid: UID,
      exp: now + 86400_000,
      iat: now,
      p: "google",
      t: "a.com",
      e: 3,
    });
  });

  it("is signed with the derived key, not the raw secret", async () => {
    const [p, sig] = (
      await signSession(env, UID, now, { provider: "access", epoch: 0 })
    ).split(".") as [string, string];
    expect(await hmacVerify(await deriveKey(env, "oa:session"), p, sig)).toBe(
      true,
    );
    expect(await hmacVerify(env.SESSION_SECRET, p, sig)).toBe(false);
  });

  it("legacy raw-secret cookies read until LEGACY_KEY_UNTIL, then not", async () => {
    const old = await legacySign({ uid: UID, exp: LEGACY_KEY_UNTIL + WEEK });
    expect(await readSession(env, old, LEGACY_KEY_UNTIL - 1)).toMatchObject({
      uid: UID,
      exp: LEGACY_KEY_UNTIL + WEEK,
      iat: LEGACY_KEY_UNTIL,
      p: "access",
      e: 0,
    });
    expect(await readSession(env, old, LEGACY_KEY_UNTIL)).toBeNull();
  });

  it("rejects validly signed payloads with a bad provider, tenant, epoch or sid", async () => {
    for (const extra of [
      { p: "saml" },
      { t: 5 },
      { e: -1 },
      { e: 1.5 },
      { e: "1" },
      { sid: "" },
      { sid: 123 },
    ])
      expect(
        await readSession(
          env,
          await derivedSign({ uid: UID, exp: now + 1000, ...extra }),
          now,
        ),
      ).toBeNull();
  });

  it("sessionCookie takes Max-Age as a parameter", () => {
    expect(sessionCookie("v", env, 86400)).toContain("Max-Age=86400");
    expect(sessionCookie("v", env)).toContain("Max-Age=2592000");
  });
});

describe("session middleware", () => {
  const setEpoch = (id: string, e: number) =>
    env.DB.prepare("update users set session_epoch = ? where id = ?")
      .bind(e, id)
      .run();

  it("sets authMethod and sessionExp from the cookie", async () => {
    const { userId } = await login("t2-who@a.com");
    const v = await signSession(env, userId, Date.now(), {
      provider: "dev",
      epoch: 0,
    });
    const r = await who(v);
    expect(r.user).toBe(userId);
    expect(r.method).toBe("dev");
    expect(r.exp).toBe((await readSession(env, v))?.exp);
  });

  it("an epoch bump ends the session", async () => {
    const { userId } = await login("t2-bump@a.com");
    const v = await signSession(env, userId, Date.now(), {
      provider: "access",
      epoch: 0,
    });
    expect((await who(v)).user).toBe(userId);
    await setEpoch(userId, 1);
    expect(await who(v)).toEqual({ user: null, method: null, exp: null });
  });

  it("N2: an epoch-1 session for an epoch-1 user is accepted; epoch 0 is not", async () => {
    const { userId } = await login("t2-n2@a.com");
    await setEpoch(userId, 1);
    const ok = await signSession(env, userId, Date.now(), {
      provider: "access",
      epoch: 1,
    });
    const stale = await signSession(env, userId, Date.now(), {
      provider: "access",
      epoch: 0,
    });
    expect((await who(ok)).user).toBe(userId);
    expect((await who(stale)).user).toBeNull();
  });

  it("a session whose tenant left AUTH_DOMAINS is rejected", async () => {
    const { userId } = await login("t2-tenant@a.com");
    const v = await signSession(env, userId, Date.now(), {
      provider: "google",
      epoch: 0,
      tenant: "a.com",
    });
    expect((await who(v, direct())).user).toBe(userId);
    expect((await who(v, direct({ AUTH_DOMAINS: "b.com" }))).user).toBeNull();
  });

  it("N4: a domain code session ends once Google is enabled", async () => {
    const { userId } = await login("t2-n4@a.com");
    const v = await signSession(env, userId, Date.now(), {
      provider: "code",
      epoch: 0,
      tenant: "a.com",
    });
    expect((await who(v, trial())).user).toBe(userId);
    expect((await who(v, direct())).user).toBeNull();
  });
});

describe("rolling browser sessions", () => {
  const app = createApp();
  const day = 86_400_000;
  const call = (path: string, value: string, method = "GET", csrf = true) =>
    app.fetch(
      new Request(`http://app.localhost${path}`, {
        method,
        headers: {
          cookie: `${SESSION}=${value}`,
          ...(csrf ? { "x-oa-request": "1" } : {}),
        },
      }),
      env,
      ctx,
    );
  const refreshed = (res: Response) =>
    res.headers
      .getSetCookie()
      .find((line) => line.startsWith(`${SESSION}=`))
      ?.split(";")[0]
      ?.slice(SESSION.length + 1);

  afterEach(() => vi.useRealTimers());

  it.each(["current", "seven-day legacy"])(
    "logout revokes every copy of a %s session, including its renewal",
    async (format) => {
      const { userId } = await login(`rolling-${format.split(" ")[0]}@x.com`);
      const start = Date.now();
      vi.useFakeTimers({ now: start, toFake: ["Date"] });
      const claims = { provider: "google", epoch: 0, authAt: start } as const;
      const first =
        format === "current"
          ? await signSession(env, userId, start, claims)
          : await derivedSign({
              uid: userId,
              exp: start + WEEK,
              iat: start,
              a: start,
              p: "google",
              e: 0,
            });
      const other = await signSession(env, userId, start, claims);
      vi.setSystemTime(start + day - 1);
      expect(refreshed(await call(R.me, first))).toBeUndefined();
      vi.setSystemTime(start + day);
      const res = await call(R.me, first);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        auth: { expiresAt: new Date(start + 31 * day).toISOString() },
      });
      expect(res.headers.get("cache-control")).toContain("no-store");
      const renewed = refreshed(res);
      expect(renewed).toBeTruthy();
      if (!renewed) throw new Error("Missing session cookie");
      expect(await readSession(env, renewed)).toMatchObject({
        sid: (await readSession(env, first))?.sid,
        iat: start,
        a: start,
        renewedAt: start + day,
        exp: start + 31 * day,
      });
      expect(refreshed(await call(R.me, renewed))).toBeUndefined();
      expect((await call(AUTH.logout, first, "POST", false)).status).toBe(403);
      expect((await call(R.me, first)).status).toBe(200);
      const logout = await call(AUTH.logout, first, "POST");
      expect(logout.status).toBe(204);
      expect(logout.headers.getSetCookie()).toHaveLength(1);
      for (const value of [first, renewed]) {
        expect((await call(R.me, value)).status).toBe(401);
        expect((await call(R.artifacts, value)).status).toBe(401);
      }
      expect((await call(R.me, other)).status).toBe(200);
    },
  );

  it.each(["suspend", "bump epoch"])(
    "refuses renewal after %s",
    async (change) => {
      const { userId } = await login(
        change === "suspend" ? "suspend@x.com" : "bump@x.com",
      );
      const start = Date.now();
      vi.useFakeTimers({ now: start, toFake: ["Date"] });
      const first = await signSession(env, userId, start, {
        provider: "google",
        epoch: 0,
      });
      vi.setSystemTime(start + day);
      const renewed = refreshed(await call(R.me, first));
      if (!renewed) throw new Error("Missing session cookie");
      if (change === "suspend") {
        await env.DB.prepare(
          "update users set status = 'suspended' where id = ?",
        )
          .bind(userId)
          .run();
      } else {
        await env.DB.prepare(
          "update users set session_epoch = session_epoch + 1 where id = ?",
        )
          .bind(userId)
          .run();
      }
      vi.setSystemTime(start + 2 * day);
      const denied = await call(R.me, renewed);
      expect(denied.status).toBe(401);
      expect(refreshed(denied)).toBeUndefined();
    },
  );

  it("renews past the original expiry, expires after inactivity, and respects fixed TTLs", async () => {
    const { userId } = await login("idle@x.com");
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
    const options = { provider: "google", epoch: 0 } as const;
    const first = await signSession(env, userId, start, options);
    const fixed = await signSession(env, userId, start, {
      ...options,
      maxAgeS: 86400,
    });
    vi.setSystemTime(start + day);
    expect((await call(R.me, fixed)).status).toBe(401);
    vi.setSystemTime(start + 29 * day);
    const renewed = refreshed(await call(R.me, first));
    if (!renewed) throw new Error("Missing session cookie");
    vi.setSystemTime(start + 30 * day);
    expect((await call(R.me, first)).status).toBe(401);
    expect((await call(R.me, renewed)).status).toBe(200);
    vi.setSystemTime(start + 59 * day);
    expect((await call(R.me, renewed)).status).toBe(401);
  });

  it("fails closed with 5xx when D1 revoked_sessions lookup fails", async () => {
    const { userId } = await login("revoked-db-fail@x.com");
    const cookie = await signSession(env, userId, Date.now(), {
      provider: "google",
      epoch: 0,
    });
    const failingDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("revoked_sessions")) {
              throw new Error("D1 revoked_sessions lookup unavailable");
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const failingEnv = { ...env, DB: failingDb } as Env;
    await expect(readSession(failingEnv, cookie)).rejects.toThrow(
      "D1 revoked_sessions lookup unavailable",
    );
    const res = await app.fetch(
      new Request(`http://app.localhost${R.me}`, {
        headers: { cookie: `${SESSION}=${cookie}` },
      }),
      failingEnv,
      ctx,
    );
    expect(res.status).toBe(500);
  });

  it("24h directory sync cap still blocks a renewed rolling session whose original iat > 24h", async () => {
    const { userId } = await login("sync-cap-rolling@x.com");
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
    await env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at, directory_bound) values ('google', ?, 'x.com', ?, ?, 1)",
    )
      .bind(`sub-${userId}`, userId, start)
      .run();
    const first = await signSession(env, userId, start, {
      provider: "google",
      epoch: 0,
    });
    vi.setSystemTime(start + day);
    const ok = await call(R.me, first);
    expect(ok.status).toBe(200);
    const renewed = refreshed(ok);
    if (!renewed) throw new Error("Missing renewed session cookie");
    expect(await readSession(env, renewed, start + day)).toMatchObject({
      iat: start,
      renewedAt: start + day,
      exp: start + 31 * day,
    });
    const upsertState =
      "insert into directory_state (key, value) values (?, ?) on conflict(key) do update set value = excluded.value";
    try {
      await env.DB.batch([
        env.DB.prepare(upsertState).bind("sync.state", "backoff"),
        env.DB.prepare(upsertState).bind(
          "sync.health",
          JSON.stringify({
            state: "backoff",
            unhealthySince: start + day - 2 * 3600_000,
            lastSuccessAt: start + day - 3 * 3600_000,
          }),
        ),
      ]);
      vi.setSystemTime(start + day + 1);
      const capped = await call(R.me, renewed);
      expect(capped.status).toBe(401);
      expect(refreshed(capped)).toBeUndefined();
      // A freshly issued session (iat within 24h) is still admitted.
      const fresh = await signSession(env, userId, start + day + 1, {
        provider: "google",
        epoch: 0,
      });
      expect((await call(R.me, fresh)).status).toBe(200);
    } finally {
      await env.DB.prepare(
        "delete from directory_state where key in ('sync.state', 'sync.health')",
      ).run();
    }
  });

  it("bounds expired revoked_sessions cleanup on logout and cron and short-circuits replayed logouts", async () => {
    const { userId } = await login("bounded-cleanup@x.com");
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
    const count = async (sql: string, ...args: unknown[]) =>
      (
        await env.DB.prepare(sql)
          .bind(...args)
          .first<{ n: number }>()
      )?.n ?? 0;
    try {
      await env.DB.prepare("delete from revoked_sessions").run();
      await env.DB.batch([
        env.DB.prepare(
          "insert into revoked_sessions (sid, expires_at) with recursive i(x) as (select 1 union all select x + 1 from i where x < 150) select 'exp-logout-' || x, ? from i",
        ).bind(start - 1000),
        env.DB.prepare(
          "insert into revoked_sessions (sid, expires_at) values ('live-keep', ?)",
        ).bind(start + 10 * day),
      ]);
      const first = await signSession(env, userId, start, {
        provider: "google",
        epoch: 0,
      });
      const firstSid = (await readSession(env, first, start))?.sid;
      if (!firstSid) throw new Error("Missing sid");

      const firstLogout = await call(AUTH.logout, first, "POST");
      expect(firstLogout.status).toBe(204);
      // Bounded cleanup deletes at most 100 expired rows per logout.
      expect(
        await count(
          "select count(*) as n from revoked_sessions where sid like 'exp-logout-%'",
        ),
      ).toBe(50);
      expect(
        await count(
          "select count(*) as n from revoked_sessions where sid = 'live-keep'",
        ),
      ).toBe(1);
      const initialRow = await env.DB.prepare(
        "select expires_at from revoked_sessions where sid = ?",
      )
        .bind(firstSid)
        .first<{ expires_at: number }>();
      expect(initialRow?.expires_at).toBe(start + 30 * day);

      // Replaying an already-logged-out cookie short-circuits: does not extend
      // expires_at and does not trigger another cleanup write.
      vi.setSystemTime(start + 5 * day);
      const replayLogout = await call(AUTH.logout, first, "POST");
      expect(replayLogout.status).toBe(204);
      const afterReplay = await env.DB.prepare(
        "select expires_at from revoked_sessions where sid = ?",
      )
        .bind(firstSid)
        .first<{ expires_at: number }>();
      expect(afterReplay?.expires_at).toBe(start + 30 * day);
      expect(
        await count(
          "select count(*) as n from revoked_sessions where sid like 'exp-logout-%'",
        ),
      ).toBe(50);

      // Daily cron sweep deletes expired rows in bounded batches.
      const extraExpired = REVOKED_SESSION_SWEEP_BATCH + 50;
      await env.DB.prepare(
        "insert into revoked_sessions (sid, expires_at) with recursive i(x) as (select 1 union all select x + 1 from i where x < ?) select 'exp-cron-' || x, ? from i",
      )
        .bind(extraExpired, start)
        .run();
      const firstSweep = await sweepRevokedSessions(env, start + 5 * day);
      expect(firstSweep).toBe(REVOKED_SESSION_SWEEP_BATCH);
      expect(
        await count(
          "select count(*) as n from revoked_sessions where expires_at <= ?",
          start + 5 * day,
        ),
      ).toBe(100);
      const secondSweep = await sweepRevokedSessions(env, start + 5 * day);
      expect(secondSweep).toBe(100);
      expect(
        await count(
          "select count(*) as n from revoked_sessions where expires_at <= ?",
          start + 5 * day,
        ),
      ).toBe(0);
      expect(
        await count(
          "select count(*) as n from revoked_sessions where sid in ('live-keep', ?)",
          firstSid,
        ),
      ).toBe(2);
    } finally {
      await env.DB.prepare("delete from revoked_sessions").run();
    }
  });
});

describe("SESSION_SECRET shorter than 32 characters", () => {
  const short = { ...env, SESSION_SECRET: "s".repeat(20) } as Env;

  it("still logs in on the DERIVED key (no raw fallback, no 500)", async () => {
    const { userId } = await login("t2-short@a.com");
    const v = await signSession(short, userId, Date.now(), {
      provider: "access",
      epoch: 0,
    });
    const [p, sig] = v.split(".") as [string, string];
    // HKDF accepts any length; the raw secret no longer signs anything.
    expect(await hmacVerify(short.SESSION_SECRET, p, sig)).toBe(false);
    expect((await who(v, short)).user).toBe(userId);
  });

  it("a pre-upgrade cookie signed with the short raw secret is refused", async () => {
    const { userId } = await login("t2-short-old@a.com");
    const p = b64urlEncode(
      new TextEncoder().encode(
        JSON.stringify({ uid: userId, exp: Date.now() + 60_000 }),
      ),
    );
    const old = `${p}.${await hmacSign(short.SESSION_SECRET, p)}`;
    expect((await who(old, short)).user).toBeNull();
  });

  it("state cookies use the derived key too", async () => {
    const id = "access" as const;
    const r = await buildAuthorizeRedirect(
      short,
      {
        id,
        callbackPath: "/cb",
        authorizeUrl: (_e, a) => `https://idp.test/?state=${a.state}`,
        redeem: async () => ({
          provider: id,
          emailVerified: true,
          subject: "s",
          email: "x@a.com",
          name: null,
          tenant: null,
        }),
      },
      "/n",
    );
    const state = new URL(r.location).searchParams.get("state") as string;
    const value = r.stateCookie.split(";")[0]?.split("=").slice(1).join("=");
    const cookie = `${await stateCookieName(short, state)}=${value}`;
    await expect(
      handleCallback(
        short,
        {
          id,
          callbackPath: "/cb",
          authorizeUrl: () => "",
          redeem: async () => ({
            provider: id,
            emailVerified: true,
            subject: "s",
            email: "x@a.com",
            name: null,
            tenant: null,
          }),
        },
        new Request(`http://app.localhost/cb?state=${state}&code=c`, {
          headers: { cookie },
        }),
      ),
    ).resolves.toMatchObject({ next: "/n" });
  });

  it("the weak secret is not advertised on public /healthz (setup/admins only)", async () => {
    const app = createApp();
    const h = (e: Env) =>
      app.fetch(new Request("http://app.localhost/healthz"), e, ctx);
    expect(await (await h(short)).json()).not.toHaveProperty("problems");
    // The problem text still exists for setup and the admin surface.
    expect(secretProblems(short)).toEqual([
      "SESSION_SECRET shorter than 32 characters; rotate it",
    ]);
    expect(secretProblems(env)).toEqual([]);
  });
});

describe("provider interface and state", () => {
  const redeem = vi.fn(async () => ({
    provider: "access" as const,
    emailVerified: true,
    subject: "sub",
    email: "x@a.com",
    name: null,
    tenant: null,
  }));
  const stub = (id: "access" | "google"): OidcProvider => ({
    id,
    callbackPath: `/cb/${id}`,
    authorizeUrl: (_e, a) => `https://idp.test/auth?state=${a.state}`,
    redeem,
  });
  const start = async (id: "access" | "google") => {
    const r = await buildAuthorizeRedirect(env, stub(id), "/next");
    const state = new URL(r.location).searchParams.get("state") as string;
    const value = r.stateCookie.split(";")[0]?.split("=").slice(1).join("=");
    return { state, cookie: `${await stateCookieName(env, state)}=${value}` };
  };
  const cb = (state: string, cookie: string) =>
    new Request(`http://app.localhost/cb?state=${state}&code=c`, {
      headers: { cookie },
    });
  afterEach(() => {
    redeem.mockClear();
    vi.useRealTimers();
  });

  it("the provider builds the authorize URL; the state cookie names it", async () => {
    const { state, cookie } = await start("google");
    await expect(
      handleCallback(env, stub("google"), cb(state, cookie)),
    ).resolves.toMatchObject({ email: "x@a.com", next: "/next" });
    expect(redeem).toHaveBeenCalledOnce();
  });

  it("mix-up: a google state is refused by the access callback, no redeem", async () => {
    const { state, cookie } = await start("google");
    await expect(
      handleCallback(env, stub("access"), cb(state, cookie)),
    ).rejects.toBeInstanceOf(OidcStateError);
    expect(redeem).not.toHaveBeenCalled();
  });

  it("a state cookie without p (before P2) reads as access", async () => {
    const st = {
      state: "s".repeat(43),
      nonce: "n",
      verifier: "v",
      next: "/old",
      exp: Date.now() + 60_000,
    };
    const p = b64urlEncode(new TextEncoder().encode(JSON.stringify(st)));
    const value = `${p}.${await hmacSign(await deriveKey(env, "oa:oidc-state"), p)}`;
    const cookie = `${await stateCookieName(env, st.state)}=${value}`;
    await expect(
      handleCallback(env, stub("access"), cb(st.state, cookie)),
    ).resolves.toMatchObject({ next: "/old" });
    await expect(
      handleCallback(env, stub("google"), cb(st.state, cookie)),
    ).rejects.toBeInstanceOf(OidcStateError);
  });

  it("legacy raw-secret state cookies are refused after LEGACY_KEY_UNTIL", async () => {
    vi.useFakeTimers({ now: LEGACY_KEY_UNTIL + 1, toFake: ["Date"] });
    const st = {
      state: "t".repeat(43),
      nonce: "n",
      verifier: "v",
      next: "/",
      exp: Date.now() + 60_000,
    };
    const p = b64urlEncode(new TextEncoder().encode(JSON.stringify(st)));
    const value = `${p}.${await hmacSign(env.SESSION_SECRET, p)}`;
    const cookie = `${await stateCookieName(env, st.state)}=${value}`;
    await expect(
      handleCallback(env, stub("access"), cb(st.state, cookie)),
    ).rejects.toBeInstanceOf(OidcStateError);
  });
});

describe("Access callback route", () => {
  const app = createApp();
  let res: Response;
  beforeAll(async () => {
    res = await app.fetch(
      new Request(`http://app.localhost${AUTH.callback}?state=s&code=c`),
      env,
      ctx,
    );
  });

  it("sends Referrer-Policy: no-referrer", () => {
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("is 404 when access is not enabled", async () => {
    const r = await app.fetch(
      new Request(`http://app.localhost${AUTH.callback}?state=s&code=c`),
      direct(),
      ctx,
    );
    expect(r.status).toBe(404);
  });
});
