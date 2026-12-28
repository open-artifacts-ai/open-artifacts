import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Maximum directory levels to walk upward when locating `.git`. */
const MAX_WALK_DEPTH = 256;
/** Maximum byte size for `.git` pointer, `commondir`, and `HEAD` metadata files. */
const MAX_POINTER_BYTES = 8 * 1024;
/** Maximum byte size for a single git config file. */
const MAX_CONFIG_BYTES = 256 * 1024;
/** Aggregate byte budget across global + repo + worktree + all included config files. */
const MAX_TOTAL_CONFIG_BYTES = 1024 * 1024;
/** Aggregate entry budget across all config files parsed in one lookup. */
const MAX_TOTAL_ENTRIES = 50_000;
/** Maximum nested `[include]` / `[includeIf]` depth. */
const MAX_INCLUDE_DEPTH = 10;
/** Maximum total include probes (counting both successful and missing/failed paths). */
const MAX_INCLUDE_ATTEMPTS = 64;
/** Maximum unique `[includeIf "gitdir:..."]` condition evaluations per config scope. */
const MAX_INCLUDE_IF_EVALS = 256;
/** Maximum glob pattern length for `[includeIf "gitdir:..."]`. */
const MAX_PATTERN_LENGTH = 512;

const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export type GitRepoInfo = {
  /** Canonical working tree root, or null inside a bare repo or `.git` directory without `core.worktree`. */
  topLevel: string | null;
  /** Canonical git directory for this checkout (e.g. `<repo>/.git` or `<repo>/.git/worktrees/<name>`). */
  gitDir: string;
  /** Canonical shared git common directory (e.g. `<repo>/.git` or `<repo>.bare`). */
  commonDir: string;
};

export type GitConfigEntry = {
  section: string;
  subsection: string | null;
  key: string;
  value: string;
};

type ConfigBudget = {
  bytesRead: number;
  totalEntries: number;
  includeAttempts: number;
  includeIfEvals: number;
  includeIfCache: Map<string, boolean>;
};

function createBudget(): ConfigBudget {
  return {
    bytesRead: 0,
    totalEntries: 0,
    includeAttempts: 0,
    includeIfEvals: 0,
    includeIfCache: new Map(),
  };
}

function statKind(filePath: string): "file" | "dir" | "other" | "none" {
  try {
    const st = statSync(filePath);
    if (st.isDirectory()) return "dir";
    if (st.isFile()) return "file";
    return "other";
  } catch {
    return "none";
  }
}

function isDir(dirPath: string): boolean {
  return statKind(dirPath) === "dir";
}

