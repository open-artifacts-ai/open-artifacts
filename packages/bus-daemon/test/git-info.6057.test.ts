// #6057: Pure-Node `.git` resolution (repo root, common dir, origin remote)
// without spawning `git`, so fresh macOS installs without Xcode CLT never pop
// up the Command Line Developer Tools install modal.
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { folderKey } from "../src/folders.ts";
import {
  gitCommonDir,
  gitRemote,
  gitRoot,
  inspectGitRepo,
  parseGitConfig,
} from "../src/git-info.ts";
import { resolveNamespace } from "../src/namespace.ts";

const spawnedCmds: string[] = [];
vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  const record = (cmd: string) => {
    spawnedCmds.push(cmd);
  };
  return {
    ...real,
    execFileSync: ((cmd: string, ...rest: unknown[]) => {
      record(cmd);
      return (real.execFileSync as (...a: unknown[]) => unknown)(cmd, ...rest);
    }) as typeof real.execFileSync,
    execFile: ((cmd: string, ...rest: unknown[]) => {
      record(cmd);
      return (real.execFile as (...a: unknown[]) => unknown)(cmd, ...rest);
    }) as typeof real.execFile,
    execSync: ((cmd: string, ...rest: unknown[]) => {
      record(cmd);
      return (real.execSync as (...a: unknown[]) => unknown)(cmd, ...rest);
    }) as typeof real.execSync,
    spawnSync: ((cmd: string, ...rest: unknown[]) => {
      record(cmd);
      return (real.spawnSync as (...a: unknown[]) => unknown)(cmd, ...rest);
    }) as typeof real.spawnSync,
    spawn: ((cmd: string, ...rest: unknown[]) => {
      record(cmd);
      return (real.spawn as (...a: unknown[]) => unknown)(cmd, ...rest);
    }) as typeof real.spawn,
  };
});

const tempDirs: string[] = [];
const scratch = (prefix = "ob-6057-") => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  spawnedCmds.length = 0;
  for (const d of tempDirs.splice(0))
    rmSync(d, { recursive: true, force: true });
});

/** Creates a minimal valid `.git` directory on disk using pure fs (no `git` binary). */
function initPureRepo(
  repoDir: string,
  configText = "[core]\n\trepositoryformatversion = 0\n\tbare = false\n",
) {
  const gitDir = join(repoDir, ".git");
  mkdirSync(join(gitDir, "objects"), { recursive: true });
  mkdirSync(join(gitDir, "refs"), { recursive: true });
  writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(gitDir, "config"), configText);
  return gitDir;
}

