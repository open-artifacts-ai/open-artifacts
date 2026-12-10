import { createAuthHandoff } from "@oa/desktop-core";
import { describe, expect, it } from "vitest";
import {
  handleDeepLinkCallback,
  startLoopbackOAuthSession,
} from "../src/main/oauth-loopback.ts";

describe("system-browser OAuth loopback server & deep-link callback", () => {
  it("binds ephemeral 127.0.0.1 callback server, ignores Host spoofing, enforces headers, and completes once", async () => {
    const session = await startLoopbackOAuthSession({
      instanceOrigin: "https://artifacts.leourbina.com",
    });
    try {
      expect(session.redirectUri).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/,
      );
      expect(session.authorizeUrl).toContain(
        "https://artifacts.leourbina.com/auth/desktop/authorize",
      );

      const base = new URL(session.redirectUri);

      // Non-GET rejected with 405 without settling session.
      const postRes = await fetch(session.redirectUri, { method: "POST" });
      expect(postRes.status).toBe(405);

      // Unknown path rejected with 404 without settling session.
      const notFoundRes = await fetch(`http://127.0.0.1:${base.port}/other`);
      expect(notFoundRes.status).toBe(404);

      // Valid callback completes session, returns static hardened HTML with zero query reflection.
      const callbackUrl = `${session.redirectUri}?code=oa_code_xyz&state=${encodeURIComponent(session.state)}`;
      const okRes = await fetch(callbackUrl, {
        headers: { Host: "evil.example.com" },
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("cache-control")).toContain("no-store");
      expect(okRes.headers.get("x-frame-options")).toBe("DENY");
      expect(okRes.headers.get("content-security-policy")).toContain(
        "default-src 'none'",
      );
      const html = await okRes.text();
      expect(html).not.toContain("oa_code_xyz");
      expect(html).not.toContain(session.state);

      const result = await session.waitForCallback();
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.code).toBe("oa_code_xyz");
        expect(result.codeVerifier.length).toBeGreaterThanOrEqual(32);
      }
    } finally {
      await session.cancel();
    }
  });

  it("supports AbortSignal/cancel and handles custom-scheme deep links cleanly", async () => {
    const ac = new AbortController();
    const session = await startLoopbackOAuthSession({
      instanceOrigin: "https://artifacts.leourbina.com",
      signal: ac.signal,
    });
    ac.abort();
    const cancelled = await session.waitForCallback();
    expect(cancelled).toEqual({ ok: false, reason: "cancelled" });

    const handoff = createAuthHandoff({
      instanceOrigin: "https://artifacts.leourbina.com",
      redirectUri: "open-artifacts://auth/callback",
    });
    const ok = handleDeepLinkCallback(
      handoff,
      `open-artifacts://auth/callback?code=deep_code_1&state=${handoff.state}`,
    );
    expect(ok).toEqual({
      ok: true,
      code: "deep_code_1",
      codeVerifier: handoff.codeVerifier,
    });
    // Replay fails closed.
    expect(
      handleDeepLinkCallback(
        handoff,
        `open-artifacts://auth/callback?code=deep_code_1&state=${handoff.state}`,
      ),
    ).toEqual({ ok: false, reason: "replayed" });
  });
});
