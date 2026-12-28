import { describe, expect, it } from "vitest";
import { catalogFor } from "../../src/ai/connector-tools.js";
import { connectorOAuthConfig } from "../../src/auth/config.js";
import type { Env } from "../../src/env.js";
import { validateHostedEnv } from "../../src/hosted-env.js";

const VALID_BROKER_KEY =
  "MC4CAQAwBQYDK2VwBCIEIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";

const envOf = (over: Partial<Env> = {}) => over as Env;

describe("connectorOAuthConfig", () => {
  it("resolves direct static credentials on self-hosted installs", () => {
    const gh = connectorOAuthConfig(
      envOf({
        GITHUB_MCP_CLIENT_ID: "  gh-id  ",
        GITHUB_MCP_CLIENT_SECRET: "gh-secret",
      }),
      "github",
    );
    expect(gh).toEqual({
      kind: "direct",
      clientId: "gh-id",
      clientSecret: "gh-secret",
    });

    const sl = connectorOAuthConfig(
      envOf({
        SLACK_MCP_CLIENT_ID: "sl-id",
        SLACK_MCP_CLIENT_SECRET: "sl-secret",
      }),
      "slack",
    );
    expect(sl).toEqual({
      kind: "direct",
      clientId: "sl-id",
      clientSecret: "sl-secret",
    });

    for (const preset of [
      "google-drive",
      "gmail",
      "google-calendar",
    ] as const) {
      const g = connectorOAuthConfig(
        envOf({
          GOOGLE_MCP_CLIENT_ID: "  google-id  ",
          GOOGLE_MCP_CLIENT_SECRET: "google-secret",
        }),
        preset,
      );
      expect(g).toEqual({
        kind: "direct",
        clientId: "google-id",
        clientSecret: "google-secret",
      });
    }
  });

  it("fails closed with an actionable message when credentials are missing", () => {
    const gh = connectorOAuthConfig(envOf(), "github");
    expect(gh.kind).toBe("unavailable");
    if (gh.kind === "unavailable") {
      expect(gh.reason).toContain("GITHUB_MCP_CLIENT_ID");
      expect(gh.reason).toContain("GITHUB_MCP_CLIENT_SECRET");
    }

    const partial = connectorOAuthConfig(
      envOf({ SLACK_MCP_CLIENT_ID: "only-id" }),
      "slack",
    );
    expect(partial.kind).toBe("unavailable");
    if (partial.kind === "unavailable") {
      expect(partial.reason).toContain("SLACK_MCP_CLIENT_SECRET");
    }

    for (const preset of [
      "google-drive",
      "gmail",
      "google-calendar",
    ] as const) {
      const missing = connectorOAuthConfig(envOf(), preset);
      expect(missing.kind).toBe("unavailable");
      if (missing.kind === "unavailable") {
        expect(missing.reason).toContain("GOOGLE_MCP_CLIENT_ID");
        expect(missing.reason).toContain("GOOGLE_MCP_CLIENT_SECRET");
      }
      const idOnly = connectorOAuthConfig(
        envOf({ GOOGLE_MCP_CLIENT_ID: "only-id" }),
        preset,
      );
      expect(idOnly.kind).toBe("unavailable");
      const secretOnly = connectorOAuthConfig(
        envOf({ GOOGLE_MCP_CLIENT_SECRET: "only-secret" }),
        preset,
      );
      expect(secretOnly.kind).toBe("unavailable");
    }
  });

  it("never uses tenant-supplied static secrets when HOSTED=1", () => {
    const res = connectorOAuthConfig(
      envOf({
        HOSTED: "1",
        GITHUB_MCP_CLIENT_ID: "tenant-id",
        GITHUB_MCP_CLIENT_SECRET: "tenant-secret",
      }),
      "github",
    );
    expect(res.kind).toBe("unavailable");
    if (res.kind === "unavailable") {
      expect(res.reason).toContain("hosted");
    }
  });

  it("resolves broker mode when AUTH_BROKER_URL, INSTALL_ID, and BROKER_SIGNING_KEY are valid", () => {
    const res = connectorOAuthConfig(
      envOf({
        HOSTED: "1",
        AUTH_BROKER_URL: "https://auth.open-artifacts.app/ignored",
        INSTALL_ID: "inst-123",
        BROKER_SIGNING_KEY: VALID_BROKER_KEY,
        GITHUB_MCP_CLIENT_ID: "ignored",
        GITHUB_MCP_CLIENT_SECRET: "ignored",
      }),
      "github",
    );
    expect(res).toEqual({
      kind: "broker",
      url: "https://auth.open-artifacts.app",
      installId: "inst-123",
      signingKey: VALID_BROKER_KEY,
    });
  });

  it("fails closed when broker config is incomplete or insecure without leaking internal var names on hosted", () => {
    for (const bad of [
      {
        HOSTED: "1",
        AUTH_BROKER_URL: "http://auth.open-artifacts.app",
        INSTALL_ID: "inst-123",
        BROKER_SIGNING_KEY: VALID_BROKER_KEY,
      },
      {
        HOSTED: "1",
        AUTH_BROKER_URL: "https://auth.open-artifacts.app",
        BROKER_SIGNING_KEY: VALID_BROKER_KEY,
      },
      {
        HOSTED: "1",
        AUTH_BROKER_URL: "https://auth.open-artifacts.app",
        INSTALL_ID: "inst-123",
        BROKER_SIGNING_KEY: "not-a-key",
      },
    ]) {
      const res = connectorOAuthConfig(envOf(bad), "github");
      expect(res.kind).toBe("unavailable");
      if (res.kind === "unavailable") {
        expect(res.reason).not.toContain("AUTH_BROKER_URL");
        expect(res.reason).not.toContain("INSTALL_ID");
        expect(res.reason).not.toContain("BROKER_SIGNING_KEY");
      }
    }
  });

  it("marks only unconfigured non-DCR presets unavailable in catalogFor", () => {
    const unconf = catalogFor(envOf());
    expect(unconf.find((p) => p.presetId === "linear")?.available).toBe(true);
    expect(unconf.find((p) => p.presetId === "notion")?.available).toBe(true);
    expect(unconf.find((p) => p.presetId === "sentry")?.available).toBe(true);
    expect(unconf.find((p) => p.presetId === "figma")?.available).toBe(false);
    expect(unconf.find((p) => p.presetId === "figma")?.unavailableReason).toBe(
      "Figma doesn't allow Open Artifacts to connect yet.",
    );
    expect(unconf.find((p) => p.presetId === "github")?.available).toBe(false);
    expect(
      unconf.find((p) => p.presetId === "github")?.unavailableReason,
    ).toContain("GITHUB_MCP_CLIENT_ID");
    expect(unconf.find((p) => p.presetId === "slack")?.available).toBe(false);
    for (const preset of [
      "google-drive",
      "gmail",
      "google-calendar",
    ] as const) {
      expect(unconf.find((p) => p.presetId === preset)?.available).toBe(false);
      expect(
        unconf.find((p) => p.presetId === preset)?.unavailableReason,
      ).toContain("GOOGLE_MCP_CLIENT_ID");
    }

    const ghOnly = catalogFor(
      envOf({
        GITHUB_MCP_CLIENT_ID: "gh-id",
        GITHUB_MCP_CLIENT_SECRET: "gh-secret",
      }),
    );
    expect(ghOnly.find((p) => p.presetId === "github")?.available).toBe(true);
    expect(ghOnly.find((p) => p.presetId === "slack")?.available).toBe(false);
    expect(ghOnly.find((p) => p.presetId === "google-drive")?.available).toBe(
      false,
    );

    const googleOnly = catalogFor(
      envOf({
        GOOGLE_MCP_CLIENT_ID: "g-id",
        GOOGLE_MCP_CLIENT_SECRET: "g-secret",
      }),
    );
    expect(
      googleOnly.find((p) => p.presetId === "google-drive")?.available,
    ).toBe(true);
    expect(googleOnly.find((p) => p.presetId === "gmail")?.available).toBe(
      true,
    );
    expect(
      googleOnly.find((p) => p.presetId === "google-calendar")?.available,
    ).toBe(true);
    expect(googleOnly.find((p) => p.presetId === "github")?.available).toBe(
      false,
    );
  });
});

