import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  AUTH,
  HealthzSchema,
  type HeldSweep,
  MeSchema,
  newId,
  OAuthClientHookResultSchema,
  R,
  SyncStatusSchema,
  TEST_HOOKS,
  TEST_HOOKS_ALLOWED,
  TestSessionResultSchema,
} from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emailKey, ipKey } from "../src/auth/codes.js";
import { sessionCookieName } from "../src/auth/session.js";
import { directoryStatus } from "../src/directory/connect.js";
import {
  HEALTH_CAS,
  HK,
  instanceDirectory,
  readHealth,
  readHealthRaw,
} from "../src/directory/health.js";
import { readBinding } from "../src/directory/store.js";
import { SyncEngine } from "../src/directory/sync.js";
import type { DirectorySync } from "../src/directory/sync-do.js";
import type { Env } from "../src/env.js";
import worker from "../src/index.js";
import { revokeAllGrants } from "../src/mcp/oauth-api.js";
import { BACKFILLED_KEY, KV_WRITES_OFF_KEY } from "../src/mcp/oauth-store.js";
import { userActor } from "../src/services/audit.js";
import { SYNC_DO_NAME } from "../src/services/directory.js";
import { SYSTEM_ACTOR } from "../src/services/members.js";
import { type TestHoldIo, testHold } from "../src/test-hooks/held.js";
import {
  completeErasedCutoffFixture,
  completeStatusCutoffFixture,
  direct,
  mailer,
  seedUser,
  settlePostCutoffDemand,
  uniq,
} from "./auth-helpers.js";
import { backgroundWork } from "./drain.js";
import { login } from "./helpers.js";

// P2 Task 14: test hooks for P5's cross-tenant suite.
const KEY = "k".repeat(32);
const TD = "p5.test";
type RlCall = { key: string };
const rlCalls: RlCall[] = [];
const passRl = {
  limit: async (o: RlCall) => {
    rlCalls.push(o);
    return { success: true };
  },
} as unknown as RateLimit;
/** RL_HOOKS: the limiter a call with the right key spends. */
const hookCalls: RlCall[] = [];
const passHooksRl = {
  limit: async (o: RlCall) => {
    hookCalls.push(o);
    return { success: true };
  },
} as unknown as RateLimit;
const ON = {
  RL_HOOKS: passHooksRl,
  TEST_HOOKS: "1",
  TEST_HOOK_KEY: KEY,
  TEST_DOMAIN: TD,
  RL_ANON: passRl,
};
const tu = (local: string) => uniq(local, TD);
/**
 * A start time past every earlier audit row, with every later `Date.now()`
 * strictly later than the one before it, across the whole file: the clock is a
 * counter that never goes back (an earlier test advanced it past real time, so
 * a later one starts from where it left off), restored after each test. Audit
 * rows never tie on `at`, no earlier row is at or after a later `since`, and
 * nothing waits for the real clock to move.
 */
let ticking = false;
let fakeNow = 0;
async function freshSince(): Promise<number> {
  if (!ticking) {
    ticking = true;
    fakeNow = Math.max(Date.now(), fakeNow);
    vi.spyOn(Date, "now").mockImplementation(() => ++fakeNow);
  }
  return Date.now();
}

const auditRows = async (since: number) =>
  (
    await env.DB.prepare(
      "select actor_kind, action, target_type, target_id, detail from audit_events where at >= ? and actor_kind = 'test_hook' order by at",
    )
      .bind(since)
      .all<{
        actor_kind: string;
        action: string;
        target_type: string;
        target_id: string;
        detail: string;
      }>()
  ).results.map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
/** The standard 404 (hooks off), byte for byte. */
async function same404(r: Response) {
  const ref = await call(env, TEST_HOOKS.session, { body: {} });
  expect(r.status).toBe(404);
  expect(await r.text()).toBe(await ref.text());
  expect(r.headers.get("content-type")).toBe(ref.headers.get("content-type"));
}
/** A refusal after the key: the same 404, plus error.details.reason (and any extra details). */
async function refused404(
  r: Response,
  reason: string,
  extra: Record<string, string> = {},
) {
  const ref = await call(env, TEST_HOOKS.session, { body: {} });
  expect(r.status).toBe(404);
  expect(r.headers.get("content-type")).toBe(ref.headers.get("content-type"));
  const { error } = (await ref.json()) as { error: object };
  expect(await r.json()).toEqual({
    error: { ...error, details: { reason, ...extra } },
  });
}
afterEach(() => {
  vi.restoreAllMocks();
  ticking = false;
});

async function call(
  e: Env,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    key?: string;
    host?: string;
    scheme?: string;
    headers?: Record<string, string>;
  } = {},
) {
  const work = backgroundWork();
  const r = await worker.fetch(
    new Request(
      `${init.scheme ?? "http"}://${init.host ?? "app.localhost"}${path}`,
      {
        method: init.method ?? "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.200",
          ...(init.key ? { authorization: `Bearer ${init.key}` } : {}),
          ...init.headers,
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      },
    ) as never,
    e,
    {
      waitUntil: work.ctx.waitUntil,
      passThroughOnException() {},
    } as never,
  );
  await work.drain();
  return r;
}
/** test_otps rows holding `code` (0 when the table doesn't exist). */
const otpRows = async (code: string) =>
  (
    await env.DB.prepare("select count(*) n from test_otps where code = ?")
      .bind(code)
      .first<{ n: number }>()
      .catch(() => null)
  )?.n ?? 0;
const on = (over: Partial<Env> = {}) => ({ ...env, ...ON, ...over }) as Env;
/** A counters row at n = 7 for today's bucket (any bucket: the reset ignores it). */
const seedCounter = (key: string) =>
  env.DB.prepare(
    "insert into counters (key, n, day) values (?1, 7, 'd') on conflict (key) do update set n = 7",
  )
    .bind(key)
    .run();
const counter = async (key: string) =>
  (
    await env.DB.prepare("select n from counters where key = ?")
      .bind(key)
      .first<{ n: number }>()
  )?.n ?? null;
const hook = (e: Env, path: string, body?: unknown, key = KEY) =>
  call(e, path, { body: body ?? {}, key });

