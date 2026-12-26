/** Installation evidence only. Never execute a binary found during discovery. */
export function installedConnector(
  id: string,
  opts: {
    platform: string;
    path: string | undefined;
    local: string;
    home: string;
    join: (...parts: string[]) => string;
    exists: (file: string) => boolean;
    entries: (dir: string) => readonly string[];
  },
): boolean {
  const windows = opts.platform === "win32";
  const { path, local, home, join, exists, entries } = opts;
  const commands: Record<string, string> = {
    "claude-code": "claude",
    vscode: "code",
    cursor: "cursor",
    codex: "codex",
    antigravity: "agy",
    opencode: "opencode",
    windsurf: "windsurf",
  };
  const command = commands[id];
  if (
    command &&
    (windows ||
      id === "antigravity" ||
      (id === "cursor" && opts.platform === "linux"))
  ) {
    for (const dir of path?.split(windows ? ";" : ":") ?? []) {
      if (!dir) continue;
      if (
        (windows ? [".exe", ".cmd", ".bat"] : [""]).some((ext) =>
          exists(join(dir.replace(/^"|"$/g, ""), command + ext)),
        )
      )
        return true;
    }
  }
  if (id === "antigravity" && exists(join(home, ".gemini", "config")))
    return true;
  if (!windows) return false;
  const programs: Record<string, string[]> = {
    "claude-desktop": ["Claude", "Claude.exe"],
    cursor: ["cursor", "Cursor.exe"],
    vscode: ["Microsoft VS Code", "Code.exe"],
    windsurf: ["Windsurf", "Windsurf.exe"],
    antigravity: ["Antigravity", "Antigravity.exe"],
    codex: ["Codex", "Codex.exe"],
    opencode: ["OpenCode", "OpenCode.exe"],
  };
  const app = programs[id];
  if (app && exists(join(local, "Programs", ...app))) return true;
  return (
    id === "claude-desktop" &&
    (exists(join(local, "AnthropicClaude")) ||
      entries(join(local, "Packages")).some((name) => /^Claude_.+/i.test(name)))
  );
}

/**
 * Verified Orca (`https://orca.dev/`, `stablyai/orca`) active session env vars
 * injected into spawned terminals and structured chats.
 */
export const ORCA_SESSION_ENV_KEYS = [
  "ORCA_TERMINAL_HANDLE",
  "ORCA_AGENT_PANE",
  "ORCA_PANE_KEY",
  "ORCA_STRUCTURED_SESSION",
] as const;

/**
 * All verified Orca (`https://orca.dev/`, `stablyai/orca`) env vars, including
 * profile/account path overrides that may be set outside an active session.
 */
export const ORCA_ENV_KEYS = [
  ...ORCA_SESSION_ENV_KEYS,
  "ORCA_USER_DATA_PATH",
  "ORCA_CODEX_HOME",
  "ORCA_OPENCODE_CONFIG_DIR",
] as const;

/** State files/directories created inside Orca's Electron userData folder. */
export const ORCA_USER_DATA_MARKERS = [
  "orca-profile-index.json",
  "orca-data.json",
  "profiles",
  "mcp-servers",
] as const;

/** Verified Linux `.deb`/`.rpm` system package executable for Orca IDE. */
export const ORCA_LINUX_PACKAGE_EXE = "/opt/Orca/orca-ide";

/** Verified macOS application bundle name for Orca (`com.stablyai.orca`). */
export const ORCA_MAC_APP_BUNDLE = "Orca.app";

export interface OrcaEnvInfo {
  readonly active: boolean;
  readonly structuredSession: boolean;
  readonly userDataPath?: string;
  readonly codexHome?: string;
  readonly opencodeConfigDir?: string;
}

