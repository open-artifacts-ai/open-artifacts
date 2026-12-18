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
    "gemini-cli": "absent",
  });
  expect((await installAdapters(deps)).installed).toEqual([]);
  expect(existsSync(file)).toBe(false);
  expect(read(join(deps.home, ".kimi-code/mcp.json"))).toBe("{}");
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
