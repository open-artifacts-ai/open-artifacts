// `oa-bus` on PATH (#1626). Install writes a small sh script named `oa-bus` in
// a user bin dir that is already on the install process's PATH (~/.local/bin;
// on macOS the first of ~/.local/bin or ~/bin on PATH). No candidate on PATH:
// the shim still goes in ~/.local/bin and we print the line to add; shell
// profiles are never edited.
//
// Ownership: ours is a script carrying SHIM_MARKER, or a symlink pointing into
// the bus home. Anything else named `oa-bus` (a global npm install, the user's
// own script) is left alone. Uninstall removes only ours, and only for the bus
// home the script names. Windows uses a batch file.

import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve, sep, win32 } from "node:path";

export const SHIM_MARKER = "# oa-bus shim: written by oa-bus install";
const HOME_PREFIX = "# oa-bus home: ";
const NAME = "oa-bus";
const LOCAL_HINT = 'export PATH="$HOME/.local/bin:$PATH"';

export type ShimOpts = {
  userHome: string;
  busHome: string;
  /** "linux", "darwin", "win32", or ctx.platform ("linux x64"). */
  platform: string;
  env: { PATH?: string; Path?: string };
};

const isWindows = (platform: string) => platform.startsWith("win32");
const shimName = (o: Pick<ShimOpts, "platform">) =>
  isWindows(o.platform) ? "oa-bus.cmd" : NAME;
const hint = (o: ShimOpts) =>
  isWindows(o.platform)
    ? "Add %USERPROFILE%\\.local\\bin to your user PATH and reopen the terminal."
    : LOCAL_HINT;
const pathKey = (dir: string, platform: string) =>
  isWindows(platform) ? win32.resolve(dir).toLowerCase() : resolve(dir);
const pathDirs = (o: ShimOpts) => {
  const windows = isWindows(o.platform);
  return (o.env.PATH ?? (windows ? o.env.Path : undefined) ?? "")
    .split(windows ? ";" : delimiter)
    .map((d) => (windows ? d.trim().replace(/^"(.*)"$/, "$1") : d))
    .filter(Boolean)
    .map((d) => resolve(d));
};

const candidates = (o: ShimOpts) =>
  o.platform.startsWith("darwin")
    ? [join(o.userHome, ".local", "bin"), join(o.userHome, "bin")]
    : [join(o.userHome, ".local", "bin")];

const shQuote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;

