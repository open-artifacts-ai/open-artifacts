import {
  type AccessLevel,
  type Capabilities,
  CapabilitiesSchema,
  type CapReason,
  type DataWriters,
  type Member,
  type Role,
  type SpaceKind,
  type SpaceRole,
  type Visibility,
} from "@oa/shared";

const NO_CAPS: Capabilities = { db: false, viewer: false, storage: false };
/** Declared capabilities; malformed JSON means none (capability_denied, never 500). */
export function capsOf(json: string): Capabilities {
  try {
    const r = CapabilitiesSchema.safeParse(JSON.parse(json));
    return r.success ? r.data : NO_CAPS;
  } catch {
    return NO_CAPS;
  }
}

/**
 * The hosted access policy (P3): pure functions, no I/O. authz.ts gathers a
 * DecisionInput in one D1 statement; every route and MCP tool asks `can` or
 * `orgCan`. Plan: docs/superpowers/plans/2026-10-21-hosted-m1-p3-rbac.md.
 */

/** Every per-artifact action the server checks (a superset of the contract's ArtifactAction). */
export type PolicyAction =
  | "view"
  | "versions"
  | "version.file"
  | "thumbnail.read"
  | "content.mint"
  | "data.read"
  | "events"
  | "subscribe"
  | "data.write"
  | "storage"
  | "thumbnail.write"
  | "version.text"
  /** Editor-only read of versioned private speaker notes. */
  | "presenter.notes"
  | "publish"
  | "restore"
  | "upload"
  | "share"
  | "unshare"
  | "visibility"
  | "delete"
  | "undelete"
  | "data.reset"
  | "move"
  | "transfer"
  | "copy"
  | "anonId"
  /** MCP data tools on an artifact without the db capability (B14, narrowed). */
  | "data.seed"
  /** #4201: read comments and asks: non-viewer grants, editors+, or inherited comment access. */
  | "comments.read"
  /** #682: comment, reply, resolve and reopen; edit and delete (the handler: one's own, or an editor's). */
  | "comments.write"
  /** #682: delete anyone's comment: editors and up. */
  | "comments.moderate";

export type OrgAction =
  | "space.create"
  | "space.delete"
  | "space.mappings"
  /** Per-space mappings on a shared space: org admins any role, its managers viewer or editor (the handler applies the ceiling). */
  | "space.mappings.manage"
  /** "Every space" org mappings (R.orgMappings). */
  | "org.mappings"
  | "space.allMembers"
  | "space.members"
  | "space.rename"
  | "space.publicLinks"
  | "space.adminSelfAdd"
  | "space.publish"
  | "restricted.groups"
  | "restricted.member"
  | "artifact.create"
  | "transfer.departed"
  | "directory.manage"
  /** Disconnect the directory (R.directoryDisconnect): the org owner, in a cookie session (the handler refuses bearer auth). */
  | "directory.disconnect"
  /** Connect, configure, and disconnect GitHub repositories (#2619): org owner or admin. */
  | "github.manage"
  /** List verified fixed-field GitHub events for accessible connected repositories (#2619): active uncapped team members. */
  | "github.read"
  /** Probe the auth and directory brokers (R.adminBrokerCheck): the org owner. */
  | "broker.check"
  /** Name (or clear) the version the instance's bus machines run (R.busRunVersion, #2552): the org owner, in a cookie session. */
  /** Manage the custom-domain sites this install serves (#3313): the org owner or admin. */
  | "sites.manage"
  | "bus.run_version"
  /** Pause or resume every instance-driven machine update (R.busUpdatesPaused, #2552): the org owner, in a cookie session. */
  | "bus.updates_paused"
  /** See why configured sign-in is off (Me.instance.signIn.problems): the org owner. */
  | "signin.problems"
  /** See and dismiss the install-wide guest summary (Me.notices.guestSummary): the org owner. */
  | "notices.manage"
  /** See and dismiss one's own guest-share notice (Me.notices.guestShares): any non-guest member. */
  | "notices.own"
  /** Read and change one's own first-run checklist state (R.onboarding, #2632): any non-guest member. */
  | "onboarding.own"
  /** Read the team list for the person picker (R.meTeammates, #2577): owners, admins and members, uncapped. */
  | "teammates.read"
  /** Change the login domains and joining rule (R.loginSettings PUT, #2520): the uncapped org owner. */
  | "login.manage"
  /** Turn outside sharing on or off (Settings.outsideSharing, #2590): the uncapped org owner. */
  | "outside.manage"
  | "audit.read"
  | "members.manage"
  | "members.manageAdmins"
  | "settings.read"
  | "settings.manage"
  /** See the workspace's own model key settings and take the key back (#5711): owners and admins, the billing plan cap included. */
  | "byok.remove"
  | "usage.read"
  /** Hosted billing: Checkout, Portal, the usage report and Me's billing details. Uncapped org owner or admin. */
  | "billing.manage"
  /** Assign existing prepaid credits from the workspace. Uncapped owner only. */
  | "billing.allocate"
  /** The owner's referral invites (R.referrals, cloud#862): the uncapped org owner, in a cookie session (the handler refuses bearer auth). */
  | "referrals.manage"
  | "tokens.create"
  | "mcp.connect";

