import {
  type Comment,
  EditCommentInputSchema,
  HOSTED_AI_IDENTITY_ID,
} from "@oa/shared";
import { capOfCaller } from "../auth/authz.js";
import { mentionTokens } from "../services/person-handles.js";
import type { HostedAiToolContext } from "./tools.js";

// A full list_comments result is the only source of the compare-and-set
// value. No text from the model or the triggering notification can mint it.
type Read = Pick<Comment, "body" | "editedAt" | "createdAt"> & {
  epoch: number;
  owner: string;
  id: string;
  threadId: string;
};
const reads = new WeakMap<HostedAiToolContext, Map<string, Read>>();

export function rememberComments(
  ctx: HostedAiToolContext,
  id: string,
  epoch: number,
  threads: unknown,
) {
  if (!ctx.threadId || id !== ctx.artifactId || !Array.isArray(threads)) return;
  for (const thread of threads) {
    if (
      thread.id !== ctx.threadId ||
      thread.truncated ||
      !Array.isArray(thread.comments)
    )
      continue;
    const saved = reads.get(ctx) ?? new Map<string, Read>();
    for (const c of thread.comments as Comment[]) {
      saved.delete(c.id);
      if (
        !c.author?.hosted ||
        !c.author.me ||
        !c.can?.edit ||
        c.ask ||
        c.privateRequest ||
        c.mentions?.length ||
        c.people?.length ||
        c.connectorPrompt ||
        c.connectorTrace
      )
        continue;
      saved.set(c.id, {
        id,
        threadId: thread.id,
        owner: ctx.user.id,
        epoch,
        body: c.body,
        editedAt: c.editedAt,
        createdAt: c.createdAt,
      });
    }
    reads.set(ctx, saved);
  }
}

export function claimCommentEdit(
  ctx: HostedAiToolContext,
  epoch: number,
  args: unknown,
) {
  const input = EditCommentInputSchema.parse(args);
  const saved = reads.get(ctx);
  const r = saved?.get(input.commentId);
  if (
    !r ||
    r.owner !== ctx.user.id ||
    epoch !== r.epoch ||
    capOfCaller(ctx.caller) !== null ||
    ctx.agent.identity?.identityId !== HOSTED_AI_IDENTITY_ID ||
    input.id !== r.id ||
    input.threadId !== r.threadId ||
    r.id !== ctx.artifactId ||
    r.threadId !== ctx.threadId ||
    input.body.trim() === r.body ||
    mentionTokens(input.body).length
  )
    return;
  saved?.delete(input.commentId);
  return { body: r.body, createdAt: r.createdAt, editedAt: r.editedAt };
}
