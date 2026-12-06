// #3087 Slice 2: Microsoft, GitHub, and Apple provider adapters, routes,
// per-instance settings, Apple form_post + ES256 client secret + relay linking.
import { env } from "cloudflare:workers";
import {
  AUTH,
  AuthProvidersSchema,
  LoginSettingsSchema,
  R,
  SIGN_IN_PAGE,
} from "@oa/shared";
import {
  exportJWK,
  exportPKCS8,
  generateKeyPair,
  type JWTPayload,
  jwtVerify,
  SignJWT,
} from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { authConfig } from "../src/auth/config.js";
import { setProviderEnabled } from "../src/auth/provider-sessions.js";
import {
  APPLE_AUTHORIZE_URL,
  APPLE_ISSUER,
  APPLE_JWKS_URL,
  APPLE_TOKEN_URL,
  appleClientSecret,
} from "../src/auth/providers/apple.js";
import {
  GITHUB_AUTHORIZE_URL,
  GITHUB_EMAILS_URL,
  GITHUB_TOKEN_URL,
  GITHUB_USER_URL,
} from "../src/auth/providers/github.js";
import {
  MICROSOFT_AUTHORIZE_URL,
  MICROSOFT_JWKS_URL,
  MICROSOFT_TOKEN_URL,
} from "../src/auth/providers/microsoft.js";
import {
  readSession,
  sessionCookieName,
  signSession,
} from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import { b64urlEncode } from "../src/util/crypto.js";
import { direct, mailer, seedShare, seedUser, uniq } from "./auth-helpers.js";
import { backgroundWork } from "./drain.js";
import { login } from "./helpers.js";

const app = createApp();
const APP = "http://app.localhost";
const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
const SESSION = sessionCookieName(env);
const MS_CID = "ms-client-id";
const MS_SECRET = "ms-client-secret";
const MS_TID = "11111111-2222-3333-4444-555555555555";
const GH_CID = "gh-client-id";
const GH_SECRET = "gh-client-secret";
const APPLE_CID = "com.example.oa.signin";
const APPLE_STATIC_SECRET = "apple-static-jwt-secret";

const get = (e: Env, path: string, cookie?: string) =>
  app.fetch(
    new Request(`${APP}${path}`, cookie ? { headers: { cookie } } : {}),
    e,
    ctx,
  );

const postForm = (
  e: Env,
  path: string,
  params: Record<string, string>,
  cookie?: string,
) =>
  app.fetch(
    new Request(`${APP}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(cookie ? { cookie } : {}),
      },
      body: new URLSearchParams(params).toString(),
    }),
    e,
    ctx,
  );

const postJson = async (
  e: Env,
  path: string,
  body: unknown,
  cookie?: string,
  ip = "198.51.100.91",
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

const putJson = (e: Env, path: string, body: unknown, cookie: string) =>
  app.fetch(
    new Request(`${APP}${path}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-oa-request": "1",
        cookie,
      },
      body: JSON.stringify(body),
    }),
    e,
    ctx,
  );

const cookieOf = (r: Response, name: RegExp) =>
  r.headers
    .getSetCookie()
    .find((c) => name.test(c))
    ?.split(";")[0];

const loc = (r: Response) => r.headers.get("location") ?? "";

function providersEnv(over: Partial<Env> = {}) {
  const m = mailer();
  const e = direct({
    AUTH_PROVIDERS: "google,microsoft,github,apple,email",
    AUTH_DOMAINS: "a.com",
    AUTH_DOMAIN_JOIN: "member",
    MICROSOFT_CLIENT_ID: MS_CID,
    MICROSOFT_CLIENT_SECRET: MS_SECRET,
    GITHUB_CLIENT_ID: GH_CID,
    GITHUB_CLIENT_SECRET: GH_SECRET,
    APPLE_CLIENT_ID: APPLE_CID,
    APPLE_CLIENT_SECRET: APPLE_STATIC_SECRET,
    ...m.env,
    ...over,
  });
  return { e, m };
}

async function clearProviderSetting(p: "microsoft" | "github" | "apple") {
  await env.DB.prepare("delete from settings where key = ?")
    .bind(`auth.provider-generation.${p}`)
    .run();
}