function resolveRealDir(dirPath: string): string | null {
  try {
    const real = realpathSync(dirPath);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * Reads a regular file up to `maxBytes` without risking hangs on FIFOs/devices
 * or unbounded memory allocation on oversized files.
 */
function readBoundedFile(
  filePath: string,
  maxBytes: number,
): { text: string; bytes: number } | null {
  if (maxBytes <= 0) return null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
  } catch {
    return null;
  }
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const n = readSync(fd, buf, total, maxBytes + 1 - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > maxBytes) return null;
    return { text: buf.subarray(0, total).toString("utf8"), bytes: total };
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

/** Whether `child` is equal to or inside `parent` (case-insensitive on Windows). */
function isInside(parent: string, child: string): boolean {
  const p = process.platform === "win32" ? parent.toLowerCase() : parent;
  const c = process.platform === "win32" ? child.toLowerCase() : child;
  const rel = relative(p, c);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/**
 * Parses a `.git` pointer file (`gitdir: <path>`). Requires the exact `"gitdir:"`
 * prefix followed by a space or tab separator and a non-empty single-line path.
 */
function parseGitdirPointer(text: string): string | null {
  if (!text.startsWith("gitdir: ") && !text.startsWith("gitdir:\t"))
    return null;
  const raw = text
    .slice(7)
    .replace(/^[ \t]+/, "")
    .replace(/[\r\n]+$/, "");
  if (!raw || /[\r\n\0]/.test(raw)) return null;
  return raw;
}

function isValidHead(gitDir: string): boolean {
  const file = readBoundedFile(join(gitDir, "HEAD"), MAX_POINTER_BYTES);
  if (file === null) return false;
  const line = file.text.replace(/\r?\n$/, "");
  if (!line || /[\r\n\0]/.test(line)) return false;
  if (line.startsWith("ref:")) return line.slice(4).trim().length > 0;
  return HEX_OID_RE.test(line);
}

function resolveCommonDir(gitDir: string): string | null {
  const commonFile = join(gitDir, "commondir");
  const kind = statKind(commonFile);
  if (kind === "none") return gitDir;
  if (kind !== "file") return null;
  const file = readBoundedFile(commonFile, MAX_POINTER_BYTES);
  if (file === null) return null;
  const raw = file.text.replace(/[\r\n]+$/, "");
  if (!raw.trim() || /[\r\n\0]/.test(raw)) return null;
  return resolveRealDir(resolve(gitDir, raw));
}

/**
 * Matches Git's `is_git_directory`: requires a valid `HEAD` regular file plus
 * `objects/` and `refs/` directories in `commonDir` (or `gitDir`).
 */
function isGitDirectory(gitDir: string, commonDir: string): boolean {
  if (!isValidHead(gitDir)) return false;
  const hasObjects =
    isDir(join(commonDir, "objects")) || isDir(join(gitDir, "objects"));
  if (!hasObjects) return false;
  return isDir(join(commonDir, "refs")) || isDir(join(gitDir, "refs"));
}

function parseGitBool(raw: string): boolean | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "yes" || lower === "on") return true;
  if (lower === "false" || lower === "no" || lower === "off" || lower === "")
    return false;
  if (/^[+-]?\d+$/.test(lower)) return Number(lower) !== 0;
  return undefined;
}

/**
 * Pure-Node git-config(1) INI parser supporting:
 * - `[section]`, `[section "subsection"]` (case-insensitive section, case-sensitive subsection),
 *   and legacy `[section.subsection]`
 * - Tabs/spaces indentation, `#` and `;` comments (full-line and inline)
 * - Quoted strings with escape sequences (`\"`, `\\`, `\n`, `\t`, `\b`)
 * - Backslash line continuations (`\` at end of line)
 * - Implicit boolean keys (`key` without `=`)
 */
export function parseGitConfig(
  text: string,
  maxEntries: number = MAX_TOTAL_ENTRIES,
): GitConfigEntry[] {
  const entries: GitConfigEntry[] = [];
  if (maxEntries <= 0) return entries;
  const src = text.replace(/\r\n/g, "\n");
  const len = src.length;
  let i = 0;
  let section: string | null = null;
  let subsection: string | null = null;

  const skipHoriz = () => {
    while (i < len && (src[i] === " " || src[i] === "\t")) i += 1;
  };
  const skipToEol = () => {
    while (i < len && src[i] !== "\n") i += 1;
    if (i < len && src[i] === "\n") i += 1;
  };

  while (i < len && entries.length < maxEntries) {
    skipHoriz();
    if (i >= len) break;
    const ch = src[i];
    if (ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "#" || ch === ";") {
      skipToEol();
      continue;
    }
    if (ch === "[") {
      i += 1;
      const secStart = i;
      while (i < len && /[A-Za-z0-9-]/.test(src[i] as string)) i += 1;
      const rawSec = src.slice(secStart, i);
      if (!rawSec) {
        skipToEol();
        continue;
      }
      const nextSection = rawSec.toLowerCase();
      let nextSub: string | null = null;
      if (i < len && src[i] === ".") {
        // Legacy [section.subsection] syntax (subsection is lowercased).
        i += 1;
        const subStart = i;
        while (i < len && src[i] !== "]" && src[i] !== "\n") i += 1;
        if (i >= len || src[i] !== "]") {
          skipToEol();
          continue;
        }
        nextSub = src.slice(subStart, i).toLowerCase();
        i += 1;
      } else {
        skipHoriz();
        if (i < len && src[i] === '"') {
          i += 1;
          let sub = "";
          let closed = false;
          while (i < len && src[i] !== "\n") {
            const c = src[i] as string;
            if (c === '"') {
              i += 1;
              closed = true;
              break;
            }
            if (c === "\\" && i + 1 < len && src[i + 1] !== "\n") {
              sub += src[i + 1] as string;
              i += 2;
              continue;
            }
            sub += c;
            i += 1;
          }
          if (!closed) {
            skipToEol();
            continue;
          }
          nextSub = sub;
          skipHoriz();
        }
        if (i >= len || src[i] !== "]") {
          skipToEol();
          continue;
        }
        i += 1;
      }
      section = nextSection;
      subsection = nextSub;
      continue;
    }

    if (section === null) {
      skipToEol();
      continue;
    }

    // Parse key name.
    if (!/[A-Za-z]/.test(ch as string)) {
      skipToEol();
      continue;
    }
    const keyStart = i;
    while (i < len && /[A-Za-z0-9-]/.test(src[i] as string)) i += 1;
    const key = src.slice(keyStart, i).toLowerCase();
    skipHoriz();

    if (i >= len || src[i] === "\n" || src[i] === "#" || src[i] === ";") {
      entries.push({ section, subsection, key, value: "true" });
      if (i < len && src[i] === "\n") i += 1;
      else skipToEol();
      continue;
    }

    if (src[i] !== "=") {
      skipToEol();
      continue;
    }
    i += 1;
    skipHoriz();

    // Parse value: track trailing unquoted whitespace separately so quoted
    // trailing spaces are preserved while unquoted trailing spaces are trimmed.
    let value = "";
    let pendingSpace = "";
    let inQuotes = false;

    while (i < len) {
      const c = src[i] as string;
      if (!inQuotes && (c === "#" || c === ";")) {
        skipToEol();
        break;
      }
      if (c === "\n") {
        i += 1;
        break;
      }
      if (c === "\\") {
        if (i + 1 < len && src[i + 1] === "\n") {
          // Line continuation.
          i += 2;
          continue;
        }
        if (i + 1 < len) {
          const esc = src[i + 1] as string;
          if (pendingSpace) {
            value += pendingSpace;
            pendingSpace = "";
          }
          if (esc === "n") value += "\n";
          else if (esc === "t") value += "\t";
          else if (esc === "b") value += "\b";
          else value += esc;
          i += 2;
          continue;
        }
      }
      if (c === '"') {
        if (!inQuotes && pendingSpace) {
          value += pendingSpace;
          pendingSpace = "";
        }
        inQuotes = !inQuotes;
        i += 1;
        continue;
      }
      if (!inQuotes && (c === " " || c === "\t")) {
        pendingSpace += c;
        i += 1;
        continue;
      }
      if (pendingSpace) {
        value += pendingSpace;
        pendingSpace = "";
      }
      value += c;
      i += 1;
    }

    entries.push({ section, subsection, key, value });
  }

  return entries;
}

function toPosixSlashes(p: string): string {
  return p.replace(/\\/g, "/");
}

function expandConfigPath(rawPath: string, baseDir: string): string {
  if (rawPath === "~") return homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(homedir(), rawPath.slice(2));
  }
  return resolve(baseDir, rawPath);
}