describe("activation", () => {
  it("the test build allows hooks", () => {
    expect(TEST_HOOKS_ALLOWED).toBe(true);
  });

  it("off: every method and path is the standard 404", async () => {
    const ref = await call(env, TEST_HOOKS.session, { body: {} });
    expect(ref.status).toBe(404);
    expect(await ref.json()).toEqual({
      error: { code: "not_found", message: "Not found" },
    });
    for (const method of ["GET", "POST", "PUT", "DELETE"])
      for (const p of [
        TEST_HOOKS.session,
        TEST_HOOKS.otpLatest,
        TEST_HOOKS.oauthClient,
        "/__test/x",
      ])
        expect(
          (
            await call(env, p, {
              method,
              body: method === "GET" ? undefined : {},
              key: KEY,
            })
          ).status,
        ).toBe(404);
    expect(
      (
        await call(
          { ...env, TEST_HOOKS: "0", TEST_HOOK_KEY: KEY } as Env,
          TEST_HOOKS.session,
          { body: {}, key: KEY },
        )
      ).status,
    ).toBe(404);
  });

  it("on with a 31-char key is still off", async () => {
    const short = "s".repeat(31);
    await same404(
      await hook(
        on({ TEST_HOOK_KEY: short }),
        TEST_HOOKS.session,
        { email: tu("a"), role: "member" },
        short,
      ),
    );
  });

  it("without TEST_DOMAIN the hooks are off", async () => {
    for (const d of [undefined, ""])
      await same404(
        await hook(on({ TEST_DOMAIN: d }), TEST_HOOKS.session, {
          email: tu("nd"),
          role: "member",
        }),
      );
    expect(
      HealthzSchema.parse(
        await (
          await call(on({ TEST_DOMAIN: undefined }), "/healthz", {
            method: "GET",
          })
        ).json(),
      ).testHooks,
    ).toBeUndefined();
  });

  it("a wrong or missing key gets the identical 404", async () => {
    for (const key of ["x".repeat(32), undefined])
      await same404(
        await call(on(), TEST_HOOKS.session, {
          body: { email: tu("a"), role: "member" },
          key,
        }),
      );
  });

  it("the content host is 404 even with the key", async () => {
    const r = await call(on(), TEST_HOOKS.session, {
      body: { email: tu("a"), role: "member" },
      key: KEY,
      host: env.CONTENT_HOST,
    });
    expect(r.status).toBe(404);
  });

  it("off: no D1 or KV access", async () => {
    const d = vi.spyOn(env.DB, "prepare");
    const k = vi.spyOn(env.OAUTH_KV, "get");
    await call(env, TEST_HOOKS.session, { body: {}, key: KEY });
    expect(d).not.toHaveBeenCalled();
    expect(k).not.toHaveBeenCalled();
  });
});

describe("rate limits", () => {
  const failRl = (keys: string[]) =>
    ({
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: false };
      },
    }) as unknown as RateLimit;
  const KEYS = `test:${env.APP_HOST}:198.51.100.200`;

  it("a wrong key over RL_ANON is the 404, with no D1 access", async () => {
    const keys: string[] = [];
    const d = vi.spyOn(env.DB, "prepare");
    await same404(
      await hook(
        on({ RL_ANON: failRl(keys) }),
        TEST_HOOKS.session,
        { email: tu("rl"), role: "member" },
        "x".repeat(32),
      ),
    );
    expect(keys).toEqual([KEYS]);
    expect(d).not.toHaveBeenCalled();
  });

  it("a right key over RL_HOOKS is the same 404, with no D1 access", async () => {
    const keys: string[] = [];
    const d = vi.spyOn(env.DB, "prepare");
    await same404(
      await hook(on({ RL_HOOKS: failRl(keys) }), TEST_HOOKS.session, {
        email: tu("rl"),
        role: "member",
      }),
    );
    expect(keys).toEqual([KEYS]);
    expect(d).not.toHaveBeenCalled();
  });

  it("a wrong key spends RL_ANON and never RL_HOOKS", async () => {
    rlCalls.length = 0;
    hookCalls.length = 0;
    await call(on(), TEST_HOOKS.session, { body: {}, key: "x".repeat(32) });
    await call(on(), TEST_HOOKS.session, { body: {} });
    expect(rlCalls).toHaveLength(2);
    expect(hookCalls).toHaveLength(0);
  });

  it("a right key spends RL_HOOKS and never RL_ANON", async () => {
    rlCalls.length = 0;
    hookCalls.length = 0;
    await call(on(), TEST_HOOKS.session, {
      body: { email: tu("own"), role: "member" },
      key: KEY,
    });
    expect(hookCalls).toEqual([{ key: KEYS }]);
    expect(rlCalls).toHaveLength(0);
  });

  it("a wrong key past RL_ANON is not helped by a roomy RL_HOOKS", async () => {
    const keys: string[] = [];
    hookCalls.length = 0;
    await same404(
      await hook(
        on({ RL_ANON: failRl(keys) }),
        TEST_HOOKS.session,
        { email: tu("g"), role: "member" },
        "y".repeat(32),
      ),
    );
    expect(keys).toHaveLength(1);
    expect(hookCalls).toHaveLength(0);
  });

  it("RL_HOOKS unbound: a right key spends RL_ANON, as before the binding", async () => {
    rlCalls.length = 0;
    await call(on({ RL_HOOKS: undefined }), TEST_HOOKS.session, {
      body: { email: tu("fb"), role: "member" },
      key: KEY,
    });
    expect(rlCalls).toEqual([{ key: KEYS }]);
  });

  it("RL_ANON unbound: the 404 even with the right key", async () => {
    const d = vi.spyOn(env.DB, "prepare");
    await same404(
      await hook(on({ RL_ANON: undefined }), TEST_HOOKS.session, {
        email: tu("unb"),
        role: "member",
      }),
    );
    expect(d).not.toHaveBeenCalled();
  });
});

describe("audit", () => {
  it("each call writes one audit row (hook, IP, domain) and one log line; never the key, email or cookie", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((s: unknown) => {
      lines.push(String(s));
    });
    const since = await freshSince();
    const email = tu("log");
    const r = await hook(on(), TEST_HOOKS.session, { email, role: "member" });
    const { cookie } = TestSessionResultSchema.parse(await r.json());
    await call(on(), TEST_HOOKS.otpLatest, {
      body: {},
      key: "x".repeat(32),
    });
    await hook(on(), TEST_HOOKS.session, {
      email: uniq("other", "a.com"),
      role: "member",
    });
    const rows = await auditRows(since);
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          actor_kind: "test_hook",
          action: "test_hook.session",
          target_type: "test_hook",
          target_id: "session",
          detail: {
            hook: "session",
            ip: "198.51.100.200",
            outcome: "ok",
            domain: TD,
          },
        },
        {
          actor_kind: "test_hook",
          action: "test_hook.otp_latest",
          target_type: "test_hook",
          target_id: "otp_latest",
          detail: {
            hook: "otp_latest",
            ip: "198.51.100.200",
            outcome: "denied",
          },
        },
        {
          actor_kind: "test_hook",
          action: "test_hook.session",
          target_type: "test_hook",
          target_id: "session",
          detail: {
            hook: "session",
            ip: "198.51.100.200",
            outcome: "refused",
            domain: "a.com",
          },
        },
      ]),
    );
    const ev = lines.filter((l) => l.includes("test_hook"));
    expect(ev.map((l) => JSON.parse(l).evt)).toEqual([
      "test_hook.session",
      "test_hook.denied",
      "test_hook.refused",
    ]);
    const all = lines.join("\n") + JSON.stringify(rows);
    for (const s of [KEY, email, email.split("@")[0], cookie])
      expect(all).not.toContain(s);
  });
});

