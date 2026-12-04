import type { Folder } from "@oa/shared";
import { type Caller, checkListSpace } from "../auth/authz.js";
import {
  type FolderAccess,
  type FolderRead,
  readFolder,
} from "../auth/folders.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { spacesOn } from "./spaces.js";

// #1499 slice 1, PR 3: the read side every folder surface shares (the folder
// routes, MCP tools, list and search by folderId). Imports no page service,
// so the page services can import it.

/**
 * A live folder the caller can open (rule 9), else 404: the same answer for a
 * missing id, a trashed folder, a sealed one that is not theirs and one they
 * have no level on (no existence oracle, rule 11). A shared space's folder is
 * 404 with the spaces feature off.
 */
export async function openFolderRead(
  env: Env,
  caller: Caller,
  folderId: string,
): Promise<FolderRead> {
  const read = await readFolder(env, caller, folderId);
  if (!read || (!read.access.personal && !spacesOn(env)))
    throw new ApiError("not_found", "Not found");
  return read;
}

/** `openFolderRead`, access only. */
export async function openFolder(
  env: Env,
  caller: Caller,
  folderId: string,
): Promise<FolderAccess> {
  return (await openFolderRead(env, caller, folderId)).access;
}

/**
 * A `spaceId` sent with a `folderId` (list, search, publish, copy, make): the
 * folder fixes the space, so a different one is 400 `folder_space_mismatch`.
 * Rule 10: a caller who reaches the folder only through a share row has no
 * level on its space, so the comparison itself would tell them which space
 * the folder is in. They get the answer the space check alone gives for the
 * `spaceId` they sent, a 404 for every space they cannot see (another
 * person's personal space included), whether or not it is the folder's; a
 * space they can see is never the folder's (they hold no role in it), so that
 * one is the mismatch.
 */
export async function checkFolderSpace(
  env: Env,
  caller: Caller,
  access: FolderAccess,
  spaceId: string | undefined,
): Promise<void> {
  if (spaceId === undefined) return;
  if (!access.viaSpace)
    try {
      await checkListSpace(env, caller, spaceId);
    } catch (e) {
      // Another person's personal space is one more space they cannot see.
      if (e instanceof ApiError && e.code === "space_personal")
        throw new ApiError("not_found", "Not found");
      throw e;
    }
  if (spaceId !== access.folder.spaceId)
    throw new ApiError("bad_request", "That folder is in another space", {
      path: "spaceId",
      reason: "folder_space_mismatch",
    });
}

/** The fields a folder row has that the service types do not share. */
type Row = {
  id: string;
  spaceId: string;
  parentId: string | null;
  name: string;
  kind: string;
  depth: number;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
};

/**
 * A folder as an API response carries it. `viaSpace` false (the caller
 * reaches it only through a share row, rule 10): no space id, no parent
 * unless `parentId` is passed because the caller can open it, and the depth
 * counted from the highest folder they can open (`depth`, 1 by default), so
 * it never counts the folders above that they cannot see.
 */
export function toFolder(
  r: Row,
  o: {
    viaSpace?: boolean;
    parentId?: string | null;
    /** Rule 10: a row-only caller's depth counts from the highest folder they can open. */
    depth?: number;
  } = {},
): Folder {
  const viaSpace = o.viaSpace !== false;
  const out: Folder = {
    id: r.id,
    parentId: viaSpace ? r.parentId : (o.parentId ?? null),
    name: r.name,
    kind: r.kind === "sealed" ? "sealed" : "normal",
    depth: viaSpace ? r.depth : (o.depth ?? 1),
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
    deletedAt:
      r.deletedAt === null ? null : new Date(r.deletedAt).toISOString(),
  };
  if (viaSpace) out.spaceId = r.spaceId;
  return out;
}
