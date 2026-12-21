import {
  type AddCommentInput,
  type Comment,
  HOSTED_AI_AGENT_NAME,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { canCtx, capOfCaller } from "../auth/authz.js";
import { can, capsReads } from "../auth/policy.js";
import { ApiError } from "../http/errors.js";
import { authorizePage, mintHostedAiJobCaller } from "../page-reads/index.js";
import { busOn } from "../services/bus.js";
import { viewerRosterAgents } from "../services/comment-agents.js";
import { listThread } from "../services/comments.js";
import { mentionedHandles } from "../services/person-handles.js";
import { isHostedAiEnabled } from "./identity.js";
import type { HostedAiToolContext } from "./tools.js";

// A target must come from the current typed request. A tag in a quoted
// comment, a model-generated body, a page or an earlier request never counts.
function requestedName(prompt: string) {
  const match =
    /^\s*(?:@assistant[,:]?\s+)?(?:please\s+)?(?:mention|tag|notify)\s+@([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)(?=$|[\s,:!]|\.$)/i.exec(
      prompt,
    );
  const name = match?.[1]?.toLowerCase();
  return name && name !== HOSTED_AI_AGENT_NAME.replace(/^@/, "").toLowerCase()
    ? name
    : undefined;
}

// The comment projection canonicalizes the Assistant mention's display case.
// Match only that prefix case-insensitively. Keep the requested action, target
// and any additional instructions bound to the exact original wording.
function canonicalTrigger(text: string) {
  return text.trim().replace(/^@assistant(?=[,:]?\s)/i, "@Assistant");
}

type MentionRequest = { triggerId: string; prompt: string };
export async function resolveRequestedMention(
  ctx: HostedAiToolContext,
  request: MentionRequest,
) {
  const { env, artifactId, threadId, user, caller } = ctx;
  const name = requestedName(request.prompt);
  if (
    !name ||
    !artifactId ||
    !threadId ||
    !busOn(env) ||
    !canConnect(user) ||
    capsReads(capOfCaller(caller))
  )
    return;
  const fresh = await mintHostedAiJobCaller(env, user.id);
  if (
    !fresh ||
    !canConnect(fresh.user) ||
    !(await isHostedAiEnabled(env, fresh.user, ctx.exec))
  )
    return;
  for (const viewer of [caller, fresh.caller]) {
    const proof = await authorizePage(
      env,
      viewer,
      artifactId,
      "comments.write",
    );
    if (
      proof.sealed ||
      proof.artifact.comments !== 1 ||
      !can(proof.level, "comments.moderate", canCtx(viewer, proof.artifact))
    )
      return;
  }
  const list = await listThread(
    env,
    artifactId,
    { userId: user.id, short: null, agent: ctx.agent, caller, moderator: true },
    threadId,
    undefined,
    { skipBus: true, commentIds: new Set([request.triggerId]) },
  );
  const thread = list.threads[0];
  const trigger = thread?.comments.find((c) => c.id === request.triggerId);
  if (
    thread?.status !== "open" ||
    !trigger?.typed ||
    trigger.editedAt ||
    trigger.author.kind !== "user" ||
    trigger.author.id !== user.id ||
    canonicalTrigger(trigger.body) !== canonicalTrigger(request.prompt)
  )
    return;
  // A matching human handle or multiple namespaces require a direct user choice.
  if (Object.keys(await mentionedHandles(env, [name], artifactId)).length)
    return;
  const matches = (await viewerRosterAgents(env, artifactId, user.id)).filter(
    (a) =>
      a.online &&
      a.userId === user.id &&
      a.name.toLowerCase() === name &&
      !a.hosted,
  );
  const target = matches[0];
  if (matches.length !== 1 || !target) return;
  if (
    [...(trigger.mentions ?? []), ...(trigger.notified ?? [])].some(
      (m) => m.key === target.key || m.name.toLowerCase() === name,
    )
  )
    return;
  return { key: target.key, request, used: false };
}

export function mentionReceipt(comment: Comment) {
  return {
    mentions: (comment.mentions ?? []).map(({ key, delivery }) => ({
      key,
      delivery: delivery ?? "unknown",
    })),
  };
}

export async function claimRequestedMention(
  ctx: HostedAiToolContext,
  input: AddCommentInput,
) {
  if (input.mentions) {
    const target = ctx.mention;
    if (
      !target ||
      target.used ||
      input.mentions.length !== 1 ||
      input.id !== ctx.artifactId ||
      !input.threadId ||
      input.threadId !== ctx.threadId ||
      input.ask ||
      input.anchor ||
      input.mentions[0]?.key !== target.key ||
      ctx.effects.postedComments.length
    )
      throw new ApiError(
        "forbidden",
        "Mention only the requested agent once in the current thread.",
      );
    // An ambiguous write failure must not result in a second notification.
    target.used = true;
    if (
      (await resolveRequestedMention(ctx, target.request))?.key !== target.key
    )
      throw new ApiError(
        "forbidden",
        "The requested agent is no longer available for this mention.",
      );
  }
}
