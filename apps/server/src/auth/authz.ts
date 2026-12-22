import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeEmail } from "@oa/auth-core";
import {
  type AccessLevel,
  ARTIFACT_ATTACHMENTS_FLAG,
  CapabilitiesSchema,
  type CapReason,
  DATA_EDITORS_ONLY_MESSAGE,
  type Member,
  type ShareRole,
  type SpaceRole,
  type Visibility,
  VisibilitySchema,
} from "@oa/shared";
import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import { type EffectivePlan, planError } from "../billing/plan.js";
import { getDb } from "../db/client.js";
import {
  directoryMembers,
  orgGroupMappings,
  spaceMembers,
  spaces,
} from "../db/schema.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import {
  accessQuery,
  inheritedCommentAccessSql,
  inheritsAttachmentRead,
  levelSql,
  listFilterSql,
  notSealedPageSql,
  notSealedRaw,
  notSealedSql,
  publicServableRaw,
  publicServableSql,
  sealedOkRaw,
  sealedOkSql,
  sealedRaw,
  sealedSql,
} from "../page-reads/index.js";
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

/** Re-exported from src/page-reads/ for existing importers of authz. */
/** Roles that see `team` artifacts (defined in policy.ts). */
export {
  accessQuery,
  inheritedCommentAccessSql,
  levelSql,
  listFilterSql,
  notSealedPageSql,
  notSealedRaw,
  notSealedSql,
  publicServableRaw,
  publicServableSql,
  sealedOkRaw,
  sealedOkSql,
  sealedRaw,
  sealedSql,
  TEAM_ROLES,
};

export type Caller =
  | {
      kind: "user";
      user: Member;
      /** Guest or restricted cap (P2 authConfig, P3 restriction); absent = none. */
      cap?: CapReason | null;
    }
  | { kind: "anonymous" };
export type ArtifactRow = AccessRows[number]["a"];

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

export const isInteractiveAuthMethod = (method: string) =>
  INTERACTIVE.has(method);

/**
 * Whether the request is a signed-in person in a browser: an interactive
 * cookie session and no Authorization header, so never a PAT, an MCP grant
 * or an AI agent's token, whoever holds it. Directory disconnect and member
 * erase (#1204) require it.
 */
