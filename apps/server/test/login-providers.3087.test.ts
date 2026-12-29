// #3087 Slice 2: Microsoft, GitHub, and Apple provider adapters, routes,
// per-instance settings, Apple form_post + ES256 client secret + relay linking.
import { env } from "cloudflare:workers";
import {
  brokerNonce,
  keyId,
  publicFromPkcs8,
  verifyRequest,
} from "@oa/auth-core";
import { passGate } from "@oa/broker-core/gate";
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
  microsoftProvider,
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
    expect(loc(cb)).toContain(`${SIGN_IN_PAGE}?link=1`);
    expect(loc(cb)).not.toContain("error=");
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
    expect(loc(cb)).toContain("?link=1");
    expect(cookieOf(cb, /oa_glink=/)).toBe("oa_glink=");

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
    expect(loc(cb2)).toBe(loc(cb));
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
    const uid = await seedUser(email, "guest");
    await seedShare(email);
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
    expect(loc(cb)).toContain("?link=1");
    expect(loc(cb)).not.toContain("error=");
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
    for (const response of [verify, cb2]) {
      const sessionCookie = response.headers
        .getSetCookie()
        .find((line) => line.startsWith(`${SESSION}=`));
      expect(sessionCookie).toContain("Max-Age=86400");
      const session = await readSession(
        e,
        cookieOf(response, new RegExp(`${SESSION}=`))?.split("=")[1],
      );
      expect(session && session.exp - session.iat).toBe(86_400_000);
    }
    expect(
      await env.DB.prepare("select name from users where id=?")
        .bind(uid)
        .first("name"),
    ).toBe(email.split("@")[0]);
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

  it.each(["active", "absent", "suspended", "expired", "conflict"])(
    "gives the same callback and pending response for a verified address (%s)",
    async (state) => {
      const { e, m } = providersEnv();
      const email = uniq("uniform", "a.com");
      if (state !== "absent") {
        const uid = await seedUser(email, "member", {
          status: state === "suspended" ? "suspended" : "active",
        });
        if (state === "expired")
          await env.DB.prepare("update users set invited_at=? where id=?")
            .bind(Date.now() - 40 * 86400000, uid)
            .run();
        if (state === "conflict")
          await env.DB.prepare(
            "insert into identities(provider, subject, tenant, user_id, created_at) values ('github',?,'',?,?)",
          )
            .bind(crypto.randomUUID(), uid, Date.now())
            .run();
      }
      fakeGithub({ emails: [{ email, primary: true, verified: true }] });
      const start = await get(e, AUTH.loginGithub);
      const stateToken = new URL(loc(start)).searchParams.get("state");
      const response = await get(
        e,
        `${AUTH.callbackGithub}?state=${stateToken}&code=callback`,
        cookieOf(start, /oa_oidc_/),
      );
      expect(response.status).toBe(302);
      expect(loc(response)).toBe(`${SIGN_IN_PAGE}?link=1&next=%2F`);
      const link = cookieOf(response, /oa_glink=/);
      expect(link).toBeTruthy();
      const req = await postJson(
        e,
        AUTH.codeRequest,
        { link: true },
        link,
        "192.0.2.210",
      );
      expect(req.status).toBe(202);
      expect(cookieOf(req, /oa_code=/)).toBeTruthy();
      expect(m.sent).toHaveLength(state === "active" ? 1 : 0);
    },
  );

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
    expect(loc(cb)).toContain("?link=1");
    expect(cookieOf(cb, /oa_glink=/)).toBe("oa_glink=");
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
    expect(loc(cb)).toContain(`${SIGN_IN_PAGE}?link=1`);
    expect(loc(cb)).not.toContain("error=");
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

