import { HOSTED_AI_IDENTITY_ID } from "@oa/shared";
import {
  hostedAiParticipantKey,
  isHostedAiAgentKey,
  isHostedAiIdentity,
  isHostedAiParticipantKey,
} from "../ai/identity.js";
import { isTyped } from "../services/comment-provenance.js";
import {
  getThread,
  participantsOf,
  type StoredComment,
} from "./comments-store.js";

export type AnswerTask = {
  threadId: string;
  requestId: string;
  userId: string;
  commentId: string;
  model: string;
  expiresAt: number;
  tokensLeft: number;
  microUsdLeft: number;
  /**
   * #6109: Server-seeded prompt for an onboarding starter Ask thread (which
   * starts directly with the personalized Assistant's Ask card without a
   * preceding human comment). Only written by server-side onboarding starter
   * creation; never client-supplied.
   */
  starterPrompt?: string;
};

export function ordinaryAssistantAsk(c: StoredComment, owner: string) {
  const ask = c.ask;
  return !!(
    ask &&
    !c.deleted &&
    !c.editedAt &&
    !ask.closed &&
    !ask.shape &&
    !ask.confirm &&
    !ask.irreversible &&
    !ask.connectorApproval &&
    !ask.memoryProposal &&
    !ask.replacedBy &&
    !ask.withdrawn &&
    !ask.handoffs?.length &&
    (!ask.decider || ask.decider === owner) &&
    !ask.options.some((o) => o.action) &&
    c.author.kind === "user" &&
    c.author.ref === owner &&
    c.author.agent?.hosted === true &&
    c.author.agent.identity?.identityId === HOSTED_AI_IDENTITY_ID
  );
}

// A withdrawal only applies to the original, untouched owner-only question.
// This predicate is also checked inside the synchronous write transaction.
export function withdrawableAssistantAsk(
  c: StoredComment | null,
  owner: string,
) {
  const ask = c?.ask;
  return !!(
    c &&
    ask &&
    ordinaryAssistantAsk(c, owner) &&
    c.author.origin !== "copy" &&
    !c.held?.length &&
    !c.people?.length &&
    !c.mentions?.length &&
    !ask.notify?.length &&
    !ask.answer &&
    !ask.history?.length &&
    !ask.replaces &&
    ask.to.length === 1 &&
    ask.to[0]?.kind === "user" &&
    ask.to[0].key === owner
  );
}

export function answerContext(sql: SqlStorage, task: AnswerTask) {
  const t = getThread(sql, task.threadId);
  if (t?.status !== "open") return null;
  const i = t.comments.findIndex((c) => c.id === task.commentId);
  const c = t.comments[i];
  if (
    !c ||
    !ordinaryAssistantAsk(c, task.userId) ||
    c.author.agent?.model !== task.model
  )
    return null;
  const participants = participantsOf(sql, [t.id]).get(t.id) ?? [];
  const userHosted = participants.filter(
    (p) =>
      p.owner === task.userId &&
      (isHostedAiParticipantKey(p.key) || isHostedAiIdentity(p.identity)),
  );
  let active: boolean;
  if (userHosted.length > 0) {
    const scopedKey = hostedAiParticipantKey(task.userId);
    const authoritative =
      userHosted.find((p) => p.key === scopedKey) ??
      userHosted.find((p) => isHostedAiAgentKey(p.key));
    active = authoritative
      ? !authoritative.removed
      : userHosted.some((p) => !p.removed);
  } else {
    // Backward compatibility for an in-flight pre-#5586 Ask where another member
    // created the single shared legacy canonical `"hosted:assistant"` row.
    // Never match another user's per-user `"hosted:assistant:<other>"` row.
    const legacyCanonical = participants.find((p) => isHostedAiAgentKey(p.key));
    active = !!legacyCanonical && !legacyCanonical.removed;
  }
  if (!active) return null;
  const starterPrompt =
    typeof task.starterPrompt === "string" ? task.starterPrompt.trim() : "";
  let requestId = "";
  let promptText = "";
  if (starterPrompt) {
    if (task.requestId) return null;
    requestId = "";
    promptText = starterPrompt;
  } else {
    const prompt = t.comments
      .slice(0, i)
      .reverse()
      .find(
        (p) =>
          (!task.requestId || p.id === task.requestId) &&
          !p.deleted &&
          isTyped(p.author) &&
          p.author.ref === task.userId &&
          !p.author.ownWordsMirror,
      );
    if (!prompt || prompt.editedAt || !prompt.body.trim()) return null;
    requestId = prompt.id;
    promptText = prompt.body;
  }
  const ask = c.ask;
  if (!ask) return null;
  const answer = ask.answer;
  if (!answer)
    return {
      requestId,
      prompt: promptText,
      question: ask.question,
      answer: null,
    };
  if (
    answer.notificationApproval ||
    !isTyped(answer.by) ||
    answer.by.ref !== task.userId ||
    answer.startedFromOptionId ||
    (ask.history?.filter((p) => p.decision).length ?? 0) > 1
  )
    return null;
  const choice =
    answer.ownWords ?? ask.options.find((o) => o.id === answer.optionId)?.label;
  if (!choice) return null;
  return {
    requestId,
    prompt: promptText,
    question: ask.question,
    answer: { at: answer.at, choice, optionId: answer.optionId },
  };
}