describe("TEST_DOMAIN and refusals", () => {
  it("session: only an exact TEST_DOMAIN address; everything else the 404 (user_refused)", async () => {
    for (const email of [
      uniq("x", "a.com"),
      uniq("x", `sub.${TD}`),
      uniq("x", `${TD}.evil.com`),
      uniq("x", `evil${TD}`),
    ])
      await refused404(
        await hook(on(), TEST_HOOKS.session, { email, role: "member" }),
        "user_refused",
      );
    expect(
      (
        await hook(on(), TEST_HOOKS.session, {
          email: tu("ok"),
          role: "member",
        })
      ).status,
    ).toBe(200);
  });

  it("session: the owner email is refused", async () => {
    const owner = tu("owner");
    await refused404(
      await hook(on({ OWNER_EMAIL: owner }), TEST_HOOKS.session, {
        email: owner.toUpperCase(),
        role: "owner",
      }),
      "user_refused",
    );
    expect(
      await env.DB.prepare("select id from users where email = ?")
        .bind(owner)
        .first(),
    ).toBeNull();
  });

  it("session: an existing user's role is never changed; the same role is fine", async () => {
    const email = tu("exist");
    await seedUser(email, "member");
    await refused404(
      await hook(on(), TEST_HOOKS.session, { email, role: "admin" }),
      "user_refused",
    );
    expect(
      await env.DB.prepare("select role from users where email = ?")
        .bind(email)
        .first("role"),
    ).toBe("member");
    expect(
      (await hook(on(), TEST_HOOKS.session, { email, role: "member" })).status,
    ).toBe(200);
  });

  it("session: role owner is refused outright (new users cap at admin)", async () => {
    const email = tu("own");
    await refused404(
      await hook(on(), TEST_HOOKS.session, { email, role: "owner" }),
      "user_refused",
    );
    expect(
      await env.DB.prepare("select id from users where email = ?")
        .bind(email)
        .first(),
    ).toBeNull();
    expect(
      (await hook(on(), TEST_HOOKS.session, { email, role: "admin" })).status,
    ).toBe(200);
  });

  it("session: racing roles for one new address: one wins, the other is the 404, the row keeps the winner's role", async () => {
    const email = tu("race");
    const roles = ["member", "admin", "guest"] as const;
    const rs = await Promise.all(
      roles.map((role) => hook(on(), TEST_HOOKS.session, { email, role })),
    );
    const ok = rs.flatMap((r, i) => (r.status === 200 ? [roles[i]] : []));
    expect(ok).toHaveLength(1);
    for (const r of rs)
      if (r.status !== 200) await refused404(r, "user_refused");
    expect(
      await env.DB.prepare("select role from users where email = ?")
        .bind(email)
        .first("role"),
    ).toBe(ok[0]);
  });

  it("session: a suspended user is refused, not revived", async () => {
    const email = tu("susp");
    await seedUser(email, "member", { status: "suspended" });
    await refused404(
      await hook(on(), TEST_HOOKS.session, { email, role: "member" }),
      "user_refused",
    );
  });

  it("session: bad input is the 404 with bad_input; a bad route says bad_route", async () => {
    await refused404(
      await hook(on(), TEST_HOOKS.session, { email: "nope", role: "member" }),
      "bad_input",
    );
    await refused404(
      await call(on(), "/__test/x", { body: {}, key: KEY }),
      "bad_route",
    );
    await refused404(
      await call(on(), TEST_HOOKS.session, { method: "GET", key: KEY }),
      "bad_route",
    );
  });

  it("before the key verifies, a refusal has no reason (the uniform 404)", async () => {
    // Wrong key, missing key, rate limited, limiter unbound, hooks off: the
    // body is exactly the standard 404, with no details.
    const noRl = {
      limit: async () => ({ success: false }),
    } as unknown as RateLimit;
    const rs = [
      await call(on(), "/__test/x", { body: {}, key: "x".repeat(32) }),
      await call(on(), TEST_HOOKS.session, { body: { email: "nope" } }),
      await hook(on({ RL_ANON: noRl, RL_HOOKS: noRl }), TEST_HOOKS.session, {
        email: "nope",
      }),
      await hook(on({ RL_ANON: undefined }), TEST_HOOKS.session, {}),
      await hook(env, TEST_HOOKS.session, { email: "nope" }),
    ];
    for (const r of rs) {
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({
        error: { code: "not_found", message: "Not found" },
      });
    }
  });

  it("otp/latest: an address outside TEST_DOMAIN is the 404 with bad_input", async () => {
    await refused404(
      await hook(on(), TEST_HOOKS.otpLatest, { email: uniq("o", "a.com") }),
      "bad_input",
    );
  });
});

