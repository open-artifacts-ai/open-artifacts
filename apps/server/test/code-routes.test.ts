import { env } from "cloudflare:workers";
import {
  AUTH,
  CodeRateLimitedDetailsSchema,
  CodeRequestedSchema,
  CodeVerifiedSchema,
  CodeVerifyFailureDetailsSchema,
  newId,
  R,
  TurnstileRequiredDetailsSchema,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { emailKey } from "../src/auth/codes.js";
import {
  readSession,
  sessionCookieName,
  signSession,
} from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import {
  direct,
  mailer,
  seedShare,
  seedUser,
  trial,
  uniq,
} from "./auth-helpers.js";
import { fetchAndWait, login } from "./helpers.js";
import { callWorker, nextIp } from "./mcp-helpers.js";

// P2 Task 8: code sign-in routes.
const app = createApp();
const APP = "http://app.localhost";
/** A passing siteverify response for this install (hostname and action are checked). */
const TURNSTILE_OK = {
  success: true,
  hostname: "app.localhost",
  action: "code_request",
};
const SESSION = sessionCookieName(env);
const CODE_COOKIE = "oa_code"; // dev naming in the test env (prod: __Host-oa_code)
/**
 * A pinned clock, five minutes into a ten-minute, hour and day bucket. The
 * throttles count in fixed wall-clock buckets, so a real clock lets a bucket
 * edge fall between two requests of one case and flip the assertion (#3899).
 */
// In the future: the KV mock rejects expirations in the real past.
const T0 = Date.UTC(2031, 0, 15, 12, 5, 0);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
/** A client IP no other case in this file uses (they share one D1). */
let ipSeq = 0;
const freshIp = () => {
  ipSeq++;
  return `198.18.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
};

type Opts = {
  cookie?: string;
  ip?: string;
  headers?: Record<string, string>;
  waits?: Promise<unknown>[];
};
async function post(e: Env, path: string, body: unknown, o: Opts = {}) {
  const waits = o.waits ?? [];
  const r = await app.fetch(
    new Request(`${APP}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-oa-request": "1",
        "sec-fetch-site": "same-origin",
        "cf-connecting-ip": o.ip ?? freshIp(),
        ...(o.cookie ? { cookie: o.cookie } : {}),
        ...o.headers,
      },
      body: JSON.stringify(body),
    }),
    e,
    {
      waitUntil: (p: Promise<unknown>) => waits.push(p),
      passThroughOnException() {},
    } as never,
  );
  if (!o.waits) await Promise.all(waits);
  return r;
}
const cookieOf = (r: Response, name: string) => {
  const c = r.headers.getSetCookie().find((s) => s.startsWith(`${name}=`));
  return c ? `${name}=${c.slice(name.length + 1).split(";")[0]}` : undefined;
};
const setCookieLine = (r: Response, name: string) =>
  r.headers.getSetCookie().find((s) => s.startsWith(`${name}=`)) ?? "";
const errOf = async (r: Response) =>
  ((await r.json()) as { error: { code: string; details?: unknown } }).error;
const withMail = (e: Env, m = mailer()) => ({ ...e, ...m.env }) as Env;
const request = (
  e: Env,
  email: string,
  o: Opts & { token?: string; next?: string } = {},
) =>
  post(
    e,
    AUTH.codeRequest,
    {
      email,
      next: o.next ?? "/a/x",
      ...(o.token ? { turnstileToken: o.token } : {}),
    },
    o,
  );
const verify = (
  e: Env,
  code: string,
  cookie: string | undefined,
  o: Opts = {},
) => post(e, AUTH.codeVerify, { code }, { ...o, cookie });

