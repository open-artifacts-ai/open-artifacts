// #5636: Kimi Code's lifecycle hooks in <kimi home>/config.toml. `oa-bus hook
// kimi-code` puts queued mail where the model sees it (kimi-code.ts).
//
// Only our own [[hooks]] tables are ever added or removed, told by the exact
// command recorded in `<busHome>/install.json`; comments and every other line
// stay. A result that does not parse to "the user's config, plus or minus our
// hooks" is never written.

import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import {
  readRegularNoFollow,
  verifyTrustedDirChain,
  writeRegularNoFollow,
} from "./antigravity.ts";
import { stdioPaths } from "./stdio-harness.ts";
import { readInstallFile, updateInstallFile } from "./step.ts";
import { windowsCommand } from "./windows-command.ts";

/** The events whose hook output Kimi Code shows the model (2.10.2). */
export const KIMI_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
] as const;
const TIMEOUT_S = 10;
// Exit 2 makes Kimi Code block the prompt, and is also how the CLI answers a
// command it does not know (an older bus): the shell turns every failure into 0.
const SUFFIX = " hook kimi-code || exit 0";
const COMMENT =
  "# Open Artifacts bus hooks (added by oa-bus; `oa-bus uninstall` removes them)";

type Deps = {
  home: string;
  busHome?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
  busBin?: string[] | undefined;
};

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const busHomeOf = (deps: Deps) =>
  resolve(deps.busHome ?? join(deps.home, ".oa-bus"));

const shellQuote = (arg: string) =>
  /^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)
    ? arg
    : `'${arg.replaceAll("'", "'\\''")}'`;

/** The command Kimi Code runs through its shell. */
export function kimiHookCommand(
  deps: Deps,
  platform: string = process.platform,
): string {
  if (!deps.busBin?.length) throw new Error("Missing bus command");
  const busHome = busHomeOf(deps);
  const argv = [
    ...deps.busBin,
    ...(busHome === resolve(deps.home, ".oa-bus") ? [] : ["--home", busHome]),
  ];
  return (
    (platform === "win32"
      ? windowsCommand(argv)
      : argv.map(shellQuote).join(" ")) + SUFFIX
  );
}

const ours = (command: string) =>
  KIMI_HOOK_EVENTS.map((event) => ({ event, command, timeout: TIMEOUT_S }));

/** Where the config is. `valid` is false for a relative KIMI_CODE_HOME. */
function location(deps: Deps) {
  const { valid, dir, rootDir } = stdioPaths(deps, "kimi-code");
  return { valid, config: join(dir, "config.toml"), rootDir };
}

