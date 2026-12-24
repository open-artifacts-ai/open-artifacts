import { ESIGNING_FLAG, isId, type Member, newId } from "@oa/shared";
import { authorize, callerOf } from "../auth/authz.js";
import { KEEP_UNSENT, SEND_PREFIX } from "../db/ask-effects.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import type { RequestCaller } from "../page-reads/index.js";
import type { AgentAttr } from "../services/agent-usage.js";
import {
  addThread,
  type CommentWho,
  withdrawAsk,
} from "../services/comments.js";
import { checkInviteEligibility, dispatchInvites } from "./delivery.js";
import { confirmationBody } from "./parties.js";
import {
  type CreateSignatureRequestInput,
  createSignatureRequest,
  readSignatureRequest,
  type SigningReview,
} from "./service.js";

export async function createAgentSignatureRequest(
  env: Env,
  user: Member,
  artifactId: string,
  input: CreateSignatureRequestInput,
  agent: AgentAttr | null,
  caller: RequestCaller,
  review?: SigningReview & { beforePost(): Promise<void> },
) {
  if (Boolean(agent?.hosted) !== Boolean(review))
    throw new ApiError("not_found", "Not found");
  if (
    (
      await runtimeFlags(
        env,
        user,
        undefined,
        review ? { allowStale: false } : undefined,
      )
    )[ESIGNING_FLAG] !== true
  )
    throw new ApiError("not_found", "E-signing is disabled.");
  const { artifact } = await authorize(env, caller, artifactId, "publish");
  await authorize(env, caller, artifactId, "comments.moderate");
  if (artifact.comments !== 1)
    throw new ApiError(
      "comments_off",
      "Enable comments to create a signing confirmation card.",
    );
  const body = confirmationBody(input.parties);
  const who: CommentWho = { kind: "user", id: user.id, agent };
  const viewer = { userId: user.id, short: null, agent, caller };
  const post = async (
    {
      requestId,
      version,
      contentHash,
    }: { requestId: string; version: number; contentHash: string },
    preallocatedIds?: { threadId: string; commentId: string },
  ) => {
    const thread = await addThread(
      env,
      artifact,
      who,
      viewer,
      {
        body,
        anchor: { kind: "note" },
        notifyPageAgent: false,
        ask: {
          question: `Send signing invitations for version ${version} (SHA-256 ${contentHash}) to the recipients listed here?`,
          options: [
            { id: SEND_PREFIX + requestId, label: "Send invitations" },
            { id: KEEP_UNSENT, label: "Keep unsent" },
          ],
          to: [{ key: user.id }],
        },
      },
      {
        preallocatedIds,
        irreversible: true,
        moderator: true,
        // A hosted proposal already has a private Inbox receipt. Keep the
        // new page Ask indexed without emailing a copy of the signer list.
        after: review ? undefined : { version: artifact.currentVersion },
      },
    );
    const first = thread.comments[0];
    if (!first?.ask) throw new Error("Missing signature confirmation card");
    return { threadId: thread.id, commentId: first.id };
  };
  const reserved = review
    ? { threadId: newId(), commentId: newId() }
    : undefined;
  let card: { threadId: string; commentId: string } | undefined;
  try {
    const request = await createSignatureRequest(
      env,
      user,
      artifactId,
      input,
      async (binding) => {
        card = reserved ?? (await post(binding));
        return card;
      },
      review,
    );
    // For Assistant, freeze the reviewed bytes and bind the invitation
    // decision atomically before posting any recipients to the page.
    if (review && reserved) {
      await review.beforePost();
      const posted = await post(
        {
          requestId: request.id,
          version: request.version,
          contentHash: request.contentHash,
        },
        reserved,
      );
      if (
        posted.threadId !== reserved.threadId ||
        posted.commentId !== reserved.commentId
      )
        throw new Error("Missing signing confirmation");
    }
    if (!card) throw new Error("Missing signature confirmation card");
    return { request, ...card };
  } catch (error) {
    // The card lives in the artifact DO. If the D1 transaction failed,
    // retire it without undoing a successfully committed request after a read failure.
    if (card && !reserved) {
      try {
        const bound = await env.DB.prepare(
          "SELECT 1 FROM signature_events WHERE id = ? AND event_type = 'request.confirmation_requested'",
        )
          .bind(card.commentId)
          .first();
        if (!bound)
          await withdrawAsk(
            env,
            artifactId,
            card.threadId,
            card.commentId,
            who,
            viewer,
          );
      } catch (cleanupError) {
        logWarn("signing_ask_retirement_failed", cleanupError, { artifactId });
      }
    }
    throw error;
  }
}

// Only server-created bindings can authorize delivery. The option text and the
// comment author alone can both be imitated by ordinary MCP comment tools.
export async function signingInviteDecision(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
  pick: string | { ownWords: string },
  user: Member | null | undefined,
  interactive: boolean,
) {
  if (typeof pick !== "string" || !pick.startsWith(SEND_PREFIX)) return;
  const requestId = pick.slice(SEND_PREFIX.length);
  if (!isId(requestId)) return;
  if (
    (
      await runtimeFlags(env, flagUserOf(callerOf(user)), undefined, {
        only: [ESIGNING_FLAG],
      })
    )[ESIGNING_FLAG] !== true
  )
    throw new ApiError("not_found", "Not found");
  const row = await env.DB.prepare(
    `SELECT r.owner_id, r.status FROM signature_events e JOIN signature_requests r ON r.id = e.request_id
     WHERE e.id = ? AND e.event_type = 'request.confirmation_requested'
       AND json_extract(e.metadata_json, '$.threadId') = ?
       AND r.artifact_id = ? AND r.id = ?`,
  )
    .bind(commentId, threadId, artifactId, requestId)
    .first<{ owner_id: string; status: string }>();
  if (!row)
    throw new ApiError(
      "conflict",
      "This card has no matching signature request. Refresh the request before confirming.",
    );
  if (!interactive || !user || row.owner_id !== user.id)
    throw new ApiError(
      "human_session_required",
      "Only the requesting person's interactive session can confirm these invitations.",
    );
  if (row.status !== "pending")
    throw new ApiError(
      "conflict",
      "This signature request is no longer pending.",
    );
  await authorize(env, callerOf(user), artifactId, "publish");
  await checkInviteEligibility(env, user);
  return async () => {
    const request = await readSignatureRequest(
      env,
      callerOf(user),
      artifactId,
      requestId,
    );
    if (request.status !== "pending")
      throw new ApiError(
        "conflict",
        "This signature request is no longer pending.",
      );
    await env.DB.prepare(
      `INSERT INTO signature_events (id, request_id, event_type, actor_id, actor_kind, created_at)
       SELECT ?, id, 'request.confirmed', ?, 'user', ? FROM signature_requests WHERE id = ? AND status = 'pending'
       AND NOT EXISTS (SELECT 1 FROM signature_events WHERE request_id = ? AND event_type = 'request.confirmed')`,
    )
      .bind(newId(), user.id, Date.now(), requestId, requestId)
      .run();
    return dispatchInvites(env, request, user);
  };
}
