// #3363: Claude Code permission-wait hooks in ~/.claude/settings.json.
// Installs our `oa-bus waiting-hook` command on PermissionRequest,
// Notification (permission_prompt), and the activity/clear events
// (PostToolUse, PostToolUseFailure, UserPromptSubmit, Stop).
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

export const CLAUDE_WAITING_HOOK_EVENTS = [
  { event: "PermissionRequest", matcher: "" },
  { event: "Notification", matcher: "permission_prompt" },
  { event: "PostToolUse", matcher: "" },
  { event: "PostToolUseFailure", matcher: "" },
  { event: "UserPromptSubmit", matcher: "" },
  { event: "Stop", matcher: "" },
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
): string {
  const moved =
    home !== undefined &&
    busHome !== undefined &&
    resolve(busHome) !== join(home, ".oa-bus")
      ? ["--home", resolve(busHome)]
      : [];
  return [...busBin, ...moved, "waiting-hook"].map(shellQuote).join(" ");
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

type HookItem = Record<string, unknown>;
type HookGroup = Record<string, unknown> & { hooks?: unknown[] };

function stripExactCommands(
  groups: unknown[],
  owned: ReadonlySet<string>,
): HookGroup[] {
  const out: HookGroup[] = [];
  for (const g of groups) {
    if (!isRecord(g) || !Array.isArray(g.hooks)) {
      if (isRecord(g)) out.push(g as HookGroup);
      continue;
    }
    const kept = g.hooks.filter(
      (h) =>
        !(isRecord(h) && typeof h.command === "string" && owned.has(h.command)),
    );
    if (kept.length > 0) out.push({ ...g, hooks: kept });
  }
  return out;
}

function readSettings(
  path: string,
):
  | { ok: true; doc: Record<string, unknown>; existed: boolean }
  | { ok: false } {
  if (isLink(path) || isLink(dirname(path))) return { ok: false };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { ok: true, doc: {}, existed: false };
    return { ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return { ok: false };
    return { ok: true, doc: parsed, existed: true };
  } catch {
    return { ok: false };
  }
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
}): { changed: boolean; skipped?: string } {
  const path = claudeSettingsFile(opts);
  const read = readSettings(path);
  if (!read.ok)
    return {
      changed: false,
      skipped: `Left ${path} alone (symlink or invalid JSON).`,
    };
  const cmd = claudeWaitingHookCommand(opts.busBin, opts.home, opts.busHome);
  const prev = readRecord(opts.busHome)?.command;
  const owned = new Set<string>([cmd, ...(prev ? [prev] : [])]);
  const existingHooks = read.doc.hooks;
  if (existingHooks !== undefined && !isRecord(existingHooks))
    return {
      changed: false,
      skipped: `Left ${path} alone: hooks has an unexpected shape.`,
    };

  const hooks: Record<string, unknown> = { ...(existingHooks ?? {}) };
  for (const { event, matcher } of CLAUDE_WAITING_HOOK_EVENTS) {
    const cur = hooks[event];
    if (cur !== undefined && !Array.isArray(cur)) continue;
    const base = stripExactCommands(Array.isArray(cur) ? cur : [], owned);
    const ours: HookGroup = {
      matcher,
      hooks: [{ type: "command", command: cmd } satisfies HookItem],
    };
    hooks[event] = [...base, ours];
  }
  const next = `${JSON.stringify({ ...read.doc, hooks }, null, 2)}\n`;
  let changed = true;
  if (read.existed) {
    try {
      if (readFileSync(path, "utf8") === next) changed = false;
    } catch {}
  }
  if (changed) writeAtomic(path, next);
  if (prev !== cmd) writeRecord(opts.busHome, { command: cmd });
  return { changed };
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
    if (!Array.isArray(cur)) continue;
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
