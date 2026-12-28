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
/** Maximum nested `[include]` / `[includeIf]` depth. */
const MAX_INCLUDE_DEPTH = 10;
/** Maximum total included config files per lookup. */
const MAX_INCLUDE_COUNT = 32;
/** Maximum glob pattern length for `[includeIf "gitdir:..."]`. */
const MAX_PATTERN_LENGTH = 512;

const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export type GitRepoInfo = {
  /** Canonical working tree root, or null inside a bare repo or `.git` directory. */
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
function readBoundedFile(filePath: string, maxBytes: number): string | null {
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
    return buf.subarray(0, total).toString("utf8");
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

/** Parses a `.git` file (`gitdir: <path>`) matching git's `read_gitfile_gently`. */
function parseGitdirPointer(text: string): string | null {
  if (!text.startsWith("gitdir:")) return null;
  const raw = text
    .slice(7)
    .replace(/^[ \t]+/, "")
    .replace(/[\r\n]+$/, "");
  if (!raw || /[\r\n\0]/.test(raw)) return null;
  return raw;
}

function isValidHead(gitDir: string): boolean {
  const text = readBoundedFile(join(gitDir, "HEAD"), MAX_POINTER_BYTES);
  if (text === null) return false;
  const line = text.replace(/\r?\n$/, "");
  if (!line || /[\r\n\0]/.test(line)) return false;
  if (line.startsWith("ref:")) return line.slice(4).trim().length > 0;
  return HEX_OID_RE.test(line);
}

function resolveCommonDir(gitDir: string): string | null {
  const commonFile = join(gitDir, "commondir");
  const kind = statKind(commonFile);
  if (kind === "none") return gitDir;
  if (kind !== "file") return null;
  const text = readBoundedFile(commonFile, MAX_POINTER_BYTES);
  if (text === null) return null;
  const raw = text.replace(/[\r\n]+$/, "");
  if (!raw.trim() || /[\r\n\0]/.test(raw)) return null;
  return resolveRealDir(resolve(gitDir, raw));
}

function isGitDirectory(gitDir: string, commonDir: string): boolean {
  if (!isValidHead(gitDir)) return false;
  return isDir(join(commonDir, "objects")) || isDir(join(gitDir, "objects"));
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
export function parseGitConfig(text: string): GitConfigEntry[] {
  const entries: GitConfigEntry[] = [];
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

  while (i < len) {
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

function globToRegExp(
  pattern: string,
  caseInsensitive: boolean,
): RegExp | null {
  if (pattern.length > MAX_PATTERN_LENGTH) return null;
  let re = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i] as string;
    if (c === "*" && pattern[i + 1] === "*") {
      re += ".*";
      i += 1;
    } else if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re, caseInsensitive ? "i" : "");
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
  if (!rawPattern) return false;

  let pattern = toPosixSlashes(rawPattern);
  if (pattern.startsWith("~/")) {
    pattern = `${toPosixSlashes(homedir()).replace(/\/+$/, "")}/${pattern.slice(2)}`;
  } else if (pattern.startsWith("./")) {
    pattern = `${toPosixSlashes(configDir).replace(/\/+$/, "")}/${pattern.slice(2)}`;
  } else if (!pattern.startsWith("/") && !/^[A-Za-z]:\//.test(pattern)) {
    pattern = `**/${pattern}`;
  }
  if (pattern.endsWith("/")) pattern = `${pattern}**`;

  const re = globToRegExp(pattern, caseInsensitive);
  if (!re) return false;
  const target = toPosixSlashes(gitDir);
  return re.test(target) || re.test(`${target}/`);
}

function loadConfigFile(
  filePath: string,
  gitDir: string,
  depth: number,
  activeStack: Set<string>,
  counter: { count: number },
): GitConfigEntry[] {
  if (depth > MAX_INCLUDE_DEPTH || counter.count >= MAX_INCLUDE_COUNT)
    return [];
  let realFile: string;
  try {
    realFile = realpathSync(filePath);
  } catch {
    return [];
  }
  if (activeStack.has(realFile)) return [];
  const text = readBoundedFile(realFile, MAX_CONFIG_BYTES);
  if (text === null) return [];

  counter.count += 1;
  activeStack.add(realFile);
  try {
    const parsed = parseGitConfig(text);
    const out: GitConfigEntry[] = [];
    const baseDir = dirname(realFile);
    for (const entry of parsed) {
      out.push(entry);
      if (
        entry.section === "include" &&
        entry.subsection === null &&
        entry.key === "path" &&
        entry.value
      ) {
        const inc = expandConfigPath(entry.value, baseDir);
        out.push(
          ...loadConfigFile(inc, gitDir, depth + 1, activeStack, counter),
        );
      } else if (
        entry.section === "includeif" &&
        entry.subsection !== null &&
        entry.key === "path" &&
        entry.value &&
        matchesIncludeIf(entry.subsection, gitDir, baseDir)
      ) {
        const inc = expandConfigPath(entry.value, baseDir);
        out.push(
          ...loadConfigFile(inc, gitDir, depth + 1, activeStack, counter),
        );
      }
    }
    return out;
  } finally {
    activeStack.delete(realFile);
  }
}

function loadEffectiveConfig(
  gitDir: string,
  commonDir: string,
): {
  commonEntries: GitConfigEntry[];
  worktreeEntries: GitConfigEntry[];
  allEntries: GitConfigEntry[];
} {
  const counter = { count: 0 };
  const commonEntries = loadConfigFile(
    join(commonDir, "config"),
    gitDir,
    0,
    new Set(),
    counter,
  );
  let worktreeConfigEnabled = false;
  for (const e of commonEntries) {
    if (
      e.section === "extensions" &&
      e.subsection === null &&
      e.key === "worktreeconfig"
    ) {
      const b = parseGitBool(e.value);
      if (b !== undefined) worktreeConfigEnabled = b;
    }
  }
  const worktreeEntries =
    worktreeConfigEnabled && gitDir !== commonDir
      ? loadConfigFile(
          join(gitDir, "config.worktree"),
          gitDir,
          0,
          new Set(),
          counter,
        )
      : [];
  return {
    commonEntries,
    worktreeEntries,
    allEntries:
      worktreeEntries.length > 0
        ? [...commonEntries, ...worktreeEntries]
        : commonEntries,
  };
}

function applyInsteadOf(rawUrl: string, entries: GitConfigEntry[]): string {
  let bestPrefix = "";
  let bestReplacement: string | null = null;
  for (const e of entries) {
    if (
      e.section === "url" &&
      e.subsection !== null &&
      e.key === "insteadof" &&
      e.value.length > bestPrefix.length &&
      rawUrl.startsWith(e.value)
    ) {
      bestPrefix = e.value;
      bestReplacement = e.subsection;
    }
  }
  if (bestReplacement === null) return rawUrl;
  return `${bestReplacement}${rawUrl.slice(bestPrefix.length)}`;
}

function buildRepoInfo(
  checkoutDir: string,
  realCwd: string,
  gitDir: string,
  commonDir: string,
): GitRepoInfo {
  if (isInside(gitDir, realCwd)) {
    return { topLevel: null, gitDir, commonDir };
  }
  const { commonEntries, worktreeEntries } = loadEffectiveConfig(
    gitDir,
    commonDir,
  );
  const isLinkedWorktree = gitDir !== commonDir;
  // In a linked worktree, core.worktree / core.bare in commonDir/config apply
  // to the primary checkout, not to the linked worktree.
  const coreEntries = isLinkedWorktree
    ? worktreeEntries
    : [...commonEntries, ...worktreeEntries];

  let coreWorktree: string | undefined;
  let coreBare: boolean | undefined;
  for (const e of coreEntries) {
    if (e.section !== "core" || e.subsection !== null) continue;
    if (e.key === "worktree" && e.value) coreWorktree = e.value;
    else if (e.key === "bare") coreBare = parseGitBool(e.value);
  }

  let topLevel: string | null = checkoutDir;
  if (coreWorktree !== undefined) {
    const resolvedWt = resolve(gitDir, coreWorktree);
    try {
      topLevel = realpathSync(resolvedWt);
    } catch {
      topLevel = resolvedWt;
    }
  } else if (coreBare === true) {
    topLevel = null;
  }
  return { topLevel, gitDir, commonDir };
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
      const pointerText = readBoundedFile(dotGit, MAX_POINTER_BYTES);
      if (pointerText === null) return null;
      const rawGitDir = parseGitdirPointer(pointerText);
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
      return { topLevel: null, gitDir: cur, commonDir: selfCommon };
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

/** Pure-Node equivalent of `git -C <dir> remote get-url <remoteName>`. */
export function gitRemote(dir: string, remoteName = "origin"): string | null {
  const repo = inspectGitRepo(dir);
  if (!repo) return null;
  const { allEntries } = loadEffectiveConfig(repo.gitDir, repo.commonDir);
  let rawUrl: string | null = null;
  for (const e of allEntries) {
    if (
      e.section === "remote" &&
      e.subsection === remoteName &&
      e.key === "url" &&
      e.value.length > 0
    ) {
      rawUrl = e.value;
      break;
    }
  }
  if (rawUrl === null) return null;
  return applyInsteadOf(rawUrl, allEntries);
}