const nonEmptyEnv = (
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined => {
  const value = env[key]?.trim();
  return value ? value : undefined;
};

/**
 * Inspects Orca (`orca.dev`) runtime environment variables without touching disk.
 * Only terminal, pane, and structured-session markers set `active: true`;
 * bare path overrides (`ORCA_USER_DATA_PATH`, `ORCA_CODEX_HOME`) do not.
 */
export function detectOrcaEnv(
  env: Readonly<Record<string, string | undefined>>,
): OrcaEnvInfo {
  const active = ORCA_SESSION_ENV_KEYS.some(
    (key) => nonEmptyEnv(env, key) !== undefined,
  );
  const userDataPath = nonEmptyEnv(env, "ORCA_USER_DATA_PATH");
  const codexHome = nonEmptyEnv(env, "ORCA_CODEX_HOME");
  const opencodeConfigDir = nonEmptyEnv(env, "ORCA_OPENCODE_CONFIG_DIR");
  return {
    active,
    structuredSession:
      nonEmptyEnv(env, "ORCA_STRUCTURED_SESSION") !== undefined,
    ...(userDataPath ? { userDataPath } : {}),
    ...(codexHome ? { codexHome } : {}),
    ...(opencodeConfigDir ? { opencodeConfigDir } : {}),
  };
}

/**
 * Checks whether a resolved `orca` executable path belongs to Orca IDE rather
 * than an unrelated tool sharing the name (such as Plotly's `orca` exporter).
 */
export function isOrcaCliPath(
  resolvedPath: string | undefined,
  platform: string,
): boolean {
  if (!resolvedPath) return false;
  if (platform === "darwin") {
    return /(?:^|[\\/])(?:Orca\.app|\.orca)[\\/]/.test(resolvedPath);
  }
  if (platform === "win32") {
    return /(?:^|[\\/])(?:\.orca[\\/]|orca[\\/]resources[\\/]bin[\\/])/i.test(
      resolvedPath,
    );
  }
  return false;
}

/**
 * Resolves Orca's Electron `userData` directory (`ORCA_USER_DATA_PATH` when set,
 * else the packaged app's per-OS default matching `stablyai/orca`).
 */
export function resolveOrcaUserDataDir(opts: {
  platform: string;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  join: (...parts: string[]) => string;
}): string {
  const { platform, home, env, join } = opts;
  const override = nonEmptyEnv(env, "ORCA_USER_DATA_PATH");
  if (override) {
    if (override === "~") return home;
    if (override.startsWith("~/") || override.startsWith("~\\"))
      return join(home, override.slice(2));
    return override;
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "orca");
  }
  if (platform === "win32") {
    const appData =
      nonEmptyEnv(env, "APPDATA") ?? join(home, "AppData", "Roaming");
    return join(appData, "orca");
  }
  const xdg = nonEmptyEnv(env, "XDG_CONFIG_HOME") ?? join(home, ".config");
  return join(xdg, "orca");
}

/**
 * Installation and runtime evidence for Orca (`https://orca.dev/`).
 * Never executes a discovered binary.
 * - On Linux, ignores bare `orca` on PATH (GNOME screen reader) and checks `orca-ide`.
 * - On macOS/Windows, verifies a PATH `orca` resolves into an Orca IDE bundle/dir
 *   so unrelated tools like Plotly's `orca` do not trigger false positives.
 */
export function isOrcaInstalled(opts: {
  platform: string;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  join: (...parts: string[]) => string;
  exists: (file: string) => boolean;
  /** Returns the resolved executable path on PATH (without executing it). */
  findCommand?: (cmd: string) => string | undefined;
  /** Fallback command presence check (used only for unambiguous `orca-ide` on Linux). */
  hasCommand?: (cmd: string) => boolean;
  /** macOS Applications override (`null` skips `/Applications` in isolated tests). */
  applicationsDir?: string | null;
  /** Linux package path override (`null` skips `/opt/Orca/orca-ide` in isolated tests). */
  linuxPackageExe?: string | null;
}): boolean {
  const { platform, home, env, join, exists, findCommand, hasCommand } = opts;
  if (detectOrcaEnv(env).active) return true;

  const userData = resolveOrcaUserDataDir({ platform, home, env, join });
  if (ORCA_USER_DATA_MARKERS.some((marker) => exists(join(userData, marker)))) {
    return true;
  }

  if (platform === "darwin") {
    if (isOrcaCliPath(findCommand?.("orca"), "darwin")) return true;
    if (typeof opts.applicationsDir === "string" && opts.applicationsDir) {
      if (exists(join(opts.applicationsDir, ORCA_MAC_APP_BUNDLE))) return true;
    } else if (
      opts.applicationsDir !== null &&
      exists(join("/Applications", ORCA_MAC_APP_BUNDLE))
    ) {
      return true;
    }
    if (exists(join(home, "Applications", ORCA_MAC_APP_BUNDLE))) return true;
    return false;
  }

  if (platform === "win32") {
    if (isOrcaCliPath(findCommand?.("orca"), "win32")) return true;
    const local =
      nonEmptyEnv(env, "LOCALAPPDATA") ?? join(home, "AppData", "Local");
    if (exists(join(local, "Programs", "Orca", "Orca.exe"))) return true;
    const programFiles = nonEmptyEnv(env, "ProgramFiles");
    if (programFiles && exists(join(programFiles, "Orca", "Orca.exe"))) {
      return true;
    }
    return false;
  }

  // Linux / other POSIX: never probe bare `orca` (GNOME screen reader).
  if (findCommand?.("orca-ide") || hasCommand?.("orca-ide")) return true;
  const pkgExe =
    opts.linuxPackageExe === undefined
      ? ORCA_LINUX_PACKAGE_EXE
      : opts.linuxPackageExe;
  return Boolean(pkgExe && exists(pkgExe));
}