describe("security regressions (#3087 review)", () => {
  it.each(["microsoft", "github", "apple"] as const)(
    "%s sessions require the configured method and its issuing generation on each request",
    async (provider) => {
      const { e } = providersEnv();
      const uid = await seedUser(uniq("session"), "member");
      const actor = { kind: "system" as const, id: null };
      await setProviderEnabled(e, provider, true, actor);
      const cookie = `${SESSION}=${await signSession(e, uid, Date.now(), { provider, epoch: 0 })}`;
      expect((await get(e, R.me, cookie)).status).toBe(200);
      await env.DB.prepare(
        "insert into identities(provider, subject, tenant, user_id, created_at, directory_bound) values ('google', ?, 'a.com', ?, ?, 1)",
      )
        .bind(crypto.randomUUID(), uid, Date.now())
        .run();
      expect(
        (await get({ ...e, AUTH_DOMAINS: "other.example" }, R.me, cookie))
          .status,
      ).toBe(401);
      const unconfigured = {
        ...e,
        MICROSOFT_CLIENT_SECRET: undefined,
        GITHUB_CLIENT_SECRET: undefined,
        APPLE_CLIENT_SECRET: undefined,
      };
      expect((await get(unconfigured, R.me, cookie)).status).toBe(401);
      await setProviderEnabled(e, provider, false, actor);
      expect((await get(e, R.me, cookie)).status).toBe(401);
      await setProviderEnabled(e, provider, true, actor);
      expect((await get(e, R.me, cookie)).status).toBe(401);
    },
  );

  it("returns 404 on disabled Microsoft, GitHub, and Apple callbacks", async () => {
    const { e } = providersEnv();
    const owner = await login(uniq("dis-own", "a.com"), "owner");
    const actor = { kind: "user" as const, id: owner.userId };
    await setProviderEnabled(e, "microsoft", false, actor);
    await setProviderEnabled(e, "github", false, actor);
    await setProviderEnabled(e, "apple", false, actor);

    const ms = await get(e, `${AUTH.callbackMicrosoft}?state=x&code=y`);
    expect(ms.status).toBe(404);
    const gh = await get(e, `${AUTH.callbackGithub}?state=x&code=y`);
    expect(gh.status).toBe(404);
    const ap = await postForm(e, AUTH.callbackApple, { state: "x", code: "y" });
    expect(ap.status).toBe(404);
  });

  it("refuses cross-provider state cookie mix-up", async () => {
    const { e } = providersEnv();
    const gh = fakeGithub({});

    // Start a Microsoft flow to obtain a valid signed state + cookie.
    const msStart = await get(e, `${AUTH.loginMicrosoft}?next=/a/mixup`);
    expect(msStart.status).toBe(302);
    const msUrl = new URL(loc(msStart));
    const msState = msUrl.searchParams.get("state") as string;
    const msCookie = cookieOf(msStart, /oa_oidc_/) ?? "";

    // Replay the Microsoft state + cookie at GitHub's callback.
    const ghCb = await get(
      e,
      `${AUTH.callbackGithub}?state=${encodeURIComponent(msState)}&code=any`,
      msCookie,
    );
    expect(ghCb.status).toBe(302);
    expect(loc(ghCb)).toContain(`${AUTH.loginGithub}?next=`);
    expect(loc(ghCb)).toContain("&retry=1");
    expect(cookieOf(ghCb, new RegExp(`${SESSION}=`))).toBeUndefined();
    expect(gh.tokenCalls).toHaveLength(0);

    // Replay the Microsoft state + cookie at Apple's callback.
    const apCb = await postForm(
      e,
      AUTH.callbackApple,
      { state: msState, code: "any" },
      msCookie,
    );
    expect(apCb.status).toBe(302);
    expect(loc(apCb)).toContain(`${AUTH.loginApple}?next=`);
    expect(loc(apCb)).toContain("&retry=1");
    expect(cookieOf(apCb, new RegExp(`${SESSION}=`))).toBeUndefined();
  });

  it("never mints fresh authAt from GitHub ?reauth=1 and routes GitHub step-up safely", async () => {
    const { e } = providersEnv();
    const email = uniq("gh-reauth", "a.com");
    const uid = await seedUser(email, "member");
    const ghId = 818181;
    await env.DB.prepare(
      "insert into identities (provider, subject, user_id, tenant, created_at) values ('github', ?, ?, '', ?)",
    )
      .bind(String(ghId), uid, Date.now())
      .run();

    fakeGithub({
      user: { id: ghId, login: "reauthuser", name: "Reauth User" },
      emails: [{ email, primary: true, verified: true }],
    });

    const start = await get(
      e,
      `${AUTH.loginGithub}?reauth=1&next=/settings/security`,
    );
    expect(start.status).toBe(302);
    const u = new URL(loc(start));
    const stateCookie = cookieOf(start, /oa_oidc_/) ?? "";

    const cb = await get(
      e,
      `${AUTH.callbackGithub}?state=${encodeURIComponent(u.searchParams.get("state") as string)}&code=gh-reauth-code`,
      stateCookie,
    );
    expect(cb.status).toBe(302);
    expect(loc(cb)).toBe("/settings/security");
    const sessTok = cookieOf(cb, new RegExp(`${SESSION}=`))?.split("=")[1];
    const sess = await readSession(e, sessTok);
    expect(sess).toMatchObject({ uid, p: "github" });
    expect(sess?.a).toBeUndefined();

    // requireFreshReauth on this GitHub session returns 401 reauth_required with /sign-in when email codes are on.
    const delWithCodes = await app.fetch(
      new Request(`${APP}/api/v1/me/sign-in-methods/github`, {
        method: "DELETE",
        headers: {
          "x-oa-request": "1",
          cookie: `${SESSION}=${sessTok}`,
        },
      }),
      e,
      ctx,
    );
    expect(delWithCodes.status).toBe(401);
    const bodyWithCodes = (await delWithCodes.json()) as {
      error: { code: string; details?: { reauthUrl?: string | null } };
    };
    expect(bodyWithCodes.error.code).toBe("reauth_required");
    expect(bodyWithCodes.error.details?.reauthUrl).toContain(SIGN_IN_PAGE);
    expect(bodyWithCodes.error.details?.reauthUrl).not.toContain(
      AUTH.loginGithub,
    );

    // Without email codes available, reauthUrl is null (never silently loops to GitHub).
    const { e: noCodesEnv } = providersEnv({
      AUTH_PROVIDERS: "google,github",
    });
    const delNoCodes = await app.fetch(
      new Request(`${APP}/api/v1/me/sign-in-methods/github`, {
        method: "DELETE",
        headers: {
          "x-oa-request": "1",
          cookie: `${SESSION}=${sessTok}`,
        },
      }),
      noCodesEnv,
      ctx,
    );
    expect(delNoCodes.status).toBe(401);
    const bodyNoCodes = (await delNoCodes.json()) as {
      error: { code: string; details?: { reauthUrl?: string | null } };
    };
    expect(bodyNoCodes.error.code).toBe("reauth_required");
    expect(bodyNoCodes.error.details?.reauthUrl).toBeNull();
  });

  it("requires fresh numeric auth_time on Apple and Microsoft ?reauth=1 before stamping authAt", async () => {
    const { e } = providersEnv();
    const email = uniq("reauth-time", "a.com");
    const uid = await seedUser(email, "member");
    const appleSub = `001234.reauth.${crypto.randomUUID()}`;
    const msOid = `ms-reauth-${crypto.randomUUID()}`;
    await env.DB.prepare(
      "insert into identities (provider, subject, user_id, tenant, created_at) values ('apple', ?, ?, '', ?), ('microsoft', ?, ?, '', ?)",
    )
      .bind(appleSub, uid, Date.now(), `${MS_TID}:${msOid}`, uid, Date.now())
      .run();

    // Apple: missing auth_time -> no authAt; stale auth_time -> no authAt; fresh auth_time -> stamps authAt.
    const ap = await fakeApple();
    const runAppleReauth = async (authTimeClaim: unknown) => {
      const start = await get(e, `${AUTH.loginApple}?reauth=1&next=/a/ap`);
      expect(start.status).toBe(302);
      const u = new URL(loc(start));
      expect(u.searchParams.get("max_age")).toBe("0");
      const code = ap.issueCode(
        {
          nonce: u.searchParams.get("nonce"),
          sub: appleSub,
          email,
          email_verified: "true",
          ...(authTimeClaim !== undefined ? { auth_time: authTimeClaim } : {}),
        },
        u.searchParams.get("code_challenge") as string,
      );
      const cb = await postForm(
        e,
        AUTH.callbackApple,
        { state: u.searchParams.get("state") as string, code },
        cookieOf(start, /oa_oidc_/) ?? "",
      );
      expect(cb.status).toBe(302);
      return readSession(
        e,
        cookieOf(cb, new RegExp(`${SESSION}=`))?.split("=")[1],
      );
    };

    const apMissing = await runAppleReauth(undefined);
    expect(apMissing?.a).toBeUndefined();

    const nowSec = Math.floor(Date.now() / 1000);
    const apStale = await runAppleReauth(nowSec - 1200);
    expect(apStale?.a).toBeUndefined();

    const apFresh = await runAppleReauth(nowSec);
    expect(typeof apFresh?.a).toBe("number");

    vi.restoreAllMocks();

    // Microsoft: prompt=login + max_age=0; stale auth_time -> no authAt; fresh auth_time -> stamps authAt.
    const ms = await fakeMicrosoft();
    const runMsReauth = async (authTimeClaim: unknown) => {
      const start = await get(e, `${AUTH.loginMicrosoft}?reauth=1&next=/a/ms`);
      expect(start.status).toBe(302);
      const u = new URL(loc(start));
      expect(u.searchParams.get("prompt")).toBe("login");
      expect(u.searchParams.get("max_age")).toBe("0");
      const code = ms.issueCode(
        {
          nonce: u.searchParams.get("nonce"),
          tid: MS_TID,
          oid: msOid,
          email,
          xms_edov: 1,
          ...(authTimeClaim !== undefined ? { auth_time: authTimeClaim } : {}),
        },
        u.searchParams.get("code_challenge") as string,
      );
      const cb = await get(
        e,
        `${AUTH.callbackMicrosoft}?state=${encodeURIComponent(u.searchParams.get("state") as string)}&code=${encodeURIComponent(code)}`,
        cookieOf(start, /oa_oidc_/) ?? "",
      );
      expect(cb.status).toBe(302);
      return readSession(
        e,
        cookieOf(cb, new RegExp(`${SESSION}=`))?.split("=")[1],
      );
    };

    const msStale = await runMsReauth(nowSec - 1200);
    expect(msStale?.a).toBeUndefined();

    const msFresh = await runMsReauth(nowSec);
    expect(typeof msFresh?.a).toBe("number");
  });

  it("rejects bad Origin, wrong Content-Type, and oversized body on POST /auth/callback/apple", async () => {
    const { e } = providersEnv();

    // Bad Origin -> 403
    const badOrigin = await app.fetch(
      new Request(`${APP}${AUTH.callbackApple}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "https://evil.example",
        },
        body: "state=x&code=y",
      }),
      e,
      ctx,
    );
    expect(badOrigin.status).toBe(403);

    // Origin: null -> 403
    const nullOrigin = await app.fetch(
      new Request(`${APP}${AUTH.callbackApple}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "null",
        },
        body: "state=x&code=y",
      }),
      e,
      ctx,
    );
    expect(nullOrigin.status).toBe(403);

    // Wrong Content-Type -> 400
    const badCt = await app.fetch(
      new Request(`${APP}${AUTH.callbackApple}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APPLE_ISSUER,
        },
        body: JSON.stringify({ state: "x", code: "y" }),
      }),
      e,
      ctx,
    );
    expect(badCt.status).toBe(400);

    // Oversized body (> 32KB) -> 413
    const oversized = await app.fetch(
      new Request(`${APP}${AUTH.callbackApple}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: APPLE_ISSUER,
        },
        body: `state=${"a".repeat(33_000)}&code=y`,
      }),
      e,
      ctx,
    );
    expect(oversized.status).toBe(413);
  });

  it("keeps emailVerified false when Microsoft falls back to preferred_username even with xms_edov: 1", async () => {
    const { e } = providersEnv();
    const ms = await fakeMicrosoft();
    const verifier = "v".repeat(43);
    const challenge = b64urlEncode(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(verifier),
        ),
      ),
    );
    const nonce = "ms-nonce-fallback";
    const code = ms.issueCode(
      {
        nonce,
        tid: MS_TID,
        oid: "oid-fallback-1",
        email: undefined,
        preferred_username: "fallback@a.com",
        xms_edov: 1,
        email_verified: true,
      },
      challenge,
    );

    const id = await microsoftProvider.redeem(e, { code, verifier, nonce });
    expect(id.email).toBe("fallback@a.com");
    expect(id.emailVerified).toBe(false);
  });

  it("allows DELETE /api/v1/me/sign-in-methods/google when an env-default Microsoft link remains", async () => {
    // Email codes OFF, only google + env-default microsoft (no settings row).
    const { e } = providersEnv({
      AUTH_PROVIDERS: "google,microsoft",
    });
    const email = uniq("env-del", "a.com");
    const uid = await seedUser(email, "member");
    await env.DB.prepare(
      "insert into identities (provider, subject, user_id, tenant, created_at) values ('google', ?, ?, '', ?), ('microsoft', ?, ?, '', ?)",
    )
      .bind(
        `g-sub-${crypto.randomUUID()}`,
        uid,
        Date.now(),
        `${MS_TID}:ms-env-del`,
        uid,
        Date.now(),
      )
      .run();

    const now = Date.now();
    const tok = await signSession(e, uid, now, {
      provider: "google",
      epoch: 0,
      authAt: now,
    });
    const res = await app.fetch(
      new Request(`${APP}/api/v1/me/sign-in-methods/google`, {
        method: "DELETE",
        headers: {
          "x-oa-request": "1",
          cookie: `${SESSION}=${tok}`,
        },
      }),
      e,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedOut: true });
  });

  it("reflects per-instance enabled Microsoft in GET /auth/login and GET /api/v1/me on an Access-default install", async () => {
    const { e } = providersEnv({
      AUTH_PROVIDERS: "access",
    });
    const owner = await login(uniq("acc-live", "a.com"), "owner");
    await setProviderEnabled(e, "microsoft", true, {
      kind: "user",
      id: owner.userId,
    });

    const loginRes = await get(e, `${AUTH.login}?next=/a/live`);
    expect(loginRes.status).toBe(302);
    expect(loc(loginRes)).toBe(`${SIGN_IN_PAGE}?next=%2Fa%2Flive`);

    const meRes = await get(e, R.me, owner.cookie);
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as {
      instance: { signIn: { mode: string; providers: string[] } };
    };
    expect(me.instance.signIn.mode).toBe("direct");
    expect(me.instance.signIn.providers).toContain("microsoft");
  });

  it("refuses a protected owner on link-only callback during customer_mismatch without touching last_seen_at or writing auth.signin", async () => {
    const { e } = providersEnv();
    const email = uniq("mismatch-owner", "a.com");
    const uid = await seedUser(email, "owner", {
      googleSub: `g-owner-${crypto.randomUUID()}`,
      tenant: "a.com",
    });
    const ghId = 42424299;
    await env.DB.prepare(
      "update identities set directory_bound = 1 where user_id = ? and provider = 'google'",
    )
      .bind(uid)
      .run();
    await env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at) values ('github', ?, '', ?, ?)",
    )
      .bind(String(ghId), uid, Date.now())
      .run();
    await env.DB.prepare(
      "insert or replace into directory_state (key, value) values ('sync.state', 'customer_mismatch')",
    ).run();
    try {
      fakeGithub({
        user: { id: ghId, login: "owner-gh", name: "Owner GH", email },
        emails: [{ email, primary: true, verified: true }],
      });
      const start = await get(e, `${AUTH.loginGithub}?next=/a/owner`);
      expect(start.status).toBe(302);
      const u = new URL(loc(start));
      const cb = await get(
        e,
        `${AUTH.callbackGithub}?state=${u.searchParams.get("state")}&code=gh-mismatch`,
        cookieOf(start, /oa_oidc_/) ?? "",
      );
      expect(cb.status).toBe(302);
      expect(loc(cb)).toContain("error=no_access");
      expect(cookieOf(cb, new RegExp(`${SESSION}=`))).toBeUndefined();

      expect(
        await env.DB.prepare("select last_seen_at from users where id = ?")
          .bind(uid)
          .first<{ last_seen_at: number | null }>(),
      ).toEqual({ last_seen_at: null });
      expect(
        await env.DB.prepare(
          "select count(*) n from audit_events where action = 'auth.signin' and target_id = ?",
        )
          .bind(uid)
          .first<{ n: number }>(),
      ).toEqual({ n: 0 });
    } finally {
      await env.DB.prepare(
        "delete from directory_state where key = 'sync.state'",
      ).run();
    }
  });
});

