// #5948: the Library conversation's page reads. Whether a page is the member's
// alone (the only place their private conversation may be used), and the name
// of a folder they are looking at.
import type { Env } from "../env.js";

/**
 * True only when nobody but `userId` can read the page, by any route: their own
 * live page in their personal space, private, with no share on it or a folder
 * above it, not attached to another page, not a site, not out for signature,
 * not shared to another instance, and no support access open on them. Anything
 * else, including a row that is missing, is false.
 */
// page-read-ok: #5948 reads owner and share facts for one page the caller already authorized; returns no words
export async function pageIsMineAlone(
  env: Env,
  userId: string,
  artifactId: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    `select 1 as hit from artifacts a
      where a.id = ?1 and a.owner_id = ?2 and a.space_id = ?2
        and a.visibility = 'private' and a.deleted_at is null
        and not exists (select 1 from shares s where s.artifact_id = a.id)
        and not exists (select 1 from share_rows r
          where r.resource_kind = 'artifact' and r.resource_id = a.id)
        and not exists (select 1 from folder_paths p
          join share_rows r on r.resource_kind = 'folder' and r.resource_id = p.ancestor_id
          where p.folder_id = a.folder_id)
        and not exists (select 1 from artifact_attachments t where t.attached_artifact_id = a.id)
        and not exists (select 1 from sites w where w.artifact_id = a.id)
        and not exists (select 1 from signature_requests q where q.artifact_id = a.id)
        and not exists (select 1 from xshare_out x where x.artifact = a.id and x.event = 'grant')
        and not exists (select 1 from support_access_grants g
          where g.user_id = ?2 and (
            (g.status = 'active' and g.revoked_at is null and g.expires_at > ?3)
            or (g.status = 'live' and g.impersonation_ended_at is null
              and g.impersonation_expires_at > ?3)))`,
  )
    .bind(artifactId, userId, Date.now())
    .first();
  return row !== null;
}

/** A folder's name. Call only after the caller's right to it was checked. */
export async function libraryFolderName(env: Env, folderId: string) {
  const row = await env.DB.prepare(
    "select name from folders where id = ? and deleted_at is null",
  )
    .bind(folderId)
    .first<{ name: string }>();
  return row?.name ?? null;
}