export type DecisionInput = {
  /** Null for anonymous callers. Inactive and stale users never get here. */
  caller: { id: string; orgRole: Role } | null;
  cap: CapReason | null;
  artifact: {
    spaceId: string;
    spaceKind: SpaceKind;
    visibility: Visibility;
    deleted: boolean;
  };
  /**
   * publicLinks never changes a level: it only refuses new public links, a
   * write-path guard (public_links_off). Kept for callers that report it.
   */
  space: { publicLinks: boolean; allMembersRole: SpaceRole | null };
  /** Max of the caller's manual and sync rows in the artifact's space. */
  spaceRole: SpaceRole | null;
  shareRole: "viewer" | "commenter" | "editor" | null;
  allowDeleted: boolean;
};

export type CanCtx = {
  cap: CapReason | null;
  /** The artifact is in a personal space. */
  personal: boolean;
  anonymous?: boolean;
  /**
   * #681: who may change live data. Only an explicit "viewers" lets viewers
   * (and anonymous visitors) write; "editors" or undefined limits data.write
   * to editor level and up (fail closed).
   */
  dataWriters?: DataWriters;
  /**
   * The merged page grant, independent of any space role: the highest word
   * over the page's own share and the rows on the folders above it
   * (grants.ts). Absent = not read: comments.write then fails closed.
   */
  shareRole?: DecisionInput["shareRole"];
  /**
   * True when any grant path's word is `commenter` (the page's own row or a
   * folder row). A capped guest comments and writes live data through it. When
   * absent it reads as `shareRole === "commenter"`.
   */
  commenterPath?: boolean;
  /** A space, team or public grant independently lets this caller comment. */
  inheritedCommentAccess?: boolean;
  /**
   * The page sits in a sealed folder (memory, #1218): it is never shared,
   * made team or public, moved out, copied out or transferred. Absent reads
   * as not sealed: every builder that has an Access sets it (accessCtx).
   */
  sealed?: boolean;
  /** Viewer-only first thumbnail: via a share or team access, and none stored yet. */
  firstThumbnail?: boolean;
  /**
   * #4363: the level was inherited through an attachment's parent (authz.ts
   * Access.inherited): reads only (READ), never comments, data writes,
   * copies, edits or sharing. Absent for every other access.
   */
  inheritedRead?: boolean;
  /**
   * Hosted billing's lock on this instance (billing/plan.ts PlanLock.mode),
   * absent or null when none: shared-space artifacts are read-only, and so
   * are the team actions on personal ones (move, transfer); while
   * read-only, anonymous data writes too. Reads are never touched.
   */
  plan?: "solo" | "readOnly" | "viewOnly" | null;
  /**
   * The lock is a suspension (PlanLock.reason): not a payment state, so
   * sharing is not free under it (only share-list reads and removals pass).
   */
  suspended?: boolean;
};

/**
 * A cap that also narrows reads (team artifacts, allMembersRole): guest and
 * restricted. The billing "plan" cap only refuses writes: nothing a member
 * could read before a lapse is hidden by it.
 */
export const capsReads = (cap: CapReason | null | undefined): boolean =>
  cap === "guest" || cap === "restricted";

/** Live telemetry streams address the artifact owner's StreamHub, including in a shared space (#3998). */
export const canConfigureStreams = (
  user: { id: string },
  artifact: { ownerId: string },
): boolean => artifact.ownerId === user.id;

