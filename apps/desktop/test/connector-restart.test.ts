import { describe, expect, it } from "vitest";
import {
  canRestartConnectorApp,
  claudeDesktopRunning,
  MAC_RESTARTABLE_APPS,
  QUIT_COMMAND_TIMEOUT_MS,
  restartConnectorApp,
} from "../src/main/connector-restart.ts";

type Call = { file: string; args: readonly string[]; timeoutMs?: number };

const APP = "/Applications/Claude.app";
const IS_RUNNING = `application "${APP}" is running`;
const QUIT = `tell application "${APP}" to quit`;

/**
 * A stand-in for the operating system: the app reports running for
 * `runningChecks` checks and then is gone. No program is started.
 */
function fakeSystem(opts: {
  runningChecks: number;
  failOn?: (call: Call) => boolean;
}) {
  const calls: Call[] = [];
  const waits: number[] = [];
  let checks = 0;
  return {
    calls,
    waits,
    run: async (file: string, args: readonly string[], timeoutMs?: number) => {
      const call: Call =
        timeoutMs === undefined ? { file, args } : { file, args, timeoutMs };
      calls.push(call);
      if (opts.failOn?.(call)) throw new Error("not allowed");
      if (file === "/usr/bin/osascript" && args[1] === IS_RUNNING) {
        checks += 1;
        return checks <= opts.runningChecks ? "true\n" : "false\n";
      }
      return "";
    },
    wait: async (ms: number) => {
      waits.push(ms);
    },
  };
}

describe("Claude Desktop detection", () => {
  it.each([
    ["darwin", "/Users/test/Apps/Claude.app/Contents/MacOS/Claude\n", true],
    ["darwin", "/usr/local/bin/claude\nClaude Helper\n", false],
    ["linux", "claude\nclaude-desktop\n", true],
    ["linux", "claude\n", false],
    ["win32", '"Claude.exe","2301","Console"', true],
    ["win32", "No tasks are running.", false],
  ] as const)(
    "checks %s without launching an app (%s)",
    async (platform, out, running) => {
      const calls: string[] = [];
      expect(
        await claudeDesktopRunning({
          platform,
          run: async (file) => {
            calls.push(file);
            return out;
          },
        }),
      ).toBe(running);
      expect(calls).toEqual([
        platform === "win32"
          ? "tasklist.exe"
          : platform === "darwin"
            ? "/bin/ps"
            : "/usr/bin/ps",
      ]);
    },
  );
  it("waits for the client receipt when the OS cannot report whether the app is running", async () => {
    expect(
      await claudeDesktopRunning({
        run: async () => {
          throw Error("Unavailable");
        },
      }),
    ).toBe(true);
  });
});

