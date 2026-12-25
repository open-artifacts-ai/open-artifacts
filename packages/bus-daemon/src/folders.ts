import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  LEGACY_UNMAPPED,
  stripTerminalControls,
  type UnmappedFolder,
} from "@oa/bus-ipc";
import { BusConfigSchema, CONFIG_FILE } from "@oa/bus-protocol";
import { home, readConfig } from "./config.ts";
import {
  canonicalAddress,
  type HomeLookup,
  type Instance,
  listInstances,
  MAIN_INSTANCE,
} from "./instances.ts";
import { writePrivate } from "./namespaces.ts";
import { type GroupCheck, readOwnFile } from "./own-file.ts";

/**
 * Which instance each folder uses (#2793, #5288), `<home>/folders.json`:
 * `{"map": {"/real/path": "name"}, "no": {...}, "seen": {...}}`.
 * `map` names an instance by its local name, never by address, or `NO_INSTANCE`
 * (`:none`) when the user explicitly opted the folder out with `oa-bus use --none`.
 * `no` is the suggestion the user turned down for a folder; `seen` the last
 * suggestion shown for it. Keys are real paths, at the git repo root inside a repo.
 */
export const foldersFile = (h: string = home()): string =>
  join(h, "folders.json");

/**
 * Explicit opt-out sentinel stored in `folders.json` `map` for `oa-bus use --none`.
 * Uses a leading colon so it can never collide with a valid instance name (`[a-z0-9-]`).
 */
export const NO_INSTANCE = ":none";

export type FolderBinding =
  | { instance: string; source: "single" | "explicit" | "default" }
  | {
      unmapped: true;
      reason: "none" | "stale" | "no_main" | "unusable";
      staleName?: string;
    };

export type Folders = {
  map: Record<string, string>;
  no: Record<string, string>;
  seen: Record<string, string>;
};

const strMap = (v: unknown): Record<string, string> | undefined => {
  if (v === undefined) return {};
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x !== "string" || !isAbsolute(k)) return undefined;
    out[k] = x;
  }
  return out;
};

/**
 * The file's content, and `unusable` when the file is there but cannot be
 * trusted or parsed (so a writer leaves it alone instead of dropping it).
 */
export function inspectFolders(h: string = home()): {
  folders: Folders;
  unusable: boolean;
} {
  const none: Folders = { map: {}, no: {}, seen: {} };
  const own = readOwnFile(foldersFile(h));
  if (own.state === "none") return { folders: none, unusable: false };
  if (own.state !== "ok") return { folders: none, unusable: true };
  try {
    const raw = JSON.parse(own.text) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return { folders: none, unusable: true };
    const map = strMap(raw.map);
    const no = strMap(raw.no);
    const seen = strMap(raw.seen);
    return map && no && seen
      ? { folders: { map, no, seen }, unusable: false }
      : { folders: none, unusable: true };
  } catch {
    return { folders: none, unusable: true };
  }
}

/** The file's content; empty when it is missing, unreadable or not safely ours. */
export const readFolders = (h: string = home()): Folders =>
  inspectFolders(h).folders;

/** Writes folders.json, 0600, atomically. Only a command the user ran calls this. */
export function writeFolders(f: Folders, h: string = home()): void {
  writePrivate(h, "folders.json", f);
}

const git = (cwd: string): string | null => {
  try {
    return (
      execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null;
  }
};

/**
 * Canonicalizes `target` via `realpathSync`. If `target` does not exist yet,
 * canonicalizes the nearest existing ancestor and re-appends the missing
 * trailing segments. Returns `undefined` when path identity cannot safely be
 * established (e.g. EACCES, ELOOP, or no readable existing ancestor).
 */
function canonicalizePath(target: string): string | undefined {
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
  }
  const missing: string[] = [];
  let cur = abs;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    missing.unshift(basename(cur));
    cur = parent;
    try {
      const realParent = realpathSync(cur);
      return join(realParent, ...missing);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
    }
  }
}

