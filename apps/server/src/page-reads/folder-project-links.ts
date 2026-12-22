import type {
  FolderProjectBackfillResult,
  FolderProjectLink,
  FolderProjectLinks,
  Member,
} from "@oa/shared";
import { callerOf, capOfCaller } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { folderTarget } from "./folders-lifecycle.js";

/**
 * #4591 Slice 1: folders linked to agent projects. A link maps one bus
 * namespace to one of its owner's folders (many namespaces may share a
 * folder; each namespace has at most one folder per user). New pages from a
 * linked, verified namespace file there when no explicit folder was given.
 *
 * The namespace is a plain key here. Callers that file pages pass only a
 * namespace the server verified (the bus link's proven identity), never one
 * the request supplied.
 *
 * A link only ever points into the owner's personal space (My Artifacts):
 * filing and backfill then never change a page's space, and another person's
 * folder is not reachable by id.
 */

/** Guests and restricted members hold no folders of their own: 404, as for any folder they cannot open. */
const requireUncapped = (user: Member): void => {
  const cap = capOfCaller(callerOf(user));
  if (isGuestRole(user.role) || (cap !== null && cap !== "plan"))
    throw notFound();
};

/** Backfill moves at most this many pages per call; `remaining` says how many are left. */
export const BACKFILL_BATCH = 500;

const notFound = () => new ApiError("not_found", "Not found");

/** Pages the owner created from `?3` as their first version: v1's proven bus identity names the namespace. */
const FROM_NAMESPACE = `exists (select 1 from versions v
   where v.artifact_id = a.id and v.version = 1
     and json_valid(v.agent_identity)
     and json_extract(v.agent_identity, '$.namespace') = ?3)`;

const UNFILED_OWN = `a.owner_id = ?1 and a.space_id = ?2 and a.folder_id is null
   and a.deleted_at is null and a.attachment_only = 0`;

