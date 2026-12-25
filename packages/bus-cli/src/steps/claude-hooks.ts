// #3363, #5704: Claude Code permission-wait hooks in ~/.claude/settings.json.
// Installs our `oa-bus waiting-hook` command on PermissionRequest,
// Notification (permission_prompt), and the activity/clear events
// (PostToolUse, PostToolUseFailure, UserPromptSubmit, Stop) — the clear events
// run with `"async": true` so tool calls never wait on them and closing or
// interrupting a session cannot surface a false hook error.
//
// Ownership: the exact command string we wrote is recorded in
// `<busHome>/install.json` under `claudeWaitingHooks: { command }`.
// Reinstall replaces only that exact recorded command (or the exact command
// being written), and uninstall removes only that exact recorded command — if
// we never recorded one, uninstall touches nothing. Every foreign hook (even
// one whose command mentions `waiting-hook` or `dist/index.js`) is preserved.
// Symlinks and unparseable JSON files are left untouched.

import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { claudeSettingsFile } from "./output-style.ts";
import { writeAtomic } from "./skill.ts";
import { readInstallFile, updateInstallFile } from "./step.ts";
import { windowsCommand } from "./windows-command.ts";

export const CLAUDE_WAITING_HOOK_EVENTS = [
  { event: "PermissionRequest", matcher: "", async: false },
  {
    event: "Notification",
    matcher: "permission_prompt|idle_prompt",
    async: false,
    // #4179 added idle_prompt: an install from before it still covers waits.
    also: "permission_prompt",
  },
  { event: "PostToolUse", matcher: "", async: true },
  { event: "PostToolUseFailure", matcher: "", async: true },
  { event: "UserPromptSubmit", matcher: "", async: true },
  { event: "Stop", matcher: "", async: true },
] as const;

type HookRecord = { command?: string };

const readRecord = (busHome: string | undefined): HookRecord | undefined => {
  if (!busHome) return undefined;
  const r = readInstallFile(join(busHome, "install.json")).claudeWaitingHooks;
  return typeof r === "object" && r !== null ? (r as HookRecord) : undefined;
};

const writeRecord = (busHome: string, r: HookRecord | undefined) =>
  updateInstallFile(join(busHome, "install.json"), { claudeWaitingHooks: r });

const shellQuote = (arg: string): string =>
  /^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)
    ? arg
    : `'${arg.replaceAll("'", "'\\''")}'`;

