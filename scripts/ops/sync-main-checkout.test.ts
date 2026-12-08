import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
});
