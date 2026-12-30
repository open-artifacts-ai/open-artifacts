import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { startSignupHandoff } from "../src/main/signup-handoff.ts";
import {
  buildProvisionedInstanceOrigin,
  getDesktopSignupTarget,
  hostedBaseDomainForSignupOrigin,
  isAllowedSignupExternalUrl,
  isTrustedProvisionedInstanceOrigin,
  PROD_HOSTED_DOMAIN,
  PROD_SIGNUP_ORIGIN,
  parseKnownHostedDomain,
  parseKnownSignupOrigin,
  resolveDesktopSignupEnv,
  STAGING_HOSTED_DOMAIN,
  STAGING_SIGNUP_ORIGIN,
} from "../src/signup-origin.ts";

function callback(url: string, slug = "acme") {
  const nonce = new URL(url).hash.slice("#desktop=".length).split(".")[0] ?? "";
  const mac = createHmac("sha256", nonce).update(slug).digest("base64url");
  return `open-artifacts://auth/callback?code=ok&state=${mac}.${slug}`;
}

describe("Desktop signup", () => {
  it("only accepts the active nonce and authenticated hosted name at the exact endpoint", async () => {
    const attempt = startSignupHandoff();
    expect(attempt.url).toMatch(
      /^https:\/\/signup\.open-artifacts\.app\/#desktop=[\w-]{32}\.[\w-]{43}$/,
    );
    const valid = callback(attempt.url);
    for (const bad of [
      valid.replace("open-artifacts:", "https:"),
      valid.replace("//auth", "//user@auth"),
      valid.replace("//auth", "//auth:443"),
      valid.replace("/callback", "/bad/../callback"),
      valid.replace(".acme", ".other"),
      valid.replace("state=", "state=x"),
      `${valid}#other`,
      `${valid}&state=other`,
      `${valid}&url=https://evil.example`,
      callback(attempt.url, "user@evil.example"),
      callback(attempt.url, "signup"),
      callback(attempt.url, "evil/"),
      callback(attempt.url, "a".repeat(33)),
    ])
      attempt.receive(bad.replace("code=ok", "code=bad"));
    attempt.receive(valid);
    attempt.receive(valid.replace("code=ok", "code=replay"));
    const result = await attempt.result;
    expect(result).toMatchObject({
      instanceOrigin: "https://acme.open-artifacts.app",
      code: "ok",
      redirectUri: "open-artifacts://auth/callback",
    });
    expect(attempt.url).not.toContain(result.codeVerifier);
    expect(
      attempt.url.endsWith(
        createHash("sha256").update(result.codeVerifier).digest("base64url"),
      ),
    ).toBe(true);
  });

  it("ignores superseded links and honors denial", async () => {
    const first = startSignupHandoff();
    await first.cancel();
    await expect(first.result).rejects.toThrow("cancelled");
    const next = startSignupHandoff();
    next.receive(callback(first.url));
    next.receive(callback(next.url).replace("code=ok", "error=access_denied"));
    await expect(next.result).rejects.toThrow("denied");
  });

  it("expires after provisioning time without accepting late returns", async () => {
    vi.useFakeTimers();
    try {
      const session = startSignupHandoff();
      vi.advanceTimersByTime(30 * 60_000);
      session.receive(callback(session.url));
      await expect(session.result).rejects.toThrow("expired");
    } finally {
      vi.useRealTimers();
    }
  });

  it("defaults strictly to production for unset, production, or invalid OA_DESKTOP_ENV values", () => {
    for (const raw of [
      undefined,
      null,
      "",
      "   ",
      "production",
      "prod",
      "STAGING",
      "staging.evil",
      "https://signup.open-artifacts-staging.app",
      "https://evil.example",
      "open-artifacts-staging.app",
    ]) {
      expect(resolveDesktopSignupEnv(raw)).toBe("production");
      const target = getDesktopSignupTarget(
        typeof raw === "string" ? { OA_DESKTOP_ENV: raw } : raw,
      );
      expect(target).toEqual({
        env: "production",
        signupOrigin: "https://signup.open-artifacts.app",
        signupHost: "signup.open-artifacts.app",
        hostedBaseDomain: "open-artifacts.app",
      });
      expect(isAllowedSignupExternalUrl(PROD_SIGNUP_ORIGIN, target)).toBe(true);
      expect(isAllowedSignupExternalUrl(STAGING_SIGNUP_ORIGIN, target)).toBe(
        false,
      );
      expect(
        isTrustedProvisionedInstanceOrigin(
          "https://acme.open-artifacts.app",
          target,
        ),
      ).toBe(true);
      expect(
        isTrustedProvisionedInstanceOrigin(
          "https://acme.open-artifacts-staging.app",
          target,
        ),
      ).toBe(false);
    }
  });

  it("opts into staging strictly for exact trimmed OA_DESKTOP_ENV=staging and rejects prod and arbitrary hosts", async () => {
    for (const raw of ["staging", "  staging  "]) {
      expect(resolveDesktopSignupEnv(raw)).toBe("staging");
      const target = getDesktopSignupTarget({ OA_DESKTOP_ENV: raw });
      expect(target).toEqual({
        env: "staging",
        signupOrigin: "https://signup.open-artifacts-staging.app",
        signupHost: "signup.open-artifacts-staging.app",
        hostedBaseDomain: "open-artifacts-staging.app",
      });
      expect(isAllowedSignupExternalUrl(STAGING_SIGNUP_ORIGIN, target)).toBe(
        true,
      );
      expect(
        isAllowedSignupExternalUrl(`${STAGING_SIGNUP_ORIGIN}/`, target),
      ).toBe(true);
      for (const denied of [
        PROD_SIGNUP_ORIGIN,
        "http://signup.open-artifacts-staging.app",
        "https://signup.open-artifacts-staging.app/phish",
        "https://signup.open-artifacts-staging.app/?next=https://evil.example",
        "https://signup.open-artifacts-staging.app/#frag",
        "https://signup.open-artifacts-staging.app:8443/",
        "https://user@signup.open-artifacts-staging.app/",
        "https://signup.open-artifacts-staging.app.evil.example",
        "https://evil.example",
      ]) {
        expect(isAllowedSignupExternalUrl(denied, target)).toBe(false);
      }

      expect(buildProvisionedInstanceOrigin("qa-desktop", target)).toBe(
        "https://qa-desktop.open-artifacts-staging.app",
      );
      expect(() => buildProvisionedInstanceOrigin("signup", target)).toThrow();
      expect(() =>
        buildProvisionedInstanceOrigin("bad/slug", target),
      ).toThrow();
      expect(
        isTrustedProvisionedInstanceOrigin(
          "https://qa-desktop.open-artifacts-staging.app",
          target,
        ),
      ).toBe(true);
      for (const untrusted of [
        "https://qa-desktop.open-artifacts.app",
        "https://signup.open-artifacts-staging.app",
        "http://qa-desktop.open-artifacts-staging.app",
        "https://qa-desktop.open-artifacts-staging.app:443",
        "https://qa-desktop.open-artifacts-staging.app.evil.example",
        "https://user@qa-desktop.open-artifacts-staging.app",
        "https://qa-desktop.open-artifacts-staging.app/path",
        "https://a.b.open-artifacts-staging.app",
      ]) {
        expect(isTrustedProvisionedInstanceOrigin(untrusted, target)).toBe(
          false,
        );
      }
    }

    expect(parseKnownSignupOrigin(PROD_SIGNUP_ORIGIN)).toBe(PROD_SIGNUP_ORIGIN);
    expect(parseKnownSignupOrigin(STAGING_SIGNUP_ORIGIN)).toBe(
      STAGING_SIGNUP_ORIGIN,
    );
    expect(parseKnownSignupOrigin("https://evil.example")).toBeUndefined();
    expect(parseKnownHostedDomain(PROD_HOSTED_DOMAIN)).toBe(PROD_HOSTED_DOMAIN);
    expect(parseKnownHostedDomain(STAGING_HOSTED_DOMAIN)).toBe(
      STAGING_HOSTED_DOMAIN,
    );
    expect(parseKnownHostedDomain("evil.example")).toBeUndefined();
    expect(parseKnownHostedDomain("STAGING")).toBeUndefined();
    expect(hostedBaseDomainForSignupOrigin(PROD_SIGNUP_ORIGIN)).toBe(
      PROD_HOSTED_DOMAIN,
    );
    expect(hostedBaseDomainForSignupOrigin(STAGING_SIGNUP_ORIGIN)).toBe(
      STAGING_HOSTED_DOMAIN,
    );
    expect(hostedBaseDomainForSignupOrigin("https://evil.example")).toBe(
      PROD_HOSTED_DOMAIN,
    );
    expect(hostedBaseDomainForSignupOrigin(undefined)).toBe(PROD_HOSTED_DOMAIN);

    const attempt = startSignupHandoff({
      env: { OA_DESKTOP_ENV: "staging" },
    });
    expect(attempt.url).toMatch(
      /^https:\/\/signup\.open-artifacts-staging\.app\/#desktop=[\w-]{32}\.[\w-]{43}$/,
    );
    const valid = callback(attempt.url, "qa-desktop");
    attempt.receive(valid);
    const result = await attempt.result;
    expect(result).toMatchObject({
      instanceOrigin: "https://qa-desktop.open-artifacts-staging.app",
      code: "ok",
      redirectUri: "open-artifacts://auth/callback",
    });
  });

  it("reads process.env.OA_DESKTOP_ENV when no explicit env override is passed", async () => {
    const prev = process.env.OA_DESKTOP_ENV;
    process.env.OA_DESKTOP_ENV = "staging";
    try {
      const attempt = startSignupHandoff();
      expect(attempt.url.startsWith(`${STAGING_SIGNUP_ORIGIN}/#desktop=`)).toBe(
        true,
      );
      attempt.receive(callback(attempt.url, "stage-box"));
      await expect(attempt.result).resolves.toMatchObject({
        instanceOrigin: "https://stage-box.open-artifacts-staging.app",
      });
    } finally {
      if (prev === undefined) delete process.env.OA_DESKTOP_ENV;
      else process.env.OA_DESKTOP_ENV = prev;
    }
  });
});