/** Shell command for Claude Code's waiting-hook entries (#3363). */
export function claudeWaitingHookCommand(
  busBin: string[],
  home?: string,
  busHome?: string,
  platform: string = process.platform,
): string {
  const moved =
    home !== undefined &&
    busHome !== undefined &&
    resolve(busHome) !== join(home, ".oa-bus")
      ? ["--home", resolve(busHome)]
      : [];
  if (platform === "win32")
    return windowsCommand([...busBin, ...moved, "waiting-hook"]);
  return [...busBin, ...moved, "waiting-hook"].map(shellQuote).join(" ");
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

type HookGroup = Record<string, unknown> & { hooks: Record<string, unknown>[] };

function validGroups(groups: unknown): groups is HookGroup[] {
  return (
    Array.isArray(groups) &&
    groups.every(
      (g) =>
        isRecord(g) &&
        (g.matcher === undefined || typeof g.matcher === "string") &&
        Array.isArray(g.hooks) &&
        g.hooks.every(isRecord),
    )
  );
}

function stripExactCommands(
  groups: HookGroup[],
  owned: ReadonlySet<string>,
): HookGroup[] {
  return groups.flatMap((group) => {
    const hooks = group.hooks.filter(
      (h) =>
        !(
          h.type === "command" &&
          typeof h.command === "string" &&
          owned.has(h.command)
        ),
    );
    if (hooks.length === group.hooks.length) return [group];
    return hooks.length ? [{ ...group, hooks }] : [];
  });
}

function readSettings(
  path: string,
):
  | { ok: true; doc: Record<string, unknown>; existed: boolean }
  | { ok: false; state: "unsupported" | "unknown" } {
  let text: string;
  try {
    if (lstatSync(dirname(path)).isSymbolicLink() || !lstatSync(path).isFile())
      return { ok: false, state: "unsupported" };
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { ok: true, doc: {}, existed: false };
    return { ok: false, state: "unknown" };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return { ok: false, state: "unknown" };
    return { ok: true, doc: parsed, existed: true };
  } catch {
    return { ok: false, state: "unknown" };
  }
}

type HookCoverage = "registered" | "incomplete" | "unsupported" | "unknown";

const disabled = (doc: Record<string, unknown>) =>
  doc.disableAllHooks === true || doc.allowManagedHooksOnly === true;

// Report registration only. Never return settings, paths, commands or parse errors.
export function claudeWaitingHookCoverage(opts: {
  home: string;
  busHome: string;
  env?: Record<string, string | undefined>;
}): HookCoverage {
  const read = readSettings(claudeSettingsFile(opts));
  if (!read.ok) return read.state;
  const { hooks } = read.doc;
  if (hooks === undefined || disabled(read.doc)) return "incomplete";
  if (!isRecord(hooks)) return "unsupported";
  const command = readRecord(opts.busHome)?.command;
  let complete = true;
  for (const spec of CLAUDE_WAITING_HOOK_EVENTS) {
    const { event, matcher, async: isAsync } = spec;
    const also = "also" in spec ? spec.also : matcher;
    const groups = hooks[event] === undefined ? [] : hooks[event];
    if (!validGroups(groups)) return "unsupported";
    let count = 0;
    for (const group of groups) {
      for (const hook of group.hooks) {
        if (typeof command !== "string" || !command || hook.command !== command)
          continue;
        count++;
        if (
          hook.type !== "command" ||
          ((group.matcher ?? "") !== matcher &&
            (group.matcher ?? "") !== also) ||
          (isAsync ? hook.async !== true : hook.async === true) ||
          group.disabled === true ||
          hook.disabled === true ||
          hook.enabled === false ||
          group.enabled === false
        )
          complete = false;
      }
    }
    if (count !== 1) complete = false;
  }
  return complete ? "registered" : "incomplete";
}

/**
 * Installs or updates our permission-wait hooks in `~/.claude/settings.json`
 * without disturbing any foreign hooks or other settings.
 */
export function installClaudeWaitingHooks(opts: {
  home: string;
  busHome: string;
  env?: Record<string, string | undefined>;
  busBin: string[];
}): { changed: boolean; skipped?: boolean } {
  const path = claudeSettingsFile(opts);
  const read = readSettings(path);
  if (!read.ok || disabled(read.doc)) return { changed: false, skipped: true };
  const cmd = claudeWaitingHookCommand(opts.busBin, opts.home, opts.busHome);
  const prev = readRecord(opts.busHome)?.command;
  const owned = new Set<string>([cmd, ...(prev ? [prev] : [])]);
  const existingHooks = read.doc.hooks;
  if (existingHooks !== undefined && !isRecord(existingHooks))
    return { changed: false, skipped: true };

  let skipped = false;
  let installed = false;
  const hooks: Record<string, unknown> = { ...(existingHooks ?? {}) };
  for (const { event, matcher, async: isAsync } of CLAUDE_WAITING_HOOK_EVENTS) {
    const cur = hooks[event] === undefined ? [] : hooks[event];
    if (!validGroups(cur)) {
      skipped = true;
      continue;
    }
    installed = true;
    const base = stripExactCommands(cur, owned);
    const ours: HookGroup = {
      matcher,
      hooks: [
        {
          type: "command",
          command: cmd,
          ...(isAsync ? { async: true } : {}),
        },
      ],
    };
    hooks[event] = [...base, ours];
  }
  if (!installed) return { changed: false, skipped: true };
  const next = `${JSON.stringify({ ...read.doc, hooks }, null, 2)}\n`;
  let changed = true;
  if (read.existed) {
    try {
      if (readFileSync(path, "utf8") === next) changed = false;
    } catch {}
  }
  if (changed) writeAtomic(path, next);
  if (prev !== cmd) writeRecord(opts.busHome, { command: cmd });
  return { changed, skipped };
}

/**
 * Removes only the exact permission-wait hook command recorded in
 * `<busHome>/install.json`, preserving every other hook and setting.
 * If nothing was recorded, touches nothing.
 */
export function uninstallClaudeWaitingHooks(opts: {
  home: string;
  busHome?: string;
  env?: Record<string, string | undefined>;
}): { changed: boolean } {
  const recorded = readRecord(opts.busHome)?.command;
  if (!recorded) return { changed: false };

  const path = claudeSettingsFile(opts);
  const read = readSettings(path);
  if (!read.ok || !read.existed || !isRecord(read.doc.hooks)) {
    if (opts.busHome) writeRecord(opts.busHome, undefined);
    return { changed: false };
  }

  const owned = new Set<string>([recorded]);
  const hooks: Record<string, unknown> = { ...read.doc.hooks };
  let changed = false;
  for (const { event } of CLAUDE_WAITING_HOOK_EVENTS) {
    const cur = hooks[event];
    if (!validGroups(cur)) continue;
    const nextGroups = stripExactCommands(cur, owned);
    if (JSON.stringify(nextGroups) !== JSON.stringify(cur)) {
      changed = true;
      if (nextGroups.length > 0) hooks[event] = nextGroups;
      else delete hooks[event];
    }
  }
  if (opts.busHome) writeRecord(opts.busHome, undefined);
  if (!changed) return { changed: false };
  const doc: Record<string, unknown> = { ...read.doc };
  if (Object.keys(hooks).length > 0) doc.hooks = hooks;
  else delete doc.hooks;
  writeAtomic(path, `${JSON.stringify(doc, null, 2)}\n`);
  return { changed: true };
}
