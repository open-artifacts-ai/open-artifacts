import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Deps } from "../deps.ts";
import { findOnPath } from "../which.ts";

/** Short timeout so read-only git checks never stall `oa-bus doctor`. */
export const CHECKOUT_DRIFT_TIMEOUT_MS = 2_000;

/** Apple's `/usr/bin/git` is an `xcrun` stub that prompts to install CLT when none is present (#6057). */
const MACOS_CLT_GIT_STUBS = new Set(["/usr/bin/git", "/private/usr/bin/git"]);
const MACOS_DEV_GIT_CANDIDATES = [
  "/var/db/xcode_select_link/usr/bin/git",
  "/Library/Developer/CommandLineTools/usr/bin/git",
  "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
];

function isMacOsCltStubPath(p: string): boolean {
  return MACOS_CLT_GIT_STUBS.has(resolve(p).toLowerCase());
}

export type CheckoutDrift = {
  behind: number;
  ahead: number;
  /** Current branch name, or undefined when HEAD is detached. */
  branch?: string;
};

export type UsableGitOpts = {
  platform?: string;
  env?: Record<string, string | undefined>;
  findGit?: () => string | undefined;
  exists?: (p: string) => boolean;
  realpath?: (p: string) => string;
};

/** Canonicalizes `p` via `realpath`; fails closed (`null`) on any error. */
function canonicalizeStrict(
  p: string,
  realpath: (p: string) => string,
): string | null {
  try {
    return realpath(p);
  } catch {
    return null;
  }
}

function resolveRealNonStubGit(
  candidate: string,
  exists: (p: string) => boolean,
  realpath: (p: string) => string,
): string | null {
  if (!exists(candidate)) return null;
  if (isMacOsCltStubPath(candidate)) return null;
  const canonical = canonicalizeStrict(candidate, realpath);
  if (canonical === null || isMacOsCltStubPath(canonical)) return null;
  return canonical;
}

/**
 * Resolves `git` once to a verified canonical binary path that will not trigger
 * the macOS Xcode Command Line Tools install popup (#6057), or returns `null`
 * if no usable `git` binary is available. Pure filesystem check — never spawns
 * any binary and fails closed if `realpath` errors.
 *
 * On macOS:
 * - Canonicalizes each candidate once via `realpath` (failing closed on error).
 * - Case-insensitively rejects `/usr/bin/git` and `/private/usr/bin/git` (and
 *   any symlink resolving to them), unless a real developer directory provides
 *   a non-stub `usr/bin/git` (returning that single canonical binary path).
 * - If `DEVELOPER_DIR` is explicitly set (non-empty), only `$DEVELOPER_DIR/usr/bin/git`
 *   is checked (matching `xcrun` precedence; e.g. `DEVELOPER_DIR=/` is rejected).
 * - Otherwise checks `/var/db/xcode_select_link`, CommandLineTools, and Xcode.app.
 */
export function resolveUsableGit(opts: UsableGitOpts = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const realpath = opts.realpath ?? realpathSync;
  const resolved =
    opts.findGit !== undefined
      ? opts.findGit()
      : findOnPath("git", { platform, env });

  if (!platform.startsWith("darwin")) {
    return resolved ?? null;
  }

  if (!resolved) return null;
  const lexicalIsStub = isMacOsCltStubPath(resolved);
  const canonical = canonicalizeStrict(resolved, realpath);
  if (canonical === null) return null;
  if (!lexicalIsStub && !isMacOsCltStubPath(canonical)) {
    return canonical;
  }

  const devDir = env.DEVELOPER_DIR?.trim();
  if (devDir) {
    return resolveRealNonStubGit(
      join(devDir, "usr", "bin", "git"),
      exists,
      realpath,
    );
  }

  for (const candidate of MACOS_DEV_GIT_CANDIDATES) {
    const usable = resolveRealNonStubGit(candidate, exists, realpath);
    if (usable) return usable;
  }
  return null;
}

/** True when a usable non-stub `git` binary can be resolved without triggering macOS CLT. */
export function hasUsableGit(opts: UsableGitOpts = {}): boolean {
  return resolveUsableGit(opts) !== null;
}

/**
 * True when `cwd` exists and sits inside a directory tree containing `.git`
 * (file or directory, covering both regular checkouts and git worktrees).
 */
export function hasGitAncestor(cwd: string): boolean {
  if (!existsSync(cwd)) return false;
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Read-only check of how far the current git checkout is behind local
 * `refs/remotes/origin/main` (#3783). Never fetches, never mutates the repo,
 * never prompts (including avoiding the macOS Xcode CLT stub, #6057), and
 * returns undefined outside git or when `origin/main` is absent or git
 * fails/times out.
 */
export async function checkCheckoutDrift(
  cwd: string,
  exec: Deps["exec"],
  opts: { timeoutMs?: number; skipFsProbe?: boolean } & UsableGitOpts = {},
): Promise<CheckoutDrift | undefined> {
  if (!opts.skipFsProbe && !hasGitAncestor(cwd)) return undefined;
  const gitBin = opts.skipFsProbe
    ? (resolveUsableGit(opts) ?? "git")
    : resolveUsableGit(opts);
  if (!gitBin) return undefined;

  const timeoutMs = opts.timeoutMs ?? CHECKOUT_DRIFT_TIMEOUT_MS;
  const gitOpts = {
    timeoutMs,
    env: { GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
  };

  const counts = await exec(
    gitBin,
    [
      "-C",
      cwd,
      "rev-list",
      "--left-right",
      "--count",
      "HEAD...refs/remotes/origin/main",
    ],
    gitOpts,
  );
  if (counts.code !== 0) return undefined;
  const m = counts.stdout.trim().match(/^(\d+)\s+(\d+)$/);
  if (!m) return undefined;

  const ahead = Number(m[1]);
  const behind = Number(m[2]);

  const branchRes = await exec(
    gitBin,
    ["-C", cwd, "symbolic-ref", "--quiet", "--short", "HEAD"],
    gitOpts,
  );
  const branch =
    branchRes.code === 0 && branchRes.stdout.trim()
      ? branchRes.stdout.trim()
      : undefined;

  return {
    ahead,
    behind,
    ...(branch !== undefined ? { branch } : {}),
  };
}