describe("restartConnectorApp (#4270, Product's rules for the Restart button)", () => {
  it("only knows desktop apps with a window, never a terminal or CLI", () => {
    expect(Object.keys(MAC_RESTARTABLE_APPS)).toEqual(["claude-desktop"]);
    for (const app of Object.values(MAC_RESTARTABLE_APPS)) {
      expect(app?.appPath).toMatch(/^\/Applications\/[^/]+\.app$/);
    }
    expect(canRestartConnectorApp("claude-desktop", "darwin")).toBe(true);
    expect(canRestartConnectorApp("claude-desktop", "win32")).toBe(false);
    expect(canRestartConnectorApp("claude-desktop", "linux")).toBe(false);
    expect(canRestartConnectorApp("codex", "darwin")).toBe(false);
  });

  it("asks the app to quit, waits until it is gone, then reopens it", async () => {
    const sys = fakeSystem({ runningChecks: 3 });
    const res = await restartConnectorApp("claude-desktop", {
      platform: "darwin",
      run: sys.run,
      wait: sys.wait,
      pollMs: 250,
    });

    expect(res).toEqual({ ok: true, id: "claude-desktop" });
    expect(sys.calls).toEqual([
      { file: "/usr/bin/osascript", args: ["-e", IS_RUNNING] },
      // Only the quit waits on the person: macOS asks them once whether Open
      // Artifacts may control the app, and the command sits behind that question.
      {
        file: "/usr/bin/osascript",
        args: ["-e", QUIT],
        timeoutMs: QUIT_COMMAND_TIMEOUT_MS,
      },
      { file: "/usr/bin/osascript", args: ["-e", IS_RUNNING] },
      { file: "/usr/bin/osascript", args: ["-e", IS_RUNNING] },
      { file: "/usr/bin/osascript", args: ["-e", IS_RUNNING] },
      { file: "/usr/bin/open", args: ["-a", APP] },
    ]);
    expect(sys.waits).toEqual([250, 250]);
    expect(QUIT_COMMAND_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });

  it("just opens an app that is not running", async () => {
    const sys = fakeSystem({ runningChecks: 0 });
    const res = await restartConnectorApp("claude-desktop", {
      platform: "darwin",
      run: sys.run,
      wait: sys.wait,
    });

    expect(res.ok).toBe(true);
    expect(sys.calls.map((c) => c.args[1])).toEqual([IS_RUNNING, APP]);
    expect(sys.waits).toEqual([]);
  });

  it("gives up when the app will not quit, without forcing it or reopening it", async () => {
    const sys = fakeSystem({ runningChecks: Number.POSITIVE_INFINITY });
    const res = await restartConnectorApp("claude-desktop", {
      platform: "darwin",
      run: sys.run,
      wait: sys.wait,
      quitTimeoutMs: 1_000,
      pollMs: 250,
    });

    expect(res).toEqual({
      ok: false,
      id: "claude-desktop",
      reason: "quit_timeout",
    });
    expect(sys.waits).toEqual([250, 250, 250, 250]);
    // One polite quit and nothing stronger: no kill, no second quit, no open.
    expect(sys.calls.filter((c) => c.args[1] === QUIT)).toHaveLength(1);
    expect(
      sys.calls.every(
        (c) =>
          c.file === "/usr/bin/osascript" &&
          (c.args[1] === IS_RUNNING || c.args[1] === QUIT),
      ),
    ).toBe(true);
  });

  it("reports a refusal when macOS or the app does not allow the quit", async () => {
    const sys = fakeSystem({
      runningChecks: 5,
      failOn: (c) => c.args[1] === QUIT,
    });
    const res = await restartConnectorApp("claude-desktop", {
      platform: "darwin",
      run: sys.run,
      wait: sys.wait,
    });

    expect(res).toEqual({
      ok: false,
      id: "claude-desktop",
      reason: "quit_refused",
    });
    expect(sys.calls.some((c) => c.file === "/usr/bin/open")).toBe(false);
  });

  it("reports when the app quit but could not be reopened", async () => {
    const sys = fakeSystem({
      runningChecks: 1,
      failOn: (c) => c.file === "/usr/bin/open",
    });
    const res = await restartConnectorApp("claude-desktop", {
      platform: "darwin",
      run: sys.run,
      wait: sys.wait,
    });

    expect(res).toEqual({
      ok: false,
      id: "claude-desktop",
      reason: "launch_failed",
    });
  });

  it("runs nothing for a CLI connector, an editor it does not restart, or another OS", async () => {
    for (const [id, platform] of [
      ["claude-code", "darwin"],
      ["codex", "darwin"],
      ["cursor", "darwin"],
      ["claude-desktop", "win32"],
      ["claude-desktop", "linux"],
    ] as const) {
      const sys = fakeSystem({ runningChecks: 1 });
      const res = await restartConnectorApp(id, {
        platform,
        run: sys.run,
        wait: sys.wait,
      });
      expect(res).toEqual({ ok: false, id, reason: "unsupported" });
      expect(sys.calls).toEqual([]);
    }
  });

  it("quotes the app path so it cannot end the AppleScript string", async () => {
    const sys = fakeSystem({ runningChecks: 0 });
    await restartConnectorApp("claude-desktop", {
      platform: "darwin",
      run: sys.run,
      wait: sys.wait,
      apps: { "claude-desktop": { appPath: '/Applications/A "B"\\C.app' } },
    });
    expect(sys.calls[0]?.args[1]).toBe(
      'application "/Applications/A \\"B\\"\\\\C.app" is running',
    );
  });
});