/** Instance ownership, by organization role. */
export const isInstanceOwner = (u: { role: string }): boolean =>
  u.role === "owner";

/**
 * billing/creators.ts CREATOR: a data write at this level counts its writer
 * as a creator. Editor and up; a viewer's write (a poll vote) is free.
 */
export const dataWriteCreates = (level: AccessLevel | null): boolean =>
  level !== null && level !== "viewer";

/** Team actions on a personal artifact that a plan lock refuses. */
const PLAN_TEAM_ACTIONS: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  "move",
  "transfer",
]);
/**
 * Sharing is free on every payment plan (not under a suspension, CanCtx.suspended): viewing and changing who can open an
 * artifact (share, unshare, visibility) is never refused by a plan lock, on
 * any artifact the caller may share. A plan-capped member keeps it too
 * (SHARING_ACTIONS: authz.ts authorize reads their level uncapped).
 */
const PLAN_EXEMPT: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  "share",
  "unshare",
  "visibility",
]);
export const SHARING_ACTIONS: ReadonlySet<PolicyAction> = PLAN_EXEMPT;

/**
 * Whether `authorize()` reads the level of a plan-capped caller uncapped for
 * `action`: sharing is free on every plan, so the plan cap never lowers the
 * level for share, unshare and visibility. A suspension is not a payment
 * state: only a removal (unshare) passes under it. The one rule behind
 * `sharingCaller` (TS) and the SQL form of the capability vector.
 */
export const liftsPlanCap = (
  cap: CapReason | null,
  suspended: boolean,
  action: PolicyAction,
): boolean =>
  cap === "plan" &&
  SHARING_ACTIONS.has(action) &&
  (action === "unshare" || !suspended);

/**
 * What the unpaid-Solo view-only lock (PlanLock.mode "viewOnly") refuses on
 * an artifact, for EVERYONE (the owner and anonymous visitors included):
 * publishing and live-data writes. Everything else, sharing included, passes.
 */
const VIEW_ONLY_REFUSED: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  "publish",
  "restore",
  "upload",
  "copy",
  "data.write",
  "data.reset",
  "data.seed",
]);

/**
 * What a sealed folder's pages refuse for everyone, owner included: sharing
 * (share, unshare), visibility, and every way out (move, copy, transfer).
 * Reading, editing, new versions, restoring a version, trashing the single
 * page and undeleting it stay with the owner.
 */
export const SEALED_REFUSED: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  "share",
  "unshare",
  "visibility",
  "move",
  "transfer",
  "copy",
]);

/**
 * Whether only the sealed folder stops `action` (the caller could take it on
 * a page outside one): the handler answers 403 sealed_folder, never a 404,
 * because the caller is already shown to hold access.
 */
export const sealedRefuses = (
  level: AccessLevel | null,
  action: PolicyAction,
  ctx: CanCtx,
): boolean =>
  ctx.sealed === true &&
  SEALED_REFUSED.has(action) &&
  !can(level, action, ctx) &&
  can(level, action, { ...ctx, sealed: false });

/** Whether the instance's plan lock refuses `action` (reads never). */
export function planRefuses(action: PolicyAction, ctx: CanCtx): boolean {
  if (
    !ctx.plan ||
    READ.has(action) ||
    action === "presenter.notes" ||
    action === "comments.read"
  )
    return false;
  // View-only refuses publishing and data writes for everyone, then the solo
  // team rules apply as under the solo lock.
  if (ctx.plan === "viewOnly" && VIEW_ONLY_REFUSED.has(action)) return true;
  // Copying reads the source and creates in the target space: plan-capped
  // callers are refused by `!capped` in can() (403 via allowedUncapped), and
  // the uncapped owner's target shared space is checked by requireTeamPlan.
  if (action === "copy") return false;
  if (PLAN_EXEMPT.has(action) && !(ctx.suspended && action === "visibility"))
    return false;
  if (!ctx.personal) return true;
  if (PLAN_TEAM_ACTIONS.has(action)) return true;
  return ctx.plan === "readOnly" && ctx.anonymous === true;
}

/** Roles that see `team` artifacts. Guests never do. */
export const TEAM_ROLES: readonly Role[] = ["owner", "admin", "member"];

