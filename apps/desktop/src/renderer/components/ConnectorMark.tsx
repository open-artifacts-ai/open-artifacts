import type { ConnectorId } from "@oa/desktop-core";
import { AGENT_MARKS, type AgentMark, agentMarkUrl } from "@oa/ui/agent-marks";
import type { DesktopTheme } from "../types.ts";

const MARK_BY_CONNECTOR: Readonly<
  Partial<Record<ConnectorId | "gemini", AgentMark>>
> = {
  "claude-desktop": AGENT_MARKS["Claude Code"],
  "claude-code": AGENT_MARKS["Claude Code"],
  codex: AGENT_MARKS.Codex,
  chatgpt: AGENT_MARKS.Codex,
  cursor: AGENT_MARKS.Cursor,
  antigravity: AGENT_MARKS.Antigravity,
  pi: AGENT_MARKS.pi,
  opencode: AGENT_MARKS.OpenCode,
  hermes: AGENT_MARKS.Hermes,
  gemini: AGENT_MARKS.Gemini,
};

/**
 * Renders the official brand mark for a connector using `@oa/ui/agent-marks`
 * (data-URL `<img>` so zero `dangerouslySetInnerHTML`, strict CSP compliant, and
 * clean light/dark mono ink switching) plus the exact DoR v6 VS Code glyph.
 */
export function ConnectorMark({
  id,
  size = 18,
  theme = "light",
}: {
  id: ConnectorId | "gemini";
  size?: number;
  theme?: DesktopTheme;
}) {
  if (id === "vscode") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        aria-hidden="true"
        style={{ flex: "none", display: "block" }}
      >
        <path
          fill="#007ACC"
          d="M17.5 1.8L7.6 10.9 3.5 7.7 1.8 8.6v6.8l1.7.9 4.1-3.2 9.9 9.1 4.7-2.2V4L17.5 1.8zm0 5.3v9.8L11.2 12l6.3-4.9z"
        />
      </svg>
    );
  }

  const mark = MARK_BY_CONNECTOR[id] ?? AGENT_MARKS.Agent;
  const monoInk = theme === "dark" ? "#e9ebee" : "#15181c";
  const src = agentMarkUrl(mark, monoInk);
  const crisp = "crisp" in mark && mark.crisp;

  return (
    <img
      src={src}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      style={{
        flex: "none",
        display: "block",
        imageRendering: crisp ? "pixelated" : undefined,
      }}
    />
  );
}
