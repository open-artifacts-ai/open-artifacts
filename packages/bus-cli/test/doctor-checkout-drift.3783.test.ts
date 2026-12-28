import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { realDeps } from "../src/deps.ts";
import {
  CHECKOUT_DRIFT_TIMEOUT_MS,
  checkCheckoutDrift,
  hasUsableGit,
  resolveUsableGit,
} from "../src/steps/checkout-drift.ts";
import { fakeCtx, HUB, LABEL, status, TOKEN } from "./fake.ts";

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

function setupGitPair() {
  const base = makeTemp("oa-doctor-drift-");
  const remote = join(base, "remote.git");
  const pusher = join(base, "pusher");
  const checkout = join(base, "checkout");

  git(base, "init", "--bare", "--initial-branch=main", remote);
  git(base, "clone", "--quiet", remote, pusher);
  git(pusher, "checkout", "-B", "main");
  writeFileSync(join(pusher, "README.md"), "v1\n");
  git(pusher, "add", "README.md");
  git(pusher, "commit", "-m", "init");
  git(pusher, "push", "-u", "origin", "main");

  git(base, "clone", "--quiet", remote, checkout);

  const pushCommit = (file: string, content: string, msg: string) => {
    writeFileSync(join(pusher, file), content);
    git(pusher, "add", file);
    git(pusher, "commit", "-m", msg);
    git(pusher, "push", "origin", "main");
  };

  return { base, remote, pusher, checkout, pushCommit };
}

function setupDoctorCtx(
  cwd: string,
  exec: typeof realDeps.exec = realDeps.exec,
) {
  const ctx = fakeCtx({
    cwd,
    exec,
    nodeVersion: "v22.11.0",
    service: {
      kind: "systemd",
      ensure: async () => ({}),
      remove: async () => ({}),
      cli: () => ["oa-bus"],
      argv: () => ["node", "/home/u/.oa-bus/bin/dist/index.js"],
    },
    status: vi.fn(async () => status()),
    fetch: vi.fn(async () =>
      Response.json({ ok: true }),
    ) as unknown as typeof fetch,
  });
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({ hub: HUB, machine_token: TOKEN, label: LABEL }),
    { mode: 0o600 },
  );
  return ctx;
}

