import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorruptConfigError, PlaintextSecretError } from "@oa/desktop-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectConnector,
  detectConnectors,
  mergeTomlMcpConfig,
} from "../src/main/connector-executor.ts";

describe("connector executor (JSON/JSONC + Codex TOML + live handshake)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          // Best-effort restore for cleanup.
        }
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "oa-desktop-conn-exec-"));
    tempDirs.push(dir);
    return dir;
  }

  it("merges Codex TOML configs preserving unrelated tables and sibling mcp_servers, rejecting corrupt TOML & secrets", () => {
    const existing = [
      'model = "o4-mini"',
      "",
      "[mcp_servers.github]",
      'command = "npx"',
      'args = ["-y", "github-mcp"]',
      "",
    ].join("\n");

    const entry = {
      command: "/Applications/OpenArtifacts/OpenArtifacts",
      args: ["/resources/runtime/oa-bus.mjs", "mcp", "codex"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };

    const first = mergeTomlMcpConfig(existing, {
      serverName: "open-artifacts",
      entry,
    });
    expect(first.changed).toBe(true);
    expect(first.nextRaw).toContain('model = "o4-mini"');
    expect(first.nextRaw).toContain("github-mcp");
    expect(first.nextRaw).toContain("open-artifacts");

    const second = mergeTomlMcpConfig(first.nextRaw, {
      serverName: "open-artifacts",
      entry,
    });
    expect(second.changed).toBe(false);

    expect(() =>
      mergeTomlMcpConfig("invalid = [toml", {
        serverName: "open-artifacts",
        entry,
      }),
    ).toThrow(CorruptConfigError);

    expect(() =>
      mergeTomlMcpConfig("", {
        serverName: "open-artifacts",
        entry: { env: { OA_API_TOKEN: "secret-123" } },
      }),
    ).toThrow(PlaintextSecretError);

    expect(() =>
      mergeTomlMcpConfig("", {
        serverName: "__proto__",
        entry,
      }),
    ).toThrow();
  });

  it("detects installed apps via static config/app paths and returns remote_only for ChatGPT", () => {
    const home = makeTempDir();
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(join(home, ".cursor", "mcp.json"), '{"mcpServers":{}}\n');

    const detected = detectConnectors({
      platform: "darwin",
      env: { homeDir: home },
      installedAppPaths: new Set([
        "/Applications/Claude.app",
        "/Applications/Visual Studio Code.app",
      ]),
    });

    const byId = new Map(detected.map((d) => [d.id, d]));
    expect(byId.get("cursor")?.detected).toBe(true);
    expect(byId.get("claude-desktop")?.detected).toBe(true);
    expect(byId.get("vscode")?.detected).toBe(true);
    expect(byId.get("chatgpt")?.status).toBe("remote_only");
  });

  it("writes Claude Desktop (restart_needed), VS Code JSONC, and Codex TOML configs atomically and returns manualSnippet on failure", async () => {
    const home = makeTempDir();
    const mcpEntry = {
      command: "/Applications/OpenArtifacts/OpenArtifacts",
      args: ["/resources/runtime/oa-bus.mjs", "mcp", "stdio"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };

    // 1. Claude Desktop -> restart_needed after backup-first atomic write + probe pass.
    const claudeRes = await connectConnector("claude-desktop", {
      platform: "darwin",
      env: { homeDir: home },
      entry: mcpEntry,
      verifyHandshake: async () => ({ ok: true }),
    });
    expect(claudeRes.ok).toBe(true);
    expect(claudeRes.status).toBe("restart_needed");
    const claudePath = join(
      home,
      "Library",
      "Application Support",
      "Claude",
      "claude_desktop_config.json",
    );
    expect(existsSync(claudePath)).toBe(true);
    expect(
      JSON.parse(readFileSync(claudePath, "utf8")).mcpServers,
    ).toHaveProperty("open-artifacts");

    // 2. VS Code JSONC -> connected after probe pass.
    const vscodeDir = join(
      home,
      "Library",
      "Application Support",
      "Code",
      "User",
    );
    mkdirSync(vscodeDir, { recursive: true });
    writeFileSync(
      join(vscodeDir, "mcp.json"),
      `{\n  // Existing user config\n  "servers": { "docs": { "url": "https://docs.example.com/mcp", }, },\n}\n`,
    );
    const vscodeRes = await connectConnector("vscode", {
      platform: "darwin",
      env: { homeDir: home },
      entry: mcpEntry,
      verifyHandshake: async () => ({ ok: true }),
    });
    expect(vscodeRes.ok).toBe(true);
    expect(vscodeRes.status).toBe("connected");

    // 3. Codex TOML -> connected after probe pass.
    const codexRes = await connectConnector("codex", {
      platform: "darwin",
      env: { homeDir: home },
      entry: mcpEntry,
      verifyHandshake: async () => ({ ok: true }),
    });
    expect(codexRes.ok).toBe(true);
    expect(codexRes.status).toBe("connected");
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toContain(
      "open-artifacts",
    );

    // 4. Symlink target fails cleanly with actionable manualSnippet and never touches victim.
    const victim = join(home, "victim.txt");
    writeFileSync(victim, "safe");
    mkdirSync(join(home, ".cursor"), { recursive: true });
    symlinkSync(victim, join(home, ".cursor", "mcp.json"));
    const symRes = await connectConnector("cursor", {
      platform: "darwin",
      env: { homeDir: home },
      entry: mcpEntry,
      verifyHandshake: async () => ({ ok: true }),
    });
    expect(symRes.ok).toBe(false);
    expect(symRes.status).toBe("failed");
    if (!symRes.ok) {
      expect(symRes.manualSnippet).toContain("open-artifacts");
    }
    expect(readFileSync(victim, "utf8")).toBe("safe");

    // 5. Failed live handshake prevents false-positive connected state.
    const probeFail = await connectConnector("antigravity", {
      platform: "darwin",
      env: { homeDir: home },
      entry: mcpEntry,
      verifyHandshake: async () => ({
        ok: false,
        error: "MCP initialize timed out",
      }),
    });
    expect(probeFail.ok).toBe(false);
    expect(probeFail.status).toBe("failed");
    if (!probeFail.ok) {
      expect(probeFail.error).toContain("MCP initialize timed out");
    }
  });
});
