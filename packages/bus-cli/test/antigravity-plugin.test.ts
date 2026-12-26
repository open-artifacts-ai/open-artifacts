// agy S2: the oa-bus agy plugin (SessionStart hook) and `oa-bus agy-hello`.
// A fake agy (deps.which, a fake process table) and a scratch HOME only.
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  busHome,
  daemonSocketPath,
  readAgyConversation,
  writeAgyConversation,
} from "@oa/bus-adapter-claude-code";
import { parseAgyPluginHome } from "@oa/bus-daemon";
import { HelloRefused, serveDaemon } from "@oa/bus-ipc";
import { BRIEF_RULES } from "@oa/bus-protocol";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agyCall } from "../src/commands/agy-call.ts";
import * as helloCommand from "../src/commands/agy-hello.ts";
import { AGY_HELLO_EVENT, agyHello } from "../src/commands/agy-hello.ts";
import { doctor } from "../src/commands/doctor.ts";
import { install } from "../src/commands/install.ts";
import { uninstall } from "../src/commands/uninstall.ts";
import type { Ctx } from "../src/context.ts";
import { parse } from "../src/index.ts";
import {
  type AdapterDeps,
  checkAdapters,
  installAdapters,
  uninstallAdapters,
} from "../src/steps/adapters.ts";
import {
  AGY_PLUGIN_MARKER,
  AGY_RULES_FILE,
  agyHookCommand,
  agyPluginDir,
  agyPluginFiles,
  agyPluginProblem,
  agyPluginState,
  agyTurnHookCommand,
  installAgyPlugin,
  uninstallAgyPlugin,
} from "../src/steps/antigravity.ts";
import { setHabitsOptOut } from "../src/steps/habits.ts";
import { leftoverTargets } from "../src/steps/leftovers.ts";
import { type Fake, fakeCtx, HUB, LABEL, status, TOKEN } from "./fake.ts";

const BIN = ["/opt/node/bin/node", "/h/.oa-bus/bin/oa-bus.js"];
const REF = "0b7e6a9c-1f2d-4c3b-9a8e-7d6c5b4a3f21";
/** The default-home hook command an earlier build wrote: no pin, so it followed the agy process's OA_BUS_HOME. */
const LEGACY_HOOK = `f="\${OA_BUS_HOME:-$HOME/.oa-bus}/antigravity/$PPID.json"; if [ -n "$ANTIGRAVITY_CONVERSATION_ID" ] && [ "\${#ANTIGRAVITY_CONVERSATION_ID}" -le 128 ] && case "$ANTIGRAVITY_CONVERSATION_ID" in *[!abcdefghijklmnopqrstuvwxyz0123456789_-]*) false;; *) true;; esac && grep -qF "\\"conversationId\\":\\"$ANTIGRAVITY_CONVERSATION_ID\\"" "$f" 2>/dev/null; then echo '{}'; else exec '/opt/node/bin/node' '/h/.oa-bus/bin/oa-bus.js' 'agy-hello'; fi`;

function setup(env: Record<string, string> = {}): {
  h: string;
  deps: AdapterDeps;
  dir: string;
} {
  const h = mkdtempSync(join(tmpdir(), "ob-agyp-"));
  const deps: AdapterDeps = {
    home: h,
    env,
    busBin: BIN,
    assets: { pi: "PI_ASSET", opencodePlugin: "PLUGIN_JS" },
    which: (cmd) => cmd === "agy",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  };
  return { h, deps, dir: agyPluginDir(h) };
}
const read = (p: string) => readFileSync(p, "utf8");
const hooksOf = (dir: string) => JSON.parse(read(join(dir, "hooks.json")));

