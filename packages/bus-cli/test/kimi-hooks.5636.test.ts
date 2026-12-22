import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { parse as parseArgs } from "../src/index.ts";
import {
  foreignStopHook,
  installKimiHooks,
  kimiHookCommand,
  kimiHooksState,
  uninstallKimiHooks,
} from "../src/steps/kimi-hooks.ts";

const read = (file: string) => readFileSync(file, "utf8");

function setup(original?: string) {
  const home = mkdtempSync(join(tmpdir(), "ob-kimi-"));
  const config = join(home, ".kimi-code", "config.toml");
  const deps = {
    home,
    busHome: join(home, ".oa-bus"),
    env: {} as Record<string, string | undefined>,
    busBin: ["/opt/node", "/opt/oa bus/index.js"],
  };
  mkdirSync(deps.busHome, { mode: 0o700 });
  if (original !== undefined) {
    mkdirSync(join(home, ".kimi-code"), { mode: 0o700 });
    writeFileSync(config, original, { mode: 0o600 });
  }
  return { deps, config };
}

type Hook = { event: string; command: string; timeout?: number };
const hooks = (file: string) => (parse(read(file)).hooks ?? []) as Hook[];
const COMMAND = "/opt/node '/opt/oa bus/index.js' hook kimi-code || exit 0";

const USER = `# keep me
default_model = "k3" # and me

[[hooks]]
event = "Stop"
command = "notify-send done"

[providers.mine]
type = "openai"
`;

describe("Kimi Code config.toml hooks (#5636)", () => {
  it("adds the three hooks Kimi Code lets reach the model, keeping user text", () => {
    const { deps, config } = setup(USER);
    installKimiHooks(deps);
    expect(read(config).startsWith(USER)).toBe(true);
    expect(hooks(config)).toEqual([
      { event: "Stop", command: "notify-send done" },
      { event: "SessionStart", command: COMMAND, timeout: 10 },
      { event: "UserPromptSubmit", command: COMMAND, timeout: 10 },
      { event: "Stop", command: COMMAND, timeout: 10 },
    ]);
    expect(kimiHooksState(deps)).toBe("configured");
    uninstallKimiHooks(deps);
    expect(read(config)).toBe(USER);
  });

  it.each(["", 'default_model = "k3"', "# only a comment\n"])(
    "is idempotent and removable for %j",
    (original) => {
      const { deps, config } = setup(original);
      installKimiHooks(deps);
      const once = read(config);
      const inode = lstatSync(config).ino;
      installKimiHooks(deps);
      expect(read(config)).toBe(once);
      expect(lstatSync(config).ino).toBe(inode);
      uninstallKimiHooks(deps);
      expect(read(config).trimEnd()).toBe(original.trimEnd());
    },
  );

  it("removes its hooks after Kimi Code rewrote the file without its comment", () => {
    const { deps, config } = setup("");
    installKimiHooks(deps);
    const rewritten = `${read(config).replace(/^#.*\n/gm, "")}\n# mine\n[models.k3]\nmodel = "k3"\n\n[[hooks]]\nevent = "Stop"\ncommand = "later"\n`;
    writeFileSync(config, rewritten);
    uninstallKimiHooks(deps);
    expect(hooks(config)).toEqual([{ event: "Stop", command: "later" }]);
    expect(read(config)).toContain('# mine\n[models.k3]\nmodel = "k3"');
  });

  it("replaces its own command after the bus moved", () => {
    const { deps, config } = setup("");
    installKimiHooks(deps);
    deps.busBin = ["/opt/bin/oa-bus"];
    expect(kimiHooksState(deps)).toBe("missing");
    installKimiHooks(deps);
    expect(hooks(config).map((h) => h.command)).toEqual(
      Array(3).fill("/opt/bin/oa-bus hook kimi-code || exit 0"),
    );
  });

  it("names a moved bus home in the command", () => {
    const { deps, config } = setup("");
    deps.busHome = join(deps.home, "bus2");
    mkdirSync(deps.busHome, { mode: 0o700 });
    installKimiHooks(deps);
    expect(hooks(config)[0]?.command).toContain(
      `--home ${deps.busHome} hook kimi-code`,
    );
  });

  it.each([
    "default_model = [\n",
    "hooks = []\n",
    'hooks = [{ event = "Stop", command = "x" }]\n',
  ])("fails closed on a config it cannot safely extend (%j)", (original) => {
    const { deps, config } = setup(original);
    expect(() => installKimiHooks(deps)).toThrow("Left it untouched");
    expect(read(config)).toBe(original);
  });

  it("never follows a symlinked config", () => {
    const { deps } = setup("");
    const outside = join(deps.home, "outside.toml");
    writeFileSync(outside, "a = 1\n");
    mkdirSync(join(deps.home, "other"), { mode: 0o700 });
    deps.env.KIMI_CODE_HOME = join(deps.home, "other");
    symlinkSync(outside, join(deps.home, "other", "config.toml"));
    expect(() => installKimiHooks(deps)).toThrow();
    expect(read(outside)).toBe("a = 1\n");
  });

  it.each([
    ["no config", undefined, false],
    ["no hooks", 'a = "b"\n', false],
    [
      "another event",
      '[[hooks]]\nevent = "PreToolUse"\ncommand = "x"\n',
      false,
    ],
    ["a user Stop hook", USER, true],
    ["a config it cannot read", "a = [", true],
  ])("sees a foreign Stop hook with %s: %#", (_name, original, foreign) => {
    const { deps } = setup(original);
    expect(foreignStopHook(deps)).toBe(foreign);
  });

  it("does not count its own Stop hook as foreign", () => {
    const { deps } = setup("");
    installKimiHooks(deps);
    expect(foreignStopHook(deps)).toBe(false);
  });
});

