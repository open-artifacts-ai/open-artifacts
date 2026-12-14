import {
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
import {
  buildBusSpawnSpec,
  sanitizeBusEnv,
  verifyContainedPath,
} from "../src/runtime-spawn.ts";

describe("bundled oa-bus runtime spawn spec", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "oa-desktop-spawn-"));
    tempDirs.push(dir);
    return dir;
  }

  it("strips sensitive and debugger env vars while preserving explicit macOS allowlist", () => {
    const env = sanitizeBusEnv(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/Users/leo",
        TMPDIR: "/var/folders/tmp",
        LANG: "en_US.UTF-8",
        HTTPS_PROXY: "http://proxy.local:8080",
        NODE_OPTIONS: "--inspect=0.0.0.0:9229",
        ELECTRON_ENABLE_INSPECTOR: "1",
        LD_PRELOAD: "/tmp/evil.so",
        DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
        GITHUB_TOKEN: "ghp_secret",
        AWS_SECRET_ACCESS_KEY: "aws_secret",
        OA_SESSION_SECRET: "session_secret",
      },
      { busHome: "/Users/leo/.oa-bus", platform: "darwin" },
    );

    expect(env).toEqual({
      ELECTRON_RUN_AS_NODE: "1",
      OA_BUS_HOME: "/Users/leo/.oa-bus",
      PATH: "/usr/bin:/bin",
      HOME: "/Users/leo",
      TMPDIR: "/var/folders/tmp",
      LANG: "en_US.UTF-8",
      HTTPS_PROXY: "http://proxy.local:8080",
    });
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.OA_SESSION_SECRET).toBeUndefined();
  });

  it("preserves explicit Windows allowlist keys case-insensitively (Path vs PATH) and strips secrets", () => {
    const env = sanitizeBusEnv(
      {
        Path: "C:\\Windows\\System32",
        PATHEXT: ".COM;.EXE;.BAT",
        USERPROFILE: "C:\\Users\\leo",
        APPDATA: "C:\\Users\\leo\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\leo\\AppData\\Local",
        SystemRoot: "C:\\Windows",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
        NODE_OPTIONS: "--require /evil.js",
        OPENAI_API_KEY: "sk-secret",
      },
      { busHome: "C:\\Users\\leo\\.oa-bus", platform: "win32" },
    );

    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(env.OA_BUS_HOME).toBe("C:\\Users\\leo\\.oa-bus");
    expect(env.Path).toBe("C:\\Windows\\System32");
    expect(env.USERPROFILE).toBe("C:\\Users\\leo");
    expect(env.APPDATA).toBe("C:\\Users\\leo\\AppData\\Roaming");
    expect(env.PATHEXT).toBe(".COM;.EXE;.BAT");
    expect(env.SystemRoot).toBe("C:\\Windows");
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  it("rejects traversal, absolute entry paths, NUL bytes, and symlink escapes", () => {
    const root = makeTempDir();
    const resourcesDir = join(root, "resources");
    const outsideDir = join(root, "outside");
    mkdirSync(join(resourcesDir, "runtime"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const validEntry = join(resourcesDir, "runtime", "oa-bus.mjs");
    writeFileSync(validEntry, "export {};\n");
    const outsideFile = join(outsideDir, "evil.mjs");
    writeFileSync(outsideFile, "export {};\n");
    symlinkSync(outsideFile, join(resourcesDir, "runtime", "escape.mjs"));

    expect(
      verifyContainedPath(resourcesDir, "runtime/oa-bus.mjs", {
        realpath: realpathSync,
      }),
    ).toBe(realpathSync(validEntry));

    expect(() =>
      verifyContainedPath(resourcesDir, "../outside/evil.mjs", {
        realpath: realpathSync,
      }),
    ).toThrow();
    expect(() =>
      verifyContainedPath(resourcesDir, "/etc/passwd", {
        realpath: realpathSync,
      }),
    ).toThrow();
    expect(() =>
      verifyContainedPath(resourcesDir, "runtime/oa-bus.mjs\0.txt", {
        realpath: realpathSync,
      }),
    ).toThrow();
    expect(() =>
      verifyContainedPath(resourcesDir, "runtime/escape.mjs", {
        realpath: realpathSync,
      }),
    ).toThrow();
  });

  it("builds a detached ELECTRON_RUN_AS_NODE=1 spawn spec with default symlink check and piped diagnostics", () => {
    const root = makeTempDir();
    const resourcesDir = join(root, "resources");
    const outsideDir = join(root, "outside");
    mkdirSync(join(resourcesDir, "runtime"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const entry = join(resourcesDir, "runtime", "oa-bus.mjs");
    writeFileSync(entry, "export {};\n");
    const evilFile = join(outsideDir, "evil.mjs");
    writeFileSync(evilFile, "export {};\n");
    symlinkSync(evilFile, join(resourcesDir, "runtime", "escape.mjs"));

    const spec = buildBusSpawnSpec({
      execPath:
        "/Applications/Open Artifacts.app/Contents/MacOS/Open Artifacts",
      resourcesDir,
      entryRelPath: "runtime/oa-bus.mjs",
      busHome: join(root, ".oa-bus"),
      args: ["daemon", "--foreground"],
      parentEnv: { PATH: "/usr/bin", HOME: root, NODE_OPTIONS: "--inspect" },
      platform: "darwin",
    });

    expect(spec.command).toBe(
      "/Applications/Open Artifacts.app/Contents/MacOS/Open Artifacts",
    );
    expect(spec.args).toEqual([realpathSync(entry), "daemon", "--foreground"]);
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(spec.env.NODE_OPTIONS).toBeUndefined();
    expect(spec.detached).toBe(true);
    expect(spec.windowsHide).toBe(true);
    expect(spec.stdio).toEqual(["ignore", "ignore", "pipe"]);

    // Default realpath check must reject symlink escapes without caller passing realpath.
    expect(() =>
      buildBusSpawnSpec({
        execPath:
          "/Applications/Open Artifacts.app/Contents/MacOS/Open Artifacts",
        resourcesDir,
        entryRelPath: "runtime/escape.mjs",
        busHome: join(root, ".oa-bus"),
        parentEnv: { PATH: "/usr/bin", HOME: root },
        platform: "darwin",
      }),
    ).toThrow();

    // Relative execPath or busHome must be rejected.
    expect(() =>
      buildBusSpawnSpec({
        execPath: "relative/electron",
        resourcesDir,
        entryRelPath: "runtime/oa-bus.mjs",
        busHome: join(root, ".oa-bus"),
        parentEnv: { PATH: "/usr/bin", HOME: root },
        platform: "darwin",
      }),
    ).toThrow();
  });
});
