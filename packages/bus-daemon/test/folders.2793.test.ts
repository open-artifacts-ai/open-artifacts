import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeRevokedMarker } from "../src/config.ts";
import {
  changedSuggestionNote,
  coveringEntry,
  folderHomeLookup,
  foldersFile,
  NO_INSTANCE,
  readFolders,
  readSuggestion,
  resolveFolderHome,
  unmappedFolderNote,
  writeFolders,
} from "../src/folders.ts";
import { saveInstance } from "../src/instances.ts";
import { resolveNamespace } from "../src/namespace.ts";
import {
  isApproved,
  namespacesFile,
  readApprovals,
  writeApprovals,
} from "../src/namespaces.ts";

const TOKEN = `oa_machine_${"a".repeat(28)}7f3a`;
const made: string[] = [];
const scratch = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "ob-fold-")));
  made.push(d);
  return d;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const withMain = (h: string) =>
  writeFileSync(
    join(h, "machine.json"),
    JSON.stringify({ hub: "https://m.example.com", machine_token: TOKEN }),
    { mode: 0o600 },
  );
const addInst = (h: string, name: string, hub: string) =>
  saveInstance(
    { name, hub, machine_id: "", label: "l", machine_token: TOKEN },
    h,
  );
const multi = () => {
  const h = scratch();
  withMain(h);
  addInst(h, "work", "https://w.example.com");
  return h;
};