describe("the hook command itself (#5636)", () => {
  it.each([
    [["hook", "kimi-code"]],
    [["--home", "/tmp/bus", "hook", "kimi-code"]],
  ])("parses %j", (argv) => {
    expect(parseArgs(argv)).toMatchObject({
      cmd: "hook",
      harness: "kimi-code",
    });
  });

  // Exit 2 makes Kimi Code block the prompt: a bus that does not know the
  // command (a downgrade) must never do that.
  it.skipIf(process.platform === "win32")(
    "cannot block a prompt, whatever the bus command exits with",
    () => {
      const { deps, config } = setup("");
      deps.busBin = ["/bin/sh", "-c", "echo usage >&2; exit 2", "oa-bus"];
      installKimiHooks(deps);
      const command = hooks(config)[0]?.command as string;
      expect(spawnSync(command, { shell: true }).status).toBe(0);
    },
  );
});

describe("a config.toml with Windows line endings (#5636)", () => {
  const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");
  /** As Kimi Code could leave it: CRLF, and the user's notes around our tables. */
  function rewritten() {
    const { deps, config } = setup("");
    installKimiHooks(deps);
    const body = read(config)
      .replace(/^#.*\n/gm, "")
      .replaceAll("[[hooks]]", "[[hooks]] # ours");
    writeFileSync(
      config,
      crlf(`${body}\n# user comment\n[models.k3]\nx = 1\n`),
    );
    return { deps, config };
  }

  it("uninstalls its hooks and keeps the user's comment", () => {
    const { deps, config } = rewritten();
    uninstallKimiHooks(deps);
    expect(hooks(config)).toEqual([]);
    expect(read(config)).toContain("# user comment\r\n[models.k3]\r\n");
  });

  it("replaces its hooks on reinstall and keeps the user's comment", () => {
    const { deps, config } = rewritten();
    deps.busBin = ["/opt/bin/oa-bus"];
    installKimiHooks(deps);
    expect(hooks(config)).toHaveLength(3);
    expect(read(config)).toContain("# user comment\r\n[models.k3]\r\n");
  });
});

describe("a relative KIMI_CODE_HOME (#5636)", () => {
  it("touches nothing and fails closed", () => {
    const { deps, config } = setup("");
    installKimiHooks(deps);
    const installed = read(config);
    deps.env.KIMI_CODE_HOME = "relative/kimi";
    uninstallKimiHooks(deps);
    expect(read(config)).toBe(installed);
    expect(kimiHooksState(deps)).toBe("missing");
    expect(foreignStopHook(deps)).toBe(true);
    expect(() => installKimiHooks(deps)).toThrow("KIMI_CODE_HOME");
  });
});

describe("the default bus home (#5636)", () => {
  it("is not named in the command, even for a relative user home", () => {
    expect(kimiHookCommand({ home: "h", busBin: ["oa-bus"] })).toBe(
      "oa-bus hook kimi-code || exit 0",
    );
  });
});
