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
import { checkLogDir, logs } from "../src/commands/logs.ts";
import { fakeCtx } from "./fake.ts";

const dirs: string[] = [];
const mkTmp = () => {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "oa-logs-4260-")));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("logs win32 POSIX mode-bit guard (#4260)", () => {
  it.skipIf(process.platform === "win32")(
    "POSIX rejects 0o755 and 0o777 logs folders while accepting 0o700",
    async () => {
      for (const badMode of [0o755, 0o777]) {
        const ctx = fakeCtx({ platform: "linux x64" });
        const logDir = join(ctx.home, "logs");
        mkdirSync(logDir, { recursive: true });
        chmodSync(logDir, badMode);
        writeFileSync(join(logDir, "daemon.log"), "secret line\n");

        expect(checkLogDir(logDir, "linux")).toEqual({
          ok: false,
          why: "it is open to other users (want mode 0700)",
        });
        expect(await logs(ctx)).toBe(1);
        expect(ctx.out().join("\n")).toContain(
          "it is open to other users (want mode 0700)",
        );
      }

      const okCtx = fakeCtx({ platform: "darwin arm64" });
      const okDir = join(okCtx.home, "logs");
      mkdirSync(okDir, { recursive: true });
      chmodSync(okDir, 0o700);
      writeFileSync(join(okDir, "daemon.log"), "started\n");

      expect(checkLogDir(okDir, "darwin").ok).toBe(true);
      expect(await logs(okCtx)).toBe(0);
      expect(okCtx.out()).toEqual(["started"]);
    },
  );

  it("win32 skips POSIX mode-bit rejection for 0o755 and 0o777 logs folders", async () => {
    for (const mode of [0o755, 0o777]) {
      const ctx = fakeCtx({ platform: "win32 x64" });
      const logDir = join(ctx.home, "logs");
      mkdirSync(logDir, { recursive: true });
      chmodSync(logDir, mode);
      writeFileSync(join(logDir, "daemon.log"), "win32 daemon ok\n");

      expect(checkLogDir(logDir, "win32").ok).toBe(true);
      expect(await logs(ctx)).toBe(0);
      expect(ctx.out()).toEqual(["win32 daemon ok"]);
    }
  });

  it("both POSIX and win32 reject symlinked logs folders and non-directories", async () => {
    for (const platform of ["linux x64", "win32 x64"]) {
      const target = mkTmp();
      chmodSync(target, 0o700);
      writeFileSync(join(target, "daemon.log"), "from target\n");

      const symCtx = fakeCtx({ platform });
      mkdirSync(symCtx.home, { recursive: true });
      symlinkSync(target, join(symCtx.home, "logs"));

      expect(checkLogDir(join(symCtx.home, "logs"), platform)).toEqual({
        ok: false,
        why: "it is a symlink",
      });
      expect(await logs(symCtx)).toBe(1);
      expect(symCtx.out().join("\n")).toContain("it is a symlink");

      const fileCtx = fakeCtx({ platform });
      mkdirSync(fileCtx.home, { recursive: true });
      writeFileSync(join(fileCtx.home, "logs"), "not a dir");
      expect(checkLogDir(join(fileCtx.home, "logs"), platform)).toEqual({
        ok: false,
        why: "it is not a folder",
      });
      expect(await logs(fileCtx)).toBe(1);
    }
  });

  it("both POSIX and win32 skip symlinked daemon.log files", async () => {
    const platforms =
      process.platform === "win32" ? ["win32 x64"] : ["linux x64", "win32 x64"];
    for (const platform of platforms) {
      const outside = mkTmp();
      const secret = join(outside, "secret.txt");
      writeFileSync(secret, "do not leak\n");

      const ctx = fakeCtx({ platform });
      const logDir = join(ctx.home, "logs");
      mkdirSync(logDir, { recursive: true });
      chmodSync(logDir, 0o700);
      symlinkSync(secret, join(logDir, "daemon.log"));

      expect(await logs(ctx)).toBe(0);
      expect(ctx.out().join("\n")).toContain("not a regular file");
      expect(ctx.out().join("\n")).not.toContain("do not leak");
    }
  });
});
