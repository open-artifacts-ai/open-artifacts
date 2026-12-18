import { describe, expect, it } from "vitest";
import {
  buildAuthorizationUrl,
  computeCodeChallenge,
  discoverOAuthMetadata,
  exchangeCodeForToken,
  generateCodeVerifier,
} from "../src/lib/oauth.ts";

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
});
