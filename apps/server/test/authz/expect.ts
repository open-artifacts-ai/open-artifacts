// P3 T16: the expected access, written out by hand. Independent of
// src/auth/policy.ts on purpose: the matrix compares the live surfaces with
// this table, so a policy bug can't hide by agreeing with itself.
// Pure TypeScript (no workerd imports): scripts/authz-probe.ts loads it in Node.
import type { AccessLevel } from "@oa/shared";
import type { PolicyAction } from "../../src/auth/policy.ts";

export const CALLERS = [
  "orgOwner",
  "orgAdmin",
  "spaceManager",
  "spaceEditor",
  "spaceViewer",
  "allMembersOnly",
  "personalOwner",
  "otherMember",
  "guestShared",
  "guestMappedEditor",
  "restrictedContractor",
  "suspendedUser",
  "removedUser",
  "recycledEmailUser",
  "staleSynced",
  "everySpaceMember",
  "everySpaceGuest",
  "anonymous",
  "foreignSession",
  "foreignPat",
  "foreignOAuth",
] as const;
export type CallerName = (typeof CALLERS)[number];

/**
 * #1137: a caller holding a valid credential of ANOTHER install (A), one per
 * credential kind the matrix sends: a session cookie signed with A's own
 * SESSION_SECRET, a PAT stored in A's D1, an OAuth access token stored in
 * A's OAuth store. Each names this install's org owner as its subject (the
 * worst case: a credential naming one of A's own users finds no one here
 * even with the install check gone). Built in test/authz/foreign.ts, where
 * each is first shown to work at A. Here (install B) each must resolve to no
 * one: exactly anonymous's access, never more, on every surface and route.
 */
export const FOREIGN_CALLERS = [
  "foreignSession",
  "foreignPat",
  "foreignOAuth",
] as const satisfies readonly CallerName[];
export type ForeignCaller = (typeof FOREIGN_CALLERS)[number];

export const ARTIFACTS = [
  "personalPrivate",
  "personalTeam",
  "personalPublic",
  "spacePrivate",
  "spaceTeam",
  "spacePublic",
  "spaceLinksOff",
  "deletedPersonal",
  "deletedSpace",
] as const;
export type ArtifactName = (typeof ARTIFACTS)[number];

/**
 * The world the fixture builds (test/authz/fixture.ts):
 * - personalOwner's personal space: personalPrivate, personalTeam,
 *   personalPublic, deletedPersonal (team, in the trash).
 * - Shared space S (public links on, no all-members role): spaceManager
 *   manager, spaceEditor editor, spaceViewer viewer (manual); staleSynced
 *   and guestMappedEditor editor (sync); restrictedContractor editor
 *   (manual, restricted). spacePrivate, spaceTeam, spacePublic, deletedSpace
 *   (team, in the trash).
 * - Shared space L (public links OFF, all members editor; spaceManager
 *   manager): spaceLinksOff, public (made public before the toggle).
 * - Shares: guestShared viewer on personalPrivate and editor on
 *   spacePrivate; restrictedContractor editor on personalPrivate.
 *   suspendedUser and removedUser held a manager role in S and an editor
 *   share on personalPrivate. recycledEmailUser's address belonged to a user
 *   removed by the directory (deletion treatment) who held the same.
 * - Every-space mapping (org_group_mappings, editor) for a directory group
 *   holding everySpaceMember and everySpaceGuest: every shared space (S and
 *   L), never a personal one; the guest is capped to viewer.
 * - Directory connected, sync unhealthy for 8 days (staleAt reported):
 *   staleSynced keeps last-sync access (no stale cutoff).
 */
export const WORLD = "see fixture.ts";

/** Who the caller is once the request resolves. */
export type Traits = {
  /** The session (cookie, PAT or grant) resolves to a user. */
  session: boolean;
  /** Owner, admin or member (not a guest). */
  team: boolean;
  /** A guest under the guest cap, or a restricted member: read-only. */
  capped: boolean;
  /** Holds an agent token (PAT, MCP grant) that /mcp accepts. */
  mcp: boolean;
  role: "owner" | "admin" | "member" | "guest" | null;
  /** Capped callers list only what they reach through a share or a space role. */
  grants?: readonly ArtifactName[];
  /** Role in shared space S (manual or sync). */
  sRole?: "viewer" | "editor" | "manager";
};