describe("POST AUTH.codeRequest", () => {
  it("the 202 is byte-identical for eligible, ineligible and email-off addresses", async () => {
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const m = mailer();
    const on = withMail(direct(), m);
    const a = await request(on, guest);
    const b = await request(on, uniq("nobody", "x.com"));
    const c = await request(direct(), guest);
    const aBody = await a.text();
    expect(a.status).toBe(202);
    for (const r of [b, c]) {
      expect(r.status).toBe(a.status);
      const body = JSON.parse(await r.text());
      expect(Object.keys(body)).toEqual(Object.keys(JSON.parse(aBody)));
      expect(body.expiresIn).toBe(600);
    }
    expect(CodeRequestedSchema.parse(JSON.parse(aBody))).toMatchObject({
      expiresIn: 600,
      resendAfter: 60,
      codeLength: 8,
    });
    expect(m.sent.map((x) => x.to)).toEqual([guest]);
  });

  it("an expired invite's request response is the same as an unknown address (no reason leaks)", async () => {
    const guest = uniq("lapsed", "x.com");
    const uid = await seedUser(guest, "guest");
    await env.DB.prepare("update users set invited_at = ? where id = ?")
      .bind(Date.now() - 40 * 86_400_000, uid)
      .run();
    const m = mailer();
    const on = withMail(direct(), m);
    const a = await request(on, guest);
    const b = await request(on, uniq("nobody", "x.com"));
    expect(a.status).toBe(b.status);
    const aText = await a.text();
    const bBody = JSON.parse(await b.text());
    expect(Object.keys(JSON.parse(aText))).toEqual(Object.keys(bBody));
    for (const t of [aText, JSON.stringify([...a.headers])])
      expect(t).not.toMatch(/invite_expired|reason|ineligible/);
    expect(m.sent).toHaveLength(0);
  });

  it("masks the address and sets the pending cookie (HttpOnly, Lax, 10 min)", async () => {
    const r = await request(direct(), "someone@x.com");
    expect(CodeRequestedSchema.parse(await r.json()).maskedEmail).toBe(
      "s***@x.com",
    );
    expect(setCookieLine(r, CODE_COOKIE)).toMatch(
      /HttpOnly; SameSite=Lax; Path=\/; Max-Age=600/,
    );
  });

  it("delivery runs after the response (waitUntil)", async () => {
    const guest = uniq("w", "x.com");
    await seedUser(guest, "guest");
    const m = mailer();
    const waits: Promise<unknown>[] = [];
    const r = await request(withMail(direct(), m), guest, { waits });
    expect(r.status).toBe(202);
    expect(m.sent).toHaveLength(0);
    await Promise.all(waits);
    expect(m.sent).toHaveLength(1);
  });

  it("a fourth request from one IP within 10 minutes is 429 scope email, eligible or not", async () => {
    for (const addr of [uniq("g", "x.com"), uniq("nobody", "x.com")]) {
      const ip = freshIp();
      for (let i = 0; i < 3; i++)
        expect((await request(direct(), addr, { ip })).status).toBe(202);
      const r = await request(direct(), addr, { ip });
      expect(r.status).toBe(429);
      expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
      const err = await errOf(r);
      expect(err.code).toBe("rate_limited");
      expect(CodeRateLimitedDetailsSchema.parse(err.details).scope).toBe(
        "email",
      );
    }
  });

  it("RL_AUTH keys on the install and the IP; a denial is 429 scope ip", async () => {
    const keys: string[] = [];
    const rl = (success: boolean) =>
      ({
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          return { success };
        },
      }) as unknown as RateLimit;
    await request(direct({ RL_AUTH: rl(true) }), uniq("x", "x.com"), {
      ip: "203.0.113.9",
    });
    expect(keys).toEqual(["inst-a:203.0.113.9"]);
    const r = await request(direct({ RL_AUTH: rl(false) }), uniq("x", "x.com"));
    expect(r.status).toBe(429);
    expect((await errOf(r)).details).toMatchObject({ scope: "ip" });
  });

  it("Turnstile configured: no token 400 turnstile_required; bad token 403 turnstile_failed; before any counter", async () => {
    const e = trial();
    const addr = uniq("t", "x.com");
    const r1 = await request(e, addr);
    expect(r1.status).toBe(400);
    const err = await errOf(r1);
    expect(err.code).toBe("turnstile_required");
    TurnstileRequiredDetailsSchema.parse(err.details);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ success: false }),
    );
    const r2 = await request(e, addr, { token: "bad" });
    expect(r2.status).toBe(403);
    expect((await errOf(r2)).code).toBe("turnstile_failed");
    const ek = await emailKey(e, addr);
    expect(
      await env.DB.prepare("select 1 from counters where key like ?")
        .bind(`code:%${ek}%`)
        .first(),
    ).toBeNull();
  });

  it("a passing Turnstile token lets a trial domain member through", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(TURNSTILE_OK),
    );
    const owner = uniq("own");
    await seedUser(owner, "owner");
    const m = mailer();
    const r = await request(withMail(trial(), m), owner, { token: "ok" });
    expect(r.status).toBe(202);
    expect(m.sent.map((x) => x.to)).toEqual([owner]);
  });

  it("invalid email is 400 field email", async () => {
    const r = await request(direct(), "not-an-email");
    expect(r.status).toBe(400);
    expect((await errOf(r)).details).toEqual({ field: "email" });
  });

  it("codes off: both endpoints 404", async () => {
    const e = direct({ AUTH_PROVIDERS: "google" });
    expect((await request(e, "a@x.com")).status).toBe(404);
    expect((await verify(e, "12345678", undefined)).status).toBe(404);
  });

  it("cross-site or missing X-OA-Request or JSON is 403 csrf", async () => {
    for (const headers of <Record<string, string>[]>[
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { "x-oa-request": "" },
      { "sec-fetch-site": "", origin: "https://evil.test" },
      { "content-type": "text/plain" },
    ]) {
      const r = await request(direct(), "a@x.com", { headers });
      expect(r.status, JSON.stringify(headers)).toBe(403);
      expect((await errOf(r)).code).toBe("csrf");
    }
    // No Sec-Fetch-Site but an exact Origin passes.
    const ok = await request(direct(), uniq("o", "x.com"), {
      headers: { "sec-fetch-site": "", origin: APP },
    });
    expect(ok.status).toBe(202);
  });

  // #3184: every active row at its exact address, linked or not.
  it("the outside-domain owner and a Google-linked user get an email", async () => {
    const owner = uniq("boss", "x.com");
    await seedUser(owner, "owner");
    const linked = uniq("linked");
    await seedUser(linked, "member", { googleSub: `L-${linked}` });
    const m = mailer();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(TURNSTILE_OK),
    );
    await request(withMail(direct(), m), owner);
    await request(withMail(trial(), m), linked, { token: "ok" });
    expect(m.sent.map((x) => x.to)).toEqual([owner, linked]);
  });

  it("a suspended row, a lapsed invite and a login-domain address with no row get no email (Google install)", async () => {
    const suspended = uniq("susp", "x.com");
    await seedUser(suspended, "admin", { status: "suspended" });
    const lapsed = uniq("lapse", "x.com");
    const lid = await seedUser(lapsed, "member");
    await env.DB.prepare(
      "update users set invited_at = ?, last_seen_at = null where id = ?",
    )
      .bind(Date.now() - 40 * 86_400_000, lid)
      .run();
    const m = mailer();
    for (const a of [suspended, lapsed, uniq("norow")])
      await request(withMail(direct(), m), a);
    expect(m.sent).toHaveLength(0);
  });
});

const meWith = (e: Env, cookie: string | undefined) =>
  fetchAndWait(
    app,
    new Request(`${APP}${R.me}`, { headers: { cookie: cookie ?? "" } }),
    e,
  );