describe("the oa-bus agy plugin (agy S2)", () => {
  it("is installed when agy is present without a flag", async () => {
    const { deps, dir } = setup({});
    await installAdapters(deps);
    expect(existsSync(dir)).toBe(true);
  });

  it("install writes plugin.json and a root hooks.json whose SessionStart runs agy-hello", async () => {
    const { h, deps, dir } = setup();
    await installAdapters(deps);
    expect(JSON.parse(read(join(dir, "plugin.json")))).toMatchObject({
      name: "oa-bus",
      logo: "logo.svg",
    });
    expect(read(join(dir, "logo.svg"))).toContain("<svg");
    expect(read(join(dir, AGY_RULES_FILE))).toBe(BRIEF_RULES);
    expect(existsSync(join(dir, AGY_PLUGIN_MARKER))).toBe(true);
    const handler = {
      type: "command",
      command: agyHookCommand(BIN, join(h, ".oa-bus")),
      timeout: 15,
    };
    const turnHandler = (event: "PreInvocation" | "Stop") => ({
      type: "command",
      command: agyTurnHookCommand(BIN, join(h, ".oa-bus"), event),
      timeout: 15,
    });
    expect(hooksOf(dir)).toEqual({
      "oa-bus": {
        SessionStart: [handler],
        PreInvocation: [handler, turnHandler("PreInvocation")],
        Stop: [turnHandler("Stop")],
      },
    });
    expect(checkAdapters(deps).antigravity).toBe("configured");
  });

  it("a second install writes nothing", async () => {
    const { deps, dir } = setup();
    await installAdapters(deps);
    const ino = statSync(join(dir, "hooks.json")).ino;
    await installAdapters(deps);
    expect(statSync(join(dir, "hooks.json")).ino).toBe(ino);
  });

  it("a moved bus home goes in the hook command, quoted for sh", async () => {
    const { h, deps, dir } = setup();
    const moved = join(h, "it's here");
    await installAdapters({ ...deps, busHome: moved });
    const cmd = hooksOf(dir)["oa-bus"].SessionStart[0].command as string;
    expect(cmd).toBe(agyHookCommand(BIN, moved));
    // sh reads it back: the home as one value, the argv as its words.
    const out = execFileSync(
      "/bin/sh",
      ["-c", cmd.replace(/exec '.*'; fi$/, "printenv OA_BUS_HOME; fi")],
      { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: h } },
    );
    expect(out).toBe(`${moved}\n`);
    expect(checkAdapters({ ...deps, busHome: moved }).antigravity).toBe(
      "configured",
    );
    expect(checkAdapters(deps).antigravity).toBe("missing");
  });

  it("the hook pins the home it was installed for, default too: an agy started with another OA_BUS_HOME still joins there (agy S2b)", async () => {
    const { h, deps, dir } = setup();
    const alt = join(h, ".oa-bus-alt");
    const moved = join(h, ".oa-bus-moved");
    const home = (cmd: string) =>
      execFileSync(
        "/bin/sh",
        ["-c", cmd.replace(/exec '.*'; fi$/, "printenv OA_BUS_HOME; fi")],
        {
          encoding: "utf8",
          // The agy process's own environment, which the hook inherits.
          env: { PATH: "/usr/bin:/bin", HOME: h, OA_BUS_HOME: alt },
        },
      ).trim();
    await installAdapters(deps);
    expect(home(hooksOf(dir)["oa-bus"].SessionStart[0].command)).toBe(
      join(h, ".oa-bus"),
    );
    await installAdapters({ ...deps, busHome: moved });
    expect(home(hooksOf(dir)["oa-bus"].SessionStart[0].command)).toBe(moved);
  });

  it("an unpinned hook an earlier build wrote is stale: doctor says not wired, install pins it (agy S2b)", async () => {
    const { h, deps, dir } = setup();
    await installAdapters(deps);
    const legacy = JSON.stringify({
      "oa-bus": {
        SessionStart: [{ type: "command", command: LEGACY_HOOK, timeout: 15 }],
        PreInvocation: [{ type: "command", command: LEGACY_HOOK, timeout: 15 }],
      },
    });
    writeFileSync(join(dir, "hooks.json"), legacy);
    expect(parseAgyPluginHome(legacy)).toEqual({
      home: busHome({}),
      pinned: false,
    });
    expect(checkAdapters(deps).antigravity).toBe("missing");
    // The bus's argv unknown (doctor without it): still stale, not current.
    const argvUnknown = { ...deps, busBin: undefined };
    expect(checkAdapters(argvUnknown).antigravity).toBe("missing");
    await installAdapters(deps);
    expect(parseAgyPluginHome(read(join(dir, "hooks.json")))).toEqual({
      home: join(h, ".oa-bus"),
      pinned: true,
    });
    expect(checkAdapters(deps).antigravity).toBe("configured");
    expect(checkAdapters(argvUnknown).antigravity).toBe("configured");
  });

  it("default install, agy started with OA_BUS_HOME=alt: its oa_bus tools read the home its hook joined (agy S2b)", async () => {
    const { h, deps, dir } = setup();
    await installAdapters(deps);
    const alt = join(h, ".oa-bus-alt");
    // The agy process's own environment, which the hook and its MCP servers inherit.
    const agyEnv = { PATH: "/usr/bin:/bin", HOME: h, OA_BUS_HOME: alt };
    const cmd = hooksOf(dir)["oa-bus"].SessionStart[0].command as string;
    const joined = execFileSync(
      "/bin/sh",
      ["-c", cmd.replace(/exec '.*'; fi$/, "printenv OA_BUS_HOME; fi")],
      { encoding: "utf8", env: agyEnv },
    ).trim();
    expect(joined).toBe(join(h, ".oa-bus"));
    // agy starts the stdio server with its env, the entry's env on top.
    const entry = JSON.parse(read(join(h, ".gemini/config/mcp_config.json")))
      .mcpServers.oa_bus;
    const serverHome = busHome({ ...agyEnv, ...entry.env });
    expect(serverHome).toBe(joined);
    // What agy-hello records there is what the server reads.
    mkdirSync(join(joined, "antigravity"), { recursive: true });
    writeFileSync(
      join(joined, "antigravity", `${process.pid}.json`),
      JSON.stringify({
        pid: process.pid,
        procStart: "t0",
        conversationId: REF,
        cwd: "/w",
      }),
    );
    expect(readAgyConversation(serverHome, process.pid)?.conversationId).toBe(
      REF,
    );
    expect(readAgyConversation(alt, process.pid)).toBeUndefined();
  });

  it("the hook text is the one the daemon's launch-and-join matrix runs", () => {
    // packages/bus-daemon/test/antigravity.starting.test.ts copies this shape
    // (pinnedHook); a change here must change it there.
    expect(agyHookCommand(["/bin/oa-bus"], "/tmp/it's here/.oa-bus")).toBe(
      `export OA_BUS_HOME='/tmp/it'\\''s here/.oa-bus'; d="$OA_BUS_HOME/antigravity"; f="$d/$PPID.conv.$ANTIGRAVITY_CONVERSATION_ID.json"; if [ -n "$ANTIGRAVITY_CONVERSATION_ID" ] && [ "\${#ANTIGRAVITY_CONVERSATION_ID}" -le 128 ] && case "$ANTIGRAVITY_CONVERSATION_ID" in *[!abcdefghijklmnopqrstuvwxyz0123456789_-]*) false;; *) true;; esac && grep -qF "\\"conversationId\\":\\"$ANTIGRAVITY_CONVERSATION_ID\\"" "$f" 2>/dev/null && w="$d/$PPID.watch.json" && p=$(sed -n 's/^{"pid":\\([0-9][0-9]*\\),.*/\\1/p' "$w" 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null && s=$(sed -n 's/.*"agyStart":"\\([^"]*\\)".*/\\1/p' "$w" 2>/dev/null) && c=$(sed -n 's/.*"procStart":"\\([^"]*\\)".*/\\1/p' "$f" 2>/dev/null) && [ -n "$s" ] && [ "$s" = "$c" ] && { cmp -s "$f" "$d/$PPID.json" 2>/dev/null || { cp "$f" "$d/$PPID.json.$$.tmp" 2>/dev/null && mv "$d/$PPID.json.$$.tmp" "$d/$PPID.json"; }; }; then echo '{}'; else exec '/bin/oa-bus' 'agy-hello'; fi`,
    );
  });

  it("the hook's shell runs agy-hello unless the conversation is the one recorded and its watcher runs", () => {
    const h = mkdtempSync(join(tmpdir(), "ob-agyf-"));
    // A stand-in argv: prints its words instead of starting the bus.
    const cmd = agyHookCommand(["/bin/echo", "ran"], h);
    // sh -c's parent is this test process, as agy is the hook's.
    const run = (conv: string | undefined) =>
      execFileSync("/bin/sh", ["-c", cmd], {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: h,
          ...(conv ? { ANTIGRAVITY_CONVERSATION_ID: conv } : {}),
        },
      }).trim();
    expect(run(REF)).toBe("ran agy-hello");
    // The hook's own writer: the shown-last file and the conversation's own.
    writeAgyConversation(h, {
      pid: process.pid,
      procStart: "t0",
      conversationId: REF,
      cwd: "/w",
    });
    // agy S3: recorded, but no watcher yet: Node asks the session to start it.
    expect(run(REF)).toBe("ran agy-hello");
    const watch = (pid: number) =>
      writeFileSync(
        join(h, "antigravity", `${process.pid}.watch.json`),
        `${JSON.stringify({ pid, procStart: "w0", agyStart: "t0" })}\n`,
      );
    // A running watcher (this test process stands in for it): the shell answers.
    watch(process.pid);
    expect(run(REF)).toBe("{}");
    expect(run("5d1c9e2a-3b4f-4a6d-8e7f-0a1b2c3d4e5f")).toBe("ran agy-hello");
    expect(run(undefined)).toBe("ran agy-hello");
    // The watcher died without clearing its file (SIGKILL): Node again.
    const dead = Number(
      execFileSync("/bin/sh", ["-c", "echo $$"], { encoding: "utf8" }),
    );
    watch(dead);
    expect(run(REF)).toBe("ran agy-hello");
  });

  it("an id that could leave the directory names no file and the hook falls through to Node (#3593)", () => {
    const h = mkdtempSync(join(tmpdir(), "ob-agyf-"));
    const cmd = agyHookCommand(["/bin/echo", "ran"], h);
    const run = (conv: string) =>
      execFileSync("/bin/sh", ["-c", cmd], {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: h,
          ANTIGRAVITY_CONVERSATION_ID: conv,
        },
      }).trim();
    writeFileSync(
      join(h, "evil.json"),
      JSON.stringify({ pid: process.pid, conversationId: "../evil" }),
    );
    const sub = join(h, "antigravity");
    for (const id of ["../evil", "a/b", "..", "x.y", "ABC", "a".repeat(129)]) {
      writeAgyConversation(h, {
        pid: process.pid,
        procStart: "t0",
        conversationId: id,
        cwd: "/w",
      });
      writeFileSync(
        join(sub, `${process.pid}.watch.json`),
        `${JSON.stringify({ pid: process.pid, procStart: "w0", agyStart: "t0" })}\n`,
      );
      expect(run(id)).toBe("ran agy-hello");
    }
    // Only the shown-last file, the watch file, and hashed records (never a
    // name made of the id) in the state dir; nothing outside it.
    expect(
      readdirSync(sub)
        .filter((n) => !/\.convx\.[0-9a-f]{64}\.json$/.test(n))
        .sort(),
    ).toEqual([`${process.pid}.json`, `${process.pid}.watch.json`]);
    expect(readdirSync(h).sort()).toEqual(["antigravity", "evil.json"]);
  });

  it("a record left by an earlier process on a reused pid never takes the fast path (#3593)", () => {
    const h = mkdtempSync(join(tmpdir(), "ob-agyf-"));
    const cmd = agyHookCommand(["/bin/echo", "ran"], h);
    const run = (conv: string) =>
      execFileSync("/bin/sh", ["-c", cmd], {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: h,
          ANTIGRAVITY_CONVERSATION_ID: conv,
        },
      }).trim();
    // The old process's conversation record, left behind on this pid.
    writeAgyConversation(h, {
      pid: process.pid,
      procStart: "t-old",
      conversationId: REF,
      cwd: "/w",
    });
    // The new process (start t-new) has a live watcher of its own.
    writeFileSync(
      join(h, "antigravity", `${process.pid}.watch.json`),
      `${JSON.stringify({ pid: process.pid, procStart: "w0", agyStart: "t-new" })}\n`,
    );
    expect(run(REF)).toBe("ran agy-hello");
    // The shown-last file was not overwritten from the stale record either.
    writeAgyConversation(h, {
      pid: process.pid,
      procStart: "t-new",
      conversationId: "5d1c9e2a-3b4f-4a6d-8e7f-0a1b2c3d4e5f",
      cwd: "/w",
    });
    expect(run(REF)).toBe("ran agy-hello");
    expect(readAgyConversation(h, process.pid)?.procStart).toBe("t-new");
  });

  it("conversations alternating on one agy process each hit their own fast path, and the shell keeps the shown-last record current (#3593)", () => {
    const h = mkdtempSync(join(tmpdir(), "ob-agyf-"));
    const cmd = agyHookCommand(["/bin/echo", "ran"], h);
    const OTHER = "5d1c9e2a-3b4f-4a6d-8e7f-0a1b2c3d4e5f";
    const run = (conv: string) =>
      execFileSync("/bin/sh", ["-c", cmd], {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: h,
          ANTIGRAVITY_CONVERSATION_ID: conv,
        },
      }).trim();
    const rec = (conversationId: string) => ({
      pid: process.pid,
      procStart: "t0",
      conversationId,
      cwd: "/w",
    });
    writeAgyConversation(h, rec(REF));
    writeAgyConversation(h, rec(OTHER));
    writeFileSync(
      join(h, "antigravity", `${process.pid}.watch.json`),
      `${JSON.stringify({ pid: process.pid, procStart: "w0", agyStart: "t0" })}\n`,
    );
    // The last join (OTHER) is the one shown; REF still has its own record.
    expect(readAgyConversation(h, process.pid)?.conversationId).toBe(OTHER);
    for (const c of [REF, OTHER, REF, OTHER]) {
      expect(run(c)).toBe("{}");
      expect(readAgyConversation(h, process.pid)?.conversationId).toBe(c);
    }
    // A conversation never joined goes to Node, and leaves the record alone.
    expect(run("9a9a9a9a-0000-4000-8000-000000000001")).toBe("ran agy-hello");
    expect(readAgyConversation(h, process.pid)?.conversationId).toBe(OTHER);
  });

  it("the daemon reads the home the hook sends sessions to: default, or the moved one (agy S2b)", () => {
    const hooks = (home: string) =>
      agyPluginFiles(BIN, home)["hooks.json"] as string;
    expect(parseAgyPluginHome(hooks(busHome({})))).toEqual({
      home: busHome({}),
      pinned: true,
    });
    expect(parseAgyPluginHome(hooks("/tmp/it's here/.oa-bus-2"))).toEqual({
      home: "/tmp/it's here/.oa-bus-2",
      pinned: true,
    });
  });

  it("an older plugin of ours is rewritten; doctor sees it as not wired until then", async () => {
    const { h, deps, dir } = setup();
    await installAdapters(deps);
    writeFileSync(join(dir, "hooks.json"), "{}\n");
    expect(checkAdapters(deps).antigravity).toBe("missing");
    await installAdapters(deps);
    expect(hooksOf(dir)).toEqual(
      JSON.parse(
        agyPluginFiles(BIN, join(h, ".oa-bus"))["hooks.json"] as string,
      ),
    );
  });

  it("a folder of that name that isn't ours is never touched, and doctor says so", async () => {
    const { h, deps, dir } = setup();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plugin.json"), '{"name":"mine"}');
    const r = await installAdapters(deps);
    expect(r.skipped.map((s) => s.harness)).toEqual(["antigravity"]);
    expect(read(join(dir, "plugin.json"))).toBe('{"name":"mine"}');
    expect(agyPluginProblem(h)).toEqual({ dir, problem: "foreign" });
    await uninstallAdapters(deps);
    expect(read(join(dir, "plugin.json"))).toBe('{"name":"mine"}');
  });

  it("uninstall removes only our files; the user's stay", async () => {
    const { deps, dir } = setup();
    await installAdapters(deps);
    const r = await uninstallAdapters({ ...deps, env: {} });
    expect(r.removed).toEqual(["antigravity"]);
    expect(existsSync(dir)).toBe(false);
    await installAdapters(deps);
    writeFileSync(join(dir, "notes.txt"), "mine");
    await uninstallAdapters(deps);
    expect(read(join(dir, "notes.txt"))).toBe("mine");
    expect(existsSync(join(dir, "hooks.json"))).toBe(false);
  });

  it("doctor warns when agy has the plugin switched off", async () => {
    const { h, deps, dir } = setup();
    await installAdapters(deps);
    writeFileSync(
      join(h, ".gemini/config/config.json"),
      JSON.stringify({ plugins: { "oa-bus": { enabled: false } } }),
    );
    expect(agyPluginProblem(h)).toEqual({ dir, problem: "off" });
  });

  it("persists BRIEF_RULES in rules/AGENTS.md, detects drift, honors opt-out, and preserves user rules files (#5778)", async () => {
    const { h, deps, dir } = setup();
    const busDir = join(h, ".oa-bus");
    const rulesFile = join(dir, AGY_RULES_FILE);
    const rulesDir = join(dir, "rules");

    // Default install (habits on) writes rules/AGENTS.md.
    await installAdapters(deps);
    expect(read(rulesFile)).toBe(BRIEF_RULES);
    expect(agyPluginState(h, agyPluginFiles(BIN, busDir))).toBe("current");

    // Missing or edited rules/AGENTS.md is stale until install refreshes it.
    writeFileSync(rulesFile, "drifted\n");
    expect(checkAdapters(deps).antigravity).toBe("missing");
    await installAdapters(deps);
    expect(read(rulesFile)).toBe(BRIEF_RULES);
    expect(checkAdapters(deps).antigravity).toBe("configured");

    // Opt-out omits rules/AGENTS.md and treats a leftover rules/AGENTS.md as stale.
    setHabitsOptOut(busDir, true, new Date().toISOString());
    const offFiles = agyPluginFiles(BIN, busDir);
    expect(AGY_RULES_FILE in offFiles).toBe(false);
    expect(agyPluginState(h, offFiles)).toBe("stale");
    expect(checkAdapters(deps).antigravity).toBe("missing");
    installAgyPlugin(h, offFiles);
    expect(existsSync(rulesFile)).toBe(false);
    expect(existsSync(rulesDir)).toBe(false);
    expect(checkAdapters(deps).antigravity).toBe("configured");

    // Opt back in restores rules/AGENTS.md; uninstall removes it while keeping user files in rules/.
    setHabitsOptOut(busDir, false, new Date().toISOString());
    await installAdapters(deps);
    writeFileSync(join(rulesDir, "mine.md"), "# user rule\n");
    await uninstallAdapters(deps);
    expect(existsSync(rulesFile)).toBe(false);
    expect(read(join(rulesDir, "mine.md"))).toBe("# user rule\n");
  });

  it("install --no-habits removes rules/AGENTS.md, --habits restores it, and symlinks or foreign folders stay untouched (#5778)", async () => {
    const { symlinkSync } = await import("node:fs");
    const ctx = make();
    expect(await install({ label: LABEL, hub: HUB }, ctx)).toBe(0);
    const dir = agyPluginDir(ctx.userHome);
    const rulesFile = join(dir, AGY_RULES_FILE);
    const rulesDir = join(dir, "rules");
    expect(read(rulesFile)).toBe(BRIEF_RULES);

    // --no-habits removes rules/AGENTS.md and empty rules/, keeping Antigravity wired.
    expect(await install({ habits: "no" }, ctx)).toBe(0);
    expect(existsSync(rulesFile)).toBe(false);
    expect(existsSync(rulesDir)).toBe(false);
    await doctor(ctx);
    expect(ctx.all()).toContain("[[success]]✓[[/success]]  Antigravity wired");

    // --habits restores rules/AGENTS.md.
    expect(await install({ habits: "yes" }, ctx)).toBe(0);
    expect(read(rulesFile)).toBe(BRIEF_RULES);

    // Another bus home's --no-habits leaves this plugin's rules/AGENTS.md alone.
    const other = make();
    other.userHome = ctx.userHome;
    other.home = join(ctx.userHome, ".oa-bus-other");
    mkdirSync(other.home, { recursive: true, mode: 0o700 });
    expect(await install({ habits: "no" }, other)).toBe(0);
    expect(read(rulesFile)).toBe(BRIEF_RULES);

    // A foreign plugin folder without the managed marker is never touched.
    const foreign = make();
    const fDir = agyPluginDir(foreign.userHome);
    mkdirSync(join(fDir, "rules"), { recursive: true });
    writeFileSync(join(fDir, AGY_RULES_FILE), "foreign\n");
    expect(await install({ habits: "no" }, foreign)).toBe(0);
    expect(read(join(fDir, AGY_RULES_FILE))).toBe("foreign\n");

    // A symlinked rules/ directory fails closed (exit 1) for both --no-habits and --habits without touching target.
    const sym = make();
    expect(await install({ label: LABEL, hub: HUB }, sym)).toBe(0);
    const sDir = agyPluginDir(sym.userHome);
    const targetDir = mkdtempSync(join(tmpdir(), "ob-agy-rules-sym-"));
    writeFileSync(join(targetDir, "AGENTS.md"), BRIEF_RULES);
    rmSync(join(sDir, "rules"), { recursive: true, force: true });
    symlinkSync(targetDir, join(sDir, "rules"));
    expect(agyPluginState(sym.userHome, agyPluginFiles(BIN, sym.home))).toBe(
      "stale",
    );
    expect(() =>
      installAgyPlugin(sym.userHome, agyPluginFiles(BIN, sym.home)),
    ).toThrow(/symlink or not a directory/);
    expect(await install({ habits: "yes" }, sym)).toBe(1);
    expect(sym.all().join("\n")).toContain(
      "Could not update Antigravity plugin rules",
    );
    expect(await install({ habits: "no" }, sym)).toBe(1);
    expect(sym.all().join("\n")).toContain(
      "Could not remove Antigravity plugin rules",
    );
    expect(agyPluginState(sym.userHome, agyPluginFiles(BIN, sym.home))).toBe(
      "stale",
    );
    expect(() =>
      installAgyPlugin(sym.userHome, agyPluginFiles(BIN, sym.home)),
    ).toThrow(/symlink or not a directory/);
    expect(read(join(targetDir, "AGENTS.md"))).toBe(BRIEF_RULES);
    expect(existsSync(join(sDir, "rules"))).toBe(true);
    expect(uninstallAgyPlugin(sym.userHome, sym.home)).toBe(true);
    expect(read(join(targetDir, "AGENTS.md"))).toBe(BRIEF_RULES);
    expect(existsSync(join(sDir, "rules"))).toBe(true);
    rmSync(targetDir, { recursive: true, force: true });

    // A symlinked rules/AGENTS.md file fails closed for state, install, --habits, --no-habits, and uninstall.
    const symFile = make();
    expect(await install({ label: LABEL, hub: HUB }, symFile)).toBe(0);
    const sfDir = agyPluginDir(symFile.userHome);
    const targetFileDir = mkdtempSync(join(tmpdir(), "ob-agy-rules-symf-"));
    const targetFile = join(targetFileDir, "AGENTS.md");
    writeFileSync(targetFile, BRIEF_RULES);
    const sfRules = join(sfDir, AGY_RULES_FILE);
    rmSync(sfRules, { force: true });
    symlinkSync(targetFile, sfRules);
    expect(
      agyPluginState(symFile.userHome, agyPluginFiles(BIN, symFile.home)),
    ).toBe("stale");
    expect(() =>
      installAgyPlugin(symFile.userHome, agyPluginFiles(BIN, symFile.home)),
    ).toThrow(/symlink or not a regular file/);
    expect(await install({ habits: "yes" }, symFile)).toBe(1);
    expect(symFile.all().join("\n")).toContain(
      "Could not update Antigravity plugin rules",
    );
    expect(await install({ habits: "no" }, symFile)).toBe(1);
    expect(symFile.all().join("\n")).toContain(
      "Could not remove Antigravity plugin rules",
    );
    expect(
      agyPluginState(symFile.userHome, agyPluginFiles(BIN, symFile.home)),
    ).toBe("stale");
    expect(() =>
      installAgyPlugin(symFile.userHome, agyPluginFiles(BIN, symFile.home)),
    ).toThrow(/symlink or not a regular file/);
    expect(existsSync(sfRules)).toBe(true);
    expect(read(targetFile)).toBe(BRIEF_RULES);
    expect(uninstallAgyPlugin(symFile.userHome, symFile.home)).toBe(true);
    expect(existsSync(sfRules)).toBe(true);
    expect(read(targetFile)).toBe(BRIEF_RULES);
    rmSync(targetFileDir, { recursive: true, force: true });
  });
});

