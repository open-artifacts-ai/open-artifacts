import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claudeReturnDir,
  daemonSocketPath,
  isNamedPipePath,
  shortDirInUse,
  socketDirProblem,
  unsafeSocketDir,
} from "../src/socket-path.ts";

const dirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "oa-sock-win-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Windows named-pipe socket-path derivation (#2792, #4260)", () => {
  it("derives deterministic per-home \\\\.\\pipe\\oa-bus-<24hex> paths on win32", () => {
    const a = daemonSocketPath("C:\\Users\\Alice\\.oa-bus", "win32");
    const b = daemonSocketPath("C:\\Users\\Bob\\.oa-bus", "win32");
    expect(a).toMatch(/^\\\\\.\\pipe\\oa-bus-[0-9a-f]{24}$/);
    expect(b).toMatch(/^\\\\\.\\pipe\\oa-bus-[0-9a-f]{24}$/);
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThanOrEqual(64);
    expect(isNamedPipePath(a)).toBe(true);
  });

  it("normalizes case, slash direction, and trailing separators on win32", () => {
    const p1 = daemonSocketPath("C:\\Users\\Alice\\.oa-bus", "win32");
    const p2 = daemonSocketPath("c:/users/alice/.oa-bus/", "win32");
    const p3 = daemonSocketPath("C:\\USERS\\ALICE\\.OA-BUS\\\\", "win32");
    expect(p1).toBe(p2);
    expect(p2).toBe(p3);
  });

  it("never exceeds Windows pipe limits even for very long homes", () => {
    const longHome = `C:\\Users\\Alice\\${"nested-dir\\".repeat(30)}.oa-bus`;
    const pipe = daemonSocketPath(longHome, "win32");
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
