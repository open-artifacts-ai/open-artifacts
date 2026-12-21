import { IdSchema, LIMITS } from "@oa/shared";
import { z } from "zod";
import {
  type TrashOperation,
  type TrashTarget,
  trashTarget,
} from "../ai/trash-target.js";
import { canConnect } from "../auth/agents.js";
import { capOfCaller } from "../auth/authz.js";
import { billingCreateEntitlementSql } from "../billing/memory.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { isPreviewStaleError, previewStale } from "./confirm-effect.js";
import { folderLevel } from "./folders.js";
import { mintHostedAiJobCaller } from "./hosted-ai.js";
import { liveMemoryMemberGuard } from "./memory.js";
import { authorizePage } from "./proof.js";

// Keep the snapshot check in SQL so the same test can guard the writer's
// transaction. Folder trash is recursive, even a trashed child is out of scope.
function matches(owner: string, t: TrashTarget) {
  const now = "cast(unixepoch('subsec')*1000 as integer)";
  const cutoff = `${now}-${LIMITS.softDeleteDays * 86400000}`;
  if (t.kind === "folder")
    return {
      sql: `exists(select 1 from folders f where f.id=? and f.space_id=? and f.created_by=?
 and f.parent_id is null and f.kind='normal' and f.name=? and f.updated_at=? and f.deleted_at is ?
 and ((f.deleted_at is null and f.deleted_via is null) or (f.deleted_via=f.id and f.deleted_at>${cutoff}))
 and not exists(select 1 from share_rows s where s.resource_kind='folder' and s.resource_id=f.id)
 and not exists(select 1 from folder_project_links l where l.folder_id=f.id)
 and not exists(select 1 from ask_follows a where a.folder_id=f.id)
 and not exists(select 1 from folders c where c.parent_id=f.id and c.deleted_at is null)
 and not exists(select 1 from folders c where c.parent_id=f.id and c.deleted_at is not null)
 and not exists(select 1 from artifacts a where a.folder_id=f.id and a.deleted_at is null)
 and not exists(select 1 from artifacts a where a.folder_id=f.id and a.deleted_at is not null)
 and not exists(select 1 from folders c where c.deleted_via=f.id and c.id<>f.id)
 and not exists(select 1 from artifacts a where a.deleted_via=f.id)
 and not exists(select 1 from folder_paths p where p.ancestor_id=f.id and p.folder_id<>f.id)
 and not exists(select 1 from folders c where c.space_id=f.space_id and c.parent_id is null and c.deleted_at is null and c.id<>f.id and c.name=f.name collate nocase))`,
      params: [t.id, owner, owner, t.title, t.updatedAt, t.deletedAt],
    };
  return {
    sql: `exists(select 1 from artifacts a where a.id=? and a.owner_id=? and a.space_id=? and a.visibility='private'
 and a.archived=0 and a.attachment_only=0 and a.folder_id is null and a.deleted_via is null
 and a.title=? and a.current_version=? and a.updated_at=? and a.deleted_at is ?
 and (a.deleted_at is null or a.deleted_at>${cutoff})
 and not exists(select 1 from shares s where s.artifact_id=a.id)
 and not exists(select 1 from share_rows s where s.resource_kind='artifact' and s.resource_id=a.id)
 and not exists(select 1 from artifact_attachments l where l.parent_artifact_id=a.id or l.attached_artifact_id=a.id)
 and not exists(select 1 from signature_requests r where r.artifact_id=a.id)
 and not exists(select 1 from follows f where f.artifact_id=a.id)
 and not exists(select 1 from ask_follows f where f.artifact_id=a.id)
 and not exists(select 1 from assistant_watches w where w.source=a.id and w.state='watching' and w.expires>${now})
 and not exists(select 1 from assistant_watches w where w.owner=a.owner_id and w.destination=a.id and w.state='watching' and w.expires>${now}))`,
    params: [t.id, owner, owner, t.title, t.version, t.updatedAt, t.deletedAt],
  };
}

