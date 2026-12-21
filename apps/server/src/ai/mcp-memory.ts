import {
  AI_TOOL_SEARCH_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  HOSTED_AI_FLAG,
  IdSchema,
  type SaveMemoryOutput,
} from "@oa/shared";
import { capOfCaller } from "../auth/authz.js";
import { createMemoryServer } from "../mcp/memory-server.js";
import { currentAuthor } from "./author-access.js";
import { callRegisteredTool } from "./mcp-handler.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

const denied: HostedAiToolOutcome = {
  ok: false,
  output: {
    error: "unavailable",
    message:
      "Check private memory and the current note version before saving. Manage active rules in Memory.",
  },
};

export async function executeMemorySave(
  ctx: HostedAiToolContext,
  args: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  try {
    const { env, agent, exec } = ctx;
    const { fresh, flags } = await currentAuthor(ctx);
    if (
      !flags[HOSTED_AI_FLAG] ||
      !flags[AI_TOOL_SEARCH_FLAG] ||
      !flags["memory.enabled"] ||
      !agent.hosted ||
      capOfCaller(ctx.caller) !== null ||
      capOfCaller(fresh.caller) !== null
    )
      return denied;

    const server = createMemoryServer({
      env,
      agent,
      exec,
      user: fresh.user,
      caller: fresh.caller,
      onSaved: () => {
        ctx.effects.savedMemories++;
      },
      credential: {
        kind: "assistant_save",
        userId: fresh.user.id,
        sessionEpoch: fresh.sessionEpoch,
        target: args.id === undefined ? null : IdSchema.parse(args.id),
      },
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    });
    const data = (await callRegisteredTool(server, "save_memory", args))
      ?.structuredContent as SaveMemoryOutput | undefined;
    if (!data?.id || !data.version) return denied;
    // Nearby notes, project names and source URLs are user content. The
    // registered read tools frame those separately if a later read needs them.
    const { id, version, expiresAt, alwaysOnProposal } = data;
    return { ok: true, output: { id, version, expiresAt, alwaysOnProposal } };
  } catch {
    return denied;
  }
}
