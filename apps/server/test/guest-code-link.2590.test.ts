// #2590 G2: a first Google login refused with needs_code (weak evidence for
// its address) links after an emailed code to that exact address.
import { env } from "cloudflare:workers";
import { AUTH, R, SIGN_IN_PAGE } from "@oa/shared";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../src/app.js";
import { codesKey, emailKey } from "../src/auth/codes.js";
import { authConfig } from "../src/auth/config.js";
import {
  isLinkOnlyProvider,
  providerGeneration,
  setProviderEnabled,
} from "../src/auth/provider-sessions.js";
import { readSession } from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import { linkSetCookie } from "../src/routes/codes.js";
import {
  admit,
  codeEligibility,
  linkEligibility,
} from "../src/services/identity.js";
import { shareReach } from "../src/services/reach.js";
import { b64urlDecode, b64urlEncode, hmacSign } from "../src/util/crypto.js";
import { direct, mailer, seedShare, seedUser, uniq } from "./auth-helpers.js";
import { backgroundWork } from "./drain.js";
import { fakeGoogle } from "./fixtures/fake-google.js";
import { errOf, fetchAndWait, login } from "./helpers.js";

const app = createApp();
const APP = "http://app.localhost";
const ctx = { waitUntil() {}, passThroughOnException() {} } as never;

const get = (e: Env, path: string, cookie?: string) =>
  app.fetch(
    new Request(`${APP}${path}`, cookie ? { headers: { cookie } } : {}),
    e,
    ctx,
  );
