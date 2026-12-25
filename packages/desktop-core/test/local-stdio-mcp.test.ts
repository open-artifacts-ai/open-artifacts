// #5309: desktop-core path and input contract tests for local stdio MCP connectors.
import { describe, expect, it } from "vitest";
import {
  DesktopLocalStdioConnectorInputSchema,
  LOCAL_STDIO_REGISTRY_FILENAME,
  normalizeLocalStdioWorkspaceOrigin,
  resolveLocalStdioRegistryPath,
} from "../src/index.ts";

describe("desktop-core local stdio MCP contract (#5309)", () => {
  it("resolves canonical registry path under busHome and refuses invalid paths", () => {
    expect(
      resolveLocalStdioRegistryPath("/Users/alice/.oa-bus", "darwin"),
    ).toBe(`/Users/alice/.oa-bus/${LOCAL_STDIO_REGISTRY_FILENAME}`);
    expect(
      resolveLocalStdioRegistryPath("C:\\Users\\alice\\.oa-bus", "win32"),
    ).toBe(`C:\\Users\\alice\\.oa-bus\\${LOCAL_STDIO_REGISTRY_FILENAME}`);
    expect(() =>
      resolveLocalStdioRegistryPath("./relative", "linux"),
    ).toThrow();
    expect(() =>
      resolveLocalStdioRegistryPath("/tmp/bad\x00dir", "linux"),
    ).toThrow();
  });

  it("canonicalizes workspace origins and rejects insecure or credentialed origins", () => {
    expect(
      normalizeLocalStdioWorkspaceOrigin(
        "HTTPS://HQ.Open-Artifacts.App:443/docs",
      ),
    ).toBe("https://hq.open-artifacts.app");
    expect(
      normalizeLocalStdioWorkspaceOrigin("http://127.0.0.1:8787/foo", {
        allowDevHttp: true,
      }),
    ).toBe("http://127.0.0.1:8787");
    expect(() =>
      normalizeLocalStdioWorkspaceOrigin("http://example.com"),
    ).toThrow();
    expect(() =>
      normalizeLocalStdioWorkspaceOrigin(
        "https://user:pass@hq.open-artifacts.app",
      ),
    ).toThrow();
  });

  it("validates strict DesktopLocalStdioConnectorInputSchema and strips unknown fields", () => {
    const ok = DesktopLocalStdioConnectorInputSchema.parse({
      name: "Local SQLite",
      command: "uvx",
      args: ["mcp-server-sqlite", "--db-path", "/tmp/app.db"],
      writePolicy: "read_only",
    });
    expect(ok.args).toEqual(["mcp-server-sqlite", "--db-path", "/tmp/app.db"]);

    expect(
      DesktopLocalStdioConnectorInputSchema.safeParse({
        name: "Bad\nName",
        command: "node",
      }).success,
    ).toBe(false);
    expect(
      DesktopLocalStdioConnectorInputSchema.safeParse({
        name: "Extra",
        command: "node",
        shell: true,
      }).success,
    ).toBe(false);
  });
});
