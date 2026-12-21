import { newId } from "@oa/shared";
import { z } from "zod";
import { attachmentTarget } from "../ai/attachment-target.js";
import { capOfCaller } from "../auth/authz.js";
import { billingCreateEntitlementSql } from "../billing/memory.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { isOutsideUser } from "../services/mention-guards.js";
import { MAX_ATTACHMENTS_PER_PAGE } from "./attachments.js";
import { assistantPrivateRecordPage } from "./hosted-ai.js";
import { liveMemoryMemberGuard } from "./memory.js";
import { type PageProof, pageOf } from "./proof.js";

async function eligible(env: Env, parent: Parent, child: Child) {
  if (
    parent.caller.kind !== "user" ||
    child.caller.kind !== "user" ||
    parent.caller.user.id !== child.caller.user.id ||
    capOfCaller(parent.caller) !== null ||
    capOfCaller(child.caller) !== null ||
    isOutsideUser(env, parent.caller.user)
  )
    return false;
  const flags = await runtimeFlags(env, parent.caller.user, undefined, {
    allowStale: false,
  });
  return (
    flags["artifacts.attachments"] &&
    flags["agents.hosted_ai"] &&
    flags["ai.tool_search"] &&
    flags["ai.guarded_authoring"] &&
    flags["ai.workspace_reads"] &&
    flags["asks.system"]
  );
}
const link = attachmentTarget.shape.before.unwrap();
type Parent = PageProof<"publish">;
type Child = PageProof<"view">;

function identity(proof: Parent | Child) {
  return {
    id: proof.artifact.id,
    title: proof.artifact.title,
    version: proof.artifact.currentVersion,
  };
}

export async function reviewedAttachment(
  env: Env,
  parent: Parent,
  child: Child,
) {
  const pid = pageOf(parent, "publish");
  const cid = pageOf(child, "view");
  if (
    pid === cid ||
    parent.caller.kind !== "user" ||
    !(await eligible(env, parent, child))
  )
    return;
  for (const proof of [parent, child]) {
    if (
      proof.artifact.currentVersion < 1 ||
      proof.artifact.folderId !== null ||
      proof.artifact.archived !== 0 ||
      !(await assistantPrivateRecordPage(env, proof))
    )
      return;
  }
  const row =
    await env.DB.prepare(`select id, position, created_at as createdAt, label, attached_by as actor
   from artifact_attachments where parent_artifact_id=? and attached_artifact_id=?`)
      .bind(pid, cid)
      .first<z.infer<typeof link> & { actor: string | null }>();
  if (row && row.actor !== parent.caller.user.id) return;
  const parsed = row
    ? link.safeParse({
        id: row.id,
        position: row.position,
        createdAt: row.createdAt,
        label: row.label,
      })
    : null;
  if (parsed && !parsed.success) return;
  return {
    parent: identity(parent),
    child: identity(child),
    before: parsed?.data ?? null,
  };
}

// beginPrivateEffect consumes the owner's decision before dispatch. Bind the
// exact reviewed pair and link at commit. A failed insert must never turn
// into an update, even if a different client linked these pages meanwhile.
export async function applyReviewedAttachment(
  env: Env,
  parent: Parent,
  child: Child,
  decisionId: string,
  payloadJson: string,
) {
  const pid = pageOf(parent, "publish");
  const cid = pageOf(child, "view");
  if (
    parent.caller.kind !== "user" ||
    !(await eligible(env, parent, child)) ||
    parent.sealed ||
    child.sealed
  )
    return false;
  const owner = parent.caller.user.id;
  let raw: unknown;
  try {
    raw = JSON.parse(payloadJson);
  } catch {
    return false;
  }
  const parsed = z
    .object({
      source: z.literal("attachment"),
      pageId: z.literal(pid),
      target: attachmentTarget,
      epoch: z.int().nonnegative(),
    })
    .safeParse(raw);
  if (!parsed.success) return false;
  const { target, epoch } = parsed.data;
  if (target.parent.id !== pid || target.child.id !== cid) return false;
  const plan = billingCreateEntitlementSql(env, true);
  const member = liveMemoryMemberGuard(env, owner, {
    sql: `exists(select 1 from users mu where mu.id=? and mu.session_epoch=?${plan.sql})`,
    params: [owner, epoch, ...plan.params],
  });
  const privatePage = `exists(select 1 from artifacts where id=? and owner_id=? and space_id=? and visibility='private' and deleted_at is null and archived=0 and folder_id is null and attachment_only=0 and title=? and current_version=?)
    and not exists(select 1 from shares where artifact_id=?)`;
  const now = "cast(unixepoch('subsec')*1000 as integer)";
  const guard = `${privatePage} and ${privatePage} and (${member.sql})
    and exists(select 1 from ask_effects ae where ae.id=? and ae.ask_ref='system:'||ae.id and ae.kind='assistant_attachment'
    and ae.actor_id=? and ae.ask_artifact_id is null and ae.target_artifact_id=? and ae.payload_json=?
    and ae.status='committed' and ae.expires_at>${now} and ae.decided_at+120000>${now}
    and ae.require_unedited=1 and ae.cancel_option_id='cancel' and ae.confirm_option_id='approve_once' and json_extract(ae.result_json,'$.optionId')='approve_once'
    and json_extract(ae.result_json,'$.result.state')='applying')`;
  const args = [
    ...[target.parent, target.child].flatMap((a) => [
      a.id,
      owner,
      owner,
      a.title,
      a.version,
      a.id,
    ]),
    ...member.params,
    decisionId,
    owner,
    pid,
    payloadJson,
  ];
  const { before, after } = target;
  if (!before) {
    if (!after) return false;
    const saved = await env.DB.prepare(`insert into artifact_attachments
      (id,parent_artifact_id,attached_artifact_id,label,position,attached_by,created_at)
      select ?,?,?,?,coalesce((select max(position)+1 from artifact_attachments where parent_artifact_id=?),0),?,?
      where (select count(*) from artifact_attachments where parent_artifact_id=?)<? and ${guard}
      on conflict(parent_artifact_id,attached_artifact_id) do nothing`)
      .bind(
        newId(),
        pid,
        cid,
        after.label,
        pid,
        owner,
        new Date().toISOString(),
        pid,
        MAX_ATTACHMENTS_PER_PAGE,
        ...args,
      )
      .run();
    return saved.meta.changes === 1;
  }
  const change = after
    ? "update artifact_attachments set label=?"
    : "delete from artifact_attachments";
  const saved =
    await env.DB.prepare(`${change} where id=? and parent_artifact_id=? and attached_artifact_id=?
    and position=? and attached_by=? and created_at=? and label is ? and ${guard}`)
      .bind(
        ...(after ? [after.label] : []),
        before.id,
        pid,
        cid,
        before.position,
        owner,
        before.createdAt,
        before.label,
        ...args,
      )
      .run();
  return saved.meta.changes === 1;
}
