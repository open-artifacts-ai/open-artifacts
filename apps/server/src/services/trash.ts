// P4 (review item 9): the trash listing, R.trash. Deleted artifacts the
// caller may restore (POST R.restoreDeleted): their personal trash and, with
// spaces on, the trash of every shared space where their space role is
// manager (uncapped; decide()'s trash rule). Org admins have no implicit
// access: one who self-added as manager counts through that role. Newest
// deletedAt first.

import {
  type AccessLevel,
  LIMITS,
  type Page,
  type TrashFolder,
  type TrashItem,
  type TrashQuery,
} from "@oa/shared";
import {
  and,
  desc,
  eq,
  gte,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  type Caller,
  capOfCaller,
  notSealedPageSql,
  roleRankSql,
} from "../auth/authz.js";
import { getDb } from "../db/client.js";
import { artifacts, spaces, users } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  listTrashedFolders,
  notInTrashedFolderSql,
} from "../page-reads/index.js";
import {
  decodeCursor,
  encodeCursor,
  lastAgentFaces,
  lastPublisherSql,
  redact,
  shownLastAgent,
  toSummary,
} from "./artifacts.js";
import { isPageChatEnabled } from "./chat.js";
import { isFoldersEnabled } from "./folders.js";
import { spacesOn } from "./spaces.js";

const DAY = 86_400_000;
/** How long a deleted artifact stays restorable (the purge cron's window). */
export const TRASH_MS = LIMITS.softDeleteDays * DAY;
/** The personal space's name in a trash row (never the stored one). */
export const PERSONAL_NAME = "Personal";

const notFound = () => new ApiError("not_found", "Not found");
const iso = (t: number) => new Date(t).toISOString();

/**
 * The shared spaces whose trash the caller lists, as a subquery of ids: live
 * ones where their full role rank (roleRankSql, allMembersRole included) is
 * manager.
 */
function managedSpaceIds(c: Caller & { kind: "user" }): SQL {
  return sql`(select ${spaces.id} from ${spaces} where ${spaces.kind} = 'shared'
    and ${spaces.deletedAt} is null and ${roleRankSql(c, sql`${spaces.id}`)} = 3)`;
}

/** GET R.trash. Signed-in callers only (anonymous 401). */
export async function listTrash(
  env: Env,
  c: Caller,
  q: TrashQuery,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  opts?: { excludeMemory?: boolean },
): Promise<
  Page<TrashItem> & {
    folders?: TrashFolder[];
    nextFolderCursor?: string | null;
  }
