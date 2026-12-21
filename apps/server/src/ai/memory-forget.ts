import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  ForgetMemoryInputSchema,
  HOSTED_AI_FLAG,
  type Member,
  type RuntimeFlags,
  SYSTEM_ASKS_FLAG,
} from "@oa/shared";
import { capOfCaller } from "../auth/authz.js";
import { insertSystemAsks, type SystemRow } from "../db/system-asks.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import {
  memoryForgetTarget,
  mintHostedAiJobCaller,
} from "../page-reads/index.js";
import { confirmFor } from "../services/passkeys.js";
import {
  memoryForgetBinding,
  payloadOf,
  systemCard,
} from "../services/system-ask-bindings.js";
import { currentAuthor } from "./author-access.js";
import { hostedAiAgentAttr } from "./identity.js";
import { callRegisteredTool } from "./mcp-handler.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

export function forgetAvailable(flags: RuntimeFlags) {
  return (
    flags[HOSTED_AI_FLAG] &&
    flags[AI_TOOL_SEARCH_FLAG] &&
    flags[AI_GUARDED_AUTHORING_FLAG] &&
    flags[SYSTEM_ASKS_FLAG] &&
    flags["memory.enabled"]
  );
}
const denied: HostedAiToolOutcome = {
  ok: false,
  output: {
    error: "unavailable",
    message: "Check the current private note and its version in Memory.",
  },
};

export const needsVerification = async (env: Env, user: Member) =>
  (await confirmFor(env, [user.id], [{ action: "delete" }])) === "passkey";

// The turn may request a decision. It cannot consume one. The model never
// receives private review fields or a bearer link to an approval.
export async function proposeForget(
  ctx: HostedAiToolContext,
  args: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  try {
    const { fresh, flags } = await currentAuthor(ctx);
    if (
      !forgetAvailable(flags) ||
      !ctx.agent.hosted ||
      capOfCaller(ctx.caller) !== null ||
      capOfCaller(fresh.caller) !== null
    )
      return denied;
    const { id, expectedVersion, reason } = ForgetMemoryInputSchema.parse(args);
    // A free-form reason may contain the note itself. Keep it out of the card.
    if (reason !== undefined)
      return {
        ok: false,
        output: {
          error: "bad_request",
          message:
            "Use only id and expectedVersion to request a private review.",
        },
      };
    const note = await memoryForgetTarget(ctx.env, fresh.user, id);
    if (!note || note.version !== expectedVersion) return denied;
    const scope = note.project ?? "Personal memory";
    if (
      /[\p{Cc}\p{Cf}]|https?:\/\/|(?:Bearer\s+|-----BEGIN |[a-z0-9_-]{40,})/iu.test(
        `${note.title} ${scope}`,
      )
    )
      return denied;
    const row = memoryForgetBinding(fresh.user.id, {
      noteId: id,
      version: note.version,
      folderId: note.folderId,
      title: note.title,
      scope,
      epoch: fresh.sessionEpoch,
      passkey: await needsVerification(ctx.env, fresh.user),
    });
    const saved = await insertSystemAsks(ctx.env, [row]).run();
    if (!saved.meta.changes) return denied;
    ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
    return {
      ok: true,
      output: {
        status: "confirmation_required",
        message:
          "The owner can review this once in their private Inbox. No memory was removed.",
      },
    };
  } catch {
    return denied;
  }
}

// Invoked only by the winner of the interactive confirmation. The persisted
// receipt and the version predicate independently prevent a second execution.
export async function executeApprovedForget(
  env: Env,
  user: Member,
  row: SystemRow,
) {
  const p = payloadOf(row);
  const card = systemCard(row, user);
  if (
    p.source !== "forget" ||
    !card.ask.answer?.yes ||
    card.ask.answer.optionId !== "approve_once" ||
    card.memoryReview?.state !== "applying" ||
    row.expiresAt <= Date.now()
  )
    return "changed";
  const fresh = await mintHostedAiJobCaller(env, user.id);
  if (
    !fresh ||
    fresh.sessionEpoch !== p.epoch ||
    capOfCaller(fresh.caller) !== null
  )
    return "changed";
  const flags = await runtimeFlags(env, fresh.user, undefined, {
    allowStale: false,
  });
  if (
    !forgetAvailable(flags) ||
    (!p.passkey && (await needsVerification(env, fresh.user)))
  )
    return "changed";
  const target = await memoryForgetTarget(env, fresh.user, p.noteId);
  if (
    !target ||
    target.version !== p.version ||
    target.title !== p.title ||
    target.folderId !== p.folderId ||
    (target.project ?? "Personal memory") !== p.scope
  )
    return "changed";
  const { createMemoryServer } = await import("../mcp/memory-server.js");
  const server = createMemoryServer({
    env,
    user: fresh.user,
    caller: fresh.caller,
    agent: hostedAiAgentAttr(),
    flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    credential: {
      kind: "assistant_forget",
      userId: user.id,
      sessionEpoch: p.epoch,
      reviewId: row.id,
      noteId: p.noteId,
      version: p.version,
      title: p.title,
      folderId: p.folderId,
      payload: row.payloadJson,
    },
  });
  const receipt = (
    await callRegisteredTool(server, "forget_memory", {
      id: p.noteId,
      expectedVersion: p.version,
    })
  )?.structuredContent as { id?: unknown; deleted?: unknown } | undefined;
  return receipt?.id === p.noteId && receipt.deleted === true
    ? "completed"
    : "unknown";
}
