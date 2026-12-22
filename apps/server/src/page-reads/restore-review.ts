import { billingCreateEntitlementSql } from "../billing/memory.js";
import { systemRows } from "../db/system-asks.js";
import type { Env } from "../env.js";
import { canonicalDesignJson } from "../services/design-components.js";
import { payloadOf, systemCard } from "../services/system-ask-bindings.js";
import { sha256Hex } from "../util/crypto.js";
import { assistantRestoreTarget } from "./hosted-ai.js";
import { liveMemoryMemberGuard } from "./memory.js";
import { type PageProof, pageOf } from "./proof.js";

// The only credential accepted here is a server-owned, already consumed
// Inbox decision. This helper is shared by the two version writers.
export async function approvedRestore(
  env: Env,
  proof: PageProof<"restore" | "publish">,
  source: number,
  reviewId: string,
  requestId?: string,
) {
  const id = pageOf(proof, proof.action);
  if (proof.caller.kind !== "user" || !assistantRestoreTarget(proof)) return;
  const { user } = proof.caller;
  const row = (await systemRows(env, user.id, [reviewId])).get(reviewId);
  if (!row) return;
  const p = payloadOf(row);
  const card = systemCard(row, user);
  if (
    (p.source !== "restore" && p.source !== "undo") ||
    p.pageId !== id ||
    p.descriptionHash !==
      (await sha256Hex(JSON.stringify(proof.artifact.description))) ||
    proof.artifact.currentVersion !== p.currentVersion ||
    proof.artifact.title !== p.title ||
    !card.ask.answer?.yes ||
    card.ask.answer.optionId !== "approve_once" ||
    (card.restoreReview ?? card.undoReview)?.state !== "applying" ||
    row.expiresAt <= Date.now()
  )
    return;

  if (p.source === "undo") {
    if (
      proof.action !== "publish" ||
      requestId !== p.requestId ||
      source !== p.changeVersion
    )
      return;
    const { previewLabelUndo } = await import("../ai/design-undo.js");
    const fresh = await previewLabelUndo(env, proof.caller, {
      requestId,
      id,
      version: source,
    }).catch(() => null);
    if (
      !fresh ||
      fresh.currentVersion !== p.currentVersion ||
      canonicalDesignJson(fresh.fields) !== canonicalDesignJson(p.fields)
    )
      return;
  } else if (
    proof.action !== "restore" ||
    requestId !== undefined ||
    source !== p.sourceVersion ||
    source >= p.currentVersion
  )
    return;
  const { canReviewRestore, verifyRestore } = await import("../ai/restore.js");
  if (
    !(await canReviewRestore(env, user, p)) ||
    (!p.passkey && (await verifyRestore(env, user)))
  )
    return;
  const plan = billingCreateEntitlementSql(env, true);
  const member = liveMemoryMemberGuard(env, user.id, {
    sql: `exists (select 1 from users mu where mu.id=? and mu.session_epoch=?${plan.sql})`,
    params: [user.id, p.epoch, ...plan.params],
  });
  const now = "cast(unixepoch('subsec') * 1000 as integer)";
  // One update checks the owner and live plan, immutable source, decision
  // deadline and exact payload. Neither a share nor a move can race the CAS.
  const guard: [string, unknown[]] = [
    ` and owner_id=? and space_id=? and folder_id is null and attachment_only=0
       and visibility='private' and archived=0 and native_design=? and doc=0 and slides=0
       and capabilities=? and format=? and current_version=? and title=? and description is ?
       and not exists(select 1 from shares where artifact_id=?)
       ${p.source === "restore" ? "and exists(select 1 from versions where artifact_id=? and version=? and created_at=?)" : ""}
       and (${member.sql})
       and exists(select 1 from ask_effects ae where ae.id=? and ae.kind=?
         and ae.actor_id=? and ae.ask_artifact_id is null and ae.target_artifact_id=?
         and ae.payload_json=? and ae.status='committed' and ae.expires_at>${now} and ae.decided_at+120000>${now}
         and json_extract(ae.result_json,'$.optionId')='approve_once'
         and json_extract(ae.result_json,'$.result.state')='applying')`,
    [
      user.id,
      user.id,
      p.source === "undo" ? 1 : 0,
      proof.artifact.capabilities,
      proof.artifact.format,
      p.currentVersion,
      p.title,
      proof.artifact.description,
      id,
      ...(p.source === "restore" ? [id, source, Date.parse(p.sourceAt)] : []),
      ...member.params,
      row.id,
      row.kind,
      user.id,
      id,
      row.payloadJson,
    ],
  ];
  return {
    version: p.currentVersion,
    title: p.title,
    description: proof.artifact.description,
    guard,
  };
}
