import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { jsoncValue } from "@oa/bus-adapter-mcp-json";
import { HARNESSES } from "@oa/shared/harness-skills";
import { describe, expect, it } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { harnessStates } from "../src/commands/install.ts";
import { MCP_SERVER } from "../src/commands/mcp.ts";
import { skill } from "../src/commands/skill.ts";
import { INSTALL_ORDER } from "../src/harness-table.ts";
import { parse } from "../src/index.ts";
import {
  type AdapterDeps,
  checkAdapters,
  installAdapters,
  uninstallAdapters,
} from "../src/steps/adapters.ts";
import {
  noteMade,
  pruneMade,
  readMade,
  removeMade,
} from "../src/steps/leftovers.ts";
import {
  SKILL_MARKER,
  savedSkill,
  uninstallSkill,
} from "../src/steps/skill.ts";
import { fakeCtx, HUB } from "./fake.ts";

const work = "Library/Application Support/kimi-desktop/daimon-share/daimon";
const folder = "open-artifacts-oa-test";
const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
};
const read = (file: string) => readFileSync(file, "utf8");

function setup(kind: "kimi-work" | "gemini-cli", override = false) {
  const kimi = kind === "kimi-work";
  const ctx = fakeCtx({ which: (bin) => !kimi && bin === "gemini" });
  const base = override ? join(ctx.userHome, "custom path") : ctx.userHome;
  if (override) ctx.env[kimi ? "KIMI_SHARE_DIR" : "GEMINI_CLI_HOME"] = base;
  const dir = join(base, kimi ? (override ? "daimon" : work) : ".gemini");
  if (kimi) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deps: AdapterDeps = {
    home: ctx.userHome,
    busHome: ctx.home,
    env: ctx.env,
    exec: ctx.exec,
    which: ctx.which,
    busBin: ["/opt/node", join(ctx.home, "bin/dist/index.js")],
    assets: { pi: "", opencodePlugin: "" },
  };
  return {
    ctx,
    deps,
    dir,
    file: join(dir, kimi ? "runtime/kimi-code/home/mcp.json" : "settings.json"),
    skillFile: join(dir, "skills", folder, "SKILL.md"),
  };
}

it("covers every harness once and keeps Kimi Code, plain app installs and Antigravity distinct", async () => {
  expect([...INSTALL_ORDER].sort()).toEqual([...HARNESSES].sort());
  const { deps, file } = setup("gemini-cli");
  deps.which = (bin) => bin === "kimi" || bin === "kimi-code";
  for (const dir of [
    ".kimi",
    ".kimi-code",
    "Applications/Kimi.app",
    dirname(work),
    ".gemini/config",
  ])
    mkdirSync(join(deps.home, dir), { recursive: true, mode: 0o700 });
  put(join(deps.home, ".kimi-code/mcp.json"), "{}");
  expect(checkAdapters(deps)).toMatchObject({
    "kimi-work": "absent",
    "kimi-code": "missing",
    "gemini-cli": "absent",
  });
  expect((await installAdapters(deps)).installed).toEqual(["kimi-code"]);
  expect(existsSync(file)).toBe(false);
  expect(
    JSON.parse(read(join(deps.home, ".kimi-code/mcp.json"))).mcpServers.oa_bus
      .args,
  ).toEqual([deps.busBin[1], "mcp", "kimi-code"]);
  // Kimi Work's private profile is never created from the CLI's presence.
  expect(existsSync(join(deps.home, work))).toBe(false);
});