const T = (role: Traits["role"], o: Partial<Traits> = {}): Traits => ({
  session: role !== null,
  team: role === "owner" || role === "admin" || role === "member",
  capped: false,
  mcp: role === "owner" || role === "admin" || role === "member",
  role,
  ...o,
});
const NONE = T(null);

export const TRAITS: Record<CallerName, Traits> = {
  orgOwner: T("owner"),
  orgAdmin: T("admin"),
  spaceManager: T("member", { sRole: "manager" }),
  spaceEditor: T("member", { sRole: "editor" }),
  spaceViewer: T("member", { sRole: "viewer" }),
  allMembersOnly: T("member"),
  personalOwner: T("member"),
  otherMember: T("member"),
  guestShared: T("guest", {
    capped: true,
    mcp: false,
    grants: ["personalPrivate", "spacePrivate"],
  }),
  guestMappedEditor: T("guest", {
    capped: true,
    mcp: false,
    grants: ["spacePrivate", "spaceTeam", "spacePublic"],
    sRole: "editor",
  }),
  restrictedContractor: T("member", {
    capped: true,
    mcp: false,
    grants: ["personalPrivate", "spacePrivate", "spaceTeam", "spacePublic"],
    sRole: "editor",
  }),
  // Inactive users resolve to no one: anonymous everywhere.
  suspendedUser: NONE,
  removedUser: NONE,
  recycledEmailUser: T("member"),
  staleSynced: T("member", { sRole: "editor" }),
  everySpaceMember: T("member", { sRole: "editor" }),
  everySpaceGuest: T("guest", {
    capped: true,
    mcp: false,
    grants: ["spacePrivate", "spaceTeam", "spacePublic", "spaceLinksOff"],
    sRole: "editor",
  }),
  anonymous: NONE,
  // #1137: another install's credential resolves to no one here.
  foreignSession: NONE,
  foreignPat: NONE,
  foreignOAuth: NONE,
};

const O = "owner",
  M = "manager",
  E = "editor",
  V = "viewer",
  _ = null;
type Row = readonly (AccessLevel | null)[];

/**
 * The level each caller reaches, per artifact (ARTIFACTS order). For the two
 * deleted artifacts it is the trash level (who may undelete); every other
 * action on them is refused.
 */
// biome-ignore format: an aligned table
const LEVELS: Record<CallerName, Row> = {
  //                    pPriv pTeam pPub sPriv sTeam sPub lOff delP delS
  orgOwner:             [_,   V,    V,   _,    V,    V,   E,   _,   _],
  orgAdmin:             [_,   V,    V,   _,    V,    V,   E,   _,   _],
  spaceManager:         [_,   V,    V,   M,    M,    M,   M,   _,   M],
  spaceEditor:          [_,   V,    V,   E,    E,    E,   E,   _,   _],
  spaceViewer:          [_,   V,    V,   V,    V,    V,   E,   _,   _],
  allMembersOnly:       [_,   V,    V,   _,    V,    V,   E,   _,   _],
  personalOwner:        [O,   O,    O,   _,    V,    V,   E,   O,   _],
  otherMember:          [_,   V,    V,   _,    V,    V,   E,   _,   _],
  guestShared:          [V,   _,    V,   V,    _,    V,   V,   _,   _],
  guestMappedEditor:    [_,   _,    V,   V,    V,    V,   V,   _,   _],
  restrictedContractor: [V,   _,    V,   V,    V,    V,   V,   _,   _],
  suspendedUser:        [_,   _,    V,   _,    _,    V,   V,   _,   _],
  removedUser:          [_,   _,    V,   _,    _,    V,   V,   _,   _],
  recycledEmailUser:    [_,   V,    V,   _,    V,    V,   E,   _,   _],
  staleSynced:          [_,   V,    V,   E,    E,    E,   E,   _,   _],
  everySpaceMember:     [_,   V,    V,   E,    E,    E,   E,   _,   _],
  everySpaceGuest:      [_,   _,    V,   V,    V,    V,   V,   _,   _],
  anonymous:            [_,   _,    V,   _,    _,    V,   V,   _,   _],
  foreignSession:       [_,   _,    V,   _,    _,    V,   V,   _,   _],
  foreignPat:           [_,   _,    V,   _,    _,    V,   V,   _,   _],
  foreignOAuth:         [_,   _,    V,   _,    _,    V,   V,   _,   _],
};

