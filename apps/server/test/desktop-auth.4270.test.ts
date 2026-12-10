// #4270: Server /auth/desktop/* OAuth/PKCE (S256) endpoints for Open Artifacts Desktop,
// gated behind Quonfig flag `desktop.app` (default false in prod).
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DESKTOP_APP_FLAG, newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import worker from "../src/index.js";
import { b64urlEncode } from "../src/util/crypto.js";
import { login } from "./helpers.js";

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
    expect(denyRes.status).toBe(302);
    expect(denyRes.headers.get("location")).toBe(
      `open-artifacts://auth/callback?error=access_denied&state=${encodeURIComponent(p1.state)}`,
    );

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
    const code2 =
      new URL(approve2.headers.get("location") ?? "").searchParams.get(
        "code",
      ) ?? "";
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
});
