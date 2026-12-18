import type { ShareRole } from "@oa/shared";
import { type SQL, sql } from "drizzle-orm";
import { shares } from "../db/schema.js";
import { shareRoleSql } from "../db/share-role.js";
import { notSealedRaw } from "./sealed.js";

/**
 * The share-row contract (#1499), "How access resolves" and "Every reader of
 * is this shared reads the merged grant": the one place the SQL for grant
 * paths lives, so no reader sees `shares` and misses a folder row (or the
 * reverse).
 *
 * A page's grant paths for caller C: C's `shares` row on the page (its API
 * role, `shareRoleSql`, which counts a preserved Viewer as Commenter), and
 * C's `email` share rows on every LIVE folder above the page, in the page's
 * own space (`folder_paths`). Kinds this release does not build (`group`,
 * `remote`, `artifact` rows) grant nothing: every fragment here names
 * `grantee_kind = 'email'` and `resource_kind = 'folder'`.
 *
 * Fail closed in the fragments: the page's own folder must be live and in the
 * page's space (a stale `folder_id` grants nothing), and so must the folder
 * holding the row.
 */

/** A role word's rank: editor 3, commenter 2, viewer 1, anything else 0. */
export const shareRank = (word: unknown): number =>
  word === "editor" ? 3 : word === "commenter" ? 2 : word === "viewer" ? 1 : 0;

/** The word of a rank (0 and unknown: null). */
export const shareWordOf = (
  rank: number | null | undefined,
): ShareRole | null =>
  rank === 3
    ? "editor"
    : rank === 2
      ? "commenter"
      : rank === 1
        ? "viewer"
        : null;

/**
 * The merged inputs `decide()` and `can()` read (How access resolves, rule 2):
 * `shareRole` is the highest word by rank, `commenterPath` is true when any
 * path's word is `commenter`.
 */
export type MergedShare = {
  shareRole: ShareRole | null;
  commenterPath: boolean;
};

/** The pure form of the merge, for tests and callers that hold the paths. */
export function mergeShares(
  paths: readonly (string | null | undefined)[],
): MergedShare {
  let best = 0;
  let commenterPath = false;
  for (const w of paths) {
    best = Math.max(best, shareRank(w));
    if (w === "commenter") commenterPath = true;
  }
  return { shareRole: shareWordOf(best), commenterPath };
}

// ---------------------------------------------------------------- templating
// The same text serves drizzle queries (bound parameters) and raw D1 strings
// (`?1`, a column name). `{name}` is a slot.

const SLOT = /\{(\w+)\}/;

/** A template filled with drizzle SQL (each slot bound or inlined as given). */
function fill(tpl: string, slots: Record<string, SQL>): SQL {
  const parts = tpl.split(SLOT);
  return sql.join(
    parts.map((p, i) => {
      if (i % 2 === 0) return sql.raw(p);
      const s = slots[p];
      if (!s) throw new Error(`grants: missing slot ${p}`);
      return s;
    }),
    sql``,
  );
}

/** A template filled with raw SQL text. */
function fillRaw(tpl: string, slots: Record<string, string>): string {
  return tpl
    .split(SLOT)
    .map((p, i) => {
      if (i % 2 === 0) return p;
      const s = slots[p];
      if (s === undefined) throw new Error(`grants: missing slot ${p}`);
      return s;
    })
    .join("");
}

/** The columns that place a page: its space and its folder. */
export type PageRef = { space: SQL; folder: SQL };
// Always qualified: drizzle drops the table name in a single-table select, and
// inside these subqueries an unqualified `space_id` would name the folders'.
const ART_ID = sql.raw('"artifacts"."id"');
const ART_SPACE = sql.raw('"artifacts"."space_id"');
const ART_FOLDER = sql.raw('"artifacts"."folder_id"');
const ARTIFACT: PageRef = { space: ART_SPACE, folder: ART_FOLDER };

/** The rank of a share_rows role, SQL form of `shareRank` (commenter is 2). */
const ROW_RANK = `case sr.role when 'editor' then 3 when 'commenter' then 2 when 'viewer' then 1 else 0 end`;