export const EXPECTED: Record<
  CallerName,
  Record<ArtifactName, AccessLevel | null>
> = Object.fromEntries(
  CALLERS.map((c) => [
    c,
    Object.fromEntries(ARTIFACTS.map((a, i) => [a, LEVELS[c][i] ?? null])),
  ]),
) as never;

/** Static facts about each artifact. */
export const ART: Record<
  ArtifactName,
  { personal: boolean; deleted: boolean; visibility: string }
> = {
  personalPrivate: { personal: true, deleted: false, visibility: "private" },
  personalTeam: { personal: true, deleted: false, visibility: "team" },
  personalPublic: { personal: true, deleted: false, visibility: "public" },
  spacePrivate: { personal: false, deleted: false, visibility: "private" },
  spaceTeam: { personal: false, deleted: false, visibility: "team" },
  spacePublic: { personal: false, deleted: false, visibility: "public" },
  spaceLinksOff: { personal: false, deleted: false, visibility: "public" },
  deletedPersonal: { personal: true, deleted: true, visibility: "team" },
  deletedSpace: { personal: false, deleted: true, visibility: "team" },
};

/** What a surface checks: a policy action, or one of the listing rules. */
export type SurfaceAction =
  | PolicyAction
  /** Appears in list or search results. */
  | "list"
  /** Appears in the trash listing (R.trash): deleted and the caller may undelete it. */
  | "trash"
  /** /p/: served to anyone while public and live, whoever asks. */
  | "public.link"
  /** Not artifact-scoped: any caller who reaches the surface at all. */
  | "reach"
  /** #1499: a folder write in the caller's own My Artifacts (the owner's right): a session the cap leaves writable. */
  | "folder.write"
  /** #3929: pin a page for oneself: any page that shows in the caller's lists (as "list"), capped callers included. */
  | "pin"
  /** #4270: a doc's live Yjs state over REST: a read (capped callers included) that needs a session. */
  | "agent.profile"
  | "doc.state"
  /** #4005: sign or decline a signature request (any uncapped signed-in viewer, including self-hosted guests). */
  | "signature.act"
  /** #5211: Hosted AI "Ask Agent" route floor (signed-in uncapped commenter). */
  | "ai.ask"
  /** #5034: artifact agent actions (team editors only; guests always denied with 403). */
  | "agent.actions";

const READS: readonly SurfaceAction[] = [
  "view",
  "versions",
  "version.file",
  "thumbnail.read",
  "content.mint",
  "data.read",
  "events",
  "subscribe",
];
const EDITS: readonly SurfaceAction[] = [
  "version.text",
  "publish",
  "restore",
  "upload",
];
const FULL: readonly SurfaceAction[] = [
  "share",
  "unshare",
  "visibility",
  "delete",
  "undelete",
  "data.reset",
  "move",
];
const isEditor = (l: AccessLevel | null) =>
  l === "editor" || l === "manager" || l === "owner";
const isFull = (l: AccessLevel | null) => l === "manager" || l === "owner";

export type Via = "rest" | "mcp" | "content";

/**
 * #681: who may change the artifact's live data. The fixture's artifacts
 * keep the default "viewers"; the matrix probes data writes and anon ids
 * again on "editors" clones.
 */
export type DataWritersCase = "viewers" | "editors";

/** Effective traits for `who`, given whether `guestsReadOnly` (HOSTED=1) is on. */
export function traitsFor(who: CallerName, guestsReadOnly = true): Traits {
  const base = TRAITS[who];
  if (!guestsReadOnly && base.role === "guest") {
    return { ...base, capped: false };
  }
  return base;
}