describe("POST AUTH.codeVerify", () => {
  async function start(e: Env, email: string, next = "/a/x", ip?: string) {
    const m = mailer();
    const em = withMail(e, m);
    const r = await request(em, email, { next, ...(ip ? { ip } : {}) });
    return {
      e: em,
      cookie: cookieOf(r, CODE_COOKIE),
      code: () => m.codeFor(email),
    };
  }

  it("RL_AUTH is checked first: a denial is 429 scope ip before any D1 call", async () => {
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const s = await start(direct(), guest);
    const keys: string[] = [];
    let d1 = 0;
    const DB = new Proxy(env.DB, {
      get(t, k) {
        if (k === "prepare" || k === "batch" || k === "exec") d1++;
        const v = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const r = await verify(
      {
        ...s.e,
        DB,
        RL_AUTH: {
          limit: async ({ key }: { key: string }) => {
            keys.push(key);
            return { success: false };
          },
        } as unknown as RateLimit,
      } as Env,
      "00000000",
      s.cookie,
      { ip: "203.0.113.7" },
    );
    expect(r.status).toBe(429);
    expect((await errOf(r)).details).toMatchObject({ scope: "ip" });
    expect(keys).toEqual(["inst-a:203.0.113.7"]);
    expect(d1).toBe(0);
  });

  it("guest round trip: self-hosted uncapped vs hosted readOnly, 24 h session p=code, cookie cleared", async () => {
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    // Self-hosted (#5619): guests are not forced read-only globally.
    const s = await start(direct(), guest);
    const r = await verify(s.e, s.code(), s.cookie);
    expect(r.status).toBe(200);
    const body = CodeVerifiedSchema.parse(await r.json());
    expect(body).toMatchObject({
      next: "/a/x",
      readOnly: false,
      user: { email: guest, role: "guest" },
    });
    expect(setCookieLine(r, SESSION)).toContain("Max-Age=86400");
    expect(
      await readSession(s.e, cookieOf(r, SESSION)?.split("=")[1]),
    ).toMatchObject({ p: "code" });
    expect(setCookieLine(r, CODE_COOKIE)).toContain("Max-Age=0");

    // Hosted (HOSTED=1): guests stay capped read-only.
    const hGuest = uniq("gh", "x.com");
    await seedUser(hGuest, "guest");
    const sh = await start(direct(), hGuest);
    const rh = await verify({ ...sh.e, HOSTED: "1" }, sh.code(), sh.cookie);
    expect(rh.status).toBe(200);
    expect(CodeVerifiedSchema.parse(await rh.json())).toMatchObject({
      next: "/a/x",
      readOnly: true,
      user: { email: hGuest, role: "guest" },
    });
    expect(setCookieLine(rh, SESSION)).toContain("Max-Age=86400");
    expect(setCookieLine(rh, CODE_COOKIE)).toContain("Max-Age=0");
  });

  it("an invited member outside the domains on a Google install signs in by code: a member, not read-only", async () => {
    const member = uniq("m", "x.com");
    await seedUser(member, "member");
    const s = await start(direct(), member);
    const r = await verify(s.e, s.code(), s.cookie);
    expect(r.status).toBe(200);
    expect(CodeVerifiedSchema.parse(await r.json())).toMatchObject({
      readOnly: false,
      user: { email: member, role: "member" },
    });
    expect(setCookieLine(r, SESSION)).toContain("Max-Age=2592000");
    const cookie = cookieOf(r, SESSION);
    const sess = await readSession(s.e, cookie?.split("=")[1]);
    expect(sess).toMatchObject({ p: "code", m: 1 });
    expect(sess?.t).toBeUndefined();
    // The session works on the next request, as the member, not capped.
    const me = await meWith(s.e, cookie);
    expect(me.status).toBe(200);
    const body = (await me.json()) as {
      user: unknown;
      auth: { readOnly: boolean; cap?: unknown };
    };
    expect(body.user).toMatchObject({ email: member, role: "member" });
    expect(body.auth.readOnly).toBe(false);
    expect(body.auth.cap ?? null).toBeNull();
  });

  // #3184: on a Google install, every non-guest row signs in by code as
  // itself (its own role, an m session, not capped), linked or not, outside
  // the domains or in them.
  for (const [label, role, domain, linked] of [
    ["an owner", "owner", "x.com", false],
    ["an admin", "admin", "x.com", false],
    ["a member", "member", "x.com", false],
    ["a Google-linked member", "member", "x.com", true],
    ["a Google-linked owner in the login domain", "owner", "a.com", true],
    ["an admin in the login domain", "admin", "a.com", false],
  ] as const)
    it(`${label} on a Google install signs in by code with that role, not capped`, async () => {
      const addr = uniq(`all-${role}`, domain);
      await seedUser(
        addr,
        role,
        linked ? { googleSub: `L-${addr}`, tenant: domain } : {},
      );
      const s = await start(direct(), addr);
      const r = await verify(s.e, s.code(), s.cookie);
      expect(r.status).toBe(200);
      expect(CodeVerifiedSchema.parse(await r.json())).toMatchObject({
        readOnly: false,
        user: { email: addr, role },
      });
      expect(setCookieLine(r, SESSION)).toContain("Max-Age=2592000");
      const cookie = cookieOf(r, SESSION);
      const sess = await readSession(s.e, cookie?.split("=")[1]);
      expect(sess).toMatchObject({ p: "code", m: 1 });
      expect(sess?.t).toBeUndefined();
      expect(sess?.a).toBeTypeOf("number");
      const me = await meWith(s.e, cookie);
      expect(me.status).toBe(200);
      const body = (await me.json()) as {
        user: unknown;
        auth: { readOnly: boolean; cap?: unknown };
      };
      expect(body.user).toMatchObject({ email: addr, role });
      expect(body.auth.readOnly).toBe(false);
      expect(body.auth.cap ?? null).toBeNull();
    });

  // #3184 exact address: the row's address changes after the eligibility
  // read and before the session's row read; no session is signed.
  for (const role of ["owner", "admin", "member"] as const)
    it(`${role === "member" ? "a" : "an"} ${role} row whose address changes during verify gets no session`, async () => {
      const addr = uniq(`move-${role}`, "x.com");
      const moved = uniq(`moved-${role}`, "x.com");
      await seedUser(addr, role);
      const s = await start(direct(), addr);
      const real = s.e.DB;
      let armed = true;
      const DB = new Proxy(real, {
        get(t, k) {
          if (k !== "prepare") return Reflect.get(t, k, t);
          return (sql: string) => {
            const st = t.prepare(sql);
            if (!sql.includes("where id = ?1 and status = 'active' and not"))
              return st;
            return new Proxy(st, {
              get(st0, k0) {
                if (k0 !== "bind") return Reflect.get(st0, k0, st0);
                return (...args: unknown[]) => {
                  const b = st0.bind(...args);
                  return new Proxy(b, {
                    get(b0, k1) {
                      if (k1 !== "first") return Reflect.get(b0, k1, b0);
                      return async (...a: unknown[]) => {
                        if (armed) {
                          armed = false;
                          await t
                            .prepare(
                              "update users set email = ?1 where email = ?2",
                            )
                            .bind(moved, addr)
                            .run();
                        }
                        return (b0.first as (...x: unknown[]) => unknown)(...a);
                      };
                    },
                  });
                };
              },
            });
          };
        },
      });
      const r = await verify({ ...s.e, DB } as Env, s.code(), s.cookie);
      expect(armed).toBe(false);
      expect(r.status).toBe(401);
      expect(cookieOf(r, SESSION)).toBeUndefined();
    });

  // The m session holds only while codeRule would still admit the row.
  it("a row's code session ends when the row is made a guest", async () => {
    const member = uniq("mx", "x.com");
    await seedUser(member, "member");
    const s = await start(direct(), member);
    const cookie = cookieOf(await verify(s.e, s.code(), s.cookie), SESSION);
    expect((await meWith(s.e, cookie)).status).toBe(200);
    await env.DB.prepare("update users set role = 'guest' where email = ?1")
      .bind(member)
      .run();
    expect((await meWith(s.e, cookie)).status).toBe(401);
  });

  it("a row's code session keeps the row's current role: made an admin, it is an admin", async () => {
    const member = uniq("ma", "x.com");
    await seedUser(member, "member");
    const s = await start(direct(), member);
    const cookie = cookieOf(await verify(s.e, s.code(), s.cookie), SESSION);
    await env.DB.prepare("update users set role = 'admin' where email = ?1")
      .bind(member)
      .run();
    const me = await meWith(s.e, cookie);
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: unknown }).user).toMatchObject({
      role: "admin",
    });
  });

  it("a row's code session ends when the row is suspended", async () => {
    const member = uniq("ms", "x.com");
    await seedUser(member, "admin");
    const s = await start(direct(), member);
    const cookie = cookieOf(await verify(s.e, s.code(), s.cookie), SESSION);
    expect((await meWith(s.e, cookie)).status).toBe(200);
    await env.DB.prepare(
      "update users set status = 'suspended' where email = ?1",
    )
      .bind(member)
      .run();
    expect((await meWith(s.e, cookie)).status).toBe(401);
  });

  it("a row's code session outlives a domain or Google change, and ends once the install stops offering codes", async () => {
    const member = uniq("md", "x.com");
    await seedUser(member, "member");
    const s = await start(direct(), member);
    const cookie = cookieOf(await verify(s.e, s.code(), s.cookie), SESSION);
    expect((await meWith(s.e, cookie)).status).toBe(200);
    const inDomain = { ...s.e, AUTH_DOMAINS: "a.com,x.com" } as Env;
    expect((await meWith(inDomain, cookie)).status).toBe(200);
    const noGoogle = { ...s.e, AUTH_PROVIDERS: "email" } as Env;
    expect((await meWith(noGoogle, cookie)).status).toBe(200);
    const noCodes = { ...s.e, AUTH_PROVIDERS: "google" } as Env;
    expect((await meWith(noCodes, cookie)).status).toBe(401);
  });

  it("an m:1 cookie signed before #3184 (an invited member's) is still read and accepted", async () => {
    const member = uniq("old", "x.com");
    const uid = await seedUser(member, "member");
    const old = await signSession(env, uid, Date.now(), {
      provider: "code",
      epoch: 0,
      rowCode: true,
    });
    expect(await readSession(env, old)).toMatchObject({ m: 1 });
    expect((await meWith(direct(), `${SESSION}=${old}`)).status).toBe(200);
  });

  it("a guest code session has no m marker: uncapped self-hosted, capped on HOSTED=1", async () => {
    const guest = uniq("gc", "x.com");
    await seedUser(guest, "guest");
    const s = await start(direct(), guest);
    const cookie = cookieOf(await verify(s.e, s.code(), s.cookie), SESSION);
    expect((await readSession(s.e, cookie?.split("=")[1]))?.m).toBeUndefined();
    const me = await meWith(s.e, cookie);
    expect(((await me.json()) as { auth: unknown }).auth).toMatchObject({
      readOnly: false,
      cap: null,
    });
    const meHosted = await meWith({ ...s.e, HOSTED: "1" }, cookie);
    expect(((await meHosted.json()) as { auth: unknown }).auth).toMatchObject({
      readOnly: true,
      cap: "guest",
    });
  });

  it("a forged m on a guest's code session is refused", async () => {
    const guest = uniq("gf", "x.com");
    const uid = await seedUser(guest, "guest");
    const forged = await signSession(env, uid, Date.now(), {
      provider: "code",
      epoch: 0,
      rowCode: true,
    });
    expect((await meWith(direct(), `${SESSION}=${forged}`)).status).toBe(401);
  });

  it("a guest row with a Google link gets a guest code session (uncapped self-hosted, capped on HOSTED=1)", async () => {
    const guest = uniq("gl", "x.com");
    await seedUser(guest, "guest", { googleSub: `L-${guest}`, tenant: "" });
    const s = await start(direct(), guest);
    const r = await verify(s.e, s.code(), s.cookie);
    expect(r.status).toBe(200);
    const cookie = cookieOf(r, SESSION);
    expect((await readSession(s.e, cookie?.split("=")[1]))?.m).toBeUndefined();
    expect(setCookieLine(r, SESSION)).toContain("Max-Age=86400");
    const me = await meWith(s.e, cookie);
    expect(((await me.json()) as { auth: unknown }).auth).toMatchObject({
      readOnly: false,
      cap: null,
    });
    const meHosted = await meWith({ ...s.e, HOSTED: "1" }, cookie);
    expect(((await meHosted.json()) as { auth: unknown }).auth).toMatchObject({
      readOnly: true,
      cap: "guest",
    });
  });

  it("#803: a login sent with another user's valid cookie records no credential", async () => {
    const alice = await login(uniq("alice"));
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const s = await start(direct(), guest);
    const r = await verify(s.e, s.code(), `${s.cookie}; ${alice.cookie}`);
    expect(r.status).toBe(200);
    const rows = await env.DB.prepare(
      `select e.actor_cred_kind kind, e.actor_cred_id id from audit_events e
        join users u on u.id = e.target_id
        where e.action = 'auth.signin' and u.email = ?`,
    )
      .bind(guest)
      .all();
    expect(rows.results).toEqual([{ kind: null, id: null }]);
  });

  it("a shared address with no row becomes a guest on verify", async () => {
    const addr = uniq("s", "x.com");
    await seedShare(addr);
    const s = await start(direct(), addr);
    const r = await verify(s.e, s.code(), s.cookie);
    expect(CodeVerifiedSchema.parse(await r.json()).user).toMatchObject({
      email: addr,
      role: "guest",
    });
  });

  it("trial domain member: 7 days, t = domain, not read-only", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(TURNSTILE_OK),
    );
    const owner = uniq("own");
    await seedUser(owner, "owner");
    const m = mailer();
    const e = withMail(trial(), m);
    const r1 = await request(e, owner, { token: "ok" });
    const r = await verify(e, m.codeFor(owner), cookieOf(r1, CODE_COOKIE));
    expect(await r.json()).toMatchObject({
      readOnly: false,
      user: { role: "owner" },
    });
    expect(setCookieLine(r, SESSION)).toContain("Max-Age=2592000");
    const sess = await readSession(e, cookieOf(r, SESSION)?.split("=")[1]);
    expect(sess).toMatchObject({ p: "code", t: "a.com" });
    // #1372: a code sign-in is itself a forced re-authentication (a fresh
    // emailed code), so it carries the marker the role confirm page needs.
    expect(sess?.a).toBeGreaterThanOrEqual(Date.now() - 60_000);
  });

  it("a restricted domain member is readOnly (the member's cap, as GET /me says), with restriction", async () => {
    // A fresh siteverify answer per request (a Response body reads once).
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json(TURNSTILE_OK),
    );
    for (const how of ["manual", "group"] as const) {
      const who = uniq(`rst-${how}`);
      const id = await seedUser(who, "member");
      const gid = `g-rst-${crypto.randomUUID()}`;
      if (how === "manual")
        await env.DB.prepare(
          "update users set restricted_manual = 1 where id = ?",
        )
          .bind(id)
          .run();
      else
        await env.DB.batch([
          env.DB.prepare(
            "insert into directory_groups (group_id, email) values (?, ?)",
          ).bind(gid, `${gid}@a.com`),
          env.DB.prepare(
            "insert into restricted_groups (group_id, group_email) values (?, ?)",
          ).bind(gid, `${gid}@a.com`),
          env.DB.prepare(
            "insert into directory_members (group_id, user_id) values (?, ?)",
          ).bind(gid, id),
          env.DB.prepare(
            "update users set restricted_sync = 1 where id = ?",
          ).bind(id),
        ]);
      const m = mailer();
      const e = withMail(trial(), m);
      const r1 = await request(e, who, { token: "ok" });
      const r = await verify(e, m.codeFor(who), cookieOf(r1, CODE_COOKIE));
      expect(r.status).toBe(200);
      const body = CodeVerifiedSchema.parse(await r.json());
      expect(body.readOnly, how).toBe(true);
      expect(body.user.restriction, how).toEqual(
        how === "manual"
          ? { manual: true, groups: [] }
          : {
              manual: false,
              groups: [{ groupId: gid, email: `${gid}@a.com`, name: null }],
            },
      );
      // The domain session itself isn't a guest one (t = domain).
      expect(
        await readSession(e, cookieOf(r, SESSION)?.split("=")[1]),
      ).toMatchObject({ p: "code", t: "a.com" });
      const me = await fetchAndWait(
        app,
        new Request(`${APP}${R.me}`, {
          headers: { cookie: cookieOf(r, SESSION) as string },
        }),
        e,
      );
      expect(((await me.json()) as { auth: unknown }).auth).toMatchObject({
        readOnly: true,
        cap: "restricted",
      });
    }
  });

  it("reasons come from the cookie: invalid_code 4..1, then expired", async () => {
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const s = await start(direct(), guest);
    let cookie = s.cookie;
    for (const left of [4, 3, 2, 1]) {
      const r = await verify(s.e, "00000000", cookie);
      expect(r.status).toBe(401);
      expect(
        CodeVerifyFailureDetailsSchema.parse((await errOf(r)).details),
      ).toEqual({
        reason: "invalid_code",
        attemptsLeft: left,
      });
      cookie = cookieOf(r, CODE_COOKIE);
    }
    const last = await verify(s.e, "00000000", cookie);
    expect((await errOf(last)).details).toEqual({ reason: "expired" });
  });

  it('"1234 567" and "1234a5678" are invalid_code and each uses an attempt', async () => {
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const s = await start(direct(), guest);
    const r1 = await verify(s.e, "1234 567", s.cookie);
    expect((await errOf(r1)).details).toEqual({
      reason: "invalid_code",
      attemptsLeft: 4,
    });
    const r2 = await verify(s.e, "1234a5678", cookieOf(r1, CODE_COOKIE));
    expect((await errOf(r2)).details).toEqual({
      reason: "invalid_code",
      attemptsLeft: 3,
    });
  });

  it("an address that never got a code answers exactly like a wrong guess", async () => {
    const seqFor = async (email: string) => {
      const s = await start(direct(), email);
      let cookie = s.cookie;
      const out = [];
      for (let i = 0; i < 5; i++) {
        const r = await verify(s.e, "00000000", cookie);
        out.push([r.status, (await errOf(r)).details]);
        cookie = cookieOf(r, CODE_COOKIE) ?? cookie;
      }
      return out;
    };
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    expect(await seqFor(uniq("nobody", "x.com"))).toEqual(await seqFor(guest));
  });

  it("no cookie or a forged cookie: no_pending", async () => {
    for (const cookie of [undefined, `${CODE_COOKIE}=abc.def`]) {
      const r = await verify(direct(), "12345678", cookie);
      expect(r.status).toBe(401);
      expect((await errOf(r)).details).toEqual({ reason: "no_pending" });
    }
  });

  it("next is safeNext'd", async () => {
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const s = await start(direct(), guest, "//evil.com");
    const r = await verify(s.e, s.code(), s.cookie);
    expect(CodeVerifiedSchema.parse(await r.json()).next).toBe("/");
  });

  it("the per-IP failure cap is 429 scope ip", async () => {
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const ip = "192.0.2.99";
    // RL_AUTH lets everything through, so the D1 failure cap is what refuses.
    // The pool's own RL_AUTH (20 a minute, shared by every test) refused
    // first, and a minute rolling over mid-loop let the last one through.
    const open = () =>
      direct({
        RL_AUTH: {
          limit: async () => ({ success: true }),
        } as unknown as RateLimit,
      });
    // Each request from its own address: three from one (address, IP) in ten
    // minutes would be refused, leaving no code to guess.
    let n = 0;
    const fresh = () => start(open(), guest, "/a/x", `198.51.100.${10 + n++}`);
    let s = await fresh();
    let last: Response | undefined;
    // The clock is pinned for the whole file: a window boundary mid-loop
    // would reset the count.
    for (let i = 0; i < 31; i++) {
      if (i % 5 === 0) s = await fresh();
      last = await verify(s.e, "00000000", s.cookie, { ip });
      // Every guess under the cap is a plain wrong code.
      if (i < 30) expect(last.status).toBe(401);
    }
    expect(last?.status).toBe(429);
    expect((await errOf(last as Response)).details).toMatchObject({
      scope: "ip",
    });
  });

  it("a guest whose eligibility ended between request and verify is refused", async () => {
    const guest = uniq("g", "x.com");
    const id = await seedUser(guest, "guest");
    const s = await start(direct(), guest);
    await env.DB.prepare("update users set status = 'removed' where id = ?")
      .bind(id)
      .run();
    const r = await verify(s.e, s.code(), s.cookie);
    expect(r.status).toBe(401);
    expect(cookieOf(r, SESSION)).toBeUndefined();
  });

  it("the code cookie can't be replayed from another install", async () => {
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const s = await start(direct(), guest);
    const other = { ...s.e, SESSION_SECRET: "q".repeat(32) } as Env;
    const r = await verify(other, s.code(), s.cookie);
    expect((await errOf(r)).details).toEqual({ reason: "no_pending" });
  });
});