/**
 * Email rows on the live folders above a page: `folder_paths` (the page's
 * folder and its ancestors) joined to live folders in the page's space, joined
 * to `share_rows` on its unique key (resource_kind, resource_id, grantee_kind,
 * then grantee_id when one is bound). The page's own folder must be live and
 * in the page's space too. No recursion, no scan: CROSS JOIN fixes the order
 * (closure, folder, row) so the planner never starts from the rows.
 */
// page-read-ok: fragment the closure walk every merged-grant fragment composes; no words
const WALK = `from folder_paths fp
  cross join folders f on f.id = fp.ancestor_id and f.deleted_at is null and f.space_id = {space}
  cross join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = fp.ancestor_id
    and sr.grantee_kind = 'email'
  where fp.folder_id = {folder}
    and exists (select 1 from folders pf where pf.id = {folder}
      and pf.deleted_at is null and pf.space_id = {space})`;

const NEVER = sql`null`;

/**
 * The highest rank (1 to 3) of `email`'s rows on the live folders above the
 * page; null when none, and always null for no email (anonymous callers and
 * embeds get no rows, direct or inherited). `email` is bound as given: it
 * must be canonical (`normalizeEmail`), as share_rows compares with plain `=`.
 */
export function folderRankSql(
  email: string | null,
  page: PageRef = ARTIFACT,
): SQL<number | null> {
  if (!email) return NEVER as SQL<number | null>;
  return sql<
    number | null
  >`(select max(${sql.raw(ROW_RANK)}) ${fill(WALK, page)} and sr.grantee_id = ${email})`;
}

/** 1 when any of `email`'s rows above the page is a Commenter row, else 0. */
export function folderCommenterSql(
  email: string | null,
  page: PageRef = ARTIFACT,
): SQL<number> {
  if (!email) return sql<number>`0`;
  return sql<number>`(case when exists (select 1 ${fill(WALK, page)} and sr.grantee_id = ${email} and sr.role = 'commenter') then 1 else 0 end)`;
}

/** The page row's rank (`shares`, joined for the caller), Commenter counted. */
const pageRankSql = (): SQL<number> =>
  sql<number>`(case ${shareRoleSql()} when 'editor' then 3 when 'commenter' then 2 when 'viewer' then 1 else 0 end)`;

/** The rank of the merged grant: the page row and the folder rows, whichever is higher. */
export function mergedRankSql(
  email: string | null,
  page: PageRef = ARTIFACT,
): SQL<number> {
  return sql<number>`max(coalesce(${pageRankSql()}, 0), coalesce(${folderRankSql(email, page)}, 0))`;
}

/**
 * The merged share word over the `shares` row joined for the caller and the
 * caller's folder rows: 'editor', 'commenter', 'viewer' or null. Feeds the
 * level and `can()`'s shareRole.
 */
export function mergedShareRoleSql(
  email: string | null,
  page: PageRef = ARTIFACT,
): SQL<ShareRole | null> {
  return sql<ShareRole | null>`(case ${mergedRankSql(email, page)} when 3 then 'editor' when 2 then 'commenter' when 1 then 'viewer' end)`;
}

/** 1 when any path's word is `commenter`, else 0 (the page row or a folder row). */
export function commenterPathSql(
  email: string | null,
  page: PageRef = ARTIFACT,
): SQL<number> {
  return sql<number>`(case when ${shareRoleSql()} = 'commenter' or ${folderCommenterSql(email, page)} = 1 then 1 else 0 end)`;
}

/**
 * The merged grant as a level input: Editor 2, Commenter and Viewer 1 (a
 * commenter reads and opens as a viewer), none 0. What `levelSql` takes. The
 * page row is read from the stored word (a stored `viewer` is 1 whether or not
 * it comments), and the folder rows by rank, so a stored `commenter` is never
 * read as 0.
 */
export function mergedLevelRankSql(
  email: string | null,
  page: PageRef = ARTIFACT,
  pageShareRole: SQL = sql`${shares.role}`,
): SQL<number> {
  return sql<number>`max(
    (case ${pageShareRole} when 'editor' then 2 when 'viewer' then 1 else 0 end),
    (case coalesce(${folderRankSql(email, page)}, 0) when 3 then 2 when 0 then 0 else 1 end))`;
}

// ----------------------------------------------------------- list branch