describe("folderHomeLookup (#2793 S2)", () => {
  it("single-instance home: every folder is main and no folders.json is written", () => {
    const h = scratch();
    withMain(h);
    const look = folderHomeLookup(h);
    expect(look("/any/where")).toEqual({ instance: "main" });
    expect(look(scratch())).toEqual({ instance: "main" });
    expect(existsSync(foldersFile(h))).toBe(false);
  });

  it("two instances and no mapping: defaults to main when main is enrolled (#5288)", () => {
    const h = multi();
    const dir = scratch();
    expect(folderHomeLookup(h)(dir)).toEqual({ instance: "main" });
    expect(resolveFolderHome(dir, h)).toEqual({
      instance: "main",
      source: "default",
    });
  });

  it("two instances with no main enrolled: unmapped (#5288)", () => {
    const h = scratch();
    addInst(h, "work", "https://w.example.com");
    addInst(h, "staging", "https://s.example.com");
    const dir = scratch();
    expect(folderHomeLookup(h)(dir)).toEqual({ unmapped: true });
    expect(resolveFolderHome(dir, h)).toEqual({
      unmapped: true,
      reason: "no_main",
    });
  });

  it("validates real main enrollment before defaulting or returning single (#5288 H1)", () => {
    const dir = scratch();
    // Completely empty home (placeholder main only) -> unmapped, never single.
    const empty = scratch();
    expect(resolveFolderHome(dir, empty)).toEqual({
      unmapped: true,
      reason: "no_main",
    });
    // Main with hub but missing token + secondary -> unmapped.
    const noToken = scratch();
    writeFileSync(
      join(noToken, "machine.json"),
      JSON.stringify({ hub: "https://m.example.com" }),
      { mode: 0o600 },
    );
    addInst(noToken, "work", "https://w.example.com");
    expect(resolveFolderHome(dir, noToken)).toEqual({
      unmapped: true,
      reason: "no_main",
    });
    // Revoked main + secondary -> unmapped.
    const revoked = multi();
    writeRevokedMarker(join(revoked, "revoked"), TOKEN);
    expect(resolveFolderHome(dir, revoked)).toEqual({
      unmapped: true,
      reason: "no_main",
    });
  });

  it("honors existing :none opt-outs and stale mappings even after removing the last secondary (#5288 H2)", () => {
    const h = scratch();
    withMain(h);
    const opted = scratch();
    const stale = scratch();
    const normal = scratch();
    writeFolders(
      { map: { [opted]: NO_INSTANCE, [stale]: "work" }, no: {}, seen: {} },
      h,
    );
    expect(resolveFolderHome(opted, h)).toEqual({
      unmapped: true,
      reason: "none",
    });
    expect(resolveFolderHome(stale, h)).toEqual({
      unmapped: true,
      reason: "stale",
      staleName: "work",
    });
    expect(resolveFolderHome(normal, h)).toEqual({
      instance: "main",
      source: "single",
    });
  });

  it("canonicalizes nearest existing ancestor so missing children under symlinks cannot bypass opt-outs (#5288 H3)", () => {
    const h = multi();
    const realDir = scratch();
    const linkParent = scratch();
    const sym = join(linkParent, "alias");
    symlinkSync(realDir, sym);
    writeFolders({ map: { [realDir]: NO_INSTANCE }, no: {}, seen: {} }, h);
    expect(resolveFolderHome(join(sym, "missing", "child"), h)).toEqual({
      unmapped: true,
      reason: "none",
    });

    // ELOOP fails closed even when folders.json is empty (both single- and multi-instance).
    const loopDir = scratch();
    const loopA = join(loopDir, "a");
    const loopB = join(loopDir, "b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const emptyMulti = multi();
    const emptySingle = scratch();
    withMain(emptySingle);
    expect(resolveFolderHome(loopA, emptyMulti)).toEqual({
      unmapped: true,
      reason: "unusable",
    });
    expect(resolveFolderHome(loopA, emptySingle)).toEqual({
      unmapped: true,
      reason: "unusable",
    });
  });

  it("ranks prefixes by normalized segment depth and fails closed on ambiguous conflicting keys (#5288 M1)", () => {
    const h = multi();
    const base = scratch();
    const sub = join(base, "x");
    mkdirSync(sub);
    // Trailing slashes must not outrank a deeper normalized path.
    writeFolders(
      {
        map: { [`${base}/////`]: "work", [sub]: NO_INSTANCE },
        no: {},
        seen: {},
      },
      h,
    );
    expect(resolveFolderHome(sub, h)).toEqual({
      unmapped: true,
      reason: "none",
    });
    // Conflicting targets for equivalent normalized keys fail closed.
    writeFolders(
      {
        map: { [sub]: "work", [`${sub}/`]: NO_INSTANCE },
        no: {},
        seen: {},
      },
      h,
    );
    expect(resolveFolderHome(sub, h)).toEqual({
      unmapped: true,
      reason: "unusable",
    });
  });

  it("a mapped folder covers everything below it; the longest prefix wins", () => {
    const h = multi();
    const a = scratch();
    const b = join(a, "deep");
    const c = join(b, "deeper");
    mkdirSync(c, { recursive: true });
    writeFolders({ map: { [a]: "work", [b]: "main" }, no: {}, seen: {} }, h);
    const look = folderHomeLookup(h);
    expect(look(a)).toEqual({ instance: "work" });
    expect(look(c)).toEqual({ instance: "main" });
    expect(resolveFolderHome(c, h)).toEqual({
      instance: "main",
      source: "explicit",
    });
    expect(look(`${a}-sibling`)).toEqual({ instance: "main" });
    expect(resolveFolderHome(`${a}-sibling`, h)).toEqual({
      instance: "main",
      source: "default",
    });
  });

  it("explicit --none opt-out keeps folder and subfolders unmapped, while deeper mapping overrides (#5288)", () => {
    const h = multi();
    const parent = scratch();
    const child = join(parent, "child");
    const deep = join(child, "nested");
    const sibling = join(parent, "other");
    mkdirSync(deep, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    writeFolders(
      { map: { [parent]: NO_INSTANCE, [child]: "work" }, no: {}, seen: {} },
      h,
    );
    const look = folderHomeLookup(h);
    expect(look(parent)).toEqual({ unmapped: true });
    expect(resolveFolderHome(parent, h)).toEqual({
      unmapped: true,
      reason: "none",
    });
    expect(look(sibling)).toEqual({ unmapped: true });
    expect(look(child)).toEqual({ instance: "work" });
    expect(look(deep)).toEqual({ instance: "work" });
  });

  it("routes a registered worktree through its primary checkout unless mapped directly", () => {
    const h = multi();
    const primary = scratch();
    const checkout = join(scratch(), "side checkout");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", primary, ...args]);
    git("init", "-q");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "initial",
    );
    git("worktree", "add", "-q", "--detach", checkout);
    const pointer = join(checkout, ".git");
    const admin = realpathSync(
      resolve(checkout, readFileSync(pointer, "utf8").slice(8).trimEnd()),
    );
    const backlink = join(admin, "gitdir");
    if (process.platform !== "win32") {
      // Explicitly establish trusted 0600 permissions regardless of host umask.
      chmodSync(pointer, 0o600);
      chmodSync(backlink, 0o600);
      chmodSync(join(admin, "HEAD"), 0o600);
      if (existsSync(join(admin, "commondir")))
        chmodSync(join(admin, "commondir"), 0o600);
    }
    const nested = join(checkout, "nested");
    mkdirSync(nested);
    const map = { [primary]: "work" };
    writeFolders({ map, no: {}, seen: {} }, h);
    const look = folderHomeLookup(h);
    expect(look(nested)).toEqual({ instance: "work" });
    // A pod or copy with the same files (even the same .git pointer) is
    // not the registered worktree. A sibling clone has no backlink either.
    // Neither inherits primary's "work" mapping; they fall back to main (default).
    const copy = scratch();
    writeFileSync(join(copy, ".git"), readFileSync(join(checkout, ".git")), {
      mode: 0o600,
    });
    expect(look(copy)).toEqual({ instance: "main" });
    const clone = join(scratch(), "another clone");
    git("clone", "-q", "--local", primary, clone);
    expect(look(clone)).toEqual({ instance: "main" });
    // A primary opted out with --none keeps its registered worktree unmapped
    // unless the worktree itself has an explicit mapping.
    writeFolders({ map: { [primary]: NO_INSTANCE }, no: {}, seen: {} }, h);
    expect(look(nested)).toEqual({ unmapped: true });
    writeFolders(
      { map: { [primary]: NO_INSTANCE, [checkout]: "work" }, no: {}, seen: {} },
      h,
    );
    expect(look(nested)).toEqual({ instance: "work" });
    writeFolders({ map: { ...map, [checkout]: "main" }, no: {}, seen: {} }, h);
    expect(look(nested)).toEqual({ instance: "main" });

    // B1: untrusted (world-writable 0666) .git pointer or backlink must fail
    // closed instead of silently defaulting to main. 0664 is covered in
    // folders.worktree-umask.5675.test.ts.
    if (process.platform !== "win32") {
      // World-writable .git pointer with primary mapped to work or :none
      writeFolders({ map: { [primary]: NO_INSTANCE }, no: {}, seen: {} }, h);
      chmodSync(pointer, 0o666);
      expect(resolveFolderHome(nested, h)).toEqual({
        unmapped: true,
        reason: "unusable",
      });
      writeFolders({ map: { [primary]: "work" }, no: {}, seen: {} }, h);
      expect(resolveFolderHome(nested, h)).toEqual({
        unmapped: true,
        reason: "unusable",
      });
      chmodSync(pointer, 0o600);
      expect(resolveFolderHome(nested, h)).toEqual({
        instance: "work",
        source: "explicit",
      });

      // Trusted .git pointer + world-writable registry backlink
      chmodSync(backlink, 0o666);
      expect(resolveFolderHome(nested, h)).toEqual({
        unmapped: true,
        reason: "unusable",
      });
      writeFolders({ map: { [primary]: NO_INSTANCE }, no: {}, seen: {} }, h);
      expect(resolveFolderHome(nested, h)).toEqual({
        unmapped: true,
        reason: "unusable",
      });
      chmodSync(backlink, 0o600);
      expect(resolveFolderHome(nested, h)).toEqual({
        unmapped: true,
        reason: "none",
      });
      // Missing child inside opted-out worktree still inherits opt-out.
      expect(resolveFolderHome(join(checkout, "missing", "child"), h)).toEqual({
        unmapped: true,
        reason: "none",
      });
      // Unreadable registry directory (EACCES) fails closed.
      if (process.getuid?.() !== 0) {
        chmodSync(admin, 0o000);
        try {
          expect(resolveFolderHome(nested, h)).toEqual({
            unmapped: true,
            reason: "unusable",
          });
        } finally {
          chmodSync(admin, 0o700);
        }
      }
      // Missing registry backlink fails closed instead of defaulting to main.
      const savedBacklink = readFileSync(backlink, "utf8");
      rmSync(backlink);
      try {
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });
      } finally {
        writeFileSync(backlink, savedBacklink, { mode: 0o600 });
      }
      // B1 R3: empty/whitespace backlink, unrelated file target (README), and
      // truncated .git pointer all fail closed instead of defaulting to main.
      const savedPointer = readFileSync(pointer, "utf8");
      try {
        for (const badBacklink of ["", "   \n"]) {
          writeFileSync(backlink, badBacklink, { mode: 0o600 });
          expect(resolveFolderHome(nested, h)).toEqual({
            unmapped: true,
            reason: "unusable",
          });
        }
        const readme = join(primary, "README.md");
        writeFileSync(readme, "hello\n", { mode: 0o600 });
        writeFileSync(backlink, `${readme}\n`, { mode: 0o600 });
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });
        writeFileSync(backlink, savedBacklink, { mode: 0o600 });
        for (const badPointer of ["", "gitdir:", "gitdir:   \n"]) {
          writeFileSync(pointer, badPointer, { mode: 0o600 });
          expect(resolveFolderHome(nested, h)).toEqual({
            unmapped: true,
            reason: "unusable",
          });
        }
        // B1 R4: truncated gitdir paths, non-directory target (README), empty
        // backlink with unrelated mapping, and empty pointer with empty map all fail closed.
        const worktreesDir = join(primary, ".git", "worktrees");
        for (const badTarget of [
          `${worktreesDir}/`,
          join(primary, ".git", "worktr"),
          readme,
        ]) {
          writeFileSync(pointer, `gitdir: ${badTarget}\n`, { mode: 0o600 });
          expect(resolveFolderHome(nested, h)).toEqual({
            unmapped: true,
            reason: "unusable",
          });
        }
        // Empty backlink fails closed even when folders.json only has an unrelated mapping.
        writeFileSync(pointer, savedPointer, { mode: 0o600 });
        writeFileSync(backlink, "", { mode: 0o600 });
        writeFolders({ map: { [scratch()]: "work" }, no: {}, seen: {} }, h);
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });
        // Empty pointer fails closed even when folders.json has an empty map.
        writeFileSync(backlink, savedBacklink, { mode: 0o600 });
        writeFileSync(pointer, "", { mode: 0o600 });
        writeFolders({ map: {}, no: {}, seen: {} }, h);
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });
        // Legitimate non-worktree gitdir (submodule / --separate-git-dir) still falls back to main.
        const sepGitDir = scratch();
        writeFileSync(join(sepGitDir, "HEAD"), "ref: refs/heads/main\n", {
          mode: 0o600,
        });
        mkdirSync(join(sepGitDir, "objects"));
        writeFileSync(pointer, `gitdir: ${sepGitDir}\n`, { mode: 0o600 });
        expect(resolveFolderHome(nested, h)).toEqual({
          instance: "main",
          source: "default",
        });

        // B1 R5: (a) pointer truncated to opted-out primary's `.git/` dir fails closed.
        writeFolders({ map: { [primary]: NO_INSTANCE }, no: {}, seen: {} }, h);
        writeFileSync(pointer, `gitdir: ${join(primary, ".git")}\n`, {
          mode: 0o600,
        });
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });

        // B1 R5: (b) empty HEAD with objects dir or empty commondir fails closed.
        writeFileSync(join(sepGitDir, "HEAD"), "", { mode: 0o600 });
        writeFileSync(pointer, `gitdir: ${sepGitDir}\n`, { mode: 0o600 });
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });
        const badCommonDir = scratch();
        writeFileSync(join(badCommonDir, "HEAD"), "", { mode: 0o600 });
        writeFileSync(join(badCommonDir, "commondir"), "", { mode: 0o600 });
        writeFileSync(pointer, `gitdir: ${badCommonDir}\n`, { mode: 0o600 });
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });

        // B1 R5: (c) malformed/empty .git pointer fails closed even with an explicit covering mapping.
        writeFileSync(pointer, "", { mode: 0o600 });
        writeFolders({ map: { [checkout]: "main" }, no: {}, seen: {} }, h);
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });

        // B1 R6: invalid ref syntax, empty/unrelated commondir with valid HEAD,
        // and symlinked worktrees registry all fail closed.
        const badRefDir = scratch();
        writeFileSync(join(badRefDir, "HEAD"), "ref: refs/heads/bad name\n", {
          mode: 0o600,
        });
        mkdirSync(join(badRefDir, "objects"));
        writeFileSync(pointer, `gitdir: ${badRefDir}\n`, { mode: 0o600 });
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });

        const emptyCommonWithObj = scratch();
        writeFileSync(
          join(emptyCommonWithObj, "HEAD"),
          "ref: refs/heads/main\n",
          { mode: 0o600 },
        );
        mkdirSync(join(emptyCommonWithObj, "objects"));
        writeFileSync(join(emptyCommonWithObj, "commondir"), "", {
          mode: 0o600,
        });
        writeFileSync(pointer, `gitdir: ${emptyCommonWithObj}\n`, {
          mode: 0o600,
        });
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });

        const unrelatedCommon = scratch();
        writeFileSync(join(unrelatedCommon, "HEAD"), "ref: refs/heads/main\n", {
          mode: 0o600,
        });
        writeFileSync(join(unrelatedCommon, "commondir"), `${scratch()}\n`, {
          mode: 0o600,
        });
        writeFileSync(pointer, `gitdir: ${unrelatedCommon}\n`, {
          mode: 0o600,
        });
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });

        const symRegDir = scratch();
        writeFileSync(join(symRegDir, "HEAD"), "ref: refs/heads/main\n", {
          mode: 0o600,
        });
        mkdirSync(join(symRegDir, "objects"));
        symlinkSync(scratch(), join(symRegDir, "worktrees"));
        writeFileSync(pointer, `gitdir: ${symRegDir}\n`, { mode: 0o600 });
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });

        // B1 R7: (a) `ref: main` (missing slash) fails closed on separate gitdir.
        writeFileSync(join(badRefDir, "HEAD"), "ref: main\n", { mode: 0o600 });
        writeFileSync(pointer, `gitdir: ${badRefDir}\n`, { mode: 0o600 });
        expect(resolveFolderHome(nested, h)).toEqual({
          unmapped: true,
          reason: "unusable",
        });

        // B1 R7: (b) registered worktree with invalid HEAD ref, empty/unrelated commondir,
        // or symlinked worktrees registry resolving to another worktrees dir all fail closed.
        const savedHead = readFileSync(join(admin, "HEAD"), "utf8");
        const savedCommon = existsSync(join(admin, "commondir"))
          ? readFileSync(join(admin, "commondir"), "utf8")
          : undefined;
        try {
          writeFileSync(pointer, savedPointer, { mode: 0o600 });
          writeFileSync(backlink, savedBacklink, { mode: 0o600 });
          writeFolders({ map: {}, no: {}, seen: {} }, h);

          writeFileSync(join(admin, "HEAD"), "ref: refs/heads/bad name\n", {
            mode: 0o600,
          });
          expect(resolveFolderHome(nested, h)).toEqual({
            unmapped: true,
            reason: "unusable",
          });

          writeFileSync(join(admin, "HEAD"), savedHead, { mode: 0o600 });
          writeFileSync(join(admin, "commondir"), "", { mode: 0o600 });
          expect(resolveFolderHome(nested, h)).toEqual({
            unmapped: true,
            reason: "unusable",
          });

          writeFileSync(join(admin, "commondir"), `${scratch()}\n`, {
            mode: 0o600,
          });
          expect(resolveFolderHome(nested, h)).toEqual({
            unmapped: true,
            reason: "unusable",
          });

          if (savedCommon !== undefined)
            writeFileSync(join(admin, "commondir"), savedCommon, {
              mode: 0o600,
            });
          // Symlinked worktrees registry resolving to another worktrees directory fails closed.
          const fakeGit = scratch();
          const symWt = join(fakeGit, "worktrees");
          symlinkSync(join(primary, ".git", "worktrees"), symWt);
          const wtName = admin.split("/").at(-1) as string;
          writeFileSync(pointer, `gitdir: ${join(symWt, wtName)}\n`, {
            mode: 0o600,
          });
          expect(resolveFolderHome(nested, h)).toEqual({
            unmapped: true,
            reason: "unusable",
          });
        } finally {
          writeFileSync(join(admin, "HEAD"), savedHead, { mode: 0o600 });
          if (savedCommon !== undefined)
            writeFileSync(join(admin, "commondir"), savedCommon, {
              mode: 0o600,
            });
          writeFileSync(pointer, savedPointer, { mode: 0o600 });
          writeFileSync(backlink, savedBacklink, { mode: 0o600 });
        }

        // R6: explicit worktree mapping wins even when primary has conflicting normalized keys.
        writeFileSync(pointer, savedPointer, { mode: 0o600 });
        writeFileSync(backlink, savedBacklink, { mode: 0o600 });
        writeFolders(
          {
            map: {
              [primary]: "work",
              [`${primary}/`]: NO_INSTANCE,
              [checkout]: "main",
            },
            no: {},
            seen: {},
          },
          h,
        );
        expect(resolveFolderHome(nested, h)).toEqual({
          instance: "main",
          source: "explicit",
        });

        // R6: changedSuggestionNote uses the same effective target key as `use` for nested overrides.
        const pkgDir = join(primary, "packages", "sub");
        mkdirSync(pkgDir, { recursive: true });
        const sug = "https://next.example.com";
        writeFileSync(
          join(primary, ".oa-bus.json"),
          JSON.stringify({ instance: sug }),
          { mode: 0o600 },
        );
        writeFolders(
          {
            map: { [primary]: NO_INSTANCE, [pkgDir]: "main" },
            no: {},
            seen: { [pkgDir]: sug },
          },
          h,
        );
        expect(changedSuggestionNote(pkgDir, h, primary)).toBeUndefined();
      } finally {
        writeFileSync(pointer, savedPointer, { mode: 0o600 });
        writeFileSync(backlink, savedBacklink, { mode: 0o600 });
      }
    }
  });

  it("an entry naming an instance that is gone counts as unmapped", () => {
    const h = multi();
    const a = scratch();
    writeFolders({ map: { [a]: "gone" }, no: {}, seen: {} }, h);
    expect(folderHomeLookup(h)(a)).toEqual({ unmapped: true });
    expect(resolveFolderHome(a, h)).toEqual({
      unmapped: true,
      reason: "stale",
      staleName: "gone",
    });
  });

  it("folders.json is 0600 and an unsafe or broken file maps nothing", () => {
    const h = multi();
    const a = scratch();
    writeFolders({ map: { [a]: "work" }, no: {}, seen: {} }, h);
    expect(statSync(foldersFile(h)).mode & 0o777).toBe(0o600);
    writeFileSync(foldersFile(h), "{not json", { mode: 0o600 });
    expect(folderHomeLookup(h)(a)).toEqual({ unmapped: true });
    expect(resolveFolderHome(a, h)).toEqual({
      unmapped: true,
      reason: "unusable",
    });
    expect(readFolders(h)).toEqual({ map: {}, no: {}, seen: {} });
  });

  it("coveringEntry compares whole path segments", () => {
    const f = { map: { "/a/b": "x" }, no: {}, seen: {} };
    expect(coveringEntry(f, "/a/bc")).toBeUndefined();
    expect(coveringEntry(f, "/a/b/c")?.name).toBe("x");
  });

  it("the unmapped note is said once per opted-out folder, never for mapped or default-main ones", () => {
    const h = multi();
    const a = scratch();
    const b = scratch();
    const c = scratch();
    writeFolders(
      { map: { [a]: NO_INSTANCE, [b]: "work" }, no: {}, seen: {} },
      h,
    );
    expect(unmappedFolderNote(a, h)).toBe(
      "This folder is not connected to a bus instance. Run oa-bus use in this folder.",
    );
    expect(unmappedFolderNote(a, h)).toBeUndefined();
    expect(unmappedFolderNote(b, h)).toBeUndefined();
    expect(unmappedFolderNote(c, h)).toBeUndefined();
  });
});

