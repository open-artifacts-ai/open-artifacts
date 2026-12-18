import type { AccessLevel, ListQuery } from "@oa/shared";
import {
  and,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  type Caller,
  callerEmail,
  capOfCaller,
  roleRankSql,
} from "../auth/authz.js";
import { capsReads, isTeamRole, TEAM_ROLES } from "../auth/policy.js";
import {
  artifacts,
  directoryMembers,
  orgGroupMappings,
  shares,
  spaceMembers,
  spaces,
} from "../db/schema.js";
import { shareRoleSql } from "../db/share-role.js";
import type { Env } from "../env.js";
import { pageDb } from "./db.js";
import {
  commenterPathSql,
  folderSharedIdsSql,
  mergedLevelRankSql,
  mergedShareRoleSql,
} from "./grants.js";
import { notSealedPageSql, sealedSql } from "./sealed.js";

const rankSql = (role: SQL) =>
  sql`(case ${role} when 'viewer' then 1 when 'editor' then 2 when 'manager' then 3 else 0 end)`;

const everyRankSql = (userId: string) =>
  sql`coalesce((select max(${rankSql(sql`ogm.role`)}) from ${orgGroupMappings} ogm
    cross join ${directoryMembers} dm on dm.group_id = ogm.group_id and dm.user_id = ${userId}), 0)`;

function sharedIds(email: string, commentsOnly = false): SQL {
  if (commentsOnly)
    return sql`${artifacts.id} in (select ${shares.artifactId} from ${shares} where ${shares.email} = ${email} and ${shareRoleSql()} <> 'viewer')`;
  return sql`${artifacts.id} in (select ${shares.artifactId} from ${shares} where ${shares.email} = ${email})`;
}

// #4651: exclude retired fields from every full-row read until the follow-up migration.
const {
  chat: _chat,
  chatAgent: _agent,
  chatAgentName: _name,
  ...artifactColumns
} = getTableColumns(artifacts);

export { artifactColumns };

/** The one statement that reads an artifact, its space, the caller's share and space rank. */
export function accessQuery(env: Env, c: Caller, artifactId: string) {
  return pageAccessRows(env, c, artifactId);
}

/** Same policy inputs for each page in a bounded batch. */
export function pageAccessRows(env: Env, c: Caller, ids: string | string[]) {
  const db = pageDb(env);
  const user = c.kind === "user" ? c.user : null;
  const email = user ? callerEmail(user) : null;
  return db
    .select({
      a: artifactColumns,
      shareRole: mergedShareRoleSql(email),
      commenterPath: commenterPathSql(email),
      sealed: sealedSql(),
      kind: spaces.kind,
      publicLinks: spaces.publicLinks,
      allMembersRole: spaces.allMembersRole,
      spaceRank: user
        ? sql<number>`case when ${spaces.kind} = 'shared' then ${roleRankSql(c)} else 0 end`
        : sql<number>`0`,
    })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(
      shares,
      and(
        eq(shares.artifactId, artifacts.id),
        email ? eq(shares.email, email) : sql`0`,
      ),
    )
    .where(
      typeof ids === "string"
        ? eq(artifacts.id, ids)
        : inArray(artifacts.id, ids),
    )
    .limit(typeof ids === "string" ? 1 : ids.length);
}

/**
 * The caller's level per row, as a CASE over `artifacts`, `spaces` (joined on
 * space_id) and `shares` (the caller's share, joined): decide() in SQL.
 */