// One RSA key pair per provider per test isolate (matching jose's remote JWKS cache).
let msKeyPromise:
  | Promise<{ kp: CryptoKeyPair; jwk: Record<string, unknown> }>
  | undefined;
const msKey = () =>
  (msKeyPromise ??= (async () => {
    const kp = await generateKeyPair("RS256", { extractable: true });
    return {
      kp,
      jwk: { ...(await exportJWK(kp.publicKey)), kid: "ms1", alg: "RS256" },
    };
  })());

let appleKeyPromise:
  | Promise<{ kp: CryptoKeyPair; jwk: Record<string, unknown> }>
  | undefined;
const appleKey = () =>
  (appleKeyPromise ??= (async () => {
    const kp = await generateKeyPair("RS256", { extractable: true });
    return {
      kp,
      jwk: { ...(await exportJWK(kp.publicKey)), kid: "ap1", alg: "RS256" },
    };
  })());

async function fakeMicrosoft() {
  const { kp, jwk } = await msKey();
  const codes = new Map<
    string,
    { challenge: string; claims: Record<string, unknown> }
  >();
  const tokenCalls: URLSearchParams[] = [];

  const mint = (claims: Record<string, unknown>) => {
    const now = Math.floor(Date.now() / 1000);
    const tid = (claims.tid as string | undefined) ?? MS_TID;
    const body = Object.fromEntries(
      Object.entries({
        iss: `https://login.microsoftonline.com/${tid}/v2.0`,
        aud: MS_CID,
        sub: "ms-pairwise-sub",
        tid,
        oid: "ms-oid-1",
        email: "alice@a.com",
        xms_edov: 1,
        name: "Alice MS",
        iat: now,
        exp: now + 3600,
        ...claims,
      }).filter(([, v]) => v !== undefined),
    ) as JWTPayload;
    return new SignJWT(body)
      .setProtectedHeader({ alg: "RS256", kid: "ms1" })
      .sign(kp.privateKey);
  };

  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === MICROSOFT_JWKS_URL) return Response.json({ keys: [jwk] });
    if (req.url === MICROSOFT_TOKEN_URL && req.method === "POST") {
      const body = new URLSearchParams(await req.text());
      tokenCalls.push(body);
      const code = body.get("code") ?? "";
      const entry = codes.get(code);
      codes.delete(code);
      if (!entry)
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      const d = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(body.get("code_verifier") ?? ""),
      );
      if (b64urlEncode(new Uint8Array(d)) !== entry.challenge)
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({
        id_token: await mint(entry.claims),
        access_token: "ms-at",
        token_type: "Bearer",
      });
    }
    return realFetch(input, init);
  });

  return {
    tokenCalls,
    issueCode(claims: Record<string, unknown>, challenge: string): string {
      const code = `ms-code-${crypto.randomUUID()}`;
      codes.set(code, { challenge, claims });
      return code;
    },
  };
}

function fakeGithub(opts: {
  user?: Record<string, unknown>;
  emails?: Record<string, unknown>[];
  tokenResponse?: Record<string, unknown>;
}) {
  const tokenCalls: URLSearchParams[] = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === GITHUB_TOKEN_URL && req.method === "POST") {
      const body = new URLSearchParams(await req.text());
      tokenCalls.push(body);
      return Response.json(
        opts.tokenResponse ?? {
          access_token: "gho_test_token",
          token_type: "bearer",
          scope: "read:user,user:email",
        },
      );
    }
    if (req.url === GITHUB_USER_URL && req.method === "GET") {
      return Response.json(
        opts.user ?? {
          id: 424242,
          login: "octocat",
          name: "Octo Cat",
          email: "profile-ignored@evil.test",
        },
      );
    }
    if (req.url === GITHUB_EMAILS_URL && req.method === "GET") {
      return Response.json(
        opts.emails ?? [
          { email: "secondary@a.com", primary: false, verified: true },
          { email: "primary@a.com", primary: true, verified: true },
        ],
      );
    }
    return realFetch(input, init);
  });
  return { tokenCalls };
}

