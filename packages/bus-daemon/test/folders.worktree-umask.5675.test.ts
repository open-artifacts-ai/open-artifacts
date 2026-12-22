import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveFolderHome, writeFolders } from "../src/folders.ts";
import { saveInstance } from "../src/instances.ts";

const TOKEN = `oa_machine_${"a".repeat(28)}7f3a`;
const me = process.getuid?.() ?? 0;
const myGid = process.getgid?.() ?? 0;
// Injected so the result does not depend on the host's /etc/group.
const privateGroup = { gid: myGid, isPrivate: () => true };
const sharedGroup = { gid: myGid, isPrivate: () => false };

const made: string[] = [];
const scratch = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "ob-5675-")));
  made.push(d);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A home with main and `work`, so a lost mapping shows as `main`. */
const busHome = () => {
  const h = scratch();
  writeFileSync(
    join(h, "machine.json"),
    JSON.stringify({ hub: "https://m.example.com", machine_token: TOKEN }),
    { mode: 0o600 },
  );
  saveInstance(
    {
      name: "work",
      hub: "https://w.example.com",
      machine_id: "",
      label: "l",
      machine_token: TOKEN,
    },
    h,
  );
  return h;
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", [
    "-C",
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ]);
const commit = (cwd: string) =>
  git(cwd, "commit", "--allow-empty", "-qm", "initial");

const adminOf = (checkout: string) =>
  realpathSync(
    resolve(
      checkout,
      readFileSync(join(checkout, ".git"), "utf8").slice(8).trimEnd(),
    ),
  );

/** What git writes for a worktree, all 0664 as under `umask 0002`. */
const metadata = (checkout: string) => {
  const admin = adminOf(checkout);
  return {
    ".git": join(checkout, ".git"),
    HEAD: join(admin, "HEAD"),
    commondir: join(admin, "commondir"),
    gitdir: join(admin, "gitdir"),
  };
};
const groupWritable = (checkout: string) => {
  for (const f of Object.values(metadata(checkout))) chmodSync(f, 0o664);
};

const worktree = () => {
  const primary = scratch();
  const checkout = join(scratch(), "side");
  git(primary, "init", "-q");
  commit(primary);
  git(primary, "worktree", "add", "-q", "--detach", checkout);
  groupWritable(checkout);
  return { primary, checkout };
};

const FILES = [".git", "HEAD", "commondir", "gitdir"] as const;
const UNUSABLE = { unmapped: true, reason: "unusable" };

describe.skipIf(process.platform === "win32")(
  "#5675: git worktree files that are 0664",
  () => {
    const resolveWith = (
      cwd: string,
      h: string,
      check: Parameters<typeof resolveFolderHome>[3] = { group: privateGroup },
    ) => resolveFolderHome(cwd, h, undefined, check);

    it("resolves to the primary checkout's instance, or the worktree's own", () => {
      const h = busHome();
      const { primary, checkout } = worktree();
      writeFolders({ map: { [primary]: "work" }, no: {}, seen: {} }, h);
      expect(resolveWith(checkout, h)).toEqual({
        instance: "work",
        source: "explicit",
      });
      writeFolders(
        { map: { [primary]: "work", [checkout]: "main" }, no: {}, seen: {} },
        h,
      );
      expect(resolveWith(checkout, h)).toEqual({
        instance: "main",
        source: "explicit",
      });
    });

    it.each(FILES)("refuses a world-writable %s", (name) => {
      const h = busHome();
      const { checkout } = worktree();
      chmodSync(metadata(checkout)[name], 0o666);
      expect(resolveWith(checkout, h)).toEqual(UNUSABLE);
    });

    it.each(FILES)("refuses a %s writable by a shared group", (name) => {
      const h = busHome();
      const { checkout } = worktree();
      for (const f of Object.values(metadata(checkout))) chmodSync(f, 0o644);
      chmodSync(metadata(checkout)[name], 0o664);
      expect(resolveWith(checkout, h, { group: sharedGroup })).toEqual(
        UNUSABLE,
      );
    });

    it("refuses another user's worktree files", () => {
      const h = busHome();
      const { checkout } = worktree();
      expect(
        resolveWith(checkout, h, { uid: me + 1, group: privateGroup }),
      ).toEqual(UNUSABLE);
    });

    it("reads the other checkout's 0664 .git for a copied pointer", () => {
      const h = busHome();
      const { primary, checkout } = worktree();
      writeFolders({ map: { [primary]: "work" }, no: {}, seen: {} }, h);
      const copy = scratch();
      writeFileSync(join(copy, ".git"), readFileSync(join(checkout, ".git")));
      chmodSync(join(copy, ".git"), 0o664);
      // Not the registered worktree, so no inherited mapping.
      expect(resolveWith(copy, h)).toEqual({
        instance: "main",
        source: "default",
      });
    });

    it("accepts a --separate-git-dir checkout that has a worktree", () => {
      const h = busHome();
      const checkout = scratch();
      const gitDir = join(scratch(), "repo.git");
      git(checkout, "init", "-q", `--separate-git-dir=${gitDir}`);
      commit(checkout);
      const side = join(scratch(), "side");
      git(checkout, "worktree", "add", "-q", "--detach", side);
      groupWritable(side);
      chmodSync(join(checkout, ".git"), 0o664);
      chmodSync(join(gitDir, "HEAD"), 0o664);
      expect(readdirSync(join(gitDir, "worktrees"))).toHaveLength(1);
      expect(resolveWith(checkout, h)).toEqual({
        instance: "main",
        source: "default",
      });
    });
  },
);
