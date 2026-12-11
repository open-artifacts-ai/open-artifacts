import type {
  ArtifactSummary,
  Folder,
  FolderChildren,
  FolderDetail,
  ListQuery,
  Page,
} from "@oa/shared";
import { type Caller, checkListSpace } from "../auth/authz.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  folderRead,
  pageFolderRefs,
  wantsAsksForMe,
} from "../page-reads/index.js";
import { list } from "./artifacts.js";
import { requireDesignEnabled } from "./design-enabled.js";
import { checkFolderSpace, toFolder } from "./folder-access.js";
import { isFoldersEnabled } from "./folders.js";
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

/** One snapshot of a folder: the caller's access and the breadcrumb they may see. */
type FolderRead = NonNullable<Awaited<ReturnType<typeof folderRead>>>;

/**
 * A live folder the caller can open (rule 9), else 404, with the breadcrumb
 * they may see (rule 10), from one snapshot (`folderRead`).
 */
export async function openFolderRead(
  env: Env,
  caller: Caller,
  folderId: string,
  opts?: { excludeMemory?: boolean },
): Promise<FolderRead> {
  const read = await folderRead(env, caller, folderId);
  if (
    !read ||
    (!read.access.personal && !spacesOn(env)) ||
    (opts?.excludeMemory && read.access.folder.kind !== "normal")
  )
    throw new ApiError("not_found", "Not found");
  return read;
}

/**
 * One folder, the caller's level on it and the breadcrumb they may see (rule
 * 10), from one snapshot (`folderRead`). Depth counts from the highest folder
 * a row-only caller can open, never the folders above it they cannot see.
 */
export function folderDetail(read: FolderRead): FolderDetail {
  const access = read.access;
  const f = access.folder;
  const self = { id: f.id, name: f.name, parentId: null as string | null };
  const trail = read.refs?.trail ?? [
    { ...self, parentId: access.viaSpace ? f.parentId : null },
  ];
  const parentId = trail[trail.length - 1]?.parentId ?? null;
  return {
    ...toFolder(f, {
      viaSpace: access.viaSpace,
      parentId,
      depth: trail.length,
    }),
    access: access.level,
    breadcrumb: trail,
    can: access.can,
  };
}

export async function getFolder(
  env: Env,
  caller: Caller,
  id: string,
  opts?: { excludeMemory?: boolean },
): Promise<FolderDetail> {
  return folderDetail(await openFolderRead(env, caller, id, opts));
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

const CHILD_FOLDERS_HEAD = `select ${FOLDER_COLS} from folders
      where space_id = ?1 and coalesce(parent_id, '') = ?2 and deleted_at is null`;
/**
 * The first page of child folders, by name (the sibling index
 * `folders_sibling_name_live`, which holds a live name once per place, so the
 * name alone orders them). Pinned in query-plans.test.ts.
 */
export const CHILD_FOLDERS_SQL = `${CHILD_FOLDERS_HEAD}
      order by name collate nocase limit ?3`;
/** The pages after the cursor: a range on the same index, so a later page seeks. */
export const CHILD_FOLDERS_AFTER_SQL = `${CHILD_FOLDERS_HEAD}
        and name collate nocase > ?4 collate nocase
      order by name collate nocase limit ?3`;

const childFoldersSql = (after: boolean, excludeMemory?: boolean): string => {
  const kind = excludeMemory ? " and kind = 'normal'" : "";
  return after
    ? `${CHILD_FOLDERS_HEAD}${kind}
        and name collate nocase > ?4 collate nocase
      order by name collate nocase limit ?3`
    : `${CHILD_FOLDERS_HEAD}${kind}
      order by name collate nocase limit ?3`;
};

/**
 * The live child folders of `parentId` in `spaceId`, by name, after `after`.
 * `limit` + 1 are read to know whether more remain.
 */
async function childFolders(
  env: Env,
  spaceId: string,
  parentId: string | null,
  after: { n: string; i: string } | null,
  limit: number,
  shape: (r: FolderCols) => Folder,
  excludeMemory?: boolean,
): Promise<Window> {
  const base = [spaceId, parentId ?? "", limit + 1];
  const { results } = await env.DB.prepare(
    childFoldersSql(after !== null, excludeMemory),
  )
    .bind(...(after === null ? base : [...base, after.n]))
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
  /** `read`: the folder as already opened for this request (get_folder), so it is read once. */
  opts?: { maxBytes?: number; read?: FolderRead; excludeMemory?: boolean },
): Promise<FolderChildren> {
  const read =
    opts?.read ??
    (await openFolderRead(env, caller, folderId, {
      excludeMemory: opts?.excludeMemory,
    }));
  if (opts?.excludeMemory && read.access.folder.kind !== "normal")
    throw notFound();
  const access = read.access;
  const f = access.folder;
  await checkFolderSpace(env, caller, access, q.spaceId);
  if (q.format === "design") await requireDesignEnabled(env, caller);
  // Everyone who can open a folder opens every live folder in it (rows only
  // add), so the children show whole. A row-only caller gets no space id and
  // a depth counted from the highest folder they can open.
  const top = access.viaSpace ? 0 : (read.refs?.trail.length ?? 1);
  const shape = (r: FolderCols) =>
    toFolder(r, {
      viaSpace: access.viaSpace,
      parentId: f.id,
      depth: top + r.depth - f.depth,
    });
  let folders: Folder[] = [];
  let pageCursor: string | undefined;
  let room = q.limit;
  const c = q.cursor;
  // #4339 / #4382: when filtering artifacts (asks, format, audience, agent),
  // list only direct matching pages (no subfolders), so an empty result reads as none.
  const artifactFiltered =
    wantsAsksForMe(q) ||
    q.format !== undefined ||
    q.audience !== undefined ||
    q.agent !== undefined;
  if (artifactFiltered) {
    if (c !== undefined && c !== PAGES_START && !c.startsWith("f."))
      pageCursor = c;
  } else if (c === undefined || c.startsWith("f.")) {
    const w = await childFolders(
      env,
      f.spaceId,
      f.id,
      c === undefined ? null : decodeFolderCursor(c),
      q.limit,
      shape,
      opts?.excludeMemory,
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
    {
      maxBytes: opts?.maxBytes,
      folder: access,
      excludeMemory: opts?.excludeMemory,
    },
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
  opts?: { excludeMemory?: boolean },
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
  const w = await childFolders(
    env,
    space,
    null,
    after,
    q.limit,
    (r) => toFolder(r),
    opts?.excludeMemory,
  );
  const last = w.folders[w.folders.length - 1];
  return {
    items: w.folders,
    nextCursor: w.more && last ? encodeFolderCursor(last.name, last.id) : null,
  };
}

/**
 * #1499 Slice 2A: attaches rule-10 folder ref and breadcrumb to an artifact
 * summary when `folders.enabled` is on and the caller has folder access.
 */
export async function attachArtifactFolderRefs(
  env: Env,
  caller: Caller,
  page: { folderId: string | null; spaceId: string | null },
  sealed: boolean,
  summary: ArtifactSummary,
): Promise<ArtifactSummary> {
  if (!page.folderId) return summary;
  if (!(await isFoldersEnabled(env, caller))) return summary;
  const refs = await pageFolderRefs(env, caller, page);
  if (!refs) return summary;
  summary.folder = refs.ref;
  summary.folderBreadcrumb = refs.trail;
  if (sealed) summary.folderSealed = true;
  return summary;
}
