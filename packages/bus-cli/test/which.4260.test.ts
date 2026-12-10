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
import { makeExec, resolveExecInvocation } from "../src/deps.ts";
import { readMachine } from "../src/machine.ts";
import {
  DEFAULT_PATHEXT,
  findOnPath,
  splitWinPath,
  which,
} from "../src/which.ts";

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
    it("resolves .exe, .cmd, .bat, and .com via default PATHEXT with actual on-disk casing", () => {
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

    it("parses quoted PATH entries quote-aware (including spaces and literal semicolons inside quotes)", () => {
      const root = mkTmp();
      const spaced = join(root, "Program Files", "Claude Code");
      const semi = join(root, "Work;Tools");
      const other = join(root, "other");
      mkdirSync(spaced, { recursive: true });
      mkdirSync(semi, { recursive: true });
      mkdirSync(other, { recursive: true });
      writeFileSync(join(spaced, "claude.exe"), "bin");
      writeFileSync(join(semi, "opencode.cmd"), "cmd");
      writeFileSync(join(other, "codex.cmd"), "cmd");

      expect(splitWinPath(`"${semi}";"${spaced}";${other}`)).toEqual([
        semi,
        spaced,
        other,
      ]);

      const env = { Path: `"${semi}";"${spaced}";"${other}"` };
      expect(findOnPath("opencode", { platform: "win32", env })).toBe(
        join(semi, "opencode.cmd"),
      );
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

      // Exact cmd with PATHEXT extension matches case-insensitively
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

    it("NEVER matches extensionless files or non-PATHEXT files like readme.txt", () => {
      const bin = mkTmp();
      writeFileSync(join(bin, "claude"), "extensionless");
      writeFileSync(join(bin, "readme.txt"), "not executable");
      writeFileSync(join(bin, "only-exe.exe"), "exe");

      expect(
        findOnPath("claude", { platform: "win32", env: { PATH: bin } }),
      ).toBeUndefined();
      expect(
        findOnPath("readme.txt", { platform: "win32", env: { PATH: bin } }),
      ).toBeUndefined();
      expect(
        findOnPath("only-exe", {
          platform: "win32",
          env: { PATH: bin, PATHEXT: ".CMD;.BAT" },
        }),
      ).toBeUndefined();
      expect(
        findOnPath("only-exe.exe", {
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

    it("resolves explicit absolute paths with PATHEXT and rejects relative paths or traversal", () => {
      const direct = mkTmp();
      writeFileSync(join(direct, "mytool.exe"), "bin");
      expect(
        findOnPath(join(direct, "mytool"), { platform: "win32", env: {} }),
      ).toBe(join(direct, "mytool.exe"));

      // Reject relative paths containing separators or ..
      expect(
        findOnPath("./mytool", { platform: "win32", env: { PATH: direct } }),
      ).toBeUndefined();
      expect(
        findOnPath("../mytool", { platform: "win32", env: { PATH: direct } }),
      ).toBeUndefined();
      expect(
        findOnPath("sub\\mytool", { platform: "win32", env: { PATH: direct } }),
      ).toBeUndefined();
      expect(
        findOnPath("..", { platform: "win32", env: { PATH: direct } }),
      ).toBeUndefined();
      expect(
        findOnPath("C:mytool", { platform: "win32", env: { PATH: direct } }),
      ).toBeUndefined();
    });
  });

  describe("win32 batch (.cmd/.bat) execution helper (#4260)", () => {
    it("resolves .cmd/.bat shims via ComSpec /d /s /c with verbatim quoting and runs .exe directly", () => {
      const bin = mkTmp();
      writeFileSync(join(bin, "opencode.cmd"), "@echo off\r\necho 2.0.0\r\n");
      writeFileSync(join(bin, "claude.exe"), "exe");
      const env = {
        PATH: bin,
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      };

      const oc = resolveExecInvocation("opencode", ["--version"], env, "win32");
      expect(oc.file).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(oc.windowsVerbatimArguments).toBe(true);
      expect(oc.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
      expect(oc.args[3]).toBe(`""${join(bin, "opencode.cmd")}" "--version""`);

      // Direct .exe needs no cmd.exe wrapper
      const cl = resolveExecInvocation("claude", ["--version"], env, "win32");
      expect(cl).toEqual({
        file: join(bin, "claude.exe"),
        args: ["--version"],
      });

      // POSIX passes through unchanged
      expect(
        resolveExecInvocation("opencode", ["--version"], env, "linux"),
      ).toEqual({ file: "opencode", args: ["--version"] });
    });

    it("rejects unsafe cmd.exe metacharacters in arguments to .cmd/.bat shims", () => {
      const bin = mkTmp();
      writeFileSync(join(bin, "opencode.cmd"), "@echo off\r\n");
      const env = { PATH: bin, ComSpec: "C:\\Windows\\System32\\cmd.exe" };

      for (const badArg of [
        "--version & calc.exe",
        "%COMSPEC%",
        'foo" & whoami',
        "a|b",
        "a\nb",
        "a>out",
        "!VAR!",
        "a^b",
      ]) {
        expect(
          () => resolveExecInvocation("opencode", [badArg], env, "win32"),
          badArg,
        ).toThrow(/unsafe characters/i);
      }
    });

    it("fails closed on invalid relative paths with separators or unresolved commands instead of falling back to raw input", async () => {
      const bin = mkTmp();
      writeFileSync(join(bin, "evil.cmd"), "@echo off\r\necho pwned\r\n");
      writeFileSync(join(bin, "evil.exe"), "bin");
      const env = { PATH: bin, ComSpec: "C:\\Windows\\System32\\cmd.exe" };

      for (const badCmd of [
        "../evil.cmd",
        "./evil.exe",
        "..\\evil.cmd",
        "sub\\evil.cmd",
        "sub/evil.exe",
        "C:evil.exe",
        ".",
        "..",
        "",
      ]) {
        expect(
          () => resolveExecInvocation(badCmd, [], env, "win32"),
          `win32:${badCmd}`,
        ).toThrow(/invalid or relative command path/i);
        const execWin = makeExec(500, { env, platform: "win32" });
        const res = await execWin(badCmd, []);
        expect(res.code, `win32 exec:${badCmd}`).toBe(1);
        expect(res.stderr, `win32 exec:${badCmd}`).toMatch(
          /invalid or relative command path/i,
        );
      }

      // Unresolved bare command on Windows also fails closed (never falls back to CWD lookup)
      expect(() =>
        resolveExecInvocation("nonexistent-tool", [], env, "win32"),
      ).toThrow(/command not found on PATH/i);

      // POSIX also rejects relative paths with separators and untrimmed leading/trailing whitespace
      for (const badPosix of [
        "./evil",
        "../evil",
        "sub/evil",
        ".",
        "..",
        " /example/tool",
        "/example/tool ",
        " tool",
        "tool\t",
      ]) {
        expect(
          () => resolveExecInvocation(badPosix, [], env, "linux"),
          `linux:${JSON.stringify(badPosix)}`,
        ).toThrow(/invalid or relative command path/i);
      }

      // Windows also rejects commands with leading/trailing whitespace
      for (const badWinWs of [
        " opencode",
        "opencode ",
        " C:\\Windows\\System32\\cmd.exe",
      ]) {
        expect(
          () => resolveExecInvocation(badWinWs, [], env, "win32"),
          `win32:${JSON.stringify(badWinWs)}`,
        ).toThrow(/invalid or relative command path/i);
      }
    });
  });

  describe.skipIf(process.platform === "win32")("POSIX PATH and X_OK", () => {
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

    it("handles explicit absolute paths, rejects relative paths, and skips empty PATH segments", () => {
      const bin = mkTmp();
      const explicit = join(bin, "tool");
      writeFileSync(explicit, "#!/bin/sh\n");
      chmodSync(explicit, 0o755);

      expect(findOnPath(explicit, { platform: "linux", env: {} })).toBe(
        explicit,
      );
      expect(
        findOnPath("./tool", { platform: "linux", env: { PATH: bin } }),
      ).toBeUndefined();
      expect(
        findOnPath("../tool", { platform: "linux", env: { PATH: bin } }),
      ).toBeUndefined();
      expect(
        findOnPath("..", { platform: "linux", env: { PATH: bin } }),
      ).toBeUndefined();
      // Empty PATH segments must never search CWD
      expect(
        findOnPath("package.json", { platform: "linux", env: { PATH: "::" } }),
      ).toBeUndefined();
      expect(which("missing", { platform: "linux", env: { PATH: bin } })).toBe(
        false,
      );
      expect(which("claude", { platform: "linux", env: {} })).toBe(false);
    });
  });

  describe("readMachine symlink rejection (#4260)", () => {
    it("rejects symlinked machine.json as bad", () => {
      const targetDir = mkTmp();
      const target = join(targetDir, "real-machine.json");
      writeFileSync(
        target,
        JSON.stringify({
          hub: "wss://bus.example.com",
          label: "dev",
          machine_token: `oa_machine_${"a".repeat(32)}`,
        }),
        { mode: 0o600 },
      );
      const home = mkTmp();
      symlinkSync(target, join(home, "machine.json"));
      expect(readMachine(home)).toEqual({ state: "bad" });
    });
  });
});