/** A member, admin or owner (not a guest). */
export const isTeamRole = (role: Role): boolean => TEAM_ROLES.includes(role);

/**
 * A verified sign-in promotes a guest to member (direct sign-in: the domain or
 * code proved the address); every other role is left alone. Lives here because
 * role decisions never leave src/auth.
 */
export const promotedRole = (role: Role): Role =>
  role === "guest" ? "member" : role;

/** Whether a capped guest holds a Commenter grant on some path (any path, not the highest word). */
export const commenterPathOf = (
  ctx: Pick<CanCtx, "shareRole" | "commenterPath">,
): boolean => ctx.commenterPath ?? ctx.shareRole === "commenter";

/**
 * #4142: Whether a signed-in uncapped caller holds an explicit Commenter grant
 * (direct or folder `role: "commenter"`, never inherited public/team/space
 * viewer comment access) that may submit tracked doc suggestions when comments
 * are enabled on the doc and the suggesting flag is ON.
 * `canCommentWrite` must be the result of `can(level, "comments.write", ctx)`.
 * Hosted guests stay capped (`ctx.cap === "guest"`), so they return false;
 * self-hosted guests (`ctx.cap === null`) with Commenter access may suggest.
 */
export function canSuggestAsCommenter(
  _user: Pick<Member, "role">,
  ctx: Pick<CanCtx, "cap" | "plan" | "shareRole" | "commenterPath">,
  canCommentWrite: boolean,
): boolean {
  if (ctx.cap != null) return false;
  if (!canCommentWrite) return false;
  if (ctx.plan === "viewOnly") return false;
  return commenterPathOf(ctx);
}

/** A share role that adds comments for a guest (a "commenter" share). */
export const isCommenterRole = (role: string): boolean => role === "commenter";

/** The guest role, for the few data decisions that key on it. */
export const isGuestRole = (role: Role): role is "guest" => role === "guest";
export const isMemberRole = (role: Role): role is "member" => role === "member";
export const isOwnerRole = (role: Role): role is "owner" => role === "owner";
export const isAdminRole = (role: Role): role is "admin" => role === "admin";
export const isAdminOrOwnerRole = (role: Role): role is "admin" | "owner" =>
  role === "admin" || role === "owner";

const SPACE_RANK: Record<SpaceRole, number> = {
  viewer: 1,
  editor: 2,
  manager: 3,
};

const maxRole = (
  a: SpaceRole | null,
  b: SpaceRole | null,
): SpaceRole | null => {
  if (!a) return b;
  if (!b) return a;
  return SPACE_RANK[b] > SPACE_RANK[a] ? b : a;
};

/**
 * The caller's cap: restricted (manual flag or a restricted group) or a guest
 * (authConfig.guestsReadOnly, enabled on hosted installs only). Null when
 * uncapped.
 */
export function capOf(
  m: Pick<Member, "role"> & {
    restrictedManual: boolean;
    restrictedSync: boolean;
  },
  authConfig: { guestsReadOnly: boolean },
): CapReason | null {
  if (m.restrictedManual || m.restrictedSync) return "restricted";
  if (m.role === "guest" && authConfig.guestsReadOnly) return "guest";
  return null;
}

/** The decision table, first match wins, then the cap lowers the level to viewer. */
export function decide(i: DecisionInput): AccessLevel | null {
  const level = uncapped(i);
  return level && i.cap != null ? "viewer" : level;
}

const SPACE_ROLES: ReadonlySet<unknown> = new Set([
  "viewer",
  "editor",
  "manager",
]);
/** A known space role, else null (fail closed on malformed input). */
const known = <T extends string>(r: unknown, ok: ReadonlySet<unknown>) =>
  ok.has(r) ? (r as T) : null;
const SHARE_ROLES: ReadonlySet<unknown> = new Set([
  "viewer",
  "commenter",
  "editor",
]);