/**
 * Linear-time single-segment wildcard matcher (`*` and `?`) with zero RegExp
 * backtracking (`O(pat.length + str.length)` time, `O(1)` space).
 */
function matchSegment(pat: string, str: string): boolean {
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < str.length) {
    if (pi < pat.length && (pat[pi] === "?" || pat[pi] === str[si])) {
      pi += 1;
      si += 1;
    } else if (pi < pat.length && pat[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === "*") pi += 1;
  return pi === pat.length;
}

/**
 * Bounded polynomial-time DP path-segment matcher implementing Git's
 * `wildmatch(..., WM_PATHNAME)` semantics with zero RegExp backtracking:
 * - Leading `** /rest` and middle `a/ ** /b` match zero or more segments
 *   (so `repo/ ** /.git` matches `repo/.git`).
 * - Trailing `a/ **` requires at least one segment after `a/`
 *   (so `repo/.git/` -> `repo/.git/ **` does NOT match `repo/.git`, but DOES
 *   match `repo/.git/worktrees/wt`).
 */
function matchPathSegments(rawPatSegs: string[], strSegs: string[]): boolean {
  // Collapse adjacent `**` segments so DP stays compact.
  const patSegs: string[] = [];
  for (const s of rawPatSegs) {
    if (s === "**" && patSegs[patSegs.length - 1] === "**") continue;
    patSegs.push(s);
  }
  const pLen = patSegs.length;
  const sLen = strSegs.length;
  let prev = new Array<boolean>(sLen + 1).fill(false);
  prev[0] = true;

  for (let pi = 0; pi < pLen; pi += 1) {
    const seg = patSegs[pi] as string;
    const next = new Array<boolean>(sLen + 1).fill(false);
    if (seg === "**") {
      const isTrailingAfterSlash = pi === pLen - 1 && pi > 0;
      if (isTrailingAfterSlash) {
        for (let si = 1; si <= sLen; si += 1) {
          next[si] = Boolean(prev[si - 1] || next[si - 1]);
        }
      } else {
        for (let si = 0; si <= sLen; si += 1) {
          next[si] = Boolean(prev[si] || (si > 0 && next[si - 1]));
        }
      }
    } else {
      for (let si = 0; si < sLen; si += 1) {
        if (prev[si] && matchSegment(seg, strSegs[si] as string)) {
          next[si + 1] = true;
        }
      }
    }
    prev = next;
  }

  return Boolean(prev[sLen]);
}

function matchesIncludeIf(
  condition: string,
  gitDir: string,
  configDir: string,
): boolean {
  let caseInsensitive = false;
  let rawPattern: string;
  if (condition.startsWith("gitdir:")) {
    rawPattern = condition.slice(7);
  } else if (condition.startsWith("gitdir/i:")) {
    caseInsensitive = true;
    rawPattern = condition.slice(9);
  } else {
    return false;
  }
  if (!rawPattern || rawPattern.length > MAX_PATTERN_LENGTH) return false;

  let pattern = toPosixSlashes(rawPattern);
  if (pattern.startsWith("~/")) {
    pattern = `${toPosixSlashes(homedir()).replace(/\/+$/, "")}/${pattern.slice(2)}`;
  } else if (pattern.startsWith("./")) {
    pattern = `${toPosixSlashes(configDir).replace(/\/+$/, "")}/${pattern.slice(2)}`;
  } else if (!pattern.startsWith("/") && !/^[A-Za-z]:\//.test(pattern)) {
    pattern = `**/${pattern}`;
  }
  if (pattern.endsWith("/")) pattern = `${pattern}**`;

  const target = toPosixSlashes(gitDir);
  const patNorm = caseInsensitive ? pattern.toLowerCase() : pattern;
  const targetNorm = caseInsensitive ? target.toLowerCase() : target;
  return matchPathSegments(patNorm.split("/"), targetNorm.split("/"));
}

function shouldIncludeIf(
  condition: string,
  gitDir: string,
  baseDir: string,
  budget: ConfigBudget,
): boolean {
  const cacheKey = `${baseDir}\0${condition}`;
  const cached = budget.includeIfCache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (budget.includeIfEvals >= MAX_INCLUDE_IF_EVALS) return false;
  budget.includeIfEvals += 1;
  const matched = matchesIncludeIf(condition, gitDir, baseDir);
  budget.includeIfCache.set(cacheKey, matched);
  return matched;
}

function loadConfigFile(
  filePath: string,
  gitDir: string,
  depth: number,
  activeStack: Set<string>,
  budget: ConfigBudget,
  out: GitConfigEntry[],
): void {
  if (
    depth > MAX_INCLUDE_DEPTH ||
    budget.totalEntries >= MAX_TOTAL_ENTRIES ||
    budget.bytesRead >= MAX_TOTAL_CONFIG_BYTES
  ) {
    return;
  }
  let realFile: string;
  try {
    realFile = realpathSync(filePath);
  } catch {
    return;
  }
  if (activeStack.has(realFile)) return;
  const maxBytes = Math.min(
    MAX_CONFIG_BYTES,
    MAX_TOTAL_CONFIG_BYTES - budget.bytesRead,
  );
  const file = readBoundedFile(realFile, maxBytes);
  if (file === null) return;
  budget.bytesRead += file.bytes;

  activeStack.add(realFile);
  try {
    const remainingEntries = MAX_TOTAL_ENTRIES - budget.totalEntries;
    if (remainingEntries <= 0) return;
    const parsed = parseGitConfig(file.text, remainingEntries);
    const baseDir = dirname(realFile);
    for (let idx = 0; idx < parsed.length; idx += 1) {
      if (budget.totalEntries >= MAX_TOTAL_ENTRIES) break;
      const entry = parsed[idx] as GitConfigEntry;
      out.push(entry);
      budget.totalEntries += 1;

      if (
        entry.section === "include" &&
        entry.subsection === null &&
        entry.key === "path" &&
        entry.value
      ) {
        if (budget.includeAttempts >= MAX_INCLUDE_ATTEMPTS) continue;
        budget.includeAttempts += 1;
        const inc = expandConfigPath(entry.value, baseDir);
        loadConfigFile(inc, gitDir, depth + 1, activeStack, budget, out);
      } else if (
        entry.section === "includeif" &&
        entry.subsection !== null &&
        entry.key === "path" &&
        entry.value &&
        shouldIncludeIf(entry.subsection, gitDir, baseDir, budget)
      ) {
        if (budget.includeAttempts >= MAX_INCLUDE_ATTEMPTS) continue;
        budget.includeAttempts += 1;
        const inc = expandConfigPath(entry.value, baseDir);
        loadConfigFile(inc, gitDir, depth + 1, activeStack, budget, out);
      }
    }
  } finally {
    activeStack.delete(realFile);
  }
}

function loadGlobalConfigEntries(gitDir: string): GitConfigEntry[] {
  const budget = createBudget();
  const globalEntries: GitConfigEntry[] = [];
  const globalOverride = process.env.GIT_CONFIG_GLOBAL;
  if (globalOverride !== undefined) {
    if (globalOverride !== "") {
      loadConfigFile(
        globalOverride,
        gitDir,
        0,
        new Set(),
        budget,
        globalEntries,
      );
    }
    return globalEntries;
  }
  const home = homedir();
  const xdgHome = process.env.XDG_CONFIG_HOME?.trim();
  const xdgConfig = xdgHome
    ? join(xdgHome, "git", "config")
    : join(home, ".config", "git", "config");
  loadConfigFile(xdgConfig, gitDir, 0, new Set(), budget, globalEntries);
  loadConfigFile(
    join(home, ".gitconfig"),
    gitDir,
    0,
    new Set(),
    budget,
    globalEntries,
  );
  return globalEntries;
}

function loadRepoConfig(
  gitDir: string,
  commonDir: string,
): {
  commonEntries: GitConfigEntry[];
  worktreeEntries: GitConfigEntry[];
} {
  const budget = createBudget();
  const commonEntries: GitConfigEntry[] = [];
  loadConfigFile(
    join(commonDir, "config"),
    gitDir,
    0,
    new Set(),
    budget,
    commonEntries,
  );
  let worktreeConfigEnabled = false;
  for (let i = 0; i < commonEntries.length; i += 1) {
    const e = commonEntries[i] as GitConfigEntry;
    if (
      e.section === "extensions" &&
      e.subsection === null &&
      e.key === "worktreeconfig"
    ) {
      const b = parseGitBool(e.value);
      if (b !== undefined) worktreeConfigEnabled = b;
    }
  }
  const worktreeEntries: GitConfigEntry[] = [];
  if (worktreeConfigEnabled) {
    loadConfigFile(
      join(gitDir, "config.worktree"),
      gitDir,
      0,
      new Set(),
      budget,
      worktreeEntries,
    );
  }
  return { commonEntries, worktreeEntries };
}

/**
 * Applies `url.<base>.insteadOf` rewrites in Git's exact precedence order:
 * prefixes are grouped by `<base>` in first-seen `<base>` order across
 * XDG -> `~/.gitconfig` -> repo config -> worktree config; strictly longest
 * matching prefix wins, and ties break in favor of the first-seen `<base>`.
 */
function applyInsteadOf(
  rawUrl: string,
  entryGroups: readonly (readonly GitConfigEntry[])[],
): string {
  const byBase = new Map<string, string[]>();
  for (let g = 0; g < entryGroups.length; g += 1) {
    const entries = entryGroups[g] as readonly GitConfigEntry[];
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i] as GitConfigEntry;
      if (
        e.section === "url" &&
        e.subsection !== null &&
        e.key === "insteadof" &&
        e.value.length > 0
      ) {
        let list = byBase.get(e.subsection);
        if (!list) {
          list = [];
          byBase.set(e.subsection, list);
        }
        list.push(e.value);
      }
    }
  }
  let bestPrefix = "";
  let bestReplacement: string | null = null;
  for (const [base, prefixes] of byBase) {
    for (let i = 0; i < prefixes.length; i += 1) {
      const prefix = prefixes[i] as string;
      if (prefix.length > bestPrefix.length && rawUrl.startsWith(prefix)) {
        bestPrefix = prefix;
        bestReplacement = base;
      }
    }
  }
  if (bestReplacement === null) return rawUrl;
  return `${bestReplacement}${rawUrl.slice(bestPrefix.length)}`;
}

