// agy S1b: `oa-bus install` wires Antigravity (agy).
// A fake agy on PATH (deps.which) and a scratch HOME only: no real agy runs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { jsoncValue } from "@oa/bus-adapter-mcp-json";
import { writeT3CodeToken } from "@oa/bus-daemon";
import { describe, expect, it, vi } from "vitest";
import { wiredTo } from "../src/bus-cmd.ts";
import { doctor } from "../src/commands/doctor.ts";
import { install } from "../src/commands/install.ts";
import { uninstall } from "../src/commands/uninstall.ts";
import type { Ctx } from "../src/context.ts";
import {
  type AdapterDeps,
  agyEntryIo,
  agyProblem,
  checkAdapters,
  inspectT3AgyConfigs,
  installAdapters,
  isAntigravityWired,
  t3AgyEntryIo,
  uninstallAdapters,
} from "../src/steps/adapters.ts";
import {
  installAgyEntries,
  restoreAgyEntries,
} from "../src/steps/agy-proof.ts";
import {
  agyPluginDir,
  assertTrustedDir,
  discoverT3AgyMcpConfigs,
  discoverT3AgyProviders,
  readRegularNoFollow,
  verifyTrustedDirChain,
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
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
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
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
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

  it("uninstall for bus home A preserves standalone ~/.gemini/config/mcp_config.json oa_bus pinned to bus home B", async () => {
    const { h, deps, file } = setup();
    const busHomeA = join(h, "bus-home-a");
    const busHomeB = join(h, "bus-home-b");
    put(file, THEIRS);

    await installAdapters({ ...deps, busHome: busHomeB });
    const installedByB = read(file);
    expect(jsoncValue(installedByB, ["mcpServers", "oa_bus"])).toEqual(
      ours(busHomeB),
    );

    // Uninstalling bus home A MUST leave bus home B's standalone oa_bus entry untouched
    const uninstA = await uninstallAdapters({ ...deps, busHome: busHomeA });
    expect(uninstA.removed).not.toContain("antigravity");
    expect(read(file)).toBe(installedByB);

    // Uninstalling bus home B removes its own entry cleanly
    const uninstB = await uninstallAdapters({ ...deps, busHome: busHomeB });
    expect(uninstB.removed).toContain("antigravity");
    expect(read(file)).toBe(THEIRS);
  });

  it("default-home standalone uninstall removes legacy unpinned oa_bus while non-default uninstall preserves it, and foreign pins are always preserved", async () => {
    const { h, deps, file } = setup();
    const busHomeA = join(h, "bus-home-a");
    const busHomeB = join(h, "bus-home-b");
    const legacyUnpinned = `${JSON.stringify(
      {
        mcpServers: {
          fs: { command: "npx", args: ["-y", "fs"] },
          oa_bus: {
            command: BIN[0],
            args: [BIN[1], "mcp", "antigravity"],
          },
        },
      },
      null,
      2,
    )}\n`;
    put(file, legacyUnpinned);

    // Non-default home uninstall MUST NOT remove legacy unpinned default-home oa_bus
    const nonDefault = await uninstallAdapters({ ...deps, busHome: busHomeA });
    expect(nonDefault.removed).not.toContain("antigravity");
    expect(read(file)).toBe(legacyUnpinned);

    // Default-home uninstall MUST remove legacy unpinned oa_bus
    const defaultRm = await uninstallAdapters(deps);
    expect(defaultRm.removed).toContain("antigravity");
    expect(JSON.parse(read(file))).toEqual({
      mcpServers: { fs: { command: "npx", args: ["-y", "fs"] } },
    });

    // Entry explicitly pinned to bus home B via env.OA_BUS_HOME MUST be preserved by default-home uninstall
    const pinnedByEnv = `${JSON.stringify(
      {
        mcpServers: {
          oa_bus: ours(busHomeB),
        },
      },
      null,
      2,
    )}\n`;
    put(file, pinnedByEnv);
    const defaultSkipEnv = await uninstallAdapters(deps);
    expect(defaultSkipEnv.removed).not.toContain("antigravity");
    expect(read(file)).toBe(pinnedByEnv);

    // Entry explicitly pinned to bus home B via --home flag MUST be preserved by default-home uninstall
    const pinnedByFlag = `${JSON.stringify(
      {
        mcpServers: {
          oa_bus: {
            command: BIN[0],
            args: [BIN[1], "--home", busHomeB, "mcp", "antigravity"],
          },
        },
      },
      null,
      2,
    )}\n`;
    put(file, pinnedByFlag);
    const defaultSkipFlag = await uninstallAdapters(deps);
    expect(defaultSkipFlag.removed).not.toContain("antigravity");
    expect(read(file)).toBe(pinnedByFlag);
  });

  it("wiredTo() and isAntigravityWired() do not block on a FIFO at standalone mcp_config.json", () => {
    if (process.platform === "win32") return;
    const { h, file } = setup();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    execFileSync("mkfifo", [file]);

    const busHomeA = join(h, "non-default-bus");
    expect(isAntigravityWired({ home: h, busHome: busHomeA, env: {} })).toBe(
      false,
    );
    const ctx = fakeCtx({
      userHome: h,
      home: busHomeA,
      which: (cmd) => cmd === "agy",
    });
    expect(wiredTo(ctx)).toBe(false);
  });

  it("standalone agyEntryIo verifies full ~/.gemini ancestor trust chain and strictly rejects group/world-writable or symlinked ancestors", () => {
    if (process.platform === "win32") return;
    const { h, deps, file } = setup();
    const busHome = join(h, ".oa-bus");
    const geminiDir = join(h, ".gemini");
    const configDir = join(geminiDir, "config");

    // 1. Safe 0o700 permissions on busHome, ~/.gemini, ~/.gemini/config work cleanly
    mkdirSync(busHome, { recursive: true, mode: 0o700 });
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    chmodSync(busHome, 0o700);
    chmodSync(geminiDir, 0o700);
    chmodSync(configDir, 0o700);
    writeFileSync(file, "{}\n", { mode: 0o600 });

    const io = agyEntryIo({ ...deps, busHome, hub: HUB });
    expect(io.fileRoot).toBe(geminiDir);
    installAgyEntries(io, [{ origin: HUB }]);
    expect(JSON.parse(read(file)).mcpServers["open-artifacts"]).toEqual({
      serverUrl: `${HUB}/mcp`,
    });

    // 2. Group-writable restore record (0o660) MUST be rejected
    chmodSync(io.moved, 0o660);
    expect(() => restoreAgyEntries(io)).toThrow(/group- or world-writable/i);
    chmodSync(io.moved, 0o600);

    // 3. Group-writable (0o775) busHome, ~/.gemini, or ~/.gemini/config MUST be strictly rejected
    chmodSync(busHome, 0o775);
    expect(() => restoreAgyEntries(io)).toThrow(/group- or world-writable/i);
    chmodSync(busHome, 0o700);

    chmodSync(geminiDir, 0o775);
    expect(() => restoreAgyEntries(io)).toThrow(/group- or world-writable/i);
    chmodSync(geminiDir, 0o700);

    chmodSync(configDir, 0o775);
    expect(() => restoreAgyEntries(io)).toThrow(/group- or world-writable/i);
    chmodSync(configDir, 0o700);

    // 4. World-writable ~/.gemini ancestor (0o777) MUST be rejected by standalone claim verification
    chmodSync(geminiDir, 0o777);
    expect(() => restoreAgyEntries(io)).toThrow(/group- or world-writable/i);
    chmodSync(geminiDir, 0o700);

    // 5. Clean restore works once ancestors are safe again
    expect(restoreAgyEntries(io).restored).toEqual(["open-artifacts"]);

    // 6. Symlinked ~/.gemini ancestor MUST be rejected on claim creation
    const hSym = mkdtempSync(join(tmpdir(), "ob-agy-symroot-"));
    const outsideGemini = join(hSym, "outside-gemini");
    mkdirSync(join(outsideGemini, "config"), { recursive: true, mode: 0o700 });
    writeFileSync(join(outsideGemini, "config", "mcp_config.json"), "{}\n", {
      mode: 0o600,
    });
    symlinkSync(outsideGemini, join(hSym, ".gemini"));
    const symIo = agyEntryIo({
      ...deps,
      home: hSym,
      busHome: join(hSym, ".oa-bus"),
      hub: HUB,
    });
    expect(() => installAgyEntries(symIo, [{ origin: HUB }])).toThrow(
      /symlink/i,
    );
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
  mkdirSync(ctx.home, { recursive: true, mode: 0o700 });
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
        "   Run oa-bus to wire it.",
      ]),
    );
    const bad = make();
    put(agyFile(bad), "{ nope");
    await doctor(bad);
    expect(bad.all()).toEqual(
      expect.arrayContaining([
        "[[danger]]×[[/danger]]  Antigravity is not wired: ~/.gemini/config/mcp_config.json isn't valid JSON",
        "   Fix that file, then run oa-bus again.",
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

  /** Creates every directory segment from `root` down to `dir` with strict 0o700 perms. */
  const mkdirTrusted = (root: string, dir: string) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      let cur = root;
      chmodSync(cur, 0o700);
      const rel = relative(root, dir);
      if (rel) {
        for (const seg of rel.split(sep)) {
          if (!seg || seg === ".") continue;
          cur = join(cur, seg);
          chmodSync(cur, 0o700);
        }
      }
    }
  };

  /** Writes a T3 provider file with strict 0o700 ancestor dirs and 0o600 file perms. */
  const putT3 = (t3Home: string, file: string, text: string) => {
    mkdirTrusted(t3Home, dirname(file));
    writeFileSync(file, text, { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(file, 0o600);
  };

  /** Creates a real existing script file under `baseDir` so executable checks pass cleanly. */
  const realBin = (baseDir: string): string[] => {
    const script = join(baseDir, "oa-bus-test.js");
    writeFileSync(script, "// stub\n", { mode: 0o600 });
    return [process.execPath, script];
  };

  const oursFor = (bin: string[], busHome: string) => ({
    command: bin[0],
    args: [...bin.slice(1), "mcp", "antigravity"],
    env: { OA_BUS_HOME: busHome },
  });

  const writeMachine = (busHome: string) => {
    mkdirSync(busHome, { recursive: true, mode: 0o700 });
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
    const bin = realBin(h);
    const t3Deps: AdapterDeps = { ...deps, busBin: bin };
    const busHome = join(h, ".oa-bus");
    writeMachine(busHome);

    const t3Home = join(h, ".t3");
    const cfgA = t3AgyPath(t3Home, "hash-alpha");
    const cfgB = t3AgyPath(t3Home, "hash-beta");
    // 0-byte file in hash-alpha, existing user server in hash-beta
    putT3(t3Home, cfgA, "");
    putT3(
      t3Home,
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
    expect(checkAdapters(t3Deps).antigravity).toBe("missing");

    const installed = await installAdapters({
      ...t3Deps,
      busHome,
      hub: HUB,
    });
    expect(installed.installed).toContain("antigravity");

    // Both provider configs have oa_bus AND open-artifacts (mcp-artifacts proxy), mode 0600
    for (const file of [cfgA, cfgB]) {
      const parsed = JSON.parse(read(file));
      expect(parsed.mcpServers.oa_bus).toEqual(oursFor(bin, busHome));
      expect(parsed.mcpServers["open-artifacts"]).toEqual({
        command: bin[0],
        args: [bin[1], "mcp-artifacts", "--instance", HUB],
      });
      if (process.platform !== "win32") {
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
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

    expect(checkAdapters({ ...t3Deps, busHome }).antigravity).toBe(
      "configured",
    );
    expect(
      inspectT3AgyConfigs({ home: h, busHome, busBin: bin, which: deps.which })
        .problems,
    ).toEqual([]);

    // Idempotent second install changes nothing
    const beforeA = read(cfgA);
    const inoA = statSync(cfgA).ino;
    await installAdapters({ ...t3Deps, busHome, hub: HUB });
    expect(read(cfgA)).toBe(beforeA);
    expect(statSync(cfgA).ino).toBe(inoA);

    // Uninstall cleanly removes oa_bus and open-artifacts from both configs
    const removed = await uninstallAdapters({ ...t3Deps, busHome });
    expect(removed.removed).toContain("antigravity");
    expect(JSON.parse(read(cfgA))).toEqual({});
    expect(JSON.parse(read(cfgB))).toEqual({
      mcpServers: {
        custom: { command: "npx", args: ["custom-mcp"] },
      },
    });
  });

  it("refuses symlinked ancestors/leaves, non-owned or group/world-writable dirs, and FIFOs without blocking or touching targets", async () => {
    const { h, deps } = setup({ onPath: false });
    const bin = realBin(h);
    const t3Deps: AdapterDeps = { ...deps, busBin: bin };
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
    putT3(outsideDir, outsideConfigFile, secretContent);

    // 1. Symlinked mcp_config.json inside real trusted provider dir
    const symFile = t3AgyPath(t3Home, "hash-sym-file");
    mkdirTrusted(t3Home, dirname(symFile));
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
    mkdirTrusted(t3Home, symConfigParent);
    symlinkSync(join(outsideDir, "config"), join(symConfigParent, "config"));

    // 4. World-writable (0777) and group-writable (0775) provider dirs rejected on POSIX
    const worldWritableFile = t3AgyPath(t3Home, "hash-world-writable");
    putT3(t3Home, worldWritableFile, secretContent);
    const groupWritableFile = t3AgyPath(t3Home, "hash-group-writable");
    putT3(t3Home, groupWritableFile, secretContent);
    if (process.platform !== "win32") {
      chmodSync(dirname(worldWritableFile), 0o777);
      chmodSync(dirname(dirname(groupWritableFile)), 0o775);
    }

    // 5. FIFO leaf rejected without blocking (O_NONBLOCK + fstatSync.isFile())
    const fifoFile = t3AgyPath(t3Home, "hash-fifo");
    mkdirTrusted(t3Home, dirname(fifoFile));
    let hasFifo = false;
    if (process.platform !== "win32") {
      try {
        execFileSync("mkfifo", [fifoFile]);
        chmodSync(fifoFile, 0o600);
        hasFifo = true;
      } catch {}
    }

    // 6. One legitimate real 0-byte config alongside all untrusted entries
    const goodFile = t3AgyPath(t3Home, "hash-real");
    putT3(t3Home, goodFile, "");

    expect(discoverT3AgyMcpConfigs(h, env)).toEqual([goodFile]);
    expect(() => readRegularNoFollow(symFile, { rootDir: t3Home })).toThrow();
    expect(() =>
      writeRegularNoFollow(symFile, "{}\n", { rootDir: t3Home }),
    ).toThrow();
    // Symlinked ancestor rejected even when leaf file is regular
    const symAncestorLeaf = join(symConfigParent, "config", "mcp_config.json");
    expect(() =>
      readRegularNoFollow(symAncestorLeaf, { rootDir: t3Home }),
    ).toThrow();
    expect(() =>
      writeRegularNoFollow(symAncestorLeaf, "{}\n", { rootDir: t3Home }),
    ).toThrow();

    if (process.platform !== "win32") {
      // World-writable and group-writable dir rejection
      expect(() =>
        readRegularNoFollow(worldWritableFile, { rootDir: t3Home }),
      ).toThrow();
      expect(() =>
        writeRegularNoFollow(worldWritableFile, "{}\n", { rootDir: t3Home }),
      ).toThrow();
      expect(() =>
        readRegularNoFollow(groupWritableFile, { rootDir: t3Home }),
      ).toThrow();
      expect(() =>
        writeRegularNoFollow(groupWritableFile, "{}\n", { rootDir: t3Home }),
      ).toThrow();

      // Non-owned dir/file rejection (simulated foreign UID)
      const foreignUid = (process.getuid?.() ?? 1000) + 99999;
      expect(discoverT3AgyMcpConfigs(h, env, { uid: foreignUid })).toEqual([]);
      expect(() =>
        readRegularNoFollow(goodFile, { rootDir: t3Home, uid: foreignUid }),
      ).toThrow();
      expect(() =>
        writeRegularNoFollow(goodFile, "{}\n", {
          rootDir: t3Home,
          uid: foreignUid,
        }),
      ).toThrow();

      // FIFO leaf rejection without hanging — both direct helpers and agy-proof install/restore
      expect(hasFifo).toBe(true);
      expect(() =>
        readRegularNoFollow(fifoFile, { rootDir: t3Home }),
      ).toThrow();
      expect(() =>
        writeRegularNoFollow(fifoFile, "{}\n", { rootDir: t3Home }),
      ).toThrow();
      const fifoIo = t3AgyEntryIo(
        { ...t3Deps, busHome, env, hub: HUB },
        fifoFile,
      );
      expect(() => installAgyEntries(fifoIo, [{ origin: HUB }])).toThrow();
      // Sidecar moved file as FIFO/symlink also fails without blocking
      const sidecarFifo = join(h, "sidecar-fifo.json");
      execFileSync("mkfifo", [sidecarFifo]);
      expect(() =>
        restoreAgyEntries({
          ...fifoIo,
          file: goodFile,
          moved: sidecarFifo,
        }),
      ).toThrow();
      const sidecarSym = join(h, "sidecar-sym.json");
      symlinkSync(secretFile, sidecarSym);
      expect(() =>
        restoreAgyEntries({
          ...fifoIo,
          file: goodFile,
          moved: sidecarSym,
        }),
      ).toThrow();
    }

    await installAdapters({ ...t3Deps, busHome, env, hub: HUB });

    // Real file was wired; symlink and world/group-writable targets remain untouched
    expect(JSON.parse(read(goodFile)).mcpServers.oa_bus).toEqual(
      oursFor(bin, busHome),
    );
    expect(read(secretFile)).toBe(secretContent);
    expect(read(outsideConfigFile)).toBe(secretContent);
    if (process.platform !== "win32") {
      expect(read(worldWritableFile)).toBe(secretContent);
      expect(read(groupWritableFile)).toBe(secretContent);
    }

    // Symlinked userdata root refuses all discovery
    const symT3Home = join(h, "sym-t3-root");
    mkdirTrusted(symT3Home, symT3Home);
    symlinkSync(join(t3Home, "userdata"), join(symT3Home, "userdata"));
    expect(discoverT3AgyMcpConfigs(h, { T3CODE_HOME: symT3Home })).toEqual([]);

    // Symlinked T3CODE_HOME itself refuses all discovery
    const symHomeLink = join(h, "sym-t3-home-link");
    symlinkSync(t3Home, symHomeLink);
    expect(discoverT3AgyMcpConfigs(h, { T3CODE_HOME: symHomeLink })).toEqual(
      [],
    );
  });

  it("rejects group-writable restore records and symlinked or world-writable .oa-bus-claims directories", () => {
    if (process.platform === "win32") return;
    const { h, deps } = setup({ onPath: false });
    const bin = realBin(h);
    const t3Deps: AdapterDeps = { ...deps, busBin: bin };
    const busHome = join(h, ".oa-bus");
    mkdirSync(busHome, { recursive: true, mode: 0o700 });
    const t3Home = join(h, ".t3");
    const cfg = t3AgyPath(t3Home, "hash-claims-guard");
    putT3(t3Home, cfg, "{}\n");

    // 1. Group-writable restore record (io.moved) MUST be rejected by readMoved
    const io = t3AgyEntryIo({ ...t3Deps, busHome, hub: HUB }, cfg);
    mkdirTrusted(busHome, dirname(io.moved));
    writeFileSync(
      io.moved,
      JSON.stringify({
        entries: [
          {
            name: "open-artifacts",
            origin: HUB,
            original: null,
            createdDigest: "0".repeat(64),
            native: true,
          },
        ],
      }),
      { mode: 0o600 },
    );
    chmodSync(io.moved, 0o660);
    expect(() => installAgyEntries(io, [{ origin: HUB }])).toThrow(
      /group- or world-writable/i,
    );
    expect(() => restoreAgyEntries(io)).toThrow(/group- or world-writable/i);

    // 2. Group-writable restore record ancestor directory MUST be rejected
    chmodSync(io.moved, 0o600);
    chmodSync(dirname(io.moved), 0o770);
    expect(() => restoreAgyEntries(io)).toThrow(/group- or world-writable/i);
    chmodSync(dirname(io.moved), 0o700);

    // 3. Symlinked .oa-bus-claims directory MUST be rejected without writing/removing inside target
    const outsideClaimsTarget = join(h, "outside-claims-target");
    mkdirSync(outsideClaimsTarget, { recursive: true, mode: 0o700 });
    const claimsDir = `${cfg}.oa-bus-claims`;
    // Remove valid moved file first so native install runs cleanly up to claim.add()
    putT3(t3Home, cfg, "{}\n");
    const nativeIo = t3AgyEntryIo({ ...t3Deps, busHome }, cfg);
    writeFileSync(nativeIo.moved, JSON.stringify({ entries: [] }), {
      mode: 0o600,
    });
    symlinkSync(outsideClaimsTarget, claimsDir);
    expect(() => installAgyEntries(nativeIo, [{ origin: HUB }])).toThrow(
      /symlink/i,
    );
    expect(lstatSync(claimsDir).isSymbolicLink()).toBe(true);
    // Re-check restore with a native moved record pointing at symlinked .oa-bus-claims
    putT3(
      t3Home,
      cfg,
      `${JSON.stringify(
        { mcpServers: { "open-artifacts": { serverUrl: `${HUB}/mcp` } } },
        null,
        2,
      )}\n`,
    );
    const entryMatch = read(cfg).match(/"open-artifacts":\s*(\{[\s\S]*?\})/);
    expect(entryMatch?.[1]).toBeTruthy();
    // Write a moved record whose native claim will be checked during restoreAgyEntries
    const entryHash = createHash("sha256")
      .update(entryMatch?.[1] ?? "")
      .digest("hex");
    writeFileSync(
      nativeIo.moved,
      JSON.stringify({
        entries: [
          {
            name: "open-artifacts",
            origin: HUB,
            original: null,
            createdDigest: entryHash,
            native: true,
          },
        ],
      }),
      { mode: 0o600 },
    );
    expect(() => restoreAgyEntries(nativeIo)).toThrow(/symlink/i);

    // 4. World-writable (0777) and group-writable (0775) .oa-bus-claims directory MUST be rejected
    unlinkSync(claimsDir);
    mkdirSync(claimsDir, { mode: 0o700 });
    chmodSync(claimsDir, 0o777);
    expect(() => restoreAgyEntries(nativeIo)).toThrow(
      /group- or world-writable/i,
    );
    chmodSync(claimsDir, 0o775);
    expect(() => restoreAgyEntries(nativeIo)).toThrow(
      /group- or world-writable/i,
    );

    // Clean installAgyEntries with world-writable .oa-bus-claims also throws
    putT3(t3Home, cfg, "{}\n");
    writeFileSync(nativeIo.moved, JSON.stringify({ entries: [] }), {
      mode: 0o600,
    });
    chmodSync(claimsDir, 0o777);
    expect(() => installAgyEntries(nativeIo, [{ origin: HUB }])).toThrow(
      /group- or world-writable/i,
    );
  });

  it("uninstall preserves pre-existing oa_bus and mcp-artifacts entries pointing to another bus home", async () => {
    const { h, deps } = setup({ onPath: false });
    const bin = realBin(h);
    const t3Deps: AdapterDeps = { ...deps, busBin: bin };
    const busHomeA = join(h, "bus-home-a");
    const busHomeB = join(h, "bus-home-b");
    writeMachine(busHomeA);
    writeMachine(busHomeB);

    const t3Home = join(h, ".t3");
    const cfg = t3AgyPath(t3Home, "hash-owned-by-b");
    putT3(t3Home, cfg, "");

    // Bus home B installs its oa_bus + open-artifacts entries
    await installAdapters({ ...t3Deps, busHome: busHomeB, hub: HUB });
    const installedByB = read(cfg);
    expect(JSON.parse(installedByB).mcpServers.oa_bus.env.OA_BUS_HOME).toBe(
      busHomeB,
    );
    expect(
      JSON.parse(installedByB).mcpServers["open-artifacts"].env.OA_BUS_HOME,
    ).toBe(busHomeB);

    // Bus home A uninstalls — MUST preserve B's oa_bus and open-artifacts entries untouched!
    const uninstA = await uninstallAdapters({ ...t3Deps, busHome: busHomeA });
    expect(uninstA.removed).not.toContain("antigravity");
    expect(read(cfg)).toBe(installedByB);

    // Bus home B uninstalls — removes its own entries cleanly
    const uninstB = await uninstallAdapters({ ...t3Deps, busHome: busHomeB });
    expect(uninstB.removed).toContain("antigravity");
    expect(JSON.parse(read(cfg))).toEqual({});
  });

  it("treats non-empty whitespace-only T3 mcp_config.json as malformed without overwriting", async () => {
    const { h, deps } = setup({ onPath: false });
    const bin = realBin(h);
    const t3Deps: AdapterDeps = { ...deps, busBin: bin };
    const busHome = join(h, ".oa-bus");
    writeMachine(busHome);

    const t3Home = join(h, ".t3");
    const wsCfg = t3AgyPath(t3Home, "hash-whitespace");
    const whitespaceContent = "   \n\t  \n";
    putT3(t3Home, wsCfg, whitespaceContent);

    const r = await installAdapters({ ...t3Deps, busHome, hub: HUB });
    expect(r.skipped.map((s) => s.harness)).toContain("antigravity");
    // Whitespace-only file MUST NOT be overwritten
    expect(read(wsCfg)).toBe(whitespaceContent);
    expect(
      inspectT3AgyConfigs({ home: h, busHome, busBin: bin, which: deps.which })
        .problems,
    ).toContainEqual({ file: wsCfg, problem: "malformed" });
  });

  it("isolates corrupt provider errors so healthy sibling providers still install and uninstall", async () => {
    const { h, deps } = setup({ onPath: false });
    const bin = realBin(h);
    const t3Deps: AdapterDeps = { ...deps, busBin: bin };
    const busHome = join(h, ".oa-bus");
    writeMachine(busHome);

    const t3Home = join(h, ".t3");
    // Sort order puts hash-1-corrupt BEFORE hash-2-healthy
    const corruptCfg = t3AgyPath(t3Home, "hash-1-corrupt");
    const healthyCfg = t3AgyPath(t3Home, "hash-2-healthy");
    const corruptBody = "{ not valid json";
    putT3(t3Home, corruptCfg, corruptBody);
    putT3(t3Home, healthyCfg, "");

    // Install: corrupt provider 1 fails cleanly in notes, healthy provider 2 IS wired!
    const inst = await installAdapters({ ...t3Deps, busHome, hub: HUB });
    expect(inst.installed).toContain("antigravity");
    expect(read(corruptCfg)).toBe(corruptBody);
    expect(inst.notes.join("\n")).toContain(corruptCfg);
    const healthyAfterInstall = JSON.parse(read(healthyCfg));
    expect(healthyAfterInstall.mcpServers.oa_bus).toEqual(
      oursFor(bin, busHome),
    );
    expect(healthyAfterInstall.mcpServers["open-artifacts"]).toEqual({
      command: bin[0],
      args: [bin[1], "mcp-artifacts", "--instance", HUB],
    });

    // Uninstall: corrupt provider 1 fails cleanly in notes, healthy provider 2 IS uninstalled!
    const uninst = await uninstallAdapters({ ...t3Deps, busHome });
    expect(uninst.removed).toContain("antigravity");
    expect(read(corruptCfg)).toBe(corruptBody);
    expect(uninst.notes.join("\n")).toContain(corruptCfg);
    expect(JSON.parse(read(healthyCfg))).toEqual({});
  });

  it("doctor flags missing config/mcp_config.json, disabled oa_bus, missing executables, and missing entries", async () => {
    const tmpBinBase = mkdtempSync(join(tmpdir(), "ob-agy-bin-"));
    const bin = realBin(tmpBinBase);
    const makeWithRealBin = (over: Partial<Ctx> = {}) =>
      make(false, {
        which: (c) => c === "agy" || c === "t3",
        service: {
          kind: "launchd" as const,
          ensure: vi.fn(async () => ({})),
          remove: vi.fn(async () => ({ unit: "launchd" as const })),
          cli: () => bin,
          argv: () => bin,
        },
        ...over,
      });

    const ctx = makeWithRealBin();
    const t3Home = join(ctx.userHome, ".t3");
    const t3Cfg = t3AgyPath(t3Home, "hash-doc-1");
    writeT3CodeToken(ctx.home, {
      token: "t3_doc_valid_token",
      t3Home,
      label: "oa-bus",
      source: "cli",
    });
    expect(await install({ label: LABEL, hub: HUB }, ctx)).toBe(0);

    // Case (a): Discovered T3 Antigravity provider directory missing config/mcp_config.json
    const missingCfgProviderDir = join(
      t3Home,
      "userdata",
      "providers",
      "antigravity",
      "hash-missing-cfg",
    );
    mkdirTrusted(t3Home, join(missingCfgProviderDir, "config"));
    expect(discoverT3AgyProviders(ctx.userHome)).toContainEqual({
      providerDir: missingCfgProviderDir,
      configDir: join(missingCfgProviderDir, "config"),
      mcpFile: join(missingCfgProviderDir, "config", "mcp_config.json"),
      status: "missing-config",
    });
    const docMissingCfg = makeWithRealBin({
      home: ctx.home,
      userHome: ctx.userHome,
    });
    expect(await doctor(docMissingCfg)).toBe(1);
    const outMissingCfg = docMissingCfg.all().join("\n");
    expect(outMissingCfg).not.toContain("Antigravity wired");
    expect(outMissingCfg).not.toContain("T3 Code wired");
    expect(outMissingCfg).toContain("is missing");
    expect(outMissingCfg).toContain("mcp_config.json");

    // Wire hash-missing-cfg by creating 0-byte file, plus hash-doc-1
    putT3(t3Home, join(missingCfgProviderDir, "config", "mcp_config.json"), "");
    putT3(t3Home, t3Cfg, "");

    // 1. Both oa_bus and mcp-artifacts missing -> doctor MUST NOT report wired
    const docMissing = makeWithRealBin({
      home: ctx.home,
      userHome: ctx.userHome,
    });
    expect(await doctor(docMissing)).toBe(1);
    const out1 = docMissing.all().join("\n");
    expect(out1).not.toContain("Antigravity wired");
    expect(out1).not.toContain("T3 Code wired");
    expect(out1).toContain("Antigravity is not wired");
    expect(out1).toContain("T3 Code is not wired");

    // 2. Re-run install to wire both provider configs cleanly -> doctor reports wired
    expect(
      await install(
        { label: LABEL, hub: HUB },
        makeWithRealBin({ home: ctx.home, userHome: ctx.userHome }),
      ),
    ).toBe(0);
    const docOk = makeWithRealBin({
      home: ctx.home,
      userHome: ctx.userHome,
    });
    await doctor(docOk);
    const outOk = docOk.all().join("\n");
    expect(outOk).toContain("[[success]]✓[[/success]]  Antigravity wired");
    expect(outOk).toContain("[[success]]✓[[/success]]  T3 Code wired");

    // Case (b): oa_bus entry in provider mcp_config.json has disabled: true -> MUST NOT report configured!
    const wiredDoc = JSON.parse(read(t3Cfg)) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    putT3(
      t3Home,
      t3Cfg,
      JSON.stringify(
        {
          mcpServers: {
            ...wiredDoc.mcpServers,
            oa_bus: { ...wiredDoc.mcpServers.oa_bus, disabled: true },
          },
        },
        null,
        2,
      ) + "\n",
    );
    expect(
      checkAdapters({
        home: ctx.userHome,
        busHome: ctx.home,
        env: {},
        busBin: bin,
        which: ctx.which,
      }).antigravity,
    ).toBe("missing");
    const docDisabled = makeWithRealBin({
      home: ctx.home,
      userHome: ctx.userHome,
    });
    expect(await doctor(docDisabled)).toBe(1);
    const outDisabled = docDisabled.all().join("\n");
    expect(outDisabled).not.toContain("Antigravity wired");
    expect(outDisabled).not.toContain("T3 Code wired");
    expect(outDisabled).toContain("has oa_bus disabled");

    // Case (c): wired proxy command points to a nonexistent executable -> MUST NOT report wired!
    putT3(
      t3Home,
      t3Cfg,
      JSON.stringify(
        {
          mcpServers: {
            oa_bus: wiredDoc.mcpServers.oa_bus,
            "open-artifacts": {
              command: "/nonexistent/oa-bus-gone",
              args: ["mcp-artifacts", "--instance", HUB],
            },
          },
        },
        null,
        2,
      ) + "\n",
    );
    const docBadProxyBin = makeWithRealBin({
      home: ctx.home,
      userHome: ctx.userHome,
    });
    expect(await doctor(docBadProxyBin)).toBe(1);
    const outBadProxyBin = docBadProxyBin.all().join("\n");
    expect(outBadProxyBin).not.toContain("Antigravity wired");
    expect(outBadProxyBin).not.toContain("T3 Code wired");
    expect(outBadProxyBin).toContain("/nonexistent/oa-bus-gone");
    expect(outBadProxyBin).toContain("which is missing");

    // Case (c2): wired oa_bus server command points to a nonexistent executable
    putT3(
      t3Home,
      t3Cfg,
      JSON.stringify(
        {
          mcpServers: {
            oa_bus: {
              command: "/nonexistent/node-gone",
              args: ["/nonexistent/oa-bus.js", "mcp", "antigravity"],
              env: { OA_BUS_HOME: ctx.home },
            },
            "open-artifacts": wiredDoc.mcpServers["open-artifacts"],
          },
        },
        null,
        2,
      ) + "\n",
    );
    expect(
      inspectT3AgyConfigs({
        home: ctx.userHome,
        busHome: ctx.home,
        which: ctx.which,
      }).problems,
    ).toContainEqual({
      file: t3Cfg,
      problem: "missing-executable",
      name: "oa_bus",
      missing: "/nonexistent/node-gone",
    });
    const docBadServerBin = makeWithRealBin({
      home: ctx.home,
      userHome: ctx.userHome,
    });
    expect(await doctor(docBadServerBin)).toBe(1);
    const outBadServerBin = docBadServerBin.all().join("\n");
    expect(outBadServerBin).not.toContain("Antigravity wired");
    expect(outBadServerBin).not.toContain("T3 Code wired");

    // Case (d): Empty command ("") in an enrolled proxy MUST fail the executable check
    putT3(
      t3Home,
      t3Cfg,
      `${JSON.stringify(
        {
          mcpServers: {
            oa_bus: wiredDoc.mcpServers.oa_bus,
            "open-artifacts": {
              command: "",
              args: ["mcp-artifacts", "--instance", HUB],
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    expect(
      inspectT3AgyConfigs({
        home: ctx.userHome,
        busHome: ctx.home,
        busBin: bin,
        which: ctx.which,
      }).problems,
    ).toContainEqual({
      file: t3Cfg,
      problem: "missing-executable",
      name: "open-artifacts",
      missing: "(empty command)",
    });
    const docEmptyCmd = makeWithRealBin({
      home: ctx.home,
      userHome: ctx.userHome,
    });
    expect(await doctor(docEmptyCmd)).toBe(1);
    const outEmptyCmd = docEmptyCmd.all().join("\n");
    expect(outEmptyCmd).not.toContain("Antigravity wired");
    expect(outEmptyCmd).not.toContain("T3 Code wired");
    expect(outEmptyCmd).toContain("(empty command)");

    // Case (e): Group/world-writable T3 provider file alongside a healthy sibling MUST NOT produce green
    if (process.platform !== "win32") {
      // Restore t3Cfg to healthy wired state first
      putT3(t3Home, t3Cfg, `${JSON.stringify(wiredDoc, null, 2)}\n`);
      expect(
        inspectT3AgyConfigs({
          home: ctx.userHome,
          busHome: ctx.home,
          busBin: bin,
          which: ctx.which,
        }).problems,
      ).toEqual([]);

      const writableCfg = t3AgyPath(t3Home, "hash-group-writable-doc");
      putT3(t3Home, writableCfg, `${JSON.stringify(wiredDoc, null, 2)}\n`);
      chmodSync(writableCfg, 0o660);

      expect(discoverT3AgyMcpConfigs(ctx.userHome)).not.toContain(writableCfg);
      expect(
        inspectT3AgyConfigs({
          home: ctx.userHome,
          busHome: ctx.home,
          busBin: bin,
          which: ctx.which,
        }).problems,
      ).toContainEqual({
        file: writableCfg,
        problem: "untrusted",
        reason: expect.stringMatching(/group- or world-writable/i),
      });
      const docWritable = makeWithRealBin({
        home: ctx.home,
        userHome: ctx.userHome,
      });
      expect(await doctor(docWritable)).toBe(1);
      const outWritable = docWritable.all().join("\n");
      expect(outWritable).not.toContain("Antigravity wired");
      expect(outWritable).not.toContain("T3 Code wired");
      expect(outWritable).toContain("is untrusted");
      expect(outWritable).toContain("group- or world-writable");
    }
  });

  it("full uninstall() for a non-default bus home cleans a healthy wired T3 provider even alongside a corrupt sibling", async () => {
    const tmpBinBase = mkdtempSync(join(tmpdir(), "ob-agy-bin-"));
    const bin = realBin(tmpBinBase);
    const ctx = make(true, {
      which: () => false,
      service: {
        kind: "launchd" as const,
        ensure: vi.fn(async () => ({})),
        remove: vi.fn(async () => ({ unit: "launchd" as const })),
        cli: () => bin,
        argv: () => bin,
      },
    });
    const t3Home = join(ctx.userHome, ".t3");
    const corruptCfg = t3AgyPath(t3Home, "hash-1-corrupt");
    const healthyCfg = t3AgyPath(t3Home, "hash-2-healthy");
    const corruptBody = "{ not valid json";
    putT3(t3Home, corruptCfg, corruptBody);
    putT3(t3Home, healthyCfg, "");

    // Install with non-default bus home wires the healthy sibling and records a note for the corrupt one
    expect(await install({ label: LABEL, hub: HUB }, ctx)).toBe(0);
    const healthyDoc = JSON.parse(read(healthyCfg));
    expect(healthyDoc.mcpServers.oa_bus).toEqual(oursFor(bin, ctx.home));
    expect(healthyDoc.mcpServers["open-artifacts"]).toEqual({
      command: bin[0],
      args: [bin[1], "mcp-artifacts", "--instance", HUB],
      env: { OA_BUS_HOME: ctx.home },
    });

    // checkAdapters reports missing because of the corrupt sibling (so doctor flags it),
    // yet isAntigravityWired() and wiredTo(ctx) MUST be true so uninstall() still unwires!
    expect(
      checkAdapters({
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        busBin: bin,
        which: ctx.which,
      }).antigravity,
    ).toBe("missing");
    expect(
      isAntigravityWired({
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
      }),
    ).toBe(true);
    expect(wiredTo(ctx)).toBe(true);

    // An unrelated non-default bus home MUST still see wiredTo() === false
    const otherCtx = fakeCtx({
      home: join(ctx.userHome, "third-bus"),
      userHome: ctx.userHome,
      which: () => false,
    });
    expect(wiredTo(otherCtx)).toBe(false);

    // Doctor still reports the corrupt sibling as a problem
    const docCtx = fakeCtx({
      home: ctx.home,
      userHome: ctx.userHome,
      which: () => false,
      service: ctx.service,
      status: ctx.status,
    });
    expect(await doctor(docCtx)).toBe(1);
    expect(docCtx.all().join("\n")).not.toContain("Antigravity wired");

    // Full uninstall() MUST run unwire() and clean the healthy provider while leaving the corrupt one intact
    const uninstCtx = fakeCtx({
      home: ctx.home,
      userHome: ctx.userHome,
      which: () => false,
      service: ctx.service,
      status: ctx.status,
    });
    expect(await uninstall({ purge: false }, uninstCtx)).toBe(0);
    expect(JSON.parse(read(healthyCfg))).toEqual({});
    expect(read(corruptCfg)).toBe(corruptBody);
  });

  it("uninstalling non-default bus home A cleans home A healthy T3 provider while preserving Claude oa_bus pinned to bus home B", async () => {
    const tmpBinBase = mkdtempSync(join(tmpdir(), "ob-agy-bin-"));
    const bin = realBin(tmpBinBase);
    const ctxA = make(true, {
      which: (c) => c === "claude",
      service: {
        kind: "launchd" as const,
        ensure: vi.fn(async () => ({})),
        remove: vi.fn(async () => ({ unit: "launchd" as const })),
        cli: () => bin,
        argv: () => bin,
      },
    });
    const busHomeA = ctxA.home;
    const busHomeB = join(ctxA.userHome, "bus-home-b");
    const t3Home = join(ctxA.userHome, ".t3");
    const corruptCfg = t3AgyPath(t3Home, "hash-1-corrupt");
    const healthyCfg = t3AgyPath(t3Home, "hash-2-healthy");
    const corruptBody = "{ invalid json";
    putT3(t3Home, corruptCfg, corruptBody);
    putT3(t3Home, healthyCfg, "");

    // Install home A (wires healthy T3 provider alongside corrupt sibling)
    expect(
      await install(
        { label: LABEL, hub: HUB },
        fakeCtx({
          home: busHomeA,
          userHome: ctxA.userHome,
          which: () => false,
          service: ctxA.service,
          status: ctxA.status,
        }),
      ),
    ).toBe(0);

    // Claude config has oa_bus explicitly pinned to bus home B!
    const claudeFile = join(ctxA.userHome, ".claude.json");
    const claudeB = `${JSON.stringify(
      {
        mcpServers: {
          oa_bus: {
            type: "stdio",
            command: bin[0],
            args: [bin[1], "mcp", "claude"],
            env: { OA_BUS_HOME: busHomeB },
          },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(claudeFile, claudeB);

    // OpenCode config also has oa_bus explicitly pinned to bus home B!
    const ocFile = join(ctxA.userHome, ".config", "opencode", "opencode.json");
    const ocB = `${JSON.stringify(
      {
        mcp: {
          servers: {
            oa_bus: {
              type: "local",
              command: [bin[0], bin[1], "mcp", "opencode"],
              environment: { OA_BUS_HOME: busHomeB },
            },
          },
        },
      },
      null,
      2,
    )}\n`;
    put(ocFile, ocB);

    const execSpy = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
    const uninstCtx = fakeCtx({
      home: busHomeA,
      userHome: ctxA.userHome,
      which: (c) => c === "claude",
      exec: execSpy,
      service: ctxA.service,
      status: ctxA.status,
    });
    expect(wiredTo(uninstCtx)).toBe(true);
    expect(await uninstall({ purge: false }, uninstCtx)).toBe(0);

    // Home A's healthy T3 provider was cleaned, corrupt sibling untouched
    expect(JSON.parse(read(healthyCfg))).toEqual({});
    expect(read(corruptCfg)).toBe(corruptBody);
    // Claude oa_bus pinned to bus home B MUST be preserved untouched (and claude mcp remove NOT called!)
    expect(read(claudeFile)).toBe(claudeB);
    expect(execSpy).not.toHaveBeenCalledWith(
      "claude",
      expect.arrayContaining(["mcp", "remove"]),
      expect.anything(),
    );
    // OpenCode oa_bus pinned to bus home B MUST also be preserved untouched
    expect(read(ocFile)).toBe(ocB);
  });

  it("discoverT3AgyProviders emits untrusted (and doctor fails) when a provider config dir lacks search permission (chmod 0o000) alongside a healthy sibling", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const tmpBinBase = mkdtempSync(join(tmpdir(), "ob-agy-bin-"));
    const bin = realBin(tmpBinBase);
    const ctx = make(false, {
      which: (c) => c === "t3",
      service: {
        kind: "launchd" as const,
        ensure: vi.fn(async () => ({})),
        remove: vi.fn(async () => ({ unit: "launchd" as const })),
        cli: () => bin,
        argv: () => bin,
      },
    });
    const t3Home = join(ctx.userHome, ".t3");
    writeT3CodeToken(ctx.home, {
      token: "t3_eacces_valid_token",
      t3Home,
      label: "oa-bus",
      source: "cli",
    });

    const healthyCfg = t3AgyPath(t3Home, "hash-1-healthy");
    const lockedCfg = t3AgyPath(t3Home, "hash-2-locked");
    putT3(t3Home, healthyCfg, "");
    putT3(t3Home, lockedCfg, "");
    expect(await install({ label: LABEL, hub: HUB }, ctx)).toBe(0);

    const lockedConfigDir = dirname(lockedCfg);
    chmodSync(lockedConfigDir, 0o000);
    try {
      const providers = discoverT3AgyProviders(ctx.userHome);
      expect(providers).toContainEqual({
        providerDir: dirname(lockedConfigDir),
        configDir: lockedConfigDir,
        mcpFile: lockedCfg,
        status: "untrusted",
        reason: expect.stringMatching(/EACCES|cannot be accessed/i),
      });
      expect(
        inspectT3AgyConfigs({
          home: ctx.userHome,
          busHome: ctx.home,
          busBin: bin,
          which: ctx.which,
        }).problems,
      ).toContainEqual({
        file: lockedCfg,
        problem: "untrusted",
        reason: expect.stringMatching(/EACCES|cannot be accessed/i),
      });

      const docCtx = fakeCtx({
        home: ctx.home,
        userHome: ctx.userHome,
        which: ctx.which,
        service: ctx.service,
        status: ctx.status,
      });
      expect(await doctor(docCtx)).toBe(1);
      const output = docCtx.all().join("\n");
      expect(output).not.toContain("Antigravity wired");
      expect(output).not.toContain("T3 Code wired");
      expect(output).toContain("is untrusted");
      expect(output).toContain("EACCES");
    } finally {
      chmodSync(lockedConfigDir, 0o700);
    }
  });

  it("strictly enforces (mode & 0o022) === 0 on all verified trust-chain directories with zero group-write exception", () => {
    if (process.platform === "win32") return;
    const h = mkdtempSync(join(tmpdir(), "ob-agy-strict-mode-"));
    const uid = process.getuid?.();
    if (uid === undefined) return;
    const parent = join(h, "parent");
    const child = join(parent, "child");
    mkdirSync(child, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
    chmodSync(child, 0o700);

    // Safe 0o700 / 0o755 passes
    expect(() => verifyTrustedDirChain(parent, child, uid)).not.toThrow();
    chmodSync(parent, 0o755);
    expect(() => verifyTrustedDirChain(parent, child, uid)).not.toThrow();

    // Group-writable root (0o775) MUST be rejected
    chmodSync(parent, 0o775);
    expect(() => assertTrustedDir(parent, uid)).toThrow(
      /group- or world-writable/i,
    );
    expect(() => verifyTrustedDirChain(parent, child, uid)).toThrow(
      /group- or world-writable/i,
    );
    chmodSync(parent, 0o700);

    // Group-writable child (0o770) MUST be rejected
    chmodSync(child, 0o770);
    expect(() => verifyTrustedDirChain(parent, child, uid)).toThrow(
      /group- or world-writable/i,
    );

    // World-writable child (0o702) MUST be rejected
    chmodSync(child, 0o702);
    expect(() => verifyTrustedDirChain(parent, child, uid)).toThrow(
      /group- or world-writable/i,
    );
  });

  it("Antigravity uninstall gives --home precedence over env.OA_BUS_HOME (including wiredTo gate) and preserves unrelated node /other/bus-cli/dist/index.js entries", async () => {
    const { h, deps, file } = setup();
    const busHomeA = join(h, "bus-a");
    const busHomeB = join(h, "bus-b");

    // 1. --home B overrides env.OA_BUS_HOME A (matching main.ts:150), including wiredTo() and uninstall()
    const flagOverridesEnv = `${JSON.stringify(
      {
        mcpServers: {
          oa_bus: {
            command: BIN[0],
            args: [BIN[1], "--home", busHomeB, "mcp", "antigravity"],
            env: { OA_BUS_HOME: busHomeA },
          },
        },
      },
      null,
      2,
    )}\n`;
    put(file, flagOverridesEnv);

    // wiredTo / isAntigravityWired MUST see B (not A) as the owner even when process env has OA_BUS_HOME=A
    const ctxA = fakeCtx({
      home: busHomeA,
      userHome: h,
      env: { OA_BUS_HOME: busHomeA },
      which: deps.which,
      service: {
        kind: "launchd",
        ensure: vi.fn(async () => ({})),
        remove: vi.fn(async () => ({})),
        cli: () => BIN,
        argv: () => BIN,
      },
    });
    const ctxB = fakeCtx({
      home: busHomeB,
      userHome: h,
      env: { OA_BUS_HOME: busHomeA },
      which: deps.which,
      service: {
        kind: "launchd",
        ensure: vi.fn(async () => ({})),
        remove: vi.fn(async () => ({})),
        cli: () => BIN,
        argv: () => BIN,
      },
    });
    expect(
      isAntigravityWired({
        home: h,
        busHome: busHomeA,
        env: { OA_BUS_HOME: busHomeA },
      }),
    ).toBe(false);
    expect(wiredTo(ctxA)).toBe(false);
    expect(
      isAntigravityWired({
        home: h,
        busHome: busHomeB,
        env: { OA_BUS_HOME: busHomeA },
      }),
    ).toBe(true);
    expect(wiredTo(ctxB)).toBe(true);

    // Uninstalling A MUST preserve the entry (effective home is B)
    expect(await uninstall({ purge: false }, ctxA)).toBe(0);
    expect(read(file)).toBe(flagOverridesEnv);

    // Uninstalling B (with process env OA_BUS_HOME=A, --home B) MUST remove the entry
    expect(await uninstall({ purge: false }, ctxB)).toBe(0);
    expect(JSON.parse(read(file))).toEqual({ mcpServers: {} });

    // 2. Arbitrary custom binary with ["mcp", "antigravity"] args MUST be preserved
    const customCmd = `${JSON.stringify(
      {
        mcpServers: {
          oa_bus: {
            command: "/usr/local/bin/my-custom-mcp",
            args: ["mcp", "antigravity"],
            env: { OA_BUS_HOME: join(h, ".oa-bus") },
          },
        },
      },
      null,
      2,
    )}\n`;
    put(file, customCmd);
    const rmCustom = await uninstallAdapters(deps);
    expect(rmCustom.removed).not.toContain("antigravity");
    expect(read(file)).toBe(customCmd);

    // 3. Arbitrary node script with ["mcp", "antigravity"] args MUST also be preserved
    const customNode = `${JSON.stringify(
      {
        mcpServers: {
          oa_bus: {
            command: "/usr/bin/node",
            args: ["/opt/other-tool/server.js", "mcp", "antigravity"],
            env: { OA_BUS_HOME: join(h, ".oa-bus") },
          },
        },
      },
      null,
      2,
    )}\n`;
    put(file, customNode);
    const rmCustomNode = await uninstallAdapters(deps);
    expect(rmCustomNode.removed).not.toContain("antigravity");
    expect(read(file)).toBe(customNode);

    // 4. Unrelated project script ending in bus-cli/dist/index.js MUST NOT be matched or removed
    const unrelatedBusCli = `${JSON.stringify(
      {
        mcpServers: {
          oa_bus: {
            command: "/usr/bin/node",
            args: ["/other/bus-cli/dist/index.js", "mcp", "antigravity"],
            env: { OA_BUS_HOME: join(h, ".oa-bus") },
          },
        },
      },
      null,
      2,
    )}\n`;
    put(file, unrelatedBusCli);
    const rmUnrelatedBusCli = await uninstallAdapters(deps);
    expect(rmUnrelatedBusCli.removed).not.toContain("antigravity");
    expect(read(file)).toBe(unrelatedBusCli);
  });

  it("discoverT3AgyProviders emits untrusted (and doctor fails) when explicit T3CODE_HOME triggers ENOTDIR or is a regular file", async () => {
    const tmpBinBase = mkdtempSync(join(tmpdir(), "ob-agy-enotdir-"));
    const bin = realBin(tmpBinBase);
    const ctx = make(false, {
      which: () => false,
      service: {
        kind: "launchd" as const,
        ensure: vi.fn(async () => ({})),
        remove: vi.fn(async () => ({ unit: "launchd" as const })),
        cli: () => bin,
        argv: () => bin,
      },
    });
    const blockingFile = join(ctx.userHome, "not-a-dir");
    writeFileSync(blockingFile, "regular file");

    // 1. Explicit T3CODE_HOME underneath a regular file -> ENOTDIR on lstatSync(t3Home)
    const nestedUnderFile = join(blockingFile, "t3");
    const enotdirProviders = discoverT3AgyProviders(ctx.userHome, {
      T3CODE_HOME: nestedUnderFile,
    });
    expect(enotdirProviders).toHaveLength(1);
    expect(enotdirProviders[0]?.status).toBe("untrusted");

    // 2. Explicit T3CODE_HOME pointing directly at a regular file -> !isDirectory()
    const directFileProviders = discoverT3AgyProviders(ctx.userHome, {
      T3CODE_HOME: blockingFile,
    });
    expect(directFileProviders).toHaveLength(1);
    expect(directFileProviders[0]?.status).toBe("untrusted");

    // 3. Regular file at <T3CODE_HOME>/userdata -> !isDirectory()
    const t3WithFileUserdata = join(ctx.userHome, "t3-bad-userdata");
    mkdirSync(t3WithFileUserdata, { recursive: true, mode: 0o700 });
    writeFileSync(join(t3WithFileUserdata, "userdata"), "regular file");
    const userdataFileProviders = discoverT3AgyProviders(ctx.userHome, {
      T3CODE_HOME: t3WithFileUserdata,
    });
    expect(userdataFileProviders).toHaveLength(1);
    expect(userdataFileProviders[0]?.status).toBe("untrusted");

    // Doctor surfaces the ENOTDIR untrusted T3CODE_HOME as a failure
    const docCtx = fakeCtx({
      home: ctx.home,
      userHome: ctx.userHome,
      env: { T3CODE_HOME: nestedUnderFile },
      which: () => false,
      service: ctx.service,
      status: ctx.status,
    });
    expect(await doctor(docCtx)).toBe(1);
    expect(docCtx.all().join("\n")).toContain("is untrusted");
  });

  it("non-default bus home with symlinked standalone mcp_config.json keeps noFollow on config reads while still cleaning up its managed plugin on uninstall", async () => {
    if (process.platform === "win32") return;
    const { h, deps, file } = setup();
    const busHomeA = join(h, "non-default-bus-symlink");
    const busHomeOther = join(h, "other-non-default-bus");
    const realFile = join(h, "dotfiles", "mcp_config.json");
    put(realFile, JSON.stringify({ mcpServers: { oa_bus: ours(busHomeA) } }));
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    symlinkSync(realFile, file);

    // 1. Without a managed plugin, symlinked mcp_config.json alone is NOT followed by any wiring probe
    expect(checkAdapters({ ...deps, busHome: busHomeA }).antigravity).toBe(
      "missing",
    );
    expect(isAntigravityWired({ home: h, busHome: busHomeA, env: {} })).toBe(
      false,
    );
    const ctxNoPlugin = fakeCtx({
      home: busHomeA,
      userHome: h,
      which: deps.which,
    });
    expect(wiredTo(ctxNoPlugin)).toBe(false);

    // 2. Install writes through the symlink AND installs the managed plugin for busHomeA
    await installAdapters({ ...deps, busHome: busHomeA });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(existsSync(agyPluginDir(h))).toBe(true);

    // checkAdapters still refuses to follow symlinked mcp_config.json ("missing"),
    // while isAntigravityWired / wiredTo recognize the managed plugin owned by busHomeA
    expect(checkAdapters({ ...deps, busHome: busHomeA }).antigravity).toBe(
      "missing",
    );
    expect(isAntigravityWired({ home: h, busHome: busHomeA, env: {} })).toBe(
      true,
    );
    const ctxOther = fakeCtx({
      home: busHomeOther,
      userHome: h,
      which: deps.which,
    });
    expect(wiredTo(ctxOther)).toBe(false);

    const ctxA = fakeCtx({
      home: busHomeA,
      userHome: h,
      which: deps.which,
      service: {
        kind: "launchd",
        ensure: vi.fn(async () => ({})),
        remove: vi.fn(async () => ({})),
        cli: () => BIN,
        argv: () => BIN,
      },
    });
    expect(wiredTo(ctxA)).toBe(true);

    // 3. Uninstalling busHomeA cleans up the managed Antigravity plugin!
    expect(await uninstall({ purge: false }, ctxA)).toBe(0);
    expect(existsSync(agyPluginDir(h))).toBe(false);
  });

  it("doctor surfaces 0660 T3 provider restore-record trust failure on a T3-only install (including when mcp_config.json is malformed JSON)", async () => {
    if (process.platform === "win32") return;
    const tmpBinBase = mkdtempSync(join(tmpdir(), "ob-agy-t3only-"));
    const bin = realBin(tmpBinBase);
    const ctx = make(false, {
      which: (c) => c === "t3",
      service: {
        kind: "launchd" as const,
        ensure: vi.fn(async () => ({})),
        remove: vi.fn(async () => ({ unit: "launchd" as const })),
        cli: () => bin,
        argv: () => bin,
      },
    });
    const t3Home = join(ctx.userHome, ".t3");
    writeT3CodeToken(ctx.home, {
      token: "t3_valid_token",
      t3Home,
      label: "oa-bus",
      source: "cli",
    });

    const cfg = t3AgyPath(t3Home, "hash-t3only-0660");
    putT3(t3Home, cfg, "");
    expect(await install({ label: LABEL, hub: HUB }, ctx)).toBe(0);

    // Sanity check: standalone Antigravity is NOT installed
    expect(
      lstatSync(ctx.userHome).isDirectory() &&
        !discoverT3AgyProviders(ctx.userHome).some(
          (p) => p.status !== "present",
        ),
    ).toBe(true);

    // Make the T3 provider restore record group-writable (0660)
    const movedFile = t3AgyEntryIo(
      {
        home: ctx.userHome,
        busHome: ctx.home,
        env: ctx.env,
        busBin: bin,
        hub: HUB,
      },
      cfg,
    ).moved;
    chmodSync(movedFile, 0o660);

    const docCtx = fakeCtx({
      home: ctx.home,
      userHome: ctx.userHome,
      which: ctx.which,
      service: ctx.service,
      status: ctx.status,
    });
    expect(await doctor(docCtx)).toBe(1);
    const output = docCtx.all().join("\n");
    expect(output).toContain("could not inspect Open Artifacts entries");
    expect(output).toContain("group- or world-writable");

    // Now corrupt mcp_config.json to malformed JSON while restore record is STILL 0660:
    // doctor MUST report BOTH the malformed config error AND the restore-record trust failure!
    writeFileSync(cfg, "{ not valid json", { mode: 0o600 });
    const docMalformedCtx = fakeCtx({
      home: ctx.home,
      userHome: ctx.userHome,
      which: ctx.which,
      service: ctx.service,
      status: ctx.status,
    });
    expect(await doctor(docMalformedCtx)).toBe(1);
    const malformedOutput = docMalformedCtx.all().join("\n");
    expect(malformedOutput).toContain("isn't valid JSON");
    expect(malformedOutput).toContain(
      "could not inspect Open Artifacts entries",
    );
    expect(malformedOutput).toContain("group- or world-writable");
  });
});
