import { EventEmitter, once } from "node:events";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseJsonc } from "@oa/bus-adapter-mcp-json";
import {
  assetRecord,
  digest,
} from "@open-artifacts/bus/src/steps/adapter-asset.ts";
import { openCodePaths } from "@open-artifacts/bus/src/steps/opencode.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConnectorEngine } from "../src/main/connector-engine.ts";
import { desktopOpenCode } from "../src/main/connector-opencode.ts";

const origin = "https://workspace.example.com";
const windows = process.platform === "win32";
const plugin = "// OpenCode in-process plugin\n";
const tui = "// OpenCode TUI plugin\n";
const read = (file: string) => readFileSync(file, "utf8");
const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { mode: 0o755 });
};
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function homeDir() {
  const home = mkdtempSync(join(tmpdir(), "Desktop OpenCode 5029 "));
  // After probes exit, Windows Defender may still scan freshly copied node.exe
  // briefly; retry transient EPERM/EBUSY locks via Node's built-in backoff.
  cleanup.push(() =>
    rmSync(home, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    }),
  );
  return home;
}

// Real version probe, Desktop launcher install, skill and MCP round trips.
// No host apps or external requests. The stub runtime speaks only MCP.
function fixture(version = "1.19.6") {
  const home = homeDir();
  const busHome = join(home, ".oa-bus");
  const config = join(home, ".config", "opencode");
  const paths = openCodePaths(config, busHome);
  const resources = join(home, "Resources");
  const binary = join(
    home,
    ".opencode",
    "bin",
    windows ? "opencode.cmd" : "opencode",
  );
  const setVersion = (text: string) =>
    write(
      binary,
      windows
        ? '@echo off\r\nif not "%~1"=="--version" exit /b 1\r\necho ' +
            text +
            "\r\n"
        : `#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho "${text}"\n`,
    );
  setVersion(version);
  vi.stubEnv("PATH", dirname(binary));
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          "---\nname: open-artifacts-workspace\ndescription: Desktop test\n---\n# Skill\n",
          { headers: { "content-type": "text/markdown" } },
        ),
    ),
  );
  const v1Asset = join(resources, "assets/opencode-v1/oa-bus.js");
  write(v1Asset, plugin);
  write(join(resources, "assets/opencode-tui/tui.js"), tui);
  write(
    join(resources, "runtime/oa-bus.mjs"),
    `
    process.stdin.once("data", () => {
      const memory = process.argv.at(-3) === "mcp-memory";
      const serverInfo = { name: memory ? "open-artifacts-memory" : "open-artifacts", websiteUrl: process.argv.at(-1) };
      const tools = (memory ? ["load_memory", "save_memory", "forget_memory"] : ["publish_artifact"]).map(name => ({ name }));
      console.log(JSON.stringify({ jsonrpc:"2.0", id:1, result:{protocolVersion:"2025-06-18",serverInfo} }));
      console.log(JSON.stringify({ jsonrpc:"2.0", id:2, result:{tools} }));
    });
  `,
  );
  const runtime = join(resources, "runtime", windows ? "node.exe" : "node");
  const ensureEnrollment = vi.fn(async () => {
    if (!existsSync(runtime)) {
      if (windows)
        copyFileSync(process.execPath, runtime, constants.COPYFILE_FICLONE);
      else write(runtime, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    }
    return {};
  });
  const attempts = new Map<string, object>();
  const ensureMemory = vi.fn();
  const registered = vi.fn();
  let session = new AbortController();
  let workspace = origin;
  const events = new EventEmitter();
  const engine = createConnectorEngine({
    env: { homeDir: home, appData: join(home, "AppData", "Roaming") },
    platform: process.platform,
    resources,
    bus: {
      ensureEnrollment,
      start: vi.fn(),
      stop: vi.fn(),
      getStatus: vi.fn(),
    },
    ensureMemory,
    origin: () => workspace,
    runtime: () => ({
      connectorSession: () => session.signal,
      connectionQuery: async (target, start) => {
        registered(target, start);
        if (start) attempts.set(target, { ...start, state: "added" });
        return {
          origin: target,
          connections: [attempts.get(target)],
          memory: { profile: "a".repeat(64), userId: "1".repeat(16) },
        };
      },
    }),
    change: () => events.emit("change"),
    copyPrompt: vi.fn(),
    showBackup: vi.fn(),
  });
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    inFlight.add(p);
    return p.finally(() => inFlight.delete(p));
  };
  cleanup.push(async () => {
    session.abort();
    engine.reset();
    await Promise.allSettled([...inFlight]);
  });
  const row = () => engine.list().find((row) => row.id === "opencode");
  return {
    ...paths,
    binary,
    busHome,
    v1Asset,
    ensureEnrollment,
    ensureMemory,
    registered,
    engine,
    setVersion,
    switchTo(target: string) {
      session.abort();
      workspace = target;
      session = new AbortController();
    },
    file: join(config, "opencode.json"),
    jsonc: join(config, "opencode.jsonc"),
    tuiFile: join(paths.opencodePlugin, "tui.js"),
    row,
    async recheck() {
      expect(row()).toMatchObject({ status: "checking", localVerified: false });
      while (row()?.status === "checking") await once(events, "change");
      return row();
    },
    connect: () => track(engine.connect("opencode")),
    disconnect: () => track(engine.disconnect("opencode")),
  };
}

