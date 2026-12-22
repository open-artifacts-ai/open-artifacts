// A leaf: imports nothing, so the published bus CLI can bundle it without zod
// or any server code. Reached as `@oa/shared/harness-skills`.
/**
 * The harnesses the bus installer wires today: one table. The server renders
 * `/skill.md?harness=` from it; the installer will read it in PR 2 of #1456.
 */
export const HARNESSES = [
  "claude",
  "codex",
  "opencode",
  "cyberstrike",
  "pi",
  "omp",
  "hermes",
  "openclaw",
  "antigravity",
  "freehand",
  "t3code",
  "kimi-work",
  "kimi-code",
  "gemini-cli",
] as const;
export type Harness = (typeof HARNESSES)[number];

export type HarnessSkill = {
  /** Where the installer writes SKILL.md, or the marked block for codex. */
  skillPath: string;
  /** The bus tool name this harness shows for `tool` (send_message, …). */
  busToolName: (tool: string) => string;
  /** Codex 0.47 has no skill loader: its text goes into AGENTS.md. */
  agentsMd?: boolean;
};

export const harnessSkills: Record<Harness, HarnessSkill> = {
  claude: {
    skillPath: "~/.claude/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `mcp__oa_bus__${tool}`,
  },
  // CODEX_TOOL_NAMESPACE = "mcp__oa_bus" (packages/bus-daemon/src/codex-attest.ts).
  codex: {
    skillPath: "~/.codex/AGENTS.md",
    busToolName: (tool) => `mcp__oa_bus__${tool}`,
    agentsMd: true,
  },
  opencode: {
    skillPath: "~/.config/opencode/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `oa_bus_${tool}`,
  },
  // OpenCode v1 fork using the same in-process plugin and `oa_bus_` tool prefix.
  cyberstrike: {
    skillPath: "~/.config/cyberstrike/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `oa_bus_${tool}`,
  },
  // The extension's tools carry an `oabus_` prefix (packages/bus-adapter-pi/assets/oa-bus.ts, #1448).
  pi: {
    skillPath: "~/.agents/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `oabus_${tool}`,
  },
  omp: {
    skillPath: "~/.agents/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `oabus_${tool}`,
  },
  // The plugin's tools carry an `oabus_` prefix (packages/bus-adapter-hermes/assets/oa_bus/tools.py).
  // The path is under HERMES_HOME when that is set; the installer resolves it.
  hermes: {
    skillPath: "~/.hermes/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `oabus_${tool}`,
  },
  // The plugin's tools carry the same `oabus_` prefix (packages/bus-adapter-openclaw/src/tools.ts).
  // The path is under the state dir (OPENCLAW_STATE_DIR, a profile's); the installer resolves it.
  openclaw: {
    skillPath: "~/.openclaw/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `oabus_${tool}`,
  },
  // agy S4: agy's global skills folder. agy calls every MCP tool through one
  // tool of its own, call_mcp_tool, by server and tool name (seen live, 1.5.17).
  antigravity: {
    skillPath: "~/.gemini/config/skills/open-artifacts/SKILL.md",
    busToolName: (tool) =>
      `call_mcp_tool(ServerName="oa_bus", ToolName="${tool}")`,
  },
  // FreeHand: skills live in $FREEHAND_HOME/skills/<name>/SKILL.md (default ~/.freehand).
  freehand: {
    skillPath: "~/.freehand/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `freehand mcp call oa_bus ${tool} '<json>'`,
  },
  // Kimi Work uses the desktop app's daimon profile, separate from Kimi Code CLI.
  "kimi-work": {
    skillPath:
      "~/Library/Application Support/kimi-desktop/daimon-share/daimon/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `mcp__oa_bus__${tool}`,
  },
  // The standalone Kimi Code CLI; under KIMI_CODE_HOME when that is set.
  "kimi-code": {
    skillPath: "~/.kimi-code/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `mcp__oa_bus__${tool}`,
  },
  "gemini-cli": {
    skillPath: "~/.gemini/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `mcp_oa_bus_${tool}`,
  },
  // T3 Code: skills live in $T3CODE_HOME/skills/<name>/SKILL.md (default ~/.t3).
  t3code: {
    skillPath: "~/.t3/skills/open-artifacts/SKILL.md",
    busToolName: (tool) => `mcp__oa_bus__${tool}`,
  },
};

/** A harness name from a query string, or undefined when it is not one. */
export const parseHarness = (raw: string | undefined): Harness | undefined =>
  (HARNESSES as readonly string[]).includes(raw ?? "")
    ? (raw as Harness)
    : undefined;
