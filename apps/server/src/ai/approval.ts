import type { Approval } from "../ai/assistant-agent.js";

import { canCtx } from "../auth/authz.js";
import { evalCan } from "../auth/dafny-policy/runtime.js";
import { ApiError } from "../http/errors.js";
import { authorizePage } from "../page-reads/index.js";
import { addReply } from "../services/comments.js";
import { commentAccessContext, type HostedAiToolContext } from "./tools.js";

export async function postConnectorApproval(
  ctx: HostedAiToolContext,
  approval: Approval,
) {
  const { env, artifactId, threadId, caller } = ctx;
  if (!artifactId || !threadId)
    throw new ApiError("forbidden", "A page thread is required.");
  const proof = await authorizePage(env, caller, artifactId, "comments.write");
  if (proof.artifact.comments !== 1)
    throw new ApiError("comments_off", "Comments are off for this page.");
  const moderator = evalCan(
    proof.level,
    "comments.moderate",
    canCtx(caller, proof.artifact),
  );
  const { viewer, who } = commentAccessContext(ctx, moderator);
  const { approveOnce, approveAndAllow, cancel } = approval.options;
  const confirmation = approval.confirmation;
  const reply = await addReply(
    env,
    artifactId,
    threadId,
    who,
    viewer,
    approval.once
      ? "Private request"
      : (confirmation?.message ?? "A connector write needs your approval."),
    {
      ask: {
        question:
          confirmation?.question ??
          (approval.once
            ? "Allow one connector write?"
            : "Allow this connector write?"),
        to: [{ key: "me" }],
        options: [
          {
            id: approveOnce,
            label: confirmation?.allowLabel ?? "Approve once",
          },
          ...(!approval.once && !confirmation && approveAndAllow
            ? [
                {
                  id: approveAndAllow,
                  label: "Approve and allow future writes",
                },
              ]
            : []),
          { id: cancel, label: confirmation?.denyLabel ?? "Cancel" },
        ],
      },
    },
    {
      moderator,
      irreversible: true,
      connectorApproval: approval,
      after: { version: proof.artifact.currentVersion, ctx: ctx.exec },
    },
  );
  ctx.effects.postedComments.push({
    artifactId,
    threadId,
    commentId: reply.id,
  });
}
