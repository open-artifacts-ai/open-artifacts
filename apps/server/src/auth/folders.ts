import type { AccessLevel, Role, SpaceRole } from "@oa/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { artifacts, folderPaths, folders, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import {
  type Caller,
  callerEmail,
  capOfCaller,
  RANK_ROLE,
  roleRankSql,
} from "./authz.js";
import { folderRankSql, shareWordOf } from "./grants.js";
import { decide } from "./policy.js";

/**
 * Folder level, rule 9 of the share-row contract: the explicit maximum of
 * owning My Artifacts (owner), the caller's role in a shared space, and the
 * highest row on the folder or any live folder above it in the same space,
 * under the same caps as a page. It is `decide()` on a private page that
 * stands where the folder stands, so the answer is the same on a folder and on
 * every page inside it (a space Viewer with a folder Editor row is an Editor
 * on both).
 *
 * Anonymous callers and embeds get null: no rows, no space role. A trashed
 * folder grants nothing to anything; `allowDeleted` reads it for the owner of
 * a personal space or a shared space's Manager, as for a trashed page.
 */
export type FolderRow = typeof folders.$inferSelect;
export type FolderAccess = {
  level: AccessLevel;
  folder: FolderRow;
  personal: boolean;
  /** The caller reaches the folder through its space (owner, or a role), not only through a row. */
  viaSpace: boolean;
};

export async function folderLevel(
  env: Env,
  c: Caller,
  folderId: string,
  opts: { allowDeleted?: boolean } = {},
): Promise<FolderAccess | null> {
  return (await readFolder(env, c, folderId, opts))?.access ?? null;
}

/** What the level of a folder reads: its space and the caller's rank in it and on its rows. */
export type FolderLevelInput = {
  kind: string | null;
  publicLinks: number | null;
  spaceRank: number;
  rowRank: number | null;
};

/**
 * The caller's level on a folder row from the inputs one statement read (rule
 * 9): decide() on a private page standing where the folder stands, with a
 * sealed folder its personal owner's alone. The one place both a folder read
 * and a snapshot of a page's ancestors take that decision.
 */
export function openLevel(
  c: Caller,
  user: { id: string; role: Role },
  f: Pick<FolderRow, "spaceId" | "kind" | "deletedAt">,
  inp: FolderLevelInput,
  allowDeleted = false,
): AccessLevel | null {
  const shared = inp.kind === "shared";
  const spaceRole: SpaceRole | null = RANK_ROLE[inp.spaceRank] ?? null;
  const level = decide({
    caller: { id: user.id, orgRole: user.role },
    cap: capOfCaller(c),
    // A folder is private: nothing but the owner, a role or a row opens it.
    artifact: {
      spaceId: f.spaceId,
      spaceKind: shared ? "shared" : "personal",
      visibility: "private",
      deleted: f.deletedAt != null,
    },
    space: { publicLinks: inp.publicLinks === 1, allMembersRole: null },
    spaceRole,
    shareRole: shareWordOf(inp.rowRank),
    allowDeleted,
  });
  if (!level) return null;
  // Memory is its owner's alone: a row or role on a sealed folder is
  // inconsistent data and fails closed for anyone else (#1499).
  if (f.kind === "sealed" && (shared || f.spaceId !== user.id)) return null;
  return level;
}

export type TrailRow = FolderRef & { held: number };
/** One snapshot of a folder: the caller's access and the live ancestor trail. */
export type FolderRead = { access: FolderAccess; trail: TrailRow[] };

/**
 * Authority and the live ancestor trail in ONE statement, so one snapshot
 * answers both: a grant removed a moment later cannot leave a trail computed
 * for a level the caller no longer has (rule 10). The trail is the live
 * folders from the top of the space down to the target, each with whether
 * the caller's email holds a row on it.
 */
export async function readFolder(
  env: Env,
  c: Caller,
  folderId: string,
  opts: { allowDeleted?: boolean } = {},
): Promise<FolderRead | null> {
  const user = c.kind === "user" && c.user.id ? c.user : null;
  if (!user) return null;
  const email = callerEmail(user) || null;
  const [row] = await getDb(env)
    .select({
      f: folders,
      kind: spaces.kind,
      publicLinks: spaces.publicLinks,
      spaceRank: sql<number>`case when ${spaces.kind} = 'shared' then ${roleRankSql(c, sql`${folders.spaceId}`)} else 0 end`,
      rowRank: folderRankSql(email, {
        space: sql`${folders.spaceId}`,
        folder: sql`${folders.id}`,
      }),
      trail: sql<string>`(select coalesce(json_group_array(json_object(
          'id', t.id, 'name', t.name, 'parentId', t.parent_id, 'held', t.held)), '[]')
        from (select fp.ancestor_id as id, af.name as name, af.parent_id as parent_id,
            exists (select 1 from share_rows sr where sr.resource_kind = 'folder'
              and sr.resource_id = fp.ancestor_id and sr.grantee_kind = 'email'
              and sr.grantee_id = ${email ?? ""}) as held
          from folder_paths fp
          join folders af on af.id = fp.ancestor_id and af.deleted_at is null
            and af.space_id = ${folders.spaceId}
          where fp.folder_id = ${folders.id}
          order by fp.distance desc) t)`,
    })
    .from(folders)
    .leftJoin(spaces, eq(spaces.id, folders.spaceId))
    .where(eq(folders.id, folderId))
    .limit(1);
  if (!row) return null;
  const shared = row.kind === "shared";
  const spaceRole: SpaceRole | null = RANK_ROLE[row.spaceRank] ?? null;
  const level = openLevel(c, user, row.f, row, opts.allowDeleted === true);
  if (!level) return null;
  return {
    access: {
      level,
      folder: row.f,
      personal: !shared,
      viaSpace: (!shared && row.f.spaceId === user.id) || spaceRole !== null,
    },
    trail: JSON.parse(row.trail) as TrailRow[],
  };
}

