import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { habitsOff } from "../src/habits-off.ts";

const dirs: string[] = [];
const mkTmp = () => {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "oa-habits-4260-")));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("habitsOff win32 POSIX mode guard (#4260)", () => {
  it.skipIf(process.platform === "win32")(
    "POSIX rejects group/world-writable install.json while accepting 0o600",
    () => {
      const home = mkTmp();
      const file = join(home, "install.json");
      writeFileSync(file, JSON.stringify({ habits: { optedOut: true } }));

      chmodSync(file, 0o666);
      expect(habitsOff(home, "linux")).toBe(false);

      chmodSync(file, 0o664);
      expect(habitsOff(home, "darwin")).toBe(false);

      chmodSync(file, 0o600);
      expect(habitsOff(home, "linux")).toBe(true);
    },
  );

  it("win32 skips POSIX mode-bit rejection while still rejecting symlinks and directories", () => {
    const home = mkTmp();
    const file = join(home, "install.json");
    writeFileSync(file, JSON.stringify({ habits: { optedOut: true } }));
    chmodSync(file, 0o666);

    expect(habitsOff(home, "win32")).toBe(true);

    const symHome = mkTmp();
    symlinkSync(file, join(symHome, "install.json"));
    expect(habitsOff(symHome, "win32")).toBe(false);
    expect(habitsOff(symHome, "linux")).toBe(false);

    const dirHome = mkTmp();
    mkdirSync(join(dirHome, "install.json"));
    expect(habitsOff(dirHome, "win32")).toBe(false);
  });
});
