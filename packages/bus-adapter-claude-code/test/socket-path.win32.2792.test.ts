import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claudeReturnDir,
  claudeReturnPipePath,
  daemonSocketPath,
  isNamedPipePath,
  PIPE_SECRET_FILE,
  readPipeSecret,
  rotatePipeSecret,
  shortDirInUse,
  socketDirProblem,
  unsafeSocketDir,
} from "../src/socket-path.ts";

const dirs: string[] = [];
const mkTmp = () => {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "oa-sock-win-")));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Windows named-pipe socket-path derivation (#2792, #4260)", () => {
  it("never creates pipe-secret on client read and returns unguessable non-existent pipes when missing (#4274)", () => {
    const emptyHome = mkTmp();
    expect(readPipeSecret(emptyHome)).toBeNull();
    const missing1 = daemonSocketPath(emptyHome, "win32");
    const missing2 = daemonSocketPath(emptyHome, "win32");
    expect(missing1).toMatch(/^\\\\\.\\pipe\\oa-bus-none-[0-9a-f]{24}$/);
    expect(missing2).toMatch(/^\\\\\.\\pipe\\oa-bus-none-[0-9a-f]{24}$/);
    expect(missing1).not.toBe(missing2);
    expect(existsSync(join(emptyHome, PIPE_SECRET_FILE))).toBe(false);
  });

  it("rotates a 32-byte random pipe-secret atomically and derives \\\\.\\pipe\\oa-bus-<24hex> on win32", () => {
    const homeA = mkTmp();
    const homeB = mkTmp();
    const secA1 = rotatePipeSecret(homeA);
    const secB = rotatePipeSecret(homeB);
    expect(secA1).toMatch(/^[0-9a-f]{64}$/);
    expect(secB).toMatch(/^[0-9a-f]{64}$/);
    expect(secA1).not.toBe(secB);

    const a1 = daemonSocketPath(homeA, "win32");
    const a2 = daemonSocketPath(homeA, "win32");
    const b = daemonSocketPath(homeB, "win32");
    expect(a1).toMatch(/^\\\\\.\\pipe\\oa-bus-[0-9a-f]{24}$/);
    expect(a1).toBe(a2);
    expect(b).toMatch(/^\\\\\.\\pipe\\oa-bus-[0-9a-f]{24}$/);
    expect(a1).not.toBe(b);
    expect(a1.length).toBeLessThanOrEqual(64);
    expect(isNamedPipePath(a1)).toBe(true);

    const secretFile = join(homeA, PIPE_SECRET_FILE);
    expect(existsSync(secretFile)).toBe(true);
    expect(readFileSync(secretFile, "utf8").trim()).toBe(secA1);
    if (process.platform !== "win32") {
      expect(lstatSync(secretFile).mode & 0o777).toBe(0o600);
    }

    // Rotating again produces a brand-new secret and pipe path.
    const secA2 = rotatePipeSecret(homeA);
    expect(secA2).toMatch(/^[0-9a-f]{64}$/);
    expect(secA2).not.toBe(secA1);
    expect(daemonSocketPath(homeA, "win32")).not.toBe(a1);
  });

  it("cannot be derived from the home path alone and changes when pipe-secret rotates", () => {
    const home = mkTmp();
    const firstSecret = rotatePipeSecret(home);
    const pipe1 = daemonSocketPath(home, "win32");
    const homeOnlyHash = createHash("sha256")
      .update(home.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase())
      .digest("hex")
      .slice(0, 24);
    expect(pipe1).not.toBe(`\\\\.\\pipe\\oa-bus-${homeOnlyHash}`);

    const rotatedSecret = rotatePipeSecret(home);
    expect(rotatedSecret).not.toBe(firstSecret);

    const pipe2 = daemonSocketPath(home, "win32");
    expect(pipe2).toMatch(/^\\\\\.\\pipe\\oa-bus-[0-9a-f]{24}$/);
    expect(pipe2).not.toBe(pipe1);

    // Claude return pipe path also depends on the secret and cannot be guessed from path+name alone.
    const ret1 = claudeReturnPipePath(
      join(home, "claude-return"),
      "deadbeef",
      firstSecret,
    );
    const ret2 = claudeReturnPipePath(
      join(home, "claude-return"),
      "deadbeef",
      rotatedSecret,
    );
    expect(ret1).toMatch(/^\\\\\.\\pipe\\oa-bus-ret-[0-9a-f]{24}$/);
    expect(ret2).toMatch(/^\\\\\.\\pipe\\oa-bus-ret-[0-9a-f]{24}$/);
    expect(ret1).not.toBe(ret2);
  });

  it("refuses a symlink at pipe-secret for both read and rotate", () => {
    const home = mkTmp();
    const target = join(home, "other");
    writeFileSync(target, `${"c".repeat(64)}\n`);
    symlinkSync(target, join(home, PIPE_SECRET_FILE));
    expect(() => readPipeSecret(home)).toThrow(/not a regular file/);
    expect(() => rotatePipeSecret(home)).toThrow(/not a regular file/);
  });

  it("normalizes case, slash direction, and trailing separators on win32", () => {
    const secret = "1".repeat(64);
    const p1 = daemonSocketPath("C:\\Users\\Alice\\.oa-bus", "win32", secret);
    const p2 = daemonSocketPath("c:/users/alice/.oa-bus/", "win32", secret);
    const p3 = daemonSocketPath(
      "C:\\USERS\\ALICE\\.OA-BUS\\\\",
      "win32",
      secret,
    );
    expect(p1).toBe(p2);
    expect(p2).toBe(p3);
  });

  it("never exceeds Windows pipe limits even for very long homes", () => {
    const longHome = `C:\\Users\\Alice\\${"nested-dir\\".repeat(30)}.oa-bus`;
    const pipe = daemonSocketPath(longHome, "win32", "2".repeat(64));
    expect(pipe).toMatch(/^\\\\\.\\pipe\\oa-bus-[0-9a-f]{24}$/);
    expect(pipe.length).toBe(40);
    expect(shortDirInUse(longHome, "win32")).toBe(false);
    expect(socketDirProblem(longHome, "win32")).toBeNull();
  });

  it("isNamedPipePath recognizes Windows pipe prefixes and rejects POSIX paths", () => {
    expect(
      isNamedPipePath("\\\\.\\pipe\\oa-bus-0123456789abcdef01234567"),
    ).toBe(true);
    expect(isNamedPipePath("\\\\?\\PIPE\\oa-bus-test")).toBe(true);
    expect(isNamedPipePath("/tmp/oa-bus/daemon.sock")).toBe(false);
    expect(isNamedPipePath("C:\\Users\\Alice\\.oa-bus\\daemon.sock")).toBe(
      false,
    );
  });

  it("claudeReturnDir stays under canonical home on win32", () => {
    const dir = mkTmp();
    expect(claudeReturnDir(dir, "win32")).toBe(join(dir, "claude-return"));
  });

  it("unsafeSocketDir skips POSIX uid/mode on win32 while rejecting symlinks and files", () => {
    const dir = mkTmp();
    const real = join(dir, "real");
    mkdirSync(real);
    if (process.platform !== "win32") chmodSync(real, 0o777);
    expect(unsafeSocketDir(real, "win32")).toBeNull();

    const file = join(dir, "file");
    writeFileSync(file, "not a dir");
    expect(unsafeSocketDir(file, "win32")).toBe("is not a folder");

    const link = join(dir, "link");
    symlinkSync(real, link);
    expect(unsafeSocketDir(link, "win32")).toBe("is a symlink");
  });
});
