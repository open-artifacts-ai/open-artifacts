import { LIMITS } from "@oa/shared";
import {
  type TrashOperation,
  type TrashTarget,
  trashTarget,
} from "../ai/trash-target.js";
import { canConnect } from "../auth/agents.js";
import { capOfCaller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { folderLevel } from "./folders.js";
import { mintHostedAiJobCaller } from "./hosted-ai.js";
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
 and ((f.deleted_at is null and f.deleted_via is null) or (f.deleted_via=f.id and f.deleted_at>=${cutoff}))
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
 and (a.deleted_at is null or a.deleted_at>=${cutoff})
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