describe("repo suggestion (#2793 S2)", () => {
  const put = (dir: string, body: unknown) =>
    writeFileSync(join(dir, ".oa-bus.json"), JSON.stringify(body), {
      mode: 0o600,
    });

  it("reads one https host[:port] and returns it canonical", () => {
    const d = scratch();
    put(d, { instance: "https://Work.Example.com:8443" });
    expect(readSuggestion(d)).toBe("https://work.example.com:8443");
  });

  it.each([
    "http://w.example.com",
    "https://w.example.com/path",
    "https://u:p@w.example.com",
    "https://w.example.com?x=1",
    "https://w.example.com#f",
    "https://w.example.com?",
    "w.example.com",
    "https://w.example.com/ ",
  ])("refuses the whole file for %s", (bad) => {
    const d = scratch();
    put(d, { namespace: "team", instance: bad });
    expect(readSuggestion(d)).toBeUndefined();
    // The same file also gives no namespace, as an invalid file does today.
    const log = vi.fn();
    expect(
      resolveNamespace(d, { gitRemote: () => null, gitRoot: () => null, log })
        .source,
    ).toBe("cwd");
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/invalid/));
  });

  it("a Cyrillic lookalike comes back in xn-- form", () => {
    const d = scratch();
    put(d, { instance: "https://аrtifacts.example.com" });
    expect(readSuggestion(d)).toMatch(/^https:\/\/xn--/);
  });

  it("ignores a file others can write, as the namespace file is", () => {
    const d = scratch();
    put(d, { instance: "https://w.example.com" });
    expect(readSuggestion(d, { uid: (process.getuid?.() ?? 0) + 1 })).toBe(
      undefined,
    );
  });

  it("a file deeper than the mapped folder is ignored", () => {
    const top = scratch();
    const deep = join(top, "a", "b");
    mkdirSync(deep, { recursive: true });
    put(deep, { instance: "https://deep.example.com" });
    put(top, { instance: "https://top.example.com" });
    expect(readSuggestion(deep)).toBe("https://deep.example.com");
    expect(readSuggestion(deep, { below: top })).toBe(
      "https://top.example.com",
    );
  });
});

describe("namespace approvals are kept per instance (#2793 S2)", () => {
  it("a namespace approved on one instance is still unapproved on another", () => {
    const h = scratch();
    const dir = join(scratch(), "r");
    mkdirSync(dir);
    writeFileSync(join(dir, ".oa-bus.json"), '{"namespace":"team"}', {
      mode: 0o600,
    });
    writeApprovals([{ dir, namespace: "team" }], h, "work");
    expect(namespacesFile(h)).toBe(join(h, "namespaces.json"));
    expect(namespacesFile(h, "work")).toBe(join(h, "namespaces.work.json"));
    const on = (instance: string) =>
      resolveNamespace(dir, {
        gitRemote: () => null,
        gitRoot: () => null,
        namespacesFile: namespacesFile(h, instance),
      }).namespace;
    expect(on("work")).toBe("team");
    expect(on("other")).toBe("r");
    expect(on("main")).toBe("r");
    expect(
      isApproved(
        dir,
        "team",
        readApprovals(namespacesFile(h, "other")).entries,
      ),
    ).toBe(false);
    expect(existsSync(join(h, "namespaces.json"))).toBe(false);
  });
});