async function fakeApple() {
  const { kp, jwk } = await appleKey();
  const codes = new Map<
    string,
    { challenge: string; claims: Record<string, unknown> }
  >();
  const tokenCalls: URLSearchParams[] = [];

  const mint = (claims: Record<string, unknown>) => {
    const now = Math.floor(Date.now() / 1000);
    const body = Object.fromEntries(
      Object.entries({
        iss: APPLE_ISSUER,
        aud: APPLE_CID,
        sub: "001234.abcdef123456.7890",
        email: "alice@a.com",
        email_verified: "true",
        is_private_email: "false",
        iat: now,
        exp: now + 3600,
        ...claims,
      }).filter(([, v]) => v !== undefined),
    ) as JWTPayload;
    return new SignJWT(body)
      .setProtectedHeader({ alg: "RS256", kid: "ap1" })
      .sign(kp.privateKey);
  };

  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url === APPLE_JWKS_URL) return Response.json({ keys: [jwk] });
    if (req.url === APPLE_TOKEN_URL && req.method === "POST") {
      const body = new URLSearchParams(await req.text());
      tokenCalls.push(body);
      const code = body.get("code") ?? "";
      const entry = codes.get(code);
      codes.delete(code);
      if (!entry)
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      const d = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(body.get("code_verifier") ?? ""),
      );
      if (b64urlEncode(new Uint8Array(d)) !== entry.challenge)
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({
        id_token: await mint(entry.claims),
        access_token: "apple-at",
        token_type: "Bearer",
      });
    }
    return realFetch(input, init);
  });

  return {
    tokenCalls,
    issueCode(claims: Record<string, unknown>, challenge: string): string {
      const code = `ap-code-${crypto.randomUUID()}`;
      codes.set(code, { challenge, claims });
      return code;
    },
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await clearProviderSetting("microsoft");
  await clearProviderSetting("github");
  await clearProviderSetting("apple");
});

describe("authConfig, GET /auth/providers, and per-instance settings (#3087)", () => {
  it("lists configured env-default providers and respects owner per-instance toggles", async () => {
    const { e } = providersEnv();
    const res = await get(e, AUTH.providers);
    expect(res.status).toBe(200);
    const body = AuthProvidersSchema.parse(await res.json());
    expect(body.providers.map((p) => p.id)).toEqual([
      "google",
      "microsoft",
      "github",
      "apple",
      "email",
    ]);

    // Owner toggles Microsoft off via PUT /api/v1/settings/login.
    const owner = await login(uniq("own", "a.com"), "owner");
    const freshToken = await signSession(e, owner.userId, Date.now(), {
      provider: "google",
      epoch: 0,
      authAt: Date.now(),
    });
    const ownerCookie = `${SESSION}=${freshToken}`;

    const offRes = await putJson(
      e,
      R.loginSettings,
      { provider: "microsoft", enabled: false },
      ownerCookie,
    );
    expect(offRes.status).toBe(200);
    const lsOff = LoginSettingsSchema.parse(await offRes.json());
    expect(lsOff.providers).toEqual({
      microsoft: { configured: true, enabled: false },
      github: { configured: true, enabled: true },
      apple: { configured: true, enabled: true },
    });

    // Microsoft is now hidden from /auth/providers and /auth/login/microsoft 404s.
    const afterOff = AuthProvidersSchema.parse(
      await (await get(e, AUTH.providers)).json(),
    );
    expect(afterOff.providers.map((p) => p.id)).not.toContain("microsoft");
    expect((await get(e, AUTH.loginMicrosoft)).status).toBe(404);

    // Owner toggles Microsoft back on: visible again with a fresh generation.
    const onRes = await putJson(
      e,
      R.loginSettings,
      { provider: "microsoft", enabled: true },
      ownerCookie,
    );
    expect(onRes.status).toBe(200);
    expect(
      LoginSettingsSchema.parse(await onRes.json()).providers?.microsoft,
    ).toEqual({ configured: true, enabled: true });
    expect((await get(e, AUTH.loginMicrosoft)).status).toBe(302);
  });

  it("fails closed on HOSTED=1 for direct provider secrets and reports missing config", () => {
    const { e } = providersEnv({ HOSTED: "1" });
    const cfg = authConfig(e);
    expect(cfg.microsoft).toBeNull();
    expect(cfg.github).toBeNull();
    expect(cfg.apple).toBeNull();
    expect(cfg.problems.some((p) => p.includes("Microsoft"))).toBe(true);
    expect(cfg.problems.some((p) => p.includes("GitHub"))).toBe(true);
    expect(cfg.problems.some((p) => p.includes("Apple"))).toBe(true);
  });
});