describe.each(["kimi-work", "gemini-cli"] as const)("%s", (kind) => {
  it("finds the initialized harness and routes its own stdio command", async () => {
    const { ctx, deps, file } = setup(kind);
    expect(parse(["mcp", kind])).toMatchObject({ cmd: "mcp", harness: kind });
    expect(MCP_SERVER[kind]).toBeTypeOf("function");
    expect(await harnessStates(ctx)).toEqual({ [kind]: "missing" });
    expect(existsSync(file)).toBe(false);
    expect((await installAdapters(deps)).installed).toEqual([kind]);
    const [command, script] = deps.busBin;
    expect(JSON.parse(read(file))).toEqual({
      mcpServers: {
        oa_bus: {
          command,
          args: [script, "mcp", kind],
          env: { OA_BUS_HOME: ctx.home },
        },
      },
    });
    if (process.platform !== "win32")
      expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await harnessStates(ctx)).toEqual({ [kind]: "configured" });
    await doctor(ctx);
    expect(ctx.raw()).toContain(
      kind === "kimi-work" ? "Kimi Work wired" : "Gemini CLI wired",
    );
    expect(ctx.raw()).not.toContain("local machine MCP proxy is missing");
  });

  it.each([
    '{ "mcpServers": { "other": {"command":"mine"}, "open-artifacts": {"url":"https://oa.example/mcp"} }, "theme": "dark" }\n',
    '{"mcpServers": {}, "user": 3}',
    '{ "theme": "light" }\r\n',
  ])(
    "round trips user settings, even after a bus executable upgrade (%s)",
    async (original) => {
      const { deps, file } = setup(kind, true);
      deps.busHome = join(deps.home, "Second bus");
      put(file, original);
      expect((await installAdapters(deps)).installed).toEqual([kind]);
      const first = read(file);
      expect(JSON.parse(first).mcpServers.oa_bus.env).toEqual({
        OA_BUS_HOME: deps.busHome,
      });
      const inode = lstatSync(file).ino;
      await installAdapters(deps);
      expect(lstatSync(file).ino).toBe(inode);
      expect(read(file)).toBe(first);
      const other = { ...deps, busHome: join(deps.home, "different") };
      expect(checkAdapters(other)[kind]).toBe("missing");
      expect((await installAdapters(other)).skipped).toContainEqual(
        expect.objectContaining({ harness: kind }),
      );
      expect((await uninstallAdapters(other)).removed).not.toContain(kind);
      expect(read(file)).toBe(first);
      deps.busBin = ["/opt/bin/oa-bus"];
      expect(checkAdapters(deps)[kind]).toBe("missing");
      await installAdapters(deps);
      expect(JSON.parse(read(file)).mcpServers.oa_bus).toMatchObject({
        command: "/opt/bin/oa-bus",
        args: ["mcp", kind],
      });
      expect(checkAdapters(deps)[kind]).toBe("configured");
      deps.which = () => false;
      expect((await uninstallAdapters(deps)).removed).toContain(kind);
      expect(read(file)).toBe(original);
      expect((await uninstallAdapters(deps)).removed).not.toContain(kind);
    },
  );

  it.each([
    "{bad",
    "null",
    "[]",
    '{"mcpServers":{},}',
    '{"mcpServers":[]}',
    '{"mcpServers":null}',
    '{"mcpServers":{"oa_bus":{"command":"mine"}},"mcpServers":{}}',
    '{"mcpServers":{"other":{"command":"first"},"other":{"command":"last"}}}',
    '{"mcpServers":{"oa_bus":null}}',
    '{"mcpServers":{"oa_bus":{"command":"custom","enabled":false}}}',
  ])("leaves a malformed or custom config intact (%s)", async (original) => {
    const { deps, file } = setup(kind);
    put(file, original);
    expect((await installAdapters(deps)).skipped).toContainEqual(
      expect.objectContaining({ harness: kind }),
    );
    expect(checkAdapters(deps)[kind]).toBe("missing");
    await uninstallAdapters(deps);
    expect(read(file)).toBe(original);
  });

  it("refuses symlinked files and parents on both config and skill paths", async () => {
    const { deps, file, ctx, dir, skillFile } = setup(kind);
    const outside = join(deps.home, "outside");
    put(join(outside, "config"), "{}");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    symlinkSync(join(outside, "config"), file);
    symlinkSync(outside, join(dir, "skills"), "dir");
    expect((await installAdapters(deps)).installed).not.toContain(kind);
    expect(await skill({ hub: HUB, check: false }, ctx)).toBe(1);
    expect(existsSync(skillFile)).toBe(false);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(read(join(outside, "config"))).toBe("{}");
    const fresh = setup(kind);
    symlinkSync(
      outside,
      kind === "kimi-work" ? join(fresh.dir, "runtime") : fresh.dir,
      "dir",
    );
    expect((await installAdapters(fresh.deps)).installed).not.toContain(kind);
    expect(existsSync(fresh.file)).toBe(false);
  });

  it("preserves an edited entry on repair and uninstall and never records user settings", async () => {
    const { deps, ctx, file } = setup(kind);
    put(file, '{"mcpServers":{"other":{"env":{"KEY":"private-data"}}}}');
    await installAdapters(deps);
    const config = JSON.parse(read(file));
    config.mcpServers.oa_bus.enabled = false;
    const edited = JSON.stringify(config);
    put(file, edited);
    expect(read(join(ctx.home, "install.json"))).not.toContain("private-data");
    expect(checkAdapters(deps)[kind]).toBe("missing");
    for (const run of [installAdapters, uninstallAdapters])
      expect((await run(deps)).skipped).toContainEqual(
        expect.objectContaining({ harness: kind }),
      );
    expect(read(file)).toBe(edited);
  });

  it("checks without writing, saves the instance's own skill, refreshes and purges only managed files", async () => {
    const { deps, ctx, dir, skillFile, file } = setup(kind);
    expect(await skill({ hub: HUB, check: true }, ctx)).toBe(1);
    expect(existsSync(skillFile)).toBe(false);
    noteMade(deps);
    await installAdapters(deps);
    expect(await skill({ hub: HUB, check: false }, ctx)).toBe(0);
    pruneMade(deps);
    expect(ctx.fetch).toHaveBeenCalledWith(
      `${HUB}/skill.md?harness=${kind}`,
      expect.anything(),
    );
    expect(read(skillFile)).toContain(SKILL_MARKER);
    expect(savedSkill(deps, kind, folder)).toBe(skillFile);
    expect(await skill({ hub: HUB, check: true }, ctx)).toBe(0);
    ctx.which = () => false;
    put(skillFile, read(skillFile).replace("# skill", "# stale"));
    expect(await skill({ hub: HUB, check: false, refresh: true }, ctx)).toBe(0);
    expect(read(skillFile)).toContain("# skill");
    const user = join(dir, "skills", "another", "SKILL.md");
    put(user, "mine");
    await uninstallAdapters(deps);
    expect(uninstallSkill(deps).written).toEqual([skillFile]);
    removeMade(readMade(join(ctx.home, "install.json")));
    expect(existsSync(skillFile)).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect(read(user)).toBe("mine");
    if (kind === "kimi-work")
      expect(existsSync(join(dir, "runtime"))).toBe(false);
  });

  it("respects the skill profile override and a pre-existing, unmarked skill", async () => {
    const { ctx, skillFile, deps } = setup(kind, true);
    put(skillFile, "my instructions");
    expect(await skill({ hub: HUB, check: false }, ctx)).toBe(1);
    expect(uninstallSkill(deps).written).toEqual([]);
    expect(read(skillFile)).toBe("my instructions");
  });
});

