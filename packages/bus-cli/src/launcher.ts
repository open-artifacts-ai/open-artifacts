import { isAbsolute, join, resolve } from "node:path";
import type { RestorableKind, StartableKind } from "@oa/bus-ipc";
import { AgentRefSchema, BusNameSchema } from "@oa/bus-protocol";
import type { Deps } from "./deps.ts";
import type { Env } from "./term.ts";

export type TerminalTarget = "tmux" | "iterm" | "terminal";

export type TabLaunchSpec =
  | {
      mode: "resume";
      kind: RestorableKind;
      cwd: string;
      ref: string;
      roleName: string;
    }
  | {
      mode: "replace";
      kind: RestorableKind;
      cwd: string;
      roleName: string;
    }
  | {
      mode: "start";
      kind: Exclude<StartableKind, "t3code">;
      cwd: string;
      roleName: string;
      firstMessage: string;
    };

export type LauncherDeps = {
  platform: string;
  env: Env;
  userHome: string;
  home: string;
  which: (cmd: string) => boolean;
  exec: Deps["exec"];
  target?: TerminalTarget;
};

/** Safe unquoted POSIX shell token characters. Anything else gets single-quoted. */
const BARE_TOKEN = /^[A-Za-z0-9_./:@%+=,-]+$/;

/** POSIX single-quote escaping: immune to command substitution, globbing, and word splitting. */
export function shellQuote(arg: string): string {
  if (arg.includes("\0")) throw new Error("argument contains NUL byte");
  if (arg.length > 0 && BARE_TOKEN.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function assertCleanString(value: string, label: string): void {
  if (value.includes("\0")) throw new Error(`${label} contains NUL byte`);
}

/**
 * Builds the exact argv for the selected harness and launch mode.
 * Strict allowlist: only `claude`, `codex`, `pi`, and `opencode` are ever invoked.
 */
export function buildHarnessArgv(spec: TabLaunchSpec): string[] {
  assertCleanString(spec.cwd, "cwd");
  if (!isAbsolute(spec.cwd))
    throw new Error(`cwd must be absolute: ${spec.cwd}`);

  if (spec.mode === "resume") {
    if (!AgentRefSchema.safeParse(spec.ref).success || spec.ref.startsWith("-"))
      throw new Error(`invalid session ref: ${spec.ref}`);
    switch (spec.kind) {
      case "claude-code":
        return ["claude", "--resume", spec.ref];
      case "codex":
        return ["codex", "resume", spec.ref];
      case "pi":
        return ["pi", "--continue"];
    }
  }

  assertCleanString(spec.roleName, "roleName");
  if (!BusNameSchema.safeParse(spec.roleName).success)
    throw new Error(`invalid role name: ${spec.roleName}`);

  if (spec.mode === "replace") {
    switch (spec.kind) {
      case "claude-code":
        return ["claude", "--name", spec.roleName];
      case "codex":
        return ["codex"];
      case "pi":
        return ["pi", "--name", spec.roleName];
    }
  }

  assertCleanString(spec.firstMessage, "firstMessage");
  if (!spec.firstMessage.trim())
    throw new Error("first message must not be empty");
  switch (spec.kind) {
    case "claude-code":
      return ["claude", "--name", spec.roleName, "--", spec.firstMessage];
    case "codex":
      return ["codex", "--", spec.firstMessage];
    case "pi":
      return ["pi", "--name", spec.roleName, "--", spec.firstMessage];
    case "opencode":
      return ["opencode", `--prompt=${spec.firstMessage}`];
  }
}

const HARNESS_ENV_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
  "OPENCODE_CONFIG_DIR",
] as const;

/**
 * Env vars to propagate into newly opened terminal tabs so custom `--home`
 * installs and custom harness home dirs stay wired in new login shells.
 */
export function propagatedEnv(opts: {
  userHome: string;
  home: string;
  env: Env;
}): Record<string, string> {
  const out: Record<string, string> = {};
  const defaultHome = resolve(join(opts.userHome, ".oa-bus"));
  if (resolve(opts.home) !== defaultHome || opts.env.OA_BUS_HOME)
    out.OA_BUS_HOME = opts.home;
  for (const key of HARNESS_ENV_KEYS) {
    const val = opts.env[key];
    if (typeof val === "string" && val.length > 0) out[key] = val;
  }
  return out;
}

/** Builds a POSIX/fish-compatible shell command line for Terminal.app / iTerm tabs. */
export function buildTabShellCommand(
  spec: TabLaunchSpec,
  envVars: Record<string, string> = {},
): string {
  const argv = buildHarnessArgv(spec);
  const envPairs = Object.entries(envVars)
    .filter(([k, v]) => /^[A-Z_][A-Z0-9_]*$/.test(k) && v.length > 0)
    .map(([k, v]) => `${k}=${shellQuote(v)}`);
  const prefix = envPairs.length > 0 ? `env ${envPairs.join(" ")} ` : "";
  return `cd ${shellQuote(spec.cwd)} && ${prefix}${argv.map(shellQuote).join(" ")}`;
}

const ITERM_RUNNING_SCRIPT =
  'application id "com.googlecode.iterm2" is running';

/**
 * Opens a new iTerm2 tab (or window if none is open) using bundle id
 * `com.googlecode.iterm2` (works whether the bundle is named `iTerm.app` or
 * `iTerm 2.app`). Command arrives as `argv[1]`, never interpolated into source.
 */
const ITERM_TAB_SCRIPT = [
  "on run argv",
  "  set cmd to item 1 of argv",
  '  tell application id "com.googlecode.iterm2"',
  "    activate",
  "    if (count of windows) = 0 then",
  "      set w to (create window with default profile)",
  "      tell current session of w",
  "        write text cmd",
  "      end tell",
  "    else",
  "      tell current window",
  "        set t to (create tab with default profile)",
  "        tell current session of t",
  "          write text cmd",
  "        end tell",
  "      end tell",
  "    end if",
  "  end tell",
  "end run",
].join("\n");

/**
 * Opens a new Terminal.app session via `com.apple.Terminal` `do script`.
 * Requires no macOS Accessibility permission and never injects into a busy tab.
 */
const TERMINAL_TAB_SCRIPT = [
  "on run argv",
  "  set cmd to item 1 of argv",
  '  tell application id "com.apple.Terminal"',
  "    activate",
  "    do script cmd",
  "  end tell",
  "end run",
].join("\n");

/** Picks `tmux` (when running), `iTerm`, or `Terminal.app` on macOS. */
export async function detectTerminalTarget(
  deps: Pick<LauncherDeps, "platform" | "env" | "which" | "exec">,
): Promise<TerminalTarget | undefined> {
  if (deps.env.TMUX) return "tmux";
  const isMac = deps.platform.startsWith("darwin");
  if (isMac) {
    if (deps.env.TERM_PROGRAM === "iTerm.app") return "iterm";
    if (deps.env.TERM_PROGRAM === "Apple_Terminal") return "terminal";
    try {
      const iterm = await deps.exec("osascript", ["-e", ITERM_RUNNING_SCRIPT]);
      if (iterm.code === 0 && iterm.stdout.trim() === "true") return "iterm";
    } catch {}
  }
  if (deps.which("tmux")) {
    try {
      const tm = await deps.exec("tmux", ["list-sessions"]);
      if (tm.code === 0) return "tmux";
    } catch {}
  }
  return isMac ? "terminal" : undefined;
}

/**
 * Opens one new terminal tab/window in `spec.cwd` running the requested harness.
 * Returns the terminal target used. Throws on spawn or AppleScript failure.
 */
export async function launchTerminalTab(
  spec: TabLaunchSpec,
  deps: LauncherDeps,
): Promise<TerminalTarget> {
  const target = deps.target ?? (await detectTerminalTarget(deps));
  if (!target) {
    throw new Error(
      "No supported terminal found. Open Terminal.app or iTerm on macOS, or run inside tmux.",
    );
  }
  const envVars = propagatedEnv(deps);
  const argv = buildHarnessArgv(spec);

  if (target === "tmux") {
    const envPairs = Object.entries(envVars).map(([k, v]) => `${k}=${v}`);
    const execArgv = envPairs.length > 0 ? ["env", ...envPairs, ...argv] : argv;
    const title = spec.roleName.replace(/[\r\n\0]+/g, " ").slice(0, 32);
    const res = await deps.exec("tmux", [
      "new-window",
      "-c",
      spec.cwd,
      "-n",
      title,
      "--",
      ...execArgv,
    ]);
    if (res.code !== 0) {
      throw new Error(
        `tmux new-window failed: ${res.stderr.trim() || `exit ${res.code}`}`,
      );
    }
    return "tmux";
  }

  const shellCmd = buildTabShellCommand(spec, envVars);
  const script = target === "iterm" ? ITERM_TAB_SCRIPT : TERMINAL_TAB_SCRIPT;
  const res = await deps.exec("osascript", ["-e", script, "--", shellCmd]);
  if (res.code !== 0) {
    throw new Error(
      `Could not open ${target === "iterm" ? "iTerm" : "Terminal.app"} tab: ${res.stderr.trim() || `exit ${res.code}`}`,
    );
  }
  return target;
}