/**
 * The list filter's folder branch (`shared` and `all` scopes): UNCORRELATED, so
 * SQLite evaluates it once, in the style of `sharedIds`. The page's own folder
 * is reached through the closure from a folder holding one of the caller's
 * rows; the folder must be live, and so must the page's own folder, in the
 * same space as the row's folder. The page's space equals its folder's space
 * (a stale `folder_id` grants nothing). The subquery yields live page ids,
 * found on artifacts_folder_live (folder_id, space_id), so the same-space check
 * stays inside the one uncorrelated evaluation and the outer row is a
 * primary-key probe, like `sharedIds`. Trashed pages never list through this
 * branch: the list's trash branch is the caller's own personal space only. No `SCAN share_rows` or `SCAN folder_paths`: the rows come from
 * the grantee index and the closure's ancestor index.
 */
export function folderSharedIdsSql(email: string, commentsOnly = false): SQL {
  // page-read-ok: fragment the folder half of listFilterSql: yields page ids inside the guarded list statement
  const roleCond = commentsOnly
    ? sql` and sr.role in ('commenter', 'editor')`
    : sql``;
  return sql`${ART_ID} in (select pa.id
      from share_rows sr
      cross join folders f on f.id = sr.resource_id and f.deleted_at is null
      cross join folder_paths fp on fp.ancestor_id = sr.resource_id
      cross join folders pf on pf.id = fp.folder_id and pf.deleted_at is null and pf.space_id = f.space_id
      cross join artifacts pa on pa.folder_id = fp.folder_id and pa.space_id = pf.space_id and pa.deleted_at is null
      where sr.grantee_kind = 'email' and sr.grantee_id = ${email} and sr.resource_kind = 'folder'${roleCond})`;
}

// -------------------------------------------------------- holds a live grant

/**
 * Whether an address "holds a live grant": a `shares` row on a live page, or
 * an `email` share row on a live folder. The one existence fragment every
 * guest rule reads (sign-in, lapse, reactivation, outside default, agent
 * requests). `{email}` is a slot: a bound value or a column; it is
 * canonicalized here (lower, trim) on the probe side, so an index on either
 * table still serves the lookup.
 */
/** An `email` share row on a live folder: the folder half of every guest rule. */
// page-read-ok: fragment existence only (does an address hold a live folder row); no words
const FOLDER_ROW_HELD = `exists (select 1 from share_rows hr join folders hf on hf.id = hr.resource_id and hf.deleted_at is null and hf.kind <> 'sealed'
      where hr.resource_kind = 'folder' and hr.grantee_kind = 'email' and hr.grantee_id = lower(trim({email})))`;

/** A page in a sealed folder (memory): a grant on it counts for nothing (#1499). */
// page-read-ok: fragment the sealed rule for the grant fragments; existence only
const NOT_SEALED_PAGE = (id: string) =>
  `not exists (select 1 from artifacts sa join folders sf on sf.id = sa.folder_id and sf.kind = 'sealed' where sa.id = ${id})`;

// page-read-ok: fragment existence only: the guest rules' held-grant test; no words
const HOLDS_LIVE_GRANT = `(exists (select 1 from shares hs join artifacts ha on ha.id = hs.artifact_id
      where hs.email = {email} and ha.deleted_at is null and ${NOT_SEALED_PAGE("ha.id")})
    or ${FOLDER_ROW_HELD})`;

/** As above, but a `shares` row on a trashed page still counts (the lapse rule, which never read the page). */
// page-read-ok: fragment existence only: the guest lapse rule's held-grant test; no words
const HOLDS_GRANT_ANY_PAGE = `(exists (select 1 from shares hs where hs.email = {email} and ${NOT_SEALED_PAGE("hs.artifact_id")})
    or ${FOLDER_ROW_HELD})`;

/** The fragment for a drizzle query; `email` is a bound value or a column. */
export const holdsLiveGrantSql = (email: SQL): SQL =>
  fill(HOLDS_LIVE_GRANT, { email });

/**
 * The fragment for a raw D1 string; `emailExpr` is `?1`, `u.email`, ...
 * `trashedPages`: a `shares` row on a trashed page also counts, as the guest
 * lapse (`removeGuestIfUnshared`) has always read it; sign-in never does.
 */