/** Effective level for `who` on `art`, given whether `guestsReadOnly` (HOSTED=1) is on. */
export function levelFor(
  who: CallerName,
  art: ArtifactName,
  guestsReadOnly = true,
): AccessLevel | null {
  if (!guestsReadOnly) {
    if (who === "guestShared" && art === "spacePrivate") return "editor";
    if (
      who === "guestMappedEditor" &&
      (art === "spacePrivate" || art === "spaceTeam" || art === "spacePublic")
    )
      return "editor";
    if (
      who === "everySpaceGuest" &&
      (art === "spacePrivate" ||
        art === "spaceTeam" ||
        art === "spacePublic" ||
        art === "spaceLinksOff")
    )
      return "editor";
  }
  return EXPECTED[who][art];
}

/** Whether `who` may take `action` on `art` through a `via` surface. */
export function expected(
  who: CallerName,
  art: ArtifactName,
  action: SurfaceAction,
  via: Via = "rest",
  traits?: Traits,
  dataWriters: DataWritersCase = "viewers",
  guestsReadOnly = true,
): "allow" | "deny" {
  const t = traits ?? traitsFor(who, guestsReadOnly);
  const a = ART[art];
  const level = levelFor(who, art, guestsReadOnly);
  const yes = (b: boolean) => (b ? "allow" : "deny");
  if (action === "public.link")
    return yes(a.visibility === "public" && !a.deleted);
  if (via === "mcp" && !t.mcp) return "deny";
  if (action === "reach") return "allow";
  const writer = t.session && !t.capped;
  if (action === "folder.write") return yes(writer && t.team);
  if (action === "trash") return yes(a.deleted && writer && isFull(level));
  if (a.deleted) return yes(action === "undelete" && writer && isFull(level));
  if (level === null) return "deny";
  if (action === "list" || action === "pin")
    return yes(
      t.session && ((t.team && !t.capped) || (t.grants ?? []).includes(art)),
    );
  if (READS.includes(action)) return "allow";
  if (action === "doc.state") return yes(t.session);
  if (action === "agent.profile") return yes(t.team && !t.capped);
  // #4201: a pure Viewer share without inherited comment access cannot read
  // comments (in this fixture: guestShared's viewer share on personalPrivate).
  if (action === "comments.read")
    return yes(!(who === "guestShared" && art === "personalPrivate"));
  // Private presenter reads require editor access. A billing plan write cap
  // does not block this read; guest and restricted account caps still do.
  if (action === "presenter.notes")
    return yes(t.session && !t.capped && isEditor(level));
  // Data writes: "viewers" lets anyone who can view write (anonymous
  // callers reach a level only on public artifacts); "editors" only uncapped
  // editors and up. Storage is signed-in and uncapped only.
  if (action === "data.write")
    return yes(
      dataWriters === "editors"
        ? writer && isEditor(level)
        : writer || !t.session,
    );
  // Comments: as data writes under "viewers" (a capped caller is read-only),
  // except a pure Viewer share with no inherited comment access.
  if (action === "comments.write")
    return yes(
      (writer || !t.session) &&
        !(who === "guestShared" && art === "personalPrivate"),
    );
  if (action === "storage") return yes(writer);
  if (action === "copy") return yes(writer && t.team);
  if (action === "signature.act") return yes(writer);
  if (action === "ai.ask")
    return yes(writer && !(who === "guestShared" && art === "personalPrivate"));
  if (action === "agent.actions")
    return yes(writer && t.team && isEditor(level));
  if (action === "thumbnail.write")
    // A viewer is eligible for the first thumbnail only, through a share or
    // a team role on a team artifact (never public visibility alone); the
    // probe stops at eligibility (handler: a stored one is never replaced).
    return yes(
      writer &&
        (isEditor(level) ||
          (a.visibility === "team" && t.team) ||
          (who === "guestShared" && art === "personalPrivate")),
    );
  if (EDITS.includes(action)) return yes(writer && isEditor(level));
  if (FULL.includes(action)) return yes(writer && isFull(level));
  if (action === "transfer")
    return yes(writer && level === "owner" && a.personal);
  // anonId: anonymous callers who may write ("viewers"), over REST.
  if (action === "anonId")
    return yes(!t.session && via === "rest" && dataWriters === "viewers");
  return "deny";
}