describe("Desktop OpenCode 1.x/2.x connector (#5029)", {
  timeout: windows ? 20_000 : 10_000,
}, () => {
  it("installs the bundled 1.19.6 plugin even above 1 MiB, plus flat Pages and Memory, without the v2 bus", async () => {
    const f = fixture();
    const large = `${plugin}//${"x".repeat(1024 * 1024)}`;
    write(f.v1Asset, large);
    expect(f.row()?.detected).toBe(true);
    expect(await f.connect()).toMatchObject({
      ok: true,
      status: "connected",
      memoryFailed: false,
    });
    expect(f.row()).toMatchObject({ localVerified: true, status: "connected" });
    expect(f.row()).not.toHaveProperty("openCode");
    expect(read(f.opencodeV1Plugin)).toBe(large);
    expect(JSON.parse(read(f.opencodeV1Origin))).toEqual({ origin });
    const mcp = JSON.parse(read(f.file)).mcp;
    expect(Object.keys(mcp).sort()).toEqual([
      "open-artifacts",
      "open-artifacts-memory",
    ]);
    expect(mcp["open-artifacts"].command.slice(-4)).toEqual([
      "mcp",
      "open-artifacts",
      "--instance",
      origin,
    ]);
    expect(mcp["open-artifacts"].environment).toMatchObject({
      OA_BUS_HOME: f.busHome,
      OA_DESKTOP_CLIENT: "opencode",
    });
    expect(mcp["open-artifacts-memory"].environment.OA_DESKTOP_MEMORY).toBe(
      "a".repeat(64),
    );
    expect(existsSync(f.opencodeCli)).toBe(false);
    expect(existsSync(f.tuiFile)).toBe(false);
    expect(await f.disconnect()).toMatchObject({ ok: true });
    expect(existsSync(f.opencodeV1Plugin)).toBe(false);
    expect(JSON.parse(read(f.file)).mcp).toEqual({});
    expect(existsSync(f.opencodeV1Origin)).toBe(true); // shared with CyberStrike
  });

  it("moves Desktop's legacy v2 setup to 1.19.6 and back, preserving JSONC, receipts and other plugins", async () => {
    const f = fixture("2.2.5");
    write(
      f.jsonc,
      '\uFEFF{\n // keep this\n "mcp": { "other": { "enabled": false } },\n}\n',
    );
    write(f.opencodeCli, '{"plugins":["my-plugin"]}');
    const servers = () => parseJsonc(read(f.jsonc).slice(1), "opencode").mcp;
    const plugins = () => JSON.parse(read(f.opencodeCli)).plugins;
    expect(await f.connect()).toMatchObject({ ok: true });
    expect(servers()).toMatchObject({
      servers: {
        oa_bus: { type: "local" },
        "open-artifacts-memory": { type: "local" },
      },
    });
    expect(read(f.tuiFile)).toBe(tui);
    expect(plugins()).toHaveLength(2);
    const marker = (
      servers() as {
        servers: Record<string, { environment: { OA_DESKTOP_SETUP: string } }>;
      }
    ).servers["open-artifacts"]?.environment.OA_DESKTOP_SETUP;
    expect(marker).toEqual(expect.any(String));
    unlinkSync(join(f.busHome, "runtime/desktop/opencode-v2.sha256")); // pre-#5029
    f.setVersion("1.19.6");
    expect(await f.connect()).toMatchObject({ ok: true });
    expect(servers()).toMatchObject({
      "open-artifacts": { environment: { OA_DESKTOP_SETUP: marker } },
      "open-artifacts-memory": { type: "local" },
    });
    expect(servers()).not.toHaveProperty("servers");
    expect(servers()).not.toHaveProperty("oa_bus");
    expect(read(f.opencodeV1Plugin)).toBe(plugin);
    expect(plugins()).toEqual(["my-plugin"]);
    expect(existsSync(f.tuiFile)).toBe(false);
    f.setVersion("2.0.0");
    expect(await f.connect()).toMatchObject({ ok: true });
    expect(servers()).toMatchObject({
      other: { enabled: false },
      servers: {
        oa_bus: { type: "local" },
        "open-artifacts": { environment: { OA_DESKTOP_SETUP: marker } },
      },
    });
    expect(servers()).not.toHaveProperty("open-artifacts");
    expect(plugins()).toHaveLength(2);
    expect(existsSync(f.opencodeV1Plugin)).toBe(false);
    expect(read(f.jsonc)).toMatch(/^\uFEFF\{\n \/\/ keep this/);
    expect(existsSync(f.file)).toBe(false);
    expect(await f.disconnect()).toMatchObject({ ok: true });
    expect(plugins()).toEqual(["my-plugin"]);
    expect(existsSync(f.tuiFile)).toBe(false);
  });

  it.each([
    ["0.99.0", /cannot receive live comments/],
    ["dev", /verify the OpenCode version/],
  ] as const)(
    "reports %s before enrollment or edits and never verifies it",
    async (version, error) => {
      const f = fixture(version);
      expect(await f.connect()).toMatchObject({
        ok: false,
        failureStage: "other",
        error: expect.stringMatching(error),
      });
      expect(f.row()).toMatchObject({
        localVerified: false,
        error: expect.stringMatching(error),
      });
      expect(f.ensureEnrollment).not.toHaveBeenCalled();
      expect(existsSync(f.file)).toBe(false);
      expect(existsSync(f.opencodeV1Plugin)).toBe(false);
      expect(existsSync(f.opencodeCli)).toBe(false);
    },
  );

  it("does not keep a successful check after an incompatible version is installed", async () => {
    const f = fixture();
    expect(await f.connect()).toMatchObject({ ok: true });
    f.setVersion("0.8.0");
    expect(await f.recheck()).toMatchObject({
      localVerified: false,
      status: "settings_added",
      error: expect.stringContaining("0.8.0"),
    });
  });

  it("rejects a first-run ctime change before enrollment, registration or Memory (#5091)", async () => {
    const f = fixture();
    // Change only file attributes during --version, leaving the bytes and mtime alone.
    write(
      f.binary,
      read(f.binary) +
        (windows
          ? '"%SystemRoot%\\System32\\attrib.exe" -A "%~f0"\r\n'
          : '/bin/chmod 700 "$0"\n'),
    );
    const before = statSync(f.binary);
    expect(await f.connect()).toMatchObject({
      ok: false,
      failureStage: "other",
      error: expect.stringContaining("OpenCode changed"),
    });
    const after = statSync(f.binary);
    expect(after.ctimeMs).not.toBe(before.ctimeMs);
    expect(after).toMatchObject({
      ino: before.ino,
      size: before.size,
      mtimeMs: before.mtimeMs,
    });
    expect(f.ensureEnrollment).not.toHaveBeenCalled();
    expect(f.registered).not.toHaveBeenCalled();
    expect(f.ensureMemory).not.toHaveBeenCalled();
    expect(existsSync(f.file)).toBe(false);
    expect(existsSync(f.opencodeV1Plugin)).toBe(false);
    f.setVersion("1.19.6");
    expect(await f.connect()).toMatchObject({ ok: true });
    expect(f.ensureEnrollment).toHaveBeenCalledTimes(1);
    expect(f.registered).toHaveBeenCalledTimes(1);
    expect(f.ensureMemory).toHaveBeenCalledTimes(1);
  });

  it("still checks the executable after installing the plugin (#5091)", async () => {
    const f = fixture();
    const skill = vi.mocked(fetch).getMockImplementation();
    if (!skill) throw new Error("Missing skill fixture");
    vi.mocked(fetch).mockImplementationOnce((...args) => {
      f.setVersion("2.0.0");
      return skill(...args);
    });
    expect(await f.connect()).toMatchObject({
      ok: false,
      error: expect.stringContaining("Could not verify OpenCode"),
    });
    expect(read(f.opencodeV1Plugin)).toBe(plugin);
    expect(f.row()?.localVerified).toBe(false);
  });

  it("stops if an upgrade replaces the probed binary during enrollment", async () => {
    const f = fixture();
    const enroll = f.ensureEnrollment.getMockImplementation();
    f.ensureEnrollment.mockImplementationOnce(async () => {
      f.setVersion("2.0.0");
      return enroll?.() ?? {};
    });
    expect(await f.connect()).toMatchObject({
      ok: false,
      failureStage: "other",
      error: expect.stringContaining("OpenCode changed"),
    });
    expect(existsSync(f.file)).toBe(false);
    expect(existsSync(f.opencodeV1Plugin)).toBe(false);
    expect(await f.connect()).toMatchObject({ ok: true });
    expect(read(f.tuiFile)).toBe(tui);
  });

  it("notices a masking v2 server added in the other OpenCode settings file", async () => {
    const f = fixture();
    expect(await f.connect()).toMatchObject({ ok: true });
    const raw = read(f.file);
    const overlay = '{"mcp":{"oa_bus":{"type":"local","command":["custom"]}}}';
    write(f.jsonc, overlay);
    expect(await f.recheck()).toMatchObject({
      localVerified: false,
      error: expect.stringContaining("oa_bus"),
    });
    expect(read(f.file)).toBe(raw);
    expect(read(f.jsonc)).toBe(overlay);
  });

  it("refuses a foreign oa_bus instead of silently masking the in-process tools", async () => {
    const f = fixture();
    const raw =
      '{"mcp":{"servers":{"oa_bus":{"type":"local","command":["custom"]}}}}';
    write(f.file, raw);
    expect(await f.connect()).toMatchObject({
      ok: false,
      failureStage: "config_write",
      error: expect.stringContaining("oa_bus"),
    });
    expect(read(f.file)).toBe(raw);
    expect(existsSync(f.opencodeV1Plugin)).toBe(false);
  });

  it("preserves a CLI-owned plugin through disconnect", async () => {
    const f = fixture();
    write(f.opencodeV1Plugin, plugin);
    write(assetRecord(f.busHome, f.opencodeV1Plugin), digest(plugin));
    expect(await f.connect()).toMatchObject({ ok: true });
    expect(await f.disconnect()).toMatchObject({ ok: true });
    expect(read(f.opencodeV1Plugin)).toBe(plugin);
  });

  it("refuses to overwrite a modified plugin or remove it on disconnect", async () => {
    const f = fixture();
    expect(await f.connect()).toMatchObject({ ok: true });
    write(f.opencodeV1Plugin, "// custom");
    expect(await f.recheck()).toMatchObject({
      localVerified: false,
      error: expect.stringContaining("plugin"),
    });
    expect(await f.disconnect()).toMatchObject({ ok: true });
    expect(read(f.opencodeV1Plugin)).toBe("// custom");
  });

  it("retains the shared plugin and both approved origins until the last workspace disconnects", async () => {
    const f = fixture();
    const second = "https://two.example.com";
    const machine = {
      label: "test",
      machine_token: `oa_machine_${"a".repeat(32)}`,
    };
    mkdirSync(join(f.busHome, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(f.busHome, "machine.json"),
      JSON.stringify({ ...machine, hub: origin }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(f.busHome, "instances/two.json"),
      JSON.stringify({ ...machine, name: "two", hub: second }),
      { mode: 0o600 },
    );
    expect(await f.connect()).toMatchObject({ ok: true });
    f.switchTo(second);
    expect(await f.connect()).toMatchObject({ ok: true });
    expect(JSON.parse(read(f.opencodeV1Origin))).toEqual({
      origin,
      origins: [second],
    });
    expect(await f.disconnect()).toMatchObject({ ok: true });
    expect(read(f.opencodeV1Plugin)).toBe(plugin);
    expect(read(f.file)).toContain(origin);
    expect(read(f.file)).not.toContain(second);
    f.switchTo(origin);
    expect(await f.disconnect()).toMatchObject({ ok: true });
    expect(existsSync(f.opencodeV1Plugin)).toBe(false);
  });

  it("does not mistake successful MCP setup for a live plugin when the bundle is missing", async () => {
    const f = fixture();
    unlinkSync(f.v1Asset);
    expect(await f.connect()).toMatchObject({
      ok: false,
      failureStage: "bus_register",
    });
    expect(f.row()).toMatchObject({
      localVerified: false,
      status: "settings_added",
    });
    expect(existsSync(f.opencodeV1Plugin)).toBe(false);
    expect(existsSync(f.file)).toBe(false);
  });

  it("does not upgrade over a user-edited v1 plugin", async () => {
    const f = fixture("2.0.0");
    write(f.opencodeV1Plugin, "// user");
    expect(await f.connect()).toMatchObject({
      ok: false,
      error: expect.stringContaining("plugins/oa-bus.js"),
    });
    expect(read(f.opencodeV1Plugin)).toBe("// user");
    expect(existsSync(f.file)).toBe(false);
    expect(existsSync(f.opencodeCli)).toBe(false);
    expect(existsSync(f.tuiFile)).toBe(false);
  });

  it("keeps the existing MCP settings and TUI registration on an unsafe downgrade", async () => {
    const f = fixture("2.0.0");
    expect(await f.connect()).toMatchObject({ ok: true });
    const config = read(f.file);
    const registration = read(f.opencodeCli);
    write(f.tuiFile, "// customized");
    f.setVersion("1.19.6");
    expect(await f.connect()).toMatchObject({
      ok: false,
      error: expect.stringContaining("TUI plugin"),
    });
    expect(read(f.file)).toBe(config);
    expect(read(f.opencodeCli)).toBe(registration);
    expect(read(f.tuiFile)).toBe("// customized");
    expect(existsSync(f.opencodeV1Plugin)).toBe(false);
  });

  it("keeps a standalone v2 bus and TUI installation intact across a Desktop connection", async () => {
    const f = fixture("2.0.0");
    const bus = { type: "local", command: ["oa-bus", "mcp", "opencode"] };
    write(f.file, JSON.stringify({ mcp: { servers: { oa_bus: bus } } }));
    write(f.opencodeCli, JSON.stringify({ plugins: [f.opencodePlugin] }));
    write(f.tuiFile, "// standalone TUI");
    expect(await f.connect()).toMatchObject({ ok: true });
    expect(await f.disconnect()).toMatchObject({ ok: true });
    expect(JSON.parse(read(f.file)).mcp.servers).toEqual({ oa_bus: bus });
    expect(read(f.tuiFile)).toBe("// standalone TUI");
    expect(JSON.parse(read(f.opencodeCli)).plugins).toEqual([f.opencodePlugin]);
  });

  it.skipIf(windows)(
    "never writes through a symlinked plugins directory",
    async () => {
      const f = fixture();
      const outside = homeDir();
      mkdirSync(dirname(f.file), { recursive: true });
      symlinkSync(outside, dirname(f.opencodeV1Plugin), "dir");
      expect(await f.connect()).toMatchObject({ ok: false });
      expect(existsSync(join(outside, "oa-bus.js"))).toBe(false);
      expect(f.row()?.localVerified).toBe(false);
    },
  );

  it.skipIf(windows).each(["darwin", "linux"] as const)(
    "finds a %s GUI user's OpenCode binary outside shell PATH",
    async (platform) => {
      const home = homeDir();
      const bin = join(home, ".opencode/bin/opencode");
      write(bin, '#!/bin/sh\necho "opencode 1.19.6"\n');
      const oc = desktopOpenCode({ homeDir: home }, platform, {
        PATH: "/no-commands",
      });
      expect(oc.bin).toBe(bin);
      expect(await oc.probe()).toEqual({ kind: "v1", version: "1.19.6" });
    },
  );
});
