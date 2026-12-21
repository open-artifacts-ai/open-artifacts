import { billingCreateEntitlementSql } from "../billing/memory.js";
import type { Env } from "../env.js";
import { liveMemoryMemberGuard } from "./memory.js";
import { type PageProof, pageOf } from "./proof.js";

// The request is frozen in the same transaction that checks the consumed
// approval. The page Ask uses preallocated IDs and is posted only afterwards.
export function signatureCommitGuard(
  env: Env,
  proof: PageProof<"publish">,
  epoch: number,
  decisionId: string,
  payloadJson: string,
  create: boolean,
) {
  const id = pageOf(proof, "publish");
  if (proof.sealed || proof.caller.kind !== "user")
    throw new Error("Missing signing owner");
  const owner = proof.caller.user.id;
  const plan = billingCreateEntitlementSql(env, true);
  const member = liveMemoryMemberGuard(env, owner, {
    sql: `exists(select 1 from users mu where mu.id=? and mu.session_epoch=?${plan.sql})`,
    params: [owner, epoch, ...plan.params],
  });
  const now = "cast(unixepoch('subsec')*1000 as integer)";
  return {
    sql: `exists(select 1 from artifacts where id=? and owner_id=? and space_id=? and visibility='private' and deleted_at is null and archived=0 and folder_id is null and attachment_only=0 and title=? and current_version=? ${create ? "and comments=1" : ""})
 and not exists(select 1 from shares where artifact_id=?)
 and (${member.sql})
 and exists(select 1 from ask_effects ae where ae.id=? and ae.ask_ref='system:'||ae.id and ae.kind='assistant_signature'
    and ae.actor_id=? and ae.ask_artifact_id is null and ae.target_artifact_id=? and ae.payload_json=?
    and ae.status='committed' and ae.expires_at>${now} and ae.decided_at+120000>${now}
    and ae.require_unedited=1 and ae.cancel_option_id='cancel' and ae.confirm_option_id='approve_once' and json_extract(ae.result_json,'$.optionId')='approve_once'
    and json_extract(ae.result_json,'$.result.state')='applying')`,
    params: [
      id,
      owner,
      owner,
      proof.artifact.title,
      proof.artifact.currentVersion,
      id,
      ...member.params,
      decisionId,
      owner,
      id,
      payloadJson,
    ],
  };
}
