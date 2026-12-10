// agy S1b: `oa-bus install` wires Antigravity (agy).
// A fake agy on PATH (deps.which) and a scratch HOME only: no real agy runs.
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsoncValue } from "@oa/bus-adapter-mcp-json";
import { writeT3CodeToken } from "@oa/bus-daemon";
import { describe, expect, it, vi } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { install } from "../src/commands/install.ts";
import { uninstall } from "../src/commands/uninstall.ts";
import type { Ctx } from "../src/context.ts";
import {
  type AdapterDeps,
  agyProblem,
  checkAdapters,
  inspectT3AgyConfigs,
  installAdapters,
  uninstallAdapters,
} from "../src/steps/adapters.ts";
import {
  discoverT3AgyMcpConfigs,
  readRegularNoFollow,
  writeRegularNoFollow,
} from "../src/steps/antigravity.ts";
import { leftoverTargets } from "../src/steps/leftovers.ts";
import { type Fake, fakeCtx, HUB, LABEL, status, TOKEN } from "./fake.ts";

const BIN = ["/opt/node/bin/node", "/h/.oa-bus/bin/oa-bus.js"];

function setup(opts: { env?: Record<string, string>; onPath?: boolean } = {}): {
  h: string;
  deps: AdapterDeps;
  file: string;
} {
  const h = mkdtempSync(join(tmpdir(), "ob-agy-"));
  const deps: AdapterDeps = {
    home: h,
    env: opts.env ?? {},
    busBin: BIN,
    assets: { pi: "PI_ASSET", opencodePlugin: "PLUGIN_JS" },
    which: (cmd) => (opts.onPath ?? true) && cmd === "agy",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  };
  return { h, deps, file: join(h, ".gemini/config/mcp_config.json") };
}

const put = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};
const read = (path: string) => readFileSync(path, "utf8");
/** Our entry, pinned to the bus home it was installed for, default too (agy S2b). */
const ours = (busHome: string) => ({
  command: BIN[0],
  args: [BIN[1], "mcp", "antigravity"],
  env: { OA_BUS_HOME: busHome },
});

// The shape `agy mcp add` writes, with comments and a trailing comma agy accepts.
const THEIRS = `{
  // mine
  "mcpServers": {
    "fs": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/work"], /* keep */
    },
    "remote": { "url": "https://mcp.example.com/mcp" },
  },
  "other": true
}
`;