describe("hooks", () => {
  it("session: a real cookie for that role; me.auth.method is test", async () => {
    const e = on({
      AUTH_PROVIDERS: "google,email",
      AUTH_DOMAINS: "a.com",
      GOOGLE_CLIENT_ID: "c",
      GOOGLE_CLIENT_SECRET: "s",
    });
    const r = await hook(e, TEST_HOOKS.session, {
      email: tu("adm"),
      role: "admin",
    });
    expect(r.status).toBe(200);
    const { cookie } = TestSessionResultSchema.parse(await r.json());
    const me = MeSchema.parse(
      await (
        await call(e, R.me, {
          method: "GET",
          headers: { cookie: `${sessionCookieName(env)}=${cookie}` },
        })
      ).json(),
    );
    expect(me.user.role).toBe("admin");
    expect(me.auth?.method).toBe("test");
  });

  it("otp/latest: the code just sent; it verifies; then the hook 404s", async () => {
    const m = mailer();
    const e = {
      ...direct(),
      ...ON,
      TEST_DOMAIN: "x.com",
      ...m.env,
    } as Env;
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const req = await call(e, AUTH.codeRequest, {
      body: { email: guest },
      headers: { "x-oa-request": "1", "sec-fetch-site": "same-origin" },
    });
    expect(req.status).toBe(202);
    const pending =
      req.headers
        .getSetCookie()
        .find((c) => c.startsWith("oa_code="))
        ?.split(";")[0] ?? "";
    const otp = await hook(e, TEST_HOOKS.otpLatest, { email: guest });
    expect(otp.status).toBe(200);
    const { code } = (await otp.json()) as { code: string };
    expect(code).toBe(m.codeFor(guest));
    const v = await call(e, AUTH.codeVerify, {
      body: { code },
      headers: {
        "x-oa-request": "1",
        "sec-fetch-site": "same-origin",
        cookie: pending,
      },
    });
    expect(v.status).toBe(200);
    await refused404(
      await hook(e, TEST_HOOKS.otpLatest, { email: guest }),
      "no_code",
      { outcome: "used" },
    );
  });

  it("on, but a code outside TEST_DOMAIN: no plaintext copy", async () => {
    const m = mailer();
    const e = { ...direct(), ...ON, ...m.env } as Env;
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const puts = vi.spyOn(env.OAUTH_KV, "put");
    await call(e, AUTH.codeRequest, {
      body: { email: guest },
      headers: { "x-oa-request": "1", "sec-fetch-site": "same-origin" },
    });
    const code = m.codeFor(guest);
    expect(code).toBeTruthy();
    expect(JSON.stringify(puts.mock.calls)).not.toContain(code);
    expect(await otpRows(code)).toBe(0);
  });

  it("off: a full code flow writes no plaintext anywhere", async () => {
    const m = mailer();
    const e = { ...direct(), ...m.env } as Env;
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const puts = vi.spyOn(env.OAUTH_KV, "put");
    await call(e, AUTH.codeRequest, {
      body: { email: guest },
      headers: { "x-oa-request": "1", "sec-fetch-site": "same-origin" },
    });
    const code = m.codeFor(guest);
    expect(JSON.stringify(puts.mock.calls)).not.toContain(code);
    expect(await otpRows(code)).toBe(0);
    const rows = JSON.stringify(
      (
        await env.DB.prepare("select * from login_codes where email_key = ?")
          .bind(await emailKey(e, guest))
          .all()
      ).results,
    );
    expect(rows).not.toContain(code);
    expect(rows).not.toContain(guest);
  });

  it("oauth-client: a real grant for p5-oauth@TEST_DOMAIN that works on /mcp and is revocable", async () => {
    const e = on();
    const r = await hook(e, TEST_HOOKS.oauthClient);
    expect(r.status).toBe(200);
    const { accessToken, clientId } = OAuthClientHookResultSchema.parse(
      await r.json(),
    );
    expect(clientId).toBeTruthy();
    const mcp = (t: string) =>
      call(e, "/mcp", {
        scheme: "https",
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        headers: {
          authorization: `Bearer ${t}`,
          accept: "application/json, text/event-stream",
        },
      });
    expect((await mcp(accessToken)).status).toBe(200);
    const uid = (
      await env.DB.prepare("select id from users where email = ?")
        .bind(`p5-oauth@${TD}`)
        .first<{ id: string }>()
    )?.id;
    await revokeAllGrants(e, uid as string);
    expect((await mcp(accessToken)).status).toBe(401);
  });

  it("oauth-client: { resource } picks the endpoint; {} and no body give a main token; bad input and disabled memory are refused", async () => {
    const off = on();
    await refused404(
      await hook(off, TEST_HOOKS.oauthClient, { resource: "/memory/mcp" }),
      "bad_input",
    );
    const e = on({ FLAG_OVERRIDES: "memory.enabled=1" });
    const at = (path: string, t: string) =>
      call(e, path, {
        scheme: "https",
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        headers: {
          authorization: `Bearer ${t}`,
          accept: "application/json, text/event-stream",
        },
      });
    const mint = async (body?: unknown) =>
      OAuthClientHookResultSchema.parse(
        await (
          await call(e, TEST_HOOKS.oauthClient, { body, key: KEY })
        ).json(),
      ).accessToken;
    const memory = await mint({ resource: "/memory/mcp" });
    expect((await at("/memory/mcp", memory)).status).toBe(200);
    expect((await at("/mcp", memory)).status).toBe(401);
    for (const body of [undefined, {}, { resource: "/mcp" }]) {
      const main = await mint(body);
      expect((await at("/mcp", main)).status).toBe(200);
      expect((await at("/memory/mcp", main)).status).toBe(401);
    }
    for (const bad of [
      { resource: "/elsewhere" },
      { resource: "https://app.localhost/memory/mcp" },
      { resource: 1 },
      { other: true },
      { resource: "/mcp", extra: 1 },
    ])
      await refused404(await hook(e, TEST_HOOKS.oauthClient, bad), "bad_input");
  });

  it("oauth-client { resource: /memory/mcp } with OAUTH_STORE=d1 and no OAUTH_KV binding works at /memory/mcp", async () => {
    const raw = on({
      OAUTH_STORE: "d1",
      FLAG_OVERRIDES: "memory.enabled=1",
    }) as unknown as Record<string, unknown>;
    delete raw.OAUTH_KV;
    const e = raw as unknown as Env;
    await env.DB.prepare(
      "insert into settings (key, value) values (?, '1') on conflict(key) do nothing",
    )
      .bind(BACKFILLED_KEY)
      .run();
    const r = await hook(e, TEST_HOOKS.oauthClient, {
      resource: "/memory/mcp",
    });
    expect(r.status).toBe(200);
    const { accessToken } = OAuthClientHookResultSchema.parse(await r.json());
    const at = (path: string) =>
      call(e, path, {
        scheme: "https",
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: "application/json, text/event-stream",
        },
      });
    expect((await at("/memory/mcp")).status).toBe(200);
    expect((await at("/mcp")).status).toBe(401);
    await env.DB.prepare("delete from settings where key = ?")
      .bind(KV_WRITES_OFF_KEY)
      .run();
  });

  it("oauth-client with OAUTH_STORE=d1 and no OAUTH_KV binding: the grant lives in D1", async () => {
    const raw = on({ OAUTH_STORE: "d1" }) as unknown as Record<string, unknown>;
    delete raw.OAUTH_KV;
    const e = raw as unknown as Env;
    // d1 serves only after a completed KV -> D1 copy.
    await env.DB.prepare(
      "insert into settings (key, value) values (?, '1') on conflict(key) do nothing",
    )
      .bind(BACKFILLED_KEY)
      .run();
    const r = await hook(e, TEST_HOOKS.oauthClient);
    expect(r.status).toBe(200);
    const { accessToken } = OAuthClientHookResultSchema.parse(await r.json());
    const mcp = (t: string) =>
      call(e, "/mcp", {
        scheme: "https",
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        headers: {
          authorization: `Bearer ${t}`,
          accept: "application/json, text/event-stream",
        },
      });
    expect((await mcp(accessToken)).status).toBe(200);
    const uid = (
      await env.DB.prepare("select id from users where email = ?")
        .bind(`p5-oauth@${TD}`)
        .first<{ id: string }>()
    )?.id as string;
    const live = await env.DB.prepare(
      "select count(*) n from oauth_kv where key like ? and (expires_at is null or expires_at > ?)",
    )
      .bind(`grant:${uid}:%`, Math.floor(Date.now() / 1000))
      .first<{ n: number }>();
    expect(live?.n).toBeGreaterThan(0);
    await revokeAllGrants(e, uid);
    expect((await mcp(accessToken)).status).toBe(401);
    // Serving in d1 stamped KV_WRITES_OFF; the later tests serve in kv,
    // which is refused while it is set (leaving d1).
    await env.DB.prepare("delete from settings where key = ?")
      .bind(KV_WRITES_OFF_KEY)
      .run();
  });

  it("code-caps/reset: before the key, the uniform 404 and nothing deleted", async () => {
    const ik = await ipKey(env, "198.51.100.200");
    await seedCounter(`code:ip:${ik}`);
    for (const r of [
      await call(on(), TEST_HOOKS.codeCapsReset, {
        body: {},
        key: "x".repeat(32),
      }),
      await call(on(), TEST_HOOKS.codeCapsReset, { body: {} }),
      await hook(env, TEST_HOOKS.codeCapsReset, {}),
    ])
      await same404(r);
    expect(await counter(`code:ip:${ik}`)).toBe(7);
  });

  it("code-caps/reset: deletes only the caller's code:ip and code:fail buckets", async () => {
    const mine = await ipKey(env, "198.51.100.200");
    const other = await ipKey(env, "203.0.113.9");
    const keep = [
      `code:ip:${other}`,
      `code:fail:${other}`,
      `code:eip:ek1:${mine}`,
      `code:en:ek1:${mine}`,
      "code:e:ek1",
      "email:pool",
    ];
    for (const k of [`code:ip:${mine}`, `code:fail:${mine}`, ...keep])
      await seedCounter(k);
    const r = await hook(on(), TEST_HOOKS.codeCapsReset, {});
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ reset: 2 });
    expect(await counter(`code:ip:${mine}`)).toBeNull();
    expect(await counter(`code:fail:${mine}`)).toBeNull();
    for (const k of keep) expect(await counter(k)).toBe(7);
    // Again: nothing left to reset.
    expect(
      await (await hook(on(), TEST_HOOKS.codeCapsReset, {})).json(),
    ).toEqual({ reset: 0 });
  });

  it("code-caps/reset: the body must be exactly {} (no IP or key to aim it)", async () => {
    const since = await freshSince();
    for (const body of [{ ip: "203.0.113.9" }, { key: "code:ip:x" }, []])
      await refused404(
        await hook(on(), TEST_HOOKS.codeCapsReset, body),
        "bad_input",
      );
    const rows = await auditRows(since);
    expect(rows.map((r) => [r.action, r.detail.outcome])).toEqual([
      ["test_hook.code_caps_reset", "refused"],
      ["test_hook.code_caps_reset", "refused"],
      ["test_hook.code_caps_reset", "refused"],
    ]);
  });

  it("code-caps/reset: audited and rate-limited like every hook", async () => {
    const since = await freshSince();
    hookCalls.length = 0;
    await hook(on(), TEST_HOOKS.codeCapsReset, {});
    expect(hookCalls).toHaveLength(1);
    const rows = await auditRows(since);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.action).toBe("test_hook.code_caps_reset");
    expect(rows[0]?.detail).toEqual({
      hook: "code_caps_reset",
      ip: "198.51.100.200",
      outcome: "ok",
    });
    const noRl = {
      limit: async () => ({ success: false }),
    } as unknown as RateLimit;
    await same404(
      await hook(
        on({ RL_ANON: noRl, RL_HOOKS: noRl }),
        TEST_HOOKS.codeCapsReset,
        {},
      ),
    );
  });

  const groupEmail = async (id: string) =>
    (
      await env.DB.prepare(
        "select email from directory_groups where group_id = ?",
      )
        .bind(id)
        .first<{ email: string }>()
    )?.email ?? null;

  it("directory-groups: before the key, the uniform 404 and nothing written", async () => {
    const id = `test-g-${crypto.randomUUID().slice(0, 8)}`;
    const body = { groups: [{ groupId: id, email: `g@${TD}` }] };
    for (const r of [
      await call(on(), TEST_HOOKS.directoryGroups, {
        body,
        key: "x".repeat(32),
      }),
      await call(on(), TEST_HOOKS.directoryGroups, { body }),
      await hook(env, TEST_HOOKS.directoryGroups, body),
    ])
      await same404(r);
    expect(await groupEmail(id)).toBeNull();
  });

  it("directory-groups: seeds test- ids at TEST_DOMAIN emails, idempotently", async () => {
    const a = `test-g-${crypto.randomUUID().slice(0, 8)}`;
    const b = `test-g-${crypto.randomUUID().slice(0, 8)}`;
    const body = {
      groups: [
        { groupId: a, email: `${a}@${TD}` },
        { groupId: b, email: `${b}@${TD}` },
      ],
    };
    const r = await hook(on(), TEST_HOOKS.directoryGroups, body);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ seeded: 2 });
    expect(await groupEmail(a)).toBe(`${a}@${TD}`);
    expect((await hook(on(), TEST_HOOKS.directoryGroups, body)).status).toBe(
      200,
    );
    expect(await groupEmail(b)).toBe(`${b}@${TD}`);
  });

  it("directory-groups: never a non-test id or an email outside TEST_DOMAIN; a real group is untouched", async () => {
    const real = `g-${crypto.randomUUID().slice(0, 8)}`;
    await env.DB.prepare(
      "insert into directory_groups (group_id, email) values (?, 'real@corp.example')",
    )
      .bind(real)
      .run();
    const since = await freshSince();
    for (const groups of [
      [{ groupId: real, email: `x@${TD}` }],
      [{ groupId: "TEST-x", email: `x@${TD}` }],
      [{ groupId: "test-ok", email: "x@corp.example" }],
      [{ groupId: "test-ok", email: `x@sub.${TD}` }],
      [
        { groupId: "test-dup", email: `x@${TD}` },
        { groupId: "test-dup", email: `y@${TD}` },
      ],
      [],
    ])
      await refused404(
        await hook(on(), TEST_HOOKS.directoryGroups, { groups }),
        "bad_input",
      );
    await refused404(
      await hook(on(), TEST_HOOKS.directoryGroups, {
        groups: [{ groupId: "test-ok", email: `x@${TD}` }],
        extra: 1,
      }),
      "bad_input",
    );
    expect(await groupEmail(real)).toBe("real@corp.example");
    expect(await groupEmail("test-ok")).toBeNull();
    const rows = await auditRows(since);
    expect(rows).toHaveLength(7);
    expect(
      rows.every(
        (r) =>
          r.action === "test_hook.directory_groups" &&
          r.detail.outcome === "refused",
      ),
    ).toBe(true);
  });

  // #1078: a held sweep on a suite group, for the red-line's snooze case.
  const syncStub = () => {
    const ns = env.DIRECTORY_SYNC;
    if (!ns) throw new Error("DIRECTORY_SYNC unbound");
    return ns.get(
      ns.idFromName(SYNC_DO_NAME),
    ) as unknown as DurableObjectStub<DirectorySync>;
  };
  const inSync = <T>(f: (s: DurableObjectState) => T | Promise<T>) =>
    runInDurableObject(syncStub(), (_i, s) => f(s));
  const heldRow = (gid: string) =>
    inSync(
      (s) =>
        new SyncEngine(env, s.storage) &&
        (s.storage.sql
          .exec("select kind, would, hash from held where group_id = ?", gid)
          .toArray()[0] ??
          null),
    );
  const snoozedRow = (gid: string) =>
    inSync(
      (s) =>
        new SyncEngine(env, s.storage) &&
        (s.storage.sql
          .exec("select group_id from snoozed where group_id = ?", gid)
          .toArray()[0] ??
          null),
    );
  /** The group in Me's held list (D1 health), and whether it lights the dot. */
  const inHealth = async (gid: string) => {
    const h = await readHealth(env);
    const x = h.held.find((y) => y.groupId === gid);
    const dot = instanceDirectory(
      "google",
      { ...h, held: h.held.filter((y) => y.groupId === gid) },
      true,
      Date.now(),
    ).heldSweeps;
    return x ? { dot, snoozed: x.snoozedUntil !== null } : null;
  };
  /** A suite group seeded through the directory-groups hook. */
  async function suiteGroup() {
    const gid = `test-held-${crypto.randomUUID().slice(0, 8)}`;
    const email = `${gid}@${TD}`;
    const r = await hook(on(), TEST_HOOKS.directoryGroups, {
      groups: [{ groupId: gid, email }],
    });
    expect(r.status).toBe(200);
    return { gid, email };
  }

  it("directory-held: before the key (or hooks off), the uniform 404 and nothing held", async () => {
    const { gid, email } = await suiteGroup();
    const body = { groupId: gid, email, held: true };
    for (const r of [
      await call(on(), TEST_HOOKS.directoryHeld, {
        body,
        key: "x".repeat(32),
      }),
      await call(on(), TEST_HOOKS.directoryHeld, { body }),
      await hook(env, TEST_HOOKS.directoryHeld, body),
      await hook(on({ TEST_HOOKS: "0" }), TEST_HOOKS.directoryHeld, body),
    ])
      await same404(r);
    expect(await heldRow(gid)).toBeNull();
    expect(await inHealth(gid)).toBeNull();
  });

  it("directory-held: holds a suite group where sync keeps holds; the owner's snooze and cancel act on it; off releases it", async () => {
    const { gid, email } = await suiteGroup();
    const since = await freshSince();
    const r = await hook(on(), TEST_HOOKS.directoryHeld, {
      groupId: gid,
      email,
      held: true,
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ held: true });
    // The DO's hold, hashed like a sweep's, so a snooze can take it.
    expect(await heldRow(gid)).toMatchObject({ kind: "sweep", would: 1 });
    expect(typeof (await heldRow(gid))?.hash).toBe("string");
    expect(await inHealth(gid)).toEqual({ dot: 1, snoozed: false });
    // Idempotent.
    expect(
      (
        await hook(on(), TEST_HOOKS.directoryHeld, {
          groupId: gid,
          email,
          held: true,
        })
      ).status,
    ).toBe(200);
    // The real snooze path (the route's RPC) takes it off the dot.
    const actor = userActor("u-owner");
    expect(await syncStub().snoozeHeld(gid, actor, "test")).not.toBeNull();
    expect(await inHealth(gid)).toEqual({ dot: 0, snoozed: true });
    await syncStub().unsnoozeHeld(gid, actor);
    expect(await inHealth(gid)).toEqual({ dot: 1, snoozed: false });
    // Snoozed again, then released by the hook: the snooze ends "released".
    expect(await syncStub().snoozeHeld(gid, actor, null)).not.toBeNull();
    const off = await hook(on(), TEST_HOOKS.directoryHeld, {
      groupId: gid,
      email,
      held: false,
    });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ held: false });
    expect(await heldRow(gid)).toBeNull();
    expect(await snoozedRow(gid)).toBeNull();
    expect(await inHealth(gid)).toBeNull();
    const rows = (
      await env.DB.prepare(
        `select action, json_extract(detail, '$.why') why from audit_events
          where target_id = ? and at >= ? order by at, action`,
      )
        .bind(gid, since)
        .all<{ action: string; why: string | null }>()
    ).results;
    expect(rows).toEqual([
      { action: "directory.sweep.snoozed", why: null },
      { action: "directory.sweep.unsnoozed", why: "owner_cancel" },
      { action: "directory.sweep.snoozed", why: null },
      { action: "directory.sweep.unsnoozed", why: "released" },
    ]);
    const hooks = await auditRows(since);
    expect(
      hooks
        .filter((x) => x.action === "test_hook.directory_held")
        .map((x) => x.detail),
    ).toEqual([
      {
        hook: "directory_held",
        ip: "198.51.100.200",
        outcome: "ok",
        domain: TD,
      },
      {
        hook: "directory_held",
        ip: "198.51.100.200",
        outcome: "ok",
        domain: TD,
      },
      {
        hook: "directory_held",
        ip: "198.51.100.200",
        outcome: "ok",
        domain: TD,
      },
    ]);
  });

  it("directory-held: only a suite group at its own TEST_DOMAIN email; anything else is the 404 with bad_input and nothing held", async () => {
    const { gid, email } = await suiteGroup();
    const other = await suiteGroup();
    const unseeded = `test-held-${crypto.randomUUID().slice(0, 8)}`;
    const since = await freshSince();
    for (const body of [
      // Outside TEST_DOMAIN, or a subdomain of it.
      { groupId: gid, email: `${gid}@corp.example`, held: true },
      { groupId: gid, email: `${gid}@sub.${TD}`, held: true },
      // Another suite group's email, or a group the hook never seeded.
      { groupId: gid, email: other.email, held: true },
      { groupId: unseeded, email: `${unseeded}@${TD}`, held: true },
      // Not a test- id.
      { groupId: "TEST-x", email, held: true },
      { groupId: "g-real", email, held: true },
      // Bad bodies.
      { groupId: gid, email, held: "yes" },
      { groupId: gid, email },
      { groupId: gid, email, held: true, extra: 1 },
      {},
    ])
      await refused404(
        await hook(on(), TEST_HOOKS.directoryHeld, body),
        "bad_input",
      );
    for (const g of [gid, other.gid, unseeded, "g-real"]) {
      expect(await heldRow(g)).toBeNull();
      expect(await inHealth(g)).toBeNull();
    }
    const rows = (await auditRows(since)).filter(
      (r) => r.action === "test_hook.directory_held",
    );
    expect(rows).toHaveLength(10);
    expect(rows.every((r) => r.detail.outcome === "refused")).toBe(true);
  });

  it("directory-held: DIRECTORY_SYNC unbound is the 404 with bad_input", async () => {
    const { gid, email } = await suiteGroup();
    await refused404(
      await hook(on({ DIRECTORY_SYNC: undefined }), TEST_HOOKS.directoryHeld, {
        groupId: gid,
        email,
        held: true,
      }),
      "bad_input",
    );
    expect(await heldRow(gid)).toBeNull();
  });

  it("directory-held: the engine never holds or releases an unprefixed group (a real hold stays)", async () => {
    const real = `g-${crypto.randomUUID().slice(0, 8)}`;
    await inSync((s) => {
      new SyncEngine(env, s.storage);
      s.storage.sql.exec(
        "insert into held (group_id, since, kind, would, hash) values (?, 1, 'sweep', 3, 'h')",
        real,
      );
    });
    for (const on of [true, false])
      expect(
        await inSync((s) =>
          new SyncEngine(env, s.storage).testHold(real, `x@${TD}`, on).then(
            () => "held",
            (e: Error) => e.message,
          ),
        ),
      ).toBe("not a test group");
    expect(await heldRow(real)).toEqual({ kind: "sweep", would: 3, hash: "h" });
    await inSync((s) =>
      s.storage.sql.exec("delete from held where group_id = ?", real),
    );
  });

  // P50 (v0.101.0): a red-line install has no binding, and the status shows
  // holds only with one. The test-hold seam (connect.ts testHeldFn) shows a
  // `test-` hold there while hooks are live; nothing else changes.
  it("directory-held, no binding: hooks on, the snooze's status and the status GET show the test- hold with its snoozedUntil; hooks off or a real group, as before", async () => {
    expect((await readBinding(env)).binding).toBeNull();
    const { gid, email } = await suiteGroup();
    expect(
      (
        await hook(on(), TEST_HOOKS.directoryHeld, {
          groupId: gid,
          email,
          held: true,
        })
      ).status,
    ).toBe(200);
    // A real group's entry in the same held list (sync never writes one
    // without a binding; the seam must not show it either).
    const real = `g-real-${crypto.randomUUID().slice(0, 8)}`;
    const editHeld = async (f: (h: HeldSweep[]) => HeldSweep[]) => {
      const { raw } = await readHealthRaw(env);
      if (raw === null) throw new Error("no health row");
      const v = JSON.parse(raw) as { held: HeldSweep[] };
      await env.DB.prepare(HEALTH_CAS)
        .bind(JSON.stringify({ ...v, held: f(v.held) }), HK.health, raw)
        .run();
    };
    await editHeld((h) => [
      ...h,
      { ...(h.find((x) => x.groupId === gid) as HeldSweep), groupId: real },
    ]);
    const ids = (s: { held: HeldSweep[] }) => s.held.map((x) => x.groupId);
    try {
      // Before the snooze: hooks on shows the test hold, unsnoozed.
      const before = await directoryStatus(on(), { showProblem: true });
      expect(before.binding).toBeNull();
      expect(before.held.find((x) => x.groupId === gid)).toMatchObject({
        snoozedUntil: null,
      });
      // The owner's snooze (the route's engine call), on a hooks-on env.
      const actor = userActor("u-owner");
      const snoozed = await inSync((s) =>
        new SyncEngine(on(), s.storage).snoozeHeld(gid, actor, "why"),
      );
      if (!snoozed) throw new Error("snooze refused");
      const mine = snoozed.held.find((x) => x.groupId === gid);
      expect(Date.parse(mine?.snoozedUntil ?? "")).toBeGreaterThan(Date.now());
      expect(mine?.snoozeReason).toBe("why");
      expect(ids(snoozed)).not.toContain(real);
      // The status GET, as the owner.
      const { cookie } = await login(tu("own"), "owner");
      const get = async (e: Env) => {
        const r = await call(e, R.directory, {
          method: "GET",
          headers: { cookie },
        });
        expect(r.status).toBe(200);
        return SyncStatusSchema.parse(await r.json());
      };
      const shown = await get(on());
      expect(shown.held.find((x) => x.groupId === gid)?.snoozedUntil).toBe(
        mine?.snoozedUntil,
      );
      expect(ids(shown)).not.toContain(real);
      expect(ids(shown).every((x) => x.startsWith("test-"))).toBe(true);
      // Hooks off (unset, or TEST_HOOKS 0): the status as today, no holds.
      for (const e of [env, on({ TEST_HOOKS: "0" })]) {
        expect((await get(e)).held).toEqual([]);
        expect((await directoryStatus(e, { showProblem: true })).held).toEqual(
          [],
        );
        const z = await inSync((s) =>
          new SyncEngine(e, s.storage).snoozeHeld(gid, actor, null),
        );
        expect(z?.held).toEqual([]);
      }
    } finally {
      await editHeld((h) => h.filter((x) => x.groupId !== real));
      await hook(on(), TEST_HOOKS.directoryHeld, {
        groupId: gid,
        email,
        held: false,
      });
    }
  });

  it("/healthz reports testHooks", async () => {
    const h = HealthzSchema.parse(
      await (await call(env, "/healthz", { method: "GET" })).json(),
    );
    expect(h.testHooks).toBeUndefined();
    expect(
      HealthzSchema.parse(
        await (await call(on(), "/healthz", { method: "GET" })).json(),
      ).testHooks,
    ).toBe(true);
  });
});

