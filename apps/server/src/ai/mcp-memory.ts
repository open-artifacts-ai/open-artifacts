import {
  AI_TOOL_SEARCH_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  CONTEXT_BOOTSTRAP_FLAG,
  HOSTED_AI_FLAG,
  IdSchema,
  type RuntimeFlags,
  type SaveMemoryOutput,
  StageMemoryProposalsInputSchema,
  type StageMemoryProposalsOutput,
} from "@oa/shared";
import { capOfCaller } from "../auth/authz.js";
import { createMemoryServer } from "../mcp/memory-server.js";
import { STAGE_MEMORY_PROPOSALS_TOOL } from "../mcp/tool-defs.js";
import { sha256Hex } from "../util/crypto.js";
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

export function memoryStageAvailable(flags: RuntimeFlags) {
  return (
    flags[HOSTED_AI_FLAG] &&
    flags[AI_TOOL_SEARCH_FLAG] &&
    flags["memory.enabled"] &&
    flags[CONTEXT_BOOTSTRAP_FLAG]
  );
}

export async function executeMemoryStage(
  ctx: HostedAiToolContext,
  args: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  const unavailable = { ok: false, output: { error: "unavailable" } };
  try {
    const { env, agent, exec } = ctx;
    const { fresh, flags } = await currentAuthor(ctx);
    if (
      !memoryStageAvailable(flags) ||
      !agent.hosted ||
      capOfCaller(ctx.caller) !== null ||
      capOfCaller(fresh.caller) !== null
    )
      return unavailable;
    const input = StageMemoryProposalsInputSchema.parse(args);
    // Hosted turns have no evidence of local harness history or scan counts.
    if (
      input.proposals.some(
        (p) => p.provenance !== undefined || p.redactionCount !== undefined,
      )
    )
      return unavailable;
    const server = createMemoryServer({
      env,
      agent,
      exec,
      user: fresh.user,
      caller: fresh.caller,
      onStaged: () => {
        ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
      },
      credential: {
        kind: "assistant_stage",
        userId: fresh.user.id,
        sessionEpoch: fresh.sessionEpoch,
        payloadHash: await sha256Hex(JSON.stringify(input)),
      },
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    });
    const data = (
      await callRegisteredTool(server, STAGE_MEMORY_PROPOSALS_TOOL, input)
    )?.structuredContent as StageMemoryProposalsOutput | undefined;
    if (!data) return unavailable;
    // Keep the private batch ID, matched notes and draft text out of replies.
    const staged = data.staged.length;
    return {
      ok: true,
      output: {
        staged,
        skipped: data.skipped.length,
        status: staged ? "review_required" : "nothing_staged",
      },
    };
  } catch {
    return unavailable;
  }
}
