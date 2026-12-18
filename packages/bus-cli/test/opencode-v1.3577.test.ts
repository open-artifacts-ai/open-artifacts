import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPENCODE_V1_ORIGIN_FILE } from "@oa/bus-adapter-opencode";
import { saveInstance } from "@oa/bus-daemon";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import {
  type AdapterDeps,
  checkAdapters,
  installAdapters,
  opencodeV1Configured,
  opencodeV2Configured,
  paths,
  refreshAdapters,
  uninstallAdapters,
} from "../src/steps/adapters.ts";
import { detectOpenCode } from "../src/steps/opencode.ts";
import { installSkill, skillDir } from "../src/steps/skill.ts";
import { fakeCtx, TOKEN } from "./fake.ts";

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeHome(): string {
  const h = mkdtempSync(join(tmpdir(), "oa-ocv1-3577-"));
  temps.push(h);
  return h;
}

function makeDeps(
  h: string,
  opts: {
    which?: (cmd: string) => boolean;
    ocVersion?: string;
    busHome?: string;
    hub?: string;
    env?: Record<string, string | undefined>;
    v1Asset?: string;
  } = {},
): { deps: AdapterDeps; execCalls: Array<[string, string[]]> } {
  const execCalls: Array<[string, string[]]> = [];
  const deps: AdapterDeps = {
    home: h,
    ...(opts.busHome ? { busHome: opts.busHome } : {}),
    ...(opts.hub ? { hub: opts.hub } : {}),
    env: opts.env ?? {},
    busBin: ["/usr/bin/node", "/opt/oa-bus/dist/index.js"],
    assets: {
      pi: "PI_ASSET",
      opencodePlugin: "OC_V2_TUI_ASSET",
      opencodeV1Plugin:
        opts.v1Asset ?? "export const OaBusPlugin = () => {};\n",
    },
    which: opts.which ?? (() => false),
    exec: async (cmd, args) => {
      execCalls.push([cmd, args]);
      if (cmd === "opencode" && args[0] === "--version") {
        return {
          code: 0,
          stdout: opts.ocVersion ? `opencode ${opts.ocVersion}\n` : "",
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    isolated: true,
  };
  return { deps, execCalls };
}

describe("OpenCode selection shared by Desktop and install (#5029)", () => {
  it.each([
    ["1.19.6", "v1"],
    ["opencode v2.0.0-beta.2", "v1"],
    ["opencode v2.0.0", "v2"],
    ["2.2.5", "v2"],
    ["0.9.9", "unsupported"],
    ["warning: node 22.0.0\n1.19.6", "unknown"],
  ])("pins the detected binary and selects %s as %s", async (stdout, kind) => {
    const bin = "C:\\Users\\Jo Doe\\AppData\\Roaming\\npm\\opencode.cmd";
    const exec = vi.fn(async () => ({ code: 0, stdout, stderr: "" }));
    expect(await detectOpenCode({ exec, findOnPath: () => bin })).toMatchObject(
      { kind },
    );
    expect(exec.mock.calls).toEqual([[bin, ["--version"]]]);
  });

  it("does not launch a bare command when resolution fails, or trust a failed probe", async () => {
    const exec = vi.fn(async () => ({ code: 1, stdout: "2.2.5", stderr: "" }));
    expect(await detectOpenCode({ exec, findOnPath: () => undefined })).toEqual(
      { kind: "absent" },
    );
    expect(exec).not.toHaveBeenCalled();
    expect(
      await detectOpenCode({ exec, findOnPath: () => "/opt/bin/opencode" }),
    ).toEqual({ kind: "unknown" });
  });

  it("wires the pinned 1.19.6 plugin without invoking the v2 service", async () => {
    const h = makeHome();
    const { deps } = makeDeps(h, {
      env: { OPENCODE_CONFIG_DIR: join(h, "User Config") },
    });
    const bin = join(h, "User Bin", "opencode");
    deps.findOnPath = (name) => (name === "opencode" ? bin : undefined);
    const exec = vi.fn(async () => ({
      code: 0,
      stdout: "",
      stderr: "1.19.6\r\n",
    }));
    const out = await installAdapters({ ...deps, exec });
    expect(out.opencodeV1).toBe(true);
    expect(exec.mock.calls).toEqual([[bin, ["--version"]]]);
    expect(existsSync(join(h, "User Config", "plugins", "oa-bus.js"))).toBe(
      true,
    );
    expect(existsSync(paths(deps).opencodeCli)).toBe(false);
  });
});

describe("OpenCode v1 & CyberStrike CLI install, upgrade, doctor & uninstall (#3577)", () => {
  it("detects OpenCode v1 (< 2.0.0) and installs the shared v1 plugin without touching v2 files", async () => {
    const h = makeHome();
    const { deps, execCalls } = makeDeps(h, {
      which: (c) => c === "opencode",
      ocVersion: "1.4.2",
      hub: "https://artifacts.example.com/bus",
    });

    const out = await installAdapters(deps);
    expect(out.installed).toEqual(["opencode"]);
    expect(out.opencodeV1).toBe(true);
    expect(out.opencodeRestarted).toBe(false);
    expect(out.opencodeRestartByUser).toBe(false);
    expect(out.skipped).toEqual([]);

    const p = paths(deps);
    expect(existsSync(p.opencodeV1Plugin)).toBe(true);
    expect(readFileSync(p.opencodeV1Plugin, "utf8")).toContain("OaBusPlugin");
    // OpenCode v2 config/TUI files are completely untouched.
    expect(existsSync(p.opencodeConfigs[0] as string)).toBe(false);
    expect(existsSync(p.opencodeCli)).toBe(false);
    expect(existsSync(p.opencodePlugin)).toBe(false);
    // Did NOT run `opencode service restart` (only `opencode --version`).
    expect(execCalls).toEqual([["opencode", ["--version"]]]);
    // Wrote MCP origin file (origin only, no tokens).
    expect(
      JSON.parse(readFileSync(join(p.busDir, OPENCODE_V1_ORIGIN_FILE), "utf8")),
    ).toEqual({ origin: "https://artifacts.example.com" });

    expect(checkAdapters(deps).opencode).toBe("configured");
    expect(opencodeV1Configured(deps)).toBe(true);
    expect(opencodeV2Configured(deps)).toBe(false);

    // Uninstall removes v1 plugin cleanly without running `opencode service restart`.
    execCalls.length = 0;
    const un = await uninstallAdapters(deps);
    expect(un.removed).toEqual(["opencode"]);
    expect(existsSync(p.opencodeV1Plugin)).toBe(false);
    expect(execCalls).toEqual([]);
    expect(checkAdapters(deps).opencode).toBe("missing");
  });

  it("restarts OpenCode v2 after all enrolled entries are on disk", async () => {
    const home = makeHome();
    const busHome = join(home, ".oa-bus");
    const { deps } = makeDeps(home, {
      busHome,
      which: (cmd) => cmd === "opencode",
      ocVersion: "2.0.32",
      hub: "https://primary.test",
    });
    mkdirSync(busHome, { mode: 0o700 });
    writeFileSync(
      join(busHome, "machine.json"),
      JSON.stringify({
        hub: deps.hub,
        label: "main",
        machine_token: TOKEN,
      }),
      { mode: 0o600 },
    );
    const enrolled = {
      name: "work",
      hub: "https://work.test",
      label: "work",
      machine_id: "",
      machine_token: TOKEN,
    };
    saveInstance(enrolled, busHome);
    deps.isolated = false;
    const restartSnapshots: string[][] = [];
    const exec = deps.exec;
    deps.exec = async (cmd, args) => {
      if (cmd === "opencode" && args.join(" ") === "service restart") {
        const config = JSON.parse(
          readFileSync(paths(deps).opencodeConfigs[0] as string, "utf8"),
        );
        restartSnapshots.push(Object.keys(config.mcp.servers).sort());
      }
      return exec(cmd, args);
    };
    expect((await installAdapters(deps)).opencodeRestarted).toBe(true);
    expect(restartSnapshots).toEqual([
      ["oa_bus", "open-artifacts", "open-artifacts-work"],
    ]);
    saveInstance(
      { ...enrolled, name: "lab", hub: "https://lab.test" },
      busHome,
    );
    expect((await installAdapters(deps)).opencodeRestarted).toBe(true);
    expect(restartSnapshots[1]).toContain("open-artifacts-lab");
    expect((await installAdapters(deps)).opencodeRestarted).toBe(false);
    expect(restartSnapshots).toHaveLength(2);
  });

  it("keeps OpenCode v2 (>= 2.0.0) untouched and cleans up an unmodified v1 plugin on v1 -> v2 upgrade", async () => {
    const h = makeHome();
    // First install OpenCode v1.
    const v1 = makeDeps(h, {
      which: (c) => c === "opencode",
      ocVersion: "1.4.2",
    });
    await installAdapters(v1.deps);
    const p = paths(v1.deps);
    expect(existsSync(p.opencodeV1Plugin)).toBe(true);

    // Upgrade OpenCode to v2.0.32 and re-run install.
    const v2 = makeDeps(h, {
      which: (c) => c === "opencode",
      ocVersion: "2.0.32",
    });
    const out = await installAdapters(v2.deps);
    expect(out.installed).toEqual(["opencode"]);
    expect(out.opencodeV1).toBe(false);
    expect(existsSync(p.opencodeConfigs[0] as string)).toBe(true);
    expect(existsSync(p.opencodeCli)).toBe(true);
    expect(existsSync(join(p.opencodePlugin, "tui.js"))).toBe(true);
    // Unmodified v1 plugin was cleaned up on upgrade to v2.
    expect(existsSync(p.opencodeV1Plugin)).toBe(false);
    expect(opencodeV2Configured(v2.deps)).toBe(true);
    expect(opencodeV1Configured(v2.deps)).toBe(false);
  });

  it("refuses OpenCode < 1.0.0 cleanly", async () => {
    const h = makeHome();
    const { deps } = makeDeps(h, {
      which: (c) => c === "opencode",
      ocVersion: "0.9.5",
    });
    const out = await installAdapters(deps);
    expect(out.installed).toEqual([]);
    expect(out.skipped).toEqual([
      {
        harness: "opencode",
        reason: "The bus needs OpenCode 1.0.0 or newer; found 0.9.5",
      },
    ]);
  });

  it("detects CyberStrike (by PATH or ~/.config/cyberstrike), installs, refreshes, writes skills, and uninstalls", async () => {
    const h = makeHome();
    const movedBus = join(h, "custom-bus");
    const csConfigDir = join(h, ".config", "cyberstrike");
    mkdirSync(csConfigDir, { recursive: true });

    // Detected via ~/.config/cyberstrike even when not on PATH.
    const { deps } = makeDeps(h, {
      busHome: movedBus,
      v1Asset: "// v1\nexport const OaBusPlugin = () => {};\n",
    });
    expect(checkAdapters(deps).cyberstrike).toBe("missing");

    const out = await installAdapters(deps);
    expect(out.installed).toEqual(["cyberstrike"]);
    expect(out.cyberstrikeRestart).toBe(true);

    const p = paths(deps);
    expect(p.cyberstrikePlugin).toBe(join(csConfigDir, "plugins", "oa-bus.js"));
    const installedText = readFileSync(p.cyberstrikePlugin, "utf8");
    expect(
      installedText.startsWith(
        `process.env.OA_BUS_HOME ||= ${JSON.stringify(movedBus)};\n`,
      ),
    ).toBe(true);
    expect(checkAdapters(deps).cyberstrike).toBe("configured");

    // Refresh updates CyberStrike's plugin in place when asset changes.
    const nextDeps: AdapterDeps = {
      ...deps,
      assets: {
        ...deps.assets,
        opencodeV1Plugin: "// v2\nexport const OaBusPlugin = () => {};\n",
      },
    };
    const refreshed = await refreshAdapters(nextDeps);
    expect(refreshed.refreshed).toEqual(["cyberstrike"]);
    expect(readFileSync(p.cyberstrikePlugin, "utf8")).toContain("// v2");

    // Skill install places SKILL.md under ~/.config/cyberstrike/skills/.
    expect(skillDir({ home: h, env: {} }, "cyberstrike")).toBe(
      join(csConfigDir, "skills"),
    );
    const sk = await installSkill(
      {
        home: h,
        env: {},
        fetchSkill: async () =>
          "---\nname: open-artifacts\nversion: 1.0.0\n---\n# CyberStrike skill\n",
      },
      "https://artifacts.example.com",
      ["cyberstrike"],
    );
    expect(sk.failedUrl).toBeUndefined();
    expect(
      existsSync(join(csConfigDir, "skills", "open-artifacts", "SKILL.md")),
    ).toBe(true);

    // Uninstall removes the CyberStrike plugin cleanly.
    const un = await uninstallAdapters(deps);
    expect(un.removed).toEqual(["cyberstrike"]);
    expect(existsSync(p.cyberstrikePlugin)).toBe(false);
    expect(checkAdapters(deps).cyberstrike).toBe("missing");
  });

  it("doctor passes OpenCode v1 (no opencodeTooOld warning) and CyberStrike when wired", async () => {
    const ctx = fakeCtx({
      nodeVersion: "v22.11.0",
      which: (c) => c === "opencode" || c === "cyberstrike",
      exec: vi.fn(async (cmd: string, args: string[]) => {
        if (cmd === "opencode" && args[0] === "--version") {
          return { code: 0, stdout: "opencode 1.4.2\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }),
    });
    const deps: AdapterDeps = {
      home: ctx.userHome,
      busHome: ctx.home,
      env: ctx.env,
      busBin: ctx.service.cli(),
      assets: {
        pi: "PI",
        opencodePlugin: "OC_V2",
        opencodeV1Plugin: "export const OaBusPlugin = () => {};\n",
      },
      which: ctx.which,
      exec: ctx.exec,
      isolated: true,
    };
    await installAdapters(deps);

    await doctor(ctx);
    const lines = ctx.all().join("\n");
    expect(lines).not.toContain("too old");
    expect(lines).toContain("OpenCode 1.4.2 wired");
    expect(lines).toContain("CyberStrike wired");
  });
});