> {
  if (c.kind !== "user") throw new ApiError("unauthorized", "Login required");
  const { user } = c;
  const capped = capOfCaller(c) != null;
  const on = spacesOn(env);
  const db = getDb(env);
  const foldersOn = await isFoldersEnabled(env, c, ctx);

  // Which trash: personal (the caller's own space id), one shared space, or
  // everything they may restore.
  let personal = true;
  let shared: SQL | null = on && !capped ? managedSpaceIds(c) : null;
  if (q.spaceId !== undefined && q.spaceId !== user.id) {
    if (!on)
      throw new ApiError("bad_request", "Spaces are off: only your own trash", {
        path: "spaceId",
        reason: "invalid",
      });
    const [sp] = await db
      .select({
        kind: spaces.kind,
        managed: sql<number>`${roleRankSql(c, sql`${spaces.id}`)} = 3`,
      })
      .from(spaces)
      .where(and(eq(spaces.id, q.spaceId), isNull(spaces.deletedAt)))
      .limit(1);
    // Unknown, someone else's personal space, or a shared one the caller
    // doesn't manage (or can't see): 404 alike, no existence oracle.
    if (sp?.kind !== "shared" || capped || !sp.managed) throw notFound();
    personal = false;
    shared = sql`(${q.spaceId})`;
  } else if (q.spaceId !== undefined) shared = null;
  // Trash is for those who can restore: never capped callers (except plan-capped personal folders).
  if (capped) {
    if (!foldersOn) return { items: [], nextCursor: null };
    const f =
      q.folderCursor !== undefined || q.cursor === undefined
        ? await listTrashedFolders(env, c, {
            spaceId: q.spaceId,
            cursor: q.folderCursor,
            limit: q.limit,
          })
        : { folders: [], nextCursor: null };
    return {
      items: [],
      nextCursor: null,
      folders: f.folders,
      nextFolderCursor: f.nextCursor,
    };
  }

  // Paginating trashed folders only (artifact stream already exhausted).
  if (foldersOn && q.folderCursor !== undefined && q.cursor === undefined) {
    const f = await listTrashedFolders(env, c, {
      spaceId: q.spaceId,
      cursor: q.folderCursor,
      limit: q.limit,
    });
    return {
      items: [],
      nextCursor: null,
      folders: f.folders,
      nextFolderCursor: f.nextCursor,
    };
  }

  const branches: SQL[] = [];
  // owner_id too: the (owner_id, deleted_at) trash index serves it.
  if (personal)
    branches.push(
      and(
        eq(artifacts.ownerId, user.id),
        sql`+${artifacts.spaceId} = ${user.id}`,
        // Agents and tokens never list the owner's memory items (#1218).
        opts?.excludeMemory ? notSealedPageSql() : undefined,
      ) as SQL,
    );
  // A sealed page (memory) is its personal owner's alone: a shared space's
  // trash never lists one, whatever its rows say.
  if (shared)
    branches.push(
      and(sql`${artifacts.spaceId} in ${shared}`, notSealedPageSql()) as SQL,
    );
  const conds: (SQL | undefined)[] = [
    isNotNull(artifacts.deletedAt),
    // Past the window it can't be restored; the purge cron removes it.
    gte(artifacts.deletedAt, Date.now() - TRASH_MS),
    // Pages inside a trashed folder (or a folder with a trashed ancestor)
    // cannot be restored individually (`parent_in_trash`); they restore with
    // the folder. Keep flag-off legacy trash listing unchanged.
    foldersOn ? notInTrashedFolderSql() : undefined,
    or(...branches),
  ];
  if (q.cursor !== undefined) {
    const k = decodeCursor(q.cursor);
    conds.push(
      sql`(${artifacts.deletedAt} < ${k.u} or (${artifacts.deletedAt} = ${k.u} and ${artifacts.id} < ${k.i}))`,
    );
  }
  const rows = await db
    .select({
      a: artifacts,
      ownerEmail: users.email,
      lastPub: lastPublisherSql,
      ownerName: users.name,
      ownerDisplayName: users.displayName,
      kind: spaces.kind,
      spaceName: spaces.name,
    })
    .from(artifacts)
    .innerJoin(users, eq(users.id, artifacts.ownerId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .where(and(...conds))
    .orderBy(desc(artifacts.deletedAt), desc(artifacts.id))
    .limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const lastFaces = await lastAgentFaces(
    env,
    c,
    page.map((r) => r.lastPub),
  );
  // #3947: page chat is a runtime flag; resolve it once for every row.
  const pageChat = await isPageChatEnabled(env, c);
  const items = page.map((r): TrashItem => {
    const own = r.kind !== "shared";
    const level: AccessLevel = own ? "owner" : "manager";
    const deletedAt = r.a.deletedAt as number;
    const s = toSummary(
      env,
      r.a,
      redact(
        {
          id: r.a.ownerId,
          email: r.ownerEmail,
          name: r.ownerName,
          displayName: r.ownerDisplayName,
        },
        c,
      ),
      level,
      pageChat,
    );
    s.lastAgent = shownLastAgent(r.lastPub, c, lastFaces);
    return {
      ...s,
      deletedAt: iso(deletedAt),
      purgeAt: iso(deletedAt + TRASH_MS),
      space: {
        id: r.a.spaceId ?? user.id,
        name: own ? PERSONAL_NAME : (r.spaceName ?? ""),
        personal: own,
      },
    };
  });
  const last = page[page.length - 1];
  const out: Page<TrashItem> & {
    folders?: TrashFolder[];
    nextFolderCursor?: string | null;
  } = {
    items,
    nextCursor:
      rows.length > q.limit && last
        ? encodeCursor({ u: last.a.deletedAt as number, i: last.a.id })
        : null,
  };
  if (foldersOn) {
    const f =
      q.folderCursor !== undefined || q.cursor === undefined
        ? await listTrashedFolders(env, c, {
            spaceId: q.spaceId,
            cursor: q.folderCursor,
            limit: q.limit,
          })
        : { folders: [], nextCursor: null };
    out.folders = f.folders;
    out.nextFolderCursor = f.nextCursor;
  }
  return out;
}
