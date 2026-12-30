import { describe, expect, it } from "vitest";
import {
  formatSavedWorkspaceInput,
  resolveWorkspaceAddress,
} from "../../src/renderer/workspace-address.ts";
import {
  getDesktopSignupTarget,
  PROD_HOSTED_DOMAIN,
  STAGING_HOSTED_DOMAIN,
} from "../../src/signup-origin.ts";

describe("resolveWorkspaceAddress (Edge-State #1 DoR v4)", () => {
  it("returns empty state for blank or whitespace-only input", () => {
    expect(resolveWorkspaceAddress("")).toEqual({
      status: "empty",
      url: "",
      host: "",
      kind: "",
      error: "",
    });
    expect(resolveWorkspaceAddress("   ")).toEqual({
      status: "empty",
      url: "",
      host: "",
      kind: "",
      error: "",
    });
  });

  it("resolves hosted workspace slugs and full hosted domains", () => {
    expect(resolveWorkspaceAddress("acme")).toEqual({
      status: "valid",
      url: "https://acme.open-artifacts.app",
      host: "acme.open-artifacts.app",
      kind: "Hosted workspace",
      error: "",
    });
    expect(resolveWorkspaceAddress("  NORTH-WIND  ")).toEqual({
      status: "valid",
      url: "https://north-wind.open-artifacts.app",
      host: "north-wind.open-artifacts.app",
      kind: "Hosted workspace",
      error: "",
    });
    expect(resolveWorkspaceAddress("acme.open-artifacts.app")).toEqual({
      status: "valid",
      url: "https://acme.open-artifacts.app",
      host: "acme.open-artifacts.app",
      kind: "Hosted workspace",
      error: "",
    });
    expect(
      resolveWorkspaceAddress("https://acme.open-artifacts.app/a/abc123"),
    ).toEqual({
      status: "valid",
      url: "https://acme.open-artifacts.app",
      host: "acme.open-artifacts.app",
      kind: "Hosted workspace",
      error: "",
    });
  });

  it("resolves custom HTTPS domains with or without scheme or path", () => {
    expect(resolveWorkspaceAddress("artifacts.example.com")).toEqual({
      status: "valid",
      url: "https://artifacts.example.com",
      host: "artifacts.example.com",
      kind: "Custom domain",
      error: "",
    });
    expect(
      resolveWorkspaceAddress("HTTPS://Artifacts.Example.CO/docs"),
    ).toEqual({
      status: "valid",
      url: "https://artifacts.example.co",
      host: "artifacts.example.co",
      kind: "Custom domain",
      error: "",
    });
    expect(resolveWorkspaceAddress("a.b.open-artifacts.app")).toEqual({
      status: "valid",
      url: "https://a.b.open-artifacts.app",
      host: "a.b.open-artifacts.app",
      kind: "Custom domain",
      error: "",
    });
  });

  it("rejects http://, bare open-artifacts.app, malformed slugs, whitespace, control chars, credentials, and ports", () => {
    expect(resolveWorkspaceAddress("http://artifacts.example.com")).toEqual({
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error: "Workspace address must use HTTPS.",
    });

    expect(resolveWorkspaceAddress("open-artifacts.app")).toEqual({
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error:
        "Include your workspace name before .open-artifacts.app (for example: acme).",
    });
    expect(resolveWorkspaceAddress("https://open-artifacts.app/")).toEqual({
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error:
        "Include your workspace name before .open-artifacts.app (for example: acme).",
    });

    for (const badSlug of [
      "-acme",
      "acme-",
      "bad_slug",
      "acme!",
      "a".repeat(64),
    ]) {
      expect(resolveWorkspaceAddress(badSlug)).toEqual({
        status: "invalid",
        url: "",
        host: "",
        kind: "",
        error: "Slugs can use lowercase letters, numbers, and hyphens.",
      });
    }

    for (const badAddr of [
      "acme workspace",
      "acme\nfoo",
      "https://",
      "https://acme",
      "https://user:pass@artifacts.example.com",
      "https://artifacts.example.com:8443",
      "artifacts.local.1",
      ".open-artifacts.app",
    ]) {
      expect(resolveWorkspaceAddress(badAddr)).toEqual({
        status: "invalid",
        url: "",
        host: "",
        kind: "",
        error: "Enter a workspace slug (like acme) or a valid HTTPS domain.",
      });
    }
  });
});

