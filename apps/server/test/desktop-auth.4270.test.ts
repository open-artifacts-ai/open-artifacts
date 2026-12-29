// #4270: Server /auth/desktop/* OAuth/PKCE (S256) endpoints for Open Artifacts Desktop,
// gated behind Quonfig flag `desktop.app` (default false in prod).
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DESKTOP_APP_FLAG, newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { providerGenerationKey } from "../src/auth/provider-sessions.js";
import {
  revokeSession,
  sessionCookieName,
  signSession,
} from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import worker from "../src/index.js";
import { b64urlEncode, sha256Hex } from "../src/util/crypto.js";
import { cachePlan, clearBilling, fakeBilling, H } from "./billing-helpers.js";
import { fetchAndWait, login } from "./helpers.js";

const APP_ORIGIN = "http://app.localhost";

async function pkcePair() {
  const verifierBytes = crypto.getRandomValues(new Uint8Array(32));
  const codeVerifier = b64urlEncode(verifierBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = b64urlEncode(new Uint8Array(digest));
  const state = b64urlEncode(crypto.getRandomValues(new Uint8Array(24)));
  return { codeVerifier, codeChallenge, state };
}

function withFlag(on: boolean): Env {
  return {
    ...env,
    FLAG_OVERRIDES: on ? `${DESKTOP_APP_FLAG}=true` : "",
  } as Env;
}

async function req(
  path: string,
  init: RequestInit = {},
  customEnv: Env = withFlag(true),
): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${APP_ORIGIN}${path}`, init) as Parameters<
      typeof worker.fetch
    >[0],
    customEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

function extractHiddenInput(html: string, name: string): string {
  const re = new RegExp(`name="${name}"\\s+value="([^"]+)"`, "i");
  const m = re.exec(html);
  if (!m?.[1]) throw new Error(`Missing hidden input ${name}`);
  return m[1];
}