// Private review data only. Do not send titles or Trash metadata to the model.
export async function reviewedTrashTarget(
  env: Env,
  owner: string,
  epoch: number,
  operation: TrashOperation,
  id: string,
): Promise<TrashTarget | undefined> {
  const actor = await mintHostedAiJobCaller(env, owner);
  if (
    !actor ||
    !canConnect(actor.user) ||
    capOfCaller(actor.caller) ||
    actor.sessionEpoch !== epoch
  )
    return;
  const flags = await runtimeFlags(env, actor.user, undefined, {
    allowStale: false,
  });
  if (
    !flags["agents.hosted_ai"] ||
    !flags["ai.tool_search"] ||
    !flags["ai.guarded_authoring"] ||
    !flags["ai.workspace_reads"] ||
    !flags["asks.system"]
  )
    return;
  let snapshot: TrashTarget;
  if (operation === "delete_artifact" || operation === "undelete_artifact") {
    const restoring = operation === "undelete_artifact";
    const { artifact: a, sealed } = await authorizePage(
      env,
      actor.caller,
      id,
      restoring ? "undelete" : "delete",
      { allowDeleted: restoring },
    );
    if (sealed) return;
    snapshot = {
      kind: "page",
      operation,
      id,
      title: a.title,
      version: a.currentVersion,
      updatedAt: a.updatedAt,
      deletedAt: a.deletedAt,
    };
  } else {
    if (!flags["folders.enabled"]) return;
    const access = await folderLevel(env, actor.caller, id, {
      allowDeleted: operation === "restore_folder",
    });
    if (!access?.personal || access.folder.spaceId !== owner) return;
    const f = access.folder;
    snapshot = {
      kind: "folder",
      operation,
      id,
      title: f.name,
      updatedAt: f.updatedAt,
      deletedAt: f.deletedAt,
    };
  }
  if (!trashTarget.safeParse(snapshot).success) return;
  const check = matches(owner, snapshot);
  if (
    await env.DB.prepare(`select 1 where ${check.sql}`)
      .bind(...check.params)
      .first()
  )
    return snapshot;
}

export type TrashDecision = {
  id: string;
  payloadJson: string;
  onDispatch?(uncertain: boolean): void;
  onTrash?(at: number): void;
};

// Every writer keeps its normal authorization, audit and revocation path.
// Prepend the same fail-closed assertion used for folder moves. A mismatch
// rolls back the entire batch, including follow cleanup and search changes.
export async function trashBatch(
  env: Env,
  owner: string,
  id: string,
  operation: TrashOperation,
  decision: TrashDecision | undefined,
  run: (guard: D1PreparedStatement[]) => Promise<D1Result[]>,
): Promise<D1Result[]> {
  if (!decision) return run([]);
  let raw: unknown;
  try {
    raw = JSON.parse(decision.payloadJson);
  } catch {
    throw previewStale();
  }
  const parsed = z
    .object({
      source: z.literal("trash"),
      pageId: IdSchema,
      epoch: z.int().nonnegative(),
      target: trashTarget,
    })
    .safeParse(raw);
  if (!parsed.success) throw previewStale();
  const { pageId, epoch, target } = parsed.data;
  if (target.id !== id || target.operation !== operation || pageId === id)
    throw previewStale();
  const current = await reviewedTrashTarget(env, owner, epoch, operation, id);
  if (
    !current ||
    JSON.stringify(trashTarget.parse(current)) !== JSON.stringify(target)
  )
    throw previewStale();
  const check = matches(owner, target);
  const plan = billingCreateEntitlementSql(env, true);
  const member = liveMemoryMemberGuard(env, owner, {
    sql: `exists(select 1 from users mu where mu.id=? and mu.session_epoch=?${plan.sql})`,
    params: [owner, epoch, ...plan.params],
  });
  const now = "cast(unixepoch('subsec')*1000 as integer)";
  // A separate live task page retains the private receipt after deletion.
  const assertion =
    env.DB.prepare(`insert into confirm_effects(token_id,principal,resource_kind,resource_id,before,after,created_at)
 select ?, '__trash_cas', '__STALE__', '__trash_cas', '', '', ${now} where not (
 (${check.sql}) and (${member.sql})
 and exists(select 1 from artifacts p where p.id=? and p.owner_id=? and p.space_id=?
 and p.visibility='private' and p.deleted_at is null and p.archived=0 and p.attachment_only=0 and p.folder_id is null
 and not exists(select 1 from shares s where s.artifact_id=p.id)
 and not exists(select 1 from share_rows s where s.resource_kind='artifact' and s.resource_id=p.id))
 and exists(select 1 from ask_effects ae where ae.id=? and ae.ask_ref='system:'||ae.id and ae.kind='assistant_trash'
 and ae.actor_id=? and ae.ask_artifact_id is null and ae.target_artifact_id=? and ae.payload_json=?
 and ae.status='committed' and ae.expires_at>${now} and ae.expires_at<=? and ae.decided_at+120000>${now}
 and ae.require_unedited=1 and ae.cancel_option_id='cancel' and ae.confirm_option_id='approve_once'
 and json_extract(ae.result_json,'$.optionId')='approve_once' and json_extract(ae.result_json,'$.result.state')='applying'))`).bind(
      decision.id,
      ...check.params,
      ...member.params,
      pageId,
      owner,
      owner,
      decision.id,
      owner,
      pageId,
      decision.payloadJson,
      target.deletedAt === null
        ? Number.MAX_SAFE_INTEGER
        : target.deletedAt + LIMITS.softDeleteDays * 86400000,
    );
  try {
    decision.onDispatch?.(true);
    const [, ...results] = await run([assertion]);
    return results;
  } catch (error) {
    if (isPreviewStaleError(error)) {
      decision.onDispatch?.(false);
      throw previewStale();
    }
    throw error;
  }
}
