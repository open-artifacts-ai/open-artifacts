import { createHash } from "node:crypto";
import { claudeReturnPipePath, isAgy } from "@oa/bus-adapter-claude-code";
import { describe, expect, it } from "vitest";
import { prepareSocketDir } from "../src/config.ts";
import {
  defaultFreehandCurrentUid,
  defaultFreehandProcUid,
  freehandUidMatches,
} from "../src/liveness/freehand.ts";
import { returnName, unsafeClaudeSocket } from "../src/transports/claude.ts";

describe("bus-daemon Windows named-pipe & process guards (#2792, #4260)", () => {
  it("prepareSocketDir accepts Windows named pipes without unix length or short-dir errors", () => {
    const pipe = "\\\\.\\pipe\\oa-bus-0123456789abcdef01234567";
    expect(() =>
      prepareSocketDir(
        pipe,
        `C:\\Users\\alice\\${"x".repeat(120)}\\claude-return`,
        `C:\\Users\\alice\\${"x".repeat(120)}`,
      ),
    ).not.toThrow();
  });

  it("unsafeClaudeSocket accepts Windows named pipe targets", () => {
    expect(unsafeClaudeSocket("\\\\.\\pipe\\claude-session-1234")).toBeNull();
  });

  it("returnName detects collisions on Windows named-pipe paths as well as POSIX .sock paths", () => {
    const key = "ses-1\u0000ns\u0000peer\u0000";
    const expectedBase = createHash("sha256")
      .update(key)
      .digest("hex")
      .slice(0, 8);
    const secret = "f".repeat(64);
    const socketsDir = "C:\\Users\\alice\\.oa-bus\\claude-return";
    const pathFor = (name: string) =>
      claudeReturnPipePath(socketsDir, name, secret);

    const pipeTaken = new Set([pathFor(expectedBase)]);
    const collided = returnName(key, pipeTaken, pathFor);
    expect(collided).not.toBe(expectedBase);
    expect(collided).toHaveLength(8);

    // Without collision it keeps the deterministic base name.
    expect(returnName(key, new Set(), pathFor)).toBe(expectedBase);
  });

  it("isAgy matches Windows agy.exe and Desktop language_server_windows executables", () => {
    expect(isAgy("agy.exe")).toBe(true);
    expect(isAgy("C:\\Users\\alice\\.local\\bin\\agy.exe")).toBe(true);
    expect(
      isAgy(
        "C:\\Program Files\\Antigravity\\resources\\language_server_windows_x64.exe",
      ),
    ).toBe(true);
    expect(isAgy("language_server_windows_x64.exe")).toBe(false);
    expect(isAgy("C:\\Windows\\System32\\cmd.exe")).toBe(false);
  });

  it("enforces Windows same-user process ownership via Win32_Process.GetOwnerSid()", () => {
    const mySid = "S-1-5-21-1000-2000-3000-1001";
    const otherSid = "S-1-5-21-1000-2000-3000-1002";

    const expectedUid = defaultFreehandCurrentUid({
      platform: "win32",
      currentWinSid: mySid,
    });
    expect(typeof expectedUid).toBe("number");

    const sameOwner = defaultFreehandProcUid(4242, {
      platform: "win32",
      currentWinSid: mySid,
      winProcessOwnerSid: () => mySid.toLowerCase(),
    });
    expect(freehandUidMatches(sameOwner, expectedUid as number)).toBe(true);

    const diffOwner = defaultFreehandProcUid(4243, {
      platform: "win32",
      currentWinSid: mySid,
      winProcessOwnerSid: () => otherSid,
    });
    expect(diffOwner).not.toBeNull();
    expect(freehandUidMatches(diffOwner, expectedUid as number)).toBe(false);

    const missingOwner = defaultFreehandProcUid(4244, {
      platform: "win32",
      currentWinSid: mySid,
      winProcessOwnerSid: () => null,
    });
    expect(missingOwner).toBeNull();

    const missingCurrent = defaultFreehandProcUid(4245, {
      platform: "win32",
      currentWinSid: null,
      winProcessOwnerSid: () => mySid,
    });
    expect(missingCurrent).toBeNull();
  });
});