/** The key of a folder: its real path, at the git repo root inside a repo. */
export function folderKey(
  cwd: string,
  gitRoot: (dir: string) => string | null = git,
): string {
  const real = canonicalizePath(cwd) ?? resolve(cwd);
  const root = gitRoot(real);
  if (root) {
    try {
      const r = realpathSync(root);
      if (inside(r, real)) return r;
    } catch {}
  }
  return real;
}

/** Whether `path` is `dir` or below it. */
function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/** Normalizes a map key for prefix comparison and segment-depth ranking. */
function normalizeDirKey(dir: string): string {
  const norm = resolve(dir);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

/** Number of path segments in a normalized path (root has depth 0). */
function segmentDepth(norm: string): number {
  const rel = relative(parse(norm).root, norm);
  return rel === "" ? 0 : rel.split(sep).filter(Boolean).length;
}

type CoveringResult =
  | { state: "hit"; entry: { dir: string; name: string } }
  | { state: "none" }
  | { state: "ambiguous" };

function coveringEntryResult(f: Folders, real: string): CoveringResult {
  const normReal = normalizeDirKey(real);
  let best:
    | { dir: string; name: string; norm: string; depth: number }
    | undefined;
  let ambiguous = false;
  for (const [dir, name] of Object.entries(f.map)) {
    const norm = normalizeDirKey(dir);
    if (!inside(norm, normReal)) continue;
    const depth = segmentDepth(norm);
    if (!best || depth > best.depth) {
      best = { dir, name, norm, depth };
      ambiguous = false;
    } else if (depth === best.depth && norm === best.norm) {
      if (name !== best.name) ambiguous = true;
    }
  }
  if (ambiguous) return { state: "ambiguous" };
  return best
    ? { state: "hit", entry: { dir: best.dir, name: best.name } }
    : { state: "none" };
}

/**
 * Computes the effective write key for `key` (typically the git repo root)
 * given `coveringCwd` without mutating `f`. Preserves any existing repo-root
 * or intermediate ancestor mappings (e.g. `/repo -> :none` or
 * `/repo/packages -> :none`) when a strictly deeper key covers `coveringCwd`
 * by targeting `coveringCwd` instead of `key`.
 */
export function resolveWriteTarget(
  f: Folders,
  key: string,
  coveringCwd?: string,
): string {
  const norm = normalizeDirKey(key);
  const canonCwd =
    coveringCwd !== undefined
      ? (canonicalizePath(coveringCwd) ?? resolve(coveringCwd))
      : undefined;
  const normCwd =
    canonCwd !== undefined ? normalizeDirKey(canonCwd) : undefined;
  if (normCwd === undefined || normCwd === norm) return key;

  const deeperCovering = Object.keys(f.map).filter((existing) => {
    const existingNorm = normalizeDirKey(existing);
    return (
      existingNorm !== norm &&
      inside(norm, existingNorm) &&
      inside(existingNorm, normCwd)
    );
  });
  if (deeperCovering.length === 0) return key;

  const hasIntermediateAncestor = deeperCovering.some(
    (existing) => normalizeDirKey(existing) !== normCwd,
  );
  const hasExistingRoot = Object.keys(f.map).some(
    (existing) => normalizeDirKey(existing) === norm,
  );
  if (hasIntermediateAncestor || hasExistingRoot) return canonCwd as string;
  return key;
}

/**
 * Sets a folder mapping while removing equivalent normalized keys (e.g. `/tmp/`
 * vs `/tmp`). When `coveringCwd` is provided:
 * - If `resolveWriteTarget()` targets `coveringCwd` (an intermediate ancestor
 *   or existing repo-root mapping exists alongside a deeper key), preserves
 *   those ancestor mappings intact and updates `coveringCwd` in place so
 *   sibling folders keep their inherited mappings.
 * - Otherwise, clears any single deeper key at `coveringCwd` (discovery
 *   transition) and writes at `key`.
 * Returns the key that was written.
 */
export function setFolderMapping(
  f: Folders,
  key: string,
  value: string,
  coveringCwd?: string,
): string {
  const target = resolveWriteTarget(f, key, coveringCwd);
  const targetNorm = normalizeDirKey(target);
  const norm = normalizeDirKey(key);
  const canonCwd =
    coveringCwd !== undefined
      ? (canonicalizePath(coveringCwd) ?? resolve(coveringCwd))
      : undefined;
  const normCwd =
    canonCwd !== undefined ? normalizeDirKey(canonCwd) : undefined;

  if (targetNorm === norm && normCwd !== undefined && normCwd !== norm) {
    for (const existing of Object.keys(f.map)) {
      if (normalizeDirKey(existing) === normCwd) delete f.map[existing];
    }
  }
  for (const existing of Object.keys(f.map)) {
    if (normalizeDirKey(existing) === targetNorm) delete f.map[existing];
  }
  f.map[target] = value;
  return target;
}

/** The map entry that covers `real` (deepest normalized prefix wins), or undefined. */
export function coveringEntry(
  f: Folders,
  real: string,
): { dir: string; name: string } | undefined {
  const r = coveringEntryResult(f, real);
  return r.state === "hit" ? r.entry : undefined;
}

type WorktreeLookup =
  | { state: "worktree"; checkout: string; primary: string }
  | { state: "none" }
  | { state: "untrusted" };

/**
 * Walks up from the nearest existing ancestor of `target` to locate a `.git`
 * worktree pointer without depending on `git` subprocess discovery.
 * Returns `none` for normal `.git` directories or folders outside any repo,
 * `untrusted` if `.git` is a symlink/special file or cannot be stat'd safely,
 * or `pointer` with the checkout root when a regular `.git` file is found.
 */
function findWorktreeCheckout(
  target: string,
):
  | { state: "none" }
  | { state: "untrusted" }
  | { state: "pointer"; checkout: string } {
  let cur = resolve(target);
  while (true) {
    try {
      const st = lstatSync(cur);
      if (st.isDirectory()) break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR")
        return { state: "untrusted" };
    }
    const parent = dirname(cur);
    if (parent === cur) return { state: "none" };
    cur = parent;
  }
  for (let d = cur; ; d = dirname(d)) {
    const pointer = join(d, ".git");
    try {
      const st = lstatSync(pointer);
      if (st.isDirectory()) return { state: "none" };
      if (st.isSymbolicLink() || !st.isFile()) return { state: "untrusted" };
      return { state: "pointer", checkout: d };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR")
        return { state: "untrusted" };
    }
    if (dirname(d) === d) return { state: "none" };
  }
}

/** Who git's own files must belong to; tests inject both. */
type GitFileCheck = { uid?: number; group?: GroupCheck };

/**
 * Reads a file git wrote. Under `umask 0002` git makes them 0664 (#5675), so
 * the group bit passes for the user's private group, as for `.oa-bus.json`.
 */
function readGitFile(file: string, maxBytes: number, check: GitFileCheck) {
  return readOwnFile(file, check.uid, {
    allowGroupWrite: true,
    maxBytes,
    ...(check.group ? { group: check.group } : {}),
  });
}

/** Parses a single-line `gitdir: <path>` pointer file; undefined if malformed/empty. */
function parseGitdirPointer(text: string): string | undefined {
  if (!text.startsWith("gitdir: ")) return undefined;
  const raw = text.slice(8).replace(/\r?\n$/, "");
  if (!raw.trim() || /[\r\n\0]/.test(raw)) return undefined;
  return raw;
}

const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/** Validates a symbolic ref name against git-check-ref-format rules (must contain `/`). */
function isValidGitRef(ref: string): boolean {
  if (
    !ref.includes("/") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".")
  )
    return false;
  if (
    ref === "@" ||
    ref.includes("//") ||
    ref.includes("..") ||
    ref.includes("@{")
  )
    return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejects git-disallowed control characters in ref names
  if (/[\u0000-\u001f\u007f ~^:?*[\\]/.test(ref)) return false;
  for (const comp of ref.split("/")) {
    if (!comp || comp.startsWith(".") || comp.endsWith(".lock")) return false;
  }
  return true;
}

/** Validates a Git `HEAD` file (valid symbolic ref or 40/64-char hex OID). */
function isValidHeadFile(file: string, check: GitFileCheck): boolean {
  const head = readGitFile(file, 4096, check);
  if (head.state !== "ok") return false;
  const line = head.text.replace(/\r?\n$/, "");
  if (/[\r\n\0]/.test(line)) return false;
  if (line.startsWith("ref: ")) return isValidGitRef(line.slice(5));
  return HEX_OID_RE.test(line);
}

/**
 * Validates `dir/commondir` if present. Returns:
 * - `"valid"` when present and points to an existing Git-backed directory (`objects/` or valid `HEAD`)
 * - `"absent"` when no `commondir` file exists
 * - `"invalid"` when unsafe, empty, malformed, or pointing to a non-Git directory
 */
function inspectCommonDir(
  dir: string,
  check: GitFileCheck,
): "valid" | "absent" | "invalid" {
  const common = readGitFile(join(dir, "commondir"), 4096, check);
  if (common.state === "none") return "absent";
  if (common.state === "unsafe") return "invalid";
  const rawCommon = common.text.replace(/\r?\n$/, "");
  if (!rawCommon.trim() || /[\r\n\0]/.test(rawCommon)) return "invalid";
  try {
    const commonDir = realpathSync(resolve(dir, rawCommon));
    if (!lstatSync(commonDir).isDirectory()) return "invalid";
    let commonBacked = false;
    try {
      if (lstatSync(join(commonDir, "objects")).isDirectory())
        commonBacked = true;
    } catch {}
    if (!commonBacked && isValidHeadFile(join(commonDir, "HEAD"), check))
      commonBacked = true;
    return commonBacked ? "valid" : "invalid";
  } catch {
    return "invalid";
  }
}

/**
 * Positively validates a legitimate non-worktree gitdir (submodule or
 * `--separate-git-dir`):
 * - `HEAD` must exist, pass `readGitFile`, and contain a valid symbolic ref or
 *   commit OID.
 * - If `commondir` is present (even when `objects` also exists), it must be a
 *   non-empty single-line path resolving to an existing directory with Git
 *   backing (`objects/` directory or valid `HEAD`).
 * - Must have an `objects/` directory or a valid `commondir`.
 * - If `dir/worktrees` exists, it must be a real directory (not a symlink) and
 *   every entry must have a valid `gitdir` backlink pointing to a legitimate
 *   other checkout `.git` file referencing that entry (never `realPointer`,
 *   missing, or an unrelated file).
 */
function isValidNonWorktreeGitDir(
  dir: string,
  realPointer: string,
  check: GitFileCheck,
): boolean {
  if (!isValidHeadFile(join(dir, "HEAD"), check)) return false;

  let hasObjects = false;
  try {
    if (lstatSync(join(dir, "objects")).isDirectory()) hasObjects = true;
  } catch {}

  const commonState = inspectCommonDir(dir, check);
  if (commonState === "invalid") return false;
  if (!hasObjects && commonState !== "valid") return false;

  // Reject a primary `.git/` directory when `worktrees/` is symlinked,
  // unreadable, has missing/invalid backlinks, or registers `realPointer`.
  const wtRoot = join(dir, "worktrees");
  let hasWtRoot = false;
  try {
    const st = lstatSync(wtRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    hasWtRoot = true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return false;
  }
  if (hasWtRoot) {
    let entries: string[];
    try {
      entries = readdirSync(wtRoot);
    } catch {
      return false;
    }
    for (const name of entries) {
      const wtAdmin = join(wtRoot, name);
      let realAdmin: string;
      try {
        const st = lstatSync(wtAdmin);
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
        realAdmin = realpathSync(wtAdmin);
      } catch {
        return false;
      }
      const gd = readGitFile(join(realAdmin, "gitdir"), 8192, check);
      if (gd.state !== "ok") return false;
      const raw = gd.text.replace(/\r?\n$/, "");
      if (!raw.trim() || /[\r\n\0]/.test(raw)) return false;
      try {
        const target = realpathSync(resolve(realAdmin, raw));
        if (target === realPointer) return false;
        if (basename(target) !== ".git") return false;
        const other = readGitFile(target, 8192, check);
        if (other.state !== "ok") return false;
        const otherGitDir = parseGitdirPointer(other.text);
        if (otherGitDir === undefined) return false;
        if (realpathSync(resolve(dirname(target), otherGitDir)) !== realAdmin)
          return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

/**
 * Validates discovered `.git` worktree metadata independently of `folders.json`.
 * Returns `{ state: "worktree", primary }` for a trusted registered worktree,
 * `{ state: "none" }` when not a worktree (or a verified copied pointer /
 * legitimate non-worktree gitdir), or `{ state: "untrusted" }` on any
 * malformed, disappearing, or unverifiable metadata.
 */
function worktreeEntry(target: string, check: GitFileCheck): WorktreeLookup {
  const found = findWorktreeCheckout(target);
  if (found.state !== "pointer") return found;
  const checkout = found.checkout;
  const pointer = join(checkout, ".git");
  const file = readGitFile(pointer, 8192, check);
  if (file.state !== "ok") return { state: "untrusted" };
  const rawGitDir = parseGitdirPointer(file.text);
  if (rawGitDir === undefined) return { state: "untrusted" };
  const adminPath = resolve(checkout, rawGitDir);
  let admin: string;
  let realPointer: string;
  try {
    // Reject symlinked worktree admin or registry directories even when they
    // resolve to another `worktrees` directory.
    const adminSt = lstatSync(adminPath);
    if (adminSt.isSymbolicLink() || !adminSt.isDirectory())
      return { state: "untrusted" };
    const parentSt = lstatSync(dirname(adminPath));
    if (parentSt.isSymbolicLink() || !parentSt.isDirectory())
      return { state: "untrusted" };
    admin = realpathSync(adminPath);
    if (!lstatSync(admin).isDirectory()) return { state: "untrusted" };
    realPointer = realpathSync(pointer);
  } catch {
    return { state: "untrusted" };
  }
  const registry = dirname(admin);
  const common = dirname(registry);
  if (basename(registry) !== "worktrees") {
    return isValidNonWorktreeGitDir(admin, realPointer, check)
      ? { state: "none" }
      : { state: "untrusted" };
  }
  // Validate HEAD and commondir on registered worktrees as well.
  if (!isValidHeadFile(join(admin, "HEAD"), check))
    return { state: "untrusted" };
  if (inspectCommonDir(admin, check) === "invalid")
    return { state: "untrusted" };
  const backlink = readGitFile(join(admin, "gitdir"), 8192, check);
  if (backlink.state !== "ok") return { state: "untrusted" };
  const rawBacklink = backlink.text.replace(/\r?\n$/, "");
  if (!rawBacklink.trim() || /[\r\n\0]/.test(rawBacklink))
    return { state: "untrusted" };
  let isThisWorktree = false;
  try {
    const backlinkTarget = realpathSync(resolve(admin, rawBacklink));
    if (backlinkTarget === realPointer) {
      isThisWorktree = true;
    } else {
      if (basename(backlinkTarget) !== ".git") return { state: "untrusted" };
      const other = readGitFile(backlinkTarget, 8192, check);
      if (other.state !== "ok") return { state: "untrusted" };
      const otherGitDir = parseGitdirPointer(other.text);
      if (otherGitDir === undefined) return { state: "untrusted" };
      if (realpathSync(resolve(dirname(backlinkTarget), otherGitDir)) !== admin)
        return { state: "untrusted" };
    }
  } catch {
    return { state: "untrusted" };
  }
  if (!isThisWorktree) return { state: "none" };
  const primary = basename(common) === ".git" ? dirname(common) : common;
  return { state: "worktree", checkout, primary };
}

/**
 * The linked worktree holding `dir` and its main checkout, or undefined when
 * `dir` is not in a worktree the repo itself registers (#3239).
 */
export function registeredWorktree(
  dir: string,
  check: GitFileCheck = {},
): { checkout: string; primary: string } | undefined {
  const wt = worktreeEntry(dir, check);
  return wt.state === "worktree" ? wt : undefined;
}

/** Whether the main instance in `h` has valid, non-revoked credentials. */
export function isMainEnrolled(h: string = home()): boolean {
  try {
    readConfig(h);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves where a folder's agents connect and why (#2793, #5288):
 * - Always validates path identity and real `main` enrollment via `readConfig()`
 *   (not just a hub URL or empty placeholder).
 * - Honors recorded `folders.json` opt-outs (`:none`) and stale mappings even
 *   when only `main` remains; an unusable `folders.json`, ambiguous conflicting
 *   keys, uncanonicalizable path, or untrusted worktree metadata fails closed.
 * - Single-instance (`main` enrolled, no secondaries, no matching `folders.json`
 *   entry): `{ instance: "main", source: "single" }`.
 * - Multi-instance with enrolled `main` and no matching entry:
 *   `{ instance: "main", source: "default" }`.
 * - Without an enrolled `main` and no matching entry:
 *   `{ unmapped: true, reason: "no_main" }`.
 */
export function resolveFolderHome(
  cwd: string,
  h: string = home(),
  _keyOf = folderKey,
  gitCheck: GitFileCheck = {},
): FolderBinding {
  const list = listInstances(h);
  const mainEnrolled = isMainEnrolled(h);
  const singleMain =
    list.length === 1 && Boolean(list[0]?.main) && mainEnrolled;
  const { folders, unusable } = inspectFolders(h);
  if (unusable) return { unmapped: true, reason: "unusable" };

  const real = canonicalizePath(cwd);
  if (real === undefined) return { unmapped: true, reason: "unusable" };

  const wt = worktreeEntry(real, gitCheck);
  if (wt.state === "untrusted") return { unmapped: true, reason: "unusable" };
  const cov = coveringEntryResult(folders, real);
  if (cov.state === "ambiguous") return { unmapped: true, reason: "unusable" };
  let hit = cov.state === "hit" ? cov.entry : undefined;
  if (!hit && wt.state === "worktree") {
    const primaryCov = coveringEntryResult(folders, wt.primary);
    if (primaryCov.state === "ambiguous")
      return { unmapped: true, reason: "unusable" };
    if (primaryCov.state === "hit") hit = primaryCov.entry;
  }
  if (hit) {
    if (hit.name === NO_INSTANCE) return { unmapped: true, reason: "none" };
    const valid =
      hit.name === MAIN_INSTANCE
        ? mainEnrolled
        : list.some((i) => i.name === hit.name);
    if (valid)
      return {
        instance: hit.name,
        source:
          singleMain && hit.name === MAIN_INSTANCE ? "single" : "explicit",
      };
    return { unmapped: true, reason: "stale", staleName: hit.name };
  }

  if (singleMain) return { instance: MAIN_INSTANCE, source: "single" };
  if (mainEnrolled) return { instance: MAIN_INSTANCE, source: "default" };
  return { unmapped: true, reason: "no_main" };
}

/**
 * Where a folder's agents connect. Honors explicit mappings (deepest normalized
 * prefix wins, including trusted registered git worktrees), explicit `--none`
 * opt-outs, and stale mappings (even when only `main` remains). Unmapped folders
 * default to `main` when `main` has valid, non-revoked credentials.
 */
export function folderHomeLookup(
  h: string = home(),
  keyOf = folderKey,
): HomeLookup {
  return (cwd) => {
    const r = resolveFolderHome(cwd, h, keyOf);
    return "instance" in r ? { instance: r.instance } : { unmapped: true };
  };
}

/** Bound on the once-only sets, so a long-lived daemon does not grow them without end. */
const SEEN_MAX = 1000;
const noted = new Set<string>();
export const UNMAPPED_FOLDER_MESSAGE = LEGACY_UNMAPPED;

/** Show only this session's directory and local aliases. listInstances includes
 * an empty main placeholder even before the first enrollment. */
export function unmappedFolder(
  cwd: string,
  h: string | undefined,
): UnmappedFolder {
  return {
    cwd: stripTerminalControls(cwd)
      .replace(/[\p{Cf}\u2028\u2029]/gu, "")
      .replace(/oa_(?:machine|pat)_[^/\\]+/gi, "[redacted]"),
    instances:
      h === undefined
        ? []
        : listInstances(h)
            .filter((i) => i.hub)
            .map((i) => i.name),
  };
}

/**
 * The line the daemon says once per folder for a session that has no
 * instance yet, or undefined (already said, or the folder is mapped).
 * The daemon calls this for a session that starts in an unmapped folder; it
 * writes nothing.
 */
export function unmappedFolderNote(
  cwd: string,
  h: string = home(),
  /** The folder's key, when the caller already has it (it runs git). */
  known?: string,
  lookup = folderHomeLookup(h),
): string | undefined {
  if (!("unmapped" in lookup(cwd))) return undefined;
  const key = `${h}\0${known ?? folderKey(cwd)}`;
  if (noted.has(key)) return undefined;
  if (noted.size >= SEEN_MAX) noted.clear();
  noted.add(key);
  return UNMAPPED_FOLDER_MESSAGE;
}

/**
 * The instance a repo suggests: the nearest `.oa-bus.json` that sets one,
 * read from the same places and with the same owner and permission checks as
 * the namespace file. A file that does not parse is refused whole. With
 * `below`, a file deeper than that folder is ignored. Returns the canonical
 * address (a non-ASCII host in its xn-- form), never a local name.
 */
export function readSuggestion(
  cwd: string,
  opts: { below?: string; uid?: number } = {},
): string | undefined {
  let dir: string;
  try {
    dir = realpathSync(cwd);
  } catch {
    return undefined;
  }
  const uid = opts.uid ?? process.getuid?.();
  for (let d = dir; ; d = dirname(d)) {
    const deeper = opts.below !== undefined && !inside(d, opts.below);
    if (!deeper) {
      const own = readOwnFile(join(d, CONFIG_FILE), uid, {
        allowGroupWrite: true,
      });
      if (own.state === "ok") {
        try {
          const parsed = BusConfigSchema.safeParse(JSON.parse(own.text));
          if (parsed.success && parsed.data.instance !== undefined)
            return canonicalAddress(parsed.data.instance);
        } catch {}
      }
    }
    if (dirname(d) === d) return undefined;
  }
}

/** The added instance at exactly this canonical address; never matched by name. */
export function instanceAt(
  address: string,
  list: Instance[],
): Instance | undefined {
  return list.find((i) => canonicalAddress(i.hub) === address);
}

const suggested = new Set<string>();
const ADDRESS_SHOWN_MAX = 120;

/**
 * The line the daemon says once per folder and suggestion when the repo
 * suggests an instance that differs from what the folder last saw, after the
 * folder was already answered (yes or no). It never moves the session and
 * writes nothing: `use` is what records the new suggestion. The address is
 * the canonical (ASCII, xn--) form.
 */
export function changedSuggestionNote(
  cwd: string,
  h: string = home(),
  /** The folder's key, when the caller already has it (it runs git). */
  known?: string,
): string | undefined {
  const { folders: f, unusable } = inspectFolders(h);
  if (unusable) return undefined;
  const key = known ?? folderKey(cwd);
  const targetKey = resolveWriteTarget(f, key, cwd);
  const covering = coveringEntry(f, targetKey);
  if (covering === undefined && f.no[targetKey] === undefined) return undefined;
  const found = readSuggestion(cwd, covering ? { below: covering.dir } : {});
  if (found === undefined || found === f.seen[targetKey]) return undefined;
  // Characters a terminal could act on are never shown.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips controls
  const shown = found.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "");
  if (shown !== found || shown.length > ADDRESS_SHOWN_MAX) return undefined;
  const once = `${h}\0${targetKey}\0${found}`;
  if (suggested.has(once)) return undefined;
  if (suggested.size >= SEEN_MAX) suggested.clear();
  suggested.add(once);
  return `This repo now suggests ${shown}. Nothing changed: this folder keeps its answer.`;
}
