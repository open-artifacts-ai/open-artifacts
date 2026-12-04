import type { Folder } from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import { type FolderAccess, folderLevel } from "../auth/folders.js";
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
export async function openFolder(
  env: Env,
  caller: Caller,
  folderId: string,
): Promise<FolderAccess> {
  const access = await folderLevel(env, caller, folderId);
  if (!access || (!access.personal && !spacesOn(env)))
    throw new ApiError("not_found", "Not found");
  return access;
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
 * reaches it only through a share row, rule 10): no space id, and no parent
 * unless `parentId` is passed because the caller can open it.
 */
export function toFolder(
  r: Row,
  o: { viaSpace?: boolean; parentId?: string | null } = {},
): Folder {
  const viaSpace = o.viaSpace !== false;
  const out: Folder = {
    id: r.id,
    parentId: viaSpace ? r.parentId : (o.parentId ?? null),
    name: r.name,
    kind: r.kind === "sealed" ? "sealed" : "normal",
    depth: r.depth,
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
    deletedAt:
      r.deletedAt === null ? null : new Date(r.deletedAt).toISOString(),
  };
  if (viaSpace) out.spaceId = r.spaceId;
  return out;
}
