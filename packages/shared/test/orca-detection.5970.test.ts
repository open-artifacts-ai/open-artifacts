import { describe, expect, it } from "vitest";
import {
  detectOrcaEnv,
  isOrcaCliPath,
  isOrcaInstalled,
  ORCA_LINUX_PACKAGE_EXE,
  resolveOrcaUserDataDir,
} from "../src/connector-detection.js";

const posixJoin = (...parts: string[]) =>
  parts.filter(Boolean).join("/").replace(/\/+/g, "/");

const winJoin = (...parts: string[]) =>
  parts.filter(Boolean).join("\\").replace(/\\+/g, "\\");

describe("Orca (orca.dev) detection (#5970)", () => {
  it("detects active Orca session env vars and ignores blank values or bare path overrides", () => {
    expect(detectOrcaEnv({})).toEqual({
      active: false,
      structuredSession: false,
    });
    expect(
      detectOrcaEnv({ ORCA_TERMINAL_HANDLE: "   ", ORCA_PANE_KEY: "" }),
    ).toEqual({
      active: false,
      structuredSession: false,
    });
    // Bare path overrides alone must NOT mark an active Orca session.
    expect(
      detectOrcaEnv({
        ORCA_USER_DATA_PATH: "/tmp/orca-profile",
        ORCA_CODEX_HOME: "/tmp/orca-codex",
        ORCA_OPENCODE_CONFIG_DIR: "/tmp/orca-opencode",
      }),
    ).toEqual({
      active: false,
      structuredSession: false,
      userDataPath: "/tmp/orca-profile",
      codexHome: "/tmp/orca-codex",
      opencodeConfigDir: "/tmp/orca-opencode",
    });
    expect(
      detectOrcaEnv({
        ORCA_STRUCTURED_SESSION: "1",
        ORCA_USER_DATA_PATH: "/tmp/orca-profile",
        ORCA_CODEX_HOME: "/tmp/orca-codex",
        ORCA_OPENCODE_CONFIG_DIR: "/tmp/orca-opencode",
      }),
    ).toEqual({
      active: true,
      structuredSession: true,
      userDataPath: "/tmp/orca-profile",
      codexHome: "/tmp/orca-codex",
      opencodeConfigDir: "/tmp/orca-opencode",
    });
    expect(detectOrcaEnv({ ORCA_TERMINAL_HANDLE: "term-1" }).active).toBe(true);
    expect(detectOrcaEnv({ ORCA_AGENT_PANE: "pane-1" }).active).toBe(true);
    expect(detectOrcaEnv({ ORCA_PANE_KEY: "key-1" }).active).toBe(true);
  });

  it("resolves packaged Orca userData paths per OS and honors ORCA_USER_DATA_PATH", () => {
    expect(
      resolveOrcaUserDataDir({
        platform: "darwin",
        home: "/Users/ada",
        env: {},
        join: posixJoin,
      }),
    ).toBe("/Users/ada/Library/Application Support/orca");

    expect(
      resolveOrcaUserDataDir({
        platform: "linux",
        home: "/home/ada",
        env: {},
        join: posixJoin,
      }),
    ).toBe("/home/ada/.config/orca");

    expect(
      resolveOrcaUserDataDir({
        platform: "linux",
        home: "/home/ada",
        env: { XDG_CONFIG_HOME: "/home/ada/.xdg" },
        join: posixJoin,
      }),
    ).toBe("/home/ada/.xdg/orca");

    expect(
      resolveOrcaUserDataDir({
        platform: "win32",
        home: "C:\\Users\\ada",
        env: { APPDATA: "C:\\Users\\ada\\AppData\\Roaming" },
        join: winJoin,
      }),
    ).toBe("C:\\Users\\ada\\AppData\\Roaming\\orca");

    expect(
      resolveOrcaUserDataDir({
        platform: "darwin",
        home: "/Users/ada",
        env: { ORCA_USER_DATA_PATH: "~/custom-orca" },
        join: posixJoin,
      }),
    ).toBe("/Users/ada/custom-orca");
  });

  it("detects Orca on macOS via Orca.app, verified PATH orca, or userData markers", () => {
    const base = {
      platform: "darwin",
      home: "/Users/ada",
      env: {},
      join: posixJoin,
      applicationsDir: null as string | null,
    };

    expect(
      isOrcaInstalled({
        ...base,
        exists: () => false,
        hasCommand: () => false,
      }),
    ).toBe(false);

    expect(
      isOrcaInstalled({
        ...base,
        applicationsDir: "/Applications",
        exists: (p) => p === "/Applications/Orca.app",
      }),
    ).toBe(true);

    // ~/Applications/Orca.app must still be checked even when applicationsDir is set.
    expect(
      isOrcaInstalled({
        ...base,
        applicationsDir: "/Applications",
        exists: (p) => p === "/Users/ada/Applications/Orca.app",
      }),
    ).toBe(true);

    // Unrelated `orca` on PATH (e.g. Plotly's image exporter) must NOT match.
    expect(
      isOrcaInstalled({
        ...base,
        exists: () => false,
        findCommand: (cmd) =>
          cmd === "orca" ? "/opt/homebrew/bin/orca" : undefined,
        hasCommand: (cmd) => cmd === "orca",
      }),
    ).toBe(false);

    // Homebrew cask / CLI symlink resolving into Orca.app DOES match.
    expect(
      isOrcaInstalled({
        ...base,
        exists: () => false,
        findCommand: (cmd) =>
          cmd === "orca"
            ? "/Applications/Orca.app/Contents/Resources/bin/orca"
            : undefined,
      }),
    ).toBe(true);

    expect(
      isOrcaInstalled({
        ...base,
        exists: (p) =>
          p === "/Users/ada/Library/Application Support/orca/mcp-servers",
      }),
    ).toBe(true);
  });

  it("ignores bare `orca` on Linux (GNOME screen reader) and detects `orca-ide` or package/userData", () => {
    const base = {
      platform: "linux",
      home: "/home/ada",
      env: {},
      join: posixJoin,
      linuxPackageExe: null as string | null,
    };

    // Bare `orca` on PATH on Linux is GNOME screen reader and MUST NOT match.
    expect(
      isOrcaInstalled({
        ...base,
        exists: () => false,
        findCommand: (cmd) => (cmd === "orca" ? "/usr/bin/orca" : undefined),
        hasCommand: (cmd) => cmd === "orca",
      }),
    ).toBe(false);

    expect(
      isOrcaInstalled({
        ...base,
        exists: () => false,
        findCommand: (cmd) =>
          cmd === "orca-ide" ? "/usr/bin/orca-ide" : undefined,
      }),
    ).toBe(true);

    expect(
      isOrcaInstalled({
        ...base,
        exists: () => false,
        hasCommand: (cmd) => cmd === "orca-ide",
      }),
    ).toBe(true);

    expect(
      isOrcaInstalled({
        ...base,
        linuxPackageExe: ORCA_LINUX_PACKAGE_EXE,
        exists: (p) => p === ORCA_LINUX_PACKAGE_EXE,
      }),
    ).toBe(true);

    expect(
      isOrcaInstalled({
        ...base,
        exists: (p) => p === "/home/ada/.config/orca/orca-profile-index.json",
      }),
    ).toBe(true);
  });

  it("detects Orca on Windows via verified CLI, Programs\\Orca\\Orca.exe, or userData", () => {
    const base = {
      platform: "win32",
      home: "C:\\Users\\ada",
      env: {
        LOCALAPPDATA: "C:\\Users\\ada\\AppData\\Local",
        APPDATA: "C:\\Users\\ada\\AppData\\Roaming",
        ProgramFiles: "C:\\Program Files",
      },
      join: winJoin,
    };

    expect(
      isOrcaInstalled({
        ...base,
        exists: () => false,
        hasCommand: () => false,
      }),
    ).toBe(false);

    // Unrelated `orca` on PATH (e.g. Plotly conda/npm or standalone Programs\orca\orca.exe) must NOT match.
    expect(
      isOrcaInstalled({
        ...base,
        exists: () => false,
        findCommand: (cmd) =>
          cmd === "orca" ? "C:\\conda\\Scripts\\orca.exe" : undefined,
        hasCommand: (cmd) => cmd === "orca",
      }),
    ).toBe(false);
    expect(
      isOrcaInstalled({
        ...base,
        exists: () => false,
        findCommand: (cmd) =>
          cmd === "orca"
            ? "C:\\Users\\ada\\AppData\\Local\\Programs\\orca\\orca.exe"
            : undefined,
      }),
    ).toBe(false);

    expect(
      isOrcaInstalled({
        ...base,
        exists: () => false,
        findCommand: (cmd) =>
          cmd === "orca"
            ? "C:\\Users\\ada\\AppData\\Local\\Programs\\Orca\\resources\\bin\\orca.exe"
            : undefined,
      }),
    ).toBe(true);

    // isOrcaCliPath accepts both POSIX and Windows path separators for darwin and win32.
    expect(
      isOrcaCliPath(
        "C:\\Temp\\Apps\\Orca.app\\Contents\\Resources\\bin\\orca",
        "darwin",
      ),
    ).toBe(true);
    expect(isOrcaCliPath("/Users/ada/.orca/bin/orca", "darwin")).toBe(true);
    expect(isOrcaCliPath("/opt/homebrew/bin/orca", "darwin")).toBe(false);
    expect(isOrcaCliPath("C:\\Users\\ada\\.orca\\bin\\orca.cmd", "win32")).toBe(
      true,
    );
    expect(
      isOrcaCliPath("C:\\Users\\ada\\Programs\\orca\\orca.exe", "win32"),
    ).toBe(false);

    expect(
      isOrcaInstalled({
        ...base,
        exists: (p) =>
          p === "C:\\Users\\ada\\AppData\\Local\\Programs\\Orca\\Orca.exe",
      }),
    ).toBe(true);

    expect(
      isOrcaInstalled({
        ...base,
        exists: (p) => p === "C:\\Program Files\\Orca\\Orca.exe",
      }),
    ).toBe(true);

    expect(
      isOrcaInstalled({
        ...base,
        exists: (p) => p === "C:\\Users\\ada\\AppData\\Roaming\\orca\\profiles",
      }),
    ).toBe(true);
  });
});