async function unfiledCount(
  env: Env,
  userId: string,
  namespace: string,
): Promise<number> {
  // page-read-ok: counts only the owner's own unfiled pages in their personal space, by the namespace the page was created from; returns a number, no page data
  const row = await env.DB.prepare(
    `select count(*) as n from artifacts a
     where ${UNFILED_OWN} and ${FROM_NAMESPACE}`,
  )
    .bind(userId, userId, namespace)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

type LinkRow = {
  namespace: string;
  folderId: string;
  folderName: string;
  parents?: string;
  deletedAt: number | null;
  createdAt: number;
};

const toLink = (r: LinkRow, unfiled: number): FolderProjectLink => ({
  ...(r.parents ? { folderParents: JSON.parse(r.parents) as string[] } : {}),
  namespace: r.namespace,
  folderId: r.folderId,
  folderName: r.folderName,
  folderTrashed: r.deletedAt !== null,
  createdAt: new Date(r.createdAt).toISOString(),
  unfiledCount: unfiled,
});

/** The caller's links, newest first, each with its unfiled-page count. */
export async function listProjectLinks(
  env: Env,
  user: Member,
): Promise<FolderProjectLinks> {
  // Like the personal folder list, a guest or restricted caller has nothing to list.
  const cap = capOfCaller(callerOf(user));
  if (isGuestRole(user.role) || (cap !== null && cap !== "plan"))
    return { items: [], unfiledCounts: {} };
  // page-read-ok: aggregate the owner's unfiled pages once, including previews for projects not yet linked
  const { results: counts } = await env.DB.prepare(
    `select json_extract(v.agent_identity, '$.namespace') as namespace, count(*) as n
       from artifacts a join versions v on v.artifact_id = a.id and v.version = 1
       where ${UNFILED_OWN} and json_valid(v.agent_identity)
       group by 1 having namespace is not null`,
  )
    .bind(user.id, user.id)
    .all<{ namespace: string; n: number }>();
  const unfiledCounts = Object.fromEntries(
    counts.map((r) => [r.namespace, r.n]),
  );
  const { results } = await env.DB.prepare(
    `select l.namespace as namespace, l.folder_id as folderId, f.name as folderName,
            f.deleted_at as deletedAt, l.created_at as createdAt,
            (select json_group_array(name) from (
               select parent.name as name from folder_paths fp
               join folders parent on parent.id = fp.ancestor_id
               where fp.folder_id = f.id and fp.distance > 0 and parent.space_id = ?2
               order by fp.distance desc
            )) as parents
     from folder_project_links l join folders f on f.id = l.folder_id
     where l.user_id = ?1 and f.kind = 'normal' and f.space_id = ?2
     order by l.created_at desc, l.namespace`,
  )
    .bind(user.id, user.id)
    .all<LinkRow>();
  return {
    items: results.map((r) =>
      toLink(
        r,
        Object.hasOwn(unfiledCounts, r.namespace)
          ? (unfiledCounts[r.namespace] ?? 0)
          : 0,
      ),
    ),
    unfiledCounts,
  };
}

/**
 * Links (or relinks) `namespace` to `folderId`. The folder must be one the
 * caller may file into (live, not sealed, write right) in their own personal
 * space; anything else is 404 (another person's folder looks like no folder).
 */
export async function putProjectLink(
  env: Env,
  user: Member,
  namespace: string,
  folderId: string,
): Promise<FolderProjectLink> {
  const folder = await folderTarget(env, user, folderId);
  if (folder.spaceId !== user.id) throw notFound();
  const now = Date.now();
  const saved = await env.DB.prepare(
    `insert into folder_project_links (user_id, namespace, folder_id, created_at)
     select ?1, ?2, f.id, ?4 from folders f
     where f.id = ?3 and f.space_id = ?1 and f.deleted_at is null and f.kind = 'normal'
     on conflict (user_id, namespace) do update set folder_id = excluded.folder_id, created_at = excluded.created_at`,
  )
    .bind(user.id, namespace, folder.id, now)
    .run();
  if (!saved.meta.changes) throw notFound();
  return toLink(
    {
      namespace,
      folderId: folder.id,
      folderName: folder.name,
      deletedAt: null,
      createdAt: now,
    },
    await unfiledCount(env, user.id, namespace),
  );
}

/** Removes the caller's link for `namespace`; 404 when there is none. */
export async function deleteProjectLink(
  env: Env,
  user: Member,
  namespace: string,
): Promise<void> {
  requireUncapped(user);
  const r = await env.DB.prepare(
    "delete from folder_project_links where user_id = ? and namespace = ?",
  )
    .bind(user.id, namespace)
    .run();
  if (!r.meta.changes) throw notFound();
}

/**
 * Files the owner's UNFILED pages from `namespace` into its linked folder.
 * Pages already in any folder are never touched. Refused (409) while the
 * folder, or a folder above it, is shared: moving pages in would widen who
 * can read them, which the per-page move confirms and a bulk backfill cannot.
 */
export async function backfillProjectLink(
  env: Env,
  user: Member,
  namespace: string,
  expectedFolderId?: string,
): Promise<FolderProjectBackfillResult> {
  requireUncapped(user);
  const link = await env.DB.prepare(
    "select folder_id as folderId from folder_project_links where user_id = ? and namespace = ?",
  )
    .bind(user.id, namespace)
    .first<{ folderId: string }>();
  if (!link) throw notFound();
  if (expectedFolderId !== undefined && link.folderId !== expectedFolderId)
    throw new ApiError(
      "conflict",
      "This project now files into a different folder.",
    );
  const folder = await folderTarget(env, user, link.folderId);
  if (folder.spaceId !== user.id) throw notFound();
  const shared = await env.DB.prepare(
    `select 1 as x from folder_paths fp
     join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = fp.ancestor_id
     where fp.folder_id = ? limit 1`,
  )
    .bind(folder.id)
    .first();
  if (shared)
    throw new ApiError(
      "conflict",
      "That folder is shared, so moving pages in would change who can see them. Move the pages one at a time to confirm.",
      { reason: "folder_shared" },
    );
  // page-read-ok: moves only the owner's own unfiled pages in their personal space (folder_id is null in the same statement) into a folder folderTarget just proved writable and live
  const r = await env.DB.prepare(
    `update artifacts set folder_id = ?4
     where id in (
       select a.id from artifacts a
       where ${UNFILED_OWN} and ${FROM_NAMESPACE} limit ${BACKFILL_BATCH})
       and folder_id is null and deleted_at is null
       and exists (select 1 from folder_project_links where user_id = ?1 and namespace = ?3 and folder_id = ?4)
       and not exists (select 1 from folder_paths fp join share_rows sr
                       on sr.resource_kind = 'folder' and sr.resource_id = fp.ancestor_id
                       where fp.folder_id = ?4)
       and exists (select 1 from folders f where f.id = ?4 and f.space_id = ?1
                   and f.deleted_at is null and f.kind = 'normal')`,
  )
    .bind(user.id, user.id, namespace, folder.id)
    .run();
  return {
    moved: r.meta.changes ?? 0,
    remaining: await unfiledCount(env, user.id, namespace),
  };
}

/**
 * The folder `namespace` files into for `user`, or null: the link must exist
 * and its folder be live, not sealed, in the user's personal space and
 * writable by them (folderTarget). A stale link means "no link".
 */
export async function linkedFolderFor(
  env: Env,
  user: Member,
  namespace: string,
): Promise<{ id: string } | null> {
  const row = await env.DB.prepare(
    "select folder_id as folderId from folder_project_links where user_id = ? and namespace = ?",
  )
    .bind(user.id, namespace)
    .first<{ folderId: string }>();
  if (!row) return null;
  try {
    const f = await folderTarget(env, user, row.folderId);
    return f.spaceId === user.id ? { id: f.id } : null;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return null;
  }
}
