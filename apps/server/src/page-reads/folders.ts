import { normalizeEmail } from "@oa/auth-core";
import type {
  AccessLevel,
  FolderCan,
  InheritedShares,
  Member,
  Role,
  ShareRole,
  SpaceRole,
} from "@oa/shared";
import { and, asc, eq, isNull, type SQL, sql } from "drizzle-orm";
import {
  accessOf,
  accessQuery,
  assertAction,
  type Caller,
  callerEmail,
  callerOf,
  capOfCaller,
  RANK_ROLE,
  roleRankSql,
  sharingCaller,
} from "../auth/authz.js";
import { evalDecide } from "../auth/dafny-policy/runtime.js";
import { isGuestRole, orgCan } from "../auth/policy.js";
import { isSealedKind } from "../auth/sealed.js";
import {
  artifacts,
  folderPaths,
  folders,
  shareRows,
  spaces,
  users,
} from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { shownEffectiveName } from "../services/users.js";
import { pageDb } from "./db.js";
import { folderRankSql, folderSharerSql, shareWordOf } from "./grants.js";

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
  /** Explicit action permissions computed from the exact server authority rules. */
  can: FolderCan;
};

function computeFolderCan(
  c: Caller,
  user: Member,
  f: Pick<FolderRow, "spaceId" | "kind">,
  shared: boolean,
  spaceRole: SpaceRole | null,
): FolderCan {
  if (isSealedKind(f.kind)) {
    return {
      rename: false,
      move: false,
      share: false,
      trash: false,
      createFolder: false,
      createPage: false,
    };
  }
  const cap = capOfCaller(c);
  if (!shared) {
    const isOwner = f.spaceId === user.id && !isGuestRole(user.role);
    const ownerOrPlan = isOwner && (cap === null || cap === "plan");
    return {
      rename: ownerOrPlan,
      move: ownerOrPlan,
      share: ownerOrPlan,
      trash: ownerOrPlan,
      createFolder: ownerOrPlan,
      createPage: isOwner && cap === null,
    };
  }
  if (!spaceRole) {
    return {
      rename: false,
      move: false,
      share: false,
      trash: false,
      createFolder: false,
      createPage: false,
    };
  }
  const canPublish =
    (spaceRole === "editor" || spaceRole === "manager") &&
    orgCan(user, "space.publish", { spaceRole, cap });
  const canManage =
    spaceRole === "manager" &&
    orgCan(user, "space.publish", { spaceRole, cap });
  const canShare =
    spaceRole === "manager" &&
    orgCan(user, "space.publish", {
      spaceRole,
      cap: cap === "plan" ? null : cap,
    });
  return {
    rename: canPublish,
    move: canManage,
    share: canShare,
    trash: canManage,
    createFolder: canPublish,
    createPage: canPublish,
  };
}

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
  const level = evalDecide({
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

type TrailRow = FolderRef & { held: number };

/**
 * Authority and the live ancestor trail in ONE statement, so one snapshot
 * answers both: a grant removed a moment later cannot leave a trail computed
 * for a level the caller no longer has (rule 10). The trail is the live
 * folders from the top of the space down to the target, each with whether
 * the caller's email holds a row on it.
 */
async function readFolder(
  env: Env,
  c: Caller,
  folderId: string,
  opts: { allowDeleted?: boolean } = {},
): Promise<{ access: FolderAccess; trail: TrailRow[] } | null> {
  const user = c.kind === "user" && c.user.id ? c.user : null;
  if (!user) return null;
  const email = callerEmail(user) || null;
  // page-read-ok: system reads one folder's row for its level (rule 10) and names nothing of a page; a sealed folder answers no one but its owner
  const [row] = await pageDb(env)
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
      can: computeFolderCan(c, user, row.f, shared, spaceRole),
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
  if (!read || c.kind !== "user") return null;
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
 * Batched version of `folderRefs` (Rule 9 & Rule 10): resolves the visible
 * folder reference and breadcrumb for a set of folder IDs in ONE D1 statement
 * using `json_each` and the precomputed `folder_paths` closure table, avoiding
 * N+1 per-folder round-trips. Returns a map keyed by `${spaceId}:${folderId}`
 * so stale cross-space `folder_id` references naturally fail closed.
 */
export async function folderRefsBatch(
  env: Env,
  c: Caller,
  folderIds: readonly string[],
): Promise<Map<string, FolderRefs>> {
  const out = new Map<string, FolderRefs>();
  const user = c.kind === "user" && c.user.id ? c.user : null;
  if (!user || folderIds.length === 0) return out;
  const uniqueIds = [...new Set(folderIds)];
  const email = callerEmail(user) || null;
  // page-read-ok: system reads a batch of folders for their levels and visible trails (rule 10) and names nothing of a page; a sealed folder answers no one but its owner
  const rows = await pageDb(env)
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
    .where(
      and(
        sql`${folders.id} in (select value from json_each(${JSON.stringify(uniqueIds)}))`,
        isNull(folders.deletedAt),
      ),
    );

  for (const row of rows) {
    const shared = row.kind === "shared";
    const spaceRole: SpaceRole | null = RANK_ROLE[row.spaceRank] ?? null;
    const level = openLevel(c, user, row.f, row, false);
    if (!level) continue;
    const viaSpace =
      (!shared && row.f.spaceId === user.id) || spaceRole !== null;
    const all = JSON.parse(row.trail) as TrailRow[];
    const first = viaSpace ? 0 : all.findIndex((r) => r.held === 1);
    if (first < 0) continue;
    const trail = all.slice(first).map((r, i) => ({
      id: r.id,
      name: r.name,
      parentId: i === 0 && !viaSpace ? null : r.parentId,
    }));
    const ref = trail[trail.length - 1];
    if (ref) {
      out.set(`${row.f.spaceId}:${row.f.id}`, { ref, trail });
    }
  }
  return out;
}

/**
 * One snapshot of a folder: the caller's access (rule 9) and the breadcrumb
 * they may see (rule 10), from a single `readFolder`, so a grant removed a
 * moment later cannot leave a trail computed for a level the caller no longer
 * has. The folder routes and list by folderId read it once per request.
 */
export async function folderRead(
  env: Env,
  c: Caller,
  folderId: string,
  opts: { allowDeleted?: boolean } = {},
): Promise<{ access: FolderAccess; refs: FolderRefs | null } | null> {
  const read = await readFolder(env, c, folderId, opts);
  if (!read || c.kind !== "user") return null;
  const { access, trail: all } = read;
  const first = access.viaSpace ? 0 : all.findIndex((r) => r.held === 1);
  // No row left in the same snapshot that granted the level: nothing to show,
  // never the whole trail (names the reader could never see).
  if (first < 0) return { access, refs: null };
  const trail = all.slice(first).map((r, i) => ({
    id: r.id,
    name: r.name,
    // The first entry's parent is hidden unless the caller opens it (the space reaches all).
    parentId: i === 0 && !access.viaSpace ? null : r.parentId,
  }));
  const ref = trail[trail.length - 1];
  return { access, refs: ref ? { ref, trail } : null };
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
  // page-read-ok: system the ancestors' levels for the visible trail (rule 10); built beside accessQuery and run in the same D1 batch (inheritedShares)
  return pageDb(env)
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

/**
 * The whole live subtree under one folder as a set membership: the pages whose
 * live folder (with no trashed ancestor) sits anywhere under `folderId`, in the
 * folder's space. One uncorrelated pass over the closure (its ancestor key),
 * verifying each descendant folder and every ancestor of it is live, then the
 * pages by `artifacts_folder_live` (search by folderId, #1499, #4198).
 */
export function folderSubtreeSql(folderId: string, spaceId: string): SQL {
  return sql`${artifacts.id} in (select fa.id from ${folderPaths} fp cross join ${folders} ff on ff.id = fp.folder_id and ff.deleted_at is null and ff.space_id = ${spaceId} cross join ${artifacts} fa on fa.folder_id = ff.id and fa.deleted_at is null where fp.ancestor_id = ${folderId} and fa.space_id = ${spaceId} and not exists (select 1 from ${folderPaths} fp_del join ${folders} f_del on f_del.id = fp_del.ancestor_id where fp_del.folder_id = fp.folder_id and f_del.deleted_at is not null))`;
}

const MAX_INHERITED_SHARES = 200;
const CURSOR_MAX_ADDRESS = 254;
const CURSOR_MAX_ID = 32;
const CURSOR_MAX_LENGTH = Math.ceil(
  ((CURSOR_MAX_ADDRESS * 6 + CURSOR_MAX_ID + 15) * 4) / 3,
);

const encodeInhCursor = (c: { e: string; i: string }): string => {
  let bin = "";
  for (const b of new TextEncoder().encode(JSON.stringify(c)))
    bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

function decodeInhCursor(s: string): { e: string; i: string } {
  const bad = () =>
    new ApiError("bad_request", "Invalid cursor", {
      path: "cursor",
      reason: "invalid",
    });
  if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length > CURSOR_MAX_LENGTH) throw bad();
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const c = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        Uint8Array.from(bin, (ch) => ch.charCodeAt(0)),
      ),
    ) as { e?: unknown; i?: unknown } | null;
    if (
      c &&
      typeof c === "object" &&
      typeof c.e === "string" &&
      c.e.length > 0 &&
      c.e.length <= CURSOR_MAX_ADDRESS &&
      typeof c.i === "string" &&
      /^[A-Za-z0-9_-]{1,32}$/.test(c.i)
    )
      return { e: c.e, i: c.i };
  } catch {
    // fall through
  }
  throw bad();
}

/**
 * Every email grant a page inherits from the live folders above it in its own
 * space (#1499), read-only: ONE ENTRY PER SHARE ROW (address, role, source
 * folder). Single D1 batch reads share authority, ancestor grants, and
 * ancestor levels in one snapshot. 404 when the caller may not share the page.
 */
export async function inheritedShares(
  env: Env,
  user: Member,
  artifactId: string,
  cursor?: string,
): Promise<InheritedShares> {
  const after = cursor === undefined ? null : decodeInhCursor(cursor);
  const caller = sharingCaller(callerOf(user), "share");
  const db = pageDb(env);
  const [access, grants, ancestors] = await db.batch([
    accessQuery(env, caller, artifactId),
    db
      .select({
        rowId: shareRows.id,
        email: shareRows.granteeId,
        role: shareRows.role,
        createdAt: shareRows.createdAt,
        folderId: shareRows.resourceId,
        folderName: folders.name,
        uid: sql<string | null>`${users.id}`.as("grantee_uid"),
        uname: sql<string | null>`${users.name}`.as("grantee_uname"),
        udisplayName: sql<string | null>`${users.displayName}`.as(
          "grantee_udisplay_name",
        ),
        uhandle: sql<string | null>`${users.handle}`.as("grantee_uhandle"),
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
      .innerJoin(
        shareRows,
        and(
          eq(shareRows.resourceKind, "folder"),
          eq(shareRows.resourceId, folderPaths.ancestorId),
          eq(shareRows.granteeKind, "email"),
        ),
      )
      .leftJoin(users, eq(users.email, shareRows.granteeId))
      .where(
        and(
          eq(artifacts.id, artifactId),
          sql`exists (select 1 from folders pf where pf.id = ${artifacts.folderId}
            and pf.deleted_at is null and pf.space_id = ${artifacts.spaceId})`,
          after
            ? sql`(${shareRows.granteeId}, ${shareRows.id}) > (${after.e}, ${after.i})`
            : undefined,
        ),
      )
      .orderBy(asc(shareRows.granteeId), asc(shareRows.id))
      .limit(MAX_INHERITED_SHARES + 1),
    ancestorLevelsQuery(env, caller, artifactId),
  ]);
  const r = accessOf(caller, access, {});
  if (!r) throw new ApiError("not_found", "Not found");
  assertAction(caller, r, "share");
  const opened = openedAncestors(caller, ancestors);
  const rows = grants.slice(0, MAX_INHERITED_SHARES);
  const last = rows[rows.length - 1];
  return {
    inherited: rows.map((g) => ({
      email: g.email,
      role: g.role as ShareRole,
      createdAt: new Date(g.createdAt).toISOString(),
      ...(opened.has(g.folderId)
        ? { from: { id: g.folderId, name: g.folderName } }
        : {}),
      ...(g.uid !== null
        ? {
            name:
              g.udisplayName?.trim() ||
              (g.uname && !g.uname.includes("@") ? g.uname : null),
            handle: g.uhandle ?? null,
          }
        : {}),
    })),
    nextCursor:
      grants.length > MAX_INHERITED_SHARES && last
        ? encodeInhCursor({ e: last.email, i: last.rowId })
        : null,
  };
}

/** GET R.shares?inherited=1 (the share authority only, as the direct list). */
export function listInheritedShares(
  env: Env,
  user: Member,
  id: string,
  cursor?: string,
): Promise<InheritedShares> {
  return inheritedShares(env, user, id, cursor);
}

/** The artifact sits in a folder that is in the trash (#1499). */
export async function inTrashedFolder(env: Env, id: string): Promise<boolean> {
  return !!(await env.DB.prepare(
    `select 1 from artifacts a join folders f on f.id = a.folder_id
      where a.id = ? and f.deleted_at is not null`,
  )
    .bind(id)
    .first());
}

/**
 * SQL predicate: true when the artifact row is either not in a folder or
 * neither its folder nor any ancestor folder is trashed (#1499). Pages whose
 * folder (or ancestor) is in Trash cannot be restored individually
 * (`parent_in_trash`) and come back when the folder is restored.
 */
export function notInTrashedFolderSql(): SQL {
  return sql`(${artifacts.folderId} is null or (
    not exists (
      select 1 from folders f
      where f.id = ${artifacts.folderId} and f.deleted_at is not null
    )
    and not exists (
      select 1 from folder_paths fp
      join folders anc on anc.id = fp.ancestor_id
      where fp.folder_id = ${artifacts.folderId} and anc.deleted_at is not null
    )
  ))`;
}

/**
 * #3619: who shared this page with the caller, for a guest viewer only: the
 * page's own share row, falling back to the nearest live folder above it.
 */
export async function sharedByName(
  env: Env,
  c: Caller,
  id: string,
  shareRole: ShareRole | null,
): Promise<{ name: string } | null> {
  if (c.kind !== "user" || !isGuestRole(c.user.role) || shareRole === null)
    return null;
  const email = normalizeEmail(c.user.email);
  if (!email) return null;
  const [row] = await pageDb(env)
    .select({
      email: users.email,
      name: users.name,
      displayName: users.displayName,
    })
    .from(users)
    .where(
      sql`${users.id} = coalesce((select s.created_by from shares s where s.artifact_id = ${id} and s.email = ${email}), ${folderSharerSql(email, id)})`,
    )
    .limit(1);
  if (!row) return null;
  return { name: shownEffectiveName(row) };
}