function make(over: Partial<Ctx> = {}): Fake {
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

describe("install, doctor and uninstall --purge with the plugin (agy S2)", () => {
  it("wires a no-service install and reports it on reinstall", async () => {
    const ctx = make();
    const opts = { label: LABEL, hub: HUB, noService: true };
    const doctorOutput = async () => {
      const start = ctx.all().length;
      await doctor(ctx);
      return ctx.all().slice(start).join("\n");
    };
    expect(await install(opts, ctx)).toBe(0);
    ctx.env = {};
    expect(await doctorOutput()).toContain("Antigravity wired");
    expect(await install(opts, ctx)).toBe(0);
    expect(await doctorOutput()).toContain("Antigravity wired");
    expect(ctx.service.ensure).not.toHaveBeenCalled();
  });
  it("doctor recognizes the HTTPS proxy for a WebSocket machine hub", async () => {
    const ctx = make();
    await install({ label: LABEL, hub: HUB, noService: true }, ctx);
    const machine = join(ctx.home, "machine.json");
    writeFileSync(
      machine,
      JSON.stringify({
        ...JSON.parse(read(machine)),
        hub: `${HUB.replace("https:", "wss:")}/api/bus/ws`,
      }),
    );
    const start = ctx.all().length;
    await doctor(ctx);
    const output = ctx.all().slice(start).join("\n");
    expect(output).toContain(
      "Antigravity: open-artifacts uses the local machine MCP proxy.",
    );
    expect(output).not.toContain("the machine MCP proxy entry is missing");
  });
  it("doctor surfaces restore-record trust failures instead of swallowing them", async () => {
    if (process.platform === "win32") return;
    const ctx = make();
    await install({ label: LABEL, hub: HUB, noService: true }, ctx);
    const moved = join(ctx.home, "agy-pages-entries.json");
    chmodSync(moved, 0o660);
    const start = ctx.all().length;
    expect(await doctor(ctx)).toBe(1);
    const output = ctx.all().slice(start).join("\n");
    expect(output).toContain("could not inspect Open Artifacts entries");
    expect(output).toContain("group- or world-writable");
  });
  it.each([false, true])(
    "doctor shows Antigravity habits without a shell flag (opt-out %s)",
    async (optedOut) => {
      const ctx = make();
      await install({ label: LABEL, hub: HUB }, ctx);
      await install({ habits: optedOut ? "no" : "yes" }, ctx);
      ctx.env = {};
      await doctor(ctx);
      expect(ctx.all()).toContain(
        "[[success]]✓[[/success]]  Antigravity wired",
      );
      expect(ctx.all()).toContain(
        optedOut
          ? "Antigravity — Habits: off (you opted out)"
          : "Antigravity — Habits: on, sent by the bus",
      );
    },
  );
  it("doctor reports the plugin; purge leaves no agy folder install made", async () => {
    const ctx = make();
    expect(await install({ label: LABEL, hub: HUB }, ctx)).toBe(0);
    expect(existsSync(join(agyPluginDir(ctx.userHome), "hooks.json"))).toBe(
      true,
    );
    await doctor(ctx);
    expect(ctx.all()).toContain("[[success]]✓[[/success]]  Antigravity wired");
    // agy S3: and the one rule that lets the session start its watcher.
    expect(ctx.all()).toContain(
      "[[success]]✓[[/success]]  Antigravity may start the bus watcher without asking",
    );
    const none = make();
    await install({ label: LABEL, hub: HUB }, none);
    writeFileSync(
      join(none.userHome, ".gemini/antigravity-cli/settings.json"),
      "{}\n",
    );
    await doctor(none);
    expect(none.all()).toEqual(
      expect.arrayContaining([
        "[[warning]]![[/warning]]  Antigravity will ask before it starts the bus watcher",
      ]),
    );
    const off = make();
    await install({ label: LABEL, hub: HUB }, off);
    writeFileSync(
      join(off.userHome, ".gemini/config/config.json"),
      JSON.stringify({ plugins: { "oa-bus": { enabled: false } } }),
    );
    await doctor(off);
    expect(off.all()).toEqual(
      expect.arrayContaining([
        "[[warning]]![[/warning]]  Antigravity has the oa-bus plugin turned off",
        "   Turn it on with: agy plugin enable oa-bus",
      ]),
    );
    await uninstall({ purge: false }, ctx);
    expect(existsSync(agyPluginDir(ctx.userHome))).toBe(false);
    // --purge removes the plugins folder once empty, when install made it.
    expect(leftoverTargets({ home: ctx.userHome }).dirs).toContain(
      join(ctx.userHome, ".gemini/config/plugins"),
    );
  });

  it("doctor fails a plugin folder that isn't ours, with the fix", async () => {
    const ctx = make();
    await install({ label: LABEL, hub: HUB }, ctx);
    const dir = agyPluginDir(ctx.userHome);
    for (const f of ["plugin.json", "hooks.json", AGY_PLUGIN_MARKER])
      writeFileSync(join(dir, f), "");
    execFileSync("rm", [join(dir, AGY_PLUGIN_MARKER)]);
    await doctor(ctx);
    expect(ctx.all()).toEqual(
      expect.arrayContaining([
        "[[danger]]×[[/danger]]  Antigravity is not wired: ~/.gemini/config/plugins/oa-bus isn't oa-bus's",
      ]),
    );
  });
});

/** sh (300) under agy (200) under zsh (100). */
const TABLE: Record<number, { ppid: number; name: string }> = {
  100: { ppid: 1, name: "-zsh" },
  200: { ppid: 100, name: "/Users/u/.local/bin/agy" },
  300: { ppid: 200, name: "/bin/sh" },
};
const payload = JSON.stringify({
  conversationId: REF,
  cwd: "/w/app",
  workspacePaths: ["/w"],
  transcriptPath: "/t",
  // agy S4: SessionStart also prints the rules (antigravity-rules.test.ts).
  hookEventName: "PreInvocation",
});
const events = (ctx: Ctx) =>
  read(join(ctx.home, "logs", "events.log"))
    .trim()
    .split("\n")
    .map((l) => {
      const [, event, ...kv] = l.split(" ");
      const f: Record<string, unknown> = { event };
      for (const p of kv) {
        const i = p.indexOf("=");
        const v = p.slice(i + 1);
        f[p.slice(0, i)] = /^\d+$/.test(v) ? Number(v) : v;
      }
      return f;
    });

describe("oa-bus agy-hello (agy S2)", () => {
  it("parses as its own command", () => {
    expect(parse(["agy-hello"])).toMatchObject({ cmd: "agy-hello" });
  });

  it("says hello for the agy above it, records the conversation, and prints {}", async () => {
    const ctx = fakeCtx();
    const hellos: unknown[] = [];
    expect(
      await agyHello(ctx, {
        stdin: async () => payload,
        proc: (pid) => TABLE[pid] ?? null,
        procStart: (pid) => (pid === 200 ? "t0" : null),
        title: async () => undefined,
        hello: async (h) => {
          hellos.push(h);
          return { name: "agy" };
        },
        ppid: 300,
      }),
    ).toBe(0);
    expect(ctx.out()).toEqual(["{}"]);
    expect(hellos).toEqual([
      expect.objectContaining({
        kind: "antigravity",
        agent_ref: REF,
        pid: 200,
        cwd: "/w/app",
        proposed_name: "agy",
        attest: { proc_start: "t0" },
      }),
    ]);
    expect(readAgyConversation(ctx.home, 200)).toEqual({
      pid: 200,
      procStart: "t0",
      conversationId: REF,
      cwd: "/w/app",
    });
    expect(events(ctx).at(-1)).toMatchObject({
      event: AGY_HELLO_EVENT,
      state: "joined",
      pid: 200,
      ref: REF,
      name: "agy",
    });
  });

  it("names the session from agy's title when there is one, without marking it chosen", async () => {
    const ctx = fakeCtx();
    let seen: { proposed_name?: string; name_chosen?: boolean } | undefined;
    await agyHello(ctx, {
      stdin: async () => payload,
      proc: (pid) => TABLE[pid] ?? null,
      procStart: () => "t0",
      title: async () => "Bus Check",
      hello: async (h) => {
        seen = h;
        return { name: "bus-check" };
      },
      ppid: 300,
    });
    expect(seen?.proposed_name).toBe("bus-check");
    expect(seen?.name_chosen).toBeUndefined();
    expect(readAgyConversation(ctx.home, 200)?.nameChosen).toBeUndefined();
  });

  it("prefers a person's /rename over the automatic title and marks name_chosen (#3386)", async () => {
    const ctx = fakeCtx();
    let seen: { proposed_name?: string; name_chosen?: boolean } | undefined;
    const title = vi.fn(async () => "Automatic Summary");
    await agyHello(ctx, {
      stdin: async () => payload,
      proc: (pid) => TABLE[pid] ?? null,
      procStart: () => "t0",
      renamed: () => "OA Routes - title check",
      title,
      hello: async (h) => {
        seen = h;
        return { name: "OA Routes - title check" };
      },
      ppid: 300,
    });
    expect(seen?.proposed_name).toBe("OA Routes - title check");
    expect(seen?.name_chosen).toBe(true);
    expect(title).not.toHaveBeenCalled();
    expect(readAgyConversation(ctx.home, 200)).toMatchObject({
      name: "OA Routes - title check",
      nameChosen: true,
    });
  });

  it("resolves a pre-conversation /rename (id-less history.jsonl + annotations/<id>.pbtxt) through default renamed reader", async () => {
    const agyData = mkdtempSync(join(tmpdir(), "ob-agy-prehello-"));
    mkdirSync(join(agyData, "annotations"), { recursive: true });
    writeFileSync(
      join(agyData, "history.jsonl"),
      `${JSON.stringify({
        display: "/rename agy link demo",
        timestamp: Date.now(),
        workspace: "/w/app",
        type: "slash_command",
      })}\n`,
    );
    writeFileSync(
      join(agyData, "annotations", `${REF}.pbtxt`),
      'title:"agy link demo"',
    );
    const ctx = fakeCtx();
    ctx.env.ANTIGRAVITY_APP_DATA_DIR = agyData;
    let seen: { proposed_name?: string; name_chosen?: boolean } | undefined;
    const title = vi.fn(async () => "Automatic Summary");
    await agyHello(ctx, {
      stdin: async () => payload,
      proc: (pid) => TABLE[pid] ?? null,
      procStart: () => "t0",
      title,
      hello: async (h) => {
        seen = h;
        return { name: "agy link demo" };
      },
      ppid: 300,
    });
    expect(seen?.proposed_name).toBe("agy link demo");
    expect(seen?.name_chosen).toBe(true);
    expect(title).not.toHaveBeenCalled();
    expect(readAgyConversation(ctx.home, 200)).toMatchObject({
      name: "agy link demo",
      nameChosen: true,
    });
  });

  it("joins under Antigravity Desktop language_server and reads title from ANTIGRAVITY_APP_DATA_DIR", async () => {
    const agyData = mkdtempSync(join(tmpdir(), "ob-agy-desktop-"));
    try {
      const db = new DatabaseSync(join(agyData, "conversation_summaries.db"));
      db.exec(
        "CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL)",
      );
      db.prepare(
        "INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)",
      ).run(REF, "Talk To The Manager");
      db.close();
      const ctx = fakeCtx();
      ctx.env.ANTIGRAVITY_APP_DATA_DIR = agyData;
      const desktopTable: Record<number, { ppid: number; name: string }> = {
        100: {
          ppid: 1,
          name: "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
        },
        200: {
          ppid: 100,
          name: "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
        },
        300: { ppid: 200, name: "/bin/sh" },
      };
      let seen: { pid?: number; proposed_name?: string } | undefined;
      expect(
        await agyHello(ctx, {
          stdin: async () => payload,
          proc: (pid) => desktopTable[pid] ?? null,
          procStart: () => "t0",
          hello: async (h) => {
            seen = h;
            return { name: h.proposed_name ?? "agy" };
          },
          ppid: 300,
        }),
      ).toBe(0);
      expect(seen).toMatchObject({
        pid: 200,
        proposed_name: "talk-to-the-manager",
      });
      expect(readAgyConversation(ctx.home, 200)).toMatchObject({
        pid: 200,
        conversationId: REF,
        name: "talk-to-the-manager",
      });
    } finally {
      rmSync(agyData, { recursive: true, force: true });
    }
  });

  it("never says hello without an agy above it; still prints {} and exits 0", async () => {
    const ctx = fakeCtx();
    const hello = vi.fn(async () => ({ name: "x" }));
    expect(
      await agyHello(ctx, {
        stdin: async () => payload,
        proc: (pid) => TABLE[pid] ?? null,
        procStart: () => "t0",
        title: async () => undefined,
        hello,
        ppid: 100,
      }),
    ).toBe(0);
    expect(hello).not.toHaveBeenCalled();
    expect(ctx.out()).toEqual(["{}"]);
    expect(events(ctx).at(-1)).toMatchObject({ reason: "no_agy_ancestor" });
  });

  it("a bad payload or a refusal is logged, never thrown", async () => {
    const bad = fakeCtx();
    await agyHello(bad, {
      stdin: async () => "nope",
      proc: (pid) => TABLE[pid] ?? null,
      procStart: () => "t0",
      title: async () => undefined,
      hello: async () => ({ name: "x" }),
      ppid: 300,
    });
    expect(events(bad).at(-1)).toMatchObject({ reason: "bad_payload" });
    const refused = fakeCtx();
    expect(
      await agyHello(refused, {
        stdin: async () => payload,
        proc: (pid) => TABLE[pid] ?? null,
        procStart: () => "t0",
        title: async () => undefined,
        hello: async () => {
          throw new HelloRefused({
            v: 1,
            id: "hello",
            type: "error",
            code: "unauthorized",
            message: "antigravity pid does not run agy",
          });
        },
        ppid: 300,
      }),
    ).toBe(0);
    expect(refused.out()).toEqual(["{}"]);
    expect(events(refused).at(-1)).toMatchObject({ reason: "refused" });
    // Not recorded: the hook's shell tries again at the next model call.
    expect(readAgyConversation(refused.home, 200)).toBeUndefined();
  });
});

describe("legacy agy-call PreToolUse upgrade path (#3393)", () => {
  let bundleDir = "";
  let cliBundle = "";

  beforeAll(async () => {
    bundleDir = mkdtempSync(join(tmpdir(), "ob-agy-call-cli-"));
    cliBundle = join(bundleDir, "cli.mjs");
    await build({
      entryPoints: [fileURLToPath(new URL("../src/cli.ts", import.meta.url))],
      outfile: cliBundle,
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      mainFields: ["module", "main"],
      banner: {
        js: [
          'import { createRequire as __obCreateRequire } from "node:module";',
          "const require = __obCreateRequire(import.meta.url);",
        ].join("\n"),
      },
      alias: {
        "@oa/shared/harness-skills": fileURLToPath(
          new URL("../../shared/src/harness-skills.ts", import.meta.url),
        ),
        "@oa/shared/secrets": fileURLToPath(
          new URL("../../shared/src/secrets.ts", import.meta.url),
        ),
      },
      define: { __OA_BUS_VERSION__: JSON.stringify("0.0.0-test") },
      external: ["bufferutil", "utf-8-validate"],
      logLevel: "warning",
    });
  }, 30_000);

  afterAll(() => {
    if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
  });

  it("keeps an older ~/.gemini PreToolUse hook allowing calls with zero daemon IPC until oa-bus install removes it", async () => {
    const { h, deps, dir } = setup();
    await installAdapters(deps);

    // Seed the older hooks.json that still invokes `oa-bus agy-call` on PreToolUse.
    const handler = {
      type: "command",
      command: agyHookCommand(BIN, join(h, ".oa-bus")),
      timeout: 15,
    };
    const oldHooks = {
      "oa-bus": {
        SessionStart: [handler],
        PreInvocation: [handler],
        PreToolUse: [
          {
            matcher: "call_mcp_tool",
            hooks: [
              {
                ...handler,
                command: `export OA_BUS_HOME='${join(h, ".oa-bus")}'; exec '${BIN[0]}' '${BIN[1]}' 'agy-call'`,
              },
            ],
          },
        ],
      },
    };
    writeFileSync(
      join(dir, "hooks.json"),
      `${JSON.stringify(oldHooks, null, 2)}\n`,
    );

    // Doctor/check flags the old PreToolUse hook as stale whether or not busBin is known.
    expect(checkAdapters(deps).antigravity).toBe("missing");
    expect(checkAdapters({ ...deps, busBin: undefined }).antigravity).toBe(
      "missing",
    );

    // Before `oa-bus install` runs, invoking the upgraded CLI via the old hook
    // still returns `{"decision":"allow"}` with exit 0 and touches no daemon socket,
    // including for a >256 KiB publish payload and empty stdin.
    const sockHome = mkdtempSync(
      join(process.platform === "darwin" ? "/tmp" : tmpdir(), "oa-ac-"),
    );
    let ipcCalls = 0;
    const srv = await serveDaemon({
      path: daemonSocketPath(sockHome),
      onHello: () => {
        ipcCalls++;
        return { error: "unexpected" };
      },
      onFrame: () => {
        ipcCalls++;
        return undefined;
      },
      onLinkProof: () => {
        ipcCalls++;
        return { bound: false };
      },
    });
    const runHook = (stdinPayload: string) =>
      new Promise<{ code: number | null; out: string; err: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [cliBundle, "agy-call"], {
            env: { ...process.env, HOME: h, OA_BUS_HOME: sockHome },
            stdio: ["pipe", "pipe", "pipe"],
          });
          child.stdin.on("error", () => {});
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => {
            out += d;
          });
          child.stderr.on("data", (d) => {
            err += d;
          });
          child.on("error", reject);
          child.on("close", (code) =>
            resolve({ code, out: out.trim(), err: err.trim() }),
          );
          child.stdin.end(stdinPayload);
        },
      );
    try {
      const bigEvent = JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: REF,
        stepIdx: 1,
        toolCall: {
          name: "call_mcp_tool",
          id: "call_123456789abc",
          args: {
            ServerName: "open-artifacts",
            ToolName: "publish_artifact",
            Arguments: { content: "x".repeat(270 * 1024) },
          },
        },
      });
      for (const payload of [bigEvent, "{}"]) {
        const res = await runHook(payload);
        expect(res.code, res.err).toBe(0);
        expect(JSON.parse(res.out)).toEqual({ decision: "allow" });
      }
      expect(ipcCalls).toBe(0);
    } finally {
      await srv.close();
      rmSync(sockHome, { recursive: true, force: true });
    }

    // Running `oa-bus install` removes PreToolUse while keeping SessionStart + PreInvocation.
    await installAdapters(deps);
    const turnHandler = (event: "PreInvocation" | "Stop") => ({
      type: "command",
      command: agyTurnHookCommand(BIN, join(h, ".oa-bus"), event),
      timeout: 15,
    });
    expect(hooksOf(dir)).toEqual({
      "oa-bus": {
        SessionStart: [handler],
        PreInvocation: [handler, turnHandler("PreInvocation")],
        Stop: [turnHandler("Stop")],
      },
    });
    expect(checkAdapters(deps).antigravity).toBe("configured");
    expect(checkAdapters({ ...deps, busBin: undefined }).antigravity).toBe(
      "configured",
    );
  });

  it("agyCall unit shim always allows without reading stdin or touching configs", async () => {
    const ctx = fakeCtx();
    const stdin = vi.spyOn(helloCommand, "readStdin");
    try {
      expect(await agyCall(ctx)).toBe(0);
      expect(ctx.out().map((line) => JSON.parse(line))).toEqual([
        { decision: "allow" },
      ]);
      expect(stdin).not.toHaveBeenCalled();
    } finally {
      stdin.mockRestore();
    }
  });

  it("uninstall removes the global agy plugin only when its hook is pinned to this bus home (#3201)", async () => {
    const { h, deps, dir } = setup();
    const moved = join(h, ".oa-bus-moved");
    const defaultBus = join(h, ".oa-bus");

    // Layout 1: moved home owns the plugin; uninstalling the default home must leave it untouched.
    await installAdapters({ ...deps, busHome: moved });
    expect(existsSync(join(dir, "hooks.json"))).toBe(true);
    expect(uninstallAgyPlugin(h, defaultBus)).toBe(false);
    expect(existsSync(join(dir, "hooks.json"))).toBe(true);
    await uninstallAdapters(deps);
    expect(existsSync(join(dir, "hooks.json"))).toBe(true);
    expect(parseAgyPluginHome(read(join(dir, "hooks.json")))).toEqual({
      home: moved,
      pinned: true,
    });

    // Uninstalling the owning moved home removes the plugin.
    await uninstallAdapters({ ...deps, busHome: moved });
    expect(existsSync(dir)).toBe(false);

    // Layout 2: default home owns the plugin; uninstalling a moved home leaves it untouched,
    // and uninstalling the default home removes it.
    await installAdapters(deps);
    expect(existsSync(join(dir, "hooks.json"))).toBe(true);
    expect(uninstallAgyPlugin(h, moved)).toBe(false);
    expect(existsSync(join(dir, "hooks.json"))).toBe(true);
    await uninstallAdapters({ ...deps, busHome: moved });
    expect(existsSync(join(dir, "hooks.json"))).toBe(true);
    expect(uninstallAgyPlugin(h, defaultBus)).toBe(true);
    expect(existsSync(dir)).toBe(false);

    // Malformed hooks.json (null route) is never deleted when ownerBusHome is checked.
    await installAdapters(deps);
    writeFileSync(join(dir, "hooks.json"), "{not-json");
    expect(uninstallAgyPlugin(h, defaultBus)).toBe(false);
    expect(existsSync(join(dir, "hooks.json"))).toBe(true);
    await uninstallAdapters(deps);
    expect(existsSync(join(dir, "hooks.json"))).toBe(true);
  });
});