function uncapped(i: DecisionInput): AccessLevel | null {
  const { artifact: a } = i;
  const capped = i.cap != null;
  // Team and allMembersRole reads: narrowed by guest and restricted caps
  // only (the billing plan cap keeps every read).
  const readCapped = capsReads(i.cap);
  // Allowlists throughout: anything malformed falls to the narrower branch.
  const caller =
    i.caller && typeof i.caller.id === "string" && i.caller.id
      ? i.caller
      : null;
  const member = caller !== null && TEAM_ROLES.includes(caller.orgRole);
  const personal = a.spaceKind !== "shared";
  const deleted = a.deleted !== false;
  const ownPersonal = personal && caller !== null && a.spaceId === caller.id;
  const allMembers =
    member && !readCapped
      ? known<SpaceRole>(i.space.allMembersRole, SPACE_ROLES)
      : null;
  const spaceRole =
    personal || !caller
      ? null
      : maxRole(known<SpaceRole>(i.spaceRole, SPACE_ROLES), allMembers);
  const stored = caller
    ? known<"viewer" | "commenter" | "editor">(i.shareRole, SHARE_ROLES)
    : null;
  // A commenter reads and opens like a viewer; comments.write tells them apart.
  const shareRole = stored === "commenter" ? "viewer" : stored;
  if (deleted) {
    // Trash is for those who can undelete: never capped callers or guests.
    if (i.allowDeleted !== true || capped || !member) return null;
    if (ownPersonal) return "owner";
    if (spaceRole === "manager") return "manager";
    return null;
  }
  if (ownPersonal) return member ? "owner" : "viewer";
  if (spaceRole === "manager") return member ? "manager" : "editor";
  const best = maxRole(spaceRole, shareRole);
  if (best === "editor") return "editor";
  if (best === "viewer") return "viewer";
  // `team` means every member (shared spaces too), but never capped callers:
  // restricted members and capped guests see team artifacts only through a
  // space role or a share.
  if (a.visibility === "team" && member && !readCapped) return "viewer";
  // Public links off only refuses new public links: an artifact that is
  // already public keeps its link (decided), whatever its space.
  if (a.visibility === "public") return "viewer";
  return null;
}

const READ: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  "view",
  "versions",
  "version.file",
  "thumbnail.read",
  "content.mint",
  "data.read",
  "events",
  "subscribe",
]);
const EDIT: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  "version.text",
  "publish",
  "restore",
  "upload",
]);
const FULL: ReadonlySet<PolicyAction> = new Set<PolicyAction>([
  "share",
  "unshare",
  "visibility",
  "delete",
  "undelete",
  "data.reset",
  "move",
]);

/**
 * Whether `level` may take `action`. Manager and owner allow the same actions
 * except `transfer` (personal owner only). A capped caller keeps reads only.
 * Never compare levels by rank for owner actions; ask `can`.
 */
export function can(
  level: AccessLevel | null,
  action: PolicyAction,
  ctx: CanCtx,
): boolean {
  if (!level) return false;
  if (planRefuses(action, ctx)) return false;
  if (ctx.sealed === true && SEALED_REFUSED.has(action)) return false;
  const capped = ctx.cap != null;
  const full = !capped && (level === "manager" || level === "owner");
  if (READ.has(action)) return true;
  // #4363: a read inherited through an attachment's parent: reads only.
  if (ctx.inheritedRead === true) return false;
  switch (action) {
    case "anonId":
      return ctx.anonymous === true && ctx.dataWriters === "viewers";
    case "data.write":
      // A guest cap writes only with a commenter grant on some path, and
      // only where the page lets viewers write.
      if (capped)
        return (
          ctx.cap === "guest" &&
          commenterPathOf(ctx) &&
          ctx.dataWriters === "viewers" &&
          !ctx.anonymous
        );
      if (ctx.dataWriters !== "viewers")
        return !ctx.anonymous && level !== "viewer";
      // Anonymous callers only reach a level on a public artifact.
      return true;
    case "comments.read":
      // #4201: A pure Viewer grant (direct or folder share with role="viewer"
      // and no inherited space/team/public comment access) cannot read
      // comments or asks. Fail closed when inputs were not loaded.
      if (level !== "viewer") return true;
      if (
        ctx.shareRole === undefined ||
        ctx.inheritedCommentAccess === undefined
      )
        return false;
      return ctx.shareRole !== "viewer" || ctx.inheritedCommentAccess === true;
    case "comments.write":
      // A Viewer grant limits members to reading unless they also have higher
      // access. Uncapped viewers must say what they hold: an input that was
      // never read (undefined) fails closed, it never reads as "no Viewer grant".
      if (capped) return ctx.cap === "guest" && commenterPathOf(ctx);
      if (level !== "viewer") return true;
      if (
        ctx.shareRole === undefined ||
        ctx.inheritedCommentAccess === undefined
      )
        return false;
      return ctx.shareRole !== "viewer" || ctx.inheritedCommentAccess === true;
    case "comments.moderate":
      return !capped && !ctx.anonymous && level !== "viewer";
    case "presenter.notes":
      // A billing plan cap blocks writes, not private editor reads.
      return (
        ctx.cap !== "guest" &&
        ctx.cap !== "restricted" &&
        !ctx.anonymous &&
        level !== "viewer"
      );
    case "storage":
    case "copy":
      return !capped && !ctx.anonymous;
    case "thumbnail.write":
      if (capped || ctx.anonymous) return false;
      return level === "viewer" ? ctx.firstThumbnail === true : true;
    case "transfer":
      return full && level === "owner" && ctx.personal;
    case "data.seed":
      // Agents may seed data before declaring db: the uncapped personal
      // owner only; managers, editors and capped callers need the capability.
      return !capped && !ctx.anonymous && level === "owner";
  }
  if (EDIT.has(action)) return !capped && level !== "viewer";
  if (FULL.has(action)) return full;
  return false;
}

