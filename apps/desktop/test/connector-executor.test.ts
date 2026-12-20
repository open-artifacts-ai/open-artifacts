import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertNoPlaintextSecrets,
  type ConnectorId,
  CorruptConfigError,
  PlaintextSecretError,
  resolveConnectorConfigPath,
} from "@oa/desktop-core";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  desktopMemoryEntry,
  desktopProxyEntry,
} from "../src/main/bus-launcher.ts";
import {
  adapterFiles,
  bundledProxy,
  connectConnector,
  type DetectConnectorsOptions,
  detectConnectors,
  disconnectConnector,
  mergeTomlMcpConfig,
  proxyTarget,
  setupEntry,
  withAttempt,
} from "../src/main/connector-executor.ts";
import {
  applyConnectorOutcomes,
  outcomeFromConnectResult,
} from "../src/renderer/connector-outcomes.ts";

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

  it("takes one original of hook settings and refuses writes across sessions", () => {
    const homeDir = makeTempDir();
    const path = join(homeDir, "settings.json");
    let active = true;
    const files = adapterFiles({ homeDir }, () => active);
    files.backup(path);
    expect(existsSync(`${path}.oa-backup.orig`)).toBe(false);
    const original = '{"theme":"dark"}\n';
    writeFileSync(path, original);
    files.backup(path);
    writeFileSync(path, '{"theme":"light"}\n');
    files.backup(path);
    expect(readFileSync(`${path}.oa-backup.orig`, "utf8")).toBe(original);
    expect(readFileSync(path, "utf8")).toContain("light");
    expect(readdirSync(homeDir)).toHaveLength(2);
    active = false;
    expect(() => files.backup(path)).toThrow(/Workspace changed/);
  });

  it.each([
    { url: "https://another.example/mcp" },
    { command: "custom", args: ["--keep"] },
  ])(
    "preserves a connection changed after the scan or confirmation (%j)",
    async (entry) => {
      const homeDir = makeTempDir();
      const opts: DetectConnectorsOptions = {
        env: { homeDir },
        platform: process.platform === "win32" ? "win32" : "darwin",
        mcpUrl: "https://team.example/mcp",
      };
      const file = join(homeDir, ".cursor", "mcp.json");
      mkdirSync(dirname(file));
      const bytes = JSON.stringify({ mcpServers: { "open-artifacts": entry } });
      writeFileSync(file, bytes);
      expect(
        (
          await connectConnector("cursor", {
            ...opts,
            entry: { url: opts.mcpUrl },
            onlyIfAbsent: true,
          })
        ).ok,
      ).toBe(false);
      expect((await disconnectConnector("cursor", opts, opts)).ok).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(bytes);
    },
  );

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

  it("isolates macOS bundle discovery while retaining home profile detection", () => {
    const homeDir = makeTempDir();
    const applicationsDir = join(homeDir, "Applications");
    // Windows temp paths require the Windows resolver, which ignores .app bundles.
    const platform = process.platform === "win32" ? "win32" : "darwin";
    const rows = detectConnectors({
      platform,
      env: { homeDir, appData: join(homeDir, "AppData", "Roaming") },
      mcpUrl: "https://artifacts.example.com/mcp",
      applicationsDir,
      installedAppPaths: new Set([
        join("/Applications", "Antigravity.app"),
        join(applicationsDir, "Visual Studio Code.app"),
        join(homeDir, ".codex"),
      ]),
    });
    expect(
      rows
        .filter((row) => row.detected)
        .map((row) => row.id)
        .sort(),
    ).toEqual(platform === "win32" ? ["codex"] : ["codex", "vscode"]);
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
      mcpUrl: "https://artifacts.example.com/mcp",
      platform: testPlatform,
      env: { homeDir: home, appData },
      installedAppPaths: new Set([
        "/Applications/Claude.app",
        "/Applications/Visual Studio Code.app",
      ]),
    });

    const byId = new Map(detected.map((d) => [d.id, d]));
    expect(byId.get("cursor")?.detected).toBe(true);
    expect(byId.get("cursor")?.status).toBe("installed");
    expect(byId.get("codex")?.detected).toBe(true);
    expect(byId.get("codex")?.status).toBe("installed");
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

    // 1. Claude Desktop -> verified after backup-first atomic write + probe pass.
    const claudeRes = await connectConnector("claude-desktop", {
      platform: testPlatform,
      env: hostEnv,
      entry: mcpEntry,
      verifyHandshake: async () => ({ ok: true }),
    });
    expect(claudeRes.ok).toBe(true);
    expect(claudeRes.status).toBe("connected");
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

    // 5. A timeout keeps settings without claiming a connection.
    const antigravityPath = resolveConnectorConfigPath(
      "antigravity",
      testPlatform,
      hostEnv,
    ) as string;
    const probeFail = await connectConnector("antigravity", {
      platform: testPlatform,
      env: hostEnv,
      entry: mcpEntry,
      verifyHandshake: async () => ({
        ok: false,
        error: "MCP initialize timed out",
      }),
    });
    expect(probeFail).toMatchObject({
      ok: false,
      error: "MCP initialize timed out",
    });
    expect(existsSync(antigravityPath)).toBe(true);
    // 6. A rejected handshake preserves the entry and existing comments.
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
    expect(probeFailExisting).toMatchObject({
      ok: false,
      error: "handshake refused",
    });
    expect(readFileSync(claudeCodePath, "utf8")).toContain(
      "Keep existing Claude Code config",
    );
  });
});