describe("Hosted (HOSTED=1) auth-broker transport for GitHub, Microsoft, and Apple (#3087)", () => {
  const BROKER_ORIGIN = "https://auth.hosted.test";
  const INSTALL_ID = "i00000003087";
  const BROKER_KEY =
    "MC4CAQAwBQYDK2VwBCIEIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";

  function hostedProvidersEnv(over: Partial<Env> = {}) {
    const m = mailer();
    const e = direct({
      HOSTED: "1",
      INSTALL_ID,
      AUTH_BROKER_URL: BROKER_ORIGIN,
      BROKER_SIGNING_KEY: BROKER_KEY,
      AUTH_PROVIDERS: "google,microsoft,github,apple,email",
      AUTH_DOMAINS: "a.com",
      AUTH_DOMAIN_JOIN: "invite",
      MICROSOFT_CLIENT_ID: MS_CID,
      GITHUB_CLIENT_ID: GH_CID,
      APPLE_CLIENT_ID: APPLE_CID,
      // Explicitly NO provider client secrets on hosted tenant installs.
      MICROSOFT_CLIENT_SECRET: undefined,
      GITHUB_CLIENT_SECRET: undefined,
      APPLE_CLIENT_SECRET: undefined,
      APPLE_PRIVATE_KEY: undefined,
      TURNSTILE_SITE_KEY: "ts-site",
      TURNSTILE_SECRET: "ts-secret",
      ...m.env,
      ...over,
    });
    return { e, m };
  }

  /** Wraps a mock auth-broker behind the real BrokerGate (passGate) passed via ctx.props.AUTH_BROKER. */
  const fetchViaGate = (
    e: Env,
    req: Request,
    brokerHandler: (req: Request) => Promise<Response> | Response,
  ) => {
    const gate = {
      fetch: (r: Request) =>
        passGate(
          r,
          { installId: INSTALL_ID, kind: "auth" },
          {
            AUTH_BROKER: { fetch: brokerHandler } as unknown as Fetcher,
            DIRECTORY_BROKER: {} as Fetcher,
            AUTH_BROKER_ORIGIN: BROKER_ORIGIN,
            DIRECTORY_BROKER_ORIGIN: "https://directory.hosted.test",
          },
        ),
    };
    return app.fetch(req, e, {
      waitUntil() {},
      passThroughOnException() {},
      props: { AUTH_BROKER: gate },
    } as never);
  };

  it("configures Microsoft, GitHub, and Apple via broker transport on HOSTED=1 with zero tenant secrets and fails closed per provider when unconfigured", () => {
    const { e } = hostedProvidersEnv();
    const cfg = authConfig(e);
    expect(cfg.microsoft).toEqual({
      clientId: MS_CID,
      transport: {
        kind: "broker",
        url: BROKER_ORIGIN,
        installId: INSTALL_ID,
        signingKey: BROKER_KEY,
      },
    });
    expect(cfg.github).toEqual({
      clientId: GH_CID,
      transport: {
        kind: "broker",
        url: BROKER_ORIGIN,
        installId: INSTALL_ID,
        signingKey: BROKER_KEY,
      },
    });
    expect(cfg.apple).toEqual({
      clientId: APPLE_CID,
      transport: {
        kind: "broker",
        url: BROKER_ORIGIN,
        installId: INSTALL_ID,
        signingKey: BROKER_KEY,
      },
    });
    expect(cfg.problems).toEqual([]);

    // Partial configuration: only Microsoft configured -> Google + Microsoft work,
    // GitHub and Apple fail closed without breaking Google or startup.
    const { e: partial } = hostedProvidersEnv({
      AUTH_PROVIDERS: "google,microsoft,email",
      GITHUB_CLIENT_ID: undefined,
      APPLE_CLIENT_ID: undefined,
    });
    const partialCfg = authConfig(partial);
    expect(partialCfg.google?.transport.kind).toBe("broker");
    expect(partialCfg.microsoft?.transport.kind).toBe("broker");
    expect(partialCfg.github).toBeNull();
    expect(partialCfg.apple).toBeNull();
    expect(partialCfg.problems).toEqual([]);

    // GitHub in AUTH_PROVIDERS works via broker even without GITHUB_CLIENT_ID on the tenant.
    const { e: ghNoCid } = hostedProvidersEnv({
      AUTH_PROVIDERS: "google,github,email",
      MICROSOFT_CLIENT_ID: undefined,
      GITHUB_CLIENT_ID: undefined,
      APPLE_CLIENT_ID: undefined,
    });
    expect(authConfig(ghNoCid).github).toEqual({
      clientId: null,
      transport: {
        kind: "broker",
        url: BROKER_ORIGIN,
        installId: INSTALL_ID,
        signingKey: BROKER_KEY,
      },
    });
  });

  it("completes hosted Microsoft sign-in through BrokerGate with brokerNonce verification and email-code linking", async () => {
    const { e, m } = hostedProvidersEnv();
    const { kp, jwk } = await msKey();
    const email = uniq("hosted-ms", "a.com");
    const uid = await seedUser(email, "member");
    const oid = `oid-${crypto.randomUUID()}`;
    const x = await publicFromPkcs8(BROKER_KEY);
    const expectedKid = await keyId(x);

    const start = await get(e, `${AUTH.loginMicrosoft}?next=/a/hms`);
    expect(start.status).toBe(302);
    const authUrl = new URL(loc(start));
    expect(`${authUrl.origin}${authUrl.pathname}`).toBe(
      `${BROKER_ORIGIN}/microsoft/authorize`,
    );
    expect(authUrl.searchParams.get("install")).toBe(INSTALL_ID);
    const clientState = authUrl.searchParams.get("state") ?? "";
    const clientNonce = authUrl.searchParams.get("nonce") ?? "";
    const stateCookie = cookieOf(start, /oa_oidc_/) ?? "";

    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (req.url === MICROSOFT_JWKS_URL) return Response.json({ keys: [jwk] });
      if (req.url.includes("turnstile"))
        return Response.json({
          success: true,
          hostname: "app.localhost",
          action: "code_request",
        });
      return realFetch(input, init);
    });

    const expectNonce = await brokerNonce(INSTALL_ID, clientNonce);
    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({
      iss: `https://login.microsoftonline.com/${MS_TID}/v2.0`,
      aud: MS_CID,
      sub: "ms-sub-hosted",
      tid: MS_TID,
      oid,
      nonce: expectNonce,
      email,
      xms_edov: 1,
      name: "Hosted MS",
      iat: now,
      exp: now + 3600,
    })
      .setProtectedHeader({ alg: "RS256", kid: "ms1" })
      .sign(kp.privateKey);

    let sawBrokerRedeem = false;
    const cb = await fetchViaGate(
      e,
      new Request(
        `${APP}${AUTH.callbackMicrosoft}?state=${encodeURIComponent(clientState)}&code=ms-broker-code&bstate=bs-ms-1`,
        { headers: { cookie: stateCookie } },
      ),
      async (req) => {
        expect(new URL(req.url).pathname).toBe("/microsoft/redeem");
        const kid = req.headers.get("x-oa-kid") ?? "";
        const sig = req.headers.get("x-oa-sig") ?? "";
        const body = await req.text();
        expect(kid).toBe(expectedKid);
        expect(
          await verifyRequest(x, "/microsoft/redeem", kid, body, sig),
        ).toBe(true);
        expect(JSON.parse(body)).toMatchObject({
          install: INSTALL_ID,
          code: "ms-broker-code",
          bstate: "bs-ms-1",
        });
        sawBrokerRedeem = true;
        return Response.json({ id_token: idToken });
      },
    );
    expect(sawBrokerRedeem).toBe(true);
    expect(cb.status).toBe(302);
    expect(loc(cb)).toContain(`${SIGN_IN_PAGE}?link=1`);
    const linkCookie = cookieOf(cb, /oa_glink=/);
    expect(linkCookie).toBeDefined();

    // Complete email-code linking on hosted.
    const codeReq = await postJson(
      e,
      AUTH.codeRequest,
      { link: true, turnstileToken: "ok" },
      linkCookie,
    );
    expect(codeReq.status).toBe(202);
    const pendingCookie = cookieOf(codeReq, /oa_code=/);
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

    // Token minted for a DIFFERENT install's brokerNonce MUST be rejected!
    const start2 = await get(e, `${AUTH.loginMicrosoft}?next=/a/hms2`);
    const u2 = new URL(loc(start2));
    const wrongInstallToken = await new SignJWT({
      iss: `https://login.microsoftonline.com/${MS_TID}/v2.0`,
      aud: MS_CID,
      sub: "ms-sub-hosted",
      tid: MS_TID,
      oid,
      nonce: await brokerNonce(
        "i99999999999",
        u2.searchParams.get("nonce") ?? "",
      ),
      email,
      xms_edov: 1,
      iat: now,
      exp: now + 3600,
    })
      .setProtectedHeader({ alg: "RS256", kid: "ms1" })
      .sign(kp.privateKey);
    const cbBad = await fetchViaGate(
      e,
      new Request(
        `${APP}${AUTH.callbackMicrosoft}?state=${encodeURIComponent(u2.searchParams.get("state") ?? "")}&code=ms-bad&bstate=bs-ms-2`,
        { headers: { cookie: cookieOf(start2, /oa_oidc_/) ?? "" } },
      ),
      () => Response.json({ id_token: wrongInstallToken }),
    );
    expect(cbBad.status).toBe(302);
    expect(loc(cbBad)).toContain("error=failed");
    expect(cookieOf(cbBad, new RegExp(`${SESSION}=`))).toBeUndefined();
  });

  it("completes hosted GitHub sign-in through BrokerGate and enforces uninvited refusal + unverified refusal", async () => {
    const { e, m } = hostedProvidersEnv();
    const email = uniq("hosted-gh", "a.com");
    const uid = await seedUser(email, "member");
    const x = await publicFromPkcs8(BROKER_KEY);

    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (req.url.includes("turnstile"))
        return Response.json({
          success: true,
          hostname: "app.localhost",
          action: "code_request",
        });
      return realFetch(input, init);
    });

    const start = await get(e, `${AUTH.loginGithub}?next=/a/hgh`);
    expect(start.status).toBe(302);
    const authUrl = new URL(loc(start));
    expect(`${authUrl.origin}${authUrl.pathname}`).toBe(
      `${BROKER_ORIGIN}/github/authorize`,
    );
    const clientState = authUrl.searchParams.get("state") ?? "";
    const stateCookie = cookieOf(start, /oa_oidc_/) ?? "";

    const cb = await fetchViaGate(
      e,
      new Request(
        `${APP}${AUTH.callbackGithub}?state=${encodeURIComponent(clientState)}&code=gh-broker-code&bstate=bs-gh-1`,
        { headers: { cookie: stateCookie } },
      ),
      async (req) => {
        expect(new URL(req.url).pathname).toBe("/github/redeem");
        const kid = req.headers.get("x-oa-kid") ?? "";
        const sig = req.headers.get("x-oa-sig") ?? "";
        const body = await req.text();
        expect(await verifyRequest(x, "/github/redeem", kid, body, sig)).toBe(
          true,
        );
        return Response.json({
          subject: "777888",
          email,
          name: "Hosted Octo",
        });
      },
    );
    expect(cb.status).toBe(302);
    expect(loc(cb)).toContain(`${SIGN_IN_PAGE}?link=1`);
    const linkCookie = cookieOf(cb, /oa_glink=/);
    const codeReq = await postJson(
      e,
      AUTH.codeRequest,
      { link: true, turnstileToken: "ok" },
      linkCookie,
    );
    expect(codeReq.status).toBe(202);
    const pendingCookie = cookieOf(codeReq, /oa_code=/);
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
    expect(sess).toMatchObject({ uid, p: "github" });

    // Uninvited GitHub account gets the same anti-enumeration ?link=1 redirect,
    // sends zero code emails, and never creates a user or session (no new way in!).
    const strangerEmail = uniq("stranger", "evil.example");
    const startUninv = await get(e, `${AUTH.loginGithub}?next=/a/hgh2`);
    const uUninv = new URL(loc(startUninv));
    const cbUninv = await fetchViaGate(
      e,
      new Request(
        `${APP}${AUTH.callbackGithub}?state=${encodeURIComponent(uUninv.searchParams.get("state") ?? "")}&code=gh-uninv&bstate=bs-gh-2`,
        { headers: { cookie: cookieOf(startUninv, /oa_oidc_/) ?? "" } },
      ),
      () =>
        Response.json({
          subject: "999111",
          email: strangerEmail,
          name: "Stranger",
        }),
    );
    expect(cbUninv.status).toBe(302);
    expect(loc(cbUninv)).toContain(`${SIGN_IN_PAGE}?link=1`);
    expect(cookieOf(cbUninv, new RegExp(`${SESSION}=`))).toBeUndefined();
    const uninvLink = cookieOf(cbUninv, /oa_glink=/);
    const uninvReq = await postJson(
      e,
      AUTH.codeRequest,
      { link: true, turnstileToken: "ok" },
      uninvLink,
    );
    expect(uninvReq.status).toBe(202);
    expect(m.sent.filter((x) => x.to === strangerEmail)).toEqual([]);
    expect(
      await env.DB.prepare("select id from users where email = ?")
        .bind(strangerEmail)
        .first(),
    ).toBeNull();

    // Broker 400 email_unverified fails cleanly.
    const startUnver = await get(e, `${AUTH.loginGithub}?next=/a/hgh3`);
    const uUnver = new URL(loc(startUnver));
    const cbUnver = await fetchViaGate(
      e,
      new Request(
        `${APP}${AUTH.callbackGithub}?state=${encodeURIComponent(uUnver.searchParams.get("state") ?? "")}&code=gh-unver&bstate=bs-gh-3`,
        { headers: { cookie: cookieOf(startUnver, /oa_oidc_/) ?? "" } },
      ),
      () => Response.json({ error: "email_unverified" }, { status: 400 }),
    );
    expect(cbUnver.status).toBe(302);
    expect(loc(cbUnver)).toContain("error=failed");
  });

  it("completes hosted Apple sign-in via GET callback relay (303 from broker) + BrokerGate, Hide My Email linking, and rejects POST in broker mode / GET in direct mode", async () => {
    const { e, m } = hostedProvidersEnv();
    const { kp, jwk } = await appleKey();
    const realEmail = uniq("hosted-ap", "a.com");
    const uid = await seedUser(realEmail, "member");
    const appleSub = `001234.hosted.${crypto.randomUUID()}`;
    const relayEmail = `${crypto.randomUUID().slice(0, 8)}@privaterelay.appleid.com`;
    const x = await publicFromPkcs8(BROKER_KEY);

    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (req.url === APPLE_JWKS_URL) return Response.json({ keys: [jwk] });
      if (req.url.includes("turnstile"))
        return Response.json({
          success: true,
          hostname: "app.localhost",
          action: "code_request",
        });
      return realFetch(input, init);
    });

    const start = await get(e, `${AUTH.loginApple}?next=/a/hap`);
    expect(start.status).toBe(302);
    const authUrl = new URL(loc(start));
    expect(`${authUrl.origin}${authUrl.pathname}`).toBe(
      `${BROKER_ORIGIN}/apple/authorize`,
    );
    const clientState = authUrl.searchParams.get("state") ?? "";
    const clientNonce = authUrl.searchParams.get("nonce") ?? "";
    const stateCookie = cookieOf(start, /oa_oidc_/) ?? "";

    // In broker mode, POST /auth/callback/apple MUST 404 (broker relays via 303 GET).
    expect(
      (
        await postForm(
          e,
          AUTH.callbackApple,
          { state: clientState, code: "ap-code" },
          stateCookie,
        )
      ).status,
    ).toBe(404);

    // In direct (self-hosted) mode, GET /auth/callback/apple MUST 404 (direct Apple uses POST form_post).
    const { e: selfHostEnv } = providersEnv();
    expect(
      (await get(selfHostEnv, `${AUTH.callbackApple}?state=x&code=y`)).status,
    ).toBe(404);

    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({
      iss: APPLE_ISSUER,
      aud: APPLE_CID,
      sub: appleSub,
      nonce: await brokerNonce(INSTALL_ID, clientNonce),
      email: relayEmail,
      email_verified: "true",
      is_private_email: "true",
      iat: now,
      exp: now + 3600,
    })
      .setProtectedHeader({ alg: "RS256", kid: "ap1" })
      .sign(kp.privateKey);

    const cb = await fetchViaGate(
      e,
      new Request(
        `${APP}${AUTH.callbackApple}?state=${encodeURIComponent(clientState)}&code=ap-broker-code&bstate=bs-ap-1`,
        { headers: { cookie: stateCookie } },
      ),
      async (req) => {
        expect(new URL(req.url).pathname).toBe("/apple/redeem");
        const kid = req.headers.get("x-oa-kid") ?? "";
        const sig = req.headers.get("x-oa-sig") ?? "";
        const body = await req.text();
        expect(await verifyRequest(x, "/apple/redeem", kid, body, sig)).toBe(
          true,
        );
        return Response.json({ id_token: idToken });
      },
    );
    expect(cb.status).toBe(302);
    expect(loc(cb)).toContain(`${SIGN_IN_PAGE}?link=1`);
    expect(loc(cb)).toContain("relay=1");
    const linkCookie = cookieOf(cb, /oa_glink=/);
    expect(linkCookie).toBeDefined();

    // Confirm real invited address via emailed code to link Apple relay account.
    const codeReq = await postJson(
      e,
      AUTH.codeRequest,
      { link: true, email: realEmail, turnstileToken: "ok" },
      linkCookie,
    );
    expect(codeReq.status).toBe(202);
    const pendingCookie = cookieOf(codeReq, /oa_code=/);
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
  });
});