describe("Microsoft OIDC provider (#3087)", () => {
  it("builds multi-tenant authorize URL with PKCE and nonce", async () => {
    const { e } = providersEnv();
    const start = await get(e, `${AUTH.loginMicrosoft}?next=/a/ms`);
    expect(start.status).toBe(302);
    const u = new URL(loc(start));
    expect(`${u.origin}${u.pathname}`).toBe(MICROSOFT_AUTHORIZE_URL);
    expect(u.searchParams.get("client_id")).toBe(MS_CID);
    expect(u.searchParams.get("redirect_uri")).toBe(
      `${APP}${AUTH.callbackMicrosoft}`,
    );
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("nonce")).toBeTruthy();
    expect(u.searchParams.get("prompt")).toBe("select_account");
  });

  it("links an invited member via email code using tid:oid subject, then signs straight in", async () => {
    const { e, m } = providersEnv();
    const ms = await fakeMicrosoft();
    const email = uniq("ms-inv", "a.com");
    const uid = await seedUser(email, "member");
    const oid = `oid-${crypto.randomUUID()}`;

    const start = await get(e, `${AUTH.loginMicrosoft}?next=/a/ms`);
    const u = new URL(loc(start));
    const stateCookie = cookieOf(start, /oa_oidc_=|oa_oidc_/) ?? "";
    const code = ms.issueCode(
      {
        nonce: u.searchParams.get("nonce"),
        tid: MS_TID,
        oid,
        email,
        xms_edov: 1,
      },
      u.searchParams.get("code_challenge") as string,
    );
    const cb = await get(
      e,
      `${AUTH.callbackMicrosoft}?state=${u.searchParams.get("state")}&code=${code}`,
      stateCookie,
    );
    expect(cb.status).toBe(302);
    expect(loc(cb)).toContain(`${SIGN_IN_PAGE}?error=needs_code`);
    expect(loc(cb)).toContain("&link=1");
    const linkCookie = cookieOf(cb, /oa_glink=/);
    expect(linkCookie).toBeDefined();

    // Request and verify email code to link Microsoft.
    const req = await postJson(e, AUTH.codeRequest, { link: true }, linkCookie);
    expect(req.status).toBe(202);
    const pendingCookie = cookieOf(req, /oa_code=/);
    const verify = await postJson(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(email) },
      `${linkCookie}; ${pendingCookie}`,
    );
    expect(verify.status).toBe(200);
    const sess = await readSession(
      e,
      cookieOf(verify, new RegExp(`${SESSION}=`))?.split("=")[1],
    );
    expect(sess).toMatchObject({ uid, p: "microsoft" });

    // Stored subject MUST be `${tid}:${oid}`, never mutable `sub`.
    const idRow = await env.DB.prepare(
      "select subject from identities where user_id = ? and provider = 'microsoft'",
    )
      .bind(uid)
      .first<{ subject: string }>();
    expect(idRow?.subject).toBe(`${MS_TID}:${oid}`);

    // Second sign-in goes straight in by tid:oid with no email code.
    const start2 = await get(e, `${AUTH.loginMicrosoft}?next=/a/ms2`);
    const u2 = new URL(loc(start2));
    const stateCookie2 = cookieOf(start2, /oa_oidc_/) ?? "";
    const code2 = ms.issueCode(
      {
        nonce: u2.searchParams.get("nonce"),
        tid: MS_TID,
        oid,
        sub: "different-mutable-sub",
        email: "drifted@other.test",
        xms_edov: 0,
      },
      u2.searchParams.get("code_challenge") as string,
    );
    const cb2 = await get(
      e,
      `${AUTH.callbackMicrosoft}?state=${u2.searchParams.get("state")}&code=${code2}`,
      stateCookie2,
    );
    expect(cb2.status).toBe(302);
    expect(loc(cb2)).toBe("/a/ms2");
    const sess2 = await readSession(
      e,
      cookieOf(cb2, new RegExp(`${SESSION}=`))?.split("=")[1],
    );
    expect(sess2).toMatchObject({ uid, p: "microsoft" });
  });

  it("refuses unverified Microsoft email (no link cookie) and refuses uninvited users", async () => {
    const { e, m } = providersEnv();
    const ms = await fakeMicrosoft();
    const email = uniq("ms-unv", "a.com");
    await seedUser(email, "member");

    // Unverified email (xms_edov: 0, no email_verified): no link cookie issued.
    const start = await get(e, `${AUTH.loginMicrosoft}?next=/`);
    const u = new URL(loc(start));
    const stateCookie = cookieOf(start, /oa_oidc_/) ?? "";
    const code = ms.issueCode(
      {
        nonce: u.searchParams.get("nonce"),
        tid: MS_TID,
        oid: "oid-unv",
        email,
        xms_edov: 0,
      },
      u.searchParams.get("code_challenge") as string,
    );
    const cb = await get(
      e,
      `${AUTH.callbackMicrosoft}?state=${u.searchParams.get("state")}&code=${code}`,
      stateCookie,
    );
    expect(loc(cb)).toContain("error=needs_code");
    expect(loc(cb)).not.toContain("link=1");
    expect(cookieOf(cb, /oa_glink=/)).toBeUndefined();

    // Uninvited user (even on AUTH_DOMAINS with AUTH_DOMAIN_JOIN=member!): no email sent, no row created.
    const uninvited = uniq("ms-stranger", "a.com");
    const s2 = await get(e, `${AUTH.loginMicrosoft}?next=/`);
    const u2 = new URL(loc(s2));
    const c2 = ms.issueCode(
      {
        nonce: u2.searchParams.get("nonce"),
        tid: MS_TID,
        oid: "oid-stranger",
        email: uninvited,
        xms_edov: 1,
      },
      u2.searchParams.get("code_challenge") as string,
    );
    const cb2 = await get(
      e,
      `${AUTH.callbackMicrosoft}?state=${u2.searchParams.get("state")}&code=${c2}`,
      cookieOf(s2, /oa_oidc_/) ?? "",
    );
    const lc2 = cookieOf(cb2, /oa_glink=/);
    const req2 = await postJson(e, AUTH.codeRequest, { link: true }, lc2);
    expect(req2.status).toBe(202);
    expect(m.sent).toHaveLength(0);
    expect(
      await env.DB.prepare("select 1 from users where email = ?")
        .bind(uninvited)
        .first(),
    ).toBeNull();
  });

  it("refuses tenant issuer mismatch, nonce mismatch, and CSRF state mismatch", async () => {
    const { e } = providersEnv();
    const ms = await fakeMicrosoft();

    // Issuer tenant mismatch.
    const s1 = await get(e, `${AUTH.loginMicrosoft}?next=/`);
    const u1 = new URL(loc(s1));
    const c1 = ms.issueCode(
      {
        nonce: u1.searchParams.get("nonce"),
        tid: MS_TID,
        iss: "https://login.microsoftonline.com/99999999-9999-9999-9999-999999999999/v2.0",
        oid: "oid-bad-iss",
      },
      u1.searchParams.get("code_challenge") as string,
    );
    const r1 = await get(
      e,
      `${AUTH.callbackMicrosoft}?state=${u1.searchParams.get("state")}&code=${c1}`,
      cookieOf(s1, /oa_oidc_/) ?? "",
    );
    expect(loc(r1)).toContain("error=failed");

    // Nonce mismatch.
    const s2 = await get(e, `${AUTH.loginMicrosoft}?next=/`);
    const u2 = new URL(loc(s2));
    const c2 = ms.issueCode(
      { nonce: "wrong-nonce", tid: MS_TID, oid: "oid-bad-nonce" },
      u2.searchParams.get("code_challenge") as string,
    );
    const r2 = await get(
      e,
      `${AUTH.callbackMicrosoft}?state=${u2.searchParams.get("state")}&code=${c2}`,
      cookieOf(s2, /oa_oidc_/) ?? "",
    );
    expect(loc(r2)).toContain("error=failed");

    // Missing state cookie (CSRF): redirects to retry, never signs in.
    const r3 = await get(
      e,
      `${AUTH.callbackMicrosoft}?state=bogus&code=anything`,
    );
    expect(loc(r3)).toContain(`${AUTH.loginMicrosoft}?next=%2F&retry=1`);
  });
});

