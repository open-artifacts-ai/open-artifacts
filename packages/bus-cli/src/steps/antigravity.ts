// Antigravity (agy, S2): the oa-bus agy plugin. A folder of our own under
// agy's global customization root, ~/.gemini/config/plugins/oa-bus, in agy's
// documented layout: plugin.json (the marker agy looks for), its logo, and
// hooks.json at the plugin root. The fixed files are packages/bus-cli/agy-plugin. Its SessionStart hook runs `oa-bus agy-hello`. The oa_bus
// MCP entry stays in ~/.gemini/config/mcp_config.json (S1b). Ownership is a
// marker file in the folder: a folder without it is the user's and never touched.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { busHome, resolveT3CodeHome } from "@oa/bus-adapter-claude-code";
import { parseAgyPluginHome } from "@oa/bus-daemon";

/** The plugin's folder name, which agy also keys its on/off switch by. */
export const AGY_PLUGIN_NAME = "oa-bus";
/** Written by install, read by uninstall and doctor: the folder is ours when this is there. */
export const AGY_PLUGIN_MARKER = ".oa-bus-managed";
/** The hook's name in hooks.json. */
export const AGY_HOOK_NAME = "oa-bus";
/** Seconds agy gives the hook (it waits for it before the first turn). */
export const AGY_HOOK_TIMEOUT_S = 15;

const MARKER_TEXT =
  "Made by oa-bus install. oa-bus uninstall removes this folder.\n";

export const agyPluginDir = (home: string) =>
  join(home, ".gemini", "config", "plugins", AGY_PLUGIN_NAME);

/** One POSIX shell word: agy runs a hook's command with `sh -c`. */
const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The hook command: this bus's argv plus `agy-hello`, pinned to the bus home
 * it was installed for (`busHome`, absolute), default or moved. The pin is
 * always written: an agy process started with some other OA_BUS_HOME would
 * otherwise send its join there, while the home that lists agy at launch is
 * the one this file names (agy S2b). agy runs it with `sh -c`, so `$PPID` is
 * the agy process. SessionStart fires for a new conversation only;
 * PreInvocation (before each model call) also covers a resumed one
 * (`agy --conversation`, `-c`). So that a call costs no Node start, the shell
 * says `{}` itself when the conversation agy names in the hook's env is
 * already one recorded for this agy process (a file per conversation, #3593,
 * so conversations alternating on one process each hit it; the shell then
 * copies that record over `<pid>.json`, the one shown last, which the
 * watcher and the MCP server read) AND the watcher its watch
 * file names still runs AND that file's agy start time is the record's (a
 * reused pid's old records never match its new process) (agy S3). A watcher that died, even by SIGKILL, so
 * sends the next call to Node, which asks the session to start it again;
 * Node also checks the watcher's start time, which the shell can't.
 */
export function agyHookCommand(busBin: string[], busHome: string): string {
  const argv = [...busBin, "agy-hello"].map(sh).join(" ");
  return (
    `export OA_BUS_HOME=${sh(busHome)}; ` +
    `d="$OA_BUS_HOME/antigravity"; f="$d/$PPID.conv.$ANTIGRAVITY_CONVERSATION_ID.json"; ` +
    `if [ -n "$ANTIGRAVITY_CONVERSATION_ID" ] && ` +
    `[ "\${#ANTIGRAVITY_CONVERSATION_ID}" -le 128 ] && ` +
    `case "$ANTIGRAVITY_CONVERSATION_ID" in *[!abcdefghijklmnopqrstuvwxyz0123456789_-]*) false;; *) true;; esac && ` +
    `grep -qF "\\"conversationId\\":\\"$ANTIGRAVITY_CONVERSATION_ID\\"" "$f" 2>/dev/null && ` +
    `w="$d/$PPID.watch.json" && ` +
    `p=$(sed -n 's/^{"pid":\\([0-9][0-9]*\\),.*/\\1/p' "$w" 2>/dev/null) && ` +
    `[ -n "$p" ] && kill -0 "$p" 2>/dev/null && ` +
    `s=$(sed -n 's/.*"agyStart":"\\([^"]*\\)".*/\\1/p' "$w" 2>/dev/null) && ` +
    `c=$(sed -n 's/.*"procStart":"\\([^"]*\\)".*/\\1/p' "$f" 2>/dev/null) && ` +
    `[ -n "$s" ] && [ "$s" = "$c" ] && ` +
    `{ cmp -s "$f" "$d/$PPID.json" 2>/dev/null || ` +
    `{ cp "$f" "$d/$PPID.json.$$.tmp" 2>/dev/null && mv "$d/$PPID.json.$$.tmp" "$d/$PPID.json"; }; }; ` +
    `then echo '{}'; else exec ${argv}; fi`
  );
}

/**
 * The plugin's fixed files the installer ships: the CLI bundle's
 * assets/agy-plugin (next to dist/), else packages/bus-cli/agy-plugin.
 */
export const AGY_PLUGIN_ASSETS: string = (() => {
  const packaged = fileURLToPath(
    new URL("../assets/agy-plugin", import.meta.url),
  );
  if (existsSync(packaged)) return packaged;
  return fileURLToPath(new URL("../../agy-plugin", import.meta.url));
})();
/** The shipped files, by their path in the plugin folder. */
const SHIPPED = ["plugin.json", "logo.svg"];
/** agy S3: the watcher's command line, which the hook tells the session to run. */
export const AGY_WATCH_FILE = "watch-command.txt";

/** One shell word, quoted only when it has to be. */
const word = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : sh(s));

