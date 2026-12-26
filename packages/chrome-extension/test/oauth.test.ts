import { describe, expect, it } from "vitest";
import {
  buildAuthorizationUrl,
  computeCodeChallenge,
  discoverOAuthMetadata,
  exchangeCodeForToken,
  generateCodeVerifier,
  signInWithOAuth,
  validateExtensionRedirectUri,
} from "../src/lib/oauth.ts";
import type { StorageLike } from "../src/lib/storage.ts";

describe("OAuth 2.1 + PKCE", () => {
  it("generates URL-safe PKCE code_verifier and deterministic S256 code_challenge", async () => {
    const verifier = generateCodeVerifier();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    const challenge1 = await computeCodeChallenge(verifier);
    const challenge2 = await computeCodeChallenge(verifier);
    expect(challenge1).toBe(challenge2);
    expect(challenge1).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge1).not.toBe(verifier);
  });

  it("builds authorization URL with publish scope and S256 PKCE parameters", () => {
    const url = new URL(
      buildAuthorizationUrl({
        authorizationEndpoint: "https://oa.example.com/oauth/authorize",
        clientId: "client_123",
        redirectUri: "https://abcdef.chromiumapp.org/oauth-callback",
        codeChallenge: "challenge_xyz",
        state: "state_abc",
      }),
    );

    expect(url.origin + url.pathname).toBe(
      "https://oa.example.com/oauth/authorize",
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("client_123");
    expect(url.searchParams.get("code_challenge")).toBe("challenge_xyz");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe("publish");
    expect(url.searchParams.get("state")).toBe("state_abc");
  });

  it("ignores cross-origin metadata endpoints and falls back to same-origin /oauth/*", async () => {
    const meta = await discoverOAuthMetadata(
      "https://oa.example.com",
      async () =>
        new Response(
          JSON.stringify({
            authorization_endpoint: "https://evil.example.com/oauth/authorize",
            token_endpoint: "https://oa.example.com/oauth/custom-token",
            registration_endpoint: "https://evil.example.com/oauth/register",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    expect(meta.authorizationEndpoint).toBe(
      "https://oa.example.com/oauth/authorize",
    );
    expect(meta.tokenEndpoint).toBe(
      "https://oa.example.com/oauth/custom-token",
    );
    expect(meta.registrationEndpoint).toBe(
      "https://oa.example.com/oauth/register",
    );
  });

  it("exchanges authorization code + code_verifier for token and refuses cross-origin token endpoints", async () => {
    await expect(
      exchangeCodeForToken({
        instanceUrl: "https://oa.example.com",
        tokenEndpoint: "https://evil.example.com/oauth/token",
        clientId: "client_1",
        code: "code_1",
        redirectUri: "https://ext.chromiumapp.org/oauth-callback",
        codeVerifier: "verifier_1",
      }),
    ).rejects.toThrow(/origin/i);

    const auth = await exchangeCodeForToken({
      instanceUrl: "https://oa.example.com",
      tokenEndpoint: "https://oa.example.com/oauth/token",
      clientId: "client_1",
      code: "code_1",
      redirectUri: "https://ext.chromiumapp.org/oauth-callback",
      codeVerifier: "verifier_1",
      fetchFn: async (_url, init) => {
        expect(init?.redirect).toBe("manual");
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("grant_type")).toBe("authorization_code");
        expect(body.get("code_verifier")).toBe("verifier_1");
        return new Response(
          JSON.stringify({
            access_token: "oa_tok_abc",
            refresh_token: "oa_ref_xyz",
            expires_in: 3600,
            scope: "publish",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    expect(auth.kind).toBe("oauth");
    expect(auth.accessToken).toBe("oa_tok_abc");
    expect(auth.refreshToken).toBe("oa_ref_xyz");
    expect(auth.scope).toBe("publish");

    // Refuses 3xx redirects on token exchange
    await expect(
      exchangeCodeForToken({
        instanceUrl: "https://oa.example.com",
        tokenEndpoint: "https://oa.example.com/oauth/token",
        clientId: "client_1",
        code: "code_1",
        redirectUri: "https://ext.chromiumapp.org/oauth-callback",
        codeVerifier: "verifier_1",
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { Location: "https://evil.example.com" },
          }),
      }),
    ).rejects.toThrow(/redirect/i);
  });

  it("validates Chrome (*.chromiumapp.org) and Firefox (*.extensions.allizom.org) redirect URIs and rejects spoofed or unsafe URIs", () => {
    expect(
      validateExtensionRedirectUri(
        "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/oauth-callback",
      ),
    ).toBe(
      "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/oauth-callback",
    );
    expect(
      validateExtensionRedirectUri(
        "https://986578f2403a4b5d6e7f8a9b0c1d2e3f4a5b6c7d.extensions.allizom.org/oauth-callback",
      ),
    ).toBe(
      "https://986578f2403a4b5d6e7f8a9b0c1d2e3f4a5b6c7d.extensions.allizom.org/oauth-callback",
    );

    const invalidUris = [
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
      "https://-invalid.extensions.allizom.org/oauth-callback",
      "https://evil.example.com/oauth-callback",
    ];
    for (const uri of invalidUris) {
      expect(
        () => validateExtensionRedirectUri(uri),
        `expected rejection for ${uri}`,
      ).toThrow();
    }
  });

  it("completes full Firefox OAuth 2.1 + PKCE sign-in via browser.identity (*.extensions.allizom.org) and rejects mismatched callback origins", async () => {
    const store = new Map<string, unknown>();
    const storage: StorageLike = {
      async get(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) if (store.has(k)) out[k] = store.get(k);
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) store.set(k, v);
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) store.delete(k);
      },
    };

    const firefoxRedirect =
      "https://986578f2403a4b5d6e7f8a9b0c1d2e3f4a5b6c7d.extensions.allizom.org/oauth-callback";
    let registeredRedirects: string[] = [];

    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return new Response(
          JSON.stringify({
            authorization_endpoint: "https://oa.example.com/oauth/authorize",
            token_endpoint: "https://oa.example.com/oauth/token",
            registration_endpoint: "https://oa.example.com/oauth/register",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/oauth/register")) {
        const payload = JSON.parse(String(init?.body)) as {
          redirect_uris: string[];
        };
        registeredRedirects = payload.redirect_uris;
        return new Response(JSON.stringify({ client_id: "ff_client_1" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/oauth/token")) {
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("redirect_uri")).toBe(firefoxRedirect);
        expect(body.get("client_id")).toBe("ff_client_1");
        expect(body.get("code")).toBe("ff_code_123");
        return new Response(
          JSON.stringify({
            access_token: "oa_ff_access",
            refresh_token: "oa_ff_refresh",
            expires_in: 3600,
            scope: "publish",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const auth = await signInWithOAuth(
      "https://oa.example.com",
      storage,
      fetchFn,
      {
        getRedirectURL: () => firefoxRedirect,
        launchWebAuthFlow: async ({ url }) => {
          const authUrl = new URL(url);
          expect(authUrl.searchParams.get("redirect_uri")).toBe(
            firefoxRedirect,
          );
          const state = authUrl.searchParams.get("state") ?? "";
          return `${firefoxRedirect}?code=ff_code_123&state=${encodeURIComponent(state)}`;
        },
      },
    );

    expect(registeredRedirects).toEqual([firefoxRedirect]);
    expect(auth.accessToken).toBe("oa_ff_access");
    expect(auth.refreshToken).toBe("oa_ff_refresh");

    // Rejects callback URL on mismatched origin
    await expect(
      signInWithOAuth("https://oa.example.com", storage, fetchFn, {
        getRedirectURL: () => firefoxRedirect,
        launchWebAuthFlow: async ({ url }) => {
          const state = new URL(url).searchParams.get("state") ?? "";
          return `https://evil.extensions.allizom.org/oauth-callback?code=x&state=${encodeURIComponent(state)}`;
        },
      }),
    ).rejects.toThrow(/did not match expected redirect URI/i);
  });
});