describe("Antigravity wiring (agy S1b)", () => {
  it("skips wiring when agy is absent", async () => {
    const { deps, file } = setup({ onPath: false });
    const r = await installAdapters(deps);
    expect(r.installed).not.toContain("antigravity");
    expect(r.absent).toContain("antigravity");
    expect(() => lstatSync(file)).toThrow();
    expect(checkAdapters(deps).antigravity).toBe("absent");
  });

  it("adds the oa_bus stdio entry when agy is on PATH", async () => {
    const { h, deps, file } = setup();
    const r = await installAdapters(deps);
    expect(r.installed).toEqual(["antigravity"]);
    expect(JSON.parse(read(file))).toEqual({
      mcpServers: { oa_bus: ours(join(h, ".oa-bus")) },
    });
    expect(checkAdapters(deps).antigravity).toBe("configured");
    expect(checkAdapters({ ...deps, busBin: undefined }).antigravity).toBe(
      "configured",
    );
  });

  it("finds agy by its folder when it is not on PATH", async () => {
    const { h, deps, file } = setup({ onPath: false });
    expect(checkAdapters(deps).antigravity).toBe("absent");
    mkdirSync(join(h, ".gemini/antigravity"), { recursive: true });
    expect(checkAdapters(deps).antigravity).toBe("missing");
    await installAdapters(deps);
    expect(JSON.parse(read(file)).mcpServers.oa_bus).toEqual(
      ours(join(h, ".oa-bus")),
    );
  });

  it("keeps every other key and entry byte for byte, and uninstall gives the file back", async () => {
    const { deps, file } = setup();
    put(file, THEIRS);
    await installAdapters(deps);
    const after = read(file);
    expect(after.startsWith(THEIRS.slice(0, THEIRS.indexOf('"remote"')))).toBe(
      true,
    );
    expect(after).toContain('"other": true');
    expect(after).toContain("/* keep */");
    expect(checkAdapters(deps).antigravity).toBe("configured");
    const r = await uninstallAdapters(deps);
    expect(r.removed).toEqual(["antigravity"]);
    expect(read(file)).toBe(THEIRS);
  });

  it("a second install changes nothing", async () => {
    const { deps, file } = setup();
    put(file, THEIRS);
    await installAdapters(deps);
    const text = read(file);
    const ino = statSync(file).ino;
    await installAdapters(deps);
    expect(read(file)).toBe(text);
    // Not rewritten: an atomic write would be a new inode.
    expect(statSync(file).ino).toBe(ino);
  });

  it("takes agy's empty file, and uninstall leaves {} for purge to see as empty", async () => {
    const { h, deps, file } = setup();
    put(file, "");
    await installAdapters(deps);
    expect(JSON.parse(read(file)).mcpServers.oa_bus).toEqual(
      ours(join(h, ".oa-bus")),
    );
    await uninstallAdapters(deps);
    expect(JSON.parse(read(file))).toEqual({});
    expect(leftoverTargets({ home: h, env: deps.env }).files).toContain(file);
  });

  it("keeps the user's own keys on our entry, like a server they turned off", async () => {
    const { h, deps, file } = setup();
    put(
      file,
      JSON.stringify({
        mcpServers: {
          oa_bus: {
            command: "/old/oa-bus",
            args: ["mcp", "antigravity"],
            disabled: true,
            env: { DEBUG: "1" },
          },
        },
      }),
    );
    await installAdapters(deps);
    expect(JSON.parse(read(file)).mcpServers.oa_bus).toEqual({
      ...ours(join(h, ".oa-bus")),
      disabled: true,
      env: { DEBUG: "1", OA_BUS_HOME: join(h, ".oa-bus") },
    });
    expect(agyProblem(deps)).toEqual({ file, problem: "disabled" });
  });

  it("a moved bus home goes in the entry's env, and back to the default pin", async () => {
    const { h, deps, file } = setup();
    const moved = { ...deps, busHome: join(h, "elsewhere") };
    await installAdapters(moved);
    expect(JSON.parse(read(file)).mcpServers.oa_bus.env).toEqual({
      OA_BUS_HOME: join(h, "elsewhere"),
    });
    expect(checkAdapters(moved).antigravity).toBe("configured");
    expect(checkAdapters(deps).antigravity).toBe("missing");
    await installAdapters(deps);
    expect(JSON.parse(read(file)).mcpServers.oa_bus).toEqual(
      ours(join(h, ".oa-bus")),
    );
  });

  it("writes through a symlink: the link stays a link", async () => {
    const { h, deps, file } = setup();
    const real = join(h, "dotfiles/mcp_config.json");
    put(real, THEIRS);
    mkdirSync(join(file, ".."), { recursive: true });
    symlinkSync(real, file);
    await installAdapters(deps);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(jsoncValue(read(real), ["mcpServers", "oa_bus"])).toEqual(
      ours(join(h, ".oa-bus")),
    );
    expect(realpathSync(file)).toBe(realpathSync(real));
  });

  it("keeps a byte-order mark agy wrote", async () => {
    const { deps, file } = setup();
    put(file, `﻿${THEIRS}`);
    await installAdapters(deps);
    expect(read(file).startsWith("﻿{")).toBe(true);
    expect(checkAdapters(deps).antigravity).toBe("configured");
    await uninstallAdapters(deps);
    expect(read(file)).toBe(`﻿${THEIRS}`);
  });

  it("skips a file that isn't JSON and leaves it untouched", async () => {
    const { deps, file } = setup();
    put(file, "{ not json");
    const r = await installAdapters(deps);
    expect(r.skipped.map((s) => s.harness)).toEqual(["antigravity"]);
    expect(read(file)).toBe("{ not json");
    expect(agyProblem(deps)).toEqual({ file, problem: "malformed" });
    expect(checkAdapters(deps).antigravity).toBe("missing");
  });

  it("uninstall removes only our entry, even when agy is absent", async () => {
    const { deps, file } = setup();
    put(file, THEIRS);
    await installAdapters(deps);
    const r = await uninstallAdapters({ ...deps, env: {} });
    expect(r.removed).toEqual(["antigravity"]);
    expect(read(file)).toBe(THEIRS);
    expect((await uninstallAdapters(deps)).removed).toEqual([]);
  });
});

