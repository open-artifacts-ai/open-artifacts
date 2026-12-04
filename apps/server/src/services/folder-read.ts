import type {
  Folder,
  FolderChildren,
  FolderDetail,
  ListQuery,
  Page,
} from "@oa/shared";
import { type Caller, checkListSpace } from "../auth/authz.js";
import { folderRefs } from "../auth/folders.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { list } from "./artifacts.js";
import { openFolder, toFolder } from "./folder-access.js";
import { spacesOn } from "./spaces.js";

// #1499 slice 1, PR 3: reading folders. Access is the folder level (rule 9),
// never the space list check, so a person who holds only a share row can read
// the folder they were given. A folder the caller cannot open is the same 404
// as a missing one.

const notFound = () => new ApiError("not_found", "Not found");
const invalidCursor = () =>
  new ApiError("bad_request", "Invalid cursor", { path: "cursor" });

const FOLDER_COLS = `id, space_id as spaceId, parent_id as parentId, name, kind, depth,
  created_at as createdAt, updated_at as updatedAt, deleted_at as deletedAt`;

type FolderCols = Parameters<typeof toFolder>[0];

/** One folder, the caller's level on it and the breadcrumb they may see (rule 10). */
export async function getFolder(
  env: Env,
  caller: Caller,
  id: string,
): Promise<FolderDetail> {
  const access = await openFolder(env, caller, id);
  const refs = await folderRefs(env, caller, id);
  const f = access.folder;
  const self = { id: f.id, name: f.name, parentId: null as string | null };
  const trail = refs?.trail ?? [
    { ...self, parentId: access.viaSpace ? f.parentId : null },
  ];
  const parentId = trail[trail.length - 1]?.parentId ?? null;
  return {
    ...toFolder(f, { viaSpace: access.viaSpace, parentId }),
    access: access.level,
    breadcrumb: trail,
  };
}

/** Cursor of the folder part: the last folder returned, "f." + base64url JSON (UTF-8). */
const encodeFolderCursor = (name: string, id: string): string => {
  const bytes = new TextEncoder().encode(JSON.stringify({ n: name, i: id }));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `f.${btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
};
function decodeFolderCursor(c: string): { n: string; i: string } {
  try {
    const bin = atob(c.slice(2).replace(/-/g, "+").replace(/_/g, "/"));
    const v = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        Uint8Array.from(bin, (ch) => ch.charCodeAt(0)),
      ),
    ) as { n?: unknown; i?: unknown };
    if (typeof v.n !== "string" || typeof v.i !== "string") throw new Error();
    return { n: v.n, i: v.i };
  } catch {
    throw invalidCursor();
  }
}
/** The cursor that starts the page part once the folders are done. */
const PAGES_START = "p.";

type Window = { folders: Folder[]; more: boolean };

/**
 * The live child folders of `parentId` in `spaceId`, by name then id (the
 * sibling index), after `after`. `limit` + 1 are read to know whether more
 * remain.
 */
async function childFolders(
  env: Env,
  spaceId: string,
  parentId: string | null,
  after: { n: string; i: string } | null,
  limit: number,
  shape: (r: FolderCols) => Folder,
): Promise<Window> {
  const { results } = await env.DB.prepare(
    `select ${FOLDER_COLS} from folders
      where space_id = ?1 and coalesce(parent_id, '') = ?2 and deleted_at is null
        and (?3 is null or name collate nocase > ?3 collate nocase
          or (name collate nocase = ?3 collate nocase and id > ?4))
      order by name collate nocase, id limit ?5`,
  )
    .bind(spaceId, parentId ?? "", after?.n ?? null, after?.i ?? "", limit + 1)
    .all<FolderCols>();
  return {
    folders: results.slice(0, limit).map(shape),
    more: results.length > limit,
  };
}

/**
 * A folder's direct children, folders first and then pages, `limit` entries
 * a page (a folder counts as one). The cursor walks the folders, then the
 * pages. Pages keep the per-page level and the list filter (`list`).
 */
export async function listFolderChildren(
  env: Env,
  caller: Caller,
  folderId: string,
  q: Pick<ListQuery, "cursor" | "limit"> & Partial<ListQuery>,
  opts?: { maxBytes?: number },
): Promise<FolderChildren> {
  const access = await openFolder(env, caller, folderId);
  const f = access.folder;
  if (q.spaceId !== undefined && q.spaceId !== f.spaceId)
    throw new ApiError("bad_request", "That folder is in another space", {
      path: "spaceId",
      reason: "folder_space_mismatch",
    });
  // Everyone who can open a folder opens every live folder in it (rows only
  // add), so the children show whole. A row-only caller gets no space id.
  const shape = (r: FolderCols) =>
    toFolder(r, { viaSpace: access.viaSpace, parentId: f.id });
  let folders: Folder[] = [];
  let pageCursor: string | undefined;
  let room = q.limit;
  const c = q.cursor;
  if (c === undefined || c.startsWith("f.")) {
    const w = await childFolders(
      env,
      f.spaceId,
      f.id,
      c === undefined ? null : decodeFolderCursor(c),
      q.limit,
      shape,
    );
    folders = w.folders;
    const last = folders[folders.length - 1];
    if (w.more && last)
      return {
        folders,
        items: [],
        nextCursor: encodeFolderCursor(last.name, last.id),
      };
    room = q.limit - folders.length;
    // The folders filled the page exactly: the pages start on the next one.
    if (room === 0) return { folders, items: [], nextCursor: PAGES_START };
  } else if (c !== PAGES_START) pageCursor = c;
  const pages: Page<FolderChildren["items"][number]> = await list(
    env,
    caller,
    {
      ...q,
      scope: "all",
      folderId,
      cursor: pageCursor,
      limit: room,
    } as ListQuery,
    opts,
  );
  return { folders, items: pages.items, nextCursor: pages.nextCursor };
}

/**
 * The top-level folders of a space the caller can open: My Artifacts (the
 * default) or a shared space where they hold a role. Another person's
 * personal space and a space they have no role in are 404.
 */
export async function listTopFolders(
  env: Env,
  caller: Caller,
  spaceId: string | undefined,
  q: { cursor?: string; limit: number },
): Promise<Page<Folder>> {
  if (caller.kind !== "user")
    throw new ApiError("unauthorized", "Login required");
  const space = spaceId ?? caller.user.id;
  if (space !== caller.user.id) {
    if (!spacesOn(env)) throw notFound();
    try {
      await checkListSpace(env, caller, space);
    } catch (e) {
      // Someone else's personal space answers like a missing one here.
      if (e instanceof ApiError && e.code === "space_personal")
        throw notFound();
      throw e;
    }
  }
  const after = q.cursor === undefined ? null : decodeFolderCursor(q.cursor);
  const w = await childFolders(env, space, null, after, q.limit, (r) =>
    toFolder(r),
  );
  const last = w.folders[w.folders.length - 1];
  return {
    items: w.folders,
    nextCursor: w.more && last ? encodeFolderCursor(last.name, last.id) : null,
  };
}