const post = async (
  e: Env,
  path: string,
  body: unknown,
  cookie?: string,
  ip = "198.51.100.88",
) => {
  const work = backgroundWork();
  const r = await app.fetch(
    new Request(`${APP}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-oa-request": "1",
        "sec-fetch-site": "same-origin",
        "cf-connecting-ip": ip,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
    e,
    {
      waitUntil: work.ctx.waitUntil,
      passThroughOnException() {},
    } as never,
  );
  await work.drain();
  return r;
};

async function google(e: Env, claims: Record<string, unknown>) {
  const g = await fakeGoogle();
  const start = await get(e, `${AUTH.loginGoogle}?next=/`);
  const u = new URL(start.headers.get("location") ?? "");
  const cookie =
    start.headers
      .getSetCookie()
      .find((c) => /oa_oidc_/.test(c))
      ?.split(";")[0] ?? "";
  const code = g.issueCode(
    { nonce: u.searchParams.get("nonce"), ...claims },
    u.searchParams.get("code_challenge") as string,
  );
  return get(
    e,
    `${AUTH.callbackGoogle}?state=${u.searchParams.get("state")}&code=${code}`,
    cookie,
  );
}

const cookieOf = (r: Response, name: RegExp) =>
  r.headers
    .getSetCookie()
    .find((c) => name.test(c))
    ?.split(";")[0];
const loc = (r: Response) => r.headers.get("location") ?? "";
const SESSION = /oa_session=[^;]+/;

/** An install that offers Google and codes, with a mailer that records mail. */
function install(over: Partial<Env> = {}) {
  const m = mailer();
  const e = direct({
    AUTH_DOMAIN_JOIN: "invite",
    GITHUB_CLIENT_ID: "gh-cid",
    GITHUB_CLIENT_SECRET: "gh-secret",
    MICROSOFT_CLIENT_ID: "ms-cid",
    MICROSOFT_CLIENT_SECRET: "ms-secret",
    APPLE_CLIENT_ID: "com.example.oa",
    APPLE_CLIENT_SECRET: "apple-secret",
    ...over,
    ...m.env,
  });
  return { e: e as Env, m };
}
/** A weak Google account: another domain, no hd for it. */
const weak = (email: string) => ({ email, sub: `sub-${email}`, hd: undefined });
const countRows = async (email: string) =>
  (
    await env.DB.prepare("select count(*) n from users where email = ?")
      .bind(email)
      .first<{ n: number }>()
  )?.n;
const subjectOf = async (email: string) =>
  (
    await env.DB.prepare(
      "select i.subject s from identities i join users u on u.id = i.user_id where u.email = ?",
    )
      .bind(email)
      .first<{ s: string }>()
  )?.s ?? null;

/** Weak Google login, then a code to the same address, verified. */
async function linkFlow(
  e: Env,
  m: ReturnType<typeof mailer>,
  email: string,
  ip?: string,
) {
  const g = await google(e, weak(email));
  const link = cookieOf(g, /oa_glink=/);
  const req = await post(e, AUTH.codeRequest, { link: true }, link, ip);
  const pending = cookieOf(req, /oa_code=/);
  const code = m.codeFor(email);
  return { g, link, req, pending, code };
}

/**
 * A link cookie sealed as routes/codes.ts seals one, with any body: the
 * provider field (#3087) present, absent (a cookie from before it) or unknown.
 */
async function sealLink(e: Env, body: Record<string, unknown>) {
  const email = body.e as string;
  const ek = await emailKey(e, email);
  const key = await crypto.subtle.importKey(
    "raw",
    b64urlDecode(await codesKey(e, "oa:code-email")) ?? new Uint8Array(),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(ek) },
    key,
    new TextEncoder().encode(
      JSON.stringify({
        ...body,
        ...(typeof body.p === "string" && isLinkOnlyProvider(body.p)
          ? { generation: await providerGeneration(e, body.p) }
          : {}),
      }),
    ),
  );
  const sealed = new Uint8Array(12 + ct.byteLength);
  sealed.set(iv);
  sealed.set(new Uint8Array(ct), 12);
  const val = b64urlEncode(
    new TextEncoder().encode(
      JSON.stringify({
        ek,
        ee: b64urlEncode(sealed),
        exp: Date.now() + 600_000,
        k: "gl",
      }),
    ),
  );
  const sig = await hmacSign(await codesKey(e, "oa:glink-cookie"), val);
  return `oa_glink=${val}.${sig}`;
}

describe("a weak first Google login links after a code (#2590 G2)", () => {
  beforeEach(async () => {
    for (const p of ["github", "microsoft", "apple"] as const)
      await setProviderEnabled(env, p, true, { kind: "system", id: null });
  });
  it("a weak share recipient: needs_code, a code, a guest row, then straight in", async () => {
    const { e, m } = install();
    const email = uniq("rcpt", "custom.example");
    await seedShare(email);
    const { g, link, req, pending, code } = await linkFlow(e, m, email);
    expect(g.status).toBe(302);
    expect(loc(g)).toContain(`${SIGN_IN_PAGE}?error=needs_code`);
    // The address is never in the URL: the page asks for the masked one.
    expect(loc(g)).toContain("link=1");
    expect(loc(g)).not.toContain(encodeURIComponent(email));
    const who = await get(e, AUTH.codeLink, link);
    expect(who.status).toBe(200);
    expect(await who.json()).toEqual({
      maskedEmail: `${email.slice(0, 1)}***${email.slice(email.lastIndexOf("@"))}`,
    });
    expect((await get(e, AUTH.codeLink)).status).toBe(404);
    expect(link).toBeDefined();
    expect(cookieOf(g, SESSION)).toBeUndefined();
    expect(req.status).toBe(202);
    expect(code).toBeTruthy();
    expect(await countRows(email)).toBe(0);
    const ok = await post(e, AUTH.codeVerify, { code }, `${link}; ${pending}`);
    expect(ok.status).toBe(200);
    const sess = await readSession(e, cookieOf(ok, SESSION)?.split("=")[1]);
    expect(sess).toMatchObject({ p: "google" });
    expect(
      await env.DB.prepare("select role from users where email = ?")
        .bind(email)
        .first(),
    ).toEqual({ role: "guest" });
    expect(await subjectOf(email)).toBe(`sub-${email}`);
    // The next login goes straight in by subject: no code.
    const again = await google(e, weak(email));
    expect(loc(again)).toBe("/");
    expect(cookieOf(again, SESSION)).toBeDefined();
  });

  it("a weak invited member: a code, then linked as a member", async () => {
    const { e, m } = install();
    const email = uniq("inv", "custom.example");
    const uid = await seedUser(email, "member");
    await env.DB.prepare("update users set invited_at = ? where id = ?")
      .bind(Date.now(), uid)
      .run();
    const { g, link, pending, code } = await linkFlow(e, m, email);
    expect(loc(g)).toContain("error=needs_code");
    const ok = await post(e, AUTH.codeVerify, { code }, `${link}; ${pending}`);
    expect(ok.status).toBe(200);
    expect(await subjectOf(email)).toBe(`sub-${email}`);
    expect(
      await env.DB.prepare("select role from users where email = ?")
        .bind(email)
        .first(),
    ).toEqual({ role: "member" });
  });

  it("codes off: needs_code, no link cookie, no email", async () => {
    const m = mailer();
    const e = direct({
      AUTH_DOMAIN_JOIN: "invite",
      AUTH_PROVIDERS: "google",
      ...m.env,
    }) as Env;
    const email = uniq("off", "custom.example");
    await seedShare(email);
    const g = await google(e, weak(email));
    expect(loc(g)).toBe(`${SIGN_IN_PAGE}?error=needs_code&next=%2F`);
    expect(cookieOf(g, /oa_glink=/)).toBeUndefined();
    const req = await post(e, AUTH.codeRequest, { email });
    expect(req.status).toBe(404);
    expect(m.sent).toHaveLength(0);
  });

  it("a wrong code is refused: no session, nothing linked", async () => {
    const { e, m } = install();
    const email = uniq("bad", "custom.example");
    await seedShare(email);
    const { link, pending } = await linkFlow(e, m, email);
    const r = await post(
      e,
      AUTH.codeVerify,
      { code: "00000000" },
      `${link}; ${pending}`,
    );
    expect(r.status).toBe(401);
    expect(cookieOf(r, SESSION)).toBeUndefined();
    expect(await subjectOf(email)).toBeNull();
    expect(await countRows(email)).toBe(0);
  });

  it("another browser (no link cookie): an invited member gets an ordinary sign-in code; nothing links", async () => {
    const { e, m } = install();
    const email = uniq("other", "custom.example");
    const uid = await seedUser(email, "member");
    await env.DB.prepare("update users set invited_at = ? where id = ?")
      .bind(Date.now(), uid)
      .run();
    const req = await post(e, AUTH.codeRequest, { email });
    expect(req.status).toBe(202);
    const pending = cookieOf(req, /oa_code=/);
    const r = await post(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(email) },
      pending,
    );
    expect(r.status).toBe(200);
    expect(await subjectOf(email)).toBeNull();
  });

  it("a link cookie for another address starts no link request", async () => {
    const { e, m } = install();
    const email = uniq("mine", "custom.example");
    const other = uniq("theirs", "custom.example");
    await seedShare(email);
    await seedShare(other);
    const g = await google(e, weak(email));
    const link = cookieOf(g, /oa_glink=/);
    const req = await post(e, AUTH.codeRequest, { email: other }, link);
    const pending = cookieOf(req, /oa_code=/);
    // A guest share by code is the ordinary code flow: it signs in by code,
    // never linking the Google account.
    const code = m.codeFor(other);
    const ok = await post(e, AUTH.codeVerify, { code }, `${link}; ${pending}`);
    expect(ok.status).toBe(200);
    expect(await subjectOf(other)).toBeNull();
    expect(await subjectOf(email)).toBeNull();
  });

  it("the link cookie expires on its own", async () => {
    const { e, m } = install();
    const email = uniq("exp", "custom.example");
    await seedShare(email);
    const g = await google(e, weak(email));
    const link = cookieOf(g, /oa_glink=/) ?? "";
    expect((await get(e, AUTH.codeLink, link)).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60_000 });
    try {
      expect((await get(e, AUTH.codeLink, link)).status).toBe(404);
      const req = await post(e, AUTH.codeRequest, { link: true }, link);
      expect(req.status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
    expect(() => m.codeFor(email)).toThrow();
    expect(await subjectOf(email)).toBeNull();
  });

  it("a link cookie from before the provider field links as Google (#3087)", async () => {
    const { e, m } = install();
    const email = uniq("old", "custom.example");
    const uid = await seedUser(email, "member");
    await env.DB.prepare("update users set invited_at = ? where id = ?")
      .bind(Date.now(), uid)
      .run();
    const link = await sealLink(e, {
      s: `sub-${email}`,
      e: email,
      h: null,
      n: null,
    });
    const req = await post(e, AUTH.codeRequest, { link: true }, link);
    expect(req.status).toBe(202);
    const pending = cookieOf(req, /oa_code=/);
    const ok = await post(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(email) },
      `${link}; ${pending}`,
    );
    expect(ok.status).toBe(200);
    const sess = await readSession(e, cookieOf(ok, SESSION)?.split("=")[1]);
    expect(sess).toMatchObject({ uid, p: "google" });
    expect(
      await env.DB.prepare(
        "select provider p, subject s from identities where user_id = ?",
      )
        .bind(uid)
        .first(),
    ).toEqual({ p: "google", s: `sub-${email}` });
  });

  it("a link cookie naming an unknown provider is refused (#3087)", async () => {
    const { e } = install();
    const email = uniq("uk", "custom.example");
    await seedUser(email, "member");
    const body = { s: `sub-${email}`, e: email, h: null, n: null };
    // The same body with p: "github" is read, so only the provider differs.
    const good = await sealLink(e, { ...body, p: "github" });
    expect((await get(e, AUTH.codeLink, good)).status).toBe(200);
    for (const p of ["access", "gitlab"]) {
      const bad = await sealLink(e, { ...body, p });
      expect((await get(e, AUTH.codeLink, bad)).status).toBe(404);
      expect(
        (await post(e, AUTH.codeRequest, { link: true }, bad)).status,
      ).toBe(400);
    }
  });

  it.each(["github", "microsoft", "apple"] as const)(
    "requires verified email to issue a %s link",
    async (provider) => {
      const { e, m } = install();
      const context = { env: e } as Parameters<typeof linkSetCookie>[0];
      const identity = {
        provider,
        email: uniq("unverified"),
        emailVerified: false,
        subject: "test-subject",
        tenant: null,
        name: null,
      };
      expect(await linkSetCookie(context, identity)).toBeNull();
      expect(
        await linkSetCookie(context, { ...identity, emailVerified: true }),
      ).toContain("oa_glink=");
      expect(m.sent).toHaveLength(0);
    },
  );

  it("checks a member's directory tenant before storing a new provider link", async () => {
    const { e, m } = install({ AUTH_DOMAINS: "allowed.example" });
    const email = uniq("tenant", "outside.example");
    const uid = await seedUser(email, "member", {
      googleSub: crypto.randomUUID(),
    });
    await env.DB.prepare(
      "update identities set directory_bound=1, tenant='old.example' where user_id=? and provider='google'",
    )
      .bind(uid)
      .run();
    const link = await sealLink(e, {
      p: "github",
      s: crypto.randomUUID(),
      e: email,
      n: null,
      h: null,
    });
    const ip = "192.0.2.46";
    const request = await post(e, AUTH.codeRequest, { link: true }, link, ip);
    expect(request.status).toBe(202);
    const response = await post(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(email) },
      `${link}; ${cookieOf(request, /oa_code=/)}`,
      ip,
    );
    expect(response.status).toBe(401);
    expect(cookieOf(response, SESSION)).toBeUndefined();
    expect(
      (
        await env.DB.prepare("select provider from identities where user_id=?")
          .bind(uid)
          .all()
      ).results,
    ).toEqual([{ provider: "google" }]);
  });

  it("allows linking and session use for a legacy empty-tenant bound Google row via active binding domain", async () => {
    const { K, UPSERT } = await import("../src/directory/store.js");
    const { e, m } = install({ AUTH_DOMAINS: "allowed.example" });
    const email = uniq("legacy-empty-link", "allowed.example");
    const uid = await seedUser(email, "member", {
      googleSub: crypto.randomUUID(),
      tenant: "",
    });
    await env.DB.prepare(
      "update identities set directory_bound = 1 where user_id = ? and provider = 'google'",
    )
      .bind(uid)
      .run();
    await env.DB.prepare(UPSERT)
      .bind(
        K.binding,
        JSON.stringify({
          provider: "google",
          customerId: "C01legacy",
          domain: "allowed.example",
          connectedBy: "owner@allowed.example",
          connectedAt: "2026-10-25T15:30:00.000Z",
        }),
      )
      .run();
    onTestFinished(async () => {
      await env.DB.prepare("delete from directory_state where key = ?")
        .bind(K.binding)
        .run();
    });

    const link = await sealLink(e, {
      p: "github",
      s: `gh-legacy-${crypto.randomUUID()}`,
      e: email,
      n: null,
      h: null,
    });
    const ip = "192.0.2.47";
    const req = await post(e, AUTH.codeRequest, { link: true }, link, ip);
    expect(req.status).toBe(202);
    const verified = await post(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(email) },
      `${link}; ${cookieOf(req, /oa_code=/)}`,
      ip,
    );
    expect(verified.status).toBe(200);
    const sessCookie = cookieOf(verified, SESSION);
    expect(sessCookie).toBeDefined();
    expect((await get(e, R.me, sessCookie)).status).toBe(200);

    // If AUTH_DOMAINS changes away from the binding domain, the session fails closed.
    const movedEnv = install({ AUTH_DOMAINS: "other.example" }).e;
    expect((await get(movedEnv, R.me, sessCookie)).status).toBe(401);
  });

  it("refuses readLink and verifyLink when an AUTH_PROVIDERS link-only provider loses its client secret", async () => {
    await env.DB.prepare(
      "delete from settings where key = 'auth.provider-generation.github'",
    ).run();
    const { e, m } = install({ AUTH_PROVIDERS: "google,email,github" });
    const email = uniq("secret-removed", "custom.example");
    const uid = await seedUser(email, "member");
    const link = await sealLink(e, {
      p: "github",
      s: `gh-rm-${crypto.randomUUID()}`,
      e: email,
      n: null,
      h: null,
    });
    const ip = "192.0.2.48";
    const req = await post(e, AUTH.codeRequest, { link: true }, link, ip);
    expect(req.status).toBe(202);
    const pending = cookieOf(req, /oa_code=/);
    const code = m.codeFor(email);

    // Provider stays in AUTH_PROVIDERS, but GITHUB_CLIENT_SECRET is removed.
    const noSecret = install({
      AUTH_PROVIDERS: "google,email,github",
      GITHUB_CLIENT_SECRET: undefined,
    }).e;
    expect((await get(noSecret, AUTH.codeLink, link)).status).toBe(404);
    expect(
      (await post(noSecret, AUTH.codeRequest, { link: true }, link, ip)).status,
    ).toBe(400);
    const verify = await post(
      noSecret,
      AUTH.codeVerify,
      { code },
      `${link}; ${pending}`,
      ip,
    );
    expect(verify.status).toBe(401);
    expect(cookieOf(verify, SESSION)).toBeUndefined();
    expect(
      await env.DB.prepare(
        "select count(*) n from identities where user_id = ? and provider = 'github'",
      )
        .bind(uid)
        .first<{ n: number }>(),
    ).toEqual({ n: 0 });
  });

  it("a Google-linked member adds GitHub by a code; Google stays linked (#3087)", async () => {
    const { e, m } = install();
    const email = uniq("two", "custom.example");
    const uid = await seedUser(email, "member", { googleSub: `g-${email}` });
    const gh = {
      provider: "github" as const,
      emailVerified: true,
      subject: `gh-${email}`,
      email,
      name: null,
      tenant: null,
    };
    expect(await admit(e, authConfig(e), gh)).toEqual({
      ok: false,
      reason: "needs_code",
    });
    const link = await sealLink(e, {
      s: gh.subject,
      e: email,
      h: "example.test",
      n: null,
      p: "github",
    });
    const req = await post(e, AUTH.codeRequest, { link: true }, link);
    expect(req.status).toBe(202);
    const code = m.codeFor(email);
    expect(code).toBeTruthy();
    expect(m.sent.at(-1)?.text).toContain("add GitHub as a sign-in method");
    const ok = await post(
      e,
      AUTH.codeVerify,
      { code },
      `${link}; ${cookieOf(req, /oa_code=/)}`,
    );
    expect(ok.status).toBe(200);
    const raw = cookieOf(ok, SESSION)?.split("=")[1];
    const sess = await readSession(e, raw);
    expect(sess).toMatchObject({ uid, p: "github" });
    // Inspect the issued payload as well: readSession also filters hd.
    const payload = JSON.parse(
      new TextDecoder().decode(
        b64urlDecode(raw?.split(".")[0] ?? "") ?? undefined,
      ),
    );
    expect(payload).not.toHaveProperty("h");
    const links = await env.DB.prepare(
      "select provider p, subject s from identities where user_id = ? order by provider",
    )
      .bind(uid)
      .all();
    expect(links.results).toEqual([
      { p: "github", s: gh.subject },
      { p: "google", s: `g-${email}` },
    ]);
    // Now straight in by subject; a second GitHub account is a conflict.
    expect(await admit(e, authConfig(e), gh)).toMatchObject({
      ok: true,
      user: { id: uid },
    });
    expect(
      await admit(e, authConfig(e), { ...gh, subject: `gh2-${email}` }),
    ).toEqual({ ok: false, reason: "needs_code" });
    // #3184: ordinary mailbox sign-in remains available to this active member.
    expect(await codeEligibility(e, authConfig(e), email)).toEqual({
      kind: "member",
      userId: uid,
      role: "member",
    });
    expect(await linkEligibility(e, email, "github")).toEqual({
      kind: "none",
      why: "linked",
    });
  });

  it("a link code verifies only the link it was requested for (#3087)", async () => {
    const { e, m } = install();
    const email = uniq("swap", "custom.example");
    const uid = await seedUser(email, "member", { googleSub: `g-${email}` });
    const body = { e: email, h: null, n: null, p: "github" };
    const linkA = await sealLink(e, { ...body, s: `ghA-${email}` });
    const ip = "198.51.100.92";
    const req = await post(e, AUTH.codeRequest, { link: true }, linkA, ip);
    expect(req.status).toBe(202);
    const pending = cookieOf(req, /oa_code=/);
    const code = m.codeFor(email);
    // Another subject, or another provider for the same subject, swapped in.
    for (const swapped of [
      await sealLink(e, { ...body, s: `ghB-${email}` }),
      await sealLink(e, { ...body, s: `ghA-${email}`, p: "microsoft" }),
    ]) {
      const r = await post(
        e,
        AUTH.codeVerify,
        { code },
        `${swapped}; ${pending}`,
        ip,
      );
      expect(r.status).toBe(401);
      expect(cookieOf(r, SESSION)).toBeUndefined();
    }
    const links = await env.DB.prepare(
      "select provider p from identities where user_id = ?",
    )
      .bind(uid)
      .all();
    expect(links.results).toEqual([{ p: "google" }]);
  });

  it("a fresh request recovers a pre-binding link and completes it", async () => {
    const { e, m } = install();
    const email = uniq("legacy", "custom.example");
    await seedUser(email, "member");
    const link = await sealLink(e, {
      e: email,
      p: "github",
      s: "legacy-member",
      h: null,
      n: null,
    });
    const old = {
      ek: await emailKey(e, email),
      ee: "unused-on-resend",
      rid: "old-request",
      next: "/",
      exp: Date.now() + 600_000,
      f: 0,
      lk: 1,
    };
    const value = b64urlEncode(new TextEncoder().encode(JSON.stringify(old)));
    const signature = await hmacSign(
      await codesKey(e, "oa:code-cookie"),
      value,
    );
    const requested = await post(
      e,
      AUTH.codeRequest,
      { link: true },
      `${link}; oa_code=${value}.${signature}`,
      "198.51.100.96",
    );
    expect(requested.status).toBe(202);
    const pending = cookieOf(requested, /oa_code=/);
    const encoded = pending?.split("=")[1]?.split(".")[0] ?? "";
    const fresh = JSON.parse(
      new TextDecoder().decode(b64urlDecode(encoded) ?? new Uint8Array()),
    );
    expect(fresh.rid).not.toBe(old.rid);
    expect(fresh.lb).toEqual(expect.any(String));
    const verified = await post(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(email) },
      `${link}; ${pending}`,
      "198.51.100.96",
    );
    expect(verified.status).toBe(200);
    expect(await subjectOf(email)).toBe("legacy-member");
  });

  it("overlapping attempts: a plain code after a link request signs in; a link code after a plain request links (#3087)", async () => {
    const { e, m } = install();
    const ip = "198.51.100.91";
    const clock = vi.spyOn(Date, "now").mockReturnValue(1796000000000);
    onTestFinished(() => clock.mockRestore());
    const pendingOf = (r: Response) => cookieOf(r, /oa_code=/) ?? "";
    // Link first, then a plain request in the same browser: the plain code
    // signs in by code, nothing links.
    const email = uniq("ovl", "custom.example");
    await seedShare(email);
    const link = await sealLink(e, {
      e: email,
      s: `sub-${email}`,
      h: null,
      n: null,
      p: "google",
    });
    const lr = await post(e, AUTH.codeRequest, { link: true }, link, ip);
    expect(lr.status).toBe(202);
    clock.mockReturnValue(Date.now() + 61_000);
    const plain = await post(
      e,
      AUTH.codeRequest,
      { email },
      `${link}; ${pendingOf(lr)}`,
      ip,
    );
    expect(plain.status).toBe(202);
    const ok = await post(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(email) },
      `${link}; ${pendingOf(plain)}`,
      ip,
    );
    expect(ok.status).toBe(200);
    expect(
      await readSession(e, cookieOf(ok, SESSION)?.split("=")[1]),
    ).toMatchObject({ p: "code" });
    expect(await subjectOf(email)).toBeNull();
    // Plain first, then a link request: the link code links.
    const email2 = uniq("ovl2", "custom.example");
    await seedShare(email2);
    const link2 = await sealLink(e, {
      e: email2,
      s: `sub-${email2}`,
      h: null,
      n: null,
      p: "google",
    });
    const pr = await post(e, AUTH.codeRequest, { email: email2 }, link2, ip);
    expect(pr.status).toBe(202);
    clock.mockReturnValue(Date.now() + 61_000);
    const lreq = await post(
      e,
      AUTH.codeRequest,
      { link: true },
      `${link2}; ${pendingOf(pr)}`,
      ip,
    );
    expect(lreq.status).toBe(202);
    const ok2 = await post(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(email2) },
      `${link2}; ${pendingOf(lreq)}`,
      ip,
    );
    expect(ok2.status).toBe(200);
    expect(
      await readSession(e, cookieOf(ok2, SESSION)?.split("=")[1]),
    ).toMatchObject({ p: "google" });
    expect(await subjectOf(email2)).toBe(`sub-${email2}`);
  });

  it("a GitHub link never creates a row, not even a share recipient's (#3087)", async () => {
    const { e, m } = install();
    const email = uniq("ghshare", "custom.example");
    await seedShare(email);
    expect((await linkEligibility(e, email, "github")).kind).toBe("none");
    expect((await linkEligibility(e, email, "google")).kind).toBe("guest");
    const link = await sealLink(e, {
      s: `gh-${email}`,
      e: email,
      h: null,
      n: null,
      p: "github",
    });
    const req = await post(e, AUTH.codeRequest, { link: true }, link);
    expect(req.status).toBe(202);
    expect(() => m.codeFor(email)).toThrow();
    expect(await countRows(email)).toBe(0);
  });

  it("a link cookie's p: only a missing one reads as Google; null is refused (#3087)", async () => {
    const { e } = install();
    const email = uniq("gp", "custom.example");
    await seedUser(email, "member");
    const body = { s: `sub-${email}`, e: email, h: null, n: null };
    // A legacy cookie (no p) still works.
    expect((await get(e, AUTH.codeLink, await sealLink(e, body))).status).toBe(
      200,
    );
    for (const p of [null, "", 1, "GOOGLE"]) {
      const bad = await sealLink(e, { ...body, p });
      expect((await get(e, AUTH.codeLink, bad)).status).toBe(404);
    }
  });

  it("a forged link cookie is refused", async () => {
    const { e } = install();
    const bogus = "oa_glink=" + "x".repeat(20) + "." + "y".repeat(20);
    expect((await get(e, AUTH.codeLink, bogus)).status).toBe(404);
    expect(
      (await post(e, AUTH.codeRequest, { link: true }, bogus)).status,
    ).toBe(400);
  });

  it("the invite.accept audit row is written on the link path", async () => {
    const { e, m } = install();
    const email = uniq("aud", "custom.example");
    // A real invite, so invite.create exists for this person.
    const owner = await login(uniq("own", "x.com"), "owner");
    const inv = await fetchAndWait(
      app,
      new Request(`${APP}${R.members}`, {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email, role: "member" }),
      }),
      e,
    );
    expect(inv.status).toBe(201);
    const uid = (
      await env.DB.prepare("select id from users where email = ?")
        .bind(email)
        .first<{ id: string }>()
    )?.id;
    const { link, pending, code } = await linkFlow(e, m, email);
    const ok = await post(e, AUTH.codeVerify, { code }, `${link}; ${pending}`);
    expect(ok.status).toBe(200);
    expect(
      (
        await env.DB.prepare(
          "select count(*) n from audit_events where action = 'invite.accept' and target_id = ?",
        )
          .bind(uid)
          .first<{ n: number }>()
      )?.n,
    ).toBe(1);
  });

  it.each(["member", "guest"] as const)(
    "a refused Google link leaves the %s untouched",
    async (role) => {
      const { e, m } = install();
      const email = uniq("dup", "custom.example");
      if (role === "guest") await seedShare(email);
      else await seedUser(email, "member");
      const ip = role === "guest" ? "192.0.2.175" : "192.0.2.176";
      const { link, pending, code } = await linkFlow(e, m, email, ip);
      // Between the callback and the code, that Google account got linked elsewhere.
      await seedUser(uniq("someone", "a.com"), "member", {
        googleSub: `sub-${email}`,
      });
      const ok = await post(
        e,
        AUTH.codeVerify,
        { code },
        `${link}; ${pending}`,
        ip,
      );
      expect(ok.status).toBe(401);
      expect(cookieOf(ok, SESSION)).toBeUndefined();
      expect(await subjectOf(email)).toBeNull();
      expect(
        await env.DB.prepare("select last_seen_at from users where email=?")
          .bind(email)
          .first(),
      ).toEqual(role === "member" ? { last_seen_at: null } : null);
    },
  );
});

describe("reach and shares (#2598)", () => {
  it("N2: google_after_code where Google and codes are on; workspace_only only where codes are off", async () => {
    const on = install().e;
    const email = uniq("r", "custom.example");
    expect((await shareReach(on, email)).ways).toEqual([
      "google_workspace",
      "google_after_code",
      "email_code",
    ]);
    expect((await shareReach(on, email)).recipient).toBeUndefined();
    const m = mailer();
    const off = direct({
      AUTH_DOMAIN_JOIN: "invite",
      AUTH_PROVIDERS: "google",
      ...m.env,
    }) as Env;
    const r = await shareReach(off, email);
    expect(r.ways).toEqual(["google_workspace"]);
    expect(r.recipient).toEqual({
      canSignIn: false,
      reason: "workspace_only",
    });
  });

  it("N3: a share on a deleted page admits nothing", async () => {
    const { e } = install();
    const email = uniq("del", "gmail.com");
    const art = await seedShare(email);
    await env.DB.prepare("update artifacts set deleted_at = ? where id = ?")
      .bind(Date.now(), art)
      .run();
    const g = await google(e, { email, sub: `sub-${email}`, hd: undefined });
    expect(loc(g)).toContain("error=no_access");
    expect(cookieOf(g, SESSION)).toBeUndefined();
    expect(await countRows(email)).toBe(0);
  });

  it("N1: an admin raises a guest to member with PATCH", async () => {
    const owner = await login(uniq("own", "x.com"), "owner");
    const g = await login(uniq("g", "x.com"), "guest");
    const r = await fetchAndWait(
      app,
      new Request(`${APP}${R.member(g.userId)}`, {
        method: "PATCH",
        headers: {
          cookie: owner.cookie,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ role: "member" }),
      }),
      env as Env,
    );
    expect(
      r.status,
      JSON.stringify(await errOf(r.clone()).catch(() => "")),
    ).toBe(200);
    expect(
      await env.DB.prepare("select role from users where id = ?")
        .bind(g.userId)
        .first(),
    ).toEqual({ role: "member" });
  });
});