describe("GitHub OAuth2 provider (#3087)", () => {
  it("builds authorize URL, uses numeric id and primary verified /user/emails only, and links via email code", async () => {
    const { e, m } = providersEnv();
    const email = uniq("gh-inv", "a.com");
    const uid = await seedUser(email, "member");
    const ghId = 987654321;
    fakeGithub({
      user: {
        id: ghId,
        login: "mutable-login",
        name: "GH User",
        email: "profile-untrusted@evil.test",
      },
      emails: [
        { email: "alt@a.com", primary: false, verified: true },
        { email, primary: true, verified: true },
      ],
    });

    const start = await get(e, `${AUTH.loginGithub}?next=/a/gh`);
    expect(start.status).toBe(302);
    const u = new URL(loc(start));
    expect(`${u.origin}${u.pathname}`).toBe(GITHUB_AUTHORIZE_URL);
    expect(u.searchParams.get("scope")).toBe("read:user user:email");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");

    const cb = await get(
      e,
      `${AUTH.callbackGithub}?state=${u.searchParams.get("state")}&code=gh-code-1`,
      cookieOf(start, /oa_oidc_/) ?? "",
    );
    expect(loc(cb)).toContain("error=needs_code");
    expect(loc(cb)).toContain("&link=1");
    const linkCookie = cookieOf(cb, /oa_glink=/);
    expect(linkCookie).toBeDefined();

    // Non-relay provider must refuse custom email on { link: true, email }.
    const badReq = await postJson(
      e,
      AUTH.codeRequest,
      { link: true, email: "other@a.com" },
      linkCookie,
    );
    expect(badReq.status).toBe(400);

    // Link via sealed email code.
    const req = await postJson(e, AUTH.codeRequest, { link: true }, linkCookie);
    expect(req.status).toBe(202);
    const verify = await postJson(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(email) },
      `${linkCookie}; ${cookieOf(req, /oa_code=/)}`,
    );
    expect(verify.status).toBe(200);

    const idRow = await env.DB.prepare(
      "select subject from identities where user_id = ? and provider = 'github'",
    )
      .bind(uid)
      .first<{ subject: string }>();
    expect(idRow?.subject).toBe(String(ghId));

    // Returning sign-in goes straight in by numeric id.
    const s2 = await get(e, `${AUTH.loginGithub}?next=/a/gh2`);
    const u2 = new URL(loc(s2));
    const cb2 = await get(
      e,
      `${AUTH.callbackGithub}?state=${u2.searchParams.get("state")}&code=gh-code-2`,
      cookieOf(s2, /oa_oidc_/) ?? "",
    );
    expect(loc(cb2)).toBe("/a/gh2");
    const sess2 = await readSession(
      e,
      cookieOf(cb2, new RegExp(`${SESSION}=`))?.split("=")[1],
    );
    expect(sess2).toMatchObject({ uid, p: "github" });
  });

  it("refuses unverified or non-primary GitHub emails and ignores profile email", async () => {
    const { e } = providersEnv();
    fakeGithub({
      user: { id: 12345, login: "u", email: "profile@a.com" },
      emails: [
        { email: "unverified@a.com", primary: true, verified: false },
        { email: "secondary@a.com", primary: false, verified: true },
      ],
    });
    const start = await get(e, `${AUTH.loginGithub}?next=/`);
    const u = new URL(loc(start));
    const cb = await get(
      e,
      `${AUTH.callbackGithub}?state=${u.searchParams.get("state")}&code=gh-code`,
      cookieOf(start, /oa_oidc_/) ?? "",
    );
    expect(loc(cb)).toContain("error=failed");
    expect(cookieOf(cb, /oa_glink=/)).toBeUndefined();
  });

  it("refuses linking when email sending is disabled", async () => {
    const { e } = providersEnv({ EMAIL: undefined, EMAIL_FROM: undefined });
    const email = uniq("gh-nomail", "a.com");
    await seedUser(email, "member");
    fakeGithub({
      user: { id: 55555, login: "nomail" },
      emails: [{ email, primary: true, verified: true }],
    });
    const start = await get(e, `${AUTH.loginGithub}?next=/`);
    const u = new URL(loc(start));
    const cb = await get(
      e,
      `${AUTH.callbackGithub}?state=${u.searchParams.get("state")}&code=gh-code`,
      cookieOf(start, /oa_oidc_/) ?? "",
    );
    expect(loc(cb)).toContain("error=needs_code");
    expect(loc(cb)).not.toContain("link=1");
    expect(cookieOf(cb, /oa_glink=/)).toBeUndefined();
  });
});