describe("testHold's held-list confirm (#1078)", () => {
  const gid = "test-confirm";
  const NOW = Date.UTC(2026, 10, 2, 12);
  /**
   * A DO side with no prior hold or snooze and a D1 held list in `d1`.
   * `writes` answers each health write (false: every CAS try lost);
   * `clobber` wipes the list after a write (an alarm's blind write landing).
   */
  function io(o: { writes?: boolean[]; clobber?: boolean[] } = {}) {
    let d1: HealthLike = { held: [] };
    const st = { writes: 0, reads: 0 };
    const sql = {
      exec: () => ({ toArray: () => [] }),
    } as unknown as SqlStorage;
    const x: TestHoldIo = {
      sql,
      transactionSync: (f) => f(),
      hash: async () => "h",
      endSnooze: async () => {},
      health: async (f) => {
        const i = st.writes++;
        if (o.writes?.[i] === false) return false;
        d1 = f(d1 as never) as HealthLike;
        if (o.clobber?.[i]) d1 = { held: [] };
        return true;
      },
      heldIds: async () => {
        st.reads++;
        return d1.held.map((h) => h.groupId);
      },
    };
    return { x, st, list: () => d1.held.map((h) => h.groupId) };
  }
  type HealthLike = { held: { groupId: string }[] };

  it("on: a write the re-read shows answers held", async () => {
    const f = io();
    expect(await testHold(f.x, gid, `${gid}@t`, true, NOW)).toBe(true);
    expect(f.list()).toEqual([gid]);
    expect(f.st).toEqual({ writes: 1, reads: 1 });
  });

  it("on: an alarm write over the first round is redone, then confirmed", async () => {
    const f = io({ clobber: [true] });
    expect(await testHold(f.x, gid, `${gid}@t`, true, NOW)).toBe(true);
    expect(f.list()).toEqual([gid]);
    expect(f.st).toEqual({ writes: 2, reads: 2 });
  });

  it("on: every CAS try lost, or every round overwritten, throws (never held:true with nothing in D1)", async () => {
    const lost = io({ writes: [false, false, false] });
    await expect(testHold(lost.x, gid, `${gid}@t`, true, NOW)).rejects.toThrow(
      "held list write lost",
    );
    expect(lost.list()).toEqual([]);
    const clobbered = io({ clobber: [true, true, true] });
    await expect(
      testHold(clobbered.x, gid, `${gid}@t`, true, NOW),
    ).rejects.toThrow("held list write lost");
    expect(clobbered.st.writes).toBe(3);
  });

  it("off: a release whose entry stays in D1 throws (never held:false with the hold still counted)", async () => {
    const f = io({ writes: [true, false, false, false] });
    await testHold(f.x, gid, `${gid}@t`, true, NOW);
    await expect(testHold(f.x, gid, `${gid}@t`, false, NOW)).rejects.toThrow(
      "held list write lost",
    );
    expect(f.list()).toEqual([gid]);
    const g = io({ writes: [true, false] });
    await testHold(g.x, gid, `${gid}@t`, true, NOW);
    expect(await testHold(g.x, gid, `${gid}@t`, false, NOW)).toBe(false);
    expect(g.list()).toEqual([]);
  });
});