/** A ctx with agy on PATH, approved on HUB. */
function make(second = false, over: Partial<Ctx> = {}): Fake {
  const ctx = fakeCtx({
    which: (c) => c === "agy",
    env: {},
    service: {
      kind: "launchd" as const,
      ensure: vi.fn(async () => ({})),
      remove: vi.fn(async () => ({ unit: "launchd" as const })),
      cli: () => BIN,
      argv: () => BIN,
    },
    status: vi.fn(async () => status()),
    ...over,
  });
  if (second) ctx.home = join(ctx.userHome, "second-bus");
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({
      hub: HUB,
      machine_id: "m",
      label: LABEL,
      machine_token: TOKEN,
    }),
    { mode: 0o600 },
  );
  return ctx;
}
const agyFile = (ctx: Ctx) =>
  join(ctx.userHome, ".gemini/config/mcp_config.json");

describe("install, doctor and uninstall commands (agy S1b)", () => {
  it("install wires it, doctor says so, uninstall takes it out", async () => {
    const ctx = make();
    expect(await install({ label: LABEL, hub: HUB }, ctx)).toBe(0);
    expect(ctx.out().join("\n")).toContain("Configured Antigravity");
    expect(JSON.parse(read(agyFile(ctx))).mcpServers.oa_bus).toEqual(
      ours(ctx.home),
    );
    await doctor(ctx);
    expect(ctx.all()).toContain("[[success]]✓[[/success]]  Antigravity wired");
    expect(await uninstall({ purge: false }, ctx)).toBe(0);
    expect(ctx.out().join("\n")).toContain("Removed the bus from Antigravity");
    expect(JSON.parse(read(agyFile(ctx)))).toEqual({});
  });

  it("doctor: not wired, and a file that isn't JSON, each with a fix", async () => {
    const ctx = make();
    await doctor(ctx);
    expect(ctx.all()).toEqual(
      expect.arrayContaining([
        "[[danger]]×[[/danger]]  Antigravity is not wired",
        "   Run npx @open-artifacts/bus to wire it.",
      ]),
    );
    const bad = make();
    put(agyFile(bad), "{ nope");
    await doctor(bad);
    expect(bad.all()).toEqual(
      expect.arrayContaining([
        "[[danger]]×[[/danger]]  Antigravity is not wired: ~/.gemini/config/mcp_config.json isn't valid JSON",
        "   Fix that file, then run npx @open-artifacts/bus again.",
      ]),
    );
  });

  it("doctor says nothing about Antigravity when agy is absent", async () => {
    const ctx = make(false, { which: () => false });
    await doctor(ctx);
    expect(ctx.all().join("\n")).not.toContain("Antigravity");
  });

  it("a second bus home (--home, --alongside) leaves agy's config alone", async () => {
    const ctx = make(true);
    put(agyFile(ctx), THEIRS);
    expect(
      await install({ label: LABEL, hub: HUB, alongside: true }, ctx),
    ).toBe(0);
    expect(read(agyFile(ctx))).toBe(THEIRS);
    expect(await uninstall({ purge: false }, ctx)).toBe(0);
    expect(read(agyFile(ctx))).toBe(THEIRS);
  });
});

describe("oa-bus mcp antigravity (agy S1b)", () => {
  it("loads the Antigravity server", async () => {
    const { mcp } = await import("../src/commands/mcp.ts");
    const load = vi.fn(async () => ({}));
    expect(await mcp("antigravity", fakeCtx(), load)).toBeUndefined();
    expect(load).toHaveBeenCalledWith("antigravity");
  });
});