/** A folder as a response may carry it: its id, name and parent. */
export type FolderRef = { id: string; name: string; parentId: string | null };

/** A folder reference and its breadcrumb, from the highest folder the caller can open. */
export type FolderRefs = { ref: FolderRef; trail: FolderRef[] };

/**
 * Rule 10, "References follow folder level": the folder's id, name and parent,
 * and its breadcrumb, only when the caller has a level on that folder (null
 * otherwise, so the answer is the same as for a missing folder). Someone who
 * reaches the folder only through a row sees a breadcrumb that starts at the
 * highest folder they can open: they never get an unreadable parent's id or
 * name (the first entry's `parentId` is null), nor the space's. A caller who
 * reaches the folder through its space sees the whole trail down from the top
 * of the space.
 */
export async function folderRefs(
  env: Env,
  c: Caller,
  folderId: string,
  /** A page's space: a folder in another space (a stale folder_id) shows nothing. */
  inSpace?: string | null,
): Promise<FolderRefs | null> {
  const read = await readFolder(env, c, folderId);
  return read ? refsOf(read, c, inSpace) : null;
}

/**
 * `folderRefs` from a snapshot already read (one `readFolder` per request):
 * the same rule, the same answer.
 */
export function refsOf(
  read: FolderRead,
  c: Caller,
  inSpace?: string | null,
): FolderRefs | null {
  if (c.kind !== "user") return null;
  const { access, trail: all } = read;
  if (inSpace !== undefined && access.folder.spaceId !== inSpace) return null;
  const first = access.viaSpace ? 0 : all.findIndex((r) => r.held === 1);
  // No row left in the same snapshot that granted the level: nothing to show,
  // never the whole trail (names the reader could never see).
  if (first < 0) return null;
  const trail = all.slice(first).map((r, i) => ({
    id: r.id,
    name: r.name,
    // The first entry's parent is hidden unless the caller opens it (the space reaches all).
    parentId: i === 0 && !access.viaSpace ? null : r.parentId,
  }));
  const ref = trail[trail.length - 1];
  return ref ? { ref, trail } : null;
}

/**
 * The folder reference of a page, by the same rule: only when the page's folder
 * is live, in the page's own space (a stale `folder_id` shows nothing) and the
 * caller has a level on it. A page the caller reaches by a direct share, a
 * team or public link, or through another folder gets null.
 */
export async function pageFolderRefs(
  env: Env,
  c: Caller,
  page: { folderId: string | null; spaceId: string | null },
): Promise<FolderRefs | null> {
  if (!page.folderId) return null;
  return folderRefs(env, c, page.folderId, page.spaceId);
}

/**
 * The live folders above a page (its own folder included, in the page's
 * space), each with the inputs of the caller's level on it, as ONE statement a
 * caller batches with its other reads: one snapshot then answers the page's
 * location, the caller's authority and which source folders they may name.
 * Read the rows with `openedAncestors`.
 */
export function ancestorLevelsQuery(env: Env, c: Caller, artifactId: string) {
  const user = c.kind === "user" && c.user.id ? c.user : null;
  const email = user ? callerEmail(user) || null : null;
  return getDb(env)
    .select({
      f: folders,
      kind: spaces.kind,
      publicLinks: spaces.publicLinks,
      spaceRank: sql<number>`case when ${spaces.kind} = 'shared' then ${roleRankSql(c, sql`${folders.spaceId}`)} else 0 end`,
      rowRank: folderRankSql(email, {
        space: sql`${folders.spaceId}`,
        folder: sql`${folders.id}`,
      }),
    })
    .from(artifacts)
    .innerJoin(folderPaths, eq(folderPaths.folderId, artifacts.folderId))
    .innerJoin(
      folders,
      and(
        eq(folders.id, folderPaths.ancestorId),
        isNull(folders.deletedAt),
        eq(folders.spaceId, artifacts.spaceId),
      ),
    )
    .leftJoin(spaces, eq(spaces.id, folders.spaceId))
    .where(eq(artifacts.id, artifactId));
}

/** The ids of the folders `ancestorLevelsQuery` returned that the caller may open. */
export function openedAncestors(
  c: Caller,
  rows: Awaited<ReturnType<typeof ancestorLevelsQuery>>,
): Set<string> {
  const user = c.kind === "user" && c.user.id ? c.user : null;
  const out = new Set<string>();
  if (!user) return out;
  for (const r of rows)
    if (openLevel(c, user, r.f, { ...r, rowRank: r.rowRank ?? null }))
      out.add(r.f.id);
  return out;
}