/**
 * Each local app uses the same stdio launcher with its own native entry shape.
 * Each `<app>.before` fixture is a config a person already has, and each
 * `<app>.golden` is that same file after Connect, byte for byte.
 */
describe("connector executor: the entry each AI app accepts (golden files)", () => {
  const FIXTURES = join(
    dirname(fileURLToPath(import.meta.url)),
    "fixtures",
    "connector-configs",
  );
  const MCP_URL = "https://artifacts.example.com/mcp";
  const proxy = {
    command: "oa-bus",
    args: ["mcp", "open-artifacts", "--instance", new URL(MCP_URL).origin],
  };
  const testPlatform: NodeJS.Platform =
    process.platform === "win32" ? "win32" : "darwin";
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeHome(): { homeDir: string; appData: string } {
    const homeDir = mkdtempSync(join(tmpdir(), "oa-desktop-conn-golden-"));
    tempDirs.push(homeDir);
    return { homeDir, appData: join(homeDir, "AppData", "Roaming") };
  }

  /** A checkout may hand the fixtures over with CRLF line ends. */
  function fixture(name: string): string {
    return readFileSync(join(FIXTURES, name), "utf8").replaceAll("\r\n", "\n");
  }

  function seedConfig(
    id: ConnectorId,
    env: { homeDir: string; appData: string },
    raw: string,
  ): string {
    const configPath = resolveConnectorConfigPath(
      id,
      testPlatform,
      env,
    ) as string;
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, raw);
    return configPath;
  }

  it.skipIf(process.platform === "win32")(
    "ignores a bare macOS Cursor profile and detects the user Applications bundle",
    () => {
      const env = makeHome();
      const profile = join(env.homeDir, ".cursor");
      const app = join(env.homeDir, "Applications", "Cursor.app");
      const installedAppPaths = new Set([profile]);
      const cursor = () =>
        detectConnectors({
          env,
          platform: "darwin",
          installedAppPaths,
          mcpUrl: MCP_URL,
        }).find((row) => row.id === "cursor");
      expect(cursor()).toMatchObject({
        detected: false,
        status: "not_installed",
      });
      installedAppPaths.add(app);
      expect(cursor()).toMatchObject({ detected: true, status: "installed" });
    },
  );

  it("uses the supplied macOS home when it cannot be canonicalized", () => {
    const profile = join(makeHome().homeDir, "absent");
    expect(
      proxyTarget(
        { command: "oa-bus", args: ["mcp-artifacts"] },
        {
          env: { homeDir: profile },
          platform: "darwin",
          mcpUrl: MCP_URL,
        },
      ),
    ).toBe("primary");
  });

  function desktopRuntime(home: string, dir: string, origin: string) {
    const windows = testPlatform === "win32";
    const root = join(
      home,
      dir,
      ...(windows ? [] : ["Open Artifacts.app", "Contents"]),
    );
    return {
      command: windows
        ? join(root, "Open Artifacts.exe")
        : join(root, "MacOS", "Open Artifacts"),
      args: [
        join(
          root,
          windows ? "resources" : "Resources",
          "runtime",
          "oa-bus.mjs",
        ),
        "mcp",
        "open-artifacts",
        "--instance",
        origin,
      ],
      env: { ELECTRON_RUN_AS_NODE: "1", OA_BUS_HOME: join(home, ".oa-bus") },
    };
  }

  it.each([
    "claude-desktop",
    "cursor",
    "vscode",
    "claude-code",
    "codex",
    "antigravity",
  ] as const)(
    "%s leaves a moved Desktop proxy on a sibling workspace intact",
    async (id) => {
      const env = makeHome();
      const old = desktopRuntime(
        env.homeDir,
        "previous",
        "https://old.example",
      );
      const desktopEntry = desktopRuntime(
        env.homeDir,
        "current",
        new URL(MCP_URL).origin,
      );
      const opts = {
        platform: testPlatform,
        env,
        mcpUrl: MCP_URL,
        desktopEntry,
      };
      const detect = () => detectConnectors(opts).find((row) => row.id === id);
      const save = (attempt: string) =>
        connectConnector(id, {
          ...opts,
          workspace: opts,
          expectedStamp: detect()?.stamp,
          entry: setupEntry(id, opts, attempt),
        });
      const first = await connectConnector(id, {
        ...opts,
        entry: withAttempt(bundledProxy(id, old), crypto.randomUUID()),
      });
      expect(first.ok).toBe(true);
      const file = first.configPath as string;
      const before = readFileSync(file, "utf8");
      expect(detect()).toMatchObject({
        status: "installed",
        workspaceHost: "old.example",
      });
      const attempt = crypto.randomUUID();
      expect(() =>
        setupEntry(id, { ...opts, desktopEntry: undefined }, attempt),
      ).toThrow("launcher");
      expect(await save(attempt)).toMatchObject({
        ok: true,
        changed: true,
      });
      expect(detect()).toMatchObject({ desktopManaged: true, attempt });
      const backup = readdirSync(dirname(file)).find((f) =>
        f.endsWith(".oa-backup.orig"),
      );
      expect(readFileSync(join(dirname(file), backup as string), "utf8")).toBe(
        before,
      );
      const next = crypto.randomUUID();
      expect((await save(next)).ok).toBe(true);
      expect(detect()?.attempt).toBe(next);
      expect(readFileSync(file, "utf8")).toContain("old.example");
      expect(parseServers(id, readFileSync(file, "utf8"))).toHaveProperty(
        "open-artifacts-artifacts",
      );
      expect(await disconnectConnector(id, opts, opts)).toMatchObject({
        ok: true,
      });
      expect(parseServers(id, readFileSync(file, "utf8"))).toEqual(
        parseServers(id, before),
      );
    },
  );

  it("refuses custom commands even when they carry Desktop environment markers", async () => {
    const env = makeHome();
    const old = desktopRuntime(env.homeDir, "old", "https://old.example");
    const desktopEntry = desktopRuntime(
      env.homeDir,
      "current",
      new URL(MCP_URL).origin,
    );
    const opts = { platform: testPlatform, env, mcpUrl: MCP_URL, desktopEntry };
    const proxy = withAttempt(
      bundledProxy("cursor", old),
      crypto.randomUUID(),
    ) as Record<string, unknown>;
    for (const patch of [
      { command: "oa-bus" },
      { command: join(env.homeDir, "my-wrapper") },
      { args: [join(env.homeDir, "user.js"), ...old.args.slice(1)] },
      {
        env: {
          ...(proxy.env as object),
          OA_BUS_HOME: join(env.homeDir, "other"),
        },
      },
      { env: { ...(proxy.env as object), OA_DESKTOP_CLIENT: "vscode" } },
      { env: { ...(proxy.env as object), CUSTOM: "setting" } },
      { disabled: true },
    ]) {
      const raw = JSON.stringify({
        mcpServers: { "open-artifacts": { ...proxy, ...patch } },
      });
      const file = seedConfig("cursor", env, raw);
      expect(
        detectConnectors(opts).find((r) => r.id === "cursor")?.desktopManaged,
      ).toBeFalsy();
      expect(
        (
          await connectConnector("cursor", {
            ...opts,
            entry: withAttempt(
              bundledProxy("cursor", desktopEntry),
              crypto.randomUUID(),
            ),
          })
        ).ok,
      ).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(raw);
    }
  });

  it("recognizes the Windows CLI layout without trusting a different home, an adapter or a lookalike", () => {
    const options = {
      platform: "win32" as const,
      env: { homeDir: "C:\\Users\\Sam" },
      mcpUrl: MCP_URL,
    };
    const command = "c:/users/sam/.oa-bus/bin/node.exe";
    const script = "C:\\Users\\Sam\\.oa-bus\\bin\\dist\\index.js";
    const origin = new URL(MCP_URL).origin;
    const args = [script, "mcp-artifacts", "--instance", origin];
    expect(proxyTarget({ command, args }, options)).toBe(origin);
    expect(
      proxyTarget(
        { command: "oa-bus.cmd", args: ["mcp", "open-artifacts"] },
        options,
      ),
    ).toBe("primary");
    for (const entry of [
      { command: "fake.exe", args },
      { command, args, env: { OA_BUS_HOME: "C:\\Temp" } },
      { command, args: [script, "mcp", "codex"] },
      { command, args: [script, "mcp-memory", "--instance", origin] },
      { command, args: [...args, "--home", "x"] },
      { command, args, disabled: true },
      { command, args: [...args.slice(0, 3), MCP_URL] },
      { command, args, env: { NODE_OPTIONS: "--require x" } },
    ])
      expect(proxyTarget(entry, options)).toBeUndefined();
  });

  it.each([
    "claude-desktop",
    "cursor",
    "vscode",
    "claude-code",
    "codex",
    "antigravity",
  ] as const)(
    "%s recognizes live matching proxies, preserves them on Connect and isolates stale/disabled entries",
    async (id) => {
      const env = makeHome();
      const origin = new URL(MCP_URL).origin;
      const options = {
        env,
        platform: testPlatform,
        mcpUrl: MCP_URL,
      };
      const root =
        id === "vscode"
          ? "servers"
          : id === "codex"
            ? "mcp_servers"
            : "mcpServers";
      const save = (entry: Record<string, unknown>) => {
        const data = { [root]: { "open-artifacts": entry } };
        return seedConfig(
          id,
          env,
          id === "codex" ? stringifyToml(data) : JSON.stringify(data),
        );
      };
      const entry = {
        command: "oa-bus",
        args: ["mcp-artifacts", "--instance", origin],
        disabled: false,
      };
      const file = save(entry);
      const before = readFileSync(file, "utf8");
      const detect = (opts: DetectConnectorsOptions = options) =>
        detectConnectors(opts).find((r) => r.id === id);
      expect(detect()?.status).toBe("settings_added");
      const write = () =>
        connectConnector(id, {
          ...options,
          entry:
            id === "claude-desktop"
              ? { command: "electron", args: ["test"] }
              : { command: "custom", args: [] },
        });
      expect((await write()).ok).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(before);
      const attempt = crypto.randomUUID();
      save({ ...entry, env: { OA_DESKTOP_SETUP: attempt } });
      expect(detect()).toMatchObject({
        attempt,
        status: "settings_added",
      });
      for (const override of [
        { args: ["mcp-artifacts", "--instance", "https://elsewhere.test"] },
        { disabled: true },
        { command: "lookalike" },
        { url: MCP_URL },
        { env: { OA_BUS_HOME: "other" } },
      ]) {
        save({ ...entry, ...override });
        expect(detect()?.status).not.toBe("connected");
        const original = readFileSync(file, "utf8");
        expect((await write()).ok).toBe(false);
        expect(readFileSync(file, "utf8")).toBe(original);
      }
      save({ ...entry, args: ["mcp", "open-artifacts"] });
      expect(detect({ ...options, primaryOrigin: origin })?.status).toBe(
        "settings_added",
      );
      expect(
        detect({ ...options, primaryOrigin: "https://other.example" })?.status,
      ).not.toBe("connected");
    },
  );

  it.each([
    ["claude-code", ".claude.json"],
    ["claude-desktop", "Claude/claude_desktop_config.json"],
    ["vscode", "Code/User/mcp.json"],
    ["codex", ".codex/config.toml"],
    ["antigravity", ".gemini/config/mcp_config.json"],
    ["opencode", ".config/opencode/opencode.json"],
    ["windsurf", ".codeium/windsurf/mcp_config.json"],
    ["cursor", ".cursor/mcp.json"],
  ] as const)(
    "%s adds, repairs and removes only the signed-in workspace’s pair (#4889)",
    async (id, suffix) => {
      const appData = id === "claude-desktop" || id === "vscode";
      for (const platform of ["darwin", "win32"] as const) {
        const windows = platform === "win32";
        const home = windows ? "C:\\Users\\Ada" : "/Users/Ada";
        const roaming = `${home}\\AppData\\Roaming`;
        const base = !appData
          ? home
          : windows
            ? roaming
            : `${home}/Library/Application Support`;
        const path = resolveConnectorConfigPath(id, platform, {
          homeDir: home,
          appData: roaming,
        });
        expect(path).toBe(
          windows
            ? `${base}\\${suffix.replaceAll("/", "\\")}`
            : `${base}/${suffix}`,
        );
        expect(
          desktopMemoryEntry(
            home,
            "https://hq.example",
            "a".repeat(64),
            platform,
          ).command.endsWith(windows ? "node.exe" : "node"),
        ).toBe(true);
      }

      const env = makeHome();
      const busHome = join(env.homeDir, ".oa-bus");
      const file = seedConfig(
        id,
        env,
        id === "codex" ? 'model = "test"\n' : "{}",
      );
      const servers = () => {
        const raw = readFileSync(file, "utf8");
        if (id === "codex") return parseToml(raw).mcp_servers ?? {};
        if (id === "opencode") return JSON.parse(raw).mcp?.servers ?? {};
        return (
          JSON.parse(raw)[id === "vscode" ? "servers" : "mcpServers"] ?? {}
        );
      };
      const app = (origin: string, profile: string) => {
        const workspace = {
          env,
          platform: testPlatform,
          mcpUrl: `${origin}/mcp`,
          desktopEntry: desktopProxyEntry(busHome, origin, testPlatform),
        };
        const entry = setupEntry(id, workspace, crypto.randomUUID());
        const memory = bundledProxy(
          id,
          desktopMemoryEntry(busHome, origin, profile, testPlatform),
        );
        const install = async (enabled: boolean) => {
          const row = detectConnectors(workspace).find((r) => r.id === id);
          const result = await connectConnector(id, {
            ...workspace,
            workspace,
            entry,
            memoryEntry: enabled ? memory : null,
            expectedStamp: row?.stamp,
          });
          expect(result).toMatchObject({ ok: true });
        };
        return {
          entry,
          memory,
          install,
          remove: async () => {
            expect(
              await disconnectConnector(id, workspace, workspace),
            ).toMatchObject({ ok: true, status: "disconnected" });
          },
        };
      };
      const a = app("https://personal.example", "a".repeat(64));
      const b = app("https://hq.open-artifacts.app", "b".repeat(64));
      const main = { "open-artifacts": a.entry };
      const first = { ...main, "open-artifacts-memory": a.memory };
      const second = {
        "open-artifacts-hq": b.entry,
        "open-artifacts-memory-hq": b.memory,
      };
      await a.install(false);
      expect(servers()).toEqual(main);
      await a.install(true);
      expect(servers()).toEqual(first);
      await b.install(true);
      await b.install(true);
      expect(servers()).toEqual({ ...first, ...second });
      await a.install(false);
      expect(servers()).toEqual({ ...main, ...second });
      await a.install(true);
      await b.remove();
      expect(servers()).toEqual(first);
      await a.remove();
      expect(servers()).toEqual({});
      if (id === "codex")
        expect(parseToml(readFileSync(file, "utf8")).model).toBe("test");
    },
  );

  it("protects the user's Memory entries and refuses changes between consent and commit", async () => {
    const env = makeHome();
    const origin = "https://hq.example";
    const busHome = join(env.homeDir, ".oa-bus");
    const workspace = {
      env,
      platform: testPlatform,
      mcpUrl: `${origin}/mcp`,
      desktopEntry: desktopProxyEntry(busHome, origin, testPlatform),
    };
    const launch = desktopMemoryEntry(
      busHome,
      origin,
      "f".repeat(64),
      testPlatform,
    );
    const memoryEntry = bundledProxy("cursor", launch);
    const keep = {
      "open-artifacts-memory": {
        command: "oa-bus",
        args: ["mcp-memory", "--instance", origin],
      },
      "open-artifacts-memory-hq": { ...memoryEntry, command: "custom" },
    };
    const file = seedConfig(
      "cursor",
      env,
      JSON.stringify({ mcpServers: keep }),
    );
    const servers = () => JSON.parse(readFileSync(file, "utf8")).mcpServers;
    const entry = setupEntry("cursor", workspace, crypto.randomUUID());
    const install = (expectedStamp?: string) =>
      connectConnector("cursor", {
        ...workspace,
        workspace,
        entry,
        memoryEntry,
        expectedStamp,
      });
    expect((await install()).ok).toBe(true);
    const key = "open-artifacts-memory-hq-2";
    expect(servers()).toEqual({
      ...keep,
      "open-artifacts": entry,
      [key]: memoryEntry,
    });
    const stamp = detectConnectors(workspace).find(
      (r) => r.id === "cursor",
    )?.stamp;
    const edited = { ...memoryEntry, custom: true };
    writeFileSync(
      file,
      JSON.stringify({ mcpServers: { ...servers(), [key]: edited } }),
    );
    expect((await install(stamp)).ok).toBe(false);
    expect((await disconnectConnector("cursor", workspace, workspace)).ok).toBe(
      true,
    );
    expect(servers()).toEqual({ ...keep, [key]: edited });
  });

  it.each(["claude-code", "vscode", "cursor"] as const)(
    "%s keeps the personal workspace and repairs the signed-in workspace under a stable key",
    async (id) => {
      const env = makeHome();
      const origin = "https://hq.open-artifacts.app";
      const other = "https://artifacts.leourbina.com";
      const workspace = {
        env,
        platform: testPlatform,
        desktopEntry: desktopProxyEntry(
          join(env.homeDir, ".oa-bus"),
          origin,
          testPlatform,
        ),
        mcpUrl: `${origin}/mcp`,
      };
      const root = id === "vscode" ? "servers" : "mcpServers";
      const existing = {
        "open-artifacts": { type: "http", url: `${other}/mcp` },
        docs: { command: "docs", args: ["--other"] },
        "unrelated.name": { url: `${origin}/docs` },
      };
      const raw = JSON.stringify({ [root]: existing }, null, 2);
      const path = seedConfig(id, env, raw);
      const servers = () => JSON.parse(readFileSync(path, "utf8"))[root];
      const detect = () =>
        detectConnectors(workspace).find((row) => row.id === id);
      const entry = setupEntry(id, workspace, crypto.randomUUID());
      const connect = () =>
        connectConnector(id, {
          ...workspace,
          workspace,
          entry,
          expectedStamp: detect()?.stamp,
        });
      expect(detect()).toMatchObject({
        status: "installed",
        workspaceHost: "artifacts.leourbina.com",
      });
      expect(await connect()).toMatchObject({ ok: true });
      expect(servers()).toEqual({ ...existing, "open-artifacts-hq": entry });
      expect(detect()).toMatchObject({
        desktopManaged: true,
        exact: true,
        workspaceHost: "artifacts.leourbina.com",
      });
      expect(await disconnectConnector(id, workspace, workspace)).toMatchObject(
        { ok: true },
      );
      expect(servers()).toEqual(existing);

      // Old Desktop lived under AppTranslocation. Its entry was renamed by
      // the user and there is also a second, legacy copy under a custom key.
      const moved = withAttempt(
        bundledProxy(
          id,
          desktopRuntime(env.homeDir, "AppTranslocation", origin),
        ),
        crypto.randomUUID(),
      );
      const name = "HQ (work).renamed";
      writeFileSync(
        path,
        JSON.stringify({ [root]: { ...existing, [name]: moved } }),
      );
      expect(detect()).toMatchObject({ desktopManaged: true, exact: false });
      expect(await connect()).toMatchObject({ ok: true });
      expect(servers()).toEqual({ ...existing, [name]: entry });
      writeFileSync(
        path,
        JSON.stringify({
          [root]: { ...servers(), old: { url: workspace.mcpUrl } },
        }),
      );
      expect(await disconnectConnector(id, workspace, workspace)).toMatchObject(
        { ok: true },
      );
      expect(servers()).toEqual(existing);
      expect(readFileSync(`${path}.oa-backup.orig`, "utf8")).toBe(raw);
    },
  );

  it.each([
    'mcp_servers = { "HQ.1" = {command="old"}, docs = {command="keep", args=["a", "b"]} }',
    'mcp_servers = { docs = {command="keep"}, "HQ.1" = {command="old",env={NAME="a,b"}}, next = {enabled=true} }',
    'mcp_servers = { docs = {command="keep"}, "HQ.1" = {command="old"} }',
    'mcp_servers = { "HQ.1" = {command="old"} }',
    '[mcp_servers]\n"HQ.1" = { command = "old" }\ndocs = {command="keep"}',
    'mcp_servers."HQ.1".command = "old"\nmcp_servers.docs.command = "keep"',
    '[mcp_servers."HQ.1"]\ncommand = "old"\n[mcp_servers."HQ.1".env]\nNAME = "a,b"\n[mcp_servers.docs]\ncommand = "keep"',
  ])(
    "updates and removes a single TOML server without rewriting its neighbors in %s",
    (source) => {
      const original = `# Before\n${source} # After\n`;
      const serverName = "HQ.1";
      const entry = {
        command: "node",
        args: ["a", "b"],
        env: { OA_BUS_HOME: "file path" },
      };
      const updated = mergeTomlMcpConfig(original, { serverName, entry });
      const result = mergeTomlMcpConfig(updated.nextRaw, {
        serverName,
        entry: {},
        remove: true,
      });
      const expected = parseToml(original).mcp_servers as Record<
        string,
        unknown
      >;
      delete expected[serverName];
      expect(parseToml(result.nextRaw).mcp_servers ?? {}).toEqual(expected);
      expect(result.nextRaw).toContain("# After");
      expect(result.nextRaw).toContain("# Before");
      expect(result.nextRaw).not.toContain("HQ.1");
    },
  );

  it.each(["vscode", "claude-code"] as const)(
    "migrates a legacy %s HTTP entry to a pinned stdio launch and rejects stale writes",
    async (id) => {
      const env = makeHome();
      const options = { env, platform: testPlatform, mcpUrl: MCP_URL };
      const root = id === "vscode" ? "servers" : "mcpServers";
      const entry = { url: MCP_URL, type: "http", timeout: 12000 };
      const raw = JSON.stringify({ [root]: { "open-artifacts": entry } });
      const file = seedConfig(id, env, raw);
      const attempt = crypto.randomUUID();
      const pinned = {
        ...options,
        desktopEntry: desktopRuntime(
          env.homeDir,
          "current",
          new URL(MCP_URL).origin,
        ),
      };
      const expectedStamp = detectConnectors(pinned).find(
        (r) => r.id === id,
      )?.stamp;
      const next = setupEntry(id, pinned, attempt);
      const upgrade = () =>
        connectConnector(id, {
          ...pinned,
          workspace: pinned,
          expectedStamp,
          entry: next,
        });
      expect((await upgrade()).ok).toBe(true);
      expect(
        JSON.parse(readFileSync(file, "utf8"))[root]["open-artifacts"],
      ).toEqual(next);
      expect(readFileSync(`${file}.oa-backup.orig`, "utf8")).toBe(raw);
      expect((await upgrade()).ok).toBe(false);
      expect(
        readdirSync(dirname(file)).filter((n) => n.includes("oa-backup")),
      ).toHaveLength(1);
      expect(detectConnectors(pinned).find((r) => r.id === id)).toMatchObject({
        attempt,
        status: "settings_added",
      });
    },
  );

  it.each(["cursor", "codex"] as const)(
    "detects all five %s states, refuses corruption, keeps one original and removes only the target",
    async (id) => {
      const env = makeHome();
      const opts = {
        env,
        platform: testPlatform,
        mcpUrl: MCP_URL,
        installedAppPaths: new Set<string>(),
      };
      const detect = () => detectConnectors(opts).find((c) => c.id === id);
      expect(detect()?.status).toBe("not_installed");
      const broken =
        id === "cursor"
          ? '{"mcpServers":{"private":"oa_pat_ExampleSecret"'
          : '[mcp_servers.bad\ntoken="oa_pat_ExampleSecret"';
      const path = seedConfig(id, env, broken);
      expect(detect()?.status).toBe("config_error");
      const connect = () =>
        connectConnector(id, { ...opts, workspace: opts, entry: proxy });
      for (const result of [
        await connect(),
        await disconnectConnector(id, opts),
      ]) {
        expect(result.ok).toBe(false);
        expect(JSON.stringify(result)).not.toContain("ExampleSecret");
      }
      expect(readFileSync(path, "utf8")).toBe(broken);
      const backups = () =>
        readdirSync(dirname(path))
          .filter((n) => n.endsWith(".oa-backup.orig"))
          .map((n) => readFileSync(join(dirname(path), n), "utf8"));
      expect(backups()).toEqual([]);
      const raw =
        id === "cursor"
          ? '{\n// Keep\n"mcpServers":{"sibling":{"command":"local"}}\n}'
          : '# Keep\n[mcp_servers.sibling]\ncommand="local"\n';
      writeFileSync(path, raw);
      expect(detect()?.status).toBe("installed");
      expect((await connect()).ok).toBe(true);
      expect(backups()).toEqual([raw]);
      expect(detect()?.status).toBe("settings_added");
      const connected = readFileSync(path, "utf8");
      const stale = connected.replace(
        new URL(MCP_URL).origin,
        "https://other.example",
      );
      writeFileSync(path, stale);
      expect(detect()).toMatchObject({
        status: "installed",
        workspaceHost: "other.example",
      });
      expect((await connect()).ok).toBe(true);
      expect((await disconnectConnector(id, opts, opts)).ok).toBe(true);
      expect(backups()).toEqual([raw]);
      const edited = readFileSync(path, "utf8");
      expect(edited).toContain("Keep");
      expect(parseServers(id, edited)).toEqual(parseServers(id, stale));
      expect(detect()?.status).toBe("installed");
    },
  );

  it("refuses a redirected parent even when no config exists", async () => {
    const env = makeHome();
    const outside = makeHome().homeDir;
    symlinkSync(outside, join(env.homeDir, ".cursor"), "junction");
    const opts = { env, platform: testPlatform, mcpUrl: MCP_URL };
    expect(
      (await connectConnector("cursor", { ...opts, entry: proxy })).ok,
    ).toBe(false);
    expect((await disconnectConnector("cursor", opts)).ok).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
  });

  function parseServers(id: ConnectorId, raw: string): Record<string, unknown> {
    if (id === "codex") {
      return (parseToml(raw).mcp_servers ?? {}) as Record<string, unknown>;
    }
    // Drop `//` comment lines and trailing commas: enough for these fixtures.
    const plain = raw
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n")
      .replace(/,(\s*[}\]])/g, "$1");
    const root = JSON.parse(plain) as Record<string, unknown>;
    return (root[id === "vscode" ? "servers" : "mcpServers"] ?? {}) as Record<
      string,
      unknown
    >;
  }

  const WRITTEN = (
    ["claude-code", "cursor", "vscode", "codex", "antigravity"] as const
  ).map((id) => ({ id, entry: bundledProxy(id, proxy) }));
  it.each(WRITTEN)(
    "$id: writes its own entry shape, keeps the person's entries, and writes no token",
    async ({ id, entry }) => {
      const env = makeHome();
      const before = fixture(`${id}.before`);
      const golden = fixture(`${id}.golden`);
      const configPath = seedConfig(id, env, before);

      const res = await connectConnector(id, {
        platform: testPlatform,
        env,
        entry,
        verifyHandshake: async () => ({ ok: true }),
      });

      expect(res).toMatchObject({ ok: true, status: "connected" });
      expect(readFileSync(configPath, "utf8")).toBe(golden);

      const servers = parseServers(id, golden);
      expect(servers["open-artifacts"]).toEqual(entry);
      // Everything the person had is still there, unchanged.
      const { "open-artifacts": _ours, ...theirs } = servers;
      expect(theirs).toEqual(parseServers(id, before));
      expect(Object.keys(theirs).length).toBeGreaterThan(0);
      // No token, header or credential rides along.
      expect(() => assertNoPlaintextSecrets(servers)).not.toThrow();
      expect(golden).not.toMatch(/bearer|authorization|token|secret|oa_pat_/i);

      // A second Connect has nothing left to change.
      const again = await connectConnector(id, {
        platform: testPlatform,
        env,
        entry,
        verifyHandshake: async () => ({ ok: true }),
      });
      expect(again).toMatchObject({ ok: true, changed: false });
      expect(readFileSync(configPath, "utf8")).toBe(golden);

      const row = detectConnectors({
        mcpUrl: "https://artifacts.example.com/mcp",
        platform: testPlatform,
        env,
        installedAppPaths: new Set(),
      }).find((c) => c.id === id);
      expect(row?.status).toBe("settings_added");
    },
  );

  it("claude-desktop: its file takes no URL server, so the file stays as it was and the row is Failed, not Connected", async () => {
    const env = makeHome();
    const before = fixture("claude-desktop.before");
    const golden = fixture("claude-desktop.golden");
    expect(golden).toBe(before);
    const configPath = seedConfig("claude-desktop", env, before);
    const verifyHandshake = vi.fn(async () => ({ ok: true }) as const);

    const res = await connectConnector("claude-desktop", {
      platform: testPlatform,
      env,
      entry: { url: MCP_URL },
      verifyHandshake,
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    if (!res.ok) {
      expect(res.error).toContain("Claude Desktop");
      // Nothing was written, so no "Could not write <file>" and no config to copy.
      expect(res.configPath).toBeNull();
      expect(res.manualSnippet).toBe("");
    }
    expect(verifyHandshake).not.toHaveBeenCalled();
    expect(readFileSync(configPath, "utf8")).toBe(golden);
    expect(existsSync(`${configPath}.oa-backup`)).toBe(false);
    expect(golden).not.toContain("open-artifacts");
    expect(golden).not.toMatch(/bearer|authorization|token|secret|oa_pat_/i);

    // The row the screens draw from this reply is the designed failed state.
    const item = { id: "claude-desktop", displayName: "Claude Desktop" };
    const outcome = outcomeFromConnectResult(res, item);
    expect(outcome).toEqual({
      status: "failed",
      note: "Could not connect Claude Desktop.",
      manualSnippet: "",
    });
    const detected = detectConnectors({
      mcpUrl: "https://artifacts.example.com/mcp",
      platform: testPlatform,
      env,
      installedAppPaths: new Set(),
    }).find((c) => c.id === "claude-desktop");
    expect(detected?.status).toBe("installed");
    const [row] = applyConnectorOutcomes(
      [
        {
          id: "claude-desktop",
          displayName: "Claude Desktop",
          configPath: detected?.configPath ?? null,
          detected: true,
          status: detected?.status ?? "connected",
        },
      ],
      outcome ? { "claude-desktop": outcome } : {},
    );
    expect(row?.status).toBe("failed");
    expect(row?.manualSnippet).toBeFalsy();
  });

  it("claude-desktop: a command server still connects and asks for a restart", async () => {
    const env = makeHome();
    const configPath = seedConfig(
      "claude-desktop",
      env,
      fixture("claude-desktop.before"),
    );
    const res = await connectConnector("claude-desktop", {
      platform: testPlatform,
      env,
      entry: { command: "/opt/acme/oa-bridge", args: ["mcp", "stdio"] },
      verifyHandshake: async () => ({ ok: true }),
    });
    expect(res).toMatchObject({ ok: true, status: "connected" });
    const servers = parseServers(
      "claude-desktop",
      readFileSync(configPath, "utf8"),
    );
    expect(servers["open-artifacts"]).toEqual({
      command: "/opt/acme/oa-bridge",
      args: ["mcp", "stdio"],
    });
    expect(servers).toHaveProperty("filesystem");
  });

  it.each([
    ["https://northwind.example/mcp", "northwind.example"],
    ["https://northwind.example/mcp?token=secret", undefined],
    ["https://user:secret@northwind.example/mcp", undefined],
    ["https://northwind.example/private", undefined],
  ])("only identifies the other workspace by host for %s", (url, host) => {
    const env = makeHome();
    seedConfig(
      "cursor",
      env,
      JSON.stringify({ mcpServers: { "open-artifacts": { url } } }),
    );
    const row = detectConnectors({
      env,
      platform: testPlatform,
      mcpUrl: MCP_URL,
      installedAppPaths: new Set(),
    }).find((c) => c.id === "cursor");
    expect(row?.status).toBe("installed");
    expect(row?.workspaceHost).toBe(host);
    expect(JSON.stringify(row)).not.toContain("secret");
  });

  it("does not call an app connected over an entry that app would skip, and Connect repairs it", async () => {
    const env = makeHome();
    const stale = (rootKey: string, entry: Record<string, unknown>) =>
      `${JSON.stringify({ [rootKey]: { "open-artifacts": entry } }, null, 2)}\n`;
    // What earlier builds wrote for every app: a bare { url }.
    const claudeCodePath = seedConfig(
      "claude-code",
      env,
      stale("mcpServers", { url: MCP_URL }),
    );
    seedConfig("claude-desktop", env, stale("mcpServers", { url: MCP_URL }));
    seedConfig("antigravity", env, stale("mcpServers", { url: MCP_URL }));
    seedConfig("cursor", env, stale("mcpServers", { url: MCP_URL }));
    seedConfig("vscode", env, stale("servers", { url: MCP_URL }));

    const statusOf = (id: ConnectorId) =>
      detectConnectors({
        mcpUrl: "https://artifacts.example.com/mcp",
        platform: testPlatform,
        env,
        installedAppPaths: new Set(),
      }).find((c) => c.id === id)?.status;

    // Claude Code skips a url with no type; Claude Desktop skips any url.
    expect(statusOf("claude-code")).toBe("settings_added");
    expect(statusOf("claude-desktop")).toBe("settings_added");
    // These three do load a bare url.
    expect(statusOf("antigravity")).toBe("settings_added");
    expect(statusOf("cursor")).toBe("settings_added");
    expect(statusOf("vscode")).toBe("settings_added");

    const res = await connectConnector("claude-code", {
      platform: testPlatform,
      env,
      entry: bundledProxy("claude-code", proxy),
      verifyHandshake: async () => ({ ok: true }),
    });
    expect(res).toMatchObject({ ok: true, status: "connected", changed: true });
    expect(
      parseServers("claude-code", readFileSync(claudeCodePath, "utf8")),
    ).toEqual({ "open-artifacts": bundledProxy("claude-code", proxy) });
    expect(statusOf("claude-code")).toBe("settings_added");
  });

  it("offers the app's own entry shape as the config to copy when the write fails", async () => {
    const env = makeHome();
    // A folder where the config file belongs makes the write fail on every OS.
    for (const id of ["claude-code", "antigravity", "codex"] as const) {
      const configPath = resolveConnectorConfigPath(
        id,
        testPlatform,
        env,
      ) as string;
      mkdirSync(configPath, { recursive: true });
    }
    const failedSnippet = async (id: ConnectorId) => {
      const res = await connectConnector(id, {
        platform: testPlatform,
        env,
        entry: bundledProxy(id, proxy),
        verifyHandshake: async () => ({ ok: true }),
      });
      expect(res).toMatchObject({ ok: false, status: "failed" });
      return res.ok ? "" : res.manualSnippet;
    };

    for (const id of ["claude-code", "antigravity", "codex"] as const) {
      expect(parseServers(id, await failedSnippet(id))).toEqual({
        "open-artifacts": bundledProxy(id, proxy),
      });
    }
  });
});