/** Instance actions that need an uncapped org owner or admin. */
const ADMIN_ACTIONS = new Set([
  "members.manage",
  "transfer.departed",
  "space.create",
  "space.adminSelfAdd",
  "org.mappings",
  "restricted.groups",
  "restricted.member",
  "settings.manage",
  "usage.read",
  "audit.read",
  "github.manage",
  "billing.manage",
  // #5711: the plan cap keeps it (no matrix caller has that cap).
  "byok.remove",
]);

/**
 * The writes readOnlyCap leaves open to a capped caller (CAPPED_ALLOWED in
 * src/http/middleware.ts), as ROUTE_POLICY keys. The matrix derives the
 * list from the middleware itself ("readOnlyCap's open writes") and fails
 * when they differ.
 */
export const CAPPED_WRITES: readonly string[] = [
  "PATCH /api/v1/me",
  "DELETE /api/v1/me/sign-in-methods/:provider",
  "POST /api/v1/artifacts/:id/data/:col/query",
  "POST /api/v1/artifacts/:id/pdf",
  "POST /api/v1/artifacts/:id/pin",
  "DELETE /api/v1/artifacts/:id/pin",
  "DELETE /api/v1/tokens/:id",
  "DELETE /api/v1/oauth-clients/:grantId",
  "DELETE /api/v1/bus/machines/:id",
  "DELETE /api/v1/bus/send-keys/:name",
  "DELETE /api/v1/bus/reach/:id",
  "POST /api/v1/notices/guest_shares/dismiss",
  // #2590: the route's own policy decides (a guest holding a commenter share).
  "PUT /api/v1/artifacts/:id/data/:col/:doc",
  "PATCH /api/v1/artifacts/:id/data/:col/:doc",
  "DELETE /api/v1/artifacts/:id/data/:col/:doc",
  "POST /api/v1/artifacts/:id/comments",
  "POST /api/v1/artifacts/:id/comments/:threadId/replies",
];

/** Additional middleware exceptions for a guest cap with per-share authorization. */
export const GUEST_CAPPED_WRITES = [
  ...CAPPED_WRITES,
  "PATCH /api/v1/artifacts/:id/comments/:threadId/comments/:commentId",
  "DELETE /api/v1/artifacts/:id/comments/:threadId/comments/:commentId",
];

/**
 * Whether `who` passes an instance route's guard (`{ org }` or `{ user }`)
 * and every rule after it (#839: probes now run past the CSRF check): a
 * capped caller's write is refused (readOnlyCap) unless CAPPED_WRITES
 * lists it, and `space` is the space service's rule.
 */
export function orgExpected(
  who: CallerName,
  rule:
    | { org: string }
    | { user: true; space?: "member" | "manager" | "admin" },
  route: string,
  /**
   * A hosted-only route (OrgSurface.hostedOnly) on a world that isn't
   * hosted: its handler answers 404 to everyone, so every caller is denied.
   * The rule is still evaluated first (an unknown action still throws); on a
   * hosted world, or with no world given, the flag changes nothing.
   */
  world?: { hostedOnly?: boolean; hosted: boolean },
): "allow" | "deny" {
  const v = guardExpected(who, rule, route, world ? world.hosted : true);
  return world?.hostedOnly && !world.hosted ? "deny" : v;
}

/** Routes gated by `{ user: true }` whose handler/service enforces member-only boundaries (never guests). */
const TEAM_ONLY_USER_WRITES = new Set([
  "POST /api/v1/folders",
  "PATCH /api/v1/folders/:id",
  "POST /api/v1/folders/:id/trash",
  "POST /api/v1/folders/:id/restore",
  "POST /api/v1/folders/:id/move",
  "POST /api/v1/folders/:id/merge",
  "PUT /api/v1/folders/:id/shares",
  "DELETE /api/v1/folders/:id/shares/:email",
  "POST /api/v1/artifacts/:id/folder",
  "POST /api/v1/artifacts/:id/memory-always-on",
  "PUT /api/v1/folder-project-links",
  "POST /api/v1/folder-project-links/backfill",
  "DELETE /api/v1/folder-project-links",
  "POST /api/v1/folders/merge/undo",
  "POST /api/v1/me/agent-listens",
  "PATCH /api/v1/tokens/:id",
  "PATCH /api/v1/oauth-clients/:grantId",
  "POST /api/v1/me/inbox/filters",
  "PATCH /api/v1/me/inbox/filters/:id",
  "DELETE /api/v1/me/inbox/filters/:id",
  "POST /api/v1/me/inbox/bulk",
  "PUT /api/v1/graph/rules/:scopeKind/:scopeId",
]);