/**
 * agy S3: the one fixed command line that starts the watcher. The session
 * runs it as a background command outside agy's sandbox; it has nothing in
 * it from a message, a peer or the session.
 */
export function agyWatchCommand(busBin: string[], movedHome?: string): string {
  const argv = [...busBin, "agy-watch"];
  if (movedHome !== undefined) argv.push("--home", movedHome);
  return argv.map(word).join(" ");
}

/** The plugin's files, as install writes them: the shipped ones and hooks.json. */
export function agyPluginFiles(
  busBin: string[],
  busHome: string,
  assets: string = AGY_PLUGIN_ASSETS,
): Record<string, string> {
  const handler = {
    type: "command",
    command: agyHookCommand(busBin, busHome),
    timeout: AGY_HOOK_TIMEOUT_S,
  };
  const hooks = {
    [AGY_HOOK_NAME]: {
      SessionStart: [handler],
      PreInvocation: [handler],
    },
  };
  return {
    ...Object.fromEntries(
      SHIPPED.map((f) => [f, readFileSync(join(assets, f), "utf8")]),
    ),
    "hooks.json": `${JSON.stringify(hooks, null, 2)}\n`,
    [AGY_WATCH_FILE]: `${agyWatchCommand(busBin, busHome)}\n`,
  };
}

const isDir = (p: string) => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};
const present = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const readOr = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
};

