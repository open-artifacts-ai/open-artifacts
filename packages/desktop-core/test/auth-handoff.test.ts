import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  completeAuthCallback,
  createAuthHandoff,
} from "../src/auth-handoff.ts";

describe("system-browser OAuth/PKCE handoff", () => {
  it("generates valid S256 PKCE handoff and blocks replays even across cloned handoff objects", () => {
    let now = 1_700_000_000_000;
    const handoff = createAuthHandoff({
      instanceOrigin: "https://artifacts.leourbina.com",
      redirectUri: "open-artifacts://auth/callback",
      now: () => now,
    });

    const authUrl = new URL(handoff.authorizeUrl);
    expect(authUrl.origin).toBe("https://artifacts.leourbina.com");
    expect(authUrl.pathname).toBe("/auth/desktop/authorize");
    expect(authUrl.searchParams.get("response_type")).toBe("code");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("redirect_uri")).toBe(
      "open-artifacts://auth/callback",
    );
    expect(authUrl.searchParams.get("state")).toBe(handoff.state);

    const expectedChallenge = createHash("sha256")
      .update(handoff.codeVerifier)
      .digest("base64url");
    expect(authUrl.searchParams.get("code_challenge")).toBe(expectedChallenge);

    now += 10_000;
    const result = completeAuthCallback(
      handoff,
      `open-artifacts://auth/callback?code=auth_code_12345&state=${handoff.state}`,
      () => now,
    );
    expect(result).toEqual({
      ok: true,
      code: "auth_code_12345",
      codeVerifier: handoff.codeVerifier,
    });

    // Replay of the same callback must be rejected.
    expect(
      completeAuthCallback(
        handoff,
        `open-artifacts://auth/callback?code=auth_code_12345&state=${handoff.state}`,
        () => now,
      ),
    ).toEqual({ ok: false, reason: "replayed" });

    // Shallow clone `{ ...handoff }` must ALSO be rejected (value-based state tracking).
    const cloned = { ...handoff };
    expect(
      completeAuthCallback(
        cloned,
        `open-artifacts://auth/callback?code=auth_code_12345&state=${cloned.state}`,
        () => now,
      ),
    ).toEqual({ ok: false, reason: "replayed" });
  });

  it("supports ephemeral loopback redirect URIs and rejects unsafe redirect URIs", () => {
    const loopback = createAuthHandoff({
      instanceOrigin: "https://artifacts.leourbina.com",
      redirectUri: "http://127.0.0.1:43123/auth/callback",
      now: () => 1_000,
    });
    expect(
      completeAuthCallback(
        loopback,
        `http://127.0.0.1:43123/auth/callback?code=abc123&state=${loopback.state}`,
        () => 2_000,
      ),
    ).toMatchObject({ ok: true, code: "abc123" });

    for (const badRedirect of [
      "https://evil.com/auth/callback",
      "http://example.com:43123/auth/callback",
      "http://127.0.0.1:80/auth/callback",
      "http://127.0.0.1:43123/wrong/path",
      "open-artifacts://wrong/path",
      "open-artifacts://auth:9999/callback",
      "open-artifacts://auth/callback?extra=1",
      "javascript:alert(1)",
    ]) {
      expect(() =>
        createAuthHandoff({
          instanceOrigin: "https://artifacts.leourbina.com",
          redirectUri: badRedirect,
        }),
      ).toThrow();
    }

    // Short RNG output must be rejected.
    expect(() =>
      createAuthHandoff({
        instanceOrigin: "https://artifacts.leourbina.com",
        redirectUri: "open-artifacts://auth/callback",
        randomBytes: () => new Uint8Array(4),
      }),
    ).toThrow();
  });

  it("rejects expired handoffs, mismatched state, wrong callback URI, denial errors, and burns state on bad code", () => {
    const start = 5_000_000;
    const expired = createAuthHandoff({
      instanceOrigin: "https://artifacts.leourbina.com",
      redirectUri: "open-artifacts://auth/callback",
      now: () => start,
      ttlMs: 60_000,
    });
    expect(
      completeAuthCallback(
        expired,
        `open-artifacts://auth/callback?code=ok_code&state=${expired.state}`,
        () => start + 60_001,
      ),
    ).toEqual({ ok: false, reason: "expired" });

    const mismatch = createAuthHandoff({
      instanceOrigin: "https://artifacts.leourbina.com",
      redirectUri: "open-artifacts://auth/callback",
      now: () => start,
    });
    expect(
      completeAuthCallback(
        mismatch,
        "open-artifacts://auth/callback?code=ok_code&state=wrong_state_value",
        () => start + 1_000,
      ),
    ).toEqual({ ok: false, reason: "state_mismatch" });

    const wrongUri = createAuthHandoff({
      instanceOrigin: "https://artifacts.leourbina.com",
      redirectUri: "open-artifacts://auth/callback",
      now: () => start,
    });
    expect(
      completeAuthCallback(
        wrongUri,
        `https://evil.com/auth/callback?code=ok_code&state=${wrongUri.state}`,
        () => start + 1_000,
      ),
    ).toEqual({ ok: false, reason: "invalid_callback" });

    const denied = createAuthHandoff({
      instanceOrigin: "https://artifacts.leourbina.com",
      redirectUri: "open-artifacts://auth/callback",
      now: () => start,
    });
    expect(
      completeAuthCallback(
        denied,
        `open-artifacts://auth/callback?error=access_denied&state=${denied.state}`,
        () => start + 1_000,
      ),
    ).toEqual({ ok: false, reason: "denied", error: "access_denied" });

    // Unbounded / injected error strings normalize to "unknown_error".
    const injectedErr = createAuthHandoff({
      instanceOrigin: "https://artifacts.leourbina.com",
      redirectUri: "open-artifacts://auth/callback",
      now: () => start,
    });
    expect(
      completeAuthCallback(
        injectedErr,
        `open-artifacts://auth/callback?error=${encodeURIComponent("<script>alert(1)</script>")}&state=${injectedErr.state}`,
        () => start + 1_000,
      ),
    ).toEqual({ ok: false, reason: "denied", error: "unknown_error" });

    // Handoff object is frozen.
    const replayGuard = createAuthHandoff({
      instanceOrigin: "https://artifacts.leourbina.com",
      redirectUri: "open-artifacts://auth/callback",
      now: () => start,
    });
    expect(Object.isFrozen(replayGuard)).toBe(true);
    expect(() => {
      (replayGuard as unknown as Record<string, unknown>).consumed = false;
    }).toThrow(TypeError);

    // Matching state with bad code burns state immediately so subsequent callback fails as replayed.
    const badCode = createAuthHandoff({
      instanceOrigin: "https://artifacts.leourbina.com",
      redirectUri: "open-artifacts://auth/callback",
      now: () => start,
    });
    expect(
      completeAuthCallback(
        badCode,
        `open-artifacts://auth/callback?code=bad%0Acode&state=${badCode.state}`,
        () => start + 1_000,
      ),
    ).toEqual({ ok: false, reason: "invalid_code" });
    expect(
      completeAuthCallback(
        badCode,
        `open-artifacts://auth/callback?code=valid_code_later&state=${badCode.state}`,
        () => start + 2_000,
      ),
    ).toEqual({ ok: false, reason: "replayed" });
  });
});