it.each([
  "{\n  // theme goes here\n}\n",
  '{ "mcpServers": { /* no servers yet */ } }',
  '{\n  "mcpServers": {\n    // connections\n  }\n}\n',
])(
  "keeps commented empty Gemini settings valid after comment stripping (%s)",
  async (source) => {
    const { deps, file } = setup("gemini-cli");
    put(file, source);
    expect((await installAdapters(deps)).installed).toEqual(["gemini-cli"]);
    const text = read(file).replace(/\/\/[^\n]*|\/\*.*?\*\//g, "");
    expect(JSON.parse(text).mcpServers.oa_bus.command).toBe(deps.busBin[0]);
    await uninstallAdapters(deps);
    expect(read(file)).toBe(source);
  },
);

it("respects Gemini server exclusions and preserves JSONC while Kimi needs strict JSON", async () => {
  const gemini = setup("gemini-cli");
  const source =
    '{\n  // keep this\n  "mcpServers": { "local": {"command":"a"} }\n}\n';
  put(gemini.file, source);
  await installAdapters(gemini.deps);
  expect(
    jsoncValue(read(gemini.file), ["mcpServers", "oa_bus", "command"]),
  ).toBe("/opt/node");
  await uninstallAdapters(gemini.deps);
  expect(read(gemini.file)).toBe(source);
  for (const name of ["oa_bus", "*"]) {
    const excluded = JSON.stringify({ mcp: { excluded: [name] } });
    put(gemini.file, excluded);
    expect((await installAdapters(gemini.deps)).installed).toEqual([]);
    expect(read(gemini.file)).toBe(excluded);
  }
  const kimi = setup("kimi-work");
  put(kimi.file, source);
  expect((await installAdapters(kimi.deps)).installed).toEqual([]);
  expect(read(kimi.file)).toBe(source);
});

describe("Kimi Code CLI (#5636)", () => {
  function setup(found: string[] = ["kimi"]) {
    const ctx = fakeCtx({ which: (bin) => found.includes(bin) });
    const deps: AdapterDeps = {
      home: ctx.userHome,
      busHome: ctx.home,
      env: ctx.env,
      exec: ctx.exec,
      which: ctx.which,
      busBin: ["/opt/node", join(ctx.home, "bin/dist/index.js")],
      assets: { pi: "", opencodePlugin: "" },
    };
    const dir = join(ctx.userHome, ".kimi-code");
    return {
      ctx,
      deps,
      dir,
      mcp: join(dir, "mcp.json"),
      toml: join(dir, "config.toml"),
      skillFile: join(dir, "skills", folder, "SKILL.md"),
    };
  }

  it.each([
    ["the kimi binary", ["kimi"], [], true],
    ["a kimi-code binary", ["kimi-code"], [], true],
    ["its home folder alone", [], [".kimi-code"], true],
    ["only the older kimi-cli", ["kimi"], [".kimi"], false],
    ["nothing", [], [], false],
  ])("is detected from %s", (_name, found, dirs, detected) => {
    const { deps } = setup(found);
    for (const dir of dirs)
      mkdirSync(join(deps.home, dir), { recursive: true, mode: 0o700 });
    expect(checkAdapters(deps)["kimi-code"]).toBe(
      detected ? "missing" : "absent",
    );
  });

  it("wires mcp.json and hooks, checks them, and takes back only its own", async () => {
    const { deps, ctx, mcp, toml } = setup();
    const servers = '{ "mcpServers": { "other": {"command":"mine"} } }\n';
    const config = '# my model\ndefault_model = "k3"\n';
    put(mcp, servers);
    put(toml, config);
    expect(parse(["mcp", "kimi-code"])).toMatchObject({
      cmd: "mcp",
      harness: "kimi-code",
    });
    expect(MCP_SERVER["kimi-code"]).toBeTypeOf("function");
    expect((await installAdapters(deps)).installed).toEqual(["kimi-code"]);
    const [command, script] = deps.busBin;
    expect(JSON.parse(read(mcp)).mcpServers).toEqual({
      other: { command: "mine" },
      oa_bus: {
        command,
        args: [script, "mcp", "kimi-code"],
        env: { OA_BUS_HOME: ctx.home },
      },
    });
    expect(read(toml).startsWith(config)).toBe(true);
    expect(read(toml)).toContain("hook kimi-code");
    expect(checkAdapters(deps)["kimi-code"]).toBe("configured");
    await doctor(ctx);
    expect(ctx.raw()).toContain("Kimi Code wired");
    const written = read(toml);
    await installAdapters(deps);
    expect(read(toml)).toBe(written);
    deps.which = () => false;
    expect((await uninstallAdapters(deps)).removed).toContain("kimi-code");
    expect(read(mcp)).toBe(servers);
    expect(read(toml)).toBe(config);
  });

  it("reports missing hooks and repairs them", async () => {
    const { deps, toml } = setup();
    await installAdapters(deps);
    put(toml, "");
    expect(checkAdapters(deps)["kimi-code"]).toBe("missing");
    await installAdapters(deps);
    expect(checkAdapters(deps)["kimi-code"]).toBe("configured");
  });

  it("keeps the MCP server but never touches a config.toml it cannot parse", async () => {
    const { deps, mcp, toml } = setup();
    put(toml, "default_model = [\n");
    const result = await installAdapters(deps);
    expect(result.skipped).toContainEqual(
      expect.objectContaining({ harness: "kimi-code" }),
    );
    expect(read(toml)).toBe("default_model = [\n");
    expect(JSON.parse(read(mcp)).mcpServers.oa_bus).toBeTruthy();
    expect(checkAdapters(deps)["kimi-code"]).toBe("missing");
    await uninstallAdapters(deps);
    expect(read(toml)).toBe("default_model = [\n");
  });

  it("follows KIMI_CODE_HOME and saves its own skill there", async () => {
    const { deps, ctx } = setup();
    const moved = join(ctx.userHome, "moved kimi");
    ctx.env.KIMI_CODE_HOME = moved;
    await installAdapters(deps);
    expect(existsSync(join(moved, "mcp.json"))).toBe(true);
    expect(existsSync(join(moved, "config.toml"))).toBe(true);
    expect(existsSync(join(ctx.userHome, ".kimi-code"))).toBe(false);
    expect(await skill({ hub: HUB, check: false }, ctx)).toBe(0);
    expect(ctx.fetch).toHaveBeenCalledWith(
      `${HUB}/skill.md?harness=kimi-code`,
      expect.anything(),
    );
    expect(read(join(moved, "skills", folder, "SKILL.md"))).toContain(
      SKILL_MARKER,
    );
  });

  it("purges the files it made", async () => {
    const { deps, ctx, mcp, toml, skillFile } = setup();
    noteMade(deps);
    await installAdapters(deps);
    expect(await skill({ hub: HUB, check: false }, ctx)).toBe(0);
    pruneMade(deps);
    await uninstallAdapters(deps);
    uninstallSkill(deps);
    removeMade(readMade(join(ctx.home, "install.json")));
    for (const file of [mcp, toml, skillFile])
      expect(existsSync(file)).toBe(false);
  });
});