function buildRepoInfo(
  checkoutDir: string | null,
  realCwd: string,
  gitDir: string,
  commonDir: string,
): GitRepoInfo {
  const { commonEntries, worktreeEntries } = loadRepoConfig(gitDir, commonDir);
  const isLinkedWorktree = gitDir !== commonDir;
  // In a linked worktree, core.worktree / core.bare in commonDir/config apply
  // to the primary checkout, not to the linked worktree.
  const coreGroups: readonly (readonly GitConfigEntry[])[] = isLinkedWorktree
    ? [worktreeEntries]
    : [commonEntries, worktreeEntries];

  let coreWorktree: string | undefined;
  let coreBare: boolean | undefined;
  for (let g = 0; g < coreGroups.length; g += 1) {
    const entries = coreGroups[g] as readonly GitConfigEntry[];
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i] as GitConfigEntry;
      if (e.section !== "core" || e.subsection !== null) continue;
      if (e.key === "worktree" && e.value) coreWorktree = e.value;
      else if (e.key === "bare") coreBare = parseGitBool(e.value);
    }
  }

  if (coreWorktree !== undefined) {
    // Explicit core.worktree must exist and be a directory; works even when cwd is inside `.git/`.
    const realWt = resolveRealDir(resolve(gitDir, coreWorktree));
    return { topLevel: realWt, gitDir, commonDir };
  }
  if (checkoutDir === null || isInside(gitDir, realCwd) || coreBare === true) {
    return { topLevel: null, gitDir, commonDir };
  }
  return { topLevel: checkoutDir, gitDir, commonDir };
}

