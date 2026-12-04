import { describe, expect, it, vi } from "vitest";
import {
  buildHarnessArgv,
  buildTabShellCommand,
  detectTerminalTarget,
  launchTerminalTab,
  propagatedEnv,
  shellQuote,
} from "../src/launcher.ts";

describe("terminal tab launcher (#3530)", () => {
  it("builds exact harness argv for resume, replace, and start", () => {
    expect(
      buildHarnessArgv({
        mode: "resume",
        kind: "claude-code",
        cwd: "/repo",
        ref: "ses-123",
        roleName: "Builder",
      }),
    ).toEqual(["claude", "--resume", "ses-123"]);

    expect(
      buildHarnessArgv({
        mode: "resume",
        kind: "codex",
        cwd: "/repo",
        ref: "thr-456",
        roleName: "Reviewer",
      }),
    ).toEqual(["codex", "resume", "thr-456"]);

    expect(
      buildHarnessArgv({
        mode: "resume",
        kind: "pi",
        cwd: "/repo",
        ref: "pi-789",
        roleName: "Docs",
      }),
    ).toEqual(["pi", "--continue"]);

    expect(
      buildHarnessArgv({
        mode: "replace",
        kind: "claude-code",
        cwd: "/repo",
        roleName: "Builder",
      }),
    ).toEqual(["claude", "--name", "Builder"]);

    expect(
      buildHarnessArgv({
        mode: "replace",
        kind: "codex",
        cwd: "/repo",
        roleName: "Reviewer",
      }),
    ).toEqual(["codex"]);

    expect(
      buildHarnessArgv({
        mode: "replace",
        kind: "pi",
        cwd: "/repo",
        roleName: "Docs",
      }),
    ).toEqual(["pi", "--name", "Docs"]);

    expect(
      buildHarnessArgv({
        mode: "start",
        kind: "claude-code",
        cwd: "/repo",
        roleName: "QA",
        firstMessage: "Check PR #42",
      }),
    ).toEqual(["claude", "--name", "QA", "--", "Check PR #42"]);

    expect(
      buildHarnessArgv({
        mode: "start",
        kind: "codex",
        cwd: "/repo",
        roleName: "QA",
        firstMessage: "Check PR #42",
      }),
    ).toEqual(["codex", "--", "Check PR #42"]);

    expect(
      buildHarnessArgv({
        mode: "start",
        kind: "pi",
        cwd: "/repo",
        roleName: "QA",
        firstMessage: "Check PR #42",
      }),
    ).toEqual(["pi", "--name", "QA", "--", "Check PR #42"]);
  });

  it("starts an OpenCode TUI with the first message as its prompt", () => {
    expect(
      buildHarnessArgv({
        mode: "start",
        kind: "opencode",
        roleName: "Docs",
        cwd: "/repo",
        firstMessage: "Check docs",
      }),
    ).toEqual(["opencode", "--prompt=Check docs"]);
  });

  it("shell-quotes hostile paths, quotes, subshells, and messages safely", () => {
    expect(shellQuote("simple/path-1")).toBe("simple/path-1");
    expect(shellQuote("hello world")).toBe("'hello world'");
    expect(shellQuote("$(rm -rf /); 'quoted' `id`")).toBe(
      "'$(rm -rf /); '\\''quoted'\\'' `id`'",
    );

    const cmd = buildTabShellCommand(
      {
        mode: "start",
        kind: "claude-code",
        cwd: "/Users/leo/my repo; touch pwned",
        roleName: "QA Lead",
        firstMessage: "Run `tests` && echo $HOME 'now'",
      },
      { OA_BUS_HOME: "/tmp/custom bus" },
    );
    expect(cmd).toBe(
      "cd '/Users/leo/my repo; touch pwned' && env OA_BUS_HOME='/tmp/custom bus' claude --name 'QA Lead' -- 'Run `tests` && echo $HOME '\\''now'\\'''",
    );
  });

  it("propagates OA_BUS_HOME and harness home overrides only when custom", () => {
    expect(
      propagatedEnv({
        userHome: "/Users/leo",
        home: "/Users/leo/.oa-bus",
        env: {},
      }),
    ).toEqual({});

    expect(
      propagatedEnv({
        userHome: "/Users/leo",
        home: "/tmp/staging-bus",
        env: {
          CODEX_HOME: "/tmp/staging-codex",
          UNRELATED: "secret",
        },
      }),
    ).toEqual({
      OA_BUS_HOME: "/tmp/staging-bus",
      CODEX_HOME: "/tmp/staging-codex",
    });
  });

  it("detects tmux, iTerm, and Terminal.app in priority order", async () => {
    const noopExec = vi.fn(async () => ({ code: 1, stdout: "", stderr: "" }));

    // Inside tmux: always tmux.
    expect(
      await detectTerminalTarget({
        platform: "darwin arm64",
        env: { TMUX: "/tmp/tmux-501/default,123,0", TERM_PROGRAM: "iTerm.app" },
        which: () => true,
        exec: noopExec,
      }),
    ).toBe("tmux");

    // In iTerm on macOS: iTerm without probing.
    expect(
      await detectTerminalTarget({
        platform: "darwin arm64",
        env: { TERM_PROGRAM: "iTerm.app" },
        which: () => false,
        exec: noopExec,
      }),
    ).toBe("iterm");

    // In Terminal.app on macOS: Terminal without probing.
    expect(
      await detectTerminalTarget({
        platform: "darwin arm64",
        env: { TERM_PROGRAM: "Apple_Terminal" },
        which: () => false,
        exec: noopExec,
      }),
    ).toBe("terminal");

    // Other terminal on macOS with iTerm2 running -> iterm.
    const itermRunning = vi.fn(async () => ({
      code: 0,
      stdout: "true\n",
      stderr: "",
    }));
    expect(
      await detectTerminalTarget({
        platform: "darwin arm64",
        env: {},
        which: () => false,
        exec: itermRunning,
      }),
    ).toBe("iterm");

    // macOS fallback when neither iTerm nor tmux is running -> Terminal.app.
    expect(
      await detectTerminalTarget({
        platform: "darwin arm64",
        env: {},
        which: () => false,
        exec: noopExec,
      }),
    ).toBe("terminal");

    // Linux with tmux server running -> tmux; without tmux -> undefined.
    const tmuxRunning = vi.fn(async () => ({
      code: 0,
      stdout: "0: 1 windows\n",
      stderr: "",
    }));
    expect(
      await detectTerminalTarget({
        platform: "linux x64",
        env: {},
        which: (c) => c === "tmux",
        exec: tmuxRunning,
      }),
    ).toBe("tmux");
    expect(
      await detectTerminalTarget({
        platform: "linux x64",
        env: {},
        which: () => false,
        exec: noopExec,
      }),
    ).toBeUndefined();
  });

  it("launches via tmux new-window, iTerm bundle id, and Terminal bundle id passing command as argv", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const exec = vi.fn(async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      return { code: 0, stdout: "", stderr: "" };
    });

    await launchTerminalTab(
      {
        mode: "resume",
        kind: "claude-code",
        cwd: "/repo",
        ref: "ses-1",
        roleName: "Builder",
      },
      {
        target: "tmux",
        platform: "darwin arm64",
        env: { TMUX: "/tmp/tmux" },
        userHome: "/Users/leo",
        home: "/Users/leo/.oa-bus",
        which: () => true,
        exec,
      },
    );
    expect(calls[0]).toEqual({
      cmd: "tmux",
      args: [
        "new-window",
        "-c",
        "/repo",
        "-n",
        "Builder",
        "--",
        "claude",
        "--resume",
        "ses-1",
      ],
    });

    await launchTerminalTab(
      {
        mode: "resume",
        kind: "codex",
        cwd: "/repo",
        ref: "thr-1",
        roleName: "Reviewer",
      },
      {
        target: "iterm",
        platform: "darwin arm64",
        env: {},
        userHome: "/Users/leo",
        home: "/Users/leo/.oa-bus",
        which: () => false,
        exec,
      },
    );
    expect(calls[1]?.cmd).toBe("osascript");
    expect(calls[1]?.args[1]).toContain("com.googlecode.iterm2");
    expect(calls[1]?.args.slice(-2)).toEqual([
      "--",
      "cd /repo && codex resume thr-1",
    ]);

    await launchTerminalTab(
      {
        mode: "resume",
        kind: "pi",
        cwd: "/repo",
        ref: "pi-1",
        roleName: "Docs",
      },
      {
        target: "terminal",
        platform: "darwin arm64",
        env: {},
        userHome: "/Users/leo",
        home: "/Users/leo/.oa-bus",
        which: () => false,
        exec,
      },
    );
    expect(calls[2]?.cmd).toBe("osascript");
    expect(calls[2]?.args[1]).toContain("com.apple.Terminal");
    expect(calls[2]?.args.slice(-2)).toEqual([
      "--",
      "cd /repo && pi --continue",
    ]);
  });
});