export function levelSql(
  c: Caller,
  opts: { allowDeleted?: boolean } = {},
): SQL<AccessLevel | null> {
  const user = c.kind === "user" && c.user.id ? c.user : null;
  const capped = capOfCaller(c) != null;
  const member = user !== null && isTeamRole(user.role);
  const lv = (l: AccessLevel) => sql.raw(`'${capped ? "viewer" : l}'`);
  const shared = sql`${spaces.kind} = 'shared'`;
  const role = roleRankSql(c);
  const share = mergedLevelRankSql(
    user ? callerEmail(user) || null : null,
    undefined,
    sql`${shares.role}`,
  );
  const rest = sql`case ${share} when 2 then ${lv("editor")} when 1 then ${lv("viewer")} else case
    ${member && !capsReads(capOfCaller(c)) ? sql`when ${artifacts.visibility} = 'team' then 'viewer'` : sql``}
    when ${artifacts.visibility} = 'public' then 'viewer'
    end end`;
  const trash =
    opts.allowDeleted && user && !capped
      ? sql`case when ${shared} then (case when ${role} = 3 then 'manager' end)
          when ${artifacts.spaceId} = ${user.id} then 'owner' end`
      : sql`null`;
  const notOwner = user ? sql`${artifacts.spaceId} is not ${user.id}` : sql`1`;
  return sql<AccessLevel | null>`(case
    when ${sealedSql()} and ${notOwner} then null
    when ${artifacts.deletedAt} is not null then ${trash}
    when ${shared} then (case ${role} when 3 then ${lv("manager")} when 2 then ${lv("editor")}
      when 1 then (case when ${share} = 2 then ${lv("editor")} else ${lv("viewer")} end)
      else ${rest} end)
    ${user ? sql`when ${artifacts.spaceId} = ${user.id} then ${lv("owner")}` : sql``}
    else ${rest} end)`;
}

/**
 * Filter predicate for artifact lists and search (mine/shared/team/spaces/all),
 * enforcing folder shares and excluding sealed pages outside the owner's own space.
 */
export function listFilterSql(
  c: Caller,
  scope: ListQuery["scope"],
  includeDeleted = false,
  spaceId?: string,
  folderId?: string,
  commentsOnly = false,
): SQL {
  if (c.kind !== "user") return sql`0`;
  const { user } = c;
  const capped = capOfCaller(c) != null;
  const email = callerEmail(user);
  const mine = and(
    eq(artifacts.ownerId, user.id),
    sql`+${artifacts.spaceId} = ${user.id}`,
  ) as SQL;
  const sharedWithMe = email
    ? and(ne(artifacts.spaceId, user.id), sharedIds(email, commentsOnly))
    : undefined;
  const folderShared = email
    ? and(
        ne(artifacts.spaceId, user.id),
        folderSharedIdsSql(email, commentsOnly),
      )
    : undefined;
  const team =
    TEAM_ROLES.includes(user.role) && !capsReads(capOfCaller(c))
      ? inArray(artifacts.visibility, ["team", "public"])
      : undefined;
  const publicShared =
    commentsOnly && email
      ? and(
          eq(artifacts.visibility, "public"),
          or(
            and(ne(artifacts.spaceId, user.id), sharedIds(email, false)),
            and(ne(artifacts.spaceId, user.id), folderSharedIdsSql(email)),
          ),
        )
      : undefined;
  const inSpaces = [
    sql`${artifacts.spaceId} in (select sm.space_id from ${spaceMembers} sm
      join ${spaces} sp on sp.id = sm.space_id and sp.kind = 'shared'
      where sm.user_id = ${user.id})`,
    sql`${artifacts.spaceId} in (select sp.id from ${spaces} sp where sp.kind = 'shared'
      and (${TEAM_ROLES.includes(user.role) && !capsReads(capOfCaller(c)) ? sql`sp.all_members_role is not null or ` : sql``}${everyRankSql(user.id)} > 0))`,
  ];
  const parts =
    scope === "mine"
      ? [mine]
      : scope === "shared"
        ? [sharedWithMe, folderShared, publicShared]
        : scope === "team"
          ? [team]
          : scope === "spaces"
            ? inSpaces
            : [
                mine,
                sharedWithMe,
                folderShared,
                publicShared,
                team,
                ...inSpaces,
              ];
  const notSealed = notSealedPageSql();
  const present = parts
    .filter((p): p is SQL => p !== undefined)
    .map((p) => (p === mine ? p : (and(p, notSealed) as SQL)));
  if (!present.length) return sql`0`;
  const branches = present.map((p) => and(isNull(artifacts.deletedAt), p));
  if (includeDeleted && !capped)
    branches.push(
      and(
        isNotNull(artifacts.deletedAt),
        mine,
        ...(present.includes(mine) ? [] : [or(...present)]),
      ),
    );
  const filter = or(...branches) ?? sql`0`;
  const scoped =
    spaceId === undefined
      ? filter
      : (and(eq(artifacts.spaceId, spaceId), filter) as SQL);
  // #1499: a folder's direct pages (the caller's access to the folder is
  // checked by the caller of this filter, before it reaches the list).
  return folderId === undefined
    ? scoped
    : (and(eq(artifacts.folderId, folderId), scoped) as SQL);
}