/**
 * #681: a data.write refusal caused by dataWriters "editors" alone (the
 * caller could write if viewers could): 403 data_editors_only, for anonymous
 * and signed-in viewers alike. Any other refusal keeps its code.
 */
export const editorsOnlyRefusal = (
  level: AccessLevel | null,
  ctx: CanCtx,
): boolean =>
  ctx.dataWriters !== "viewers" &&
  !can(level, "data.write", ctx) &&
  can(level, "data.write", { ...ctx, dataWriters: "viewers" });

/**
 * #681: a row's effective dataWriters. "viewers" only when data_writers is
 * "viewers" and allow_anonymous_writes is 1 (new code keeps them in step);
 * anything else is "editors" (fail closed). A row written by the previous
 * release during a rollback (the toggle switched off, or created with it off)
 * so reads as "editors" after the roll forward, with no release step.
 */
export const dataWritersOf = (a: {
  dataWriters: string;
  allowAnonymousWrites: number;
}): DataWriters =>
  a.dataWriters === "viewers" && a.allowAnonymousWrites === 1
    ? "viewers"
    : "editors";

const ORG_ADMINS: readonly Role[] = ["owner", "admin"];

/** Org owners and admins can't be restricted (400 restrict_admin; sync skips them). */
export const canBeRestricted = (role: Role): boolean =>
  !ORG_ADMINS.includes(role);

/**
 * An org owner or admin target: changing their role, removing or suspending
 * them, or resetting their Google link needs members.manageAdmins (#475).
 */
export const isOrgAdmin = (role: string): boolean =>
  (ORG_ADMINS as readonly string[]).includes(role);

/**
 * Admin reads an org owner or admin keeps under the billing plan cap (on a
 * GET only): the members list and directory status, the audit log, the
 * settings.
 */
const PLAN_ADMIN_READS: ReadonlySet<OrgAction> = new Set<OrgAction>([
  "members.manage",
  "audit.read",
  "settings.read",
  // Seeing what the team has: a departed member's transfer summary, the
  // Every-space mappings and restricted groups, the group lookup and a
  // shared space's add-people candidates. Each handler passes read only
  // for its GET; the writes stay capped.
  "transfer.departed",
  "org.mappings",
  "restricted.groups",
  "space.members",
  // #3313: an admin on a capped plan still sees which sites exist.
  "sites.manage",
]);