describe("people-purge (#2680)", () => {
  const run = () => `t19-${Math.random().toString(36).slice(2, 8)}-`;
  const userState = (id: string) =>
    env.DB.prepare(
      "select status, erased_at as erasedAt from users where id = ?",
    )
      .bind(id)
      .first<{ status: string; erasedAt: number | null }>();
  const artCount = async (spaceId: string) =>
    (
      await env.DB.prepare(
        "select count(*) as n from artifacts where space_id = ?",
      )
        .bind(spaceId)
        .first<{ n: number }>()
    )?.n ?? 0;
  async function personalArt(userId: string, deleted: boolean) {
    const now = Date.now();
    await env.DB.prepare(
      "insert into artifacts (id, owner_id, space_id, title, format, created_at, updated_at, deleted_at) values (?, ?, ?, 'p', 'html', ?, ?, ?)",
    )
      .bind(newId(), userId, userId, now, now, deleted ? now : null)
      .run();
  }

  it("erases matching people (live and trashed artifacts, admins too) and leaves everyone else", async () => {
    const p = run();
    const admin = await seedUser(`${p}admin@${TD}`, "admin");
    const member = await seedUser(`${p}gone@${TD}`, "member");
    const removed = await seedUser(`${p}left@${TD}`, "member");
    await completeStatusCutoffFixture(
      on(),
      removed,
      "removed",
      "admin_remove",
      SYSTEM_ACTOR,
    );
    const guest = await seedUser(`${p}guest@${TD}`, "guest");
    const suspended = await seedUser(`${p}held@${TD}`, "member");
    await completeStatusCutoffFixture(
      on(),
      suspended,
      "suspended",
      "admin_suspend",
      SYSTEM_ACTOR,
    );
    await personalArt(member, false);
    await personalArt(member, true);
    const otherDomain = await seedUser(`${p}x@other.test`, "member");
    const otherPrefix = await seedUser(tu("t20-keep"), "member");
    const before = await freshSince();
    const newer = await seedUser(`${p}new@${TD}`, "member");

    const e = on();
    const r = await hook(e, TEST_HOOKS.peoplePurge, {
      prefix: p,
      before,
      limit: 25,
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ erased: 0, failed: 5 });
    // The same captured people finish through real owned stages. Do not
    // repeat an unbound selector after an erased row has left its prefix.
    for (const id of [admin, member, removed, guest, suspended]) {
      const pending = await e.DB.prepare(
        "select 1 from settings where key>='oauth:cutoff-demand:' and key<'oauth:cutoff-demand;' and json_extract(value,'$.cutoff.id')=? and json_extract(value,'$.purpose')='status' limit 1",
      )
        .bind(id)
        .first();
      if (pending) await settlePostCutoffDemand(e, id, "status");
      await completeErasedCutoffFixture(e, id, SYSTEM_ACTOR);
    }
    for (const id of [admin, member, removed, guest, suspended])
      expect((await userState(id))?.erasedAt).not.toBeNull();
    expect(await artCount(member)).toBe(0);
    for (const id of [otherDomain, otherPrefix, newer])
      expect(await userState(id)).toEqual({ status: "active", erasedAt: null });
  });

  it("caps at limit, oldest first, and says how many are left", async () => {
    const p = run();
    const a = await seedUser(`${p}a@${TD}`, "member");
    await freshSince();
    const b = await seedUser(`${p}b@${TD}`, "member");
    const before = await freshSince();
    const e = on();
    const r = await hook(e, TEST_HOOKS.peoplePurge, {
      prefix: p,
      before,
      limit: 1,
    });
    expect(await r.json()).toEqual({ erased: 0, failed: 1, left: 2 });
    await settlePostCutoffDemand(e, a, "status");
    await completeErasedCutoffFixture(e, a, SYSTEM_ACTOR);
    expect((await userState(a))?.erasedAt).not.toBeNull();
    expect((await userState(b))?.erasedAt).toBeNull();
  });

  it("never the owner; a prefix outside t19- or a limit over the cap is bad_input", async () => {
    const p = run();
    const owner = `${p}owner@${TD}`;
    const id = await seedUser(owner, "member");
    const before = await freshSince();
    const r = await hook(on({ OWNER_EMAIL: owner }), TEST_HOOKS.peoplePurge, {
      prefix: p,
      before,
      limit: 5,
    });
    expect(await r.json()).toEqual({ erased: 0, failed: 0, left: 0 });
    expect((await userState(id))?.erasedAt).toBeNull();
    for (const body of [
      { prefix: "t20-", before, limit: 5 },
      { prefix: "", before, limit: 5 },
      { prefix: "t19-%", before, limit: 5 },
      { prefix: p, before, limit: 26 },
      { prefix: p, before },
    ]) {
      const bad = await hook(on(), TEST_HOOKS.peoplePurge, body);
      expect(bad.status).toBe(404);
      expect(await bad.json()).toMatchObject({
        error: { details: { reason: "bad_input" } },
      });
    }
  });
});