export const holdsLiveGrantRaw = (
  emailExpr: string,
  opts: { trashedPages?: boolean } = {},
): string =>
  fillRaw(opts.trashedPages ? HOLDS_GRANT_ANY_PAGE : HOLDS_LIVE_GRANT, {
    email: emailExpr,
  });

/**
 * Whether any grant, page or live-folder row, names an address outside the
 * given domains (`domainsParam` is a bound JSON array of the domains, `?1`):
 * the first-read outside-sharing default's probe. Not a per-address check, so
 * it reads the tables itself, here, beside the fragment it mirrors.
 */
// page-read-ok: fragment existence only: an outside grant for the default-role rule; no words
export const anyOutsideGrantRaw = (domainsParam: string): string =>
  `select 1 as x from shares
      where lower(substr(email, instr(email, '@') + 1)) not in (select value from json_each(${domainsParam}))
        and ${NOT_SEALED_PAGE("shares.artifact_id")}
    union all
    select 1 as x from share_rows hr join folders hf on hf.id = hr.resource_id and hf.deleted_at is null and hf.kind <> 'sealed'
      where hr.resource_kind = 'folder' and hr.grantee_kind = 'email'
        and lower(substr(hr.grantee_id, instr(hr.grantee_id, '@') + 1)) not in (select value from json_each(${domainsParam}))
    limit 1`;

// --------------------------------------------------------- audience, counts

/**
 * 1 when any `email` row sits on a live folder above the page (any grantee).
 * The audience chips (`only_me`, `shared`) and the share panel read it.
 */
export function inheritedGrantExistsSql(page: PageRef = ARTIFACT): SQL {
  return sql`exists (select 1 ${fill(WALK, page)})`;
}

/**
 * The count of distinct grantees across the page's `shares` rows and the rows
 * on every live folder above it (a person with rows on both counts once).
 * A folder grantee who also holds a `shares` row on the page is counted by that
 * row only (`shares.email` is NOCASE, so the comparison ignores case).
 */
export function distinctGranteeCountSql(page: PageRef = ARTIFACT): SQL<number> {
  // page-read-ok: fragment a count of distinct grantees (no addresses): a number inside a guarded statement
  return sql<number>`((select count(*) from shares sc where sc.artifact_id = ${ART_ID})
    + (select count(distinct sr.grantee_id) ${fill(WALK, page)}
        and not exists (select 1 from shares s2 where s2.artifact_id = ${ART_ID} and s2.email = sr.grantee_id)))`;
}

// ---------------------------------------------------------------- notices

/**
 * Every (page, address) pair held above viewer, as a derived table
 * `(artifact_id, email, created_at)`: the page's own `shares` rows above
 * viewer (an Editor: a stored Commenter is a viewer row), and each Editor
 * `email` row on a live folder, spread over the live pages below it in the
 * folder's own space (the page's own folder live too). A pair held both ways
 * is one row, with the newer time. The guest-share notices (GUEST_SHARE and
 * myGuestShares) read it, so a guest let in through a folder is named on every
 * page they now read as a viewer.
 */
// page-read-ok: fragment the guest-share notice's grant list; embedded in notices statements that carry readsSharesSql and the sealed rule
export const ABOVE_VIEWER_GRANTS = `(select artifact_id, email, max(created_at) as created_at from (
    select s.artifact_id as artifact_id, s.email as email, s.created_at as created_at
      from shares s where s.role <> 'viewer' and ${NOT_SEALED_PAGE("s.artifact_id")}
    union all
    select a.id, sr.grantee_id, sr.created_at
      from share_rows sr
      join folders f on f.id = sr.resource_id and f.deleted_at is null and f.kind <> 'sealed'
      join folder_paths fp on fp.ancestor_id = sr.resource_id
      join folders pf on pf.id = fp.folder_id and pf.deleted_at is null and pf.space_id = f.space_id
      join artifacts a on a.folder_id = fp.folder_id and a.space_id = f.space_id and a.deleted_at is null
      where sr.resource_kind = 'folder' and sr.grantee_kind = 'email' and sr.role = 'editor')
    group by artifact_id, email)`;

// ------------------------------------------------------- mention candidates

