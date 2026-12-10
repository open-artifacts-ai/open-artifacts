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
import { readOwnFile } from "../src/own-file.ts";

const dirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "oa-ownfile-4260-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("readOwnFile win32 POSIX mode guard (#4260)", () => {
  it("POSIX rejects 0o666/0o664 files while win32 skips POSIX mode bits", () => {
    const dir = mkTmp();
    const file = join(dir, "config.json");
    writeFileSync(file, '{"ok":true}');
    chmodSync(file, 0o666);

    expect(
      readOwnFile(file, process.getuid?.(), { platform: "linux" }),
    ).toEqual({ state: "unsafe", why: "is writable by others" });
    expect(
      readOwnFile(file, process.getuid?.(), { platform: "win32" }),
    ).toEqual({ state: "ok", text: '{"ok":true}' });
  });

  it("win32 still rejects symlinks, directories, missing files, and oversized files", () => {
    const dir = mkTmp();
    const real = join(dir, "real.json");
    writeFileSync(real, "0123456789");
    chmodSync(real, 0o666);

    const link = join(dir, "link.json");
    symlinkSync(real, link);
    expect(readOwnFile(link, undefined, { platform: "win32" })).toEqual({
      state: "unsafe",
      why: "is a symlink",
    });

    const subdir = join(dir, "sub");
    mkdirSync(subdir);
    expect(readOwnFile(subdir, undefined, { platform: "win32" })).toEqual({
      state: "unsafe",
      why: "is not a regular file",
    });

    expect(
      readOwnFile(join(dir, "missing.json"), undefined, { platform: "win32" }),
    ).toEqual({ state: "none" });

    expect(
      readOwnFile(real, undefined, { platform: "win32", maxBytes: 4 }),
    ).toEqual({ state: "unsafe", why: "is too large" });
  });
});
