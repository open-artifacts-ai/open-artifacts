import { isAgy } from "@oa/bus-adapter-claude-code";
import { describe, expect, it } from "vitest";
import { prepareSocketDir } from "../src/config.ts";
import { defaultFreehandProcUid } from "../src/liveness/freehand.ts";
import { unsafeClaudeSocket } from "../src/transports/claude.ts";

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

  it("defaultFreehandProcUid returns null on win32 without calling ps", () => {
    expect(
      defaultFreehandProcUid(process.pid, { platform: "win32" }),
    ).toBeNull();
  });
});