/**
 * The addresses named by a page's own `shares` rows and by `email` rows on the
 * live folders above it, lowercased, as raw SQL (`email` column). `artifactId`
 * is a SQL expression for the page's id (`?1`). Ordering hints for the mention
 * list read it: access itself still goes through `accessLevels`.
 */
// page-read-ok: fragment the page's grantees as a subquery of a guest check (existence); embedded, no words
export const pageGranteesRaw = (artifactId: string): string =>
  `select lower(ps.email) as email from shares ps where ps.artifact_id = ${artifactId}
   union
   select lower(sr.grantee_id) as email ${fillRaw(WALK, {
     space: `(select pa.space_id from artifacts pa where pa.id = ${artifactId})`,
     folder: `(select pa.folder_id from artifacts pa where pa.id = ${artifactId})`,
   })}`;

// -------------------------------------------------------------- shared by

/**
 * The user id that shared page `artifactId` with `email` through a folder row:
 * the `created_by` of the row on the nearest live folder above it (null when
 * none). `sharedByName` falls back to it for a guest let in by a folder row.
 * Direct-only otherwise: the page's own `shares` row is read by the caller.
 */
export function folderSharerSql(
  email: string,
  artifactId: string,
): SQL<string | null> {
  const page: PageRef = {
    space: sql`(select pa.space_id from artifacts pa where pa.id = ${artifactId})`,
    folder: sql`(select pa.folder_id from artifacts pa where pa.id = ${artifactId})`,
  };
  return sql<
    string | null
  >`(select sr.created_by ${fill(WALK, page)} and sr.grantee_id = ${email} order by fp.distance limit 1)`;
}

/**
 * A guest among a page's grantees (`artifactId` is a SQL expression for the
 * page): the grantees come first and each looks its user up by the unique email
 * index (`users.email` is NOCASE and stays the indexed operand), never a scan
 * of users per page.
 */
export const pageGranteeIsGuestRaw = (artifactId: string): string =>
  `exists (select 1 from (${pageGranteesRaw(artifactId)}) g
            join users u on u.email = g.email where u.role = 'guest')`;

/** The pages in space ?1 that a list entry covers for receiver ?2 (count). */
export const SPACE_COVER_COUNT_SQL = `select count(*) as n from artifacts a
      where a.space_id = ?1 and a.deleted_at is null and a.visibility != 'public'
        and exists (select 1 from versions v where v.artifact_id = a.id and v.created_by = ?2
                    and (v.agent_name is not null or v.agent_via is not null))
        and not ${pageGranteeIsGuestRaw("a.id")}
        and ${notSealedRaw("a")}`;

/**
 * ABOVE_VIEWER_GRANTS for one owner's pages, as a derived table
 * `guest_share(artifact_id, email, created_at)` starting from the owner's live
 * artifacts and walking to rows by key. Sealed pages excluded.
 */
export const ownerGrantsSql = (ownerId: string) => sql`(
  select s.artifact_id as artifact_id, s.email as email, s.created_at as created_at
    from artifacts a
    join shares s on s.artifact_id = a.id and s.role <> 'viewer'
    where a.owner_id = ${ownerId} and a.deleted_at is null and ${sql.raw(notSealedRaw("a"))}
  union all
  select a.id, sr.grantee_id, sr.created_at
    from artifacts a
    cross join folder_paths fp on fp.folder_id = a.folder_id
    cross join folders f on f.id = fp.ancestor_id and f.deleted_at is null and f.space_id = a.space_id
    cross join folders pf on pf.id = fp.folder_id and pf.deleted_at is null and pf.space_id = f.space_id
    cross join share_rows sr on sr.resource_kind = 'folder' and sr.resource_id = f.id
      and sr.grantee_kind = 'email' and sr.role = 'editor'
    where a.owner_id = ${ownerId} and a.deleted_at is null and a.folder_id is not null
      and ${sql.raw(notSealedRaw("a"))}
  ) as guest_share`;

/** Guests (any status) with live non-sealed artifacts in their personal space. */
export const GUEST_OWNERS_SQL = `select u.id as userId, u.email as email, u.status as status, count(*) as artifacts
  from users u join artifacts a on a.space_id = u.id and a.owner_id = u.id
  where u.role = 'guest' and a.deleted_at is null and ${notSealedRaw("a")}
  group by u.id
  order by artifacts desc, u.email
  limit ?1`;