describe("validateHostedEnv connector OAuth guard", () => {
  it("rejects direct MCP connector OAuth credentials under HOSTED=1", () => {
    const errs = validateHostedEnv({
      HOSTED: "1",
      AUTH_PROVIDERS: "access",
      GITHUB_MCP_CLIENT_ID: "gh-id",
    });
    expect(errs.some((e) => e.includes("GITHUB_MCP_CLIENT_ID"))).toBe(true);

    const slackErrs = validateHostedEnv({
      HOSTED: "1",
      AUTH_PROVIDERS: "access",
      SLACK_MCP_CLIENT_SECRET: "sl-secret",
    });
    expect(slackErrs.some((e) => e.includes("SLACK_MCP_CLIENT_SECRET"))).toBe(
      true,
    );

    const googleIdErrs = validateHostedEnv({
      HOSTED: "1",
      AUTH_PROVIDERS: "access",
      GOOGLE_MCP_CLIENT_ID: "g-id",
    });
    expect(googleIdErrs.some((e) => e.includes("GOOGLE_MCP_CLIENT_ID"))).toBe(
      true,
    );

    const googleSecretErrs = validateHostedEnv({
      HOSTED: "1",
      AUTH_PROVIDERS: "access",
      GOOGLE_MCP_CLIENT_SECRET: "g-secret",
    });
    expect(
      googleSecretErrs.some((e) => e.includes("GOOGLE_MCP_CLIENT_SECRET")),
    ).toBe(true);
  });
});