it.each([
  ["claude-desktop", "Local\\Packages\\Claude_123"],
  ["claude-desktop", "Local\\AnthropicClaude"],
  ["cursor", "Local\\Programs\\cursor\\Cursor.exe"],
  ["codex", "tools\\codex.cmd"],
  ["claude-code", "tools\\claude.bat"],
  ["antigravity", "tools\\agy.exe"],
  ["antigravity", ".gemini\\config"],
])("discovers %s from %s before first launch", (id, file) => {
  const homeDir = "C:\\Jo Doe";
  const rows = detectConnectors({
    platform: "win32",
    env: {
      homeDir,
      appData: homeDir + "\\Roaming",
      localAppData: homeDir + "\\Local",
      path: "C:\\other;" + homeDir + "\\tools",
    },
    installedAppPaths: new Set([homeDir + "\\" + file]),
    mcpUrl: "https://example.com/mcp",
  });
  expect(rows.find((row) => row.id === id)?.detected).toBe(true);
});

it("ignores ambient PATH and LOCALAPPDATA when probing an isolated home", () => {
  const homeDir = mkdtempSync(join(tmpdir(), "oa-isolated-"));
  const windows = process.platform === "win32";
  const host = join(homeDir, "host");
  mkdirSync(join(host, "AnthropicClaude"), { recursive: true });
  writeFileSync(join(host, windows ? "agy.exe" : "agy"), "");
  vi.stubEnv("PATH", host);
  vi.stubEnv("LOCALAPPDATA", host);
  try {
    const env = { homeDir, appData: join(homeDir, "Roaming") };
    const options: DetectConnectorsOptions = {
      platform: windows ? "win32" : "linux",
      env,
      applicationsDir: homeDir,
      mcpUrl: "https://example.com/mcp",
    };
    const isolated = detectConnectors(options);
    const injected = detectConnectors({
      ...options,
      env: { ...env, path: host, localAppData: host },
    });
    for (const id of windows
      ? ["antigravity", "claude-desktop"]
      : ["antigravity"]) {
      expect(isolated.find((row) => row.id === id)?.detected).toBe(false);
      expect(injected.find((row) => row.id === id)?.detected).toBe(true);
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(homeDir, { recursive: true, force: true });
  }
});
it("requires a Cursor bundle on macOS despite leftover commands and profiles", () => {
  const rows = detectConnectors({
    platform: "darwin",
    env: { homeDir: "/user", path: "/tools" },
    installedAppPaths: new Set(["/tools/cursor", "/user/.cursor"]),
    mcpUrl: "https://example.com/mcp",
  });
  expect(rows.find((r) => r.id === "cursor")?.detected).toBe(false);
});