describe("T3 Code isolated Antigravity mcp_config.json wiring (#2688)", () => {
  const t3AgyPath = (t3Home: string, hash: string) =>
    join(
      t3Home,
      "userdata",
      "providers",
      "antigravity",
      hash,
      "config",
      "mcp_config.json",
    );

  const writeMachine = (busHome: string) => {
    mkdirSync(busHome, { recursive: true });
    writeFileSync(
      join(busHome, "machine.json"),
      JSON.stringify({
        hub: HUB,
        machine_id: "m",
        label: LABEL,
        machine_token: TOKEN,
      }),
      { mode: 0o600 },
    );
  };

  it("handles 0-byte mcp_config.json and multiple provider hashes across install, check, and uninstall", async () => {
    const { h, deps } = setup({ onPath: false });
    const busHome = join(h, ".oa-bus");
    writeMachine(busHome);

    const t3Home = join(h, ".t3");
    const cfgA = t3AgyPath(t3Home, "hash-alpha");
    const cfgB = t3AgyPath(t3Home, "hash-beta");
    // 0-byte file in hash-alpha, existing user server in hash-beta
    put(cfgA, "");
    put(
      cfgB,
      JSON.stringify(
        {
          mcpServers: {
            custom: { command: "npx", args: ["custom-mcp"] },
          },
        },
        null,
        2,
      ) + "\n",
    );

    expect(discoverT3AgyMcpConfigs(h)).toEqual([cfgA, cfgB]);
    expect(checkAdapters(deps).antigravity).toBe("missing");

    const installed = await installAdapters({
      ...deps,
      busHome,
      hub: HUB,
    });
    expect(installed.installed).toContain("antigravity");

    // Both provider configs have oa_bus AND open-artifacts (mcp-artifacts proxy)
    for (const file of [cfgA, cfgB]) {
      const parsed = JSON.parse(read(file));
      expect(parsed.mcpServers.oa_bus).toEqual(ours(busHome));
      expect(parsed.mcpServers["open-artifacts"]).toEqual({
        command: BIN[0],
        args: [BIN[1], "mcp-artifacts", "--instance", HUB],
      });
    }
    // Existing custom server in hash-beta preserved
    expect(JSON.parse(read(cfgB)).mcpServers.custom).toEqual({
      command: "npx",
      args: ["custom-mcp"],
    });
    // Standalone ~/.gemini/config/mcp_config.json was not unnecessarily created
    expect(() =>
      lstatSync(join(h, ".gemini/config/mcp_config.json")),
    ).toThrow();

    expect(checkAdapters({ ...deps, busHome }).antigravity).toBe("configured");
    expect(
      inspectT3AgyConfigs({ home: h, busHome, busBin: BIN }).problems,
    ).toEqual([]);

    // Idempotent second install changes nothing
    const beforeA = read(cfgA);
    const inoA = statSync(cfgA).ino;
    await installAdapters({ ...deps, busHome, hub: HUB });
    expect(read(cfgA)).toBe(beforeA);
    expect(statSync(cfgA).ino).toBe(inoA);

    // Uninstall cleanly removes oa_bus and open-artifacts from both configs
    const removed = await uninstallAdapters({ ...deps, busHome });
    expect(removed.removed).toContain("antigravity");
    expect(JSON.parse(read(cfgA))).toEqual({});
    expect(JSON.parse(read(cfgB))).toEqual({
      mcpServers: {
        custom: { command: "npx", args: ["custom-mcp"] },
      },
    });
  });

  it("refuses symlinked directories and symlinked mcp_config.json files without touching targets", async () => {
    const { h, deps } = setup({ onPath: false });
    const busHome = join(h, ".oa-bus");
    writeMachine(busHome);

    const t3Home = join(h, "custom-t3");
    const env = { T3CODE_HOME: t3Home };

    // Outside target files that must never be touched
    const secretFile = join(h, "outside-secret.json");
    const secretContent = '{"mcpServers":{"secret":{"command":"keep"}}}\n';
    put(secretFile, secretContent);

    const outsideDir = join(h, "outside-provider");
    const outsideConfigFile = join(outsideDir, "config", "mcp_config.json");
    put(outsideConfigFile, secretContent);

    // 1. Symlinked mcp_config.json inside real provider dir
    const symFile = t3AgyPath(t3Home, "hash-sym-file");
    mkdirSync(join(symFile, ".."), { recursive: true });
    symlinkSync(secretFile, symFile);

    // 2. Symlinked provider hash directory
    const symHashDir = join(
      t3Home,
      "userdata",
      "providers",
      "antigravity",
      "hash-sym-dir",
    );
    symlinkSync(outsideDir, symHashDir);

    // 3. Symlinked config directory
    const symConfigParent = join(
      t3Home,
      "userdata",
      "providers",
      "antigravity",
      "hash-sym-cfg",
    );
    mkdirSync(symConfigParent, { recursive: true });
    symlinkSync(join(outsideDir, "config"), join(symConfigParent, "config"));

    // 4. One legitimate real 0-byte config alongside the symlinks
    const goodFile = t3AgyPath(t3Home, "hash-real");
    put(goodFile, "");

    expect(discoverT3AgyMcpConfigs(h, env)).toEqual([goodFile]);
    expect(() => readRegularNoFollow(symFile)).toThrow();
    expect(() => writeRegularNoFollow(symFile, "{}\n")).toThrow();

    await installAdapters({ ...deps, busHome, env, hub: HUB });

    // Real file was wired; symlink targets remain completely untouched
    expect(JSON.parse(read(goodFile)).mcpServers.oa_bus).toEqual(ours(busHome));
    expect(read(secretFile)).toBe(secretContent);
    expect(read(outsideConfigFile)).toBe(secretContent);

    // Symlinked userdata root refuses all discovery
    const symT3Home = join(h, "sym-t3-root");
    mkdirSync(symT3Home, { recursive: true });
    symlinkSync(join(t3Home, "userdata"), join(symT3Home, "userdata"));
    expect(discoverT3AgyMcpConfigs(h, { T3CODE_HOME: symT3Home })).toEqual([]);
  });

  it("doctor refuses to report Antigravity or T3 Code wired when a T3 Antigravity config is missing oa_bus or mcp-artifacts", async () => {
    const ctx = make(false, {
      which: (c) => c === "agy" || c === "t3",
    });
    const t3Home = join(ctx.userHome, ".t3");
    const t3Cfg = t3AgyPath(t3Home, "hash-doc-1");
    // Valid T3 token exists, and standalone Antigravity is wired via install FIRST
    writeT3CodeToken(ctx.home, {
      token: "t3_doc_valid_token",
      t3Home,
      label: "oa-bus",
      source: "cli",
    });
    expect(await install({ label: LABEL, hub: HUB }, ctx)).toBe(0);

    // Now T3 Code creates a fresh 0-byte isolated Antigravity mcp_config.json
    put(t3Cfg, "");

    // 1. Both oa_bus and mcp-artifacts missing -> doctor MUST NOT report Antigravity or T3 Code wired
    const docMissing = make(false, {
      home: ctx.home,
      userHome: ctx.userHome,
      which: (c) => c === "agy" || c === "t3",
    });
    const code1 = await doctor(docMissing);
    const out1 = docMissing.all().join("\n");
    expect(code1).toBe(1);
    expect(out1).not.toContain("Antigravity wired");
    expect(out1).not.toContain("T3 Code wired");
    expect(out1).toContain("Antigravity is not wired");
    expect(out1).toContain("T3 Code is not wired");

    // 2. Only oa_bus present, mcp-artifacts missing -> STILL must not report wired
    put(
      t3Cfg,
      JSON.stringify({ mcpServers: { oa_bus: ours(ctx.home) } }, null, 2) +
        "\n",
    );
    const docNoProxy = make(false, {
      home: ctx.home,
      userHome: ctx.userHome,
      which: (c) => c === "agy" || c === "t3",
    });
    const code2 = await doctor(docNoProxy);
    const out2 = docNoProxy.all().join("\n");
    expect(code2).toBe(1);
    expect(out2).not.toContain("Antigravity wired");
    expect(out2).not.toContain("T3 Code wired");
    expect(out2).toContain("missing the machine MCP proxy entry");

    // 3. Re-running install wires the T3 Antigravity config -> doctor now reports both wired
    expect(
      await install(
        { label: LABEL, hub: HUB },
        make(false, {
          home: ctx.home,
          userHome: ctx.userHome,
          which: (c) => c === "agy" || c === "t3",
        }),
      ),
    ).toBe(0);
    const docOk = make(false, {
      home: ctx.home,
      userHome: ctx.userHome,
      which: (c) => c === "agy" || c === "t3",
    });
    await doctor(docOk);
    const out3 = docOk.all().join("\n");
    expect(out3).toContain("[[success]]✓[[/success]]  Antigravity wired");
    expect(out3).toContain("[[success]]✓[[/success]]  T3 Code wired");
  });
});