/**
 * Pure-Node git repository discovery without spawning `git` (#6057).
 * Handles regular `.git` directories, linked worktrees (`.git` file with
 * `gitdir:` + `commondir`), submodules, `--separate-git-dir`, and bare repos.
 */
export function inspectGitRepo(startDir: string): GitRepoInfo | null {
  let realCwd: string;
  try {
    const st = statSync(startDir);
    if (!st.isDirectory()) return null;
    realCwd = realpathSync(startDir);
  } catch {
    return null;
  }

  let cur = realCwd;
  for (let depth = 0; depth < MAX_WALK_DEPTH; depth += 1) {
    const dotGit = join(cur, ".git");
    const kind = statKind(dotGit);
    if (kind === "file") {
      const pointerFile = readBoundedFile(dotGit, MAX_POINTER_BYTES);
      if (pointerFile === null) return null;
      const rawGitDir = parseGitdirPointer(pointerFile.text);
      if (rawGitDir === null) return null;
      const gitDir = resolveRealDir(resolve(cur, rawGitDir));
      if (gitDir === null) return null;
      const commonDir = resolveCommonDir(gitDir);
      if (commonDir === null) return null;
      if (!isGitDirectory(gitDir, commonDir)) return null;
      return buildRepoInfo(cur, realCwd, gitDir, commonDir);
    }
    if (kind === "dir") {
      const gitDir = resolveRealDir(dotGit);
      if (gitDir !== null) {
        const commonDir = resolveCommonDir(gitDir);
        if (commonDir !== null && isGitDirectory(gitDir, commonDir)) {
          return buildRepoInfo(cur, realCwd, gitDir, commonDir);
        }
      }
    }
    const selfCommon = resolveCommonDir(cur);
    if (selfCommon !== null && isGitDirectory(cur, selfCommon)) {
      return buildRepoInfo(null, realCwd, cur, selfCommon);
    }

    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

/** Pure-Node equivalent of `git -C <dir> rev-parse --show-toplevel`. */
export function gitRoot(dir: string): string | null {
  return inspectGitRepo(dir)?.topLevel ?? null;
}

/** Pure-Node equivalent of `git -C <dir> rev-parse --git-common-dir`. */
export function gitCommonDir(dir: string): string | null {
  return inspectGitRepo(dir)?.commonDir ?? null;
}

function firstRemoteUrl(
  entryGroups: readonly (readonly GitConfigEntry[])[],
  remoteName: string,
): string | null {
  for (let g = 0; g < entryGroups.length; g += 1) {
    const entries = entryGroups[g] as readonly GitConfigEntry[];
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i] as GitConfigEntry;
      if (
        e.section === "remote" &&
        e.subsection === remoteName &&
        e.key === "url" &&
        e.value.length > 0
      ) {
        return e.value;
      }
    }
  }
  return null;
}

/** Pure-Node equivalent of `git -C <dir> remote get-url <remoteName>`. */
export function gitRemote(dir: string, remoteName = "origin"): string | null {
  const repo = inspectGitRepo(dir);
  if (!repo) return null;
  // Parse repo/worktree config first under its own budget; if the repo does
  // not define `[remote "<name>"]` url, return null immediately (matching
  // `git remote get-url` returning `No such remote`).
  const { commonEntries, worktreeEntries } = loadRepoConfig(
    repo.gitDir,
    repo.commonDir,
  );
  const repoUrl = firstRemoteUrl([commonEntries, worktreeEntries], remoteName);
  if (repoUrl === null) return null;
  // Load global config under a separate budget: when both global and repo
  // define `remote.<name>.url`, Git returns the first seen across
  // global -> repo -> worktree, falling back to repoUrl if global has none.
  const globalEntries = loadGlobalConfigEntries(repo.gitDir);
  const rawUrl = firstRemoteUrl([globalEntries], remoteName) ?? repoUrl;
  return applyInsteadOf(rawUrl, [
    globalEntries,
    commonEntries,
    worktreeEntries,
  ]);
}