/** Atomic: a temp file in the folder, then a rename. Never through a symlink. */
function put(dir: string, name: string, text: string) {
  const dest = join(dir, name);
  mkdirSync(dirname(dest), { recursive: true });
  try {
    if (lstatSync(dest).isSymbolicLink())
      throw new Error(`${dest} is a symlink; left it untouched`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const tmp = `${dest}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o644, flag: "wx" });
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * `absent`: no folder. `foreign`: a folder that is not ours. `current`: ours,
 * with these files. `stale`: ours, with other files (another bus, an older one).
 */
export type AgyPluginState = "absent" | "foreign" | "current" | "stale";

export function agyPluginState(
  home: string,
  files: Record<string, string> | undefined,
): AgyPluginState {
  const dir = agyPluginDir(home);
  if (!present(dir)) return "absent";
  if (!isDir(dir) || !present(join(dir, AGY_PLUGIN_MARKER))) return "foreign";
  if (files === undefined) {
    // The bus's argv unknown: check that the hook runs `agy-hello`, pinned to
    // a home (agy S2b), and no longer carries the removed PreToolUse hook (#3393).
    const raw = readOr(join(dir, "hooks.json")) ?? "";
    if (!parseAgyPluginHome(raw)?.pinned) return "stale";
    try {
      const doc = JSON.parse(raw) as Record<string, Record<string, unknown>>;
      if (doc?.[AGY_HOOK_NAME]?.PreToolUse !== undefined) return "stale";
    } catch {
      return "stale";
    }
    return "current";
  }
  return Object.entries(files).every(
    ([name, text]) => readOr(join(dir, name)) === text,
  )
    ? "current"
    : "stale";
}

/** Writes the plugin; true when a file changed. Throws for a folder not ours. */
export function installAgyPlugin(
  home: string,
  files: Record<string, string>,
): boolean {
  const dir = agyPluginDir(home);
  const state = agyPluginState(home, files);
  if (state === "foreign")
    throw new Error(`${dir} is not oa-bus's; left it untouched`);
  if (state === "current") return false;
  mkdirSync(dir, { recursive: true });
  // The marker first: a half-written folder is still ours to finish or remove.
  if (!present(join(dir, AGY_PLUGIN_MARKER)))
    put(dir, AGY_PLUGIN_MARKER, MARKER_TEXT);
  for (const [name, text] of Object.entries(files))
    if (readOr(join(dir, name)) !== text) put(dir, name, text);
  return true;
}

/**
 * Removes our files and the marker, then the folder once it is empty. A
 * folder without the marker is not ours: false, nothing touched. When
 * `ownerBusHome` is given (#3201), also checks `parseAgyPluginHome(hooks.json)`
 * so uninstalling one bus home never removes the global plugin owned by another.
 */
export function uninstallAgyPlugin(
  home: string,
  ownerBusHome?: string,
): boolean {
  const dir = agyPluginDir(home);
  const state = agyPluginState(home, undefined);
  if (state === "absent" || state === "foreign") return false;
  if (ownerBusHome !== undefined) {
    const raw = readOr(join(dir, "hooks.json"));
    const route = raw !== undefined ? parseAgyPluginHome(raw) : null;
    if (!route || route.home !== busHome({ OA_BUS_HOME: ownerBusHome })) {
      return false;
    }
  }
  for (const name of [...SHIPPED, "hooks.json", AGY_WATCH_FILE])
    rmSync(join(dir, name), { force: true });
  rmSync(join(dir, AGY_PLUGIN_MARKER), { force: true });
  try {
    rmdirSync(dir);
  } catch {} // the user's own files in it stay, and so does the folder
  return true;
}

/**
 * Read-only, for doctor: the plugin folder is someone else's (install skips
 * it), or agy has it switched off in its config.json (`agy plugin disable`).
 */
export function agyPluginProblem(
  home: string,
): { dir: string; problem: "foreign" | "off" } | undefined {
  const dir = agyPluginDir(home);
  const state = agyPluginState(home, undefined);
  if (state === "foreign") return { dir, problem: "foreign" };
  if (state === "absent") return undefined;
  const text = readOr(join(home, ".gemini", "config", "config.json"));
  if (text === undefined) return undefined;
  try {
    const doc = JSON.parse(text.replace(/^﻿/, "")) as {
      plugins?: Record<string, { enabled?: unknown }>;
    };
    return doc.plugins?.[AGY_PLUGIN_NAME]?.enabled === false
      ? { dir, problem: "off" }
      : undefined;
  } catch {
    return undefined;
  }
}

export type TrustOptions = {
  /** Expected owner UID on POSIX (defaults to `process.getuid?.()`). */
  uid?: number;
  /** Trusted root directory whose full segment chain down to the target must be verified. */
  rootDir?: string;
  /**
   * Permit group-writable (e.g. Linux UPG `umask 0002` `0o775`) on the root
   * directory itself while still rejecting world-writable (`0o002`), symlinks,
   * foreign ownership, and group/world-writable descendant directories/files.
   */
  allowRootGroupWrite?: boolean;
  /**
   * Permit group-writable (`0o775`) on verified directory segments while still
   * rejecting world-writable (`0o002`), symlinks, and foreign ownership.
   */
  allowGroupWrite?: boolean;
};

export type T3AgyProvider =
  | {
      providerDir: string;
      configDir: string;
      mcpFile: string;
      status: "present" | "missing-config";
    }
  | {
      providerDir: string;
      configDir: string;
      mcpFile: string;
      status: "untrusted";
      reason: string;
    };

function resolvedUid(uid?: number): number | undefined {
  if (process.platform === "win32") return undefined;
  return uid ?? process.getuid?.();
}

function isTrustedDirStat(st: Stats, expectedUid: number | undefined): boolean {
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  if (expectedUid !== undefined) {
    if (st.uid !== expectedUid) return false;
    if ((st.mode & 0o022) !== 0) return false;
  }
  return true;
}

function isTrustedFileStat(
  st: Stats,
  expectedUid: number | undefined,
): boolean {
  if (st.isSymbolicLink() || !st.isFile()) return false;
  if (expectedUid !== undefined) {
    if (st.uid !== expectedUid) return false;
    if ((st.mode & 0o022) !== 0) return false;
  }
  return true;
}

export type GroupTrustOpts = {
  /** Override current process primary GID (for unit testing). */
  expectedGid?: number;
  /** Override `/etc/group` contents (for unit testing). */
  groupText?: string;
  /** Override `/etc/passwd` contents (for unit testing). */
  passwdText?: string;
};

/**
 * Returns `true` on POSIX ONLY when `gid` matches the process primary GID
 * AND `/etc/passwd` + `/etc/group` confirm it is a private primary group
 * (no other UID shares `gid` as its primary GID, and no other user is listed
 * in `gid`'s member list in `/etc/group`). Fails closed if unreadable,
 * missing, or shared.
 */
export function isPrivatePrimaryGroup(
  gid: number,
  expectedUid: number,
  opts?: GroupTrustOpts,
): boolean {
  if (process.platform === "win32") return true;
  const myGid = opts?.expectedGid ?? process.getgid?.();
  if (myGid === undefined || gid !== myGid) return false;
  let passwdText: string;
  let groupText: string;
  try {
    passwdText = opts?.passwdText ?? readFileSync("/etc/passwd", "utf8");
    groupText = opts?.groupText ?? readFileSync("/etc/group", "utf8");
  } catch {
    return false;
  }
  let currentUser: string | undefined;
  let userPrimaryGidMatches = false;
  for (const rawLine of passwdText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const fields = line.split(":");
    if (fields.length < 4) continue;
    const name = fields[0]?.trim();
    const uid = Number(fields[2]);
    const pgid = Number(fields[3]);
    if (!name || !Number.isInteger(uid) || !Number.isInteger(pgid)) continue;
    if (uid === expectedUid) {
      if (currentUser !== undefined && currentUser !== name) {
        return false;
      }
      currentUser = name;
      if (pgid === gid) userPrimaryGidMatches = true;
    } else if (pgid === gid) {
      return false;
    }
  }
  if (!currentUser || !userPrimaryGidMatches) return false;

  let foundGroup = false;
  for (const rawLine of groupText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const fields = line.split(":");
    if (fields.length < 4) continue;
    const ggid = Number(fields[2]);
    if (!Number.isInteger(ggid) || ggid !== gid) continue;
    foundGroup = true;
    const members = (fields[3] ?? "")
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    for (const member of members) {
      if (member !== currentUser) return false;
    }
  }
  return foundGroup;
}

export function assertTrustedDir(
  dirPath: string,
  expectedUid: number | undefined,
  opts?: { allowGroupWrite?: boolean } & GroupTrustOpts,
): Stats {
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(
      `${dirPath} is a symlink or not a directory; left it untouched`,
    );
  }
  if (expectedUid !== undefined) {
    if (st.uid !== expectedUid) {
      throw new Error(
        `${dirPath} is not owned by the current user; left it untouched`,
      );
    }
    if ((st.mode & 0o002) !== 0) {
      throw new Error(
        opts?.allowGroupWrite
          ? `${dirPath} is world-writable; left it untouched`
          : `${dirPath} is group- or world-writable; left it untouched`,
      );
    }
    if ((st.mode & 0o020) !== 0) {
      if (
        !opts?.allowGroupWrite ||
        !isPrivatePrimaryGroup(st.gid, expectedUid, opts)
      ) {
        throw new Error(
          `${dirPath} is group- or world-writable; left it untouched`,
        );
      }
    }
  }
  return st;
}

export function assertTrustedFile(
  filePath: string,
  st: Stats,
  expectedUid: number | undefined,
): void {
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(
      `${filePath} is a symlink or not a regular file; left it untouched`,
    );
  }
  if (expectedUid !== undefined) {
    if (st.uid !== expectedUid) {
      throw new Error(
        `${filePath} is not owned by the current user; left it untouched`,
      );
    }
    if ((st.mode & 0o022) !== 0) {
      throw new Error(
        `${filePath} is group- or world-writable; left it untouched`,
      );
    }
  }
}