describe("Desktop OAuth/PKCE server endpoints (#4270)", () => {
  it("fails closed with 404 on all /auth/desktop/* routes when Quonfig desktop.app is off", async () => {
    const { codeChallenge, state } = await pkcePair();
    const q = new URLSearchParams({
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      redirect_uri: "http://127.0.0.1:41234/auth/callback",
    });

    const getRes = await req(
      `/auth/desktop/authorize?${q.toString()}`,
      { method: "GET" },
      withFlag(false),
    );
    expect(getRes.status).toBe(404);

    const postAuthRes = await req(
      "/auth/desktop/authorize",
      { method: "POST" },
      withFlag(false),
    );
    expect(postAuthRes.status).toBe(404);

    const tokenRes = await req(
      "/auth/desktop/token",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code&code=abc&code_verifier=xyz&redirect_uri=http://127.0.0.1:41234/auth/callback",
      },
      withFlag(false),
    );
    expect(tokenRes.status).toBe(404);
  });

  it("redirects anonymous callers to /auth/login?next=... and rejects invalid redirect_uri/PKCE params with 400", async () => {
    const { codeChallenge, state } = await pkcePair();
    const validQ = new URLSearchParams({
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      redirect_uri: "http://127.0.0.1:45123/auth/callback",
    });

    const anonRes = await req(`/auth/desktop/authorize?${validQ.toString()}`);
    expect(anonRes.status).toBe(302);
    expect(anonRes.headers.get("cache-control")).toContain("no-store");
    const loc = anonRes.headers.get("location") ?? "";
    expect(loc.startsWith("/auth/login?next=")).toBe(true);
    expect(decodeURIComponent(loc)).toContain("/auth/desktop/authorize");

    // Open-redirect / bad scheme / localhost / plain PKCE / short state all return 400 (never redirect!).
    const badCases = [
      { redirect_uri: "https://evil.example.com/auth/callback" },
      { redirect_uri: "http://localhost:45123/auth/callback" },
      { redirect_uri: "http://127.0.0.1:80/auth/callback" },
      { redirect_uri: "http://127.0.0.1:45123/wrong" },
      { redirect_uri: "open-artifacts://evil/callback" },
      { code_challenge_method: "plain" },
      { code_challenge: "too-short" },
      { state: "short" },
      { response_type: "token" },
    ];
    for (const override of badCases) {
      const q = new URLSearchParams({
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state,
        redirect_uri: "http://127.0.0.1:45123/auth/callback",
        ...override,
      });
      const r = await req(`/auth/desktop/authorize?${q.toString()}`);
      expect(r.status, JSON.stringify(override)).toBe(400);
      expect(r.headers.get("location")).toBeNull();
    }
  });

  it("completes full loopback PKCE S256 consent -> code -> Bearer PAT exchange and authenticates /api/v1/me", async () => {
    const email = `desk-ok-${newId().slice(0, 6).toLowerCase()}@example.com`;
    const { cookie, userId } = await login(email, "member");
    const { codeVerifier, codeChallenge, state } = await pkcePair();
    const redirectUri = "http://127.0.0.1:49200/auth/callback";

    const q = new URLSearchParams({
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      redirect_uri: redirectUri,
    });

    const consentRes = await req(`/auth/desktop/authorize?${q.toString()}`, {
      method: "GET",
      headers: { cookie },
    });
    expect(consentRes.status).toBe(200);
    expect(consentRes.headers.get("cache-control")).toContain("no-store");
    expect(consentRes.headers.get("x-frame-options")).toBe("DENY");
    expect(consentRes.headers.get("cross-origin-opener-policy")).toBe(
      "same-origin",
    );
    expect(consentRes.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await consentRes.text();
    expect(html).toContain("Open Artifacts Desktop");
    expect(html).toContain("127.0.0.1:49200");
    expect(html).toContain('action="/auth/desktop/authorize"');

    const csrf = extractHiddenInput(html, "csrf");
    const requestId = extractHiddenInput(html, "request");

    // Cross-site POST is rejected (403).
    const crossSite = await req("/auth/desktop/authorize", {
      method: "POST",
      headers: {
        cookie,
        "sec-fetch-site": "cross-site",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf,
        request: requestId,
        decision: "approve",
      }).toString(),
    });
    expect(crossSite.status).toBe(403);

    // Approve consent -> 302 to loopback with code + matching state.
    const approveRes = await req("/auth/desktop/authorize", {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf,
        request: requestId,
        decision: "approve",
      }).toString(),
    });
    expect(approveRes.status).toBe(302);
    expect(approveRes.headers.get("cache-control")).toContain("no-store");
    const callbackUrl = new URL(approveRes.headers.get("location") ?? "");
    expect(callbackUrl.origin).toBe("http://127.0.0.1:49200");
    expect(callbackUrl.pathname).toBe("/auth/callback");
    expect(callbackUrl.searchParams.get("state")).toBe(state);
    const code = callbackUrl.searchParams.get("code") ?? "";
    expect(code.length).toBeGreaterThanOrEqual(32);

    // Replaying the same consent form handle fails (403).
    const replayConsent = await req("/auth/desktop/authorize", {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf,
        request: requestId,
        decision: "approve",
      }).toString(),
    });
    expect(replayConsent.status).toBe(403);

    // Exchange code + S256 verifier for real Bearer PAT.
    const tokenRes = await req("/auth/desktop/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.headers.get("cache-control")).toContain("no-store");
    const tokenJson = (await tokenRes.json()) as {
      token_type: string;
      session_token: string;
      access_token: string;
      token_id: string;
    };
    expect(tokenJson.token_type).toBe("Bearer");
    expect(tokenJson.session_token).toBeTruthy();
    expect(tokenJson.access_token).toBe(tokenJson.session_token);
    expect(tokenJson.token_id).toBeTruthy();

    // Replaying the consumed authorization code fails with 400 invalid_grant.
    const replayToken = await req("/auth/desktop/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      }).toString(),
    });
    expect(replayToken.status).toBe(400);
    expect(((await replayToken.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );

    // Returned Bearer token authenticates real /api/v1/me requests.
    const meRes = await req("/api/v1/me", {
      method: "GET",
      headers: { authorization: `Bearer ${tokenJson.session_token}` },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as {
      user: { id: string; email: string };
      auth: { method: string };
    };
    expect(me.user.id).toBe(userId);
    expect(me.user.email).toBe(email);
    expect(me.auth.method).toBe("pat");
  });

  it("supports open-artifacts://auth/callback, deny decision, burns code on wrong verifier/redirect, and blocks PAT/guest callers", async () => {
    const email = `desk-neg-${newId().slice(0, 6).toLowerCase()}@example.com`;
    const { cookie, userId } = await login(email, "member");
    const pat = await createPat(env, userId, "existing-pat");

    // PAT cannot act on interactive consent page (sessionUser returns null).
    const p1 = await pkcePair();
    const deepUri = "open-artifacts://auth/callback";
    const patGet = await req(
      `/auth/desktop/authorize?${new URLSearchParams({
        response_type: "code",
        code_challenge: p1.codeChallenge,
        code_challenge_method: "S256",
        state: p1.state,
        redirect_uri: deepUri,
      }).toString()}`,
      { headers: { authorization: `Bearer ${pat.token}` } },
    );
    expect(patGet.status).toBe(302);
    expect(patGet.headers.get("location")?.startsWith("/auth/login")).toBe(
      true,
    );

    // Guest cannot authorize Desktop token creation (403).
    const guest = await login(
      `desk-guest-${newId().slice(0, 6).toLowerCase()}@example.com`,
      "guest",
    );
    const guestGet = await req(
      `/auth/desktop/authorize?${new URLSearchParams({
        response_type: "code",
        code_challenge: p1.codeChallenge,
        code_challenge_method: "S256",
        state: p1.state,
        redirect_uri: deepUri,
      }).toString()}`,
      { headers: { cookie: guest.cookie } },
    );
    expect(guestGet.status).toBe(403);

    // Deny redirects to open-artifacts://auth/callback?error=access_denied&state=...
    const denyPage = await req(
      `/auth/desktop/authorize?${new URLSearchParams({
        response_type: "code",
        code_challenge: p1.codeChallenge,
        code_challenge_method: "S256",
        state: p1.state,
        redirect_uri: deepUri,
      }).toString()}`,
      { headers: { cookie } },
    );
    expect(denyPage.status).toBe(200);
    const denyHtml = await denyPage.text();
    expect(denyHtml).toContain("open-artifacts://auth/callback");
    const denyRes = await req("/auth/desktop/authorize", {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf: extractHiddenInput(denyHtml, "csrf"),
        request: extractHiddenInput(denyHtml, "request"),
        decision: "deny",
      }).toString(),
    });
    // Desktop custom-scheme handoff renders a hardened 200 completion page with auto-redirect + fallback button.
    expect(denyRes.status).toBe(200);
    expect(denyRes.headers.get("cache-control")).toContain("no-store");
    expect(denyRes.headers.get("x-frame-options")).toBe("DENY");
    expect(denyRes.headers.get("referrer-policy")).toBe("no-referrer");
    const denyCsp = denyRes.headers.get("content-security-policy") ?? "";
    const denyNonce = /script-src 'nonce-([^']+)'/.exec(denyCsp)?.[1] ?? "";
    expect(denyNonce.length).toBeGreaterThanOrEqual(16);
    expect(denyCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    const denyBody = await denyRes.text();
    const expectedDenyUrl = `open-artifacts://auth/callback?error=access_denied&state=${encodeURIComponent(p1.state)}`;
    const denyHref =
      /id="oa-open"[^>]*href="([^"]+)"/
        .exec(denyBody)?.[1]
        ?.replaceAll("&amp;", "&") ?? "";
    expect(denyHref).toBe(expectedDenyUrl);
    expect(denyBody).toContain(">Open Open Artifacts</a>");
    expect(denyBody).toContain(`<script nonce="${denyNonce}">`);
    expect(denyBody).toContain('http-equiv="refresh"');
    expect(denyBody).not.toContain("—");

    // Wrong code_verifier returns 400 invalid_grant AND burns the single-use code.
    const p2 = await pkcePair();
    const get2 = await req(
      `/auth/desktop/authorize?${new URLSearchParams({
        response_type: "code",
        code_challenge: p2.codeChallenge,
        code_challenge_method: "S256",
        state: p2.state,
        redirect_uri: deepUri,
      }).toString()}`,
      { headers: { cookie } },
    );
    const html2 = await get2.text();
    const approve2 = await req("/auth/desktop/authorize", {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf: extractHiddenInput(html2, "csrf"),
        request: extractHiddenInput(html2, "request"),
        decision: "approve",
      }).toString(),
    });
    expect(approve2.status).toBe(200);
    const approve2Csp = approve2.headers.get("content-security-policy") ?? "";
    const approve2Nonce =
      /script-src 'nonce-([^']+)'/.exec(approve2Csp)?.[1] ?? "";
    expect(approve2Nonce.length).toBeGreaterThanOrEqual(16);
    expect(approve2Csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    const approve2Html = await approve2.text();
    expect(approve2Html).toContain("Sign-in complete");
    expect(approve2Html).toContain(">Open Open Artifacts</a>");
    expect(approve2Html).toContain(`<script nonce="${approve2Nonce}">`);
    const approve2Href =
      /id="oa-open"[^>]*href="([^"]+)"/
        .exec(approve2Html)?.[1]
        ?.replaceAll("&amp;", "&") ?? "";
    const code2 = new URL(approve2Href).searchParams.get("code") ?? "";
    expect(code2.length).toBeGreaterThanOrEqual(32);

    const wrongVerifier = await req("/auth/desktop/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code2,
        code_verifier: "x".repeat(43),
        redirect_uri: deepUri,
      }).toString(),
    });
    expect(wrongVerifier.status).toBe(400);
    expect(((await wrongVerifier.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );

    // Retry with the RIGHT verifier STILL fails because the failed attempt burned the code.
    const retryRight = await req("/auth/desktop/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code2,
        code_verifier: p2.codeVerifier,
        redirect_uri: deepUri,
      }).toString(),
    });
    expect(retryRight.status).toBe(400);
    expect(((await retryRight.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );
  });

  it("rejects restricted, suspended, and billing-locked (plan-capped) members across authorize and token exchange", async () => {
    const redirectUri = "http://127.0.0.1:49201/auth/callback";

    const issueCode = async (
      cookie: string,
      doReq: (path: string, init?: RequestInit) => Promise<Response>,
    ) => {
      const p = await pkcePair();
      const q = new URLSearchParams({
        response_type: "code",
        code_challenge: p.codeChallenge,
        code_challenge_method: "S256",
        state: p.state,
        redirect_uri: redirectUri,
      });
      const getRes = await doReq(`/auth/desktop/authorize?${q.toString()}`, {
        method: "GET",
        headers: { cookie },
      });
      expect(getRes.status).toBe(200);
      const html = await getRes.text();
      const approveRes = await doReq("/auth/desktop/authorize", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf: extractHiddenInput(html, "csrf"),
          request: extractHiddenInput(html, "request"),
          decision: "approve",
        }).toString(),
      });
      expect(approveRes.status).toBe(302);
      const code =
        new URL(approveRes.headers.get("location") ?? "").searchParams.get(
          "code",
        ) ?? "";
      expect(code.length).toBeGreaterThanOrEqual(32);
      return { code, codeVerifier: p.codeVerifier, state: p.state };
    };

    // 1. Restricted member: blocked at GET authorize (403) and at POST token (403 access_denied).
    const restricted = await login(
      `desk-restr-${newId().slice(0, 6).toLowerCase()}@example.com`,
      "member",
    );
    const restrictedIssued = await issueCode(restricted.cookie, req);
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(restricted.userId)
      .run();

    const pRestr = await pkcePair();
    const restrGet = await req(
      `/auth/desktop/authorize?${new URLSearchParams({
        response_type: "code",
        code_challenge: pRestr.codeChallenge,
        code_challenge_method: "S256",
        state: pRestr.state,
        redirect_uri: redirectUri,
      }).toString()}`,
      { method: "GET", headers: { cookie: restricted.cookie } },
    );
    expect(restrGet.status).toBe(403);

    const restrToken = await req("/auth/desktop/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: restrictedIssued.code,
        code_verifier: restrictedIssued.codeVerifier,
        redirect_uri: redirectUri,
      }).toString(),
    });
    expect(restrToken.status).toBe(403);
    expect(((await restrToken.json()) as { error: string }).error).toBe(
      "access_denied",
    );

    // 2. Suspended user: redirected to login on GET authorize (302) and blocked at POST token (403).
    const suspended = await login(
      `desk-susp-${newId().slice(0, 6).toLowerCase()}@example.com`,
      "member",
    );
    const suspendedIssued = await issueCode(suspended.cookie, req);
    await env.DB.prepare("update users set status = 'suspended' where id = ?")
      .bind(suspended.userId)
      .run();

    const pSusp = await pkcePair();
    const suspGet = await req(
      `/auth/desktop/authorize?${new URLSearchParams({
        response_type: "code",
        code_challenge: pSusp.codeChallenge,
        code_challenge_method: "S256",
        state: pSusp.state,
        redirect_uri: redirectUri,
      }).toString()}`,
      { method: "GET", headers: { cookie: suspended.cookie } },
    );
    expect(suspGet.status).toBe(302);
    expect(suspGet.headers.get("location")?.startsWith("/auth/login")).toBe(
      true,
    );

    const suspToken = await req("/auth/desktop/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: suspendedIssued.code,
        code_verifier: suspendedIssued.codeVerifier,
        redirect_uri: redirectUri,
      }).toString(),
    });
    expect(suspToken.status).toBe(403);
    expect(((await suspToken.json()) as { error: string }).error).toBe(
      "access_denied",
    );

    // 3. Billing-locked (plan-capped) member: blocked under lapsed & suspended plans on authorize AND token exchange.
    const app = createApp();
    const { props } = fakeBilling();
    const hostedEnv = {
      ...H,
      FLAG_OVERRIDES: `${DESKTOP_APP_FLAG}=true`,
    } as Env;
    const hostedReq = (path: string, init: RequestInit = {}) =>
      fetchAndWait(
        app,
        new Request(`${APP_ORIGIN}${path}`, init),
        hostedEnv,
        props,
      );

    await login(
      `desk-owner-${newId().slice(0, 6).toLowerCase()}@example.com`,
      "owner",
    );
    const member = await login(
      `desk-plan-${newId().slice(0, 6).toLowerCase()}@example.com`,
      "member",
    );

    try {
      await clearBilling();
      await cachePlan(
        {
          tier: "team",
          status: "lapsed",
          trialEndsAt: 1,
          graceUntil: null,
          version: 3,
        },
        Date.now(),
        hostedEnv,
      );

      const pLapsed = await pkcePair();
      const lapsedGet = await hostedReq(
        `/auth/desktop/authorize?${new URLSearchParams({
          response_type: "code",
          code_challenge: pLapsed.codeChallenge,
          code_challenge_method: "S256",
          state: pLapsed.state,
          redirect_uri: redirectUri,
        }).toString()}`,
        { method: "GET", headers: { cookie: member.cookie } },
      );
      expect(lapsedGet.status).toBe(403);

      await cachePlan(
        {
          tier: "team",
          status: "suspended",
          trialEndsAt: 1,
          graceUntil: null,
          version: 4,
        },
        Date.now(),
        hostedEnv,
      );

      const pPlanSusp = await pkcePair();
      const planSuspGet = await hostedReq(
        `/auth/desktop/authorize?${new URLSearchParams({
          response_type: "code",
          code_challenge: pPlanSusp.codeChallenge,
          code_challenge_method: "S256",
          state: pPlanSusp.state,
          redirect_uri: redirectUri,
        }).toString()}`,
        { method: "GET", headers: { cookie: member.cookie } },
      );
      expect(planSuspGet.status).toBe(403);

      // Issue a valid code while active, then lapse the plan before token exchange -> 403 access_denied.
      await cachePlan(
        {
          tier: "business",
          status: "active",
          trialEndsAt: null,
          graceUntil: null,
          version: 5,
        },
        Date.now(),
        hostedEnv,
      );
      const issuedWhileActive = await issueCode(member.cookie, hostedReq);

      await cachePlan(
        {
          tier: "team",
          status: "lapsed",
          trialEndsAt: 1,
          graceUntil: null,
          version: 6,
        },
        Date.now(),
        hostedEnv,
      );

      const lapsedToken = await hostedReq("/auth/desktop/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: issuedWhileActive.code,
          code_verifier: issuedWhileActive.codeVerifier,
          redirect_uri: redirectUri,
        }).toString(),
      });
      expect(lapsedToken.status).toBe(403);
      expect(((await lapsedToken.json()) as { error: string }).error).toBe(
        "access_denied",
      );

      const mintedCount = await env.DB.prepare(
        "select count(*) as n from tokens where user_id = ?",
      )
        .bind(member.userId)
        .first<{ n: number }>();
      expect(mintedCount?.n ?? 0).toBe(0);
    } finally {
      await clearBilling();
    }
  });

  it("mints an interactive web session cookie on POST /auth/desktop/token for interactive browser sessions (dev & prod)", async () => {
    const email = `desk-cookie-${newId().slice(0, 6).toLowerCase()}@example.com`;
    const { userId } = await login(email, "member");
    const epochRow = await env.DB.prepare(
      "select session_epoch as e from users where id = ?",
    )
      .bind(userId)
      .first<{ e: number }>();
    const googleSession = await signSession(env, userId, Date.now(), {
      provider: "google",
      epoch: epochRow?.e ?? 0,
      hd: "example.com",
    });

    const redirectUri = "http://127.0.0.1:49210/auth/callback";

    const runInteractiveExchange = async (customEnv: Env) => {
      const cookieName = sessionCookieName(customEnv);
      const browserCookie = `${cookieName}=${googleSession}`;
      const { codeVerifier, codeChallenge, state } = await pkcePair();
      const q = new URLSearchParams({
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state,
        redirect_uri: redirectUri,
      });

      const getRes = await req(
        `/auth/desktop/authorize?${q.toString()}`,
        { method: "GET", headers: { cookie: browserCookie } },
        customEnv,
      );
      expect(getRes.status).toBe(200);
      const html = await getRes.text();

      const approveRes = await req(
        "/auth/desktop/authorize",
        {
          method: "POST",
          headers: {
            cookie: browserCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            csrf: extractHiddenInput(html, "csrf"),
            request: extractHiddenInput(html, "request"),
            decision: "approve",
          }).toString(),
        },
        customEnv,
      );
      expect(approveRes.status).toBe(302);
      const code =
        new URL(approveRes.headers.get("location") ?? "").searchParams.get(
          "code",
        ) ?? "";
      expect(code.length).toBeGreaterThanOrEqual(32);

      return req(
        "/auth/desktop/token",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            code_verifier: codeVerifier,
            redirect_uri: redirectUri,
          }).toString(),
        },
        customEnv,
      );
    };

    // Dev environment: emits oa_session cookie and authenticates /api/v1/me as method="google".
    const devEnv = withFlag(true);
    const devRes = await runInteractiveExchange(devEnv);
    expect(devRes.status).toBe(200);
    const devSetCookie = devRes.headers.get("set-cookie");
    expect(devSetCookie).toBeTruthy();
    expect(devSetCookie).toMatch(/^oa_session=[^;]+;/);
    expect(devSetCookie).toContain("HttpOnly");
    expect(devSetCookie).toContain("SameSite=Lax");
    expect(devSetCookie).toContain("Path=/");
    expect(devSetCookie).not.toMatch(/;\s*Domain=/i);

    const devCookiePair = devSetCookie?.split(";")[0] ?? "";
    const meWithCookie = await req(
      "/api/v1/me",
      { method: "GET", headers: { cookie: devCookiePair } },
      devEnv,
    );
    expect(meWithCookie.status).toBe(200);
    const meBody = (await meWithCookie.json()) as {
      user: { id: string; email: string };
      auth: { method: string };
    };
    expect(meBody.user.id).toBe(userId);
    expect(meBody.user.email).toBe(email);
    expect(meBody.auth.method).toBe("google");

    // Production environment: emits __Host-oa_session with Secure + HttpOnly + Path=/ and no Domain.
    const prodEnv: Env = {
      ...withFlag(true),
      ENVIRONMENT: "production",
    };
    const prodRes = await runInteractiveExchange(prodEnv);
    expect(prodRes.status).toBe(200);
    const prodSetCookie = prodRes.headers.get("set-cookie");
    expect(prodSetCookie).toBeTruthy();
    expect(prodSetCookie).toMatch(/^__Host-oa_session=[^;]+;/);
    expect(prodSetCookie).toContain("HttpOnly");
    expect(prodSetCookie).toContain("Secure");
    expect(prodSetCookie).toContain("SameSite=Lax");
    expect(prodSetCookie).toContain("Path=/");
    expect(prodSetCookie).not.toMatch(/;\s*Domain=/i);

    const prodCookiePair = prodSetCookie?.split(";")[0] ?? "";
    const prodMe = await req(
      "/api/v1/me",
      { method: "GET", headers: { cookie: prodCookiePair } },
      prodEnv,
    );
    expect(prodMe.status).toBe(200);
    expect(
      ((await prodMe.json()) as { auth: { method: string } }).auth.method,
    ).toBe("google");
  });

  it("fails closed on null, malformed, or non-interactive session_meta (returns PAT without Set-Cookie)", async () => {
    const email = `desk-meta-${newId().slice(0, 6).toLowerCase()}@example.com`;
    const { userId } = await login(email, "member");
    const redirectUri = "http://127.0.0.1:49211/auth/callback";

    const cases: Array<{ label: string; meta: string | null; env: Env }> = [
      { label: "null (rolling deploy)", meta: null, env: withFlag(true) },
      {
        label: "non-interactive pat",
        meta: JSON.stringify({ p: "pat" }),
        env: withFlag(true),
      },
      { label: "malformed json", meta: "{not-json", env: withFlag(true) },
      {
        label: "dev provider in prod",
        meta: JSON.stringify({ p: "dev", e: 0, s: "sid_1" }),
        env: { ...withFlag(true), ENVIRONMENT: "production" } as Env,
      },
      {
        label: "missing epoch e",
        meta: JSON.stringify({ p: "google", s: "sid_missing_e" }),
        env: withFlag(true),
      },
      {
        label: "missing session sid s",
        meta: JSON.stringify({ p: "google", e: 0 }),
        env: withFlag(true),
      },
    ];

    for (const tc of cases) {
      const { codeVerifier, codeChallenge, state } = await pkcePair();
      const rawCode = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
      const codeHash = await sha256Hex(rawCode);
      const now = Date.now();
      await env.DB.prepare(
        `insert into desktop_auth_codes
          (token_hash, kind, user_id, redirect_uri, code_challenge, state, created_at, expires_at, session_meta)
         values (?1, 'code', ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      )
        .bind(
          codeHash,
          userId,
          redirectUri,
          codeChallenge,
          state,
          now,
          now + 120_000,
          tc.meta,
        )
        .run();

      const res = await req(
        "/auth/desktop/token",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: rawCode,
            code_verifier: codeVerifier,
            redirect_uri: redirectUri,
          }).toString(),
        },
        tc.env,
      );
      expect(res.status, tc.label).toBe(200);
      expect(res.headers.get("set-cookie"), tc.label).toBeNull();
      const body = (await res.json()) as { session_token: string };
      expect(body.session_token, tc.label).toBeTruthy();
    }
  });

  it("refuses to mint a web session cookie if session_epoch bumps or the approving browser session is revoked before token exchange", async () => {
    const email = `desk-rev-${newId().slice(0, 6).toLowerCase()}@example.com`;
    const { userId } = await login(email, "member");
    const redirectUri = "http://127.0.0.1:49212/auth/callback";
    const devEnv = withFlag(true);

    const approveWithGoogleCookie = async () => {
      const epochRow = await env.DB.prepare(
        "select session_epoch as e from users where id = ?",
      )
        .bind(userId)
        .first<{ e: number }>();
      const rawCookieValue = await signSession(env, userId, Date.now(), {
        provider: "google",
        epoch: epochRow?.e ?? 0,
      });
      const browserCookie = `${sessionCookieName(devEnv)}=${rawCookieValue}`;
      const { codeVerifier, codeChallenge, state } = await pkcePair();
      const q = new URLSearchParams({
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state,
        redirect_uri: redirectUri,
      });
      const getRes = await req(
        `/auth/desktop/authorize?${q.toString()}`,
        { method: "GET", headers: { cookie: browserCookie } },
        devEnv,
      );
      expect(getRes.status).toBe(200);
      const html = await getRes.text();
      const approveRes = await req(
        "/auth/desktop/authorize",
        {
          method: "POST",
          headers: {
            cookie: browserCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            csrf: extractHiddenInput(html, "csrf"),
            request: extractHiddenInput(html, "request"),
            decision: "approve",
          }).toString(),
        },
        devEnv,
      );
      expect(approveRes.status).toBe(302);
      const code =
        new URL(approveRes.headers.get("location") ?? "").searchParams.get(
          "code",
        ) ?? "";
      return { code, codeVerifier, rawCookieValue };
    };

    // Case 1: Approving browser session is revoked (logged out) before token exchange.
    const flowRevoked = await approveWithGoogleCookie();
    await revokeSession(devEnv, flowRevoked.rawCookieValue);
    const revokedRes = await req(
      "/auth/desktop/token",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: flowRevoked.code,
          code_verifier: flowRevoked.codeVerifier,
          redirect_uri: redirectUri,
        }).toString(),
      },
      devEnv,
    );
    expect(revokedRes.status).toBe(200);
    expect(revokedRes.headers.get("set-cookie")).toBeNull();
    expect(
      ((await revokedRes.json()) as { session_token: string }).session_token,
    ).toBeTruthy();

    // Case 2: users.session_epoch bumps before token exchange.
    const flowEpoch = await approveWithGoogleCookie();
    await env.DB.prepare(
      "update users set session_epoch = session_epoch + 1 where id = ?",
    )
      .bind(userId)
      .run();
    const epochRes = await req(
      "/auth/desktop/token",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: flowEpoch.code,
          code_verifier: flowEpoch.codeVerifier,
          redirect_uri: redirectUri,
        }).toString(),
      },
      devEnv,
    );
    expect(epochRes.status).toBe(200);
    expect(epochRes.headers.get("set-cookie")).toBeNull();
    expect(
      ((await epochRes.json()) as { session_token: string }).session_token,
    ).toBeTruthy();
  });

  it("fails closed when a link-only provider (github) rotates generation or is disabled, and blocks Authorization header on POST authorize", async () => {
    const email = `desk-gh-${newId().slice(0, 6).toLowerCase()}@example.com`;
    const { userId } = await login(email, "member");
    const redirectUri = "http://127.0.0.1:49213/auth/callback";
    const ghKey = providerGenerationKey("github");
    const ghEnv: Env = {
      ...withFlag(true),
      AUTH_PROVIDERS: "google,github",
      GITHUB_CLIENT_ID: "gh_client_test",
      GITHUB_CLIENT_SECRET: "gh_secret_test",
    };

    try {
      const approveWithGithub = async (gen: string) => {
        await env.DB.prepare(
          "insert into settings (key, value) values (?1, ?2) on conflict(key) do update set value = excluded.value",
        )
          .bind(ghKey, gen)
          .run();
        const epochRow = await env.DB.prepare(
          "select session_epoch as e from users where id = ?",
        )
          .bind(userId)
          .first<{ e: number }>();
        const ghSession = await signSession(ghEnv, userId, Date.now(), {
          provider: "github",
          epoch: epochRow?.e ?? 0,
          linkGeneration: gen,
        });
        const cookie = `${sessionCookieName(ghEnv)}=${ghSession}`;
        const { codeVerifier, codeChallenge, state } = await pkcePair();
        const q = new URLSearchParams({
          response_type: "code",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
          state,
          redirect_uri: redirectUri,
        });
        const getRes = await req(
          `/auth/desktop/authorize?${q.toString()}`,
          { method: "GET", headers: { cookie } },
          ghEnv,
        );
        expect(getRes.status).toBe(200);
        const html = await getRes.text();
        const approveRes = await req(
          "/auth/desktop/authorize",
          {
            method: "POST",
            headers: {
              cookie,
              "content-type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              csrf: extractHiddenInput(html, "csrf"),
              request: extractHiddenInput(html, "request"),
              decision: "approve",
            }).toString(),
          },
          ghEnv,
        );
        expect(approveRes.status).toBe(302);
        const code =
          new URL(approveRes.headers.get("location") ?? "").searchParams.get(
            "code",
          ) ?? "";
        return { code, codeVerifier, cookie, html };
      };

      // Case 1: GitHub generation rotated between authorize and token exchange -> PAT without Set-Cookie.
      const flowRotated = await approveWithGithub("gen-1");
      await env.DB.prepare("update settings set value = ?2 where key = ?1")
        .bind(ghKey, "gen-2")
        .run();
      const rotatedRes = await req(
        "/auth/desktop/token",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: flowRotated.code,
            code_verifier: flowRotated.codeVerifier,
            redirect_uri: redirectUri,
          }).toString(),
        },
        ghEnv,
      );
      expect(rotatedRes.status).toBe(200);
      expect(rotatedRes.headers.get("set-cookie")).toBeNull();
      expect(
        ((await rotatedRes.json()) as { session_token: string }).session_token,
      ).toBeTruthy();

      // Case 2: GitHub provider disabled before token exchange -> PAT without Set-Cookie.
      const flowDisabled = await approveWithGithub("gen-3");
      await env.DB.prepare("update settings set value = '' where key = ?1")
        .bind(ghKey)
        .run();
      const disabledRes = await req(
        "/auth/desktop/token",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: flowDisabled.code,
            code_verifier: flowDisabled.codeVerifier,
            redirect_uri: redirectUri,
          }).toString(),
        },
        ghEnv,
      );
      expect(disabledRes.status).toBe(200);
      expect(disabledRes.headers.get("set-cookie")).toBeNull();
      expect(
        ((await disabledRes.json()) as { session_token: string }).session_token,
      ).toBeTruthy();

      // Case 3: POST /auth/desktop/authorize sent with an Authorization header (even alongside a valid cookie) fails closed.
      const pat = await createPat(env, userId, "authz-header-pat");
      const { cookie: normalCookie } = await login(
        `desk-hdr-${newId().slice(0, 6).toLowerCase()}@example.com`,
        "member",
      );
      const { codeChallenge, state } = await pkcePair();
      const q3 = new URLSearchParams({
        response_type: "code",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state,
        redirect_uri: redirectUri,
      });
      const get3 = await req(`/auth/desktop/authorize?${q3.toString()}`, {
        method: "GET",
        headers: { cookie: normalCookie },
      });
      expect(get3.status).toBe(200);
      const html3 = await get3.text();
      const postWithBearer = await req("/auth/desktop/authorize", {
        method: "POST",
        headers: {
          cookie: normalCookie,
          authorization: `Bearer ${pat.token}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf: extractHiddenInput(html3, "csrf"),
          request: extractHiddenInput(html3, "request"),
          decision: "approve",
        }).toString(),
      });
      expect(postWithBearer.status).toBe(401);
    } finally {
      await env.DB.prepare("delete from settings where key = ?1")
        .bind(ghKey)
        .run();
    }
  });
});
