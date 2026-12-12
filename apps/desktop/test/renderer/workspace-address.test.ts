import { describe, expect, it } from "vitest";
import {
  formatSavedWorkspaceInput,
  resolveWorkspaceAddress,
} from "../../src/renderer/workspace-address.ts";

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
    expect(resolveWorkspaceAddress("hq")).toEqual({
      status: "valid",
      url: "https://hq.open-artifacts.app",
      host: "hq.open-artifacts.app",
      kind: "Hosted workspace",
      error: "",
    });
    expect(resolveWorkspaceAddress("  MIT-AI  ")).toEqual({
      status: "valid",
      url: "https://mit-ai.open-artifacts.app",
      host: "mit-ai.open-artifacts.app",
      kind: "Hosted workspace",
      error: "",
    });
    expect(resolveWorkspaceAddress("hq.open-artifacts.app")).toEqual({
      status: "valid",
      url: "https://hq.open-artifacts.app",
      host: "hq.open-artifacts.app",
      kind: "Hosted workspace",
      error: "",
    });
    expect(
      resolveWorkspaceAddress("https://hq.open-artifacts.app/a/abc123"),
    ).toEqual({
      status: "valid",
      url: "https://hq.open-artifacts.app",
      host: "hq.open-artifacts.app",
      kind: "Hosted workspace",
      error: "",
    });
  });

  it("resolves custom HTTPS domains with or without scheme or path", () => {
    expect(resolveWorkspaceAddress("artifacts.leourbina.com")).toEqual({
      status: "valid",
      url: "https://artifacts.leourbina.com",
      host: "artifacts.leourbina.com",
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
    expect(resolveWorkspaceAddress("http://artifacts.leourbina.com")).toEqual({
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
        "Include your workspace name before .open-artifacts.app (for example: hq).",
    });
    expect(resolveWorkspaceAddress("https://open-artifacts.app/")).toEqual({
      status: "invalid",
      url: "",
      host: "",
      kind: "",
      error:
        "Include your workspace name before .open-artifacts.app (for example: hq).",
    });

    for (const badSlug of ["-hq", "hq-", "bad_slug", "hq!", "a".repeat(64)]) {
      expect(resolveWorkspaceAddress(badSlug)).toEqual({
        status: "invalid",
        url: "",
        host: "",
        kind: "",
        error: "Slugs can use lowercase letters, numbers, and hyphens.",
      });
    }

    for (const badAddr of [
      "hq workspace",
      "hq\nfoo",
      "https://",
      "https://hq",
      "https://user:pass@artifacts.leourbina.com",
      "https://artifacts.leourbina.com:8443",
      "artifacts.local.1",
      ".open-artifacts.app",
    ]) {
      expect(resolveWorkspaceAddress(badAddr)).toEqual({
        status: "invalid",
        url: "",
        host: "",
        kind: "",
        error: "Enter a workspace slug (like hq) or a valid HTTPS domain.",
      });
    }
  });
});

describe("formatSavedWorkspaceInput", () => {
  it("formats hosted subdomains as slugs, custom domains as hosts, and rejects bare/non-HTTPS origins", () => {
    expect(formatSavedWorkspaceInput("https://hq.open-artifacts.app")).toBe(
      "hq",
    );
    expect(formatSavedWorkspaceInput("https://artifacts.leourbina.com")).toBe(
      "artifacts.leourbina.com",
    );
    expect(formatSavedWorkspaceInput("https://open-artifacts.app")).toBe("");
    expect(formatSavedWorkspaceInput("http://127.0.0.1:4173")).toBe("");
    expect(formatSavedWorkspaceInput("https://example.com:8443")).toBe("");
    expect(formatSavedWorkspaceInput(null)).toBe("");
    expect(formatSavedWorkspaceInput(undefined)).toBe("");
    expect(formatSavedWorkspaceInput("not-a-url")).toBe("");
  });
});