/** The config's text, or undefined when there is none. */
function read({ valid, config, rootDir }: ReturnType<typeof location>) {
  if (!valid) throw new Error("KIMI_CODE_HOME must be an absolute path");
  try {
    verifyTrustedDirChain(rootDir, dirname(config));
    if (!lstatSync(config).isFile())
      throw new Error(`${config} is not a regular file`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  return readRegularNoFollow(config, { rootDir });
}

// Never include parser excerpts in an error: the file can hold API keys.
function toml(text: string, config: string): Table {
  try {
    return JSON.parse(JSON.stringify(parse(text))) as Table;
  } catch {
    throw new Error(`${config} is not valid TOML. Left it untouched.`);
  }
}

const hooksOf = (doc: Table): unknown[] =>
  Array.isArray(doc.hooks) ? doc.hooks : [];

const commandOf = (hook: unknown) =>
  isTable(hook) && typeof hook.command === "string" ? hook.command : undefined;

/** `doc` with `hooks` as its hooks, and no empty `hooks` key. */
function withHooks(doc: Table, hooks: unknown[]): Table {
  const { hooks: _, ...rest } = doc;
  return hooks.length ? { ...rest, hooks } : rest;
}

const HEADER = /^\s*\[\[\s*hooks\s*\]\]\s*(#.*)?$/;
const ANY_HEADER = /^\s*\[/;
const BLANK = /^\s*(#.*)?$/;
/** A line without the CR a Windows line ending leaves behind: `.` stops at it. */
const bare = (line: string) => line.replace(/\r$/, "");

/** `text` without the [[hooks]] tables that run one of `commands`. */
function strip(text: string, commands: Set<string>): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i] as string;
    let end = i + 1;
    if (HEADER.test(bare(line))) {
      while (end < lines.length && !ANY_HEADER.test(lines[end] as string))
        end++;
      // Blank and comment lines at the end belong to what follows.
      while (end > i + 1 && BLANK.test(bare(lines[end - 1] as string))) end--;
      let command: string | undefined;
      try {
        command = commandOf(
          hooksOf(parse(lines.slice(i, end).map(bare).join("\n")) as Table)[0],
        );
      } catch {}
      if (command !== undefined && commands.has(command)) {
        while (kept.at(-1)?.trim() === "" || kept.at(-1)?.trim() === COMMENT)
          kept.pop();
        i = end;
        continue;
      }
    }
    kept.push(...lines.slice(i, end));
    i = end;
  }
  const out = kept.join("\n");
  return out && text.endsWith("\n") && !out.endsWith("\n") ? `${out}\n` : out;
}

const installFile = (deps: Deps) => join(busHomeOf(deps), "install.json");

type Saved = { command: string; appended: string; madeFile: boolean };

function receipt(deps: Deps, config: string) {
  const id = `kimi-hooks:${config}`;
  const value = readInstallFile(installFile(deps))[id];
  const saved =
    isTable(value) &&
    typeof value.command === "string" &&
    typeof value.appended === "string"
      ? (value as Saved)
      : undefined;
  return {
    saved,
    save: (next?: Saved) =>
      updateInstallFile(installFile(deps), { [id]: next }),
  };
}

/** `text` without our hooks, checked to be the user's config and no other. */
function without(
  text: string,
  config: string,
  commands: Set<string>,
  appended: string | undefined,
): string {
  const next =
    appended && text.endsWith(appended)
      ? text.slice(0, -appended.length)
      : strip(text, commands);
  const doc = toml(text, config);
  const expected = withHooks(
    doc,
    hooksOf(doc).filter((h) => !commands.has(commandOf(h) ?? "")),
  );
  if (!isDeepStrictEqual(toml(next, config), expected))
    throw new Error(
      `${config} has hooks that cannot be edited safely. Left it untouched.`,
    );
  return next;
}

export function installKimiHooks(deps: Deps): void {
  const at = location(deps);
  const { config, rootDir } = at;
  const command = kimiHookCommand(deps);
  const text = read(at);
  const { saved, save } = receipt(deps, config);
  const commands = new Set(
    saved ? [command, saved.command] : ([command] as string[]),
  );
  const doc = toml(text ?? "", config);
  const mine = hooksOf(doc).filter((h) => commands.has(commandOf(h) ?? ""));
  if (isDeepStrictEqual(mine, ours(command))) return;

  const base = without(text ?? "", config, commands, saved?.appended);
  const block = [
    `${COMMENT}\n`,
    ours(command)
      .map(
        (h) =>
          `[[hooks]]\nevent = ${JSON.stringify(h.event)}\ncommand = ${JSON.stringify(h.command)}\ntimeout = ${h.timeout}\n`,
      )
      .join("\n"),
  ].join("");
  const gap = !base ? "" : base.endsWith("\n") ? "\n" : "\n\n";
  const next = `${base}${gap}${block}`;
  const before = toml(base, config);
  let after: Table | undefined;
  try {
    after = toml(next, config);
  } catch {}
  if (
    !after ||
    !isDeepStrictEqual(
      after,
      withHooks(before, [...hooksOf(before), ...ours(command)]),
    )
  )
    throw new Error(
      `${config} writes hooks in a form that cannot be extended. Left it untouched.`,
    );
  mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
  writeRegularNoFollow(config, next, { rootDir });
  save({
    command,
    appended: `${gap}${block}`,
    madeFile: text === undefined || saved?.madeFile === true,
  });
}

export function uninstallKimiHooks(deps: Deps): void {
  const at = location(deps);
  const { saved, save } = receipt(deps, at.config);
  if (!at.valid || !saved) return;
  const text = read(at);
  if (text !== undefined) {
    const next = without(
      text,
      at.config,
      new Set([saved.command]),
      saved.appended,
    );
    if (!next.trim() && saved.madeFile) unlinkSync(at.config);
    else if (next !== text)
      writeRegularNoFollow(at.config, next, { rootDir: at.rootDir });
  }
  save();
}

/** Read-only: whether all our hooks are in place, as this install writes them. */
export function kimiHooksState(deps: Deps): "configured" | "missing" {
  try {
    const at = location(deps);
    const { saved } = receipt(deps, at.config);
    const command = deps.busBin ? kimiHookCommand(deps) : saved?.command;
    const hooks = hooksOf(toml(read(at) ?? "", at.config));
    return command &&
      ours(command).every((want) =>
        hooks.some((h) => isDeepStrictEqual(h, want)),
      )
      ? "configured"
      : "missing";
  } catch {
    return "missing";
  }
}

/**
 * Whether the user has a Stop hook of their own. Kimi Code keeps only the first
 * block reason, so ours could be lost: mail then waits for the next prompt.
 * A config that cannot be read counts as one.
 */
export function foreignStopHook(deps: Deps): boolean {
  try {
    const at = location(deps);
    return hooksOf(toml(read(at) ?? "", at.config)).some(
      (h) =>
        isTable(h) && h.event === "Stop" && !commandOf(h)?.endsWith(SUFFIX),
    );
  } catch {
    return true;
  }
}
