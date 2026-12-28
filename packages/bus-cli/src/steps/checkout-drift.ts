import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Deps } from "../deps.ts";
import { findOnPath } from "../which.ts";

/** Short timeout so read-only git checks never stall `oa-bus doctor`. */
export const CHECKOUT_DRIFT_TIMEOUT_MS = 2_000;

/** Apple's `/usr/bin/git` is an `xcrun` stub that prompts to install CLT when none is present (#6057). */
const MACOS_CLT_GIT_STUB = "/usr/bin/git";
const MACOS_DEV_GIT_CANDIDATES = [
  "/var/db/xcode_select_link/usr/bin/git",
  "/Library/Developer/CommandLineTools/usr/bin/git",
  "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
];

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
};

/**
 * True when invoking `git` will not trigger the macOS Xcode Command Line Tools
 * install popup (#6057). On non-macOS platforms this always returns true.
 * On macOS, a non-`/usr/bin/git` binary on PATH (e.g. Homebrew) is always
 * usable; `/usr/bin/git` is usable only when a real developer directory
 * provides `usr/bin/git`. Pure filesystem check — never spawns any binary.
 */
export function hasUsableGit(opts: UsableGitOpts = {}): boolean {
  const platform = opts.platform ?? process.platform;
  if (!platform.startsWith("darwin")) return true;
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const resolved =
    opts.findGit !== undefined
      ? opts.findGit()
      : findOnPath("git", { platform, env });
  if (!resolved) return false;
  if (resolved !== MACOS_CLT_GIT_STUB) return true;
  const devDir = env.DEVELOPER_DIR?.trim();
  if (devDir && exists(join(devDir, "usr", "bin", "git"))) return true;
  return MACOS_DEV_GIT_CANDIDATES.some((p) => exists(p));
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
  if (!opts.skipFsProbe && (!hasGitAncestor(cwd) || !hasUsableGit(opts)))
    return undefined;
  const timeoutMs = opts.timeoutMs ?? CHECKOUT_DRIFT_TIMEOUT_MS;
  const gitOpts = {
    timeoutMs,
    env: { GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
  };

  const counts = await exec(
    "git",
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
    "git",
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