/**
 * Validates EVERY directory segment from `rootDir` down to `targetDir`:
 * non-symlink, directory, owned by current UID on POSIX, and safe permissions
 * (strict `(mode & 0o022) === 0` by default; `allowRootGroupWrite` permits
 * `0o775` only on `rootDir` itself for Linux `umask 0002` parent homes while
 * keeping descendant segments strict; `allowGroupWrite` permits `0o775` on
 * user-managed standalone config ancestors while still rejecting `0o002`).
 * Returns `lstatSync(targetDir)`.
 */
export function verifyTrustedDirChain(
  rootDir: string,
  targetDir: string,
  uid?: number,
  opts?: {
    allowRootGroupWrite?: boolean;
    allowGroupWrite?: boolean;
  } & GroupTrustOpts,
): Stats {
  const expectedUid = resolvedUid(uid);
  const root = resolve(rootDir);
  const target = resolve(targetDir);
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(
      `${target} is outside trusted root ${root}; left it untouched`,
    );
  }
  const groupOpts: GroupTrustOpts = {
    ...(opts?.expectedGid !== undefined
      ? { expectedGid: opts.expectedGid }
      : {}),
    ...(opts?.groupText !== undefined ? { groupText: opts.groupText } : {}),
    ...(opts?.passwdText !== undefined ? { passwdText: opts.passwdText } : {}),
  };
  const rootOpts = {
    ...groupOpts,
    allowGroupWrite: Boolean(
      opts?.allowGroupWrite || opts?.allowRootGroupWrite,
    ),
  };
  const childOpts = {
    ...groupOpts,
    allowGroupWrite: Boolean(opts?.allowGroupWrite),
  };
  let cur = root;
  let lastStat = assertTrustedDir(cur, expectedUid, rootOpts);
  if (rel !== "") {
    for (const segment of rel.split(sep)) {
      if (!segment || segment === ".") continue;
      cur = join(cur, segment);
      lastStat = assertTrustedDir(cur, expectedUid, childOpts);
    }
  }
  return lastStat;
}

