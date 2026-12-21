import type { AskChangeSchema } from "@oa/shared";
import type { z } from "zod";
import { billingCreateEntitlementSql } from "../billing/memory.js";
import type { SystemRow } from "../db/system-asks.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  ordinaryAssistantAsk,
  withdrawableAssistantAsk,
} from "../runtime/assistant-answer.js";
import { runtimeStub } from "../runtime/do.js";
import { sha256Hex } from "../util/crypto.js";
import { assistantPrivateRecordPage } from "./hosted-ai.js";
import { liveMemoryMemberGuard } from "./memory.js";
import { type PageProof, pageOf } from "./proof.js";

type Operation = z.infer<typeof AskChangeSchema>["operation"];
type Placement = {
  thread_id: string;
  comment_id: string;
  created_at: string;
  placed_agent: string | null;
  note: string | null;
};

// Support only a same-page binding on the owner's private page. Never
// follow a placement to another page or use a slot key as an Ask identity.
export async function reviewedAskTarget(
  env: Env,
  proof: PageProof<"comments.write">,
  operation: Operation,
  ids?: { threadId: string; commentId: string },
) {
  const page = pageOf(proof, "comments.write");
  if (
    proof.caller.kind !== "user" ||
    !proof.artifact.comments ||
    !(await assistantPrivateRecordPage(env, proof))
  )
    return;
  const owner = proof.caller.user.id;
  let placement: Placement | null = null;
  if (operation.name === "remove_ask_slot") {
    placement =
      await env.DB.prepare(`select thread_id,comment_id,created_at,placed_agent,note from artifact_ask_slots
     where artifact_id=? and home_artifact_id=? and slot_key=? and placed_by=?`)
        .bind(page, page, operation.key, owner)
        .first<Placement>();
    if (!placement) return;
    ids = { threadId: placement.thread_id, commentId: placement.comment_id };
  }
  if (!ids) return;
  const { threadId, commentId } = ids;
  const c = await runtimeStub(env, page).commentsAskRead(threadId, commentId);
  if (
    !c ||
    !("ask" in c) ||
    !c.ask ||
    c.author.origin === "copy" ||
    c.held?.length ||
    !(placement
      ? ordinaryAssistantAsk(c, owner)
      : withdrawableAssistantAsk(c, owner))
  )
    return;
  return {
    target: { threadId, commentId, question: c.ask.question, operation },
    postedAt: c.createdAt,
    placement,
    placementHash: placement
      ? await sha256Hex(
          JSON.stringify([
            placement.thread_id,
            placement.comment_id,
            placement.created_at,
            placement.placed_agent,
            placement.note,
          ]),
        )
      : null,
  };
}

// Bind the exact placement, access, live membership and decision in the
// delete itself. Reassigning even the same slot key must never redirect it.
export function reviewedPlacementGuard(
  env: Env,
  proof: PageProof<"comments.write">,
  row: SystemRow,
  slot: Placement,
  epoch: number,
) {
  const page = pageOf(proof, "comments.write");
  const a = proof.artifact;
  const plan = billingCreateEntitlementSql(env, true);
  const owner = row.actorId;
  const member = liveMemoryMemberGuard(env, owner, {
    sql: `exists (select 1 from users mu where mu.id=? and mu.session_epoch=?${plan.sql})`,
    params: [owner, epoch, ...plan.params],
  });
  const now = "cast(unixepoch('subsec') * 1000 as integer)";
  return {
    sql: ` and home_artifact_id=? and thread_id=? and comment_id=? and created_at=? and placed_by=? and placed_agent is ? and note is ?
   and exists(select 1 from artifacts where id=? and deleted_at is null and archived=0 and visibility='private' and owner_id=? and space_id=? and folder_id is null and attachment_only=0 and comments=1 and title=? and description is ? and current_version=? and capabilities=?)
   and not exists(select 1 from shares where artifact_id=?) and (${member.sql})
   and exists(select 1 from ask_effects ae where ae.id=? and ae.kind='assistant_ask_change'
     and ae.actor_id=? and ae.ask_artifact_id is null and ae.target_artifact_id=?
     and ae.payload_json=? and ae.status='committed' and ae.expires_at>${now} and ae.decided_at+120000>${now}
     and json_extract(ae.result_json,'$.optionId')='approve_once'
     and json_extract(ae.result_json,'$.result.state')='applying')`,
    params: [
      page,
      slot.thread_id,
      slot.comment_id,
      slot.created_at,
      owner,
      slot.placed_agent,
      slot.note,
      page,
      owner,
      owner,
      a.title,
      a.description,
      a.currentVersion,
      a.capabilities,
      page,
      ...member.params,
      row.id,
      owner,
      page,
      row.payloadJson,
    ],
  };
}

export async function withdrawReviewedAsk(
  env: Env,
  proof: PageProof<"comments.write">,
  id: string,
  input: Parameters<
    ReturnType<typeof runtimeStub>["commentsWithdrawAssistant"]
  >[0],
  expected: {
    createdAt: string;
    question: string;
    reviewedAt: number;
    expiresAt: number;
  },
) {
  if (
    pageOf(proof, "comments.write") !== id ||
    proof.caller.kind !== "user" ||
    proof.caller.user.id !== input.by.ref ||
    !proof.artifact.comments ||
    !(await assistantPrivateRecordPage(env, proof))
  )
    throw new ApiError("not_found", "Not found");
  return runtimeStub(env, id).commentsWithdrawAssistant(input, expected);
}
