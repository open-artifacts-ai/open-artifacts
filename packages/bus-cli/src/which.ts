import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

export type WhichOptions = {
  /** Override `process.platform` (e.g. `"win32"` or `"win32 x64"`). */
  platform?: string;
  /** Override `process.env`. */
  env?: Record<string, string | undefined>;
};

const isWinPlatform = (platform: string) => platform.startsWith("win32");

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

function winCandidates(cmd: string, exts: string[]): string[] {
  const lower = cmd.toLowerCase();
  const out: string[] = [cmd];
  for (const ext of exts) {
    if (!lower.endsWith(ext.toLowerCase())) {
      out.push(`${cmd}${ext}`);
    }
  }
  return out;
}

function findInWinDir(dir: string, candidates: string[]): string | undefined {
  if (process.platform === "win32") {
    // On Windows NTFS, statSync is already case-insensitive; avoid listing large dirs like System32.
    for (const name of candidates) {
      const candidate = join(dir, name);
      if (isRegularFile(candidate)) return candidate;
    }
    return undefined;
  }
  // On case-sensitive filesystems (e.g. Linux running win32 unit tests), match filenames
  // case-insensitively while preserving exact PATHEXT precedence.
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
 * - POSIX (`platform !== "win32"`): splits `PATH` on `:`, checks `statSync(p).isFile()`
 *   and `accessSync(p, X_OK)`.
 * - Windows (`platform === "win32"`): splits `PATH` on `;`, strips surrounding quotes from
 *   entries, checks exact `cmd` and each `PATHEXT` extension (default `.COM;.EXE;.BAT;.CMD`)
 *   case-insensitively, and verifies the match is a file (not a directory).
 */
export function findOnPath(
  cmd: string,
  opts: WhichOptions = {},
): string | undefined {
  const trimmed = cmd.trim();
  if (!trimmed) return undefined;

  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const isWin = isWinPlatform(platform);

  if (isWin) {
    const exts = parsePathExts(envLookup(env, "PATHEXT", true));
    if (/[\\/]/.test(trimmed)) {
      const dir = dirname(trimmed);
      const base = basename(trimmed);
      if (!base) return undefined;
      return findInWinDir(dir, winCandidates(base, exts));
    }
    const rawPath = envLookup(env, "PATH", true) ?? "";
    const candidates = winCandidates(trimmed, exts);
    for (const entry of rawPath.split(";")) {
      const dir = entry.trim().replace(/^"+|"+$/g, "");
      if (!dir) continue;
      const found = findInWinDir(dir, candidates);
      if (found) return found;
    }
    return undefined;
  }

  if (trimmed.includes("/")) {
    return isPosixExecutableFile(trimmed) ? trimmed : undefined;
  }

  const rawPath = envLookup(env, "PATH", false) ?? "";
  for (const dir of rawPath.split(":")) {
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
