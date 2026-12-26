import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveFolderHome,
  resolveNamespace,
  writeApprovals,
  writeFolders,
  writePrivate,
} from "@oa/bus-daemon";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { install } from "../src/commands/install.ts";
import {
  inspectOrca,
  readOrcaHostMcpMatches,
  readProjectMcpMatches,
} from "../src/steps/orca.ts";
import { fakeCtx, HUB, LABEL, status, TOKEN } from "./fake.ts";

const dirs: string[] = [];
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });

function writeEnrolledMain(home: string, hub = HUB) {
  writePrivate(home, "machine.json", {
    hub,
    machine_token: TOKEN,
    label: LABEL,
  });
}

function writeOrcaBotTools(
  userDataDir: string,
  servers: Record<string, unknown>[],
) {
  const dir = join(userDataDir, "mcp-servers", ".orca");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "bot-tools.json"),
    JSON.stringify({ servers }, null, 2),
    { mode: 0o600 },
  );
}

describe("Orca (orca.dev) first-class support (#5970)", () => {
  it("stays silent in oa-bus doctor when Orca is absent, even if repo has orca.yaml and .mcp.json", async () => {
    const repo = scratch("oa-no-orca-");
    writeFileSync(join(repo, "orca.yaml"), "scripts:\n  setup: pnpm install\n");
    writeFileSync(
      join(repo, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "open-artifacts": { type: "http", url: `${HUB}/mcp` },
        },
      }),
    );
    const ctx = fakeCtx({
      cwd: repo,
      fetch: vi.fn(async () =>
        Response.json({ ok: true, version: "0.1.0", recall: "hybrid" }),
      ) as unknown as typeof fetch,
      status: vi.fn(async () => status()),
    });
    writeEnrolledMain(ctx.home);
    const report = inspectOrca(ctx, {
      origins: [HUB],
      wiredHarnesses: ["claude"],
    });
    expect(report.detected).toBe(false);
    expect(report.checks).toEqual([]);

    const code = await doctor(ctx);
    expect(code).toBe(0);
    expect(ctx.raw()).not.toContain("Orca");
  });

  it("detects ~/Applications/Orca.app on macOS and guards against Plotly orca or bare path env vars", () => {
    const base = scratch("oa-mac-orca-");
    const missingSysApp = join(base, "SysApps", "Orca.app");
    const plotlyBin = join(base, "bin", "orca");
    mkdirSync(join(base, "bin"), { recursive: true });
    writeFileSync(plotlyBin, "", { mode: 0o755 });

    const nonOrca = fakeCtx({
      platform: "darwin arm64",
      cwd: base,
      orcaApp: missingSysApp,
      which: (cmd) => cmd === "orca",
      findOnPath: (cmd) => (cmd === "orca" ? plotlyBin : undefined),
      env: {
        ORCA_USER_DATA_PATH: join(base, "empty-profile"),
        ORCA_CODEX_HOME: join(base, "empty-codex"),
      },
    });
    expect(
      inspectOrca(nonOrca, { origins: [HUB], wiredHarnesses: [] }).detected,
    ).toBe(false);

    // Symlink resolving into Orca.app/Contents/Resources/bin/orca DOES match.
    const realBin = join(
      base,
      "Cask",
      "Orca.app",
      "Contents",
      "Resources",
      "bin",
      "orca",
    );
    mkdirSync(join(base, "Cask", "Orca.app", "Contents", "Resources", "bin"), {
      recursive: true,
    });
    writeFileSync(realBin, "", { mode: 0o755 });
    const caskLink = join(base, "bin", "orca-cask");
    symlinkSync(realBin, caskLink);
    const fromCask = fakeCtx({
      platform: "darwin arm64",
      cwd: base,
      orcaApp: missingSysApp,
      findOnPath: (cmd) => (cmd === "orca" ? caskLink : undefined),
    });
    expect(
      inspectOrca(fromCask, { origins: [HUB], wiredHarnesses: [] }).detected,
    ).toBe(true);

    // ~/Applications/Orca.app is found even when ctx.orcaApp points to missing /Applications/Orca.app.
    const fromUserApps = fakeCtx({
      platform: "darwin arm64",
      cwd: base,
      orcaApp: missingSysApp,
    });
    mkdirSync(join(fromUserApps.userHome, "Applications", "Orca.app"), {
      recursive: true,
    });
    expect(
      inspectOrca(fromUserApps, { origins: [HUB], wiredHarnesses: [] })
        .detected,
    ).toBe(true);
  });

  it("ignores bare `orca` on PATH on Linux (GNOME screen reader)", () => {
    const ctx = fakeCtx({
      platform: "linux x64",
      cwd: scratch("oa-linux-gnome-"),
      which: (cmd) => cmd === "orca",
    });
    const report = inspectOrca(ctx, {
      origins: [HUB],
      wiredHarnesses: [],
    });
    expect(report.detected).toBe(false);
    expect(report.checks).toEqual([]);
  });

  it("resolves Orca git worktree inheritance and surfaces active session, orca.yaml, and duplicate MCP warnings in doctor", async () => {
    const base = scratch("oa-orca-wt-");
    const primary = join(base, "repo");
    const worktreeRoot = join(base, "orca-workspaces", "repo", "feat-orca");
    mkdirSync(primary, { recursive: true });
    git(primary, "init", "-q");
    writeFileSync(join(primary, "README.md"), "# repo\n");
    writeFileSync(
      join(primary, "orca.yaml"),
      "scripts:\n  setup: pnpm install\nsetupAgentStartupPolicy: wait-for-setup\n",
    );
    writeFileSync(
      join(primary, ".oa-bus.json"),
      JSON.stringify({ namespace: "team-orca" }),
      { mode: 0o600 },
    );
    git(primary, "add", "README.md", "orca.yaml");
    git(primary, "commit", "-q", "-m", "init");
    git(primary, "worktree", "add", "-q", "-b", "feat/orca", worktreeRoot);

    // Project .mcp.json pointing to the enrolled workspace /mcp
    writeFileSync(
      join(worktreeRoot, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "open-artifacts": {
            type: "http",
            url: `${HUB}/mcp`,
          },
        },
      }),
    );

    const orcaData = join(base, "orca-userdata");
    writeOrcaBotTools(orcaData, [
      {
        id: "srv-12345678",
        name: "oa-host",
        url: `${HUB}/mcp/`,
        credential: "secret-cred-id-should-never-appear",
        agentsOff: [],
      },
    ]);

    const ctx = fakeCtx({
      cwd: worktreeRoot,
      env: {
        ORCA_TERMINAL_HANDLE: "term-1",
        ORCA_STRUCTURED_SESSION: "1",
        ORCA_USER_DATA_PATH: orcaData,
      },
      fetch: vi.fn(async () =>
        Response.json({ ok: true, version: "0.1.0", recall: "hybrid" }),
      ) as unknown as typeof fetch,
      status: vi.fn(async () => status()),
    });
    writeEnrolledMain(ctx.home);

    // Map primary checkout and approve its namespace: linked worktree inherits both (#3239).
    const instDir = join(ctx.home, "instances");
    mkdirSync(instDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(instDir, "hq.json"),
      JSON.stringify({
        hub: "https://hq.example.com",
        machine_token: TOKEN,
        label: LABEL,
      }),
      { mode: 0o600 },
    );
    writeFolders({ map: { [primary]: "hq" }, no: {}, seen: {} }, ctx.home);
    writeApprovals([{ dir: primary, namespace: "team-orca" }], ctx.home);

    expect(resolveFolderHome(worktreeRoot, ctx.home)).toEqual({
      instance: "hq",
      source: "explicit",
    });
    expect(
      resolveNamespace(worktreeRoot, {
        namespacesFile: join(ctx.home, "namespaces.json"),
      }).namespace,
    ).toBe("team-orca");

    // Inspect directly with Claude wired: warns about BOTH Orca host MCP and project .mcp.json duplicates.
    const report = inspectOrca(ctx, {
      origins: [HUB],
      wiredHarnesses: ["claude"],
    });
    expect(report.detected).toBe(true);
    expect(report.worktree?.primary).toBeTruthy();
    expect(report.orcaYaml).toBe(join(worktreeRoot, "orca.yaml"));
    expect(report.hostMcpMatches).toHaveLength(1);
    expect(report.projectMcpMatches).toHaveLength(1);

    const flat = report.checks.flatMap((c) => c.lines).join("\n");
    expect(flat).toContain("active Chat UI session detected");
    expect(flat).toContain("worktree inherits mapping and namespace from");
    expect(flat).toContain("repo config orca.yaml present");
    expect(flat).toContain('host MCP server "oa-host"');
    expect(flat).toContain("duplicate Open Artifacts tools");
    expect(flat).toContain('.mcp.json defines "open-artifacts"');
    expect(flat).not.toContain("secret-cred-id-should-never-appear");

    // Also run full doctor command to ensure integration wiring works cleanly.
    const code = await doctor(ctx);
    expect(code).toBe(0);
    expect(ctx.raw()).toContain("Orca: active Chat UI session detected");
  });

  it("suppresses duplicate warnings when agentsOff disables the agent or wired harness does not read .mcp.json", () => {
    const base = scratch("oa-orca-off-");
    const orcaData = join(base, "orca-userdata");
    writeOrcaBotTools(orcaData, [
      {
        id: "srv-12345678",
        name: "open-artifacts",
        url: `${HUB}/mcp`,
        agentsOff: ["claude"],
      },
    ]);
    writeFileSync(
      join(base, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "open-artifacts": { type: "http", url: `${HUB}/mcp` },
        },
      }),
    );

    const ctx = fakeCtx({
      cwd: base,
      env: { ORCA_USER_DATA_PATH: orcaData },
    });
    // Bare ORCA_USER_DATA_PATH detects installation via mcp-servers marker without claiming an active session.
    const reportCodexOnly = inspectOrca(ctx, {
      origins: [HUB],
      wiredHarnesses: ["codex"],
    });
    expect(reportCodexOnly.detected).toBe(true);
    expect(reportCodexOnly.env.active).toBe(false);
    expect(
      reportCodexOnly.checks.flatMap((c) => c.lines).join("\n"),
    ).not.toContain("active terminal session");
    // Codex does not read .mcp.json and host MCP has claude in agentsOff, so .mcp.json must NOT warn.
    expect(
      reportCodexOnly.checks.some(
        (c) => c.level === "warn" && c.lines[0]?.includes(".mcp.json"),
      ),
    ).toBe(false);

    // Claude wired + host MCP disabled for claude: no host MCP duplicate warning.
    const reportClaude = inspectOrca(ctx, {
      origins: [HUB],
      wiredHarnesses: ["claude"],
    });
    expect(
      reportClaude.checks.some(
        (c) => c.level === "warn" && c.lines[0]?.includes("host MCP server"),
      ),
    ).toBe(false);
    // Project .mcp.json still warns for wired Claude, mentioning only Claude Code (not host MCP).
    const projWarn = reportClaude.checks.find(
      (c) => c.level === "warn" && c.lines[0]?.includes(".mcp.json"),
    );
    expect(projWarn?.lines[0]).toContain("Claude Code");
    expect(projWarn?.lines[0]).not.toContain("Orca Settings -> MCP servers");
  });

  it("refuses symlinked bot-tools.json, .mcp.json, and .cursor/ parent dir", () => {
    const base = scratch("oa-orca-sym-");
    const secretFile = join(base, "outside.json");
    writeFileSync(
      secretFile,
      JSON.stringify({
        servers: [{ name: "leak", url: `${HUB}/mcp` }],
        mcpServers: { leak: { type: "http", url: `${HUB}/mcp` } },
      }),
    );
    const orcaDir = join(base, "orca-userdata", "mcp-servers", ".orca");
    mkdirSync(orcaDir, { recursive: true });
    symlinkSync(secretFile, join(orcaDir, "bot-tools.json"));

    const outsideCursorDir = join(base, "outside-cursor");
    mkdirSync(outsideCursorDir, { recursive: true });
    writeFileSync(
      join(outsideCursorDir, "mcp.json"),
      JSON.stringify({
        mcpServers: { leakCursor: { type: "http", url: `${HUB}/mcp` } },
      }),
    );

    const projDir = join(base, "proj");
    mkdirSync(projDir, { recursive: true });
    symlinkSync(secretFile, join(projDir, ".mcp.json"));
    symlinkSync(outsideCursorDir, join(projDir, ".cursor"));

    expect(readOrcaHostMcpMatches(join(base, "orca-userdata"), [HUB])).toEqual(
      [],
    );
    expect(readProjectMcpMatches(projDir, [HUB])).toEqual([]);
  });

  it("warns when ORCA_CODEX_HOME points to a hot-swap Codex home without regular oa_bus config, and clears once wired", () => {
    const base = scratch("oa-orca-codex-");
    const hotSwapHome = join(base, "codex-account-2");
    mkdirSync(hotSwapHome, { recursive: true });

    const ctx = fakeCtx({
      cwd: base,
      env: {
        ORCA_TERMINAL_HANDLE: "term-codex-1",
        ORCA_CODEX_HOME: hotSwapHome,
      },
    });
    const before = inspectOrca(ctx, { origins: [HUB], wiredHarnesses: [] });
    expect(
      before.checks.some(
        (c) => c.level === "warn" && c.lines[0]?.includes("ORCA_CODEX_HOME"),
      ),
    ).toBe(true);

    // Symlinked config.toml must be ignored by readRegularText.
    const outsideToml = join(base, "outside.toml");
    writeFileSync(
      outsideToml,
      '[mcp_servers.oa_bus]\ncommand = "oa-bus"\nargs = ["mcp", "codex"]\n',
    );
    symlinkSync(outsideToml, join(hotSwapHome, "config.toml"));
    const withSymlink = inspectOrca(ctx, {
      origins: [HUB],
      wiredHarnesses: [],
    });
    expect(
      withSymlink.checks.some(
        (c) => c.level === "warn" && c.lines[0]?.includes("ORCA_CODEX_HOME"),
      ),
    ).toBe(true);

    rmSync(join(hotSwapHome, "config.toml"));
    writeFileSync(
      join(hotSwapHome, "config.toml"),
      '[mcp_servers.oa_bus]\ncommand = "oa-bus"\nargs = ["mcp", "codex"]\n',
    );
    const after = inspectOrca(ctx, { origins: [HUB], wiredHarnesses: [] });
    expect(
      after.checks.some(
        (c) => c.level === "warn" && c.lines[0]?.includes("ORCA_CODEX_HOME"),
      ),
    ).toBe(false);
  });

  it("shows a guided Orca message on oa-bus install when Orca is installed without CLI harnesses", async () => {
    const base = scratch("oa-orca-install-");
    const appsDir = join(base, "Applications");
    mkdirSync(join(appsDir, "Orca.app"), { recursive: true });

    const ctx = fakeCtx({
      platform: "darwin arm64",
      cwd: base,
      orcaApp: join(appsDir, "Orca.app"),
      fetch: vi.fn(async () =>
        Response.json({ ok: true, version: "0.1.0", recall: "hybrid" }),
      ) as unknown as typeof fetch,
      status: vi.fn(async () => status()),
    });
    writeEnrolledMain(ctx.home);

    const code = await install({ noService: true }, ctx);
    expect(code).toBe(0);
    expect(ctx.raw()).toContain(
      "Orca detected: install an underlying agent CLI",
    );
    expect(ctx.raw()).toContain("Settings -> MCP servers");
  });
});
