import { createHash } from "node:crypto";
import { createAuthHandoff, DESKTOP_FOCUS_DEEP_LINK } from "@oa/desktop-core";
import { describe, expect, it } from "vitest";
import {
  exchangeDesktopAuthCode,
  handleDeepLinkCallback,
  startLoopbackOAuthSession,
} from "../src/main/oauth-loopback.ts";

describe("system-browser OAuth loopback server & deep-link callback", () => {
  it("binds ephemeral 127.0.0.1 callback server, ignores Host spoofing, enforces headers, and completes once", async () => {
    const session = await startLoopbackOAuthSession({
      instanceOrigin: "https://artifacts.example.com",
    });
    try {
      expect(session.redirectUri).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/,
      );
      expect(session.authorizeUrl).toContain(
        "https://artifacts.example.com/auth/desktop/authorize",
      );

      const base = new URL(session.redirectUri);

      // Non-GET rejected with 405 without settling session.
      const postRes = await fetch(session.redirectUri, { method: "POST" });
      expect(postRes.status).toBe(405);

      // Unknown path rejected with 404 without settling session.
      const notFoundRes = await fetch(`http://127.0.0.1:${base.port}/other`);
      expect(notFoundRes.status).toBe(404);

      // Wrong-state callback rejected with 400 WITHOUT killing the server so legit callback still succeeds.
      const wrongStateRes = await fetch(
        `${session.redirectUri}?code=attacker_code&state=wrong_state_value`,
      );
      expect(wrongStateRes.status).toBe(400);
      const wrongStateCsp =
        wrongStateRes.headers.get("content-security-policy") ?? "";
      expect(wrongStateCsp).toContain("default-src 'none'");
      expect(wrongStateCsp).not.toContain("script-src");
      const wrongStateHtml = await wrongStateRes.text();
      expect(wrongStateHtml).toContain("Sign-in could not be completed");
      expect(wrongStateHtml).toContain(
        `href="${DESKTOP_FOCUS_DEEP_LINK}">Open Open Artifacts</a>`,
      );
      expect(wrongStateHtml).not.toContain("<script");
      expect(wrongStateHtml).not.toContain('http-equiv="refresh"');
      expect(wrongStateHtml).not.toContain("attacker_code");
      expect(wrongStateHtml).not.toContain("wrong_state_value");

      // Valid callback completes session, returns static hardened HTML with zero query reflection,
      // auto-redirect script authorized by strict SHA-256 CSP hash, noscript meta refresh, and fallback button.
      const callbackUrl = `${session.redirectUri}?code=oa_code_xyz&state=${encodeURIComponent(session.state)}`;
      const okRes = await fetch(callbackUrl, {
        headers: { Host: "evil.example.com" },
      });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("cache-control")).toContain("no-store");
      expect(okRes.headers.get("x-frame-options")).toBe("DENY");
      const okCsp = okRes.headers.get("content-security-policy") ?? "";
      expect(okCsp).toContain("default-src 'none'");
      expect(okCsp).toContain("base-uri 'none'");
      expect(okCsp).toContain("form-action 'none'");
      expect(okCsp).toContain("frame-ancestors 'none'");
      expect(okCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      const html = await okRes.text();
      expect(html).toContain("Sign-in complete");
      expect(html).toContain(
        `href="${DESKTOP_FOCUS_DEEP_LINK}">Open Open Artifacts</a>`,
      );
      expect(html).toContain(
        `<noscript><meta http-equiv="refresh" content="0;url=${DESKTOP_FOCUS_DEEP_LINK}"></noscript>`,
      );
      expect(html).not.toContain("oa_code_xyz");
      expect(html).not.toContain(session.state);
      expect(html).not.toContain("—");

      const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
      expect(scriptMatch?.[1]).toBeTruthy();
      const inlineScript = scriptMatch?.[1] ?? "";
      expect(inlineScript).toContain(
        `window.location.replace(${JSON.stringify(DESKTOP_FOCUS_DEEP_LINK)})`,
      );
      const expectedHash = createHash("sha256")
        .update(inlineScript, "utf8")
        .digest("base64");
      expect(okCsp).toContain(`script-src 'sha256-${expectedHash}'`);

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
      instanceOrigin: "https://artifacts.example.com",
      signal: ac.signal,
    });
    ac.abort();
    const cancelled = await session.waitForCallback();
    expect(cancelled).toEqual({ ok: false, reason: "cancelled" });

    const handoff = createAuthHandoff({
      instanceOrigin: "https://artifacts.example.com",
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

    // Injectable timeout timer settles with { ok: false, reason: "timeout" } without sleeps.
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    const timeoutSession = await startLoopbackOAuthSession({
      instanceOrigin: "https://artifacts.example.com",
      ttlMs: 60_000,
      scheduleTimer: (fn) => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimer: (id) => {
        timers.delete(id as number);
      },
    });
    try {
      expect(timers.size).toBe(1);
      const fire = [...timers.values()][0];
      timers.clear();
      fire?.();
      expect(await timeoutSession.waitForCallback()).toEqual({
        ok: false,
        reason: "timeout",
      });
    } finally {
      await timeoutSession.cancel();
    }
  });

  it("exchanges PKCE code + codeVerifier for a real session token with redirect:error and rejects raw code/HTTP/failures", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const mockFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(
        JSON.stringify({ session_token: "oa_sess_real_exchanged_token" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const result = await exchangeDesktopAuthCode({
      instanceOrigin: "https://artifacts.example.com",
      code: "single_use_auth_code",
      codeVerifier: "v".repeat(48),
      redirectUri: "http://127.0.0.1:41234/auth/callback",
      fetchFn: mockFetch as typeof fetch,
    });

    expect(capturedUrl).toBe(
      "https://artifacts.example.com/auth/desktop/token",
    );
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.redirect).toBe("error");
    const params = new URLSearchParams(String(capturedInit?.body ?? ""));
    expect(params.get("grant_type")).toBe("authorization_code");
    expect(params.get("os")).toMatch(/^(macos|windows|linux|unknown)$/);
    expect(params.get("code")).toBe("single_use_auth_code");
    expect(params.get("code_verifier")).toBe("v".repeat(48));
    expect(params.get("redirect_uri")).toBe(
      "http://127.0.0.1:41234/auth/callback",
    );
    expect(result).toEqual({
      sessionToken: "oa_sess_real_exchanged_token",
      instanceOrigin: "https://artifacts.example.com",
    });
    expect(result.sessionToken).not.toBe("single_use_auth_code");

    // Rejects insecure HTTP origin in prod.
    await expect(
      exchangeDesktopAuthCode({
        instanceOrigin: "http://artifacts.example.com",
        code: "abc",
        codeVerifier: "v".repeat(48),
        redirectUri: "http://127.0.0.1:41234/auth/callback",
        fetchFn: mockFetch as typeof fetch,
      }),
    ).rejects.toThrow();

    // Rejects non-200 or missing token fail-closed.
    await expect(
      exchangeDesktopAuthCode({
        instanceOrigin: "https://artifacts.example.com",
        code: "abc",
        codeVerifier: "v".repeat(48),
        redirectUri: "http://127.0.0.1:41234/auth/callback",
        fetchFn: (async () =>
          new Response("unauthorized", { status: 401 })) as typeof fetch,
      }),
    ).rejects.toThrow(/401/);

    await expect(
      exchangeDesktopAuthCode({
        instanceOrigin: "https://artifacts.example.com",
        code: "abc",
        codeVerifier: "v".repeat(48),
        redirectUri: "http://127.0.0.1:41234/auth/callback",
        fetchFn: (async () =>
          new Response(JSON.stringify({}), { status: 200 })) as typeof fetch,
      }),
    ).rejects.toThrow(/token/i);
  });

  it("strictly parses __Host-oa_session (HTTPS) and oa_session (loopback dev HTTP) Set-Cookie headers and rejects malformed attributes", async () => {
    const okProd = await exchangeDesktopAuthCode({
      instanceOrigin: "https://artifacts.example.com",
      code: "code_1",
      codeVerifier: "v".repeat(48),
      redirectUri: "http://127.0.0.1:41234/auth/callback",
      fetchFn: (async () =>
        new Response(JSON.stringify({ session_token: "pat_1" }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie":
              "__Host-oa_session=abc.sig123; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
          },
        })) as typeof fetch,
    });
    expect(okProd.webSessionCookie).toEqual({
      name: "__Host-oa_session",
      value: "abc.sig123",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAgeSeconds: 2592000,
    });

    // Dev loopback HTTP with allowDevHttp=true accepts oa_session without Secure.
    const okDev = await exchangeDesktopAuthCode({
      instanceOrigin: "http://127.0.0.1:8787",
      allowDevHttp: true,
      code: "code_2",
      codeVerifier: "v".repeat(48),
      redirectUri: "http://127.0.0.1:41234/auth/callback",
      fetchFn: (async () =>
        new Response(JSON.stringify({ session_token: "pat_2" }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie":
              "oa_session=dev.sig456; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600",
          },
        })) as typeof fetch,
    });
    expect(okDev.webSessionCookie).toEqual({
      name: "oa_session",
      value: "dev.sig456",
      path: "/",
      httpOnly: true,
      secure: false,
      sameSite: "lax",
      maxAgeSeconds: 3600,
    });

    // Rejects bad cookie names, missing HttpOnly/Secure, Domain attribute, wrong Path, Max-Age<=0, or oa_session on HTTPS.
    const rejectedCookies = [
      "evil_cookie=val; HttpOnly; Secure; Path=/",
      "__Host-oa_session=val; Secure; Path=/", // missing HttpOnly
      "__Host-oa_session=val; HttpOnly; Path=/", // missing Secure
      "__Host-oa_session=val; HttpOnly; Secure; Path=/sub", // non-root Path
      "__Host-oa_session=val; HttpOnly; Secure; Path=/; Domain=artifacts.example.com", // Domain disallowed
      "__Host-oa_session=val; HttpOnly; Secure; Path=/; Max-Age=0", // expired
      "oa_session=val; HttpOnly; Secure; Path=/", // oa_session disallowed on HTTPS
    ];
    for (const setCookie of rejectedCookies) {
      const res = await exchangeDesktopAuthCode({
        instanceOrigin: "https://artifacts.example.com",
        code: "code_bad",
        codeVerifier: "v".repeat(48),
        redirectUri: "http://127.0.0.1:41234/auth/callback",
        fetchFn: (async () =>
          new Response(JSON.stringify({ session_token: "pat_ok" }), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Set-Cookie": setCookie,
            },
          })) as typeof fetch,
      });
      expect(res.sessionToken, setCookie).toBe("pat_ok");
      expect(res.webSessionCookie, setCookie).toBeUndefined();
    }

    // Rejects SameSite=None without Secure on dev loopback HTTP (Chromium rejects it).
    const badDevSameSite = await exchangeDesktopAuthCode({
      instanceOrigin: "http://127.0.0.1:8787",
      allowDevHttp: true,
      code: "code_bad_ss",
      codeVerifier: "v".repeat(48),
      redirectUri: "http://127.0.0.1:41234/auth/callback",
      fetchFn: (async () =>
        new Response(JSON.stringify({ session_token: "pat_ok" }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": "oa_session=dev.sig; HttpOnly; SameSite=None; Path=/",
          },
        })) as typeof fetch,
    });
    expect(badDevSameSite.sessionToken).toBe("pat_ok");
    expect(badDevSameSite.webSessionCookie).toBeUndefined();
  });
});