function describeUntrustedDir(
  dirPath: string,
  st: Stats,
  expectedUid: number | undefined,
): string {
  if (st.isSymbolicLink()) return `${dirPath} is a symlink`;
  if (!st.isDirectory()) return `${dirPath} is not a directory`;
  if (expectedUid !== undefined) {
    if (st.uid !== expectedUid) {
      return `${dirPath} is not owned by the current user`;
    }
    if ((st.mode & 0o022) !== 0) {
      return `${dirPath} is group- or world-writable`;
    }
  }
  return `${dirPath} is untrusted`;
}

function describeUntrustedFile(
  filePath: string,
  st: Stats,
  expectedUid: number | undefined,
): string {
  if (st.isSymbolicLink()) return `${filePath} is a symlink`;
  if (!st.isFile()) return `${filePath} is not a regular file`;
  if (expectedUid !== undefined) {
    if (st.uid !== expectedUid) {
      return `${filePath} is not owned by the current user`;
    }
    if ((st.mode & 0o022) !== 0) {
      return `${filePath} is group- or world-writable`;
    }
  }
  return `${filePath} is untrusted`;
}

/**
 * Discovers T3 Code Antigravity provider directories at
 * `<T3CODE_HOME>/userdata/providers/antigravity/<hash>`.
 * Validates EVERY directory segment from `T3CODE_HOME` down through
 * `userdata/providers/antigravity/<hash>/config` and `mcp_config.json`:
 * non-symlink, directory/regular file, owned by current UID on POSIX, and
 * not group/world-writable (`(mode & 0o022) === 0`).
 *
 * Includes trusted provider directories whose `config` or
 * `config/mcp_config.json` is missing (`status: "missing-config"`) as well as
 * untrusted/unsafe-permissions providers (`status: "untrusted"`) so doctor
 * reports them explicitly instead of silently discarding them and producing a
 * false green. `discoverT3AgyMcpConfigs` filters strictly to `status: "present"`.
 */