export function interactiveSession(c: Context<AppEnv>): boolean {
  const m = c.get("authMethod");
  return (
    !!m &&
    isInteractiveAuthMethod(m) &&
    c.req.header("authorization") === undefined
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

/** Also covers audience changes whose original or final state can be public. */
export function ownedUnfiledPage(user: Member, access: Access) {
  const a = access.artifact;
  return (
    !access.sealed &&
    a.archived === 0 &&
    a.attachmentOnly === 0 &&
    a.ownerId === user.id &&
    a.spaceId === user.id &&
    a.folderId === null
  );
}

/** Owner-only scope for private reviews. Recheck grants and revision at write time. */
export function privateUnfiledPage(user: Member, access: Access) {
  return (
    ownedUnfiledPage(user, access) && access.artifact.visibility === "private"
  );
}

/** A page whose prior revision can be reviewed privately. Check grants
 * separately with a live summary and repeat the predicate at mutation time. */
export function privateRevisionTarget(
  user: Member,
  access: Access,
  native: boolean,
) {
  const a = access.artifact;
  if (
    !privateUnfiledPage(user, access) ||
    a.doc !== 0 ||
    a.nativeDesign !== (native ? 1 : 0) ||
    a.slides !== 0
  )
    return false;
  try {
    const caps = CapabilitiesSchema.strict().safeParse(
      JSON.parse(a.capabilities),
    ).data;
    return (
      !!caps &&
      !caps.agent &&
      !caps.viewer &&
      !caps.storage &&
      !caps.db &&
      !caps.streams?.length
    );
  } catch {
    return false;
  }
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
  allMembersRole: SpaceRole | null;
  /**
   * #4363: viewer access inherited from a parent the caller can read (an
   * attachment-only page, one hop). Reads only: `can` allows READ actions
   * and nothing else (CanCtx.inheritedRead). Absent for every other access.
   */
  inherited?: true;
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
  const rows = await accessQuery(env, c, artifactId);
  return accessOf(c, rows, opts) ?? (await inheritedAccess(env, c, rows));
}

/**
 * #4363: read-only access to an attachment-only page through a live,
 * unarchived parent the caller can read (page-reads/attachments.ts), for a
 * caller with no access of their own. Never for a trashed or sealed page,
 * never for a Library page (attachment_only 0), and only while
 * `artifacts.attachments` is on (fail closed). The level is viewer and the
 * access is marked `inherited`, so `can` allows reads only.
 */
async function inheritedAccess(
  env: Env,
  c: Caller,
  rows: AccessRows,
): Promise<Access | null> {
  const row = rows[0];
  if (
    !row ||
    row.a.attachmentOnly !== 1 ||
    row.a.deletedAt != null ||
    row.sealed
  )
    return null;
  const flags = await runtimeFlags(env, flagUserOf(c));
  if (flags[ARTIFACT_ATTACHMENTS_FLAG] !== true) return null;
  if (!(await inheritsAttachmentRead(env, c, row.a.id))) return null;
  return {
    level: "viewer",
    artifact: row.a,
    personal: row.kind !== "shared",
    shareRole: null,
    commenterPath: false,
    sealed: false,
    spaceRank: 0,
    allMembersRole: null,
    inherited: true,
  };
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
        allMembersRole: (row.allMembersRole as SpaceRole | null) ?? null,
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
  spaceId: SQL = sql`artifacts.space_id`,
): SQL<number> {
  return sql<number>`max(
    coalesce((select max(${rankSql(sql`sm.role`)}) from ${spaceMembers} sm
      where sm.space_id = ${spaceId} and sm.user_id = ${userId}), 0),
    ${everyRankSql(userId)})`;
}

/**
 * The caller's full role rank in a shared space (0 to 3): spaceRankSql plus
 * `spaces.all_members_role` for uncapped members (decide's allMembers). The
 * space is `spaces` (joined), its id `spaceId`. Lists and checkListSpace
 * share it.
 */
export function roleRankSql(
  c: Caller,
  spaceId: SQL = sql`artifacts.space_id`,
): SQL<number> {
  if (c.kind !== "user" || !c.user.id) return sql<number>`0`;
  return isTeamRole(c.user.role) && !capsReads(capOfCaller(c))
    ? sql<number>`max(${spaceRankSql(c.user.id, spaceId)}, ${rankSql(sql`${spaces.allMembersRole}`)})`
    : spaceRankSql(c.user.id, spaceId);
}

/** Comment access independent of a direct share. Read-narrowing caps exclude team visibility. */
export function inheritedCommentAccess(
  c: Caller,
  visibility: string,
  spaceRank: number,
): boolean {
  return (
    spaceRank > 0 ||
    visibility === "public" ||
    (visibility === "team" &&
      c.kind === "user" &&
      isTeamRole(c.user.role) &&
      !capsReads(capOfCaller(c)))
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

/** Internal agent names are visible only to uncapped team members (#1822). */
export function canReadAgentNames(c: Caller): boolean {
  return (
    c.kind === "user" && isTeamRole(c.user.role) && !capsReads(capOfCaller(c))
  );
}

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
    // #4363: access inherited through an attachment's parent reads only.
    ...(r.inherited ? { inheritedRead: true } : {}),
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
export async function authorize(
  env: Env,
  who: Caller,
  artifactId: string,
  action: PolicyAction,
  opts: {
    allowDeleted?: boolean;
    prefetch?: boolean;
    /** The policy gate's floor for viewer thumbnails (never widens anything else). */
    ctx?: { firstThumbnail?: boolean };
  } = {},
): Promise<Access> {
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
  return r;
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

/** Days an unused invite lives by role: the owner never lapses (null), an admin 7, anyone else 30. */
export function inviteTtlDays(role: string): number | null {
  if (role === "owner") return null;
  return role === "admin" ? 7 : 30;
}

/** True for an admin's row: its lapsed invite is never waived by the domain path. */
export const isAdminRow = (role: string): boolean => role === "admin";

/** True for a guest invite: restoring that address brings them back as a guest only (#2520). */
export const isGuestInvite = (role: string): boolean => role === "guest";

// Even a publisher who can manage a page cannot delegate the withdrawal
// of a different sender's signature request to Assistant.
export function canReviewSignatureWithdrawal(
  caller: Caller,
  request: { ownerId: string; status: string },
) {
  return (
    caller.kind === "user" &&
    capOfCaller(caller) === null &&
    caller.user.id === request.ownerId &&
    request.status === "pending"
  );
}
