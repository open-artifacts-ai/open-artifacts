import {
  chmodSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  logBus,
  logDesktop,
  safeDiagnostic,
} from "../src/main/desktop-logs.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, openSync: vi.fn(fs.openSync) };
});

describe("private Desktop diagnostic files", () => {
  let root: string;
  let home: string;
  let logs: string;
  let file: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "oa-desktop-logs-"));
    home = join(root, "Isolated Bus Home");
    logs = join(home, "logs");
    file = join(logs, "desktop.log");
  });
  afterEach(() => {
    vi.mocked(openSync).mockClear();
    rmSync(root, { force: true, recursive: true });
  });

  it("uses only the supplied profile, private modes and exclusive no-follow opens", () => {
    const other = join(root, "other");
    vi.stubEnv("OA_BUS_HOME", other);
    try {
      mkdirSync(logs, { recursive: true, mode: 0o755 });
      expect(logDesktop(home, "sync syncing")).toBe(logs);
      expect(openSync).toHaveBeenCalledWith(
        file,
        constants.O_RDWR |
          constants.O_CREAT |
          constants.O_EXCL |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
        0o600,
      );
      logBus(home, "helper diagnostic\n");
      expect(existsSync(other)).toBe(false);
      for (const path of [file, join(logs, "desktop-bus.log")]) {
        expect(statSync(path).nlink).toBe(1);
        if (process.platform !== "win32")
          expect(statSync(path).mode & 0o777).toBe(0o600);
      }
      if (process.platform !== "win32") {
        expect(statSync(home).mode & 0o777).toBe(0o700);
        expect(statSync(logs).mode & 0o777).toBe(0o700);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("bounds desktop.log at 64 KiB, retaining recent activity and the new entry", () => {
    mkdirSync(logs, { recursive: true });
    writeFileSync(file, `oldest\n${"x".repeat(64 * 1024 - 15)}\nrecent\n`, {
      mode: 0o600,
    });
    expect(statSync(file).size).toBe(64 * 1024);
    logDesktop(home, "sync paused");
    const text = readFileSync(file, "utf8");
    expect(statSync(file).size).toBeLessThanOrEqual(64 * 1024);
    expect(text).not.toContain("oldest");
    expect(text).toContain("recent\n");
    expect(text).toMatch(/sync paused\n$/);
  });

  it("refuses a second hard link even when the original file was safe", () => {
    logDesktop(home, "sync syncing");
    const original = readFileSync(file);
    linkSync(file, join(root, "other"));
    expect(logDesktop(home, "sync synced")).toBeUndefined();
    expect(readFileSync(file)).toEqual(original);
  });

  it("rechecks the descriptor if a hard link appears during open", async () => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    logDesktop(home, "sync syncing");
    const original = readFileSync(file);
    vi.mocked(openSync).mockImplementationOnce((path, flags, mode) => {
      linkSync(file, join(root, "other"));
      return fs.openSync(path, flags, mode);
    });
    expect(logDesktop(home, "sync synced")).toBeUndefined();
    expect(statSync(file).nlink).toBe(2);
    expect(readFileSync(file)).toEqual(original);
  });

  it.skipIf(process.platform === "win32")(
    "refuses permissive files and never follows file symlinks",
    () => {
      mkdirSync(logs, { recursive: true });
      writeFileSync(file, "unchanged");
      chmodSync(file, 0o644);
      expect(logDesktop(home, "sync paused")).toBeUndefined();
      const target = join(root, "target");
      writeFileSync(target, "untouched", { mode: 0o600 });
      expect(readFileSync(file, "utf8")).toBe("unchanged");
      rmSync(file);
      symlinkSync(target, file);
      expect(logDesktop(home, "sync paused")).toBeUndefined();
      expect(readFileSync(target, "utf8")).toBe("untouched");
    },
  );

  it.each(["home", "logs"])(
    "does not write through a linked %s directory",
    (kind) => {
      const other = join(root, "outside");
      mkdirSync(other);
      if (kind === "logs") mkdirSync(home);
      symlinkSync(other, kind === "home" ? home : logs, "junction");
      expect(logDesktop(home, "sync syncing")).toBeUndefined();
      logBus(home, "ignored\n");
      expect(existsSync(file)).toBe(false);
      expect(existsSync(join(logs, "desktop-bus.log"))).toBe(false);
    },
  );
});

it("redacts credentials, cookies and OAuth callbacks without losing the next line", () => {
  expect(safeDiagnostic("OpenCode: connection refused")).toBe(
    "OpenCode: connection refused",
  );
  const inputs = [
    "Authorization: Basic private",
    "Cookie: foo=private; bar=private",
    "Set-Cookie: __Host-oa_session=private; Path=/",
    "Bearer private",
    "oa_machine_private oa_pat_private oa_session_private oa_token_private oa_key_private oa_oauth_private",
    "https://private:private@workspace.example",
    "open-artifacts://auth/callback?state=private&code=private",
    "http://localhost/cb?code=private&scope=private",
    "https://workspace.example/#access_token=private",
    '{"refresh_token": "private", "client_secret": "private"}',
    "123456789ABCDEFG:private:private",
  ];
  for (const input of inputs) {
    const output = safeDiagnostic(`before\n${input}\nafter\n`);
    expect(output).toContain("[redacted]");
    expect(output).not.toMatch(/private|authorization|cookie/i);
    expect(output.split("\n")).toEqual([
      "before",
      expect.any(String),
      "after",
      "",
    ]);
  }
});
