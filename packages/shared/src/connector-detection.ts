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