export function discoverT3AgyProviders(
  home: string,
  env: Record<string, string | undefined> = {},
  opts?: { uid?: number },
): T3AgyProvider[] {
  const expectedUid = resolvedUid(opts?.uid);
  const t3Home = resolveT3CodeHome(env, home);
  const agyDir = join(t3Home, "userdata", "providers", "antigravity");
  const chain = [
    t3Home,
    join(t3Home, "userdata"),
    join(t3Home, "userdata", "providers"),
    agyDir,
  ];
  const explicitT3Home = Boolean(env.T3CODE_HOME?.trim());
  let untrustedRootReason: string | undefined;
  for (const seg of chain) {
    let st: Stats;
    try {
      st = lstatSync(seg);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return [];
      if (code === "ENOTDIR") {
        if (explicitT3Home || seg !== t3Home) {
          untrustedRootReason ??= `${seg} is not a directory (${code})`;
          break;
        }
        return [];
      }
      untrustedRootReason ??= `${seg} cannot be accessed (${code ?? String(e)})`;
      break;
    }
    if (st.isSymbolicLink()) {
      untrustedRootReason ??= describeUntrustedDir(seg, st, expectedUid);
      break;
    }
    if (!st.isDirectory()) {
      if (explicitT3Home || seg !== t3Home) {
        untrustedRootReason ??= describeUntrustedDir(seg, st, expectedUid);
        break;
      }
      return [];
    }
    if (!isTrustedDirStat(st, expectedUid)) {
      untrustedRootReason ??= describeUntrustedDir(seg, st, expectedUid);
    }
  }
  if (untrustedRootReason !== undefined) {
    return [
      {
        providerDir: agyDir,
        configDir: agyDir,
        mcpFile: agyDir,
        status: "untrusted",
        reason: untrustedRootReason,
      },
    ];
  }
  let entries: string[];
  try {
    entries = readdirSync(agyDir).sort();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    return [
      {
        providerDir: agyDir,
        configDir: agyDir,
        mcpFile: agyDir,
        status: "untrusted",
        reason: `${agyDir} cannot be read (${code ?? String(e)})`,
      },
    ];
  }
  const found: T3AgyProvider[] = [];
  for (const entry of entries) {
    if (
      !entry ||
      entry === "." ||
      entry === ".." ||
      entry.includes("/") ||
      entry.includes("\\")
    ) {
      continue;
    }
    const providerDir = join(agyDir, entry);
    const configDir = join(providerDir, "config");
    const mcpFile = join(configDir, "mcp_config.json");
    let providerStat: Stats;
    try {
      providerStat = lstatSync(providerDir);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      found.push({
        providerDir,
        configDir,
        mcpFile,
        status: "untrusted",
        reason: `${providerDir} cannot be accessed (${code ?? String(e)})`,
      });
      continue;
    }
    if (!providerStat.isSymbolicLink() && !providerStat.isDirectory()) {
      if (entry.startsWith(".")) continue;
      found.push({
        providerDir,
        configDir,
        mcpFile,
        status: "untrusted",
        reason: describeUntrustedDir(providerDir, providerStat, expectedUid),
      });
      continue;
    }
    if (!isTrustedDirStat(providerStat, expectedUid)) {
      found.push({
        providerDir,
        configDir,
        mcpFile,
        status: "untrusted",
        reason: describeUntrustedDir(providerDir, providerStat, expectedUid),
      });
      continue;
    }

    let configStat: Stats;
    try {
      configStat = lstatSync(configDir);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        found.push({
          providerDir,
          configDir,
          mcpFile,
          status: "missing-config",
        });
      } else {
        found.push({
          providerDir,
          configDir,
          mcpFile,
          status: "untrusted",
          reason: `${configDir} cannot be accessed (${code ?? String(e)})`,
        });
      }
      continue;
    }
    if (!isTrustedDirStat(configStat, expectedUid)) {
      found.push({
        providerDir,
        configDir,
        mcpFile,
        status: "untrusted",
        reason: describeUntrustedDir(configDir, configStat, expectedUid),
      });
      continue;
    }

    let mcpStat: Stats;
    try {
      mcpStat = lstatSync(mcpFile);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        found.push({
          providerDir,
          configDir,
          mcpFile,
          status: "missing-config",
        });
      } else {
        found.push({
          providerDir,
          configDir,
          mcpFile,
          status: "untrusted",
          reason: `${mcpFile} cannot be accessed (${code ?? String(e)})`,
        });
      }
      continue;
    }
    if (!isTrustedFileStat(mcpStat, expectedUid)) {
      found.push({
        providerDir,
        configDir,
        mcpFile,
        status: "untrusted",
        reason: describeUntrustedFile(mcpFile, mcpStat, expectedUid),
      });
      continue;
    }

    found.push({
      providerDir,
      configDir,
      mcpFile,
      status: "present",
    });
  }
  return found;
}