describe("pure-Node git-info (#6057)", () => {
  it("resolves regular repo root, common dir, and origin remote from root and nested subdirs with zero subprocesses", () => {
    const base = scratch();
    const repo = join(base, "my-app");
    const nested = join(repo, "packages", "deep", "src");
    mkdirSync(nested, { recursive: true });
    const gitDir = initPureRepo(
      repo,
      [
        "[core]",
        "\trepositoryformatversion = 0",
        "\tbare = false",
        '[remote "origin"]',
        "\turl = git@github.com:Acme/My-App.git",
        "\tfetch = +refs/heads/*:refs/remotes/origin/*",
      ].join("\n"),
    );

    spawnedCmds.length = 0;
    for (const dir of [repo, nested]) {
      expect(gitRoot(dir)).toBe(repo);
      expect(gitCommonDir(dir)).toBe(gitDir);
      expect(gitRemote(dir)).toBe("git@github.com:Acme/My-App.git");
      expect(folderKey(dir)).toBe(repo);
      expect(resolveNamespace(dir)).toEqual({
        namespace: "github.com/acme/my-app",
        global: false,
        source: "git",
      });
    }
    expect(spawnedCmds).toEqual([]);
  });

  it("returns null topLevel inside `.git` directory while still resolving commonDir and remote", () => {
    const base = scratch();
    const repo = join(base, "repo");
    const gitDir = initPureRepo(
      repo,
      '[remote "origin"]\n\turl = https://github.com/acme/repo.git\n',
    );
    const hooksDir = join(gitDir, "hooks");
    mkdirSync(hooksDir, { recursive: true });

    spawnedCmds.length = 0;
    expect(gitRoot(gitDir)).toBeNull();
    expect(gitRoot(hooksDir)).toBeNull();
    expect(gitCommonDir(hooksDir)).toBe(gitDir);
    expect(gitRemote(hooksDir)).toBe("https://github.com/acme/repo.git");
    expect(spawnedCmds).toEqual([]);
  });

  it("resolves linked git worktrees with absolute and relative gitdir/commondir pointers", () => {
    const base = scratch();
    const mainRepo = join(base, "main-repo");
    const mainGitDir = initPureRepo(
      mainRepo,
      '[remote "origin"]\n\turl = https://github.com/acme/worktree-app.git\n',
    );

    // Worktree 1: absolute gitdir, relative commondir (`../..`)
    const wt1 = join(base, "wt-abs");
    const wt1Nested = join(wt1, "a", "b");
    mkdirSync(wt1Nested, { recursive: true });
    const wt1Admin = join(mainGitDir, "worktrees", "wt-abs");
    mkdirSync(wt1Admin, { recursive: true });
    writeFileSync(join(wt1Admin, "HEAD"), "ref: refs/heads/feat-1\n");
    writeFileSync(join(wt1Admin, "commondir"), "../..\n");
    writeFileSync(join(wt1Admin, "gitdir"), `${join(wt1, ".git")}\n`);
    writeFileSync(join(wt1, ".git"), `gitdir: ${wt1Admin}\n`);

    // Worktree 2: relative gitdir, absolute commondir
    const wt2 = join(base, "wt-rel");
    mkdirSync(wt2, { recursive: true });
    const wt2Admin = join(mainGitDir, "worktrees", "wt-rel");
    mkdirSync(wt2Admin, { recursive: true });
    writeFileSync(join(wt2Admin, "HEAD"), `${"a".repeat(40)}\n`);
    writeFileSync(join(wt2Admin, "commondir"), `${mainGitDir}\n`);
    writeFileSync(join(wt2Admin, "gitdir"), `${join(wt2, ".git")}\n`);
    writeFileSync(join(wt2, ".git"), `gitdir: ${relative(wt2, wt2Admin)}\n`);

    spawnedCmds.length = 0;
    expect(gitRoot(wt1Nested)).toBe(wt1);
    expect(gitCommonDir(wt1Nested)).toBe(mainGitDir);
    expect(gitRemote(wt1Nested)).toBe(
      "https://github.com/acme/worktree-app.git",
    );
    expect(folderKey(wt1Nested)).toBe(wt1);

    expect(gitRoot(wt2)).toBe(wt2);
    expect(gitCommonDir(wt2)).toBe(mainGitDir);
    expect(gitRemote(wt2)).toBe("https://github.com/acme/worktree-app.git");
    expect(resolveNamespace(wt2)).toEqual({
      namespace: "github.com/acme/worktree-app",
      global: false,
      source: "git",
    });
    expect(spawnedCmds).toEqual([]);
  });

  it("handles a linked worktree of a bare repository (core.bare = true in commonDir)", () => {
    const base = scratch();
    const bare = join(base, "repo.bare");
    mkdirSync(join(bare, "objects"), { recursive: true });
    writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(bare, "config"),
      [
        "[core]",
        "\tbare = true",
        '[remote "origin"]',
        "\turl = https://github.com/acme/bare-app.git",
      ].join("\n"),
    );

    const wt = join(base, "wt");
    mkdirSync(wt, { recursive: true });
    const admin = join(bare, "worktrees", "wt");
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`);

    spawnedCmds.length = 0;
    expect(gitRoot(bare)).toBeNull();
    expect(gitCommonDir(bare)).toBe(bare);
    expect(gitRoot(wt)).toBe(wt);
    expect(gitCommonDir(wt)).toBe(bare);
    expect(gitRemote(wt)).toBe("https://github.com/acme/bare-app.git");
    expect(spawnedCmds).toEqual([]);
  });

  it("resolves submodules and --separate-git-dir checkouts", () => {
    const base = scratch();
    const superRepo = join(base, "super");
    const superGit = initPureRepo(superRepo);
    const sub = join(superRepo, "libs", "sub");
    mkdirSync(sub, { recursive: true });
    const modDir = join(superGit, "modules", "libs", "sub");
    mkdirSync(join(modDir, "objects"), { recursive: true });
    writeFileSync(join(modDir, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(modDir, "config"),
      [
        "[core]",
        "\tbare = false",
        `\tworktree = ${relative(modDir, sub)}`,
        '[remote "origin"]',
        "\turl = https://github.com/acme/sub-lib.git",
      ].join("\n"),
    );
    writeFileSync(join(sub, ".git"), `gitdir: ${relative(sub, modDir)}\n`);

    spawnedCmds.length = 0;
    expect(gitRoot(sub)).toBe(sub);
    expect(gitCommonDir(sub)).toBe(modDir);
    expect(gitRemote(sub)).toBe("https://github.com/acme/sub-lib.git");
    expect(spawnedCmds).toEqual([]);
  });

  it("handles extensions.worktreeConfig and config.worktree", () => {
    const base = scratch();
    const mainRepo = join(base, "main");
    const mainGitDir = initPureRepo(
      mainRepo,
      "[extensions]\n\tworktreeConfig = true\n",
    );
    const wt = join(base, "wt");
    mkdirSync(wt, { recursive: true });
    const admin = join(mainGitDir, "worktrees", "wt");
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(admin, "HEAD"), "ref: refs/heads/wt\n");
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(
      join(admin, "config.worktree"),
      '[remote "origin"]\n\turl = https://github.com/acme/wt-only.git\n',
    );
    writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`);

    spawnedCmds.length = 0;
    expect(gitRemote(mainRepo)).toBeNull();
    expect(gitRemote(wt)).toBe("https://github.com/acme/wt-only.git");
    expect(spawnedCmds).toEqual([]);
  });

  it("returns null cleanly for non-git directories, missing dirs, files, empty .git dirs, and broken pointers", () => {
    const base = scratch();
    const plain = join(base, "plain");
    mkdirSync(plain, { recursive: true });
    const filePath = join(plain, "file.txt");
    writeFileSync(filePath, "hello");

    const emptyGit = join(base, "empty-git");
    mkdirSync(join(emptyGit, ".git"), { recursive: true });

    const brokenPointer = join(base, "broken-ptr");
    mkdirSync(brokenPointer, { recursive: true });
    writeFileSync(join(brokenPointer, ".git"), "gitdir: /nonexistent/path\n");

    const malformedPointer = join(base, "bad-ptr");
    mkdirSync(malformedPointer, { recursive: true });
    writeFileSync(join(malformedPointer, ".git"), "not a pointer\n");

    spawnedCmds.length = 0;
    for (const target of [
      plain,
      join(base, "does-not-exist"),
      filePath,
      emptyGit,
      brokenPointer,
      malformedPointer,
    ]) {
      expect(inspectGitRepo(target)).toBeNull();
      expect(gitRoot(target)).toBeNull();
      expect(gitCommonDir(target)).toBeNull();
      expect(gitRemote(target)).toBeNull();
    }
    expect(folderKey(plain)).toBe(plain);
    expect(resolveNamespace(plain)).toEqual({
      namespace: "plain",
      global: false,
      source: "cwd",
    });
    expect(spawnedCmds).toEqual([]);
  });

  it("follows symlinked directories cleanly", () => {
    const base = scratch();
    const repo = join(base, "real-repo");
    const sub = join(repo, "sub");
    mkdirSync(sub, { recursive: true });
    initPureRepo(
      repo,
      '[remote "origin"]\n\turl = https://github.com/acme/sym.git\n',
    );
    const link = join(base, "sym-link");
    symlinkSync(sub, link, "dir");

    spawnedCmds.length = 0;
    expect(gitRoot(link)).toBe(repo);
    expect(gitRemote(link)).toBe("https://github.com/acme/sym.git");
    expect(spawnedCmds).toEqual([]);
  });

  it("parses .git/config edge cases (indentation, comments, quotes, case sensitivity, multi-url, includes, insteadOf)", () => {
    const entries = parseGitConfig(
      [
        "# top comment",
        "; semicolon comment",
        '[remote "upstream"]',
        "  url = https://github.com/other/upstream.git",
        '[remote "Origin"]',
        "\turl = https://github.com/wrong-case/repo.git",
        '[REMOTE "origin"] # trailing comment',
        '\tURL = "https://github.com/acme/quoted#name.git" ; inline comment',
        "\turl = https://github.com/acme/second.git",
        "[remote.legacy]",
        "\turl = https://github.com/acme/\\\ncontinued.git",
        "[core]",
        "\tbare",
      ].join("\n"),
    );

    expect(
      entries.find(
        (e) =>
          e.section === "remote" &&
          e.subsection === "origin" &&
          e.key === "url",
      )?.value,
    ).toBe("https://github.com/acme/quoted#name.git");
    expect(
      entries.find(
        (e) =>
          e.section === "remote" &&
          e.subsection === "Origin" &&
          e.key === "url",
      )?.value,
    ).toBe("https://github.com/wrong-case/repo.git");
    expect(
      entries.find(
        (e) =>
          e.section === "remote" &&
          e.subsection === "legacy" &&
          e.key === "url",
      )?.value,
    ).toBe("https://github.com/acme/continued.git");
    expect(
      entries.find((e) => e.section === "core" && e.key === "bare")?.value,
    ).toBe("true");

    // End-to-end config features: first url wins, insteadOf longest prefix wins,
    // include + includeIf (and cyclic include terminates safely).
    const base = scratch();
    const repo = join(base, "cfg-repo");
    mkdirSync(repo, { recursive: true });
    const included = join(base, "inc.gitconfig");
    const condIncluded = join(base, "cond.gitconfig");
    const gitDir = initPureRepo(
      repo,
      [
        "[include]",
        `\tpath = ${included}`,
        `[includeIf "gitdir:${base.replace(/\\/g, "/")}/"]`,
        `\tpath = ${condIncluded}`,
        '[remote "upstream"]',
        "\turl = https://github.com/other/ignored.git",
        '[remote "Origin"]',
        "\turl = https://github.com/wrong/case.git",
      ].join("\n"),
    );
    // Cyclic include back to main config must not loop forever.
    writeFileSync(
      included,
      [
        "[include]",
        `\tpath = ${join(gitDir, "config")}`,
        '[remote "origin"]',
        "\turl = gh:acme/app.git",
        "\turl = https://github.com/acme/second.git",
      ].join("\n"),
    );
    writeFileSync(
      condIncluded,
      [
        '[url "https://github.com/"]',
        "\tinsteadOf = gh:",
        '[url "https://enterprise.example.com/"]',
        "\tinsteadOf = gh:acme/",
      ].join("\n"),
    );

    spawnedCmds.length = 0;
    // Longest insteadOf prefix (`gh:acme/`) wins over shorter (`gh:`).
    expect(gitRemote(repo)).toBe("https://enterprise.example.com/app.git");
    expect(spawnedCmds).toEqual([]);
  });

  it("caps oversized .git pointer and config files safely", () => {
    const base = scratch();
    const repo = join(base, "huge");
    mkdirSync(repo, { recursive: true });
    const gitDir = initPureRepo(repo, "");
    // Write a >256 KiB config file; must return null without OOM or throwing.
    writeFileSync(
      join(gitDir, "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/app.git\n#${"x".repeat(300 * 1024)}\n`,
    );

    spawnedCmds.length = 0;
    expect(gitRoot(repo)).toBe(repo);
    expect(gitRemote(repo)).toBeNull();
    expect(spawnedCmds).toEqual([]);
  });

  it("matches real git repos and linked worktrees with zero git calls during resolution", async () => {
    // Use real `execFileSync` via dynamic import? No — call real git via a separate
    // setup helper, then clear `spawnedCmds` before exercising our pure-Node resolver.
    const { execFileSync } = await import("node:child_process");
    const runRealGit = (cwd: string, ...args: string[]) =>
      execFileSync(
        "git",
        [
          "-C",
          cwd,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();

    const base = scratch();
    const main = join(base, "real-main");
    mkdirSync(main);
    runRealGit(main, "init", "-q");
    runRealGit(main, "remote", "add", "origin", "git@github.com:Acme/Real.git");
    runRealGit(main, "commit", "--allow-empty", "-qm", "init");

    const wt = join(base, "real-wt");
    runRealGit(main, "worktree", "add", "-q", "--detach", wt);
    const sub = join(wt, "deep", "nested");
    mkdirSync(sub, { recursive: true });

    const expectedMainRoot = realpathSync(
      runRealGit(main, "rev-parse", "--show-toplevel"),
    );
    const expectedWtRoot = realpathSync(
      runRealGit(sub, "rev-parse", "--show-toplevel"),
    );
    const expectedCommon = realpathSync(
      join(main, runRealGit(main, "rev-parse", "--git-common-dir")),
    );
    const expectedRemote = runRealGit(sub, "remote", "get-url", "origin");

    // Now clear recorded spawns and verify ZERO subprocesses are spawned!
    spawnedCmds.length = 0;
    expect(gitRoot(main)).toBe(expectedMainRoot);
    expect(gitRoot(sub)).toBe(expectedWtRoot);
    expect(gitCommonDir(main)).toBe(expectedCommon);
    expect(gitCommonDir(sub)).toBe(expectedCommon);
    expect(gitRemote(main)).toBe(expectedRemote);
    expect(gitRemote(sub)).toBe(expectedRemote);
    expect(folderKey(sub)).toBe(expectedWtRoot);
    expect(resolveNamespace(sub)).toEqual({
      namespace: "github.com/acme/real",
      global: false,
      source: "git",
    });
    expect(spawnedCmds).toEqual([]);
  });
});
