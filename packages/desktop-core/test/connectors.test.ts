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

  it("registers all 10 model/harness connectors including VS Code and Claude Desktop", () => {
    expect(CONNECTOR_IDS).toContain("claude-desktop");
    expect(CONNECTOR_IDS).toContain("vscode");
    expect(CONNECTOR_IDS).toContain("cursor");
    expect(CONNECTOR_IDS).toContain("claude-code");
    expect(CONNECTOR_IDS).toContain("codex");
    expect(CONNECTOR_IDS).toContain("antigravity");
    expect(CONNECTOR_IDS).toContain("chatgpt");
    expect(CONNECTOR_IDS).toContain("pi");
    expect(CONNECTOR_IDS).toContain("opencode");
    expect(CONNECTOR_IDS).toContain("hermes");
    expect(CONNECTOR_REGISTRY.length).toBe(CONNECTOR_IDS.length);
  });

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
    ).toBe("/Users/leo/.gemini/antigravity/mcp_config.json");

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

  it("rejects plaintext tokens, PATs, Bearer/Basic headers, cookies, JWTs, and URL credentials without false-positiving max_tokens", () => {
    expect(() =>
      assertNoPlaintextSecrets({
        command: "/Applications/OpenArtifacts/OpenArtifacts",
        args: ["mcp", "claude"],
        env: { ELECTRON_RUN_AS_NODE: "1" },
        max_tokens: 4096,
      }),
    ).not.toThrow();

    const badEntries = [
      { headers: { Authorization: "Bearer secret123" } },
      { headers: { "Proxy-Authorization": "Basic dXNlcjpwYXNz" } },
      { headers: { Cookie: "session=abc123" } },
      { env: { OA_API_TOKEN: "anything" } },
      { env: { X_API_KEY: "key-123" } },
      { args: ["--token", "oa_pat_AbCdEf1234567890"] },
      { url: "https://user:pass@artifacts.leourbina.com/mcp" },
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

  it("merges JSON MCP configs preserving unrelated keys, sibling servers, and idempotency", () => {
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

    // VS Code uses "servers" root key cleanly on empty/null config.
    const vscode = mergeJsonMcpConfig(null, {
      rootKey: "servers",
      serverName: "open-artifacts",
      entry: { type: "http", url: "https://artifacts.leourbina.com/mcp" },
    });
    expect(vscode.changed).toBe(true);
    expect(JSON.parse(vscode.nextRaw)).toEqual({
      servers: {
        "open-artifacts": {
          type: "http",
          url: "https://artifacts.leourbina.com/mcp",
        },
      },
    });
  });

  it("refuses corrupt JSON, prototype-polluting serverName, or non-object root instead of clobbering user config", () => {
    expect(() =>
      mergeJsonMcpConfig("{ broken json", {
        rootKey: "mcpServers",
        serverName: "open-artifacts",
        entry: { url: "https://artifacts.leourbina.com/mcp" },
      }),
    ).toThrow(CorruptConfigError);

    expect(() =>
      mergeJsonMcpConfig('{"mcpServers": ["not-an-object"]}', {
        rootKey: "mcpServers",
        serverName: "open-artifacts",
        entry: { url: "https://artifacts.leourbina.com/mcp" },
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
          entry: { url: "https://artifacts.leourbina.com/mcp" },
        }),
      ).toThrow();
    }
  });

  it("writes atomically, preserves the original backup across repeated updates, and refuses symlinks and directories", () => {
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

    // Third write must NOT overwrite the original pre-OA .oa-backup!
    writeConnectorConfigAtomic(target, '{"mcpServers":{"a":{},"b":{}}}\n');
    expect(readFileSync(target, "utf8")).toBe(
      '{"mcpServers":{"a":{},"b":{}}}\n',
    );
    expect(readFileSync(`${target}.oa-backup`, "utf8")).toBe(
      '{"mcpServers":{}}\n',
    );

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
