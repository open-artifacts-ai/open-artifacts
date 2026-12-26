import type { ConnectorId } from "@oa/desktop-core";
import type { GuidedId } from "@oa/desktop-core/connector-registry";
import {
  AGENT_MARKS,
  type AgentMark,
  agentMarkUrl,
  DESKTOP_MARKS,
} from "@oa/ui/agent-marks";
import type { DesktopTheme } from "../types.ts";

const MARK_BY_CONNECTOR: Readonly<
  Partial<Record<ConnectorId | GuidedId, AgentMark>>
> = {
  "claude-desktop": AGENT_MARKS["Claude Code"],
  "claude-code": AGENT_MARKS["Claude Code"],
  t3code: AGENT_MARKS["T3 Code"],
  pi: AGENT_MARKS.pi,
  codex: AGENT_MARKS.Codex,
  chatgpt: AGENT_MARKS.Codex,
  cursor: AGENT_MARKS.Cursor,
  vscode: DESKTOP_MARKS["VS Code"],
  windsurf: DESKTOP_MARKS.Windsurf,
  opencode: AGENT_MARKS.OpenCode,
  antigravity: AGENT_MARKS.Antigravity,
  gemini: AGENT_MARKS.Gemini,
  orca: AGENT_MARKS.Orca,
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
  id: ConnectorId | GuidedId;
  size?: number;
  theme?: DesktopTheme;
}) {
  const mark = MARK_BY_CONNECTOR[id] ?? AGENT_MARKS.Agent;
  const monoInk =
    id === "windsurf"
      ? theme === "dark"
        ? "#fff"
        : "#0B100F"
      : theme === "dark"
        ? "#e9ebee"
        : "#15181c";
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