describe("Apple OIDC form_post provider (#3087)", () => {
  it("sets SameSite=None; Secure state cookie in production and signs ES256 client secret JWT", async () => {
    const kp = await generateKeyPair("ES256", { extractable: true });
    const pem = await exportPKCS8(kp.privateKey);
    const { e } = providersEnv({
      ENVIRONMENT: "production",
      APPLE_CLIENT_SECRET: undefined,
      APPLE_TEAM_ID: "TEAM123456",
      APPLE_KEY_ID: "KEY1234567",
      APPLE_PRIVATE_KEY: pem,
    });

    const start = await get(e, `${AUTH.loginApple}?next=/a/ap`);
    expect(start.status).toBe(302);
    const u = new URL(loc(start));
    expect(`${u.origin}${u.pathname}`).toBe(APPLE_AUTHORIZE_URL);
    expect(u.searchParams.get("response_mode")).toBe("form_post");
    expect(u.searchParams.get("scope")).toBe("name email");

    const setCookie = start.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-oa_oidc_"));
    expect(setCookie).toBeDefined();
    expect(setCookie).toContain("SameSite=None");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("HttpOnly");

    // Verify dynamically signed ES256 client_secret JWT.
    const cfg = authConfig(e).apple;
    if (!cfg) throw new Error("expected apple config");
    const jwt = await appleClientSecret(cfg);
    const verified = await jwtVerify(jwt, kp.publicKey, {
      algorithms: ["ES256"],
      issuer: "TEAM123456",
      subject: APPLE_CID,
      audience: APPLE_ISSUER,
    });
    expect(verified.protectedHeader.kid).toBe("KEY1234567");
    expect(
      (verified.payload.exp as number) - (verified.payload.iat as number),
    ).toBeLessThanOrEqual(300);
  });

  it("handles Apple Hide My Email relay by letting the user confirm their real invited address", async () => {
    const { e, m } = providersEnv();
    const ap = await fakeApple();
    const realEmail = uniq("ap-real", "a.com");
    const uid = await seedUser(realEmail, "member");
    const appleSub = `001234.${crypto.randomUUID()}`;
    const relayEmail = `${crypto.randomUUID().slice(0, 8)}@privaterelay.appleid.com`;

    const start = await get(e, `${AUTH.loginApple}?next=/a/relay`);
    const u = new URL(loc(start));
    const stateCookie = cookieOf(start, /oa_oidc_/) ?? "";
    const code = ap.issueCode(
      {
        nonce: u.searchParams.get("nonce"),
        sub: appleSub,
        email: relayEmail,
        email_verified: "true",
        is_private_email: "true",
      },
      u.searchParams.get("code_challenge") as string,
    );

    const cb = await postForm(
      e,
      AUTH.callbackApple,
      { state: u.searchParams.get("state") as string, code },
      stateCookie,
    );
    expect(cb.status).toBe(302);
    expect(loc(cb)).toContain(`${SIGN_IN_PAGE}?error=needs_code`);
    expect(loc(cb)).toContain("&link=1&relay=1");
    const linkCookie = cookieOf(cb, /oa_glink=/);
    expect(linkCookie).toBeDefined();

    // GET /auth/code/link reports relay: true.
    const linkInfo = await get(e, AUTH.codeLink, linkCookie);
    expect(linkInfo.status).toBe(200);
    expect(await linkInfo.json()).toMatchObject({ relay: true });

    // Confirm real invited email with a code.
    const req = await postJson(
      e,
      AUTH.codeRequest,
      { link: true, email: realEmail },
      linkCookie,
    );
    expect(req.status).toBe(202);
    const pendingCookie = cookieOf(req, /oa_code=/);
    const verify = await postJson(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(realEmail) },
      `${linkCookie}; ${pendingCookie}`,
    );
    expect(verify.status).toBe(200);
    const sess = await readSession(
      e,
      cookieOf(verify, new RegExp(`${SESSION}=`))?.split("=")[1],
    );
    expect(sess).toMatchObject({ uid, p: "apple" });

    // Returning Apple sign-in with the same relay email goes straight in by sub.
    const s2 = await get(e, `${AUTH.loginApple}?next=/a/relay2`);
    const u2 = new URL(loc(s2));
    const c2 = ap.issueCode(
      {
        nonce: u2.searchParams.get("nonce"),
        sub: appleSub,
        email: relayEmail,
        email_verified: "true",
        is_private_email: "true",
      },
      u2.searchParams.get("code_challenge") as string,
    );
    const cb2 = await postForm(
      e,
      AUTH.callbackApple,
      { state: u2.searchParams.get("state") as string, code: c2 },
      cookieOf(s2, /oa_oidc_/) ?? "",
    );
    expect(cb2.status).toBe(302);
    expect(loc(cb2)).toBe("/a/relay2");
    const sess2 = await readSession(
      e,
      cookieOf(cb2, new RegExp(`${SESSION}=`))?.split("=")[1],
    );
    expect(sess2).toMatchObject({ uid, p: "apple" });
  });

  it("refuses uninvited Apple relay email (no share guest creation) and unverified Apple email", async () => {
    const { e, m } = providersEnv();
    const ap = await fakeApple();
    const sharedOnly = uniq("ap-share", "outside.test");
    await seedShare(sharedOnly);

    // Uninvited address (even with a share): relay link sends no code and creates no row.
    const s1 = await get(e, `${AUTH.loginApple}?next=/`);
    const u1 = new URL(loc(s1));
    const c1 = ap.issueCode(
      {
        nonce: u1.searchParams.get("nonce"),
        sub: `sub-uninv-${crypto.randomUUID()}`,
        email: "xyz@privaterelay.appleid.com",
        email_verified: "true",
        is_private_email: "true",
      },
      u1.searchParams.get("code_challenge") as string,
    );
    const cb1 = await postForm(
      e,
      AUTH.callbackApple,
      { state: u1.searchParams.get("state") as string, code: c1 },
      cookieOf(s1, /oa_oidc_/) ?? "",
    );
    const lc1 = cookieOf(cb1, /oa_glink=/);
    const req1 = await postJson(
      e,
      AUTH.codeRequest,
      { link: true, email: sharedOnly },
      lc1,
    );
    expect(req1.status).toBe(202);
    expect(m.sent).toHaveLength(0);
    expect(
      await env.DB.prepare("select 1 from users where email = ?")
        .bind(sharedOnly)
        .first(),
    ).toBeNull();

    // Unverified Apple email is refused outright at redeem.
    const s2 = await get(e, `${AUTH.loginApple}?next=/`);
    const u2 = new URL(loc(s2));
    const c2 = ap.issueCode(
      {
        nonce: u2.searchParams.get("nonce"),
        sub: "sub-unv",
        email: "unv@a.com",
        email_verified: "false",
      },
      u2.searchParams.get("code_challenge") as string,
    );
    const cb2 = await postForm(
      e,
      AUTH.callbackApple,
      { state: u2.searchParams.get("state") as string, code: c2 },
      cookieOf(s2, /oa_oidc_/) ?? "",
    );
    expect(loc(cb2)).toContain("error=failed");
    expect(cookieOf(cb2, /oa_glink=/)).toBeUndefined();

    // Switching Apple off immediately invalidates active Apple sessions.
    const owner = await login(uniq("ap-own", "a.com"), "owner");
    const uid = await seedUser(uniq("ap-sess", "a.com"), "member");
    await setProviderEnabled(e, "apple", true, {
      kind: "user",
      id: owner.userId,
    });
    const tok = await signSession(e, uid, Date.now(), {
      provider: "apple",
      epoch: 0,
    });
    expect(await readSession(e, tok)).not.toBeNull();
    await setProviderEnabled(e, "apple", false, {
      kind: "user",
      id: owner.userId,
    });
    expect(await readSession(e, tok)).toBeNull();
  });
});
