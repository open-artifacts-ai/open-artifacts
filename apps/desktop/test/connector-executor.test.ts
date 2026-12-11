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
import { dirname, join } from "node:path";
import {
  CorruptConfigError,
  PlaintextSecretError,
  resolveConnectorConfigPath,
} from "@oa/desktop-core";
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
      "# User Codex settings",
      'model = "o4-mini"',
      "features = { fast_mode = true }",
      "",
      "# Keep GitHub server comment",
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
    expect(first.nextRaw).toContain("# User Codex settings");
    expect(first.nextRaw).toContain("# Keep GitHub server comment");
    expect(first.nextRaw).toContain("features = { fast_mode = true }");
    expect(first.nextRaw).toContain('model = "o4-mini"');
    expect(first.nextRaw).toContain("github-mcp");
    expect(first.nextRaw).toContain("open-artifacts");

    const second = mergeTomlMcpConfig(first.nextRaw, {
      serverName: "open-artifacts",
      entry,
    });
    expect(second.changed).toBe(false);
    expect(second.nextRaw).toContain("# User Codex settings");
    expect(second.nextRaw).toContain("# Keep GitHub server comment");
    expect(second.nextRaw).toContain("features = { fast_mode = true }");

    // Updating an existing open-artifacts entry replaces its block & sub-tables while preserving comments.
    const updated = mergeTomlMcpConfig(first.nextRaw, {
      serverName: "open-artifacts",
      entry: {
        ...entry,
        args: ["/resources/runtime/oa-bus.mjs", "mcp", "codex", "--v2"],
      },
    });
    expect(updated.changed).toBe(true);
    expect(updated.nextRaw).toContain("# User Codex settings");
    expect(updated.nextRaw).toContain("# Keep GitHub server comment");
    expect(updated.nextRaw).toContain("features = { fast_mode = true }");
    expect(updated.nextRaw).toContain("--v2");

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

  it("detects installed apps via static config/app paths, ignores commented mentions, and returns remote_only for ChatGPT", () => {
    const home = makeTempDir();
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(
      join(home, ".cursor", "mcp.json"),
      '{\n  // "open-artifacts": disabled in comment\n  "mcpServers": {}\n}\n',
    );
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      '# [mcp_servers.open-artifacts]\nmodel = "o4-mini"\n',
    );

    const testPlatform: NodeJS.Platform =
      process.platform === "win32" ? "win32" : "darwin";
    const appData = join(home, "AppData", "Roaming");
    const detected = detectConnectors({
      platform: testPlatform,
      env: { homeDir: home, appData },
      installedAppPaths: new Set([
        "/Applications/Claude.app",
        "/Applications/Visual Studio Code.app",
      ]),
    });

    const byId = new Map(detected.map((d) => [d.id, d]));
    expect(byId.get("cursor")?.detected).toBe(true);
    expect(byId.get("cursor")?.status).toBe("not_installed");
    expect(byId.get("codex")?.detected).toBe(true);
    expect(byId.get("codex")?.status).toBe("not_installed");
    if (testPlatform === "darwin") {
      expect(byId.get("claude-desktop")?.detected).toBe(true);
      expect(byId.get("vscode")?.detected).toBe(true);
    }
    expect(byId.get("chatgpt")?.status).toBe("remote_only");
  });

  it("writes Claude Desktop (restart_needed), VS Code JSONC, and Codex TOML configs atomically and returns manualSnippet on failure", async () => {
    const home = makeTempDir();
    const testPlatform: NodeJS.Platform =
      process.platform === "win32" ? "win32" : "darwin";
    const appData = join(home, "AppData", "Roaming");
    const hostEnv = { homeDir: home, appData };
    const mcpEntry = {
      command: "/Applications/OpenArtifacts/OpenArtifacts",
      args: ["/resources/runtime/oa-bus.mjs", "mcp", "stdio"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };

    // 1. Claude Desktop -> restart_needed after backup-first atomic write + probe pass.
    const claudeRes = await connectConnector("claude-desktop", {
      platform: testPlatform,
      env: hostEnv,
      entry: mcpEntry,
      verifyHandshake: async () => ({ ok: true }),
    });
    expect(claudeRes.ok).toBe(true);
    expect(claudeRes.status).toBe("restart_needed");
    const claudePath = resolveConnectorConfigPath(
      "claude-desktop",
      testPlatform,
      hostEnv,
    );
    expect(claudePath).not.toBeNull();
    expect(existsSync(claudePath as string)).toBe(true);
    expect(
      JSON.parse(readFileSync(claudePath as string, "utf8")).mcpServers,
    ).toHaveProperty("open-artifacts");

    // 2. VS Code JSONC -> connected after probe pass.
    const vscodePath = resolveConnectorConfigPath(
      "vscode",
      testPlatform,
      hostEnv,
    ) as string;
    const vscodeDir = dirname(vscodePath);
    mkdirSync(vscodeDir, { recursive: true });
    writeFileSync(
      vscodePath,
      `{\n  // Existing user config\n  "servers": { "docs": { "url": "https://docs.example.com/mcp", }, },\n}\n`,
    );
    const vscodeRes = await connectConnector("vscode", {
      platform: testPlatform,
      env: hostEnv,
      entry: mcpEntry,
      verifyHandshake: async () => ({ ok: true }),
    });
    expect(vscodeRes.ok).toBe(true);
    expect(vscodeRes.status).toBe("connected");
    const vscodeRaw = readFileSync(vscodePath, "utf8");
    expect(vscodeRaw).toContain("// Existing user config");
    expect(vscodeRaw).toContain('"open-artifacts"');

    // 3. Codex TOML -> connected after probe pass, preserving comments & inline tables.
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      "# Keep Codex comment\nfeatures = { fast = true }\n",
    );
    const codexRes = await connectConnector("codex", {
      platform: testPlatform,
      env: hostEnv,
      entry: mcpEntry,
      verifyHandshake: async () => ({ ok: true }),
    });
    expect(codexRes.ok).toBe(true);
    expect(codexRes.status).toBe("connected");
    const codexRaw = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(codexRaw).toContain("# Keep Codex comment");
    expect(codexRaw).toContain("features = { fast = true }");
    expect(codexRaw).toContain("open-artifacts");

    // 4. Symlink target fails cleanly with actionable manualSnippet and never touches victim.
    const victim = join(home, "victim.txt");
    writeFileSync(victim, "safe");
    mkdirSync(join(home, ".cursor"), { recursive: true });
    let createdSymlink = false;
    try {
      symlinkSync(victim, join(home, ".cursor", "mcp.json"));
      createdSymlink = true;
    } catch {
      // Non-privileged Windows environments without Developer Mode may disallow file symlinks.
    }
    if (createdSymlink) {
      const symRes = await connectConnector("cursor", {
        platform: testPlatform,
        env: hostEnv,
        entry: mcpEntry,
        verifyHandshake: async () => ({ ok: true }),
      });
      expect(symRes.ok).toBe(false);
      expect(symRes.status).toBe("failed");
      if (!symRes.ok) {
        expect(symRes.manualSnippet).toContain("open-artifacts");
      }
      expect(readFileSync(victim, "utf8")).toBe("safe");
    }

    // 5. Failed live handshake rolls back newly created file (deletes it) and prevents false-positive connected state.
    const antigravityPath = join(
      home,
      ".gemini",
      "antigravity",
      "mcp_config.json",
    );
    const probeFail = await connectConnector("antigravity", {
      platform: testPlatform,
      env: hostEnv,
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
    expect(existsSync(antigravityPath)).toBe(false);

    // 6. Failed live handshake rolls back modified existing config to its exact original contents.
    const claudeCodePath = join(home, ".claude.json");
    const originalClaudeCode =
      '{\n  // Keep existing Claude Code config\n  "mcpServers": {}\n}\n';
    writeFileSync(claudeCodePath, originalClaudeCode);
    const probeFailExisting = await connectConnector("claude-code", {
      platform: testPlatform,
      env: hostEnv,
      entry: mcpEntry,
      verifyHandshake: async () => ({
        ok: false,
        error: "handshake refused",
      }),
    });
    expect(probeFailExisting.ok).toBe(false);
    expect(probeFailExisting.status).toBe("failed");
    expect(readFileSync(claudeCodePath, "utf8")).toBe(originalClaudeCode);
  });
});