describe("a SESSION_SECRET under 32 characters", () => {
  // No code keys can be derived, so the routes answer 503 code_unavailable
  // instead of a 500 on every request.
  const short = () => direct({ SESSION_SECRET: "s".repeat(20) });

  it("a code request is 503 code_unavailable", async () => {
    const r = await post(short(), AUTH.codeRequest, {
      email: "g@x.com",
      next: "/",
    });
    expect(r.status).toBe(503);
    expect(await errOf(r)).toMatchObject({ code: "code_unavailable" });
  });

  it("a verify that carries a pending cookie is 503 too", async () => {
    const r = await post(
      short(),
      AUTH.codeVerify,
      { code: "12345678" },
      { cookie: `${CODE_COOKIE}=abc.def` },
    );
    expect(r.status).toBe(503);
    expect(await errOf(r)).toMatchObject({ code: "code_unavailable" });
  });

  it("a verify with no pending cookie is still 401 before any key work", async () => {
    const r = await post(short(), AUTH.codeVerify, { code: "12345678" });
    expect(r.status).toBe(401);
    expect((await errOf(r)).details).toMatchObject({ reason: "no_pending" });
  });
});

describe("code routes: review fixes", () => {
  const pendingJson = (cookie: string | undefined) => {
    const v = (cookie ?? "").split("=")[1]?.split(".")[0] ?? "";
    return atob(v.replace(/-/g, "+").replace(/_/g, "/"));
  };

  it("no RL_AUTH binding outside dev: 503 code_unavailable", async () => {
    const r = await request(
      direct({ ENVIRONMENT: "production", RL_AUTH: undefined }),
      uniq("x", "x.com"),
    );
    expect(r.status).toBe(503);
    expect(await errOf(r)).toMatchObject({ code: "code_unavailable" });
  });

  it("hosted without Turnstile: 503 code_unavailable, before any counter or email", async () => {
    const m = mailer();
    const r = await request(
      withMail(
        direct({
          HOSTED: "1",
          TURNSTILE_SITE_KEY: undefined,
          TURNSTILE_SECRET: undefined,
        }),
        m,
      ),
      uniq("h", "x.com"),
    );
    expect(r.status).toBe(503);
    expect(await errOf(r)).toMatchObject({ code: "code_unavailable" });
    expect(cookieOf(r, CODE_COOKIE)).toBeUndefined();
    expect(m.sent).toHaveLength(0);
  });

  it("hosted with Turnstile configured still requires the token", async () => {
    const r = await request(
      direct({ HOSTED: "1", TURNSTILE_SITE_KEY: "k", TURNSTILE_SECRET: "s" }),
      uniq("h", "x.com"),
    );
    expect(r.status).toBe(400);
    expect((await errOf(r)).code).toBe("turnstile_required");
  });

  it("the pending cookie never holds the plaintext address", async () => {
    const addr = uniq("plain", "x.com");
    const r = await request(direct(), addr);
    const json = pendingJson(cookieOf(r, CODE_COOKIE));
    expect(json).not.toContain(addr);
    expect(json).not.toContain("plain-");
    expect(JSON.parse(json)).not.toHaveProperty("email");
  });

  it("a next past 512 bytes becomes / and keeps the cookie small", async () => {
    const guest = uniq("g", "x.com");
    await seedUser(guest, "guest");
    const m = mailer();
    const e = withMail(direct(), m);
    const r1 = await request(e, guest, { next: `/a/${"x".repeat(2000)}` });
    expect(setCookieLine(r1, CODE_COOKIE).length).toBeLessThan(1024);
    const r = await verify(e, m.codeFor(guest), cookieOf(r1, CODE_COOKIE));
    expect(CodeVerifiedSchema.parse(await r.json()).next).toBe("/");
    const long = `/a/${"y".repeat(500)}`;
    const ok = await request(e, uniq("g", "x.com"), { next: long });
    expect(JSON.parse(pendingJson(cookieOf(ok, CODE_COOKIE))).next).toBe(long);
  });

  it("carries a non-zero session epoch into the session", async () => {
    const guest = uniq("g", "x.com");
    const id = await seedUser(guest, "guest");
    await env.DB.prepare("update users set session_epoch = 3 where id = ?")
      .bind(id)
      .run();
    const m = mailer();
    const e = withMail(direct(), m);
    const r1 = await request(e, guest);
    const r = await verify(e, m.codeFor(guest), cookieOf(r1, CODE_COOKIE));
    expect(r.status).toBe(200);
    const sess = cookieOf(r, SESSION);
    expect(await readSession(e, sess?.split("=")[1])).toMatchObject({ e: 3 });
    const me = await app.fetch(
      new Request(`${APP}/api/v1/me`, { headers: { cookie: sess ?? "" } }),
      e,
    );
    expect(me.status).toBe(200);
  });

  // A row that appears between the eligibility check and ensureUser (a
  // concurrent sign-in or invite) is what the session gets, so role and link
  // are read again (#3184): an admin row signs in as that admin (an m
  // session), a Google-linked guest row as a capped guest.
  for (const kind of ["admin", "linked"] as const) {
    it(`a ${kind} row created during verify is re-checked: the session is the new row's`, async () => {
      const addr = uniq(`race-${kind}`, "x.com");
      await seedShare(addr);
      const m = mailer();
      const e = withMail(direct(), m);
      const r1 = await request(e, addr);
      const trig = `race_${kind}_${crypto.randomUUID().slice(0, 8)}`;
      const role = kind === "admin" ? "admin" : "guest";
      // A real id: the session is signed for the race row now.
      const rid = newId();
      const link =
        kind === "linked"
          ? `insert into identities (provider, subject, tenant, user_id, created_at) values ('google', 'sub-' || NEW.email, 'x.com', '${rid}', 0);`
          : "";
      await env.DB.prepare(
        `create trigger ${trig} before insert on users when NEW.email = '${addr}' and NEW.id <> '${rid}'
         begin
           insert into users (id, email, name, role, created_at, status) values ('${rid}', NEW.email, 'r', '${role}', 0, 'active');
           ${link}
         end`,
      ).run();
      try {
        const r = await verify(e, m.codeFor(addr), cookieOf(r1, CODE_COOKIE));
        expect(r.status).toBe(200);
        expect(CodeVerifiedSchema.parse(await r.json())).toMatchObject({
          readOnly: false,
          user: { email: addr, role },
        });
        const cookie = cookieOf(r, SESSION);
        const sess = await readSession(e, cookie?.split("=")[1]);
        expect(sess?.uid).toBe(rid);
        expect(sess?.m).toBe(kind === "admin" ? 1 : undefined);
        if (kind === "linked") {
          const meHosted = await meWith({ ...e, HOSTED: "1" }, cookie);
          expect(
            ((await meHosted.json()) as { auth: unknown }).auth,
          ).toMatchObject({ readOnly: true, cap: "guest" });
        }
      } finally {
        await env.DB.prepare(`drop trigger if exists ${trig}`).run();
      }
    });
  }

  it("an MCP OAuth popup logs in by code and completes consent", async () => {
    const W = "https://app.localhost";
    const REDIRECT = "http://localhost:3333/cb";
    const b64 = (b: ArrayBuffer | Uint8Array) =>
      btoa(String.fromCharCode(...new Uint8Array(b)))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    const member = uniq("mcp");
    await seedUser(member, "member");
    const m = mailer();
    const e = withMail(trial(), m);
    const call = (req: Request) => callWorker(req, e);
    const reg = await call(
      new Request(`${W}/oauth/register`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": nextIp(),
        },
        body: JSON.stringify({
          client_name: "Popup Agent",
          redirect_uris: [REDIRECT],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        }),
      }),
    );
    expect(reg.status).toBe(201);
    const clientId = ((await reg.json()) as { client_id: string }).client_id;
    const verifier = b64(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    );
    const authorize = `${W}/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st4te",
      resource: `${W}/mcp`,
    })}`;
    // 1. No session: the popup goes to sign-in, which sends it to the SPA.
    const a1 = await call(new Request(authorize));
    expect(a1.status).toBe(302);
    const login = new URL(a1.headers.get("location") ?? "", W);
    const l1 = await call(new Request(`${W}${login.pathname}${login.search}`));
    const spa = new URL(l1.headers.get("location") ?? "", W);
    const next = spa.searchParams.get("next") ?? "";
    const u = new URL(authorize);
    expect(next).toBe(`${u.pathname}${u.search}`);
    // 2. The SPA requests a code with that next, then verifies it.
    const ts = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json(TURNSTILE_OK));
    const rq = await request(e, member, { next, token: "ok" });
    ts.mockRestore();
    expect(rq.status).toBe(202);
    const vr = await verify(e, m.codeFor(member), cookieOf(rq, CODE_COOKIE));
    expect(vr.status).toBe(200);
    const body = CodeVerifiedSchema.parse(await vr.json());
    expect(body.next).toBe(next);
    const session = cookieOf(vr, SESSION) ?? "";
    // 3. Back at the authorize URL: consent, approve, token.
    const page = await call(
      new Request(`${W}${body.next}`, { headers: { cookie: session } }),
    );
    expect(page.status).toBe(200);
    expect(page.headers.get("cross-origin-opener-policy")).toBeNull();
    const html = await page.text();
    const field = (n: string) =>
      new RegExp(`name="${n}" value="([^"]*)"`).exec(html)?.[1] ?? "";
    const form = new URLSearchParams({
      csrf: field("csrf"),
      request: field("request"),
      decision: "approve",
    }).toString();
    const bound = page.headers.getSetCookie().map((c) => c.split(";")[0]);
    const d = await call(
      new Request(`${W}/oauth/authorize`, {
        method: "POST",
        headers: {
          cookie: [session, ...bound].join("; "),
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(form.length),
        },
        body: form,
      }),
    );
    expect(d.status).toBe(302);
    const loc = new URL(d.headers.get("location") ?? "");
    expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
    expect(loc.searchParams.get("state")).toBe("st4te");
    const t = await call(
      new Request(`${W}/oauth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": nextIp(),
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: loc.searchParams.get("code") ?? "",
          redirect_uri: REDIRECT,
          client_id: clientId,
          code_verifier: verifier,
          resource: `${W}/mcp`,
        }).toString(),
      }),
    );
    expect(t.status).toBe(200);
    expect(
      ((await t.json()) as { access_token?: string }).access_token,
    ).toBeTruthy();
  });
});

// Review item 13: a re-request that sends nothing (resend_wait, capped,
// pool_full, send_failed) must not orphan the code already in the inbox.
describe("a code re-request keeps the pending request id", () => {
  const ridOf = (cookie: string | undefined) => {
    const v = (cookie ?? "").split("=")[1]?.split(".")[0] ?? "";
    return (
      JSON.parse(atob(v.replace(/-/g, "+").replace(/_/g, "/"))) as {
        rid: string;
      }
    ).rid;
  };

  it("a re-request inside the resend wait leaves the first code usable", async () => {
    const guest = uniq("rs", "x.com");
    await seedUser(guest, "guest");
    const m = mailer();
    const e = withMail(direct(), m);
    const ip = "198.51.100.201";
    const r1 = await request(e, guest, { ip });
    const first = m.codeFor(guest);
    const r2 = await request(e, guest, {
      ip,
      cookie: cookieOf(r1, CODE_COOKIE),
    });
    expect(m.sent).toHaveLength(1);
    // The 202 is the same either way: nothing says whether a code went out.
    expect(await r2.json()).toEqual(await r1.json());
    expect(ridOf(cookieOf(r2, CODE_COOKIE))).toBe(
      ridOf(cookieOf(r1, CODE_COOKIE)),
    );
    const v = await verify(e, first, cookieOf(r2, CODE_COOKIE), { ip });
    expect(v.status).toBe(200);
  });

  it("a resend after the wait replaces the code under the same id", async () => {
    const guest = uniq("rs2", "x.com");
    await seedUser(guest, "guest");
    const m = mailer();
    const e = withMail(direct(), m);
    const ip = "198.51.100.202";
    const r1 = await request(e, guest, { ip });
    const first = m.codeFor(guest);
    const later = Date.now() + 61_000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    const r2 = await request(e, guest, {
      ip,
      cookie: cookieOf(r1, CODE_COOKIE),
    });
    expect(m.sent).toHaveLength(2);
    const second = m.codeFor(guest);
    expect(second).not.toBe(first);
    const c2 = cookieOf(r2, CODE_COOKIE);
    const bad = await verify(e, first, c2, { ip });
    expect(bad.status).toBe(401);
    const ok = await verify(e, second, cookieOf(bad, CODE_COOKIE) ?? c2, {
      ip,
    });
    expect(ok.status).toBe(200);
  });

  it("a resend whose email fails leaves the earlier code usable", async () => {
    const guest = uniq("rs3", "x.com");
    await seedUser(guest, "guest");
    const m = mailer();
    const ip = "198.51.100.203";
    const r1 = await request(withMail(direct(), m), guest, { ip });
    const first = m.codeFor(guest);
    const later = Date.now() + 61_000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    const r2 = await request(withMail(direct(), mailer(true)), guest, {
      ip,
      cookie: cookieOf(r1, CODE_COOKIE),
    });
    expect(r2.status).toBe(202);
    const v = await verify(
      withMail(direct(), m),
      first,
      cookieOf(r2, CODE_COOKIE),
      { ip },
    );
    expect(v.status).toBe(200);
  });

  it("a cookie for another address, or none, gets a new id", async () => {
    const a = uniq("rsa", "x.com");
    const b = uniq("rsb", "x.com");
    const e = withMail(direct());
    const r1 = await request(e, a);
    const r2 = await request(e, b, { cookie: cookieOf(r1, CODE_COOKIE) });
    const r3 = await request(e, a);
    const rid1 = ridOf(cookieOf(r1, CODE_COOKIE));
    expect(ridOf(cookieOf(r2, CODE_COOKIE))).not.toBe(rid1);
    expect(ridOf(cookieOf(r3, CODE_COOKIE))).not.toBe(rid1);
  });
});

// Review item 36b: next (up to 512 bytes) plus a long address could push the
// pending cookie past its own 1024-byte read limit, so verify said no_pending.
describe("the pending cookie fits its read limit", () => {
  it("a 60-character address with a 512-byte next logs in, next falls back to /", async () => {
    const base = uniq("l", "x.com");
    const at = base.indexOf("@");
    const guest = `${base.slice(0, at)}${"z".repeat(60 - base.length)}${base.slice(at)}`;
    expect(guest).toHaveLength(60);
    await seedUser(guest, "guest");
    const m = mailer();
    const e = withMail(direct(), m);
    const next = `/a/${"n".repeat(509)}`;
    expect(next).toHaveLength(512);
    const r1 = await request(e, guest, { next });
    const raw = cookieOf(r1, CODE_COOKIE)?.slice(CODE_COOKIE.length + 1) ?? "";
    expect(raw.length).toBeLessThanOrEqual(1024);
    const r = await verify(e, m.codeFor(guest), cookieOf(r1, CODE_COOKIE));
    expect(r.status).toBe(200);
    expect(CodeVerifiedSchema.parse(await r.json()).next).toBe("/");
  });
});

// #813 review: a resend whose email fails puts the earlier code back. That
// restore must never revive a code consumed while the resend ran, nor erase
// guesses made against the row meanwhile.
describe("a failed resend's restore", () => {
  const SELECT = "select code_hash, expires_at";
  /**
   * A DB whose read of the replaced row is followed (old shape: a separate
   * read) or preceded (one batch) by `consume` deleting that row, as a
   * verify landing in the resend's window would.
   */
  function racingDb(consume: (ek: string, rid: string) => Promise<unknown>) {
    const reads = new WeakMap<object, [string, string]>();
    return new Proxy(env.DB, {
      get(t, k) {
        if (k === "prepare")
          return (sql: string) => {
            const s = t.prepare(sql);
            if (!sql.startsWith(SELECT)) return s;
            const bind = s.bind.bind(s);
            s.bind = (...a: unknown[]) => {
              const b = bind(...a);
              reads.set(b, [String(a[0]), String(a[1])]);
              const first = b.first.bind(b);
              b.first = (async (...x: unknown[]) => {
                const r = await first(...(x as []));
                await consume(String(a[0]), String(a[1]));
                return r;
              }) as typeof b.first;
              return b;
            };
            return s;
          };
        if (k === "batch")
          return async (stmts: D1PreparedStatement[]) => {
            const read = stmts.map((x) => reads.get(x)).find(Boolean);
            if (read) await consume(read[0], read[1]);
            return t.batch(stmts);
          };
        const v = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  }

  it("never revives a code consumed during the resend", async () => {
    const guest = uniq("rv", "x.com");
    await seedUser(guest, "guest");
    const m = mailer();
    const ip = "198.51.100.211";
    const r1 = await request(withMail(direct(), m), guest, { ip });
    const first = m.codeFor(guest);
    const later = Date.now() + 61_000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    const DB = racingDb((ek, rid) =>
      env.DB.prepare(
        "delete from login_codes where email_key = ? and request_id = ?",
      )
        .bind(ek, rid)
        .run(),
    );
    const r2 = await request(
      { ...withMail(direct(), mailer(true)), DB } as Env,
      guest,
      { ip, cookie: cookieOf(r1, CODE_COOKIE) },
    );
    expect(r2.status).toBe(202);
    const v = await verify(
      withMail(direct(), m),
      first,
      cookieOf(r2, CODE_COOKIE),
      { ip },
    );
    expect(v.status).toBe(401);
  });

  it("keeps guesses made against the new code while the send failed", async () => {
    const guest = uniq("rg", "x.com");
    await seedUser(guest, "guest");
    const m = mailer();
    const ip = "198.51.100.212";
    const e = withMail(direct(), m);
    const r1 = await request(e, guest, { ip });
    const first = m.codeFor(guest);
    const wrong = first === "00000000" ? "11111111" : "00000000";
    const g1 = await verify(e, wrong, cookieOf(r1, CODE_COOKIE), { ip });
    expect(g1.status).toBe(401);
    const later = Date.now() + 61_000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    // Three guesses land on the new row before the send gives up.
    const ek = await emailKey(direct(), guest);
    const failing = {
      ...withMail(direct()),
      EMAIL: {
        async send() {
          await env.DB.prepare(
            "update login_codes set attempts = attempts + 3 where email_key = ?",
          )
            .bind(ek)
            .run();
          throw new Error("E_SEND_FAILED");
        },
      } as unknown as SendEmail,
    } as Env;
    const r2 = await request(failing, guest, {
      ip,
      cookie: cookieOf(g1, CODE_COOKIE),
    });
    let cookie = cookieOf(r2, CODE_COOKIE);
    for (let i = 0; i < 2; i++) {
      const g = await verify(e, wrong, cookie, { ip });
      expect(g.status).toBe(401);
      cookie = cookieOf(g, CODE_COOKIE) ?? cookie;
    }
    // 1 + 3 + 2 tries: the earlier code's five are spent.
    expect((await verify(e, first, cookie, { ip })).status).toBe(401);
  });
});

describe("the Welcome on the email-code path (#2632)", () => {
  const welcomes = (userId: string) =>
    env.DB.prepare(
      "select id from artifacts where owner_id = ?1 and title = 'Welcome'",
    )
      .bind(userId)
      .all();
  async function signIn(email: string, install = trial()) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json(TURNSTILE_OK),
    );
    const m = mailer();
    const e = withMail(install, m);
    const r1 = await request(e, email, { token: "ok" });
    return verify(e, m.codeFor(email), cookieOf(r1, CODE_COOKIE));
  }

  it("Quick start replaces Welcome on first code sign-in and the first onboarding read", async () => {
    const email = uniq("quick");
    const id = await seedUser(email, "member");
    const e = trial({ FLAG_OVERRIDES: "onboarding.inspiration_v1=true" });
    const signedIn = await signIn(email, e);
    expect(signedIn.status).toBe(200);
    expect((await welcomes(id)).results).toHaveLength(0);
    const cookie = cookieOf(signedIn, SESSION);
    if (!cookie) throw new Error("Missing session");
    const onboarding = await fetchAndWait(
      app,
      new Request(`${APP}${R.onboarding}`, {
        headers: { cookie, "x-oa-request": "1" },
      }),
      e,
    );
    expect(await onboarding.json()).toMatchObject({
      welcomeId: null,
      firstArtifact: null,
      hasArtifacts: false,
    });
    expect((await welcomes(id)).results).toHaveLength(0);
  });

  it("a member's own private Welcome is seeded on their first code sign-in, once", async () => {
    const email = uniq("mem");
    const id = await seedUser(email, "member");
    expect((await signIn(email)).status).toBe(200);
    expect((await welcomes(id)).results).toHaveLength(1);
    // Private, and the member's own: one Welcome row per person, never a second.
    await env.DB.prepare("update users set last_seen_at = null where id = ?1")
      .bind(id)
      .run();
    const { seedWelcome } = await import("../src/services/onboarding.js");
    const { getUser } = await import("../src/services/users.js");
    const u = await getUser(env, id);
    if (u) await seedWelcome(env, u);
    expect((await welcomes(id)).results).toHaveLength(1);
    expect(
      (
        await env.DB.prepare(
          "select visibility from artifacts where owner_id = ?1 and title = 'Welcome'",
        )
          .bind(id)
          .first<{ visibility: string }>()
      )?.visibility,
    ).toBe("private");
  });

  it("a guest's code sign-in seeds nothing", async () => {
    const email = uniq("g", "x.com");
    const id = await seedUser(email, "guest");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json(TURNSTILE_OK),
    );
    const m = mailer();
    const e = withMail(direct(), m);
    const r1 = await request(e, email);
    expect(
      (await verify(e, m.codeFor(email), cookieOf(r1, CODE_COOKIE))).status,
    ).toBe(200);
    expect((await welcomes(id)).results).toHaveLength(0);
  });
});
