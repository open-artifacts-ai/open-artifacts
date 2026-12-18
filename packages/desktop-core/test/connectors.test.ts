import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNoPlaintextSecrets,
  CONNECTOR_IDS,
  CONNECTOR_REGISTRY,
  CorruptConfigError,
  mergeJsonMcpConfig,
  PlaintextSecretError,
  resolveConnectorConfigPath,
  SymlinkRefusedError,
  writeConnectorConfigAtomic,
} from "../src/connectors.ts";

describe("model- and harness-independent Connector Registry", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "oa-desktop-conn-"));
    tempDirs.push(dir);
    return dir;
  }

  it.each(["backup", "source"])(
    "stops a repair if the %s changes after backup verification",
    (which) => {
      const path = join(makeTempDir(), "config.json");
      writeFileSync(path, "broken");
      expect(() =>
        writeConnectorConfigAtomic(path, "{}", {
          expectedRaw: "broken",
          backupSuffix: ".oa-backup-1234",
          onBackupVerified: (backup) => {
            expect(readFileSync(backup, "utf8")).toBe("broken");
            writeFileSync(which === "backup" ? backup : path, "edited");
          },
        }),
      ).toThrow();
      expect(readFileSync(path, "utf8")).toBe(
        which === "backup" ? "broken" : "edited",
      );
    },
  );

  it("registers supported local and remote connectors including VS Code and Claude Desktop", () => {
    expect(CONNECTOR_IDS).toContain("claude-desktop");
    expect(CONNECTOR_IDS).toContain("vscode");
    expect(CONNECTOR_IDS).toContain("cursor");
    expect(CONNECTOR_IDS).toContain("claude-code");
    expect(CONNECTOR_IDS).toContain("codex");
    expect(CONNECTOR_IDS).toContain("antigravity");
    expect(CONNECTOR_IDS).toContain("chatgpt");
    expect(CONNECTOR_IDS).toContain("gemini");
    expect(CONNECTOR_IDS).toContain("opencode");
    expect(CONNECTOR_IDS).toContain("windsurf");
    for (const id of ["pi", "hermes"]) expect(CONNECTOR_IDS).not.toContain(id);
    expect(CONNECTOR_REGISTRY.length).toBe(CONNECTOR_IDS.length);
  });

  it.each([
    ["darwin", "/Users/Jo Doe", "/Users/Jo Doe/.config/opencode/opencode.json"],
    ["linux", "/home/jo", "/home/jo/.config/opencode/opencode.json"],
    [
      "win32",
      "C:\\Users\\Jo Doe",
      "C:\\Users\\Jo Doe\\.config\\opencode\\opencode.json",
    ],
  ] as const)(
    "keeps OpenCode in the %s user profile regardless of AppData",
    (platform, homeDir, expected) => {
      expect(
        resolveConnectorConfigPath("opencode", platform, {
          homeDir,
          appData: "D:\\Roaming",
        }),
      ).toBe(expected);
    },
  );

  it("resolves static per-OS config paths on macOS and Windows and returns null for remote-only apps", () => {
    expect(
      resolveConnectorConfigPath("claude-desktop", "darwin", {
        homeDir: "/Users/leo",
      }),
    ).toBe(
      "/Users/leo/Library/Application Support/Claude/claude_desktop_config.json",
    );

    expect(
      resolveConnectorConfigPath("claude-desktop", "win32", {
        homeDir: "C:\\Users\\leo",
        appData: "C:\\Users\\leo\\AppData\\Roaming",
      }),
    ).toBe(
      "C:\\Users\\leo\\AppData\\Roaming\\Claude\\claude_desktop_config.json",
    );

    expect(
      resolveConnectorConfigPath("vscode", "darwin", {
        homeDir: "/Users/leo",
      }),
    ).toBe("/Users/leo/Library/Application Support/Code/User/mcp.json");

    expect(
      resolveConnectorConfigPath("vscode", "win32", {
        homeDir: "C:\\Users\\leo",
        appData: "C:\\Users\\leo\\AppData\\Roaming",
      }),
    ).toBe("C:\\Users\\leo\\AppData\\Roaming\\Code\\User\\mcp.json");

    expect(
      resolveConnectorConfigPath("cursor", "darwin", { homeDir: "/Users/leo" }),
    ).toBe("/Users/leo/.cursor/mcp.json");

    expect(
      resolveConnectorConfigPath("codex", "darwin", { homeDir: "/Users/leo" }),
    ).toBe("/Users/leo/.codex/config.toml");

    expect(
      resolveConnectorConfigPath("antigravity", "darwin", {
        homeDir: "/Users/leo",
      }),
    ).toBe("/Users/leo/.gemini/config/mcp_config.json");

    expect(
      resolveConnectorConfigPath("chatgpt", "darwin", {
        homeDir: "/Users/leo",
      }),
    ).toBeNull();

    expect(() =>
      resolveConnectorConfigPath("claude-desktop", "darwin", {
        homeDir: "relative/home",
      }),
    ).toThrow();
  });

  it("rejects common secret env/header keys, PATs, Bearer/Basic headers, cookies, JWTs, and URL creds without false-positiving max_tokens", () => {
    expect(() =>
      assertNoPlaintextSecrets({
        command: "/Applications/OpenArtifacts/OpenArtifacts",
        args: ["mcp", "claude"],
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16384",
        },
        max_tokens: 4096,
        maxTokens: "4096",
        max_completion_tokens: "8192",
      }),
    ).not.toThrow();

    const badEntries = [
      { headers: { Authorization: "Bearer secret123" } },
      { headers: { "Proxy-Authorization": "Basic dXNlcjpwYXNz" } },
      { headers: { Cookie: "session=abc123" } },
      { env: { OA_API_TOKEN: "anything" } },
      { env: { GITHUB_TOKEN: "ghp_1234567890" } },
      { env: { ANTHROPIC_API_KEY: "sk-ant-123" } },
      { env: { OPENAI_API_KEY: "sk-openai-123" } },
      { env: { NPM_TOKEN: "npm_12345" } },
      { env: { SLACK_BOT_TOKEN: "xoxb-12345" } },
      { env: { private_key: "-----BEGIN PRIVATE KEY-----" } },
      { env: { X_API_KEY: "key-123" } },
      { env: { PGPASSWORD: "db-password-123" } },
      { env: { apikey: "plain-api-key" } },
      { env: { clientsecret: "oauth-client-secret" } },
      { env: { accesstoken: "oauth-access-token" } },
      { env: { password_hash: "scrypt$12345" } },
      { env: { SECRET_VALUE: "top-secret" } },
      { args: ["--token", "oa_pat_AbCdEf1234567890"] },
      { url: "https://user:pass@artifacts.example.com/mcp" },
      {
        args: [
          "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
        ],
      },
    ];
    for (const entry of badEntries) {
      expect(() => assertNoPlaintextSecrets(entry)).toThrow(
        PlaintextSecretError,
      );
    }
  });

  it("merges JSON and JSONC (VS Code comments & trailing commas) MCP configs preserving siblings and idempotency", () => {
    const existing = JSON.stringify(
      {
        theme: "dark",
        mcpServers: {
          github: { command: "npx", args: ["-y", "github-mcp"] },
        },
      },
      null,
      2,
    );

    const oaEntry = {
      command: "/Applications/Open Artifacts.app/Contents/MacOS/Open Artifacts",
      args: ["/resources/runtime/oa-bus.mjs", "mcp", "claude"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };

    const first = mergeJsonMcpConfig(existing, {
      rootKey: "mcpServers",
      serverName: "open-artifacts",
      entry: oaEntry,
    });
    expect(first.changed).toBe(true);
    const parsed = JSON.parse(first.nextRaw);
    expect(parsed.theme).toBe("dark");
    expect(parsed.mcpServers.github).toEqual({
      command: "npx",
      args: ["-y", "github-mcp"],
    });
    expect(parsed.mcpServers["open-artifacts"]).toEqual(oaEntry);

    // Idempotent second run reports changed: false.
    const second = mergeJsonMcpConfig(first.nextRaw, {
      rootKey: "mcpServers",
      serverName: "open-artifacts",
      entry: oaEntry,
    });
    expect(second.changed).toBe(false);

    // VS Code JSONC with line comments, block comments, trailing commas, and https:// inside strings.
    const vscodeJsonc = `{
      // User's existing VS Code MCP config
      "servers": {
        /* Keep this server intact */
        "docs": {
          "type": "http",
          "url": "https://docs.example.com/mcp",
        },
      },
    }`;
    const vscode = mergeJsonMcpConfig(vscodeJsonc, {
      rootKey: "servers",
      serverName: "open-artifacts",
      entry: { type: "http", url: "https://artifacts.example.com/mcp" },
    });
    expect(vscode.changed).toBe(true);
    expect(JSON.parse(vscode.nextRaw)).toEqual({
      servers: {
        docs: {
          type: "http",
          url: "https://docs.example.com/mcp",
        },
        "open-artifacts": {
          type: "http",
          url: "https://artifacts.example.com/mcp",
        },
      },
    });
  });

  it("refuses corrupt JSON, prototype-polluting serverName, or non-object root instead of clobbering user config", () => {
    expect(() =>
      mergeJsonMcpConfig("{ broken json", {
        rootKey: "mcpServers",
        serverName: "open-artifacts",
        entry: { url: "https://artifacts.example.com/mcp" },
      }),
    ).toThrow(CorruptConfigError);

    expect(() =>
      mergeJsonMcpConfig('{"mcpServers": ["not-an-object"]}', {
        rootKey: "mcpServers",
        serverName: "open-artifacts",
        entry: { url: "https://artifacts.example.com/mcp" },
      }),
    ).toThrow(CorruptConfigError);

    for (const badName of [
      "__proto__",
      "constructor",
      "prototype",
      "bad/name",
    ]) {
      expect(() =>
        mergeJsonMcpConfig("{}", {
          rootKey: "mcpServers",
          serverName: badName,
          entry: { url: "https://artifacts.example.com/mcp" },
        }),
      ).toThrow();
    }
  });

  it("writes atomically, preserves the original backup, and refuses target/backup symlinks and directories", () => {
    const dir = makeTempDir();
    const target = join(dir, "nested", "claude_desktop_config.json");

    writeConnectorConfigAtomic(target, '{"mcpServers":{}}\n');
    expect(readFileSync(target, "utf8")).toBe('{"mcpServers":{}}\n');
    if (process.platform !== "win32") {
      expect(statSync(target).mode & 0o777).toBe(0o600);
    }

    // Second write creates .oa-backup preserving original content.
    writeConnectorConfigAtomic(target, '{"mcpServers":{"a":{}}}\n');
    expect(readFileSync(target, "utf8")).toBe('{"mcpServers":{"a":{}}}\n');
    expect(existsSync(`${target}.oa-backup`)).toBe(true);
    expect(readFileSync(`${target}.oa-backup`, "utf8")).toBe(
      '{"mcpServers":{}}\n',
    );
    if (process.platform !== "win32") {
      expect(statSync(`${target}.oa-backup`).mode & 0o777).toBe(0o600);
    }

    // Third write must NOT overwrite the original pre-OA .oa-backup!
    writeConnectorConfigAtomic(target, '{"mcpServers":{"a":{},"b":{}}}\n');
    expect(readFileSync(target, "utf8")).toBe(
      '{"mcpServers":{"a":{},"b":{}}}\n',
    );
    expect(readFileSync(`${target}.oa-backup`, "utf8")).toBe(
      '{"mcpServers":{}}\n',
    );

    // Planted symlink at backup path must be refused without touching symlink target.
    const cfgWithBackupLink = join(dir, "cfg-backup-link.json");
    const victimFile = join(dir, "victim.txt");
    writeFileSync(cfgWithBackupLink, '{"orig":true}\n');
    writeFileSync(victimFile, "do-not-touch");
    symlinkSync(victimFile, `${cfgWithBackupLink}.oa-backup`);
    expect(() =>
      writeConnectorConfigAtomic(cfgWithBackupLink, '{"next":true}\n'),
    ).toThrow(SymlinkRefusedError);
    expect(readFileSync(victimFile, "utf8")).toBe("do-not-touch");

    // Directory target must be refused.
    const dirTarget = join(dir, "config-dir");
    mkdirSync(dirTarget);
    expect(() => writeConnectorConfigAtomic(dirTarget, "{}\n")).toThrow();

    // Symlink target must be refused.
    const realTarget = join(dir, "real.json");
    const linkTarget = join(dir, "link.json");
    writeFileSync(realTarget, "{}");
    symlinkSync(realTarget, linkTarget);
    expect(() => writeConnectorConfigAtomic(linkTarget, '{"x":1}\n')).toThrow(
      SymlinkRefusedError,
    );
  });
});