describe("oa-bus doctor checkout-drift check (#3783)", () => {
  it("reports when checkout is behind origin/main without mutating the repo", async () => {
    const { checkout, pushCommit } = setupGitPair();
    const beforeHead = git(checkout, "rev-parse", "HEAD");
    pushCommit("a.txt", "a\n", "one");
    pushCommit("b.txt", "b\n", "two");
    // Simulate origin/main ref updated in shared git dir (e.g. by worktree fetch).
    git(checkout, "fetch", "--quiet", "origin", "main");

    const ctx = setupDoctorCtx(checkout);
    const code = await doctor(ctx);
    expect(code).toBe(0);
    const out = ctx.all().join("\n");
    expect(out).toContain("Checkout is 2 commits behind origin/main (on main)");
    expect(out).toContain("git merge --ff-only origin/main");
    // Strictly read-only: HEAD did not move.
    expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead);
  });

  it("reports singular commit count on a feature branch", async () => {
    const { checkout, pushCommit } = setupGitPair();
    git(checkout, "checkout", "-b", "feat/work");
    pushCommit("a.txt", "a\n", "one");
    git(checkout, "fetch", "--quiet", "origin", "main");

    const ctx = setupDoctorCtx(checkout);
    const code = await doctor(ctx);
    expect(code).toBe(0);
    const out = ctx.all().join("\n");
    expect(out).toContain(
      "Checkout is 1 commit behind origin/main (on feat/work)",
    );
    expect(out).not.toContain("git merge --ff-only origin/main");
  });

  it("reports detached HEAD when behind origin/main", async () => {
    const { checkout, pushCommit } = setupGitPair();
    const head = git(checkout, "rev-parse", "HEAD");
    git(checkout, "checkout", "--detach", head);
    pushCommit("a.txt", "a\n", "one");
    git(checkout, "fetch", "--quiet", "origin", "main");

    const ctx = setupDoctorCtx(checkout);
    expect(await doctor(ctx)).toBe(0);
    expect(ctx.all().join("\n")).toContain(
      "Checkout is 1 commit behind origin/main (detached HEAD)",
    );
  });

  it("reports up to date when checkout matches origin/main, including from a subdirectory", async () => {
    const { checkout } = setupGitPair();
    const nested = join(checkout, "packages", "sub");
    mkdirSync(nested, { recursive: true });

    const ctx = setupDoctorCtx(nested);
    const code = await doctor(ctx);
    expect(code).toBe(0);
    expect(ctx.all().join("\n")).toContain(
      "Checkout is up to date with origin/main (on main)",
    );
  });

  it("works inside a linked git worktree (.git file)", async () => {
    const { base, checkout, pushCommit } = setupGitPair();
    const wt = join(base, "wt-feature");
    git(checkout, "worktree", "add", "-b", "wt/branch", wt);
    pushCommit("a.txt", "a\n", "one");
    git(checkout, "fetch", "--quiet", "origin", "main");

    const ctx = setupDoctorCtx(wt);
    expect(await doctor(ctx)).toBe(0);
    expect(ctx.all().join("\n")).toContain(
      "Checkout is 1 commit behind origin/main (on wt/branch)",
    );
  });

  it("skips gracefully when origin/main ref does not exist", async () => {
    const repo = makeTemp("oa-doctor-no-origin-");
    git(repo, "init", "--initial-branch=main");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-m", "init");

    const ctx = setupDoctorCtx(repo);
    expect(await doctor(ctx)).toBe(0);
    expect(ctx.all().join("\n")).not.toContain("origin/main");
  });

  it("skips gracefully outside a git repo without invoking git", async () => {
    const plain = makeTemp("oa-doctor-non-git-");
    const exec = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
    const ctx = setupDoctorCtx(plain, exec);
    expect(await doctor(ctx)).toBe(0);
    expect(ctx.all().join("\n")).not.toContain("origin/main");
    expect(exec).not.toHaveBeenCalled();
  });

  it("uses a short timeout and skips gracefully when git fails or times out", async () => {
    const repo = makeTemp("oa-doctor-timeout-");
    mkdirSync(join(repo, ".git"));
    const exec = vi.fn(async () => ({
      code: 1,
      stdout: "",
      stderr: "timed out after 2000 ms",
    }));

    const drift = await checkCheckoutDrift(repo, exec);
    expect(drift).toBeUndefined();
    expect(exec).toHaveBeenCalledOnce();
    const [cmd, args, opts] = exec.mock.calls[0] as unknown as [
      string,
      string[],
      { timeoutMs?: number; env?: Record<string, string> },
    ];
    expect(isAbsolute(cmd)).toBe(true);
    expect(basename(cmd).toLowerCase()).toMatch(/^git(?:\.exe)?$/);
    expect(args).toContain("rev-list");
    expect(opts.timeoutMs).toBe(CHECKOUT_DRIFT_TIMEOUT_MS);
    expect(opts.timeoutMs).toBeLessThanOrEqual(5_000);
    expect(opts.env?.GIT_TERMINAL_PROMPT).toBe("0");
    expect(opts.env?.GIT_NO_LAZY_FETCH).toBe("1");
  });

  it("sets GIT_NO_LAZY_FETCH=1 and GIT_TERMINAL_PROMPT=0 on every git subprocess call", async () => {
    const repo = makeTemp("oa-doctor-lazy-fetch-");
    mkdirSync(join(repo, ".git"));
    const exec = vi
      .fn()
      .mockResolvedValueOnce({ code: 0, stdout: "0\t3\n", stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "main\n", stderr: "" });

    const drift = await checkCheckoutDrift(repo, exec);
    expect(drift).toEqual({ ahead: 0, behind: 3, branch: "main" });
    expect(exec).toHaveBeenCalledTimes(2);
    for (const call of exec.mock.calls) {
      const [, , opts] = call as [
        string,
        string[],
        { timeoutMs?: number; env?: Record<string, string> },
      ];
      expect(opts.env?.GIT_TERMINAL_PROMPT).toBe("0");
      expect(opts.env?.GIT_NO_LAZY_FETCH).toBe("1");
    }
  });

  it("skips git on macOS when /usr/bin/git is only the Apple Xcode CLT stub (#6057)", async () => {
    const repo = makeTemp("oa-doctor-macos-clt-");
    mkdirSync(join(repo, ".git"));
    const exec = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));

    expect(
      resolveUsableGit({
        platform: "darwin",
        env: { PATH: "/usr/bin:/bin" },
        findGit: () => "/usr/bin/git",
        exists: () => false,
        realpath: (p) => p,
      }),
    ).toBeNull();
    expect(
      hasUsableGit({
        platform: "darwin",
        env: { PATH: "/usr/bin:/bin" },
        findGit: () => "/usr/bin/git",
        exists: () => false,
        realpath: (p) => p,
      }),
    ).toBe(false);

    const drift = await checkCheckoutDrift(repo, exec, {
      platform: "darwin",
      env: { PATH: "/usr/bin:/bin" },
      findGit: () => "/usr/bin/git",
      exists: () => false,
      realpath: (p) => p,
    });
    expect(drift).toBeUndefined();
    expect(exec).not.toHaveBeenCalled();

    // Symlink on PATH pointing to /usr/bin/git is rejected on macOS without CLT.
    expect(
      resolveUsableGit({
        platform: "darwin",
        env: { PATH: "/tmp/fakebin:/usr/bin" },
        findGit: () => "/tmp/fakebin/git",
        exists: () => false,
        realpath: (p) => (p === "/tmp/fakebin/git" ? "/usr/bin/git" : p),
      }),
    ).toBeNull();

    // Real filesystem symlink on PATH pointing to `/usr/bin/git` (if present on host)
    // is rejected via realpathSync on simulated darwin.
    if (process.platform !== "win32") {
      const binDir = makeTemp("oa-doctor-symbin-");
      const symGit = join(binDir, "git");
      symlinkSync("/usr/bin/git", symGit);
      const driftViaSym = await checkCheckoutDrift(repo, exec, {
        platform: "darwin",
        env: { PATH: binDir },
        findGit: () => symGit,
        exists: () => false,
        realpath: (p) => (p === symGit ? "/usr/bin/git" : realpathSync(p)),
      });
      expect(driftViaSym).toBeUndefined();
      expect(exec).not.toHaveBeenCalled();

      // Failing realpath on a symlink to /usr/bin/git must fail closed (never
      // fall back to lexical resolve) and never invoke exec.
      const throwingRealpath = () => {
        throw new Error("EACCES");
      };
      expect(
        resolveUsableGit({
          platform: "darwin",
          env: { PATH: binDir },
          findGit: () => symGit,
          exists: () => true,
          realpath: throwingRealpath,
        }),
      ).toBeNull();
      const driftFailClosed = await checkCheckoutDrift(repo, exec, {
        platform: "darwin",
        env: { PATH: binDir },
        findGit: () => symGit,
        exists: () => true,
        realpath: throwingRealpath,
      });
      expect(driftFailClosed).toBeUndefined();
      expect(exec).not.toHaveBeenCalled();
    }

    // Case-insensitive macOS APFS/HFS+ spellings of the Apple stub (e.g. /USR/BIN/git,
    // /Private/Usr/Bin/Git) must also be rejected without invoking exec.
    expect(
      resolveUsableGit({
        platform: "darwin",
        env: { PATH: "/USR/BIN" },
        findGit: () => "/USR/BIN/git",
        exists: () => false,
        realpath: (p) => p,
      }),
    ).toBeNull();
    const driftUpperStub = await checkCheckoutDrift(repo, exec, {
      platform: "darwin",
      env: { PATH: "/USR/BIN" },
      findGit: () => "/USR/BIN/git",
      exists: () => false,
      realpath: (p) => p,
    });
    expect(driftUpperStub).toBeUndefined();
    expect(exec).not.toHaveBeenCalled();

    // /private/usr/bin/git (any casing) is also rejected as the Apple stub.
    expect(
      resolveUsableGit({
        platform: "darwin",
        env: { PATH: "/usr/bin", DEVELOPER_DIR: "/Private" },
        findGit: () => "/usr/bin/git",
        exists: () => true,
        realpath: (p) => p,
      }),
    ).toBeNull();

    // DEVELOPER_DIR=/ resolves to /usr/bin/git (the stub) and must be rejected
    // without falling through to other developer dir candidates.
    expect(
      resolveUsableGit({
        platform: "darwin",
        env: { PATH: "/usr/bin", DEVELOPER_DIR: "/" },
        findGit: () => "/usr/bin/git",
        exists: (p) =>
          p === "/usr/bin/git" ||
          p === "/Library/Developer/CommandLineTools/usr/bin/git",
        realpath: (p) => p,
      }),
    ).toBeNull();

    // Non-stub git (Homebrew) and real developer dirs return verified absolute paths
    // and pass that exact absolute binary path to BOTH exec calls (never bare "git").
    expect(
      resolveUsableGit({
        platform: "darwin",
        env: { PATH: "/opt/homebrew/bin:/usr/bin" },
        findGit: () => "/opt/homebrew/bin/git",
        exists: () => false,
        realpath: (p) =>
          p === "/opt/homebrew/bin/git"
            ? "/opt/homebrew/Cellar/git/2.47.0/bin/git"
            : p,
      }),
    ).toBe("/opt/homebrew/Cellar/git/2.47.0/bin/git");

    expect(
      resolveUsableGit({
        platform: "darwin",
        env: { PATH: "/usr/bin" },
        findGit: () => "/usr/bin/git",
        exists: (p) => p === "/Library/Developer/CommandLineTools/usr/bin/git",
        realpath: (p) => p,
      }),
    ).toBe("/Library/Developer/CommandLineTools/usr/bin/git");

    expect(
      resolveUsableGit({
        platform: "darwin",
        env: { PATH: "/usr/bin", DEVELOPER_DIR: "/custom/DevDir" },
        findGit: () => "/usr/bin/git",
        exists: (p) => p === "/custom/DevDir/usr/bin/git",
        realpath: (p) => p,
      }),
    ).toBe("/custom/DevDir/usr/bin/git");

    const verifiedExec = vi
      .fn()
      .mockResolvedValueOnce({ code: 0, stdout: "1\t2\n", stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "main\n", stderr: "" });
    const verifiedDrift = await checkCheckoutDrift(repo, verifiedExec, {
      platform: "darwin",
      env: { PATH: "/usr/bin" },
      findGit: () => "/usr/bin/git",
      exists: (p) => p === "/Library/Developer/CommandLineTools/usr/bin/git",
      realpath: (p) => p,
    });
    expect(verifiedDrift).toEqual({ ahead: 1, behind: 2, branch: "main" });
    expect(verifiedExec).toHaveBeenCalledTimes(2);
    expect(verifiedExec.mock.calls[0]?.[0]).toBe(
      "/Library/Developer/CommandLineTools/usr/bin/git",
    );
    expect(verifiedExec.mock.calls[1]?.[0]).toBe(
      "/Library/Developer/CommandLineTools/usr/bin/git",
    );

    expect(
      resolveUsableGit({ platform: "linux", findGit: () => "/usr/bin/git" }),
    ).toBe("/usr/bin/git");
    expect(
      resolveUsableGit({ platform: "linux", findGit: () => undefined }),
    ).toBeNull();
  });
});
