import { env } from "cloudflare:workers";
import { AUTH, CodeVerifiedSchema, R } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { authConfig } from "../src/auth/config.js";
import type { VerifiedIdentity } from "../src/auth/providers/types.js";
import { readSession, sessionCookieName } from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import { admit, codeEligibility, codeRule } from "../src/services/identity.js";
import { SEAT_LIMIT_KEY } from "../src/services/seat-limit.js";
import { insertBootstrapOwner } from "../src/services/users.js";
import { direct, mailer, seedUser, trial, uniq } from "./auth-helpers.js";
import { fetchAndWait } from "./helpers.js";

// #6172: bootstrap OWNER_EMAIL as owner during email-code sign-in on fresh
// shared workspaces (empty `users`, AUTH_DOMAIN_JOIN="invite", AUTH_DOMAINS="").

const app = createApp();
const APP = "http://app.localhost";
const TURNSTILE_OK = {
  success: true,
  hostname: "app.localhost",
  action: "code_request",
};
const SESSION = sessionCookieName(env);
const CODE_COOKIE = "oa_code";
const T0 = Date.UTC(2031, 3, 10, 12, 5, 0);

let ipSeq = 0;
const freshIp = () => {
  ipSeq++;
  return `198.18.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
};

async function resetWorkspaceDb() {
  // Clean tables so each test starts from a genuinely fresh workspace.
  await env.DB.batch([
    env.DB.prepare("delete from audit_events"),
    env.DB.prepare("delete from shares"),
    env.DB.prepare("delete from artifacts"),
    env.DB.prepare("delete from identities"),
    env.DB.prepare("delete from login_codes"),
    env.DB.prepare("delete from counters"),
    env.DB.prepare("delete from settings"),
    env.DB.prepare("delete from space_members"),
    env.DB.prepare("delete from spaces"),
    env.DB.prepare("delete from users"),
  ]);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  await resetWorkspaceDb();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type PostOpts = {
  cookie?: string;
  ip?: string;
  headers?: Record<string, string>;
};

async function post(e: Env, path: string, body: unknown, o: PostOpts = {}) {
  const waits: Promise<unknown>[] = [];
  const res = await app.fetch(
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
  await Promise.all(waits);
  return res;
}

const cookieOf = (r: Response, name: string) => {
  const c = r.headers.getSetCookie().find((s) => s.startsWith(`${name}=`));
  return c ? `${name}=${c.slice(name.length + 1).split(";")[0]}` : undefined;
};

const withMail = (e: Env, m = mailer()) => ({ ...e, ...m.env }) as Env;

const requestCode = (
  e: Env,
  email: string,
  o: PostOpts & { token?: string; next?: string } = {},
) =>
  post(
    e,
    AUTH.codeRequest,
    {
      email,
      next: o.next ?? "/",
      ...(o.token ? { turnstileToken: o.token } : {}),
    },
    o,
  );

const verifyCodeReq = (
  e: Env,
  code: string,
  cookie: string | undefined,
  o: PostOpts = {},
) => post(e, AUTH.codeVerify, { code }, { ...o, cookie });

const meWith = (e: Env, cookie: string | undefined) =>
  fetchAndWait(
    app,
    new Request(`${APP}${R.me}`, { headers: { cookie: cookie ?? "" } }),
    e,
  );

/** Fresh self-hosted workspace env matching shared-topology invite-only defaults. */
const freshSelfHosted = (over: Partial<Env> = {}): Env =>
  direct({
    AUTH_PROVIDERS: "google,email",
    AUTH_DOMAINS: "",
    AUTH_DOMAIN_JOIN: "invite",
    OWNER_EMAIL: "founder@example.com",
    ...over,
  });

/** Fresh hosted (HOSTED=1) shared workspace env with Turnstile enabled. */
const freshHosted = (over: Partial<Env> = {}): Env =>
  direct({
    HOSTED: "1",
    AUTH_PROVIDERS: "email",
    AUTH_DOMAINS: "",
    AUTH_DOMAIN_JOIN: "invite",
    TURNSTILE_SITE_KEY: "k",
    TURNSTILE_SECRET: "s",
    OWNER_EMAIL: "founder@example.com",
    ...over,
  });

const ownerCount = async () =>
  (
    (await env.DB.prepare(
      "select count(*) as n from users where role = 'owner'",
    ).first<{ n: number }>()) ?? { n: 0 }
  ).n;

const userRows = async () =>
  (
    await env.DB.prepare(
      "select id, email, role, status from users order by created_at asc",
    ).all<{ id: string; email: string; role: string; status: string }>()
  ).results;

describe("unit: codeEligibility, codeRule, and insertBootstrapOwner (#6172)", () => {
  it("fresh workspace: OWNER_EMAIL is eligible as owner (even with invite-only, empty domains, mixed case & whitespace)", async () => {
    const e = freshSelfHosted({ OWNER_EMAIL: "  Founder@Example.COM  " });
    expect(
      await codeEligibility(e, authConfig(e), "  FOUNDER@example.com "),
    ).toEqual({
      kind: "member",
      userId: null,
      role: "owner",
    });

    // Also eligible when OWNER_EMAIL is inside AUTH_DOMAINS while Google is on (domainCodes off).
    const inDom = freshSelfHosted({
      AUTH_DOMAINS: "example.com",
      AUTH_PROVIDERS: "google,email",
      AUTH_DOMAIN_JOIN: "invite",
      OWNER_EMAIL: "founder@example.com",
    });
    expect(
      await codeEligibility(inDom, authConfig(inDom), "founder@example.com"),
    ).toEqual({
      kind: "member",
      userId: null,
      role: "owner",
    });

    // Hosted mode parity.
    const h = freshHosted({ OWNER_EMAIL: "Founder@Example.COM" });
    expect(
      await codeEligibility(h, authConfig(h), "founder@example.com"),
    ).toEqual({
      kind: "member",
      userId: null,
      role: "owner",
    });
  });

  it("fresh workspace: non-owner email and blank OWNER_EMAIL remain ineligible", async () => {
    const e = freshSelfHosted({ OWNER_EMAIL: "founder@example.com" });
    expect(
      await codeEligibility(e, authConfig(e), "stranger@example.com"),
    ).toEqual({
      kind: "none",
      why: "no_share",
    });

    const emptyOwner = freshSelfHosted({ OWNER_EMAIL: "   " });
    expect(
      await codeEligibility(
        emptyOwner,
        authConfig(emptyOwner),
        "anyone@example.com",
      ),
    ).toEqual({
      kind: "none",
      why: "no_share",
    });
  });

  it("existing owner present (active or removed): OWNER_EMAIL does NOT bootstrap or bypass invite rules", async () => {
    const e = freshSelfHosted({ OWNER_EMAIL: "founder@example.com" });
    await seedUser("other-owner@example.com", "owner");
    expect(
      await codeEligibility(e, authConfig(e), "founder@example.com"),
    ).toEqual({
      kind: "none",
      why: "no_share",
    });

    // Even a removed owner row blocks re-bootstrapping (matches admit() AN_OWNER).
    await env.DB.prepare(
      "update users set status = 'removed' where email = 'other-owner@example.com'",
    ).run();
    expect(
      await codeEligibility(e, authConfig(e), "founder@example.com"),
    ).toEqual({
      kind: "none",
      why: "no_share",
    });
  });

  it("removed or suspended row for OWNER_EMAIL itself stays ineligible even if no owner exists", async () => {
    for (const status of ["removed", "suspended"] as const) {
      await resetWorkspaceDb();
      const e = freshSelfHosted({ OWNER_EMAIL: "founder@example.com" });
      await seedUser("founder@example.com", "member", { status });
      expect(
        await codeEligibility(e, authConfig(e), "founder@example.com"),
      ).toEqual({
        kind: "none",
        why: "row_inactive",
      });
    }
  });

  it("codeRule honors bootstrapOwner only when no row exists", async () => {
    const cfg = authConfig(freshSelfHosted());
    expect(
      await codeRule(
        cfg,
        "founder@example.com",
        null,
        async () => false,
        async () => true,
      ),
    ).toEqual({ kind: "member", userId: null, role: "owner" });

    // Never promotes an existing removed row.
    expect(
      await codeRule(
        cfg,
        "founder@example.com",
        { id: "u1", role: "member", status: "removed", linked: false },
        async () => false,
        async () => true,
      ),
    ).toEqual({ kind: "none", why: "row_inactive" });
  });

  it("insertBootstrapOwner enforces single-owner invariant in SQL under concurrency", async () => {
    const now = Date.now();
    await Promise.all([
      insertBootstrapOwner(env, {
        email: "first@example.com",
        name: "first",
        now,
      }).run(),
      insertBootstrapOwner(env, {
        email: "second@example.com",
        name: "second",
        now,
      }).run(),
    ]);
    expect(await ownerCount()).toBe(1);
    expect((await userRows()).length).toBe(1);
  });
});

describe("integration: email-code sign-in bootstrap for OWNER_EMAIL (#6172)", () => {
  it("self-hosted fresh workspace: OWNER_EMAIL (mixed case/whitespace) requests, redeems, becomes owner, and /me works", async () => {
    const m = mailer();
    const e = withMail(
      freshSelfHosted({ OWNER_EMAIL: "  Founder@Example.COM  " }),
      m,
    );

    const req = await requestCode(e, "  FOUNDER@example.com ");
    expect(req.status).toBe(202);
    expect(m.sent.map((x) => x.to)).toEqual(["founder@example.com"]);

    const code = m.codeFor("founder@example.com");
    const ver = await verifyCodeReq(e, code, cookieOf(req, CODE_COOKIE));
    expect(ver.status).toBe(200);
    const body = CodeVerifiedSchema.parse(await ver.json());
    expect(body).toMatchObject({
      readOnly: false,
      user: { email: "founder@example.com", role: "owner" },
    });

    const sessCookie = cookieOf(ver, SESSION);
    expect(sessCookie).toBeTruthy();
    const sess = await readSession(e, sessCookie?.split("=")[1]);
    expect(sess).toMatchObject({ p: "code", m: 1 });

    const me = await meWith(e, sessCookie);
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as {
      user: { email: string; role: string };
      auth: { readOnly: boolean; cap?: unknown };
      instance: { hosted: boolean };
    };
    expect(meBody.user).toMatchObject({
      email: "founder@example.com",
      role: "owner",
    });
    expect(meBody.auth.readOnly).toBe(false);
    expect(meBody.auth.cap ?? null).toBeNull();
    expect(meBody.instance.hosted).toBe(false);

    // Audit row recorded for the sign-in.
    const audit = await env.DB.prepare(
      "select count(*) as n from audit_events where action = 'auth.signin' and target_id = ?",
    )
      .bind(body.user.id)
      .first<{ n: number }>();
    expect(audit?.n).toBe(1);
    expect(await ownerCount()).toBe(1);
  });

  it("fresh workspace: first-owner bootstrap bypasses seat-limit checks (matches admit())", async () => {
    // Seed 1 active member (no owner yet) and set seat_limit = 1 so 0 seats remain.
    await seedUser("early-member@example.com", "member");
    await env.DB.prepare(
      "update users set last_seen_at = ? where email = 'early-member@example.com'",
    )
      .bind(Date.now())
      .run();
    await env.DB.prepare(
      "insert into settings (key, value) values (?1, '1') on conflict (key) do update set value = '1'",
    )
      .bind(SEAT_LIMIT_KEY)
      .run();

    const m = mailer();
    const e = withMail(
      freshSelfHosted({ OWNER_EMAIL: "founder@example.com" }),
      m,
    );
    const req = await requestCode(e, "founder@example.com");
    expect(req.status).toBe(202);
    const ver = await verifyCodeReq(
      e,
      m.codeFor("founder@example.com"),
      cookieOf(req, CODE_COOKIE),
    );
    expect(ver.status).toBe(200);
    expect(CodeVerifiedSchema.parse(await ver.json())).toMatchObject({
      readOnly: false,
      user: { email: "founder@example.com", role: "owner" },
    });
    expect(await ownerCount()).toBe(1);
  });

  it("HOSTED=1 fresh shared workspace: OWNER_EMAIL bootstraps as owner; non-owner is ineligible", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json(TURNSTILE_OK),
    );
    const m = mailer();
    const e = withMail(
      freshHosted({ OWNER_EMAIL: "Founder@Shared.Example" }),
      m,
    );

    // Non-owner on same fresh hosted workspace: 202 (enumeration resistant), no email sent.
    const strangerReq = await requestCode(e, "stranger@shared.example", {
      token: "ok",
    });
    expect(strangerReq.status).toBe(202);
    expect(m.sent).toHaveLength(0);
    const strangerVer = await verifyCodeReq(
      e,
      "12345678",
      cookieOf(strangerReq, CODE_COOKIE),
    );
    expect(strangerVer.status).toBe(401);
    expect(await userRows()).toHaveLength(0);

    // OWNER_EMAIL requests code -> sent -> redeems -> owner!
    const ownerReq = await requestCode(e, " founder@shared.example ", {
      token: "ok",
    });
    expect(ownerReq.status).toBe(202);
    expect(m.sent.map((x) => x.to)).toEqual(["founder@shared.example"]);

    const ownerVer = await verifyCodeReq(
      e,
      m.codeFor("founder@shared.example"),
      cookieOf(ownerReq, CODE_COOKIE),
    );
    expect(ownerVer.status).toBe(200);
    expect(CodeVerifiedSchema.parse(await ownerVer.json())).toMatchObject({
      readOnly: false,
      user: { email: "founder@shared.example", role: "owner" },
    });

    const sessCookie = cookieOf(ownerVer, SESSION);
    const me = await meWith(e, sessCookie);
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as {
      user: { email: string; role: string };
      auth: { readOnly: boolean; cap?: unknown };
      instance: { hosted: boolean };
    };
    expect(meBody.user).toMatchObject({
      email: "founder@shared.example",
      role: "owner",
    });
    expect(meBody.auth.readOnly).toBe(false);
    expect(meBody.auth.cap ?? null).toBeNull();
    expect(meBody.instance.hosted).toBe(true);
  });

  it("self-hosted fresh workspace: non-owner email gets no code and cannot redeem", async () => {
    const m = mailer();
    const e = withMail(
      freshSelfHosted({ OWNER_EMAIL: "founder@example.com" }),
      m,
    );
    const req = await requestCode(e, "nobody@example.com");
    expect(req.status).toBe(202);
    expect(m.sent).toHaveLength(0);
    const ver = await verifyCodeReq(e, "00000000", cookieOf(req, CODE_COOKIE));
    expect(ver.status).toBe(401);
    expect(cookieOf(ver, SESSION)).toBeUndefined();
    expect(await userRows()).toHaveLength(0);
  });

  it("existing owner present: OWNER_EMAIL does not re-bootstrap a second owner or bypass invite rules", async () => {
    await seedUser("existing-owner@example.com", "owner");
    const m = mailer();
    const e = withMail(
      freshSelfHosted({ OWNER_EMAIL: "founder@example.com" }),
      m,
    );
    const req = await requestCode(e, "founder@example.com");
    expect(req.status).toBe(202);
    expect(m.sent).toHaveLength(0);
    expect(await ownerCount()).toBe(1);

    // On a domain-join=member trial workspace where an owner already exists,
    // OWNER_EMAIL joins as a normal member (never a second owner).
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json(TURNSTILE_OK),
    );
    const tm = mailer();
    const te = withMail(
      trial({
        AUTH_DOMAINS: "a.com",
        AUTH_DOMAIN_JOIN: "member",
        OWNER_EMAIL: "founder@a.com",
      }),
      tm,
    );
    const treq = await requestCode(te, "founder@a.com", { token: "ok" });
    expect(treq.status).toBe(202);
    expect(tm.sent.map((x) => x.to)).toEqual(["founder@a.com"]);
    const tver = await verifyCodeReq(
      te,
      tm.codeFor("founder@a.com"),
      cookieOf(treq, CODE_COOKIE),
    );
    expect(tver.status).toBe(200);
    expect(CodeVerifiedSchema.parse(await tver.json())).toMatchObject({
      user: { email: "founder@a.com", role: "member" },
    });
    expect(await ownerCount()).toBe(1);
  });

  it("TOCTOU (request -> another owner inserted -> verify): fails closed and creates no second owner", async () => {
    for (const hosted of [false, true]) {
      await resetWorkspaceDb();
      if (hosted) {
        vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
          Response.json(TURNSTILE_OK),
        );
      }
      const m = mailer();
      const e = withMail(
        hosted
          ? freshHosted({ OWNER_EMAIL: "founder@example.com" })
          : freshSelfHosted({ OWNER_EMAIL: "founder@example.com" }),
        m,
      );

      // Step 1: OWNER_EMAIL requests a code while `users` is empty.
      const req = await requestCode(e, "founder@example.com", {
        ...(hosted ? { token: "ok" } : {}),
      });
      expect(req.status).toBe(202);
      const code = m.codeFor("founder@example.com");

      // Step 2: Before redemption, another owner row is inserted.
      await seedUser("other-owner@example.com", "owner");

      // Step 3: Redeeming the earlier-issued bootstrap code fails closed!
      const ver = await verifyCodeReq(e, code, cookieOf(req, CODE_COOKIE));
      expect(ver.status).toBe(401);
      expect(cookieOf(ver, SESSION)).toBeUndefined();
      expect(await ownerCount()).toBe(1);
      expect(await userRows()).toMatchObject([
        { email: "other-owner@example.com", role: "owner" },
      ]);
    }
  });

  it("race during verify (owner inserted between eligibility check and SQL insert): SQL guard fails closed", async () => {
    const m = mailer();
    const e = withMail(
      freshSelfHosted({ OWNER_EMAIL: "founder@example.com" }),
      m,
    );
    const req = await requestCode(e, "founder@example.com");
    expect(req.status).toBe(202);
    const code = m.codeFor("founder@example.com");

    // Intercept the guarded bootstrap insert so another owner lands right before it executes.
    let raced = false;
    const real = e.DB;
    const DB = new Proxy(real, {
      get(t, k) {
        if (k !== "prepare") return Reflect.get(t, k, t);
        return (sql: string) => {
          const st = t.prepare(sql);
          if (
            !sql.includes(
              "where not exists (select 1 from users where role = 'owner')",
            )
          )
            return st;
          return new Proxy(st, {
            get(st0, k0) {
              if (k0 !== "bind") return Reflect.get(st0, k0, st0);
              return (...args: unknown[]) => {
                const bound = st0.bind(...args);
                return new Proxy(bound, {
                  get(b0, k1) {
                    if (k1 !== "run") return Reflect.get(b0, k1, b0);
                    return async (...a: unknown[]) => {
                      if (!raced) {
                        raced = true;
                        await seedUser("racer-owner@example.com", "owner");
                      }
                      return (b0.run as (...x: unknown[]) => unknown)(...a);
                    };
                  },
                });
              };
            },
          });
        };
      },
    });

    const ver = await verifyCodeReq(
      { ...e, DB } as Env,
      code,
      cookieOf(req, CODE_COOKIE),
    );
    expect(raced).toBe(true);
    expect(ver.status).toBe(401);
    expect(cookieOf(ver, SESSION)).toBeUndefined();
    expect(await ownerCount()).toBe(1);
    expect(await userRows()).toMatchObject([
      { email: "racer-owner@example.com", role: "owner" },
    ]);
  });

  it("concurrent email-code verify and Google admit() for OWNER_EMAIL create exactly one owner", async () => {
    const email = uniq("boss", "a.com");
    const m = mailer();
    const e = withMail(
      freshSelfHosted({
        AUTH_DOMAINS: "a.com",
        AUTH_DOMAIN_JOIN: "invite",
        OWNER_EMAIL: email,
      }),
      m,
    );
    const req = await requestCode(e, email);
    expect(req.status).toBe(202);
    const code = m.codeFor(email);
    const cookie = cookieOf(req, CODE_COOKIE);

    const googleId: VerifiedIdentity = {
      provider: "google",
      emailVerified: true,
      subject: `sub-${crypto.randomUUID()}`,
      email,
      name: "Boss",
      tenant: "a.com",
    };

    const [verRes, admitRes] = await Promise.all([
      verifyCodeReq(e, code, cookie),
      admit(e, authConfig(e), googleId),
    ]);
    expect(verRes.status).toBe(200);
    expect(admitRes).toMatchObject({
      ok: true,
      user: { email, role: "owner" },
    });
    expect(await ownerCount()).toBe(1);
    expect(await userRows()).toHaveLength(1);
  });
});