describe("formatSavedWorkspaceInput", () => {
  it("formats hosted subdomains as slugs, custom domains as hosts, and rejects bare/non-HTTPS origins", () => {
    expect(formatSavedWorkspaceInput("https://acme.open-artifacts.app")).toBe(
      "acme",
    );
    expect(formatSavedWorkspaceInput("https://artifacts.example.com")).toBe(
      "artifacts.example.com",
    );
    expect(formatSavedWorkspaceInput("https://open-artifacts.app")).toBe("");
    expect(formatSavedWorkspaceInput("http://127.0.0.1:4173")).toBe("");
    expect(formatSavedWorkspaceInput("https://example.com:8443")).toBe("");
    expect(formatSavedWorkspaceInput(null)).toBe("");
    expect(formatSavedWorkspaceInput(undefined)).toBe("");
    expect(formatSavedWorkspaceInput("not-a-url")).toBe("");
  });

  it("uses staging hosted domain only for exact OA_DESKTOP_ENV=staging and keeps prod strictly unchanged (#6102)", () => {
    for (const env of [
      {},
      { OA_DESKTOP_ENV: "" },
      { OA_DESKTOP_ENV: "production" },
      { OA_DESKTOP_ENV: "STAGING" },
      { OA_DESKTOP_ENV: "staging " },
      { OA_DESKTOP_ENV: " staging" },
      { OA_DESKTOP_ENV: "  staging  " },
      { OA_DESKTOP_ENV: "https://evil.example" },
    ]) {
      const domain = getDesktopSignupTarget(env).hostedBaseDomain;
      expect(domain).toBe(PROD_HOSTED_DOMAIN);
      expect(resolveWorkspaceAddress("m2-walk", domain)).toEqual({
        status: "valid",
        url: "https://m2-walk.open-artifacts.app",
        host: "m2-walk.open-artifacts.app",
        kind: "Hosted workspace",
        error: "",
      });
    }

    // Arbitrary/untrusted hostedBaseDomain arguments fall back strictly to production.
    expect(resolveWorkspaceAddress("m2-walk", "evil.example")).toEqual({
      status: "valid",
      url: "https://m2-walk.open-artifacts.app",
      host: "m2-walk.open-artifacts.app",
      kind: "Hosted workspace",
      error: "",
    });

    // Full staging hostname remains valid (Custom domain) in production mode.
    expect(
      resolveWorkspaceAddress("m2-walk.open-artifacts-staging.app"),
    ).toEqual({
      status: "valid",
      url: "https://m2-walk.open-artifacts-staging.app",
      host: "m2-walk.open-artifacts-staging.app",
      kind: "Custom domain",
      error: "",
    });
    expect(
      formatSavedWorkspaceInput("https://m2-walk.open-artifacts-staging.app"),
    ).toBe("m2-walk.open-artifacts-staging.app");

    // Exact OA_DESKTOP_ENV=staging expands bare slugs to .open-artifacts-staging.app.
    const stagingDomain = getDesktopSignupTarget({
      OA_DESKTOP_ENV: "staging",
    }).hostedBaseDomain;
    expect(stagingDomain).toBe(STAGING_HOSTED_DOMAIN);

    expect(resolveWorkspaceAddress("m2-walk", stagingDomain)).toEqual({
      status: "valid",
      url: "https://m2-walk.open-artifacts-staging.app",
      host: "m2-walk.open-artifacts-staging.app",
      kind: "Hosted workspace",
      error: "",
    });
    expect(resolveWorkspaceAddress("  M2-WALK  ", stagingDomain)).toEqual({
      status: "valid",
      url: "https://m2-walk.open-artifacts-staging.app",
      host: "m2-walk.open-artifacts-staging.app",
      kind: "Hosted workspace",
      error: "",
    });
    expect(
      resolveWorkspaceAddress(
        "m2-walk.open-artifacts-staging.app",
        stagingDomain,
      ),
    ).toEqual({
      status: "valid",
      url: "https://m2-walk.open-artifacts-staging.app",
      host: "m2-walk.open-artifacts-staging.app",
      kind: "Hosted workspace",
      error: "",
    });
    expect(
      resolveWorkspaceAddress(
        "https://m2-walk.open-artifacts-staging.app/a/abc123",
        stagingDomain,
      ),
    ).toEqual({
      status: "valid",
      url: "https://m2-walk.open-artifacts-staging.app",
      host: "m2-walk.open-artifacts-staging.app",
      kind: "Hosted workspace",
      error: "",
    });
    expect(
      resolveWorkspaceAddress("a.b.open-artifacts-staging.app", stagingDomain),
    ).toEqual({
      status: "valid",
      url: "https://a.b.open-artifacts-staging.app",
      host: "a.b.open-artifacts-staging.app",
      kind: "Custom domain",
      error: "",
    });
    expect(
      resolveWorkspaceAddress("m2-walk.open-artifacts.app", stagingDomain),
    ).toEqual({
      status: "valid",
      url: "https://m2-walk.open-artifacts.app",
      host: "m2-walk.open-artifacts.app",
      kind: "Custom domain",
      error: "",
    });
    expect(
      resolveWorkspaceAddress("artifacts.example.com", stagingDomain),
    ).toEqual({
      status: "valid",
      url: "https://artifacts.example.com",
      host: "artifacts.example.com",
      kind: "Custom domain",
      error: "",
    });

    // Bare apexes and invalid inputs are rejected in staging mode.
    expect(
      resolveWorkspaceAddress("open-artifacts-staging.app", stagingDomain),
    ).toEqual({
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error:
        "Include your workspace name before .open-artifacts-staging.app (for example: acme).",
    });
    expect(
      resolveWorkspaceAddress(
        "https://open-artifacts-staging.app/",
        stagingDomain,
      ),
    ).toEqual({
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error:
        "Include your workspace name before .open-artifacts-staging.app (for example: acme).",
    });
    expect(
      resolveWorkspaceAddress("open-artifacts.app", stagingDomain),
    ).toEqual({
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error:
        "Include your workspace name before .open-artifacts.app (for example: acme).",
    });
    expect(resolveWorkspaceAddress("-m2-walk", stagingDomain).status).toBe(
      "invalid",
    );
    expect(
      resolveWorkspaceAddress(
        "http://m2-walk.open-artifacts-staging.app",
        stagingDomain,
      ).status,
    ).toBe("invalid");

    // formatSavedWorkspaceInput round-trips staging slugs without mis-shortening prod origins.
    expect(
      formatSavedWorkspaceInput(
        "https://m2-walk.open-artifacts-staging.app",
        stagingDomain,
      ),
    ).toBe("m2-walk");
    expect(
      formatSavedWorkspaceInput(
        "https://m2-walk.open-artifacts.app",
        stagingDomain,
      ),
    ).toBe("m2-walk.open-artifacts.app");
    expect(
      formatSavedWorkspaceInput("https://artifacts.example.com", stagingDomain),
    ).toBe("artifacts.example.com");
    expect(
      formatSavedWorkspaceInput(
        "https://open-artifacts-staging.app",
        stagingDomain,
      ),
    ).toBe("");
    expect(
      formatSavedWorkspaceInput("https://open-artifacts.app", stagingDomain),
    ).toBe("");
    expect(
      formatSavedWorkspaceInput(
        "https://m2-walk.open-artifacts-staging.app",
        "evil.example",
      ),
    ).toBe("m2-walk.open-artifacts-staging.app");
  });
});
