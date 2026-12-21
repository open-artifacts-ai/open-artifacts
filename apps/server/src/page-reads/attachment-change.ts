import { ATTACHMENT_LABEL_MAX, IdSchema, newId } from "@oa/shared";
import { z } from "zod";
import { billingCreateEntitlementSql } from "../billing/memory.js";
import type { Env } from "../env.js";
import { MAX_ATTACHMENTS_PER_PAGE } from "./attachments.js";
import { assistantPrivateRecordPage } from "./hosted-ai.js";
import { liveMemoryMemberGuard } from "./memory.js";
import { type PageProof, pageOf } from "./proof.js";

// An absent link and an existing link without a label are different states.
const label = z
  .string()
  .min(1)
  .max(ATTACHMENT_LABEL_MAX)
  .refine((s) => s.trim() === s)
  .nullable();
const link = z.strictObject({
  id: IdSchema,
  position: z.int().nonnegative(),
  createdAt: z.iso.datetime(),
  label,
});
const page = z.strictObject({
  id: IdSchema,
  title: z.string().min(1).max(500),
  version: z.int().positive(),
});
export const attachmentTarget = z
  .strictObject({
    parent: page,
    child: page,
    before: link.nullable(),
    after: z.strictObject({ label }).nullable(),
  })
  .refine(
    (t) =>
      t.parent.id !== t.child.id &&
      (t.before ? t.after?.label !== t.before.label : !!t.after),
  );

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
    child.caller.kind !== "user" ||
    parent.caller.user.id !== child.caller.user.id
  )
    return;
  for (const proof of [parent, child]) {
    if (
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
  const before = row
    ? link.parse({
        id: row.id,
        position: row.position,
        createdAt: row.createdAt,
        label: row.label,
      })
    : null;
  return { parent: identity(parent), child: identity(child), before };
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
    child.caller.kind !== "user" ||
    parent.sealed ||
    child.sealed
  )
    return false;
  const owner = parent.caller.user.id;
  const { target, epoch } = z
    .object({
      source: z.literal("attachment"),
      pageId: z.literal(pid),
      target: attachmentTarget,
      epoch: z.int().nonnegative(),
    })
    .parse(JSON.parse(payloadJson));
  if (
    child.caller.user.id !== owner ||
    target.parent.id !== pid ||
    target.child.id !== cid
  )
    return false;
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
    and ae.confirm_option_id='approve_once' and json_extract(ae.result_json,'$.optionId')='approve_once'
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
