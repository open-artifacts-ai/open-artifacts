import { BRIEF_RULES } from "@oa/bus-protocol";
import { type Ctx, say } from "../context.ts";
import type { Harness } from "../index.ts";
import { sessionRules } from "../steps/memory.ts";

async function startStdio(kind: "kimi-work" | "kimi-code" | "gemini-cli") {
  const { start } = await import("@oa/bus-adapter-claude-code/stdio");
  await start(kind);
}

/**
 * Each harness's MCP server: its main starts it on stdio. Literal
 * imports, so the bundle carries each.
 */
export const MCP_SERVER = {
  claude: async (ctx: Ctx) =>
    (await import("@oa/bus-adapter-claude-code/start")).start(
      sessionRules(ctx, "claude", BRIEF_RULES),
    ),
  opencode: async (ctx: Ctx) =>
    (await import("@oa/bus-adapter-opencode/start")).start(
      sessionRules(ctx, "opencode", BRIEF_RULES),
    ),
  codex: () => import("@oa/bus-adapter-claude-code/codex"),
  antigravity: () => import("@oa/bus-adapter-claude-code/antigravity"),
  freehand: () => import("@oa/bus-adapter-claude-code/freehand"),
  t3code: () => import("@oa/bus-adapter-claude-code/t3code"),
  "kimi-work": () => startStdio("kimi-work"),
  "kimi-code": () => startStdio("kimi-code"),
  "gemini-cli": () => startStdio("gemini-cli"),
} as const;

type McpHarness = keyof typeof MCP_SERVER;

/** Runs the harness's MCP server; undefined means it keeps the process alive. */
export async function mcp(
  harness: Harness,
  ctx: Ctx,
  load: (h: McpHarness) => Promise<unknown> = (h) => MCP_SERVER[h](ctx),
): Promise<number | undefined> {
  if (harness === "pi") {
    say(ctx, ctx.copy.mcpPi());
    return 1;
  }
  await load(harness);
  return undefined;
}
