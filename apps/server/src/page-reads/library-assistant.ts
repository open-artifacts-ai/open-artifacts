// #5425: the Library Assistant's reads. Who can open a page made at a
// destination, and whether a preview was already saved.
import type { LibraryAudience, Member } from "@oa/shared";
import { callerOf, planOfMember, publishTarget } from "../auth/authz.js";
import { requireTeamPlan } from "../billing/plan.js";
import type { Env } from "../env.js";
import { requireSpaces } from "../services/spaces.js";
import { folderTarget } from "./folders-lifecycle.js";

/**
 * Resolves a destination the caller may create in (else it throws) and says
 * who else would see a page made there: a shared space's members, a shared
 * folder's members, both, or nobody. `guard` holds that answer inside the
 * write, so a share added after this read makes the create write nothing.
 */
export async function libraryDestination(
  env: Env,
  user: Member,
  dest: { spaceId?: string; folderId?: string },
): Promise<{
  spaceId: string;
  audience: LibraryAudience;
  guard?: { sql: string; params: unknown[] };
}> {
  let spaceId = dest.spaceId ?? user.id;
  if (dest.folderId)
    spaceId = (await folderTarget(env, user, dest.folderId, dest.spaceId))
      .spaceId;
  const space = spaceId !== user.id;
  if (space) {
    requireSpaces(env);
    requireTeamPlan(planOfMember(user));
    await publishTarget(env, callerOf(user), spaceId, "create");
  }
  // A share on the folder or any folder above it reaches the new page.
  const sharedFolder =
    "exists (select 1 from folder_paths fp join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = fp.ancestor_id where fp.folder_id = ?)";
  const folder = dest.folderId
    ? (
        await env.DB.prepare(`select ${sharedFolder} as hit`)
          .bind(dest.folderId)
          .first<{ hit: number }>()
      )?.hit === 1
    : false;
  return {
    spaceId,
    audience: space
      ? folder
        ? "space_folder"
        : "space"
      : folder
        ? "folder"
        : "private",
    ...(dest.folderId
      ? {
          guard: {
            sql: `${sharedFolder} = ?`,
            params: [dest.folderId, folder ? 1 : 0],
          },
        }
      : {}),
  };
}

/** True once this preview's page exists, trashed or not: never make it twice. */
export async function libraryPageMade(env: Env, userId: string, id: string) {
  return (
    (await env.DB.prepare(
      "select 1 as hit from artifacts where id = ? and owner_id = ?",
    )
      .bind(id, userId)
      .first()) !== null
  );
}

/** Holds the preview's id so the create below may use it. */
export async function reserveLibraryPage(env: Env, userId: string, id: string) {
  await env.DB.prepare(
    "insert or ignore into reserved_artifacts (id, user_id, created_at) values (?, ?, ?)",
  )
    .bind(id, userId, Date.now())
    .run();
}
