import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import {
  isAllowedExtensionOrigin,
  validateExtensionRedirectUri,
} from "../src/mcp/extension-oauth.js";
import { login } from "./helpers.js";
import {
  APP,
  callWorker,
  consentPage,
  decide,
  MCP_URL,
  nextIp,
  pkce,
} from "./mcp-helpers.js";

const tag = newId().slice(0, 6).toLowerCase();
const FIREFOX_REDIRECT =
  "https://986578f2403a4b5d6e7f8a9b0c1d2e3f4a5b6c7d.extensions.allizom.org/oauth-callback";
const FIREFOX_ORIGIN = "moz-extension://12345678-1234-4123-8123-123456789abc";

describe("Firefox & Chrome extension OAuth redirect URI validation", () => {
  it("accepts valid Chrome (*.chromiumapp.org) and Firefox (*.extensions.allizom.org) HTTPS redirect URIs", () => {
    const ff = validateExtensionRedirectUri(FIREFOX_REDIRECT);
    expect(ff.ok).toBe(true);
    if (ff.ok) expect(ff.kind).toBe("firefox");

    const chrome = validateExtensionRedirectUri(
      "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/oauth-callback",
    );
    expect(chrome.ok).toBe(true);
    if (chrome.ok) expect(chrome.kind).toBe("chrome");
  });

  it("rejects HTTP, suffix spoofing, nested subdomains, bare domains, userinfo, custom ports, fragments, and path traversal", () => {
    const badUris = [
      "http://986578f2403a4b5d6e7f8a9b0c1d2e3f4a5b6c7d.extensions.allizom.org/oauth-callback",
      "https://evil.extensions.allizom.org.attacker.com/oauth-callback",
      "https://a.b.extensions.allizom.org/oauth-callback",
      "https://extensions.allizom.org/oauth-callback",
      "https://user@id.extensions.allizom.org/oauth-callback",
      "https://user:pass@id.extensions.allizom.org/oauth-callback",
      "https://@id.extensions.allizom.org/oauth-callback",
      "https://:@id.extensions.allizom.org/oauth-callback",
      "https://%69d.extensions.allizom.org/oauth-callback",
      "https://id.extensions.allizom.org./oauth-callback",
      "https://id.extensions.allizom.org:8443/oauth-callback",
      "https://id.extensions.allizom.org/oauth-callback#frag",
      "https://id.extensions.allizom.org/../evil",
      "https://id.extensions.allizom.org/%2e%2e/evil",
      "https://id.extensions.allizom.org/a\\b",
      "https://id.extensions.allizom.org/bad\0path",
      "https://-bad.extensions.allizom.org/oauth-callback",
      "https://a.b.chromiumapp.org/oauth-callback",
      "https://chromiumapp.org/oauth-callback",
      "https://evil.chromiumapp.org.attacker.com/oauth-callback",
      "https://evil.example.com/oauth-callback",
    ];
    for (const uri of badUris) {
      const verdict = validateExtensionRedirectUri(uri);
      expect(verdict.ok, `expected rejection for ${uri}`).toBe(false);
    }
  });

  it("allows valid chrome-extension:// and moz-extension:// origins and rejects malformed ones", () => {
    expect(
      isAllowedExtensionOrigin(
        "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ),
    ).toBe(true);
    expect(isAllowedExtensionOrigin(FIREFOX_ORIGIN)).toBe(true);
    expect(isAllowedExtensionOrigin("moz-extension://not-a-uuid")).toBe(false);
    expect(
      isAllowedExtensionOrigin(
        "moz-extension://12345678-1234-4123-8123-123456789ABC",
      ),
    ).toBe(false);
    expect(isAllowedExtensionOrigin(`${FIREFOX_ORIGIN}/extra`)).toBe(false);
    expect(isAllowedExtensionOrigin("https://evil.example")).toBe(false);
  });
});

describe("Firefox extension OAuth & /mcp integration", () => {
  it("accepts Firefox *.extensions.allizom.org redirect URI through /oauth/register, /oauth/authorize, and /oauth/token", async () => {
    const reg = await callWorker(
      new Request(`${APP}/oauth/register`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": nextIp(),
        },
        body: JSON.stringify({
          client_name: "Open Artifacts Firefox Extension",
          redirect_uris: [FIREFOX_REDIRECT],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        }),
      }),
    );
    expect(reg.status).toBe(201);
    const { client_id: clientId } = (await reg.json()) as {
      client_id: string;
    };

    const user = await login(`ff-oauth-${tag}@x.com`);
    const { verifier, challenge } = await pkce();
    const authUrl = `${APP}/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: FIREFOX_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "ff_state_1",
      resource: `${APP}/mcp`,
    })}`;
    const page = await consentPage(authUrl, user.cookie);
    expect(page.r.status).toBe(200);
    expect(page.csrf).toBeTruthy();

    const approved = await decide([user.cookie, ...page.cookies].join("; "), {
      csrf: page.csrf,
      request: page.request,
      decision: "approve",
    });
    expect(approved.status).toBe(302);
    const location = approved.headers.get("location") ?? "";
    expect(location.startsWith(`${FIREFOX_REDIRECT}?`)).toBe(true);

    const code = new URL(location).searchParams.get("code") ?? "";
    expect(code).toBeTruthy();

    const tokenRes = await callWorker(
      new Request(`${APP}/oauth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": nextIp(),
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          code_verifier: verifier,
          redirect_uri: FIREFOX_REDIRECT,
        }),
      }),
    );
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token?: string };
    expect(tokens.access_token).toBeTruthy();
  });

  it("rejects malformed or spoofed Firefox extension redirect URIs at /oauth/register fail-closed", async () => {
    const evilRedirects = [
      "http://986578f2403a4b5d6e7f8a9b0c1d2e3f4a5b6c7d.extensions.allizom.org/oauth-callback",
      "https://evil.extensions.allizom.org.attacker.com/oauth-callback",
      "https://a.b.extensions.allizom.org/oauth-callback",
      "https://extensions.allizom.org/oauth-callback",
      "https://user@id.extensions.allizom.org/oauth-callback",
      "https://id.extensions.allizom.org:8443/oauth-callback",
      "https://id.extensions.allizom.org/%2e%2e/oauth-callback",
    ];
    for (const badUri of evilRedirects) {
      const r = await callWorker(
        new Request(`${APP}/oauth/register`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": nextIp(),
          },
          body: JSON.stringify({
            client_name: "Evil Extension",
            redirect_uris: [badUri],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
          }),
        }),
      );
      expect(r.status, `expected 400 for ${badUri}`).toBe(400);
    }
  });

  it("allows valid moz-extension://<uuid> Origin on /mcp and rejects malformed moz-extension:// Origin with 403", async () => {
    const u = await login(`ff-origin-${tag}@x.com`);
    const { token } = await createPat(env, u.userId, "ff-ext");

    const allowed = await callWorker(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          origin: FIREFOX_ORIGIN,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(allowed.status).toBe(200);

    const malformed = await callWorker(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          origin: "moz-extension://not-a-valid-uuid",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }),
    );
    expect(malformed.status).toBe(403);
    expect(malformed.headers.get("access-control-allow-origin")).toBeNull();
  });
});