/**
 * Discovers trusted isolated T3 Code Antigravity provider `mcp_config.json` files at
 * `<T3CODE_HOME>/userdata/providers/antigravity/*\/config/mcp_config.json`.
 */
export function discoverT3AgyMcpConfigs(
  home: string,
  env: Record<string, string | undefined> = {},
  opts?: { uid?: number },
): string[] {
  return discoverT3AgyProviders(home, env, opts)
    .filter((p) => p.status === "present")
    .map((p) => p.mcpFile);
}

/**
 * Reads a regular file without blocking on FIFOs (`O_RDONLY | O_NONBLOCK`,
 * plus `O_NOFOLLOW` when `noFollow` is true) and verifies `fstatSync(fd).isFile()`.
 */
export function readRegularFileNonBlocking(
  filePath: string,
  opts?: { noFollow?: boolean },
): string {
  if (opts?.noFollow && lstatSync(filePath).isSymbolicLink()) {
    throw Object.assign(
      new Error(`${filePath} is a symlink; left it untouched`),
      { code: "ELOOP" },
    );
  }
  const fd = openSync(
    filePath,
    constants.O_RDONLY |
      (constants.O_NONBLOCK ?? 0) |
      (opts?.noFollow ? (constants.O_NOFOLLOW ?? 0) : 0),
  );
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`${filePath} is not a regular file; left it untouched`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads a regular file without following symlinks or blocking on FIFOs
 * (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`), validating directory trust chain,
 * `fstatSync(fd).isFile()`, POSIX owner UID, and `(mode & 0o022) === 0`.
 */
export function readRegularNoFollow(
  filePath: string,
  opts?: TrustOptions,
): string {
  const expectedUid = resolvedUid(opts?.uid);
  const dir = dirname(filePath);
  const dirOpts =
    opts?.allowRootGroupWrite || opts?.allowGroupWrite
      ? {
          allowRootGroupWrite: opts?.allowRootGroupWrite,
          allowGroupWrite: opts?.allowGroupWrite,
        }
      : undefined;
  if (opts?.rootDir !== undefined) {
    verifyTrustedDirChain(opts.rootDir, dir, opts.uid, dirOpts);
  } else {
    assertTrustedDir(dir, expectedUid, {
      allowGroupWrite: opts?.allowGroupWrite || opts?.allowRootGroupWrite,
    });
  }
  const fd = openSync(
    filePath,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const st = fstatSync(fd);
    assertTrustedFile(filePath, st, expectedUid);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Atomically writes a regular file without following symlinks on any verified
 * ancestor or leaf. Opens the temp file with `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`,
 * applies `fchmodSync(fd, 0o600)`, and re-verifies the directory chain plus
 * parent `dev/ino` right before `renameSync`.
 */
export function writeRegularNoFollow(
  filePath: string,
  text: string,
  opts?: TrustOptions,
): void {
  const expectedUid = resolvedUid(opts?.uid);
  const dir = dirname(filePath);
  const dirOpts =
    opts?.allowRootGroupWrite || opts?.allowGroupWrite
      ? {
          allowRootGroupWrite: opts?.allowRootGroupWrite,
          allowGroupWrite: opts?.allowGroupWrite,
        }
      : undefined;
  const verifiedDirStat =
    opts?.rootDir !== undefined
      ? verifyTrustedDirChain(opts.rootDir, dir, opts.uid, dirOpts)
      : assertTrustedDir(dir, expectedUid, {
          allowGroupWrite: opts?.allowGroupWrite || opts?.allowRootGroupWrite,
        });
  try {
    assertTrustedFile(filePath, lstatSync(filePath), expectedUid);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const tmp = join(
    dir,
    `.${basename(filePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  let fd = -1;
  let created = false;
  try {
    fd = openSync(
      tmp,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    created = true;
    if (process.platform !== "win32") {
      fchmodSync(fd, 0o600);
    }
    writeFileSync(fd, text, "utf8");
    closeSync(fd);
    fd = -1;

    const recheckDirStat =
      opts?.rootDir !== undefined
        ? verifyTrustedDirChain(opts.rootDir, dir, opts.uid, dirOpts)
        : assertTrustedDir(dir, expectedUid, {
            allowGroupWrite: opts?.allowGroupWrite || opts?.allowRootGroupWrite,
          });
    if (
      recheckDirStat.dev !== verifiedDirStat.dev ||
      recheckDirStat.ino !== verifiedDirStat.ino
    ) {
      throw new Error(
        `${dir} changed during write; left ${filePath} untouched`,
      );
    }
    try {
      assertTrustedFile(filePath, lstatSync(filePath), expectedUid);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    renameSync(tmp, filePath);
    created = false;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {}
    }
    if (created) {
      try {
        const curDir = lstatSync(dir);
        if (
          !curDir.isSymbolicLink() &&
          curDir.dev === verifiedDirStat.dev &&
          curDir.ino === verifiedDirStat.ino
        ) {
          rmSync(tmp, { force: true });
        }
      } catch {}
    }
  }
}
