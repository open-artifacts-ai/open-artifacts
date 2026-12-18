import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts/ops/sync-main-checkout.sh");

const tempDirs: string[] = [];
const makeTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();

const runSync = (target: string, env: Record<string, string> = {}) => {
  const r = spawnSync("bash", [script, target], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  const lines = (r.stdout ?? "").split("\n").filter((l) => l.length > 0);
  return {
    code: r.status ?? -1,
    out: r.stdout ?? "",
    err: r.stderr ?? "",
    lines,
  };
};

function setupRepos() {
  const base = makeTemp("oa-sync-3783-");
  const remote = join(base, "remote.git");
  const pusher = join(base, "pusher");
  const checkout = join(base, "checkout");

  git(base, "init", "--bare", "--initial-branch=main", remote);
  git(base, "clone", "--quiet", remote, pusher);
  git(pusher, "checkout", "-B", "main");
  writeFileSync(join(pusher, "file.txt"), "v1\n");
  git(pusher, "add", "file.txt");
  git(pusher, "commit", "-m", "init");
  git(pusher, "push", "-u", "origin", "main");

  git(base, "clone", "--quiet", remote, checkout);

  const pushCommit = (file: string, content: string, message: string) => {
    writeFileSync(join(pusher, file), content);
    git(pusher, "add", file);
    git(pusher, "commit", "-m", message);
    git(pusher, "push", "origin", "main");
    return git(pusher, "rev-parse", "HEAD");
  };

  return { base, remote, pusher, checkout, pushCommit };
}

describe("scripts/ops/sync-main-checkout.sh (#3783)", () => {
  it("never invokes git reset or git stash", () => {
    const codeLines = readFileSync(script, "utf8")
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");
    expect(codeLines).not.toMatch(/\bgit\b[^\n]*\b(reset|stash)\b/);
  });

  it("fast-forwards a clean main checkout and reports up to date on rerun", () => {
    const { checkout, pushCommit } = setupRepos();
    pushCommit("a.txt", "a\n", "commit a");
    const targetHead = pushCommit("b.txt", "b\n", "commit b");

    const r = runSync(checkout);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("fast-forwarded");
    expect(r.lines[0]).toContain("+2 commits");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(targetHead);
    expect(readFileSync(join(checkout, "b.txt"), "utf8")).toBe("b\n");

    const again = runSync(checkout);
    expect(again.code).toBe(0);
    expect(again.err).toBe("");
    expect(again.lines).toHaveLength(1);
    expect(again.lines[0]).toContain("up to date");
  });

  it("refuses dirty unstaged tree with one clear line and leaves files untouched", () => {
    const { checkout, pushCommit } = setupRepos();
    const beforeHead = git(checkout, "rev-parse", "HEAD");
    pushCommit("upstream.txt", "new\n", "upstream");
    writeFileSync(join(checkout, "file.txt"), "local-edit\n");

    const r = runSync(checkout);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("skipped");
    expect(r.lines[0]).toContain("dirty");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(readFileSync(join(checkout, "file.txt"), "utf8")).toBe(
      "local-edit\n",
    );
    expect(git(checkout, "stash", "list")).toBe("");
  });

  it("refuses dirty staged changes and leaves index untouched", () => {
    const { checkout, pushCommit } = setupRepos();
    const beforeHead = git(checkout, "rev-parse", "HEAD");
    pushCommit("upstream.txt", "new\n", "upstream");
    writeFileSync(join(checkout, "staged.txt"), "staged\n");
    git(checkout, "add", "staged.txt");

    const r = runSync(checkout);
    expect(r.code).toBe(0);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("dirty");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(git(checkout, "diff", "--cached", "--name-only")).toBe("staged.txt");
  });

  it("refuses untracked files and leaves them untouched", () => {
    const { checkout, pushCommit } = setupRepos();
    const beforeHead = git(checkout, "rev-parse", "HEAD");
    pushCommit("untracked.txt", "upstream-version\n", "colliding file");
    writeFileSync(join(checkout, "untracked.txt"), "keep-me\n");

    const r = runSync(checkout);
    expect(r.code).toBe(0);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("dirty");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(readFileSync(join(checkout, "untracked.txt"), "utf8")).toBe(
      "keep-me\n",
    );
  });

  it("refuses a non-main branch with one clear line", () => {
    const { checkout, pushCommit } = setupRepos();
    git(checkout, "checkout", "-b", "feat/work");
    const beforeHead = git(checkout, "rev-parse", "HEAD");
    pushCommit("upstream.txt", "new\n", "upstream");

    const r = runSync(checkout);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("skipped");
    expect(r.lines[0]).toContain("feat/work");
    expect(r.lines[0]).toContain("main");
    expect(git(checkout, "symbolic-ref", "--short", "HEAD")).toBe("feat/work");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
  });

  it("refuses detached HEAD with one clear line", () => {
    const { checkout, pushCommit } = setupRepos();
    const beforeHead = git(checkout, "rev-parse", "HEAD");
    git(checkout, "checkout", "--detach", beforeHead);
    pushCommit("upstream.txt", "new\n", "upstream");

    const r = runSync(checkout);
    expect(r.code).toBe(0);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("detached");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
  });

  it("refuses diverged main with one clear line and preserves local commit", () => {
    const { checkout, pushCommit } = setupRepos();
    pushCommit("upstream.txt", "upstream\n", "upstream commit");
    writeFileSync(join(checkout, "local.txt"), "local\n");
    git(checkout, "add", "local.txt");
    git(checkout, "commit", "-m", "local commit");
    const localHead = git(checkout, "rev-parse", "HEAD");

    const r = runSync(checkout);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("diverged");
    expect(r.lines[0]).toContain("1 ahead, 1 behind");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(localHead);
    expect(existsSync(join(checkout, "local.txt"))).toBe(true);
  });

  it("refuses ahead-only main without resetting", () => {
    const { checkout } = setupRepos();
    writeFileSync(join(checkout, "local.txt"), "local\n");
    git(checkout, "add", "local.txt");
    git(checkout, "commit", "-m", "local only");
    const localHead = git(checkout, "rev-parse", "HEAD");

    const r = runSync(checkout);
    expect(r.code).toBe(0);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("ahead");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(localHead);
  });

  it("exits cleanly with one clear line when offline / remote unreachable", () => {
    const { checkout } = setupRepos();
    const beforeHead = git(checkout, "rev-parse", "HEAD");
    git(checkout, "remote", "set-url", "origin", "/nonexistent/offline.git");

    const r = runSync(checkout);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("skipped");
    expect(r.lines[0]).toContain("could not fetch");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
  });

  it("exits cleanly with one clear line for a non-git directory or in-progress merge", () => {
    const plain = makeTemp("oa-sync-plain-");
    const r1 = runSync(plain);
    expect(r1.code).toBe(0);
    expect(r1.lines).toHaveLength(1);
    expect(r1.lines[0]).toContain("not a git checkout");

    const { checkout } = setupRepos();
    const head = git(checkout, "rev-parse", "HEAD");
    writeFileSync(join(checkout, ".git", "MERGE_HEAD"), `${head}\n`);
    const r2 = runSync(checkout);
    expect(r2.code).toBe(0);
    expect(r2.lines).toHaveLength(1);
    expect(r2.lines[0]).toContain("operation in progress");
  });

  it("refuses in-progress git sequencer (paused multi-commit cherry-pick/revert) in regular and linked worktrees", () => {
    const { base, checkout, pushCommit } = setupRepos();
    const beforeHead = git(checkout, "rev-parse", "HEAD");
    pushCommit("upstream.txt", "new\n", "upstream");

    mkdirSync(join(checkout, ".git", "sequencer"), { recursive: true });
    writeFileSync(join(checkout, ".git", "sequencer", "todo"), "pick abc123\n");

    const r1 = runSync(checkout);
    expect(r1.code).toBe(0);
    expect(r1.err).toBe("");
    expect(r1.lines).toHaveLength(1);
    expect(r1.lines[0]).toContain("operation in progress");
    expect(r1.lines[0]).toContain("sequencer");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);

    rmSync(join(checkout, ".git", "sequencer"), {
      recursive: true,
      force: true,
    });

    // Also verify linked worktree resolves sequencer via git rev-parse --git-path.
    const wt = join(base, "wt-main-copy");
    git(checkout, "worktree", "add", "-b", "wt-seq", wt);
    const wtSeqPath = git(wt, "rev-parse", "--git-path", "sequencer");
    mkdirSync(wtSeqPath, { recursive: true });
    const r2 = runSync(wt, { SYNC_BRANCH: "wt-seq" });
    expect(r2.code).toBe(0);
    expect(r2.lines).toHaveLength(1);
    expect(r2.lines[0]).toContain("operation in progress");
    expect(r2.lines[0]).toContain("sequencer");
  });

  it("refuses option-like, unconfigured, and raw URL SYNC_REMOTE values", () => {
    const { checkout, remote, pushCommit } = setupRepos();
    const beforeHead = git(checkout, "rev-parse", "HEAD");
    pushCommit("upstream.txt", "new\n", "upstream");

    for (const badRemote of [
      "--upload-pack=false",
      "-v",
      "https://example.com/repo.git",
      remote,
      "no-such-remote",
    ]) {
      const r = runSync(checkout, { SYNC_REMOTE: badRemote });
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(r.lines).toHaveLength(1);
      expect(r.lines[0]).toContain("skipped");
      expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
    }
  });

  it("sanitizes LF and CR in checkout paths so every output is strictly one line", () => {
    const { base, remote, pushCommit } = setupRepos();
    const weirdDir = join(base, "line1\nline2\rline3");
    git(base, "clone", "--quiet", remote, weirdDir);
    pushCommit("upstream.txt", "new\n", "upstream");

    // Refusal path (dirty) with LF/CR in path
    writeFileSync(join(weirdDir, "file.txt"), "dirty\n");
    const rSkip = runSync(weirdDir);
    expect(rSkip.code).toBe(0);
    expect(rSkip.err).toBe("");
    expect(rSkip.out.endsWith("\n")).toBe(true);
    expect(rSkip.out.slice(0, -1)).not.toContain("\n");
    expect(rSkip.out).not.toContain("\r");
    expect(rSkip.lines).toHaveLength(1);
    expect(rSkip.lines[0]).toContain("skipped");
    expect(rSkip.lines[0]).toContain("line1 line2 line3");

    // Clean fast-forward and up-to-date outputs with LF/CR in path
    git(weirdDir, "checkout", "--", "file.txt");
    const rFf = runSync(weirdDir);
    expect(rFf.code).toBe(0);
    expect(rFf.out.slice(0, -1)).not.toContain("\n");
    expect(rFf.out).not.toContain("\r");
    expect(rFf.lines).toHaveLength(1);
    expect(rFf.lines[0]).toContain("fast-forwarded");

    const rUpToDate = runSync(weirdDir);
    expect(rUpToDate.code).toBe(0);
    expect(rUpToDate.out.slice(0, -1)).not.toContain("\n");
    expect(rUpToDate.out).not.toContain("\r");
    expect(rUpToDate.lines).toHaveLength(1);
    expect(rUpToDate.lines[0]).toContain("up to date");
  });

  it("refuses post-fetch branch switch and mid-fetch operation start, and passes bounded fetch options", () => {
    const realGit = execFileSync("which", ["git"], {
      encoding: "utf8",
    }).trim();

    const makeShim = (
      mode: "switch-branch" | "start-sequencer",
      checkoutDir: string,
    ) => {
      const shimDir = makeTemp("oa-sync-git-shim-");
      const logFile = join(shimDir, "fetch-log.txt");
      const shimScript = join(shimDir, "git");
      const afterFetch =
        mode === "switch-branch"
          ? `"${realGit}" -C "${checkoutDir}" checkout --quiet -b feat/switched-mid-fetch`
          : `mkdir -p "${checkoutDir}/.git/sequencer"`;
      writeFileSync(
        shimScript,
        `#!/usr/bin/env bash
set -euo pipefail
is_fetch=0
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    is_fetch=1
    break
  fi
done
if [ "$is_fetch" -eq 1 ]; then
  printf 'ARGS:%s\\nSSH:%s\\n' "$*" "\${GIT_SSH_COMMAND:-}" > "${logFile}"
  "${realGit}" "$@"
  ${afterFetch}
  exit 0
fi
exec "${realGit}" "$@"
`,
      );
      chmodSync(shimScript, 0o755);
      return { shimDir, logFile };
    };

    // Case 1: branch switched during git fetch
    {
      const { checkout, pushCommit } = setupRepos();
      const beforeHead = git(checkout, "rev-parse", "HEAD");
      pushCommit("upstream.txt", "new\n", "upstream");

      const { shimDir, logFile } = makeShim("switch-branch", checkout);
      const env = { ...process.env };
      delete env.GIT_SSH_COMMAND;
      delete env.GIT_SSH;
      const r = spawnSync("bash", [script, checkout], {
        encoding: "utf8",
        env: { ...env, PATH: `${shimDir}:${process.env.PATH ?? ""}` },
      });
      const lines = (r.stdout ?? "").split("\n").filter((l) => l.length > 0);
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("skipped");
      expect(lines[0]).toContain("feat/switched-mid-fetch");
      expect(git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(
        "feat/switched-mid-fetch",
      );
      expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(beforeHead);

      const log = readFileSync(logFile, "utf8");
      expect(log).toContain("http.lowSpeedLimit=1");
      expect(log).toContain("http.lowSpeedTime=15");
      expect(log).toContain(
        "fetch --quiet -- origin +refs/heads/main:refs/remotes/origin/main",
      );
      expect(log).toContain("ConnectTimeout=10");
      expect(log).toContain("ServerAliveInterval=5");
      expect(log).toContain("ServerAliveCountMax=3");
    }

    // Case 2: git sequencer started during git fetch
    {
      const { checkout, pushCommit } = setupRepos();
      const beforeHead = git(checkout, "rev-parse", "HEAD");
      pushCommit("upstream.txt", "new\n", "upstream");

      const { shimDir } = makeShim("start-sequencer", checkout);
      const r = runSync(checkout, {
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
      });
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(r.lines).toHaveLength(1);
      expect(r.lines[0]).toContain("skipped");
      expect(r.lines[0]).toContain("operation in progress");
      expect(r.lines[0]).toContain("sequencer");
      expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
    }
  });

  it("normalizes zero SYNC_FETCH_TIMEOUT values like 00 to 15 and strips leading zeros on positive values", () => {
    const realGit = execFileSync("which", ["git"], {
      encoding: "utf8",
    }).trim();
    const { checkout, pushCommit } = setupRepos();
    pushCommit("upstream.txt", "new\n", "upstream");

    const shimDir = makeTemp("oa-sync-timeout-shim-");
    const logFile = join(shimDir, "fetch-log.txt");
    const shimScript = join(shimDir, "git");
    writeFileSync(
      shimScript,
      `#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    printf '%s\\n' "$*" > "${logFile}"
    break
  fi
done
exec "${realGit}" "$@"
`,
    );
    chmodSync(shimScript, 0o755);

    for (const zeroVal of ["0", "00", "000"]) {
      const r = runSync(checkout, {
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
        SYNC_FETCH_TIMEOUT: zeroVal,
      });
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(readFileSync(logFile, "utf8")).toContain("http.lowSpeedTime=15");
    }

    const rLeading = runSync(checkout, {
      PATH: `${shimDir}:${process.env.PATH ?? ""}`,
      SYNC_FETCH_TIMEOUT: "08",
    });
    expect(rLeading.code).toBe(0);
    expect(rLeading.err).toBe("");
    expect(readFileSync(logFile, "utf8")).toContain("http.lowSpeedTime=8");
  });

  it("preserves core.sshCommand, GIT_SSH, and GIT_SSH_COMMAND without overwriting with fallback", () => {
    const realGit = execFileSync("which", ["git"], {
      encoding: "utf8",
    }).trim();

    const makeSshInspectShim = () => {
      const shimDir = makeTemp("oa-sync-ssh-shim-");
      const logFile = join(shimDir, "ssh-env.txt");
      const shimScript = join(shimDir, "git");
      writeFileSync(
        shimScript,
        `#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    printf 'GIT_SSH_COMMAND_SET=%s\\nGIT_SSH_COMMAND=%s\\nGIT_SSH=%s\\n' "\${GIT_SSH_COMMAND+yes}" "\${GIT_SSH_COMMAND:-}" "\${GIT_SSH:-}" > "${logFile}"
    break
  fi
done
exec "${realGit}" "$@"
`,
      );
      chmodSync(shimScript, 0o755);
      return { shimDir, logFile };
    };

    const cleanBaseEnv = () => {
      const env = { ...process.env };
      delete env.GIT_SSH_COMMAND;
      delete env.GIT_SSH;
      return env;
    };

    // Case 1: core.sshCommand configured in git config -> GIT_SSH_COMMAND must stay unset
    {
      const { checkout, pushCommit } = setupRepos();
      pushCommit("upstream.txt", "v2\n", "upstream");
      git(checkout, "config", "core.sshCommand", "ssh -i /custom/id_ed25519");
      const { shimDir, logFile } = makeSshInspectShim();
      const r = spawnSync("bash", [script, checkout], {
        encoding: "utf8",
        env: {
          ...cleanBaseEnv(),
          PATH: `${shimDir}:${process.env.PATH ?? ""}`,
        },
      });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
      const log = readFileSync(logFile, "utf8");
      expect(log).toContain("GIT_SSH_COMMAND_SET=\n");
      expect(log).not.toContain("BatchMode=yes");
    }

    // Case 2: GIT_SSH set in env -> GIT_SSH_COMMAND must stay unset and GIT_SSH preserved
    {
      const { checkout, pushCommit } = setupRepos();
      pushCommit("upstream.txt", "v2\n", "upstream");
      const { shimDir, logFile } = makeSshInspectShim();
      const r = spawnSync("bash", [script, checkout], {
        encoding: "utf8",
        env: {
          ...cleanBaseEnv(),
          GIT_SSH: "/usr/local/bin/custom-ssh",
          PATH: `${shimDir}:${process.env.PATH ?? ""}`,
        },
      });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
      const log = readFileSync(logFile, "utf8");
      expect(log).toContain("GIT_SSH_COMMAND_SET=\n");
      expect(log).toContain("GIT_SSH=/usr/local/bin/custom-ssh\n");
      expect(log).not.toContain("BatchMode=yes");
    }

    // Case 3: GIT_SSH_COMMAND set in env -> preserved verbatim
    {
      const { checkout, pushCommit } = setupRepos();
      pushCommit("upstream.txt", "v2\n", "upstream");
      const { shimDir, logFile } = makeSshInspectShim();
      const r = spawnSync("bash", [script, checkout], {
        encoding: "utf8",
        env: {
          ...cleanBaseEnv(),
          GIT_SSH_COMMAND: "ssh -F /custom/ssh_config",
          PATH: `${shimDir}:${process.env.PATH ?? ""}`,
        },
      });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
      const log = readFileSync(logFile, "utf8");
      expect(log).toContain("GIT_SSH_COMMAND_SET=yes\n");
      expect(log).toContain("GIT_SSH_COMMAND=ssh -F /custom/ssh_config\n");
      expect(log).not.toContain("BatchMode=yes");
    }
  });

  it("fast-forwards cleanly and still refuses divergence when remote.origin.fetch has a custom refspec", () => {
    const { checkout, pushCommit } = setupRepos();
    git(
      checkout,
      "config",
      "remote.origin.fetch",
      "+refs/heads/release/*:refs/remotes/origin/release/*",
    );
    const targetHead = pushCommit("custom-refspec.txt", "ok\n", "upstream");

    const r = runSync(checkout);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("fast-forwarded");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(targetHead);
    expect(git(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(
      targetHead,
    );

    // Local divergence is still refused under custom remote.origin.fetch
    pushCommit("upstream2.txt", "up2\n", "upstream 2");
    writeFileSync(join(checkout, "local.txt"), "local\n");
    git(checkout, "add", "local.txt");
    git(checkout, "commit", "-m", "local diverge");
    const localHead = git(checkout, "rev-parse", "HEAD");

    const rDiv = runSync(checkout);
    expect(rDiv.code).toBe(0);
    expect(rDiv.err).toBe("");
    expect(rDiv.lines).toHaveLength(1);
    expect(rDiv.lines[0]).toContain("diverged");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(localHead);
  });

  it("bounds stalled fetches with the bash watchdog when neither timeout nor gtimeout is available", () => {
    const realGit = execFileSync("which", ["git"], {
      encoding: "utf8",
    }).trim();
    const { checkout } = setupRepos();
    const beforeHead = git(checkout, "rev-parse", "HEAD");

    const binDir = makeTemp("oa-sync-no-timeout-bin-");
    for (const tool of [
      "bash",
      "env",
      "tr",
      "sed",
      "wc",
      "mktemp",
      "sleep",
      "cat",
      "rm",
    ]) {
      const toolPath = execFileSync("which", [tool], {
        encoding: "utf8",
      }).trim();
      symlinkSync(toolPath, join(binDir, tool));
    }
    const fifo = join(binDir, "hang.fifo");
    execFileSync("mkfifo", [fifo]);
    const shimGit = join(binDir, "git");
    writeFileSync(
      shimGit,
      `#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    exec 3<>"${fifo}"
    read -r <&3
    exit 0
  fi
done
exec "${realGit}" "$@"
`,
    );
    chmodSync(shimGit, 0o755);

    const r = runSync(checkout, {
      PATH: binDir,
      SYNC_FETCH_TIMEOUT: "1",
    });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("skipped");
    expect(r.lines[0]).toContain("timed out after 1s");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
  });

  it("aborts before invoking git fetch when watchdog mktemp -d fails", () => {
    const realGit = execFileSync("which", ["git"], {
      encoding: "utf8",
    }).trim();
    const { checkout, pushCommit } = setupRepos();
    const beforeHead = git(checkout, "rev-parse", "HEAD");
    pushCommit("upstream.txt", "new\n", "upstream");

    const binDir = makeTemp("oa-sync-mktemp-fail-bin-");
    for (const tool of ["bash", "env", "tr", "sed", "wc", "cat", "rm"]) {
      const toolPath = execFileSync("which", [tool], {
        encoding: "utf8",
      }).trim();
      symlinkSync(toolPath, join(binDir, tool));
    }

    const failingMktemp = join(binDir, "mktemp");
    writeFileSync(failingMktemp, "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(failingMktemp, 0o755);

    const fetchMarker = join(binDir, "fetch-invoked");
    const shimGit = join(binDir, "git");
    writeFileSync(
      shimGit,
      `#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    : > "${fetchMarker}"
    exit 0
  fi
done
exec "${realGit}" "$@"
`,
    );
    chmodSync(shimGit, 0o755);

    const r = runSync(checkout, {
      PATH: binDir,
      SYNC_FETCH_TIMEOUT: "1",
    });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("skipped");
    expect(r.lines[0]).toContain("could not fetch");
    expect(r.lines[0]).toContain("temporary directory");
    expect(existsSync(fetchMarker)).toBe(false);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
  });
});
