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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

beforeEach(() => {
  // Isolate unit tests from developer ~/.gitconfig unless explicitly overridden.
  vi.stubEnv("GIT_CONFIG_GLOBAL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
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

async function makeRealGitRunner() {
  const { execFileSync } = await import("node:child_process");
  return (cwd: string, args: string[], env?: Record<string, string>) =>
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
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, ...(env ?? {}) },
      },
    ).trim();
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

  it("returns null topLevel inside `.git` directory without core.worktree while still resolving commonDir and remote", () => {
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
    mkdirSync(join(bare, "refs"), { recursive: true });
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
    mkdirSync(join(modDir, "refs"), { recursive: true });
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

  it("handles extensions.worktreeConfig and config.worktree for both primary checkouts and linked worktrees", async () => {
    const runRealGit = await makeRealGitRunner();
    const base = scratch();
    const primary = join(base, "primary");
    mkdirSync(primary, { recursive: true });
    runRealGit(primary, ["init", "-q"]);
    runRealGit(primary, ["config", "extensions.worktreeConfig", "true"]);
    runRealGit(primary, [
      "config",
      "--worktree",
      "remote.origin.url",
      "https://github.com/acme/primary-wt-config.git",
    ]);
    runRealGit(primary, ["commit", "--allow-empty", "-qm", "init"]);

    const linked = join(base, "linked");
    runRealGit(primary, ["worktree", "add", "-q", "--detach", linked]);
    runRealGit(linked, [
      "config",
      "--worktree",
      "remote.origin.url",
      "https://github.com/acme/linked-wt-config.git",
    ]);

    const expectedPrimary = runRealGit(
      primary,
      ["remote", "get-url", "origin"],
      { GIT_CONFIG_GLOBAL: "" },
    );
    const expectedLinked = runRealGit(linked, ["remote", "get-url", "origin"], {
      GIT_CONFIG_GLOBAL: "",
    });

    spawnedCmds.length = 0;
    expect(gitRemote(primary)).toBe(expectedPrimary);
    expect(gitRemote(linked)).toBe(expectedLinked);
    expect(spawnedCmds).toEqual([]);
  });

  it("supports global insteadOf parity, ignores global-only origin, isolates budgets, and matches first-match tie-break", async () => {
    const runRealGit = await makeRealGitRunner();
    const base = scratch();
    const globalCfg = join(base, "global.gitconfig");
    writeFileSync(
      globalCfg,
      ['[url "https://enterprise.example.com/"]', "\tinsteadOf = corp:"].join(
        "\n",
      ),
    );

    const repo = join(base, "app");
    mkdirSync(repo);
    runRealGit(repo, ["init", "-q"]);
    runRealGit(repo, ["remote", "add", "origin", "corp:team/service.git"]);
    const expected = runRealGit(repo, ["remote", "get-url", "origin"], {
      GIT_CONFIG_GLOBAL: globalCfg,
    });

    vi.stubEnv("GIT_CONFIG_GLOBAL", globalCfg);
    spawnedCmds.length = 0;
    expect(gitRemote(repo)).toBe(expected);
    expect(gitRemote(repo)).toBe(
      "https://enterprise.example.com/team/service.git",
    );
    expect(spawnedCmds).toEqual([]);

    // (a) Fresh repo with NO local origin must return null even when global config
    //     defines `[remote "origin"]` (matching `git remote get-url origin`).
    // (b) When BOTH global and local define `[remote "origin"]`, real Git returns
    //     the global URL first (and applies insteadOf).
    const noOriginRepo = join(base, "no-origin");
    mkdirSync(noOriginRepo);
    runRealGit(noOriginRepo, ["init", "-q"]);
    writeFileSync(
      globalCfg,
      [
        '[remote "origin"]',
        "\turl = corp:global/first.git",
        '[url "https://enterprise.example.com/"]',
        "\tinsteadOf = corp:",
      ].join("\n"),
    );
    const expectedBothOrigin = runRealGit(
      repo,
      ["remote", "get-url", "origin"],
      { GIT_CONFIG_GLOBAL: globalCfg },
    );
    spawnedCmds.length = 0;
    expect(gitRemote(noOriginRepo)).toBeNull();
    expect(expectedBothOrigin).toBe(
      "https://enterprise.example.com/global/first.git",
    );
    expect(gitRemote(repo)).toBe(expectedBothOrigin);
    expect(spawnedCmds).toEqual([]);

    // Huge 50k-entry global config must NEVER crowd out the repo's own origin URL.
    const hugeGlobal = join(base, "huge-global.gitconfig");
    const gLines = ["[x]"];
    for (let i = 0; i < 55_000; i += 1) gLines.push("a");
    writeFileSync(hugeGlobal, `${gLines.join("\n")}\n`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", hugeGlobal);
    spawnedCmds.length = 0;
    expect(gitRemote(repo)).toBe("corp:team/service.git");
    expect(spawnedCmds).toEqual([]);

    // Equal-length `url.<base>.insteadOf` tie-break:
    // (1) XDG vs ~/.gitconfig (first match wins)
    // (2) Grouped by first-seen `<base>` order across XDG/home/repo AND within
    //     a single file (early `<base>` seen first with a different prefix beats
    //     a later `<base>` when `corp:` is later added to the early `<base>`).
    if (process.platform !== "win32") {
      const fakeHome = join(base, "home");
      const fakeXdg = join(base, "xdg");
      mkdirSync(join(fakeXdg, "git"), { recursive: true });
      mkdirSync(fakeHome, { recursive: true });
      writeFileSync(
        join(fakeXdg, "git", "config"),
        '[url "https://xdg.example.com/"]\n\tinsteadOf = corp:\n',
      );
      writeFileSync(
        join(fakeHome, ".gitconfig"),
        '[url "https://home.example.com/"]\n\tinsteadOf = corp:\n',
      );
      const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
      const prevHome = process.env.HOME;
      const prevXdg = process.env.XDG_CONFIG_HOME;
      try {
        delete process.env.GIT_CONFIG_GLOBAL;
        process.env.HOME = fakeHome;
        process.env.XDG_CONFIG_HOME = fakeXdg;
        const expectedXdg = runRealGit(repo, ["remote", "get-url", "origin"]);
        spawnedCmds.length = 0;
        expect(expectedXdg).toBe("https://xdg.example.com/team/service.git");
        expect(gitRemote(repo)).toBe(expectedXdg);
        expect(spawnedCmds).toEqual([]);

        // First-seen `<base>` grouping across XDG -> home -> repo:
        const groupRepo = join(base, "group-repo");
        mkdirSync(groupRepo);
        runRealGit(groupRepo, ["init", "-q"]);
        runRealGit(groupRepo, ["remote", "add", "origin", "corp:local"]);
        writeFileSync(
          join(fakeXdg, "git", "config"),
          '[url "https://early.example.com/"]\n\tinsteadOf = different:\n',
        );
        writeFileSync(
          join(fakeHome, ".gitconfig"),
          '[url "https://later.example.com/"]\n\tinsteadOf = corp:\n',
        );
        runRealGit(groupRepo, [
          "config",
          "--add",
          "url.https://early.example.com/.insteadOf",
          "corp:",
        ]);
        const expectedGrouped = runRealGit(groupRepo, [
          "remote",
          "get-url",
          "origin",
        ]);
        spawnedCmds.length = 0;
        expect(expectedGrouped).toBe("https://early.example.com/local");
        expect(gitRemote(groupRepo)).toBe(expectedGrouped);
        expect(spawnedCmds).toEqual([]);
      } finally {
        if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevXdg;
      }
    }

    // Single-file repeated-base grouping parity with real Git:
    const singleFileRepo = join(base, "single-file-group");
    mkdirSync(singleFileRepo);
    runRealGit(singleFileRepo, ["init", "-q"]);
    runRealGit(singleFileRepo, ["remote", "add", "origin", "corp:local"]);
    runRealGit(singleFileRepo, [
      "config",
      "--add",
      "url.https://first-base.example.com/.insteadOf",
      "other:",
    ]);
    runRealGit(singleFileRepo, [
      "config",
      "--add",
      "url.https://second-base.example.com/.insteadOf",
      "corp:",
    ]);
    runRealGit(singleFileRepo, [
      "config",
      "--add",
      "url.https://first-base.example.com/.insteadOf",
      "corp:",
    ]);
    vi.stubEnv("GIT_CONFIG_GLOBAL", "");
    const expectedSingleFile = runRealGit(
      singleFileRepo,
      ["remote", "get-url", "origin"],
      { GIT_CONFIG_GLOBAL: "" },
    );
    spawnedCmds.length = 0;
    expect(expectedSingleFile).toBe("https://first-base.example.com/local");
    expect(gitRemote(singleFileRepo)).toBe(expectedSingleFile);
    expect(spawnedCmds).toEqual([]);

    // Empty GIT_CONFIG_GLOBAL disables global config.
    vi.stubEnv("GIT_CONFIG_GLOBAL", "");
    expect(gitRemote(repo)).toBe("corp:team/service.git");
  });

  it("returns null cleanly for non-git directories, missing dirs, files, empty .git dirs, missing refs/, and malformed pointers", async () => {
    const runRealGit = await makeRealGitRunner();
    const base = scratch();
    const plain = join(base, "plain");
    mkdirSync(plain, { recursive: true });
    const filePath = join(plain, "file.txt");
    writeFileSync(filePath, "hello");

    const emptyGit = join(base, "empty-git");
    mkdirSync(join(emptyGit, ".git"), { recursive: true });

    // Missing `refs/` must be rejected (matches real Git's is_git_directory).
    const noRefs = join(base, "no-refs");
    mkdirSync(noRefs);
    runRealGit(noRefs, ["init", "-q"]);
    rmSync(join(noRefs, ".git", "refs"), { recursive: true, force: true });

    const brokenPointer = join(base, "broken-ptr");
    mkdirSync(brokenPointer, { recursive: true });
    writeFileSync(join(brokenPointer, ".git"), "gitdir: /nonexistent/path\n");

    // Pointer without space/tab separator after `gitdir:` must be rejected.
    const validRepo = join(base, "valid");
    const validGit = initPureRepo(validRepo);
    const noSpacePointer = join(base, "no-space-ptr");
    mkdirSync(noSpacePointer, { recursive: true });
    writeFileSync(join(noSpacePointer, ".git"), `gitdir:${validGit}\n`);

    const malformedPointer = join(base, "bad-ptr");
    mkdirSync(malformedPointer, { recursive: true });
    writeFileSync(join(malformedPointer, ".git"), "not a pointer\n");

    spawnedCmds.length = 0;
    for (const target of [
      plain,
      join(base, "does-not-exist"),
      filePath,
      emptyGit,
      noRefs,
      brokenPointer,
      noSpacePointer,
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

  it("matches real Git for core.worktree (valid from inside .git and rejecting missing target)", async () => {
    const runRealGit = await makeRealGitRunner();
    const base = scratch();
    const repo = join(base, "repo");
    const explicitWt = join(base, "explicit-wt");
    mkdirSync(repo);
    mkdirSync(explicitWt);
    runRealGit(repo, ["init", "-q"]);
    runRealGit(repo, ["config", "core.worktree", explicitWt]);

    const expectedFromGitDir = realpathSync(
      runRealGit(join(repo, ".git"), ["rev-parse", "--show-toplevel"]),
    );
    const hooksDir = join(repo, ".git", "hooks");
    mkdirSync(hooksDir, { recursive: true });

    spawnedCmds.length = 0;
    expect(gitRoot(join(repo, ".git"))).toBe(expectedFromGitDir);
    expect(gitRoot(hooksDir)).toBe(expectedFromGitDir);
    expect(spawnedCmds).toEqual([]);

    // Missing core.worktree directory must be rejected (topLevel = null).
    runRealGit(repo, ["config", "core.worktree", join(base, "missing-wt")]);
    spawnedCmds.length = 0;
    expect(gitRoot(repo)).toBeNull();
    expect(gitRoot(join(repo, ".git"))).toBeNull();
    expect(spawnedCmds).toEqual([]);
  });

  it("matches real Git for includeIf gitdir patterns (repo/**/.git matches; repo/.git/ does not match repo/.git)", async () => {
    const runRealGit = await makeRealGitRunner();
    const base = scratch();
    const repo = join(base, "repo");
    mkdirSync(repo);
    runRealGit(repo, ["init", "-q"]);
    runRealGit(repo, ["commit", "--allow-empty", "-qm", "init"]);

    const wt = join(base, "wt");
    runRealGit(repo, ["worktree", "add", "-q", "--detach", wt]);

    const posixRepo = repo.replace(/\\/g, "/");
    const incZeroSeg = join(base, "inc-zero.cfg");
    const incTrailing = join(base, "inc-trailing.cfg");
    writeFileSync(
      incZeroSeg,
      '[url "https://zero-seg.example.com/"]\n\tinsteadOf = z:\n',
    );
    writeFileSync(
      incTrailing,
      '[url "https://trailing.example.com/"]\n\tinsteadOf = t:\n',
    );
    const cfgPath = join(repo, ".git", "config");
    writeFileSync(
      cfgPath,
      [
        "[core]",
        "\trepositoryformatversion = 0",
        "\tbare = false",
        `[includeIf "gitdir:${posixRepo}/**/.git"]`,
        `\tpath = ${incZeroSeg}`,
        `[includeIf "gitdir:${posixRepo}/.git/"]`,
        `\tpath = ${incTrailing}`,
        '[remote "origin"]',
        "\turl = z:acme/app.git",
        '[remote "trail"]',
        "\turl = t:acme/app.git",
      ].join("\n"),
    );

    const expectedZeroPrimary = runRealGit(
      repo,
      ["remote", "get-url", "origin"],
      { GIT_CONFIG_GLOBAL: "" },
    );
    const expectedTrailPrimary = runRealGit(
      repo,
      ["remote", "get-url", "trail"],
      { GIT_CONFIG_GLOBAL: "" },
    );
    const expectedTrailWorktree = runRealGit(
      wt,
      ["remote", "get-url", "trail"],
      { GIT_CONFIG_GLOBAL: "" },
    );

    spawnedCmds.length = 0;
    // `repo/**/.git` matches `repo/.git` (zero intermediate dirs).
    expect(expectedZeroPrimary).toBe(
      "https://zero-seg.example.com/acme/app.git",
    );
    expect(gitRemote(repo, "origin")).toBe(expectedZeroPrimary);
    // `repo/.git/` does NOT match `repo/.git` (primary checkout).
    expect(expectedTrailPrimary).toBe("t:acme/app.git");
    expect(gitRemote(repo, "trail")).toBe(expectedTrailPrimary);
    // `repo/.git/` DOES match `repo/.git/worktrees/wt` (linked worktree).
    expect(expectedTrailWorktree).toBe(
      "https://trailing.example.com/acme/app.git",
    );
    expect(gitRemote(wt, "trail")).toBe(expectedTrailWorktree);
    expect(spawnedCmds).toEqual([]);
  });

  it("resists ReDoS in overlapping-wildcard includeIf patterns and stack overflow on 130k-entry configs", () => {
    const base = scratch();
    const redosRepo = join(base, "redos");
    mkdirSync(redosRepo);
    const dummyInc = join(base, "never.cfg");
    writeFileSync(
      dummyInc,
      '[remote "origin"]\n\turl = https://bad.example/x\n',
    );
    const evilPattern = `${"*/*".repeat(20)}**/**/**/**/**/**/nonmatching-suffix`;
    initPureRepo(
      redosRepo,
      [
        `[includeIf "gitdir:${evilPattern}"]`,
        `\tpath = ${dummyInc}`,
        '[remote "origin"]',
        "\turl = https://github.com/acme/fast.git",
      ].join("\n"),
    );

    spawnedCmds.length = 0;
    const t0 = performance.now();
    expect(gitRemote(redosRepo)).toBe("https://github.com/acme/fast.git");
    expect(performance.now() - t0).toBeLessThan(500);
    expect(spawnedCmds).toEqual([]);

    // 130,000 short keys (~260 KiB) in an included config must never throw RangeError.
    const hugeRepo = join(base, "huge-keys");
    mkdirSync(hugeRepo);
    const hugeInc = join(base, "huge-inc.cfg");
    const lines = ["[x]"];
    for (let i = 0; i < 130_000; i += 1) lines.push("a");
    writeFileSync(hugeInc, `${lines.join("\n")}\n`);
    initPureRepo(
      hugeRepo,
      [
        '[remote "origin"]',
        "\turl = https://github.com/acme/many-keys.git",
        "[include]",
        `\tpath = ${hugeInc}`,
      ].join("\n"),
    );

    spawnedCmds.length = 0;
    expect(() => gitRoot(hugeRepo)).not.toThrow();
    expect(gitRemote(hugeRepo)).toBe("https://github.com/acme/many-keys.git");
    expect(spawnedCmds).toEqual([]);

    // Hundreds of missing include probes must be capped by MAX_INCLUDE_ATTEMPTS.
    const spamRepo = join(base, "spam-inc");
    mkdirSync(spamRepo);
    const spamLines = [
      '[remote "origin"]',
      "\turl = https://github.com/acme/ok.git",
      "[include]",
    ];
    for (let i = 0; i < 300; i += 1) {
      spamLines.push(`\tpath = ${join(base, `missing-${i}.cfg`)}`);
    }
    initPureRepo(spamRepo, `${spamLines.join("\n")}\n`);
    spawnedCmds.length = 0;
    expect(gitRemote(spamRepo)).toBe("https://github.com/acme/ok.git");
    expect(spawnedCmds).toEqual([]);

    // Memoization & cap on repeated includeIf paths in a 140-deep repo:
    // 36,000 `path=x` lines under one `[includeIf "gitdir:..."]` must finish rapidly.
    if (process.platform !== "win32") {
      const deepRepo = join(base, ...Array.from({ length: 140 }, () => "a"));
      mkdirSync(deepRepo, { recursive: true });
      const deepLines = [
        '[remote "origin"]',
        "\turl = https://github.com/acme/deep-fast.git",
        `[includeIf "gitdir:${"*/".repeat(120)}nonmatching"]`,
      ];
      for (let i = 0; i < 36_000; i += 1) deepLines.push("path=x");
      initPureRepo(deepRepo, `${deepLines.join("\n")}\n`);
      spawnedCmds.length = 0;
      const tDeep = performance.now();
      expect(gitRemote(deepRepo)).toBe("https://github.com/acme/deep-fast.git");
      expect(performance.now() - tDeep).toBeLessThan(500);
      expect(spawnedCmds).toEqual([]);
    }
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
    const runRealGit = await makeRealGitRunner();
    const base = scratch();
    const main = join(base, "real-main");
    mkdirSync(main);
    runRealGit(main, ["init", "-q"]);
    runRealGit(main, [
      "remote",
      "add",
      "origin",
      "git@github.com:Acme/Real.git",
    ]);
    runRealGit(main, ["commit", "--allow-empty", "-qm", "init"]);

    const wt = join(base, "real-wt");
    runRealGit(main, ["worktree", "add", "-q", "--detach", wt]);
    const sub = join(wt, "deep", "nested");
    mkdirSync(sub, { recursive: true });

    const expectedMainRoot = realpathSync(
      runRealGit(main, ["rev-parse", "--show-toplevel"]),
    );
    const expectedWtRoot = realpathSync(
      runRealGit(sub, ["rev-parse", "--show-toplevel"]),
    );
    const expectedCommon = realpathSync(
      join(main, runRealGit(main, ["rev-parse", "--git-common-dir"])),
    );
    const expectedRemote = runRealGit(sub, ["remote", "get-url", "origin"], {
      GIT_CONFIG_GLOBAL: "",
    });

    // Clear recorded spawns and verify ZERO subprocesses are spawned during resolution.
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
