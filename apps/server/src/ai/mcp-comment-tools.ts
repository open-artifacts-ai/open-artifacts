import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  HOSTED_AI_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import { capOfCaller } from "../auth/authz.js";
import { memoryTargets } from "../mcp/memory-guard.js";
import { createServer, type McpContext } from "../mcp/server.js";
import { authorizePage, refuseMemoryWrite } from "../page-reads/index.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { claimCommentEdit } from "./comment-edit.js";
import { claimRequestedMention, mentionReceipt } from "./comment-mentions.js";
import { callRegisteredTool } from "./mcp-handler.js";
import { AddCommentArgs } from "./tool-inputs.js";
import {
  type HostedAiToolContext,
  type HostedAiToolOutcome,
  wrapUntrustedContent,
} from "./tools.js";

// Only reversible collaboration actions. No retractions, author changes,
// decisions, deliveries or removals of Ask slots through this path.
export function isCommentTool(name: string) {
  return (
    name === "edit_comment" ||
    name === "react_to_comment" ||
    name === "resolve_comment" ||
    name === "place_ask"
  );
}

export function commentToolAvailable(flags: RuntimeFlags, name: string) {
  return (
    flags[HOSTED_AI_FLAG] &&
    flags[AI_TOOL_SEARCH_FLAG] &&
    flags[AI_GUARDED_AUTHORING_FLAG] &&
    isCommentTool(name)
  );
}

const denied: HostedAiToolOutcome = {
  ok: false,
  output: {
    error: "unavailable",
    message: "Check the tool arguments and your access to this item.",
  },
};

export async function executeCommentTool(
  ctx: HostedAiToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  try {
    const { env, agent, exec } = ctx;
    const { fresh, flags } = await currentAuthor(ctx);
    if (
      !commentToolAvailable(flags, name) ||
      typeof args.id !== "string" ||
      !agent.hosted
    )
      return denied;
    const page = await authorizePage(
      env,
      fresh.caller,
      args.id,
      name === "place_ask" ? "publish" : "comments.write",
    );
    if (page.sealed) return denied;
    if (name === "place_ask") {
      if (typeof args.homeArtifactId !== "string") return denied;
      const home = await authorizePage(
        env,
        fresh.caller,
        args.homeArtifactId,
        "comments.read",
      );
      if (home.sealed) return denied;
    }
    await refuseMemoryWrite(
      env,
      fresh.user.id,
      memoryTargets("tool", name, { input: args }),
    );
    const assistantEdit: McpContext["assistantEdit"] =
      name !== "edit_comment"
        ? undefined
        : async (input) => {
            const now = await currentAuthor(ctx);
            if (
              !commentToolAvailable(now.flags, "edit_comment") ||
              capOfCaller(fresh.caller) !== null ||
              capOfCaller(now.fresh.caller) !== null ||
              now.fresh.sessionEpoch !== fresh.sessionEpoch ||
              input.id !== args.id ||
              input.threadId !== args.threadId ||
              input.commentId !== args.commentId ||
              input.body !== args.body
            )
              throw unavailable();
            const page = await authorizePage(
              env,
              now.fresh.caller,
              input.id,
              "comments.write",
            );
            if (page.sealed || !page.artifact.comments) throw unavailable();
            const expected = claimCommentEdit(ctx, fresh.sessionEpoch, input);
            if (!expected) throw unavailable();
            return { proof: page, expected };
          };
    const server = createServer({
      assistantEdit,
      env,
      agent,
      exec,
      user: fresh.user,
      onCollaborationChange() {
        ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
      },
      sessionEpoch: fresh.sessionEpoch,
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    });
    const result = await callRegisteredTool(server, name, args);
    if (!result) return denied;
    // Do not feed verbose thread contents, private decisions or the names
    // of other reactors back to the model through a write result.
    const data = (result.structuredContent ?? {}) as Record<string, unknown>;
    const thread = data.thread as { id?: string; status?: string } | undefined;
    const receipt =
      name === "edit_comment"
        ? { threadId: data.threadId, commentId: args.commentId }
        : name === "resolve_comment"
          ? {
              threadId: data.threadId ?? thread?.id,
              status: data.status ?? thread?.status,
            }
          : name === "react_to_comment"
            ? {
                threadId: data.threadId,
                commentId: data.commentId,
                emoji: data.emoji,
                reacted: data.reacted,
              }
            : {
                id: data.id,
                key: data.key,
                homeArtifactId: data.homeArtifactId,
                threadId: data.threadId,
                commentId: data.commentId,
              };
    return {
      ok: true,
      output: { content: wrapUntrustedContent(name, JSON.stringify(receipt)) },
    };
  } catch {
    return denied;
  }
}

// Posting already exists without the guarded authoring flag. Only the
// search-enabled path uses the registered handler. Do not retry on failure.
export async function executeAddComment(
  ctx: HostedAiToolContext,
  args: Record<string, unknown>,
  triggerId?: string,
): Promise<HostedAiToolOutcome> {
  try {
    const { env, agent, exec, effects } = ctx;
    // Before MCP input parsing can strip extra nested fields.
    const input = AddCommentArgs.parse(args);
    const { fresh, flags } = await currentAuthor(ctx);
    if (
      !agent.hosted ||
      !flags[HOSTED_AI_FLAG] ||
      !flags[AI_TOOL_SEARCH_FLAG] ||
      capOfCaller(ctx.caller) !== null ||
      capOfCaller(fresh.caller) !== null
    )
      return denied;
    await authorizePage(env, ctx.caller, input.id, "comments.write");
    await refuseMemoryWrite(
      env,
      fresh.user.id,
      memoryTargets("tool", "add_comment", { input }),
    );
    await claimRequestedMention(ctx, input);
    let receipt: HostedAiToolOutcome | undefined;
    const server = createServer({
      env,
      agent,
      exec,
      user: fresh.user,
      sessionEpoch: fresh.sessionEpoch,
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
      onAssistantPost(threadId, comment) {
        effects.postedComments.push({
          artifactId: input.id,
          threadId,
          commentId: comment.id,
          ...(comment.ask ? { ask: true as const } : {}),
        });
        receipt = {
          ok: true,
          output: {
            threadId,
            commentId: comment.id,
            ...(comment.ask ? { askId: comment.id } : {}),
            ...(input.mentions ? mentionReceipt(comment) : {}),
          },
        };
      },
    });
    // The trigger comes from the job, never from a model-supplied reference.
    await callRegisteredTool(server, "add_comment", {
      ...input,
      ...(triggerId &&
      input.threadId &&
      input.threadId === ctx.threadId &&
      input.id === ctx.artifactId
        ? { requestCommentId: triggerId }
        : {}),
    });
    return receipt ?? denied;
  } catch {
    return denied;
  }
}
