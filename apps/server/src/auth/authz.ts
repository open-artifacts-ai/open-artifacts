import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeEmail } from "@oa/auth-core";
import {
  type AccessLevel,
  type CapReason,
  DATA_EDITORS_ONLY_MESSAGE,
  type ListQuery,
  type Member,
  type ShareRole,
  type SpaceRole,
  type Visibility,
  VisibilitySchema,
} from "@oa/shared";
import {
  type AnyColumn,
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias, SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import type { Context } from "hono";
import { type EffectivePlan, planError } from "../billing/plan.js";
import { getDb } from "../db/client.js";
import {
  artifacts,
  directoryMembers,
  orgGroupMappings,
  shares,
  spaceMembers,
  spaces,
} from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import {
  commenterPathSql,
  folderSharedIdsSql,
  mergedLevelRankSql,
  mergedShareRoleSql,
} from "./grants.js";
import {
  type CanCtx,
  can,
  capsOf,
  capsReads,
  dataWritersOf,
  decide,
  editorsOnlyRefusal,
  isTeamRole,
  liftsPlanCap,
  orgCan,
  type PolicyAction,
  planRefuses,
  sealedRefuses,
  TEAM_ROLES,
} from "./policy.js";
import { notSealedPageSql, notSealedRaw, sealedSql } from "./sealed.js";

/** The sealed rule's SQL lives in sealed.ts; re-exported for the importers of authz. */
export {
  notSealedPageSql,
  notSealedRaw,
  notSealedSql,
  sealedOkRaw,
  sealedOkSql,
  sealedRaw,
  sealedSql,
} from "./sealed.js";

/** Roles that see `team` artifacts (defined in policy.ts). */
export { TEAM_ROLES };

export type Caller =
  | {
      kind: "user";
      user: Member;
      /** Guest or restricted cap (P2 authConfig, P3 restriction); absent = none. */
      cap?: CapReason | null;
    }
  | { kind: "anonymous" };
export type ArtifactRow = typeof artifacts.$inferSelect;

// "manager" (hosted M1 contract) is never produced yet; P3 sets its semantics.
const RANK: Record<AccessLevel, number> = {
  viewer: 1,
  editor: 2,
  manager: 3,
  owner: 3,
};

/**
 * The caller's cap travels on the Member object itself, under a symbol key:
 * copies (`{ ...user }`) keep it, JSON and zod output never show it. Whoever
 * loads a user for a request (session, PAT, OAuth, MCP) sets it with
 * `withCap`; every Caller is built by `callerOf`, never a literal.
 */
export const CAP: unique symbol = Symbol("oa.cap");
export type CappedMember = Member & { [CAP]?: CapReason | null };

/** Marks `m` with its cap (null = uncapped) and returns it. */
export function withCap<M extends Member>(m: M, cap: CapReason | null): M {
  (m as CappedMember)[CAP] = cap;
  return m;
}

/**
 * Hosted billing: the instance's plan as this request's user load read it
 * (billing/plan.ts), under its own symbol key like CAP. Null or absent off
 * hosted. The org owner is never capped by it; their team actions read it.
 */
export const PLAN: unique symbol = Symbol("oa.plan");
type PlannedMember = Member & { [PLAN]?: EffectivePlan | null };

/** Marks `m` with the instance's plan and returns it. */
export function withPlan<M extends Member>(
  m: M,
  plan: EffectivePlan | null,
): M {
  (m as PlannedMember)[PLAN] = plan;
  return m;
}

/** The plan the member was loaded with, or null (self-hosted, or none read). */
export const planOfMember = (
  m: Member | null | undefined,
): EffectivePlan | null => (m ? ((m as PlannedMember)[PLAN] ?? null) : null);

/** The plan lock this member was loaded with is a suspension. */
export const suspendedMember = (m: Member | null | undefined): boolean =>
  isSuspended(planOfMember(m));

/**
 * The plan is locked and billing's status is suspended. Keyed on the status,
 * not the lock reason: the outage rule (last good read over 7 days old)
 * reports billing_unreachable and would mask a suspension.
 */
export const isSuspended = (plan: EffectivePlan | null | undefined): boolean =>
  plan?.status === "suspended" && !!plan.lock;

/** The one way to build a Caller: carries the member's cap. */
export function callerOf(m: Member | null | undefined): Caller {
  if (!m) return { kind: "anonymous" };
  // Fail closed: a member that didn't come through getUser (a response-only
  // toMember) has no known cap and must never become a caller.
  if (!(CAP in m)) throw new Error("member without cap");
  return { kind: "user", user: m, cap: (m as CappedMember)[CAP] ?? null };
}

export function caller(c: Context<AppEnv>): Caller {
  return callerOf(c.var.user);
}

/** The signed-in user, or 401. */
export function requireUser(c: Context<AppEnv>): Member {
  const user = c.var.user;
  if (!user) throw new ApiError("unauthorized", "Login required");
  return user;
}

/**
 * Interactive cookie sessions: a Cloudflare Access sign-in (self-host),
 * Google, another linked provider (#3087) or an email code. Never "pat" (or
 * any bearer token).
 */
const INTERACTIVE: ReadonlySet<string> = new Set([
  "access",
  "google",
  "microsoft",
  "github",
  "apple",
  "code",
]);

/**
 * Whether the request is a signed-in person in a browser: an interactive
 * cookie session and no Authorization header, so never a PAT, an MCP grant
 * or an AI agent's token, whoever holds it. Directory disconnect and member
 * erase (#1204) require it.
 */
export function interactiveSession(c: Context<AppEnv>): boolean {
  const m = c.get("authMethod");
  return (
    !!m && INTERACTIVE.has(m) && c.req.header("authorization") === undefined
  );
}

export const callerEmail = (u: Member) => normalizeEmail(u.email);

/**
 * Spec §6.5 rev 2 as P3's decision table (policy.ts `decide`), fed by one
 * statement: the artifact, its space, the caller's share and space role. In
 * a personal space this is today's rules exactly: deleted → null (unless the
 * owner and `allowDeleted`, for undelete); owner → owner; share for the
 * caller's email → share.role; team + owner/admin/member → viewer; public →
 * viewer; else null. Admins get no implicit access to private artifacts.
 */
export async function accessLevel(
  env: Env,
  c: Caller,
  artifactId: string,
  opts: { allowDeleted?: boolean } = {},
): Promise<Access | null> {
  // The policy gate (route-policy.ts) already loaded this row for this
  // request: reuse it once instead of a second D1 statement.
  const cache = prefetched.getStore();
  const key = accessKey(c, artifactId, opts);
  if (cache?.has(key)) {
    const hit = cache.get(key) ?? null;
    cache.delete(key);
    return hit;
  }
  return loadAccess(env, c, artifactId, opts);
}

export type Access = {
  level: AccessLevel;
  artifact: ArtifactRow;
  personal: boolean;
  /** The merged grant word (page row and folder rows, highest by rank). */
  shareRole: ShareRole | null;
  /** Any grant path's word is `commenter` (what a capped guest comments through). */
  commenterPath: boolean;
  /** The page's folder is sealed (memory): see CanCtx.sealed. */
  sealed: boolean;
  spaceRank: number;
};
const prefetched = new AsyncLocalStorage<Map<string, Access | null>>();
const accessKey = (c: Caller, id: string, opts: { allowDeleted?: boolean }) =>
  `${c.kind === "user" ? `u:${c.user.id}:${c.cap ?? ""}` : "anon"}|${id}|${opts.allowDeleted ? 1 : 0}`;

/**
 * Runs `fn` with a per-request access cache. Within it, `authorize(...,
 * { prefetch: true })` seeds the cache so the handler's own access check (same
 * caller, artifact and allowDeleted) costs no second D1 statement; each seeded
 * entry is used once.
 */
export function withAccessCache<T>(fn: () => Promise<T>): Promise<T> {
  return prefetched.run(new Map(), fn);
}

/**
 * Whether the policy gate already resolved `artifactId` for this user in this
 * request, and if so whether its folder is sealed (a sealed page only
 * resolves for its personal owner). undefined: not resolved, ask D1.
 */
export function resolvedSealed(
  userId: string,
  artifactId: string,
): boolean | undefined {
  return prefetched.getStore()?.get(`seen|${userId}|${artifactId}`)?.sealed;
}

async function loadAccess(
  env: Env,
  c: Caller,
  artifactId: string,
  opts: { allowDeleted?: boolean },
): Promise<Access | null> {
  return accessOf(c, await accessQuery(env, c, artifactId), opts);
}

/** The one statement that reads an artifact, its space, the caller's share and space rank. */
export function accessQuery(env: Env, c: Caller, artifactId: string) {
  const db = getDb(env);
  const user = c.kind === "user" ? c.user : null;
  const email = user ? callerEmail(user) : null;
  // page-read-ok: system the access check itself: reads the row, the caller's share and space rank that decide() turns into a level; it is how every other guard is built
  return db
    .select({
      a: artifacts,
      // The merged grant: the page's share row and the caller's rows on the
      // live folders above it (auth/grants.ts).
      shareRole: mergedShareRoleSql(email),
      commenterPath: commenterPathSql(email),
      // One column read: "P is sealed" is "P's folder has kind = 'sealed'".
      // Not tied to the folder being live: a sealed page stays sealed.
      sealed: sealedSql(),
      kind: spaces.kind,
      publicLinks: spaces.publicLinks,
      // Effective rank includes the space's all-members grant when eligible.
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
        // No email → never matches a share.
        email ? eq(shares.email, email) : sql`0`,
      ),
    )
    .where(eq(artifacts.id, artifactId))
    .limit(1);
}

export type AccessRows = Awaited<ReturnType<typeof accessQuery>>;

export function accessOf(
  c: Caller,
  rows: AccessRows,
  opts: { allowDeleted?: boolean },
): Access | null {
  const row = rows[0];
  if (!row) return null;
  const space: SpaceInput = {
    kind: row.kind,
    publicLinks: row.publicLinks,
    allMembersRole: null, // Already included in spaceRank.
    role: RANK_ROLE[row.spaceRank] ?? null,
  };
  // Memory is its owner's alone. A share row, a folder row, a visibility or a
  // role on a sealed page is inconsistent data (the writers refuse them): it
  // fails closed, so no non-owner reaches it by any path (#1499).
  const level = sealedForNonOwner(c, row.a, !!row.sealed, space.kind)
    ? null
    : rowLevel(c, row.a, row.shareRole, space, opts);
  return level
    ? {
        level,
        artifact: row.a,
        personal: space.kind !== "shared",
        shareRole: row.shareRole,
        commenterPath: row.commenterPath === 1,
        sealed: !!row.sealed,
        spaceRank: row.spaceRank,
      }
    : null;
}

/** A sealed page read by anyone but its personal owner: no access at all. */
function sealedForNonOwner(
  c: Caller,
  a: ArtifactRow,
  sealed: boolean,
  spaceKind: string | null,
): boolean {
  if (!sealed) return false;
  return !(
    c.kind === "user" &&
    !!c.user.id &&
    spaceKind !== "shared" &&
    a.spaceId === c.user.id
  );
}

/**
 * accessLevel for many callers on one artifact in a few D1 round trips (a
 * batch of up to 50 statements each) instead of one per caller. No request
 * cache: it is for background writers (the inbox).
 */
export async function accessLevels(
  env: Env,
  callers: Caller[],
  artifactId: string,
): Promise<(Access | null)[]> {
  const out: (Access | null)[] = [];
  for (let i = 0; i < callers.length; i += 50) {
    const chunk = callers.slice(i, i + 50);
    const qs = chunk.map((c) => accessQuery(env, c, artifactId));
    const res =
      qs.length === 1
        ? [await qs[0]]
        : await getDb(env).batch(
            qs as unknown as [(typeof qs)[0], ...typeof qs],
          );
    for (const [j, c] of chunk.entries())
      out.push(accessOf(c, res[j] as AccessRows, {}));
  }
  return out;
}

/** An artifact's space as decide() reads it; a missing row reads as personal. */
export type SpaceInput = {
  kind: string | null;
  publicLinks: number | null;
  allMembersRole: string | null;
  /** The caller's max role from space_members and Every-space mappings. */
  role: SpaceRole | null;
};

export const RANK_ROLE: Record<number, SpaceRole> = {
  1: "viewer",
  2: "editor",
  3: "manager",
};

/** The caller's level on an already-loaded row and its space. */
export function rowLevel(
  c: Caller,
  a: ArtifactRow,
  shareRole: string | null,
  space: SpaceInput,
  opts: { allowDeleted?: boolean } = {},
): AccessLevel | null {
  const user = c.kind === "user" ? c.user : null;
  return decide({
    caller: user ? { id: user.id, orgRole: user.role } : null,
    cap: capOfCaller(c),
    artifact: {
      spaceId: a.spaceId ?? "",
      spaceKind: space.kind === "shared" ? "shared" : "personal",
      visibility: visibilityOf(a.visibility),
      deleted: a.deletedAt != null,
    },
    space: {
      publicLinks: space.publicLinks === 1,
      allMembersRole: space.allMembersRole as SpaceRole | null,
    },
    spaceRole: space.role,
    shareRole:
      shareRole === "viewer" ||
      shareRole === "commenter" ||
      shareRole === "editor"
        ? shareRole
        : null,
    allowDeleted: opts.allowDeleted === true,
  });
}

/** A space role's rank in SQL; anything unknown is 0 (fail closed, as decide). */
const rankSql = (role: SQL) =>
  sql`(case ${role} when 'viewer' then 1 when 'editor' then 2 when 'manager' then 3 else 0 end)`;

/**
 * The caller's Every-space rank: the max org mapping role over their groups,
 * resolved at read time. Uncorrelated, so SQLite evaluates it once per
 * statement; CROSS JOIN keeps org_group_mappings (a handful of rows) outer,
 * each probing directory_members by its primary key.
 */
const everyRankSql = (userId: string) =>
  sql`coalesce((select max(${rankSql(sql`ogm.role`)}) from ${orgGroupMappings} ogm
    cross join ${directoryMembers} dm on dm.group_id = ogm.group_id and dm.user_id = ${userId}), 0)`;

/**
 * The caller's role rank (0 to 3) in the artifact's space, without
 * allMembersRole: the max over their space_members rows (manual and sync) and
 * their Every-space rank. Callers apply it to shared spaces only.
 */
function spaceRankSql(
  userId: string,
  spaceId: SQL = sql`${artifacts.spaceId}`,
): SQL<number> {
  return sql<number>`max(
    coalesce((select max(${rankSql(sql`sm.role`)}) from ${spaceMembers} sm
      where sm.space_id = ${spaceId} and sm.user_id = ${userId}), 0),
    ${everyRankSql(userId)})`;
}

/** The tables levelOver reads: `artifacts`, its `spaces` row and the caller's `shares` row. */
type LevelTables = {
  a: Record<
    "id" | "spaceId" | "folderId" | "visibility" | "deletedAt",
    AnyColumn
  >;
  s: Record<"id" | "kind" | "allMembersRole", AnyColumn>;
  sh: Record<"artifactId" | "email" | "role", AnyColumn>;
};
const OUTER_TABLES: LevelTables = { a: artifacts, s: spaces, sh: shares };
/** The guard's page columns for the folder-row walk: only its private `pc_a`. */
const guardPageRef = {
  space: sql.raw('"pc_a"."space_id"'),
  folder: sql.raw('"pc_a"."folder_id"'),
};

/** roleRankSql over a given `spaces.all_members_role` column. */
function roleRankOver(
  c: Caller,
  spaceId: SQL,
  allMembersRole: SQL,
): SQL<number> {
  if (c.kind !== "user" || !c.user.id) return sql<number>`0`;
  return isTeamRole(c.user.role) && !capsReads(capOfCaller(c))
    ? sql<number>`max(${spaceRankSql(c.user.id, spaceId)}, ${rankSql(allMembersRole)})`
    : spaceRankSql(c.user.id, spaceId);
}

/**
 * The caller's full role rank in a shared space (0 to 3): spaceRankSql plus
 * `spaces.all_members_role` for uncapped members (decide's allMembers). The
 * space is `spaces` (joined), its id `spaceId`. Lists and checkListSpace
 * share it.
 */
export function roleRankSql(
  c: Caller,
  spaceId: SQL = sql`${artifacts.spaceId}`,
): SQL<number> {
  return roleRankOver(c, spaceId, sql`${spaces.allMembersRole}`);
}

/**
 * The caller's level per row, as a CASE over `artifacts`, `spaces` (joined on
 * space_id) and `shares` (the caller's share, joined): decide() in SQL, so a
 * list or search reads its levels in the same statement. Null = no access.
 * `CASE x WHEN` evaluates the correlated role once per row.
 */
export function levelSql(
  c: Caller,
  opts: { allowDeleted?: boolean } = {},
): SQL<AccessLevel | null> {
  return levelOver(c, OUTER_TABLES, opts);
}

/**
 * levelSql over the given tables: the statement's own `artifacts`, `spaces`
 * and `shares` (levelSql), or private aliases of them (pageCanSql), so the
 * level never binds a name of an enclosing statement.
 */
function levelOver(
  c: Caller,
  t: LevelTables,
  opts: { allowDeleted?: boolean } = {},
): SQL<AccessLevel | null> {
  const user = c.kind === "user" && c.user.id ? c.user : null;
  const capped = capOfCaller(c) != null;
  const member = user !== null && isTeamRole(user.role);
  // The cap lowers every level to viewer (decide).
  const lv = (l: AccessLevel) => sql.raw(`'${capped ? "viewer" : l}'`);
  const shared = sql`${t.s.kind} = 'shared'`;
  const role = roleRankOver(c, sql`${t.a.spaceId}`, sql`${t.s.allMembersRole}`);
  // The merged grant (page row and folder rows), never the two-value CASE on
  // `shares.role` alone: a folder row's `commenter` would rank 0 under it.
  // Over the guard's private aliases the page row is `pc_sh.role` and the
  // folder rows hang off `pc_a` alone (no name of the enclosing statement).
  const share = mergedLevelRankSql(
    user ? callerEmail(user) || null : null,
    t === OUTER_TABLES ? undefined : guardPageRef,
    sql`${t.sh.role}`,
  );
  // No space role: a share, then team (uncapped members), then a public link.
  const rest = sql`case ${share} when 2 then ${lv("editor")} when 1 then ${lv("viewer")} else case
    ${member && !capsReads(capOfCaller(c)) ? sql`when ${t.a.visibility} = 'team' then 'viewer'` : sql``}
    when ${t.a.visibility} = 'public' then 'viewer'
    end end`;
  // Trash: the personal owner, or a shared space's manager; never capped.
  const trash =
    opts.allowDeleted && user && !capped
      ? sql`case when ${shared} then (case when ${role} = 3 then 'manager' end)
          when ${t.a.spaceId} = ${user.id} then 'owner' end`
      : sql`null`;
  // A sealed page is its personal owner's alone (see accessOf): any other
  // caller reads nothing, whatever rows, roles or visibility say.
  const notOwner = user ? sql`${t.a.spaceId} is not ${user.id}` : sql`1`;
  return sql<AccessLevel | null>`(case
    when ${sealedSql(t === OUTER_TABLES ? undefined : guardPageRef.folder)} and ${notOwner} then null
    when ${t.a.deletedAt} is not null then ${trash}
    when ${shared} then (case ${role} when 3 then ${lv("manager")} when 2 then ${lv("editor")}
      when 1 then (case when ${share} = 2 then ${lv("editor")} else ${lv("viewer")} end)
      else ${rest} end)
    ${user ? sql`when ${t.a.spaceId} = ${user.id} then ${lv("owner")}` : sql``}
    else ${rest} end)`;
}

/**
 * What a signed-out visitor may be served (rule 12: public surfaces read
 * visibility directly, and this is how): public, live and not sealed (a
 * sealed page is never public, whatever a stray row says). It is exactly
 * `levelSql({ kind: "anonymous" }) is not null` and policy's
 * isPubliclyServable (page-can.parity.test.ts holds the three together).
 * `alias` is the table's alias in the statement.
 */
export const publicServableRaw = (alias = "artifacts"): string =>
  `${alias}.visibility = 'public' and ${alias}.deleted_at is null and ${notSealedRaw(alias)}`;
/** publicServableRaw for a drizzle statement over `artifacts`. */
export const publicServableSql = (): SQL =>
  sql`${artifacts.visibility} = 'public' and ${artifacts.deletedAt} is null and not ${sealedSql()}`;

/**
 * The actions pageCanSql can decide: the read-type ones. can() allows every
 * one of them whenever the caller has any level (a plan lock and a cap never
 * refuse a read), so each is "levelSql is not null". Write actions are
 * deliberately not here: they do not compile.
 */
const READ_ACTIONS = [
  "view",
  "versions",
  "version.file",
  "thumbnail.read",
  "content.mint",
  "data.read",
  "events",
  "subscribe",
  "comments.read",
] as const satisfies readonly PolicyAction[];
export type PageReadAction = (typeof READ_ACTIONS)[number];

/** The inner query's own table names: the guard never binds a name of its enclosing statement. */
const GUARD_ALIASES = { a: "pc_a", s: "pc_s", sh: "pc_sh" } as const;
const GUARD_TABLES: LevelTables = {
  a: alias(artifacts, GUARD_ALIASES.a),
  s: alias(spaces, GUARD_ALIASES.s),
  sh: alias(shares, GUARD_ALIASES.sh),
};
/** One qualified column (`alias.col`, either part optionally quoted), nothing else. */
const OUTER_COLUMN =
  /^(?:"([^"]+)"|([a-z_][a-z0-9_]*))\.(?:"([^"]+)"|([a-z_][a-z0-9_]*))$/i;

/**
 * The outer page id as SQL text: one qualified column of the enclosing
 * statement, no parameter, and neither part a private alias of the guard
 * (`pc_*`). Anything else could resolve inside the guard's own query.
 */
function outerPageId(who: string, q: { sql: string; params: unknown[] }) {
  const m = OUTER_COLUMN.exec(q.sql.trim());
  const [table, column] = [m?.[1] ?? m?.[2], m?.[3] ?? m?.[4]];
  if (!m || q.params.length > 0 || !table || !column)
    throw new Error(`${who}: the page id must be one qualified column`);
  if (/^pc_/i.test(table) || /^pc_/i.test(column))
    throw new Error(`${who}: the page id names a private alias of the guard`);
  return q.sql.trim();
}

/**
 * 1 when caller `c` may take read-type `action` on the page whose id is the
 * SQL expression `pageId`, exactly as authorize() decides (levelOver is
 * decide() in SQL; can() allows every read at any level). A correlated
 * predicate for statements keyed by another table (asks, inbox, follows,
 * listens, versions): the guard and the words it releases then come from one
 * statement. The guard's own query reads only private aliases (`pc_a`,
 * `pc_s`, `pc_sh`), so `pageId` is one qualified column of the OUTER
 * statement under any of its names (`a.id`, `shares.artifact_id`,
 * `artifacts.id`) and cannot resolve to the guard's own rows; an expression
 * that is not a single column, or that names a private alias, is refused.
 * Lists over `artifacts` itself use listFilterSql + levelSql.
 */
export function pageCanSql(
  c: Caller,
  pageId: SQL,
  action: PageReadAction,
): SQL<number> {
  if (!READ_ACTIONS.includes(action))
    throw new Error(`pageCanSql does not decide "${action}"`);
  const outer = outerPageId(
    "pageCanSql",
    new SQLiteAsyncDialect().sqlToQuery(pageId),
  );
  const { a, s, sh } = GUARD_TABLES;
  const user = c.kind === "user" && c.user.id ? c.user : null;
  const email = user ? callerEmail(user) : null;
  // Wrapped once more: drizzle un-qualifies the columns it finds at the top
  // level of a single-table select field, and these must stay qualified.
  // page-read-ok: system the guard's own existence query: it reads only its private aliases (pc_a, pc_s, pc_sh) and the folder rows to decide a level, and releases no words
  const exists = sql`exists (select 1 from artifacts ${sql.raw(GUARD_ALIASES.a)}
    left join spaces ${sql.raw(GUARD_ALIASES.s)} on ${s.id} = ${a.spaceId}
    left join shares ${sql.raw(GUARD_ALIASES.sh)} on ${sh.artifactId} = ${a.id}
      and ${email ? sql`${sh.email} = ${email}` : sql`0`}
    where ${a.id} = ${sql.raw(outer)} and ${levelOver(c, GUARD_TABLES)} is not null)`;
  return sql<number>`${exists}`;
}

/**
 * pageCanSql for env.DB.prepare statements: the predicate and its positional
 * (`?`) parameters. `pageIdSql` is trusted SQL text for one qualified column
 * of the enclosing statement (`k.artifact_id`, `shares.artifact_id`), never
 * user input. Statements that number their own parameters (`?1`) must switch
 * to positional ones: SQLite numbers a bare `?` after the highest `?N` it has
 * seen.
 */
export function pageCanQuery(
  _env: Env,
  c: Caller,
  pageIdSql: string,
  action: PageReadAction,
): { sql: string; params: unknown[] } {
  const outer = outerPageId("pageCanQuery", { sql: pageIdSql, params: [] });
  const q = new SQLiteAsyncDialect().sqlToQuery(
    pageCanSql(c, sql.raw(outer), action),
  );
  return { sql: q.sql, params: q.params };
}

/** Comment access independent of a direct share. The policy applies caller caps separately. */
export function inheritedCommentAccess(
  c: Caller,
  visibility: string,
  spaceRank: number,
): boolean {
  return (
    spaceRank > 0 ||
    visibility === "public" ||
    (visibility === "team" && c.kind === "user" && isTeamRole(c.user.role))
  );
}

/**
 * A sealed folder's page is never team or public (memory, #1218): 403
 * sealed_folder for any visibility but private, for a publish that carries
 * visibility and for the settings PATCH. The caller already holds access (the
 * `authorize` that produced `r` passed), so the refusal names its reason.
 */
export function refuseSealedVisibility(
  r: Pick<Access, "sealed">,
  visibility: string | undefined,
): void {
  if (r.sealed && visibility !== undefined && visibility !== "private")
    throw new ApiError(
      "sealed_folder",
      "This page is in a sealed folder and stays private",
    );
}

/**
 * `inheritedCommentAccess` per row, over `artifacts` and `spaces` (joined): the
 * SQL form of the function above (1 or 0). Held to it by the caps parity test.
 */
export function inheritedCommentAccessSql(c: Caller): SQL<number> {
  const member = c.kind === "user" && isTeamRole(c.user.role);
  const rank =
    c.kind === "user" && c.user.id
      ? sql`(case when ${spaces.kind} = 'shared' then ${roleRankSql(c)} else 0 end)`
      : sql`0`;
  return sql<number>`(case when ${rank} > 0 or ${artifacts.visibility} = 'public'
    ${member ? sql`or ${artifacts.visibility} = 'team'` : sql``} then 1 else 0 end)`;
}

/** The levels that may read an artifact's share list (GET R.shares). */
const SHARE_LEVELS = (["owner", "manager", "editor", "viewer"] as const).filter(
  (l) => can(l, "share", { cap: null, personal: true }),
);

/**
 * Whether `user`'s roles let them read the share list, over levelSql's joins.
 * Under no cap: a cap reads every level as viewer, and a restricted member
 * still owns their personal artifacts (Me.notices.guestShares).
 */
export const readsSharesSql = (user: Member): SQL =>
  inArray(levelSql({ kind: "user", user }), SHARE_LEVELS);

/**
 * A viewer's first-thumbnail right (can "thumbnail.write" with
 * firstThumbnail): through a share, or team access on a team artifact.
 */
export function firstThumbnailEligible(
  c: Caller,
  a: ArtifactRow,
  shared: boolean,
): boolean {
  if (c.kind !== "user") return false;
  return shared || (a.visibility === "team" && isTeamRole(c.user.role));
}

/** The caller's cap: the one source both decide() and can() read. */
export const capOfCaller = (c: Caller): CapReason | null =>
  c.kind === "user" ? (c.cap ?? null) : null;

/**
 * Whether `actor` may act on an org owner or admin: members.manageAdmins
 * under the actor's cap (the uncapped owner only, #475). A member without a
 * cap throws (callerOf), so it fails closed.
 */
export const managesAdmins = (actor: Member): boolean =>
  orgCan(actor, "members.manageAdmins", { cap: capOfCaller(callerOf(actor)) });

const VISIBILITIES: ReadonlySet<string> = new Set(VisibilitySchema.options);
/** A stored visibility, or "private" when the row holds anything else (fail closed). */
const visibilityOf = (v: string): Visibility =>
  VISIBILITIES.has(v) ? (v as Visibility) : "private";

/**
 * The context `can` needs for one caller and artifact. `plan`: the
 * instance's plan when the caller carries none (anonymous callers; the
 * runtime gate reads it for their writes).
 */
export function canCtx(
  c: Caller,
  a: ArtifactRow,
  plan?: EffectivePlan | null,
): CanCtx {
  const p = c.kind === "user" ? planOfMember(c.user) : (plan ?? null);
  return {
    cap: capOfCaller(c),
    personal: true,
    anonymous: c.kind !== "user",
    // The one read of the stored columns (fail closed, #681).
    dataWriters: dataWritersOf(a),
    plan: p?.lock?.mode ?? null,
    suspended: isSuspended(p),
  };
}

/**
 * The CanCtx for a caller and the Access that `authorize()` or `accessLevel()`
 * returned: the merged grant (`shareRole`, `commenterPath`) and
 * `inheritedCommentAccess` from the row, so every `comments.write` check reads
 * the same inputs (How access resolves, rule 6). Every ad-hoc ctx builder
 * calls this instead of spreading fields by hand.
 */
export function accessCtx(
  c: Caller,
  r: Access,
  plan?: EffectivePlan | null,
): CanCtx {
  return {
    ...canCtx(c, r.artifact, plan),
    personal: r.personal,
    shareRole: r.shareRole,
    commenterPath: r.commenterPath,
    sealed: r.sealed,
    inheritedCommentAccess: inheritedCommentAccess(
      c,
      r.artifact.visibility,
      r.spaceRank,
    ),
  };
}

/**
 * The refusal when only the plan lock stops `action`: 403 plan_required or
 * plan_read_only (a clear code, not 404: the caller can see the artifact).
 */
export function planRefusal(
  c: Caller,
  level: AccessLevel | null,
  action: PolicyAction,
  ctx: CanCtx,
  plan?: EffectivePlan | null,
): ApiError | null {
  if (!level || !planRefuses(action, ctx)) return null;
  if (!can(level, action, { ...ctx, plan: null })) return null;
  const p = c.kind === "user" ? planOfMember(c.user) : (plan ?? null);
  return p?.lock ? planError(p.lock) : null;
}

/**
 * #681: the error for a data.write `can` refused. A refusal caused by
 * dataWriters "editors" alone is 403 data_editors_only, unless the artifact
 * lacks db (capability_denied, the runtime gate's order); anything else is
 * null (the caller's usual 404 or 401).
 */
export function dataWriteRefusal(
  level: AccessLevel | null,
  ctx: CanCtx,
  a: Pick<ArtifactRow, "capabilities">,
): ApiError | null {
  if (!editorsOnlyRefusal(level, ctx)) return null;
  if (!capsOf(a.capabilities).db)
    return new ApiError(
      "capability_denied",
      'This artifact did not declare the "db" capability',
    );
  return new ApiError("data_editors_only", DATA_EDITORS_ONLY_MESSAGE);
}

/**
 * `c` without the billing plan cap when `action` is sharing (share, unshare,
 * visibility); `c` itself otherwise. Sharing is free on every plan.
 */
export const sharingCaller = (c: Caller, action: PolicyAction): Caller =>
  c.kind === "user" &&
  liftsPlanCap(c.cap ?? null, suspendedMember(c.user), action)
    ? { ...c, cap: null }
    : c;

/**
 * The ctx `authorize()` checks `can()` with, from the caller it normalized
 * (`sharingCaller`) and the Access it loaded. `extra` only adds the thumbnail
 * floor: who the caller is and who may write data always come from the row.
 */
export function actionCtx(
  c: Caller,
  r: Access,
  extra?: { firstThumbnail?: boolean },
): CanCtx {
  const base = canCtx(c, r.artifact);
  return {
    ...accessCtx(c, r),
    ...extra,
    anonymous: base.anonymous,
    dataWriters: base.dataWriters,
  };
}

/**
 * The artifact and the caller's level if they may take `action`; otherwise
 * 404 (never 403). The one check for owner-or-manager actions: never compare
 * levels for those, ask `can` (a manager fails requireAccess("owner")).
 */
export async function authorize<A extends PolicyAction>(
  env: Env,
  who: Caller,
  artifactId: string,
  action: A,
  opts: {
    allowDeleted?: boolean;
    prefetch?: boolean;
    /** The policy gate's floor for viewer thumbnails (never widens anything else). */
    ctx?: { firstThumbnail?: boolean };
  } = {},
): Promise<Authorized<A>> {
  // Sharing is free on every plan: the billing plan cap never lowers the
  // level for it (guest and restricted caps still do).
  const c = sharingCaller(who, action);
  let r: Access | null;
  if (opts.prefetch) {
    r = await loadAccess(env, c, artifactId, opts);
    const store = prefetched.getStore();
    store?.set(accessKey(c, artifactId, opts), r);
    // Never consumed: the memory guard (#1218) reads it after enforce.
    if (r && c.kind === "user")
      store?.set(`seen|${c.user.id}|${artifactId}`, r);
  } else r = await accessLevel(env, c, artifactId, opts);
  if (!r) throw new ApiError("not_found", "Not found");
  assertAction(c, r, action, opts.ctx);
  return {
    ...r,
    [authorizedFor]: Object.freeze({ action, pageId: r.artifact.id }),
  };
}

/**
 * The refusal half of `authorize`, for a caller that read the Access itself
 * (in the same snapshot as other reads): 404 unless `r.level` takes `action`.
 * `c` is the caller `sharingCaller` returned.
 */
export function assertAction(
  c: Caller,
  r: Access,
  action: PolicyAction,
  extra?: { firstThumbnail?: boolean },
): void {
  const ctx = actionCtx(c, r, extra);
  if (!can(r.level, action, ctx)) {
    // A sealed folder's refusal names its reason: the caller already holds
    // access to the page (rule 11).
    if (sealedRefuses(r.level, action, ctx))
      throw new ApiError(
        "sealed_folder",
        "This page is in a sealed folder and cannot be shared, moved or copied out",
      );
    const e =
      planRefusal(c, r.level, action, ctx) ??
      (action === "data.write"
        ? dataWriteRefusal(r.level, ctx, r.artifact)
        : null);
    throw e ?? new ApiError("not_found", "Not found");
  }
}

const authorizedFor: unique symbol = Symbol("oa.authorized");
/**
 * The proof that authorize() passed `action` on one page: the Access plus a
 * required, frozen brand that names the action and the page id. Only
 * authorize() mints it (a plain Access, a proof for another action, or an
 * object literal does not compile, and authorizedPage refuses one that was
 * cast). Readers of data outside D1 (comment threads, doc text, version
 * files, pictures) take the proof and read the page the proof names: there is
 * no separate page id to pass, so a proof for page X cannot read page Y.
 */
export type Authorized<A extends PolicyAction = PolicyAction> = Access & {
  readonly [authorizedFor]: {
    readonly action: A;
    readonly pageId: string;
  };
};

/** The page id of a proof, after checking it was minted for `action` (a cast fails here). */
export function authorizedPage<A extends PolicyAction>(
  proof: Authorized<A>,
  action: A,
): string {
  const b = (proof as Partial<Authorized<A>>)[authorizedFor];
  if (!b || b.action !== action)
    throw new Error(`access was not authorized for "${action}"`);
  return b.pageId;
}

/**
 * Does `level` satisfy `min`? "owner" is exact: a space "manager" (hosted M1,
 * same rank) never passes an owner check, so single transfer and anything
 * else owner-only stays with the personal owner.
 */
export const meetsLevel = (level: AccessLevel, min: AccessLevel): boolean =>
  min === "owner" ? level === "owner" : RANK[level] >= RANK[min];

/** The artifact if the caller has at least `min`; otherwise 404 (never 403). */
export async function requireAccess(
  env: Env,
  c: Caller,
  artifactId: string,
  min: AccessLevel,
  opts: { allowDeleted?: boolean } = {},
): Promise<ArtifactRow> {
  const r = await accessLevel(env, c, artifactId, opts);
  if (!r || !meetsLevel(r.level, min))
    throw new ApiError("not_found", "Not found");
  return r.artifact;
}

/**
 * WHERE fragment over `artifacts` for list/search, consistent with authorize
 * (levelSql gives each row's level):
 * - mine: in the caller's personal space (and theirs by owner_id).
 * - shared: a share for the caller's email, outside their personal space.
 * - team: visibility team or public, for uncapped owner/admin/members (a
 *   space's public-links toggle only refuses new public links).
 * - spaces: shared spaces where the caller has a role: their space_members
 *   rows, allMembersRole (never guests or capped callers), and the
 *   Every-space mappings, resolved at read time (never personal spaces).
 * - all and space: the union (`space` is narrowed by `spaceId`).
 * `spaceId` narrows any scope to one space. Public artifacts reachable only
 * by link are not listed to guests or capped callers (spec: guests see only
 * what's shared). Anonymous → always false (list routes require a user).
 * Deleted rows are excluded, unless `includeDeleted`, and then only the
 * caller's own personal ones.
 */
export function listFilterSql(
  c: Caller,
  scope: ListQuery["scope"],
  includeDeleted = false,
  spaceId?: string,
): SQL {
  if (c.kind !== "user") return sql`0`;
  const { user } = c;
  const capped = capOfCaller(c) != null;
  const email = callerEmail(user);
  // owner_id too: a personal space's artifacts are its owner's (create,
  // transfer and member removal move both). The unary + keeps SQLite off
  // artifacts_space_live_idx, so mine walks the ordered
  // owner_updated_live_idx and a page stops at its limit with no sort.
  const mine = and(
    eq(artifacts.ownerId, user.id),
    sql`+${artifacts.spaceId} = ${user.id}`,
  ) as SQL;
  // Pages shared with a row of their own, or reached through a row on a live
  // folder above them: two uncorrelated branches, so each plans on its index.
  const sharedWithMe = email
    ? and(ne(artifacts.spaceId, user.id), sharedIds(email))
    : undefined;
  const folderShared = email
    ? and(ne(artifacts.spaceId, user.id), folderSharedIdsSql(email))
    : undefined;
  // Capped callers see team artifacts only through a share or a space role
  // (decide()).
  const team =
    TEAM_ROLES.includes(user.role) && !capsReads(capOfCaller(c))
      ? inArray(artifacts.visibility, ["team", "public"])
      : undefined;
  // Two branches, so each plans on artifacts_space_live_idx.
  const inSpaces = [
    sql`${artifacts.spaceId} in (select sm.space_id from ${spaceMembers} sm
      join ${spaces} sp on sp.id = sm.space_id and sp.kind = 'shared'
      where sm.user_id = ${user.id})`,
    // Every shared space, when the caller has an Every-space mapping or the
    // space has an allMembersRole: one walk over spaces.
    sql`${artifacts.spaceId} in (select sp.id from ${spaces} sp where sp.kind = 'shared'
      and (${TEAM_ROLES.includes(user.role) && !capsReads(capOfCaller(c)) ? sql`sp.all_members_role is not null or ` : sql``}${everyRankSql(user.id)} > 0))`,
  ];
  const parts =
    scope === "mine"
      ? [mine]
      : scope === "shared"
        ? [sharedWithMe, folderShared]
        : scope === "team"
          ? [team]
          : scope === "spaces"
            ? inSpaces
            : [mine, sharedWithMe, folderShared, team, ...inSpaces];
  // A page in a sealed folder (memory, #1218) lists only for the owner of its
  // personal space (`mine`): an inconsistent share, role or visibility on it
  // grants nothing, so every other branch refuses it. UNCORRELATED (one pass
  // over folders_sealed, an ephemeral set); coalesce keeps a null folder_id in.
  const notSealed = notSealedPageSql();
  const present = parts
    .filter((p): p is SQL => p !== undefined)
    .map((p) => (p === mine ? p : (and(p, notSealed) as SQL)));
  if (!present.length) return sql`0`;
  // `deleted_at is null` inside every branch: only then does SQLite plan each
  // branch on its partial index (MULTI-INDEX OR) rather than walking all live
  // rows; there are no non-partial owner/visibility indexes (#248).
  const branches = present.map((p) => and(isNull(artifacts.deletedAt), p));
  // Trash is for callers who can undelete: never capped ones. Personal only:
  // owner_id puts it on the trash index (a personal space's artifacts are
  // its owner's); a shared space's trash waits for its own index.
  if (includeDeleted && !capped)
    branches.push(
      and(
        isNotNull(artifacts.deletedAt),
        mine,
        ...(present.includes(mine) ? [] : [or(...present)]),
      ),
    );
  const filter = or(...branches) ?? sql`0`;
  return spaceId === undefined
    ? filter
    : (and(eq(artifacts.spaceId, spaceId), filter) as SQL);
}

/**
 * A list or search narrowed to `spaceId`, in one statement: 400
 * space_personal for another user's personal space (the caller's own is
 * their `mine`); 404 for an unknown space and for a shared one where the
 * caller has no role (a space_members row, an Every-space mapping, or
 * allMembersRole when uncapped), so a space's existence never leaks.
 */
export async function checkListSpace(
  env: Env,
  c: Caller,
  spaceId: string,
): Promise<void> {
  const [row] = await getDb(env)
    .select({ kind: spaces.kind, rank: roleRankSql(c, sql`${spaces.id}`) })
    .from(spaces)
    .where(and(eq(spaces.id, spaceId), isNull(spaces.deletedAt)))
    .limit(1);
  if (!row) throw new ApiError("not_found", "Not found");
  if (row.kind !== "shared") {
    if (c.kind !== "user" || c.user.id !== spaceId)
      throw new ApiError("space_personal", "Pick a shared space");
    return;
  }
  if (!(row.rank > 0)) throw new ApiError("not_found", "Not found");
}

/**
 * The caller's full role rank (0 to 3) in `spaceId` (roleRankSql, so
 * allMembersRole only for uncapped members), as a scalar subquery and its
 * parameters for a raw D1 statement: a write re-checks the role it was
 * allowed under. Its placeholders are positional (`?`).
 */
export function roleRankQuery(
  env: Env,
  c: Caller,
  spaceId: string,
): { sql: string; params: unknown[] } {
  const q = getDb(env)
    .select({ r: roleRankSql(c, sql`${spaces.id}`) })
    .from(spaces)
    .where(and(eq(spaces.id, spaceId), isNull(spaces.deletedAt)))
    .limit(1)
    .toSQL();
  return { sql: `coalesce((${q.sql}), 0)`, params: q.params };
}

/** A space an artifact is created in or moved to (publishTarget). */
export type TargetSpace = {
  id: string;
  kind: "personal" | "shared";
  publicLinks: boolean;
};

/**
 * The space a create (`publish`, spaceId) or a move puts an artifact in, if
 * the caller may: orgCan("space.publish") with their role there (editor or
 * manager, uncapped). One statement. Errors, in order:
 * - 404: unknown or deleted, or a shared space where the caller has no role
 *   and is not an org admin (no existence oracle);
 * - personal: someone else's is 404 (no user-id oracle); the caller's own
 *   is 400 space_personal for a move (company artifacts stay
 *   company-owned) and allowed for a create;
 * - 403 space_forbidden: seen but not allowed (a viewer role, an org admin
 *   without a role, a capped caller).
 */
export async function publishTarget(
  env: Env,
  c: Caller,
  spaceId: string,
  purpose: "create" | "move",
): Promise<TargetSpace> {
  if (c.kind !== "user") throw new ApiError("unauthorized", "Login required");
  const [row] = await getDb(env)
    .select({
      kind: spaces.kind,
      publicLinks: spaces.publicLinks,
      rank: roleRankSql(c, sql`${spaces.id}`),
    })
    .from(spaces)
    .where(and(eq(spaces.id, spaceId), isNull(spaces.deletedAt)))
    .limit(1);
  if (!row) throw new ApiError("not_found", "Not found");
  const cap = capOfCaller(c);
  const forbidden = () =>
    new ApiError("space_forbidden", "You can't publish to this space");
  if (row.kind !== "shared") {
    // Someone else's personal space is 404 either way (no user-id oracle).
    if (c.user.id !== spaceId) throw new ApiError("not_found", "Not found");
    if (purpose === "move")
      throw new ApiError(
        "space_personal",
        "Artifacts move into shared spaces only",
      );
    if (!orgCan(c.user, "artifact.create", { cap })) throw forbidden();
    return { id: spaceId, kind: "personal", publicLinks: true };
  }
  const role = RANK_ROLE[row.rank] ?? null;
  if (!role && !orgCan(c.user, "space.create", { cap }))
    throw new ApiError("not_found", "Not found");
  if (!orgCan(c.user, "space.publish", { spaceRole: role, cap }))
    throw forbidden();
  return { id: spaceId, kind: "shared", publicLinks: row.publicLinks === 1 };
}

/**
 * `artifacts.id IN (SELECT artifact_id FROM shares WHERE email = ?)`: evaluated
 * once (uncorrelated) via shares_email_idx, not probed per artifact row.
 */
function sharedIds(email: string): SQL {
  // page-read-ok: fragment the page-row half of listFilterSql, inside the guarded list statement
  return sql`${artifacts.id} in (select ${shares.artifactId} from ${shares} where ${shares.email} = ${email})`;
}

/** Days an unused invite lives by role: the owner never lapses (null), an admin 7, anyone else 30. */
export function inviteTtlDays(role: string): number | null {
  if (role === "owner") return null;
  return role === "admin" ? 7 : 30;
}

/** True for an admin's row: its lapsed invite is never waived by the domain path. */
export const isAdminRow = (role: string): boolean => role === "admin";

/** True for a guest invite: restoring that address brings them back as a guest only (#2520). */
export const isGuestInvite = (role: string): boolean => role === "guest";
