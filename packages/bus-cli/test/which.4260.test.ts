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
import { DEFAULT_PATHEXT, findOnPath, which } from "../src/which.ts";

const dirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "oa-which-4260-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("cross-platform PATH resolver (#4260)", () => {
  describe("win32 PATH x PATHEXT", () => {
    it("resolves .exe, .cmd, .bat, and .com via default PATHEXT", () => {
      const bin = mkTmp();
      writeFileSync(join(bin, "claude.exe"), "bin");
      writeFileSync(join(bin, "codex.cmd"), "cmd");
      writeFileSync(join(bin, "opencode.bat"), "bat");
      writeFileSync(join(bin, "tool.com"), "com");
      const opts = { platform: "win32", env: { PATH: bin } };

      expect(findOnPath("claude", opts)).toBe(join(bin, "claude.exe"));
      expect(findOnPath("codex", opts)).toBe(join(bin, "codex.cmd"));
      expect(findOnPath("opencode", opts)).toBe(join(bin, "opencode.bat"));
      expect(findOnPath("tool", opts)).toBe(join(bin, "tool.com"));
      expect(which("claude", opts)).toBe(true);
      expect(DEFAULT_PATHEXT).toBe(".COM;.EXE;.BAT;.CMD");
    });

    it("strips surrounding quotes around PATH entries (including paths with spaces)", () => {
      const root = mkTmp();
      const spaced = join(root, "Program Files", "Claude Code");
      const other = join(root, "other");
      mkdirSync(spaced, { recursive: true });
      mkdirSync(other, { recursive: true });
      writeFileSync(join(spaced, "claude.exe"), "bin");
      writeFileSync(join(other, "codex.cmd"), "cmd");

      const env = { Path: `"${spaced}";"${other}"` };
      expect(findOnPath("claude", { platform: "win32 x64", env })).toBe(
        join(spaced, "claude.exe"),
      );
      expect(findOnPath("codex", { platform: "win32", env })).toBe(
        join(other, "codex.cmd"),
      );
    });

    it("matches PATHEXT and filenames case-insensitively and preserves PATHEXT precedence", () => {
      const bin = mkTmp();
      writeFileSync(join(bin, "Claude.Exe"), "exe");
      writeFileSync(join(bin, "CLAUDE.CMD"), "cmd");
      writeFileSync(join(bin, "hermes.BAT"), "bat");

      // Default PATHEXT puts .EXE before .CMD
      expect(
        findOnPath("claude", {
          platform: "win32",
          env: { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        }),
      ).toBe(join(bin, "Claude.Exe"));

      // Custom lowercase pathext puts .cmd before .exe
      expect(
        findOnPath("claude", {
          platform: "win32",
          env: { Path: bin, pathext: ".cmd;.exe" },
        }),
      ).toBe(join(bin, "CLAUDE.CMD"));

      // Exact cmd with extension matches case-insensitively
      expect(
        findOnPath("HERMES.bat", {
          platform: "win32",
          env: { PATH: bin },
        }),
      ).toBe(join(bin, "hermes.BAT"));
    });

    it("ignores directory collisions and continues to real files", () => {
      const first = mkTmp();
      const second = mkTmp();
      mkdirSync(join(first, "claude"));
      mkdirSync(join(first, "claude.exe"));
      writeFileSync(join(second, "claude.cmd"), "cmd");

      expect(
        findOnPath("claude", {
          platform: "win32",
          env: { PATH: `${first};${second}` },
        }),
      ).toBe(join(second, "claude.cmd"));

      // Only directories exist -> missing
      expect(
        findOnPath("claude", {
          platform: "win32",
          env: { PATH: first },
        }),
      ).toBeUndefined();
    });

    it("returns undefined for missing binaries, non-PATHEXT files, or empty input", () => {
      const bin = mkTmp();
      writeFileSync(join(bin, "claude.txt"), "not executable");
      writeFileSync(join(bin, "only-exe.exe"), "exe");

      expect(
        findOnPath("claude", { platform: "win32", env: { PATH: bin } }),
      ).toBeUndefined();
      expect(
        findOnPath("only-exe", {
          platform: "win32",
          env: { PATH: bin, PATHEXT: ".CMD;.BAT" },
        }),
      ).toBeUndefined();
      expect(which("missing", { platform: "win32", env: { PATH: bin } })).toBe(
        false,
      );
      expect(which("", { platform: "win32", env: { PATH: bin } })).toBe(false);
      expect(which("claude", { platform: "win32", env: {} })).toBe(false);
    });

    it("resolves exact file without extension if present and handles explicit paths", () => {
      const bin = mkTmp();
      writeFileSync(join(bin, "claude"), "shim");
      expect(
        findOnPath("claude", { platform: "win32", env: { PATH: bin } }),
      ).toBe(join(bin, "claude"));

      const direct = mkTmp();
      writeFileSync(join(direct, "mytool.exe"), "bin");
      expect(
        findOnPath(join(direct, "mytool"), { platform: "win32", env: {} }),
      ).toBe(join(direct, "mytool.exe"));
    });
  });

  describe("POSIX PATH and X_OK", () => {
    it("finds executable files and rejects non-executable files (X_OK)", () => {
      const bin = mkTmp();
      const execFile = join(bin, "claude");
      const nonExec = join(bin, "not-exec");
      writeFileSync(execFile, "#!/bin/sh\n");
      chmodSync(execFile, 0o755);
      writeFileSync(nonExec, "#!/bin/sh\n");
      chmodSync(nonExec, 0o644);

      const opts = { platform: "linux", env: { PATH: bin } };
      expect(findOnPath("claude", opts)).toBe(execFile);
      expect(which("claude", opts)).toBe(true);
      expect(findOnPath("not-exec", opts)).toBeUndefined();
      expect(which("not-exec", opts)).toBe(false);
    });

    it("skips directories and non-executable hits in earlier PATH entries", () => {
      const first = mkTmp();
      const second = mkTmp();
      mkdirSync(join(first, "claude"), { mode: 0o755 });
      writeFileSync(join(first, "codex"), "nope");
      chmodSync(join(first, "codex"), 0o644);

      const realClaude = join(second, "claude");
      const realCodex = join(second, "codex");
      writeFileSync(realClaude, "#!/bin/sh\n");
      chmodSync(realClaude, 0o755);
      writeFileSync(realCodex, "#!/bin/sh\n");
      chmodSync(realCodex, 0o755);

      const opts = {
        platform: "darwin",
        env: { PATH: `${first}:${second}` },
      };
      expect(findOnPath("claude", opts)).toBe(realClaude);
      expect(findOnPath("codex", opts)).toBe(realCodex);
    });

    it("follows symlinks to executable files and rejects broken symlinks", () => {
      const bin = mkTmp();
      const target = join(mkTmp(), "real-claude");
      writeFileSync(target, "#!/bin/sh\n");
      chmodSync(target, 0o755);
      symlinkSync(target, join(bin, "claude"));
      symlinkSync(join(bin, "does-not-exist"), join(bin, "broken"));

      const opts = { platform: "linux", env: { PATH: bin } };
      expect(findOnPath("claude", opts)).toBe(join(bin, "claude"));
      expect(findOnPath("broken", opts)).toBeUndefined();
    });

    it("handles missing binaries, empty PATH, and explicit paths", () => {
      const bin = mkTmp();
      const explicit = join(bin, "tool");
      writeFileSync(explicit, "#!/bin/sh\n");
      chmodSync(explicit, 0o755);

      expect(findOnPath(explicit, { platform: "linux", env: {} })).toBe(
        explicit,
      );
      expect(which("missing", { platform: "linux", env: { PATH: bin } })).toBe(
        false,
      );
      expect(which("claude", { platform: "linux", env: {} })).toBe(false);
    });
  });
});