export function shimText(o: {
  argv: string[];
  busHome: string;
  userHome: string;
  platform?: string;
}): string {
  if (isWindows(o.platform ?? "")) {
    const home = win32.isAbsolute(o.busHome) ? o.busHome : resolve(o.busHome);
    const moved =
      win32.resolve(home).toLowerCase() !==
      win32.resolve(o.userHome, ".oa-bus").toLowerCase();
    const batchPath = (s: string) => {
      if (/["\r\n\0]/.test(s)) throw new Error("Invalid batch path");
      return s.replaceAll("%", "%%");
    };
    return [
      "@echo off",
      `rem ${SHIM_MARKER}`,
      `rem ${HOME_PREFIX}${Buffer.from(home).toString("base64url")}`,
      "setlocal DisableDelayedExpansion",
      ...(moved ? [`set "OA_BUS_HOME=${batchPath(home)}"`] : []),
      `${o.argv.map((a) => `"${batchPath(a)}"`).join(" ")} %*`,
      "",
    ].join("\r\n");
  }
  const moved = resolve(o.busHome) !== resolve(o.userHome, ".oa-bus");
  return [
    "#!/bin/sh",
    SHIM_MARKER,
    `${HOME_PREFIX}${resolve(o.busHome)}`,
    ...(moved
      ? [`OA_BUS_HOME=${shQuote(resolve(o.busHome))}`, "export OA_BUS_HOME"]
      : []),
    `exec ${o.argv.map(shQuote).join(" ")} "$@"`,
    "",
  ].join("\n");
}

type Owner = { ours: false } | { ours: true; home: string | undefined };

/** Who owns `file`: undefined when nothing is there. */
function ownerOf(file: string, busHome: string): Owner | undefined {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(file);
  } catch {
    return undefined;
  }
  if (st.isSymbolicLink()) {
    try {
      const to = resolve(dirname(file), readlinkSync(file));
      const home = resolve(busHome);
      return to === home || to.startsWith(`${home}/`)
        ? { ours: true, home }
        : { ours: false };
    } catch {
      return { ours: false };
    }
  }
  if (!st.isFile() || st.size > 4096) return { ours: false };
  try {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    if (lines[1] === `rem ${SHIM_MARKER}`) {
      const prefix = `rem ${HOME_PREFIX}`;
      if (!lines[2]?.startsWith(prefix)) return { ours: false };
      return {
        ours: true,
        home: Buffer.from(lines[2].slice(prefix.length), "base64url").toString(
          "utf8",
        ),
      };
    }
    if (lines[1] !== SHIM_MARKER) return { ours: false };
    const h = lines[2]?.startsWith(HOME_PREFIX)
      ? lines[2].slice(HOME_PREFIX.length)
      : undefined;
    return { ours: true, home: h };
  } catch {
    return { ours: false };
  }
}

export type ShimResult =
  | { kind: "installed"; path: string; onPath: boolean; hint?: string }
  | { kind: "foreign"; path: string }
  /** Ours, but it names another bus home: left as it is. */
  | { kind: "other-home"; path: string; home: string }
  | { kind: "skipped" };

const sameHome = (
  owner: Owner | undefined,
  o: Pick<ShimOpts, "busHome" | "platform">,
) =>
  owner?.ours === true &&
  (owner.home === undefined ||
    pathKey(owner.home, o.platform) === pathKey(o.busHome, o.platform));

/** `exclusive` create: a stale or planted tmp name is unlinked first, so the mode is ours. */
function writeShim(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(tmp, text, { mode: 0o755, flag: "wx" });
    chmodSync(tmp, 0o755);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Writes (or refreshes) our shim; never replaces a file that is not ours, nor
 * our shim of another bus home. Our shim for this home in any other candidate
 * dir is refreshed too, so none keeps a stale argv.
 */
export function installShim(o: ShimOpts & { argv: string[] }): ShimResult {
  const onPath = new Set(pathDirs(o).map((d) => pathKey(d, o.platform)));
  const list = candidates(o);
  const dir =
    list.find((d) => onPath.has(pathKey(d, o.platform))) ?? (list[0] as string);
  const path = join(dir, shimName(o));
  const owner = ownerOf(path, o.busHome);
  if (owner && !owner.ours) return { kind: "foreign", path };
  if (owner?.ours && !sameHome(owner, o))
    return { kind: "other-home", path, home: owner.home as string };
  mkdirSync(dir, { recursive: true });
  const text = shimText(o);
  writeShim(path, text);
  for (const d of list) {
    const other = join(d, shimName(o));
    if (d !== dir && sameHome(ownerOf(other, o.busHome), o))
      writeShim(other, text);
  }
  const on = onPath.has(pathKey(dir, o.platform));
  return {
    kind: "installed",
    path,
    onPath: on,
    ...(on ? {} : { hint: hint(o) }),
  };
}

/** Removes our shim for this bus home from every candidate dir; the path that went, if any. */
export function removeShim(
  o: Omit<ShimOpts, "env"> & { env?: unknown },
): string | undefined {
  let removed: string | undefined;
  for (const dir of candidates({ ...o, env: {} })) {
    const file = join(dir, shimName(o));
    const owner = ownerOf(file, o.busHome);
    if (!sameHome(owner, o)) continue;
    rmSync(file, { force: true });
    removed = file;
  }
  return removed;
}

export type ShimState =
  | { kind: "ours"; path: string }
  | { kind: "other"; path: string }
  | { kind: "off-path"; path: string; hint: string }
  | { kind: "missing" };

const executable = (f: string) => {
  try {
    accessSync(f, constants.X_OK);
    return lstatSync(f).isFile() || lstatSync(f).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Read-only, for doctor: what `oa-bus` resolves to, and whether that is this install. */
export function shimState(o: ShimOpts): ShimState | undefined {
  // npx puts its cache's node_modules/.bin (under `_npx`) first, holding the
  // package's own oa-bus: not the command a person types. A project's own
  // node_modules/.bin still counts.
  const list = candidates(o);
  const dirs = pathDirs(o)
    .map(
      (dir) =>
        list.find((d) => pathKey(d, o.platform) === pathKey(dir, o.platform)) ??
        dir,
    )
    .filter(
      (d) =>
        !(
          d.endsWith(`${sep}node_modules${sep}.bin`) &&
          d.split(sep).includes("_npx")
        ),
    );
  for (const dir of dirs) {
    const file = join(dir, shimName(o));
    if (!executable(file)) continue;
    const owner = ownerOf(file, o.busHome);
    return sameHome(owner, o)
      ? { kind: "ours", path: file }
      : { kind: "other", path: file };
  }
  for (const dir of candidates(o)) {
    const file = join(dir, shimName(o));
    const owner = ownerOf(file, o.busHome);
    if (sameHome(owner, o))
      return { kind: "off-path", path: file, hint: hint(o) };
  }
  return { kind: "missing" };
}