/** orgExpected's route guard and every rule after it, on any world. */
function guardExpected(
  who: CallerName,
  rule:
    | { org: string }
    | { user: true; space?: "member" | "manager" | "admin" },
  route: string,
  guestsReadOnly = true,
): "allow" | "deny" {
  const t = traitsFor(who, guestsReadOnly);
  const yes = (b: boolean) => (b ? "allow" : "deny");
  if (!t.session) return "deny";
  const write = !route.startsWith("GET ");
  if (write && t.capped && !CAPPED_WRITES.includes(route)) return "deny";
  const admin = (t.role === "owner" || t.role === "admin") && !t.capped;
  if ("user" in rule) {
    if (rule.space === "member") return yes(admin || t.sRole !== undefined);
    if (rule.space === "manager")
      return yes(t.team && (admin || t.sRole === "manager"));
    if (rule.space === "admin") return yes(admin);
    if (!t.team && TEAM_ONLY_USER_WRITES.has(route)) return "deny";
    return "allow";
  }
  if (ADMIN_ACTIONS.has(rule.org)) return yes(admin);
  switch (rule.org) {
    // The cap doesn't hide settings from members (read only).
    case "settings.read":
      return yes(t.team);
    // #3313: custom-domain sites: the uncapped owner or admin. A write also
    // needs a cookie session, which the handler enforces. Its own return, so
    // it cannot join the owner-only group below.
    case "sites.manage":
      return yes((t.role === "owner" || t.role === "admin") && !t.capped);
    case "directory.manage":
    // Cookie sessions only: the handler refuses a PAT or grant (tested in
    // directory.disconnect.test.ts; the matrix probes writes by cookie).
    case "directory.disconnect":
    // #2552: the version machines run: the uncapped owner, cookie session only.
    case "bus.run_version":
    case "bus.updates_paused":
    // cloud#862: the owner's referral invites, cookie session only (the
    // handler refuses bearer auth; tested in referrals.862.test.ts).
    case "billing.allocate":
    case "referrals.manage":
      return yes(t.role === "owner" && !t.capped);
    // Any /api/v1 credential (session or PAT), the uncapped owner's only.
    case "broker.check":
    // Parity 2: the install-wide guest summary, the uncapped owner's only.
    case "notices.manage":
    // #2520: the login domains and joining rule, the uncapped owner.
    case "login.manage":
      return yes(t.role === "owner" && !t.capped);
    // Parity 2: one's own guest-share notice, any non-guest (a cap too).
    case "notices.own":
    // #2632: one's own first-run checklist, any non-guest (a cap too).
    case "onboarding.own":
      return yes(t.team);
    case "tokens.create":
    // #1291: bus agents (GET R.busAgents), as canConnect.
    case "mcp.connect":
    // #2577: the team picker's list, members uncapped.
    case "teammates.read":
    // #2619: fixed-field GitHub events list, active uncapped team members only.
    case "github.read":
      return yes(t.team && !t.capped);
    case "artifact.create":
      return yes(t.team && !t.capped);
  }
  throw new Error(`no expectation for ${rule.org}`);
}

/** The space service's write rules (S and its clones; never a personal space). */
export function spaceExpected(
  who: CallerName,
  rule: "admin" | "manager" | "none",
  guestsReadOnly = true,
): "allow" | "deny" {
  const t = traitsFor(who, guestsReadOnly);
  if (!t.session || !t.team || t.capped || rule === "none") return "deny";
  const admin = t.role === "owner" || t.role === "admin";
  if (rule === "admin") return admin ? "allow" : "deny";
  return admin || t.sRole === "manager" ? "allow" : "deny";
}