/** Instance and space administration (no artifact involved). */
export function orgCan(
  m: Member,
  action: OrgAction,
  opts: {
    spaceRole?: SpaceRole | null;
    cap?: CapReason | null;
    /** The request only reads (GET/HEAD): the billing plan cap keeps admin reads. */
    read?: boolean;
    /** The plan lock is a suspension: the plan cap may not connect an agent. */
    suspended?: boolean;
  } = {},
): boolean {
  // Hosted billing's plan cap never locks the owner and admins out of
  // paying (billing.manage), taking back a model key they stored
  // (byok.remove) or seeing their instance (PLAN_ADMIN_READS on a read).
  // Every other write stays capped. Members get none of it.
  if (
    opts.cap === "plan" &&
    ORG_ADMINS.includes(m.role) &&
    (action === "billing.manage" ||
      action === "byok.remove" ||
      (opts.read === true && PLAN_ADMIN_READS.has(action)))
  )
    return true;
  const capped = opts.cap != null;
  // Owners and admins can't be restricted (restrict_admin); a cap still
  // removes every admin power as belt and braces.
  const admin = ORG_ADMINS.includes(m.role) && !capped;
  switch (action) {
    case "space.members":
    case "space.rename":
    case "space.publicLinks":
    case "space.mappings.manage":
      return (
        !capped &&
        TEAM_ROLES.includes(m.role) &&
        (admin || opts.spaceRole === "manager")
      );
    case "space.publish":
      return (
        !capped &&
        TEAM_ROLES.includes(m.role) &&
        (opts.spaceRole === "editor" || opts.spaceRole === "manager")
      );
    case "artifact.create":
      return !capped && TEAM_ROLES.includes(m.role);
    case "settings.read":
    // One's own guest-share notice (parity 2): a restricted member still
    // owns the artifacts it lists.
    case "notices.own":
      return TEAM_ROLES.includes(m.role);
    // One's own first-run checklist (R.onboarding, #2632): owners, admins and
    // members read it under any cap (a restricted member, a plan lock, a code
    // session), but write it only uncapped. A guest never has one.
    case "onboarding.own":
      return TEAM_ROLES.includes(m.role) && (opts.read === true || !capped);
    case "teammates.read":
    case "github.read":
      return TEAM_ROLES.includes(m.role) && !capped;
    // Custom-domain sites (#3313): the owner or an admin, never a capped
    // caller. Its own return, above the owner-only group below, so it cannot
    // join that fall-through.
    case "sites.manage":
      return ORG_ADMINS.includes(m.role) && !capped;
    case "directory.manage":
    // Disconnect: owner only too (the route also needs a cookie session).
    case "directory.disconnect":
    // The broker check: owner only (it spends broker rate limit).
    case "broker.check":
    // The version the instance tells its machines to run (#2552).
    case "bus.run_version":
    case "bus.updates_paused":
    // Sign-in config problems: the owner, who can fix them (review item 35).
    case "signin.problems":
    // The install-wide guest summary and its dismissal (parity 2).
    case "notices.manage":
    // The login domains and joining rule (#2520).
    case "login.manage":
    // The outside-sharing switch (#2590).
    case "outside.manage":
    // Acting on an org owner or admin (role, removal, suspension, Google
    // link reset): owner only (#475).
    case "members.manageAdmins":
    // The six referral invites are the owner's own (cloud#862).
    case "billing.allocate":
    case "referrals.manage":
      return m.role === "owner" && !capped;
    // Guests and restricted members never connect agents (fail closed).
    case "tokens.create":
      return TEAM_ROLES.includes(m.role) && !capped;
    // The billing plan cap alone may connect an agent: sharing is free, and
    // through the agent the plan cap's rules apply as for the member
    // (reads, share, unshare, visibility; every other write is refused).
    case "mcp.connect":
      return (
        TEAM_ROLES.includes(m.role) &&
        (!capped || (opts.cap === "plan" && opts.suspended !== true))
      );
    default:
      return admin;
  }
}

/**
 * Whether an artifact may be served without a signed token (/p/ and public
 * downloads): public, live and not sealed (a sealed page is never public, #1499). A space's public-links toggle is not part of
 * it: turning it off only refuses new public links (403 public_links_off),
 * so an artifact that is already public keeps its link (decided).
 */
export function isPubliclyServable(a: {
  visibility: string;
  deleted: boolean;
  /** The page sits in a sealed folder (memory): never public, whatever a stray row says (#1499). */
  sealed: boolean;
}): boolean {
  return a.visibility === "public" && a.deleted === false && !a.sealed;
}

/**
 * Whether an events-socket subscriber sees publisher names: team members,
 * and anyone whose access is more than a public link.
 */
export function namedEvents(
  caller: Pick<Member, "role"> | null,
  level: AccessLevel,
  visibility: Visibility,
): boolean {
  if (!caller) return false;
  return (
    TEAM_ROLES.includes(caller.role) ||
    level !== "viewer" ||
    visibility !== "public"
  );
}
