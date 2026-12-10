import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

export type WhichOptions = {
  /** Override `process.platform` (e.g. `"win32"` or `"win32 x64"`). */
  platform?: string;
  /** Override `process.env`. */
  env?: Record<string, string | undefined>;
};

const isWinPlatform = (platform: string) => platform.startsWith("win32");

const isWinAbsolute = (p: string): boolean =>
  /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/");

function envLookup(
  env: Record<string, string | undefined>,
  key: string,
  caseInsensitive: boolean,
): string | undefined {
  if (Object.hasOwn(env, key)) return env[key];
  if (!caseInsensitive) return undefined;
  const upper = key.toUpperCase();
  for (const k of Object.keys(env)) {
    if (k.toUpperCase() === upper) return env[k];
  }
  return undefined;
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isPosixExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Splits a Windows `PATH` value on unquoted `;` delimiters, keeping literal
 * semicolons inside double-quoted entries (e.g. `"C:\Work;Tools";C:\Bin`)
 * intact as a single directory.
 */
export function splitWinPath(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ";" && !inQuotes) {
      const entry = cur.trim();
      if (entry) out.push(entry);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const last = cur.trim();
  if (last) out.push(last);
  return out;
}

function parsePathExts(raw: string | undefined): string[] {
  const source = raw?.trim() ? raw : DEFAULT_PATHEXT;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of source.split(";")) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === ".") continue;
    const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    const lower = ext.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(ext);
  }
  return out;
}

/**
 * Executable filename candidates for Windows `PATHEXT` resolution.
 * Never matches an extensionless file or a non-PATHEXT extension (e.g. `.txt`):
 * only filenames ending in an extension listed in `PATHEXT` (case-insensitive)
 * are considered executable commands.
 */
function winCandidates(cmd: string, exts: string[]): string[] {
  const lower = cmd.toLowerCase();
  if (exts.some((ext) => lower.endsWith(ext.toLowerCase()))) {
    return [cmd];
  }
  return exts.map((ext) => `${cmd}${ext}`);
}

function findInWinDir(dir: string, candidates: string[]): string | undefined {
  if (process.platform === "win32") {
    // On Windows NTFS, statSync is already case-insensitive; avoid listing large
    // dirs like System32, then preserve the on-disk filename casing via
    // realpathSync.native (without dereferencing symlinks across directories).
    for (const name of candidates) {
      const candidate = join(dir, name);
      if (!isRegularFile(candidate)) continue;
      try {
        if (!lstatSync(candidate).isSymbolicLink()) {
          return join(dir, basename(realpathSync.native(candidate)));
        }
      } catch {}
      return candidate;
    }
    return undefined;
  }
  // On case-sensitive filesystems (e.g. Linux running win32 unit tests), match filenames
  // case-insensitively while preserving exact PATHEXT precedence and on-disk casing.
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return undefined;
  }
  const byLower = new Map<string, string>();
  for (const entry of entries) {
    const lower = entry.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, entry);
  }
  for (const name of candidates) {
    const actual = byLower.get(name.toLowerCase());
    if (!actual) continue;
    const candidate = join(dir, actual);
    if (isRegularFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolves `cmd` on PATH without spawning a child process (`which` / `where.exe`).
 *
 * Security invariants:
 * - Relative paths containing path separators or `..` (e.g. `./tool`, `../tool`,
 *   `sub/tool`, `..`) are rejected; explicit path resolution is allowed only for
 *   absolute paths.
 * - On POSIX (`platform !== "win32"`), empty `PATH` segments (leading, trailing,
 *   or `::`) are intentionally skipped and NEVER treated as the current working
 *   directory (`.`), preventing CWD command hijacking.
 * - On Windows (`platform === "win32"`), `PATH` is parsed quote-aware so literal
 *   semicolons inside quotes stay intact, and ONLY files whose extension matches
 *   `PATHEXT` (default `.COM;.EXE;.BAT;.CMD`, case-insensitive) are accepted.
 */
export function findOnPath(
  cmd: string,
  opts: WhichOptions = {},
): string | undefined {
  const trimmed = cmd.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return undefined;

  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const isWin = isWinPlatform(platform);

  if (isWin) {
    const exts = parsePathExts(envLookup(env, "PATHEXT", true));
    if (/[\\/]/.test(trimmed) || trimmed.includes(":")) {
      if (!isWinAbsolute(trimmed)) return undefined;
      const dir = dirname(trimmed);
      const base = basename(trimmed);
      if (!base || base === "." || base === "..") return undefined;
      return findInWinDir(dir, winCandidates(base, exts));
    }
    const rawPath = envLookup(env, "PATH", true) ?? "";
    const candidates = winCandidates(trimmed, exts);
    for (const dir of splitWinPath(rawPath)) {
      const found = findInWinDir(dir, candidates);
      if (found) return found;
    }
    return undefined;
  }

  if (trimmed.includes("/")) {
    if (!trimmed.startsWith("/")) return undefined;
    return isPosixExecutableFile(trimmed) ? trimmed : undefined;
  }

  const rawPath = envLookup(env, "PATH", false) ?? "";
  for (const dir of rawPath.split(":")) {
    // Intentionally skip empty PATH segments: never search CWD on POSIX.
    if (!dir) continue;
    const candidate = join(dir, trimmed);
    if (isPosixExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/** Whether `cmd` is available on PATH (in-process, cross-platform). */
export function which(cmd: string, opts?: WhichOptions): boolean {
  return findOnPath(cmd, opts) !== undefined;
}
