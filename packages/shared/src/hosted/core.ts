// Hosted M1 building blocks used by the core schemas (Me, Member,
// ArtifactSummary). Imports only zod, so schemas.ts can depend on it without
// a cycle. Index: packages/shared/HOSTED_CONTRACT.md.
import { z } from "zod";

/** A role in a space. Space managers get AccessLevel "manager" on its artifacts. */
export const SpaceRoleSchema = z.enum(["viewer", "editor", "manager"]);
export type SpaceRole = z.infer<typeof SpaceRoleSchema>;

/** Every artifact belongs to one space; each user has one personal space (id = user id). */
export const SpaceKindSchema = z.enum(["personal", "shared"]);
export type SpaceKind = z.infer<typeof SpaceKindSchema>;

/** The space an artifact lives in, as summaries and Me carry it. */
export const SpaceRefSchema = z.object({
  id: z.string(),
  kind: SpaceKindSchema,
  /** Personal: the owner's effective name. */
  name: z.string(),
  /** Public links allowed in this space (always true for personal spaces). */
  publicLinks: z.boolean(),
});
export type SpaceRef = z.infer<typeof SpaceRefSchema>;

/** Me.spaces item: a shared space the caller has a role in. */
export const MySpaceSchema = SpaceRefSchema.extend({ myRole: SpaceRoleSchema });
export type MySpace = z.infer<typeof MySpaceSchema>;

export const MemberStatusSchema = z.enum(["active", "suspended", "removed"]);
export type MemberStatus = z.infer<typeof MemberStatusSchema>;

/** Linked sign-in identities (Member.identities); admins may reset a specific provider. */
export const IdentityProviderSchema = z.enum([
  "google",
  "microsoft",
  "github",
  "apple",
]);
export type IdentityProvider = z.infer<typeof IdentityProviderSchema>;

/** A directory group, keyed by Google's stable group id (never the email). */
export const GroupRefSchema = z.object({
  groupId: z.string(),
  email: z.string(),
  /** Google group name once synced. */
  name: z.string().nullable(),
});
export type GroupRef = z.infer<typeof GroupRefSchema>;

/**
 * A member's restriction (Member.restriction): manual (R.memberRestricted,
 * any sync mode) and/or restricted groups they belong to. Restricted if
 * either applies. Frozen group restrictions stay in force.
 */
export const RestrictionSchema = z.object({
  manual: z.boolean(),
  groups: z.array(GroupRefSchema),
});
export type Restriction = z.infer<typeof RestrictionSchema>;

/**
 * Why a user's access is capped below their roles: guest, or restricted
 * (manual flag or restricted group), or plan (hosted billing: a free or
 * read-only instance, for everyone but the org owner; writes only, reads
 * are kept; Me.instance.billing says why).
 */
export const CapReasonSchema = z.enum(["guest", "restricted", "plan"]);
export type CapReason = z.infer<typeof CapReasonSchema>;

/** Hosted billing tier (the UI's tier copy). Null when self-hosted. */
export const TierSchema = z.enum(["trial", "team", "business"]);
export type Tier = z.infer<typeof TierSchema>;
/** Parse a TIER env value: a Tier, or null (unset, empty or unknown). The only parser: import it from here. */
export const parseTier = (raw: string | undefined): Tier | null => {
  const r = TierSchema.safeParse((raw ?? "").trim());
  return r.success ? r.data : null;
};

/** Directory binding mode: off (none), google (syncing), frozen (Team: kept, edited by hand). */
export const DirectoryModeSchema = z.enum(["off", "google", "frozen"]);
export type DirectoryMode = z.infer<typeof DirectoryModeSchema>;

/**
 * Instance feature flags, as Me.instance.features reports them.
 * spaces: spaces and roles; sync_google: directory sync running;
 * sync_frozen: Team, the Team trial, Solo and free, and self-host: synced rows kept and edited by hand;
 * guests_read_only: guests capped at viewer (REPORTED ONLY, see below);
 * content_revocation: uid-bound /c/ content tokens re-check the user's
 * status (a space's publicLinks is never part of the /p/ check: off only
 * refuses new public links);
 * usage_off: hosted, the Usage page and R.usage are 404;
 * bus: the agent bus answers on a hosted install (HOSTED=1 turns it off
 * otherwise; #1299's interim switch, dropped at the gate lift). Read from the
 * env (parseFeatures), never from the plan's tier flags.
 *
 * All but guests_read_only come from the FEATURES env (comma list, set per
 * tier by provisioning; self-hosted default empty = today's behaviour).
 * guests_read_only has ONE source, authConfig.guestsReadOnly: true on hosted
 * installs (HOSTED=1), false on self-hosted installs (where guests granted
 * Editor can edit). FEATURES can't set it.
 */
export const FEATURE_FLAGS = [
  "spaces",
  "sync_google",
  "sync_frozen",
  "guests_read_only",
  "content_revocation",
  "usage_off",
  "bus",
] as const;
export const FeatureFlagSchema = z.enum(FEATURE_FLAGS);
export type FeatureFlag = z.infer<typeof FeatureFlagSchema>;
export const FeaturesSchema = z.array(FeatureFlagSchema);
export type Features = z.infer<typeof FeaturesSchema>;
/** A flag the FEATURES env may set. */
export type EnvFeatureFlag = Exclude<FeatureFlag, "guests_read_only">;
/** Flags the FEATURES env may set (every flag except guests_read_only). */
export const ENV_FEATURE_FLAGS = FEATURE_FLAGS.filter(
  (f): f is EnvFeatureFlag => f !== "guests_read_only",
);
/** Parse a FEATURES env value. Unknown entries and guests_read_only are dropped. The only parser: import it from here. */
export const parseFeatures = (raw: string | undefined): FeatureFlag[] => [
  ...new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s): s is FeatureFlag =>
        (ENV_FEATURE_FLAGS as readonly string[]).includes(s),
      ),
  ),
];

/**
 * The FEATURES each hosted tier sets (provisioning writes them; hosted adds
 * usage_off on every tier). Directory sync is Business only: Business has
 * sync_google. Team and the invite trial (the Team trial) have sync_frozen:
 * synced rows stay and are edited by hand, user status is still polled, no
 * group data is read. The dashboard hides Directory for frozen hosted plans
 * (OA Frontend's #2134); Me.instance.directory still reports state for
 * owners. Solo and free report the trial's flags (planFeatures), so
 * sign-in and user-status checks keep running after a downgrade. A downgrade only swaps sync_google for
 * sync_frozen: it never widens access (spec 4.5).
 */
export const TIER_FEATURES: Readonly<Record<Tier, readonly EnvFeatureFlag[]>> =
  {
    trial: ["spaces", "sync_frozen", "content_revocation"],
    team: ["spaces", "sync_frozen", "content_revocation"],
    business: ["spaces", "sync_google", "content_revocation"],
  };

/** Me.instance.directory.mode from the flags: sync_google wins, then sync_frozen, else off. */
export const directoryModeOf = (
  features: readonly FeatureFlag[],
): DirectoryMode =>
  features.includes("sync_google")
    ? "google"
    : features.includes("sync_frozen")
      ? "frozen"
      : "off";

/**
 * Directory sync state (SyncStatus.state, Me.instance.directory.state).
 * ok; backoff (429/5xx); auth_failed (401/invalid_grant); customer_mismatch;
 * scope_missing (a granted scope was revoked: Admin SDK 403
 * insufficientPermissions; fix copy "reconnect and grant all scopes");
 * never (no success yet); pending_confirm (consent stored, waiting for
 * the connecting owner to confirm or cancel; nothing synced yet).
 */
export const SyncStateSchema = z.enum([
  "ok",
  "backoff",
  "auth_failed",
  "customer_mismatch",
  "scope_missing",
  "never",
  "pending_confirm",
]);
export type SyncState = z.infer<typeof SyncStateSchema>;

/** Me.instance.directory: the binding mode plus health for the banner. */
export const InstanceDirectorySchema = z.object({
  mode: DirectoryModeSchema,
  /** Null when mode is off. */
  healthy: z.boolean().nullable(),
  /** First failure of the current outage (ISO), else null. */
  unhealthySince: z.string().nullable(),
  /** Show the "sync unhealthy" banner: unhealthy for 1 h or more. Org owner and admins only (false for others). */
  banner: z.boolean(),
  /** True while sync is unhealthy: agent PATs and MCP grants aren't capped at 24 h, so they aren't re-verified ("agent tokens not re-verified", owners). */
  tokensUnverified: z.boolean(),
  /** Sync state for the banner. Org owner and admins only; null for others (members can't read health). */
  state: SyncStateSchema.nullable(),
  /** lastSuccessAt + 7 days once that has passed, else null. Informational: access is unchanged when stale. Org owner and admins only; null for others. */
  staleAt: z.string().nullable(),
  /** A Google directory is connected, live or pending (#2149). Owners and admins only; absent for others and when mode is off. */
  bound: z.boolean().optional(),
  /** Whether directory connect is configured and reachable in this invocation (#4838). Owners and admins only; absent for others and when mode is off. */
  connectAvailable: z.boolean().optional(),
  /** Frozen edits the thaw would put back: changed roles on synced people (not removals, manual adds or removed users). Owners and admins only, while the mode is frozen (#2150). */
  pendingReverts: z.number().int().optional(),
  /** The last thaw (Team to Business) that put roles back, within 3 days: id (the thaw's own start marker), people put back, their first 2 names, ISO time of the latest revert. Owners and admins only; absent when none (#2150). */
  lastThaw: z
    .object({
      id: z.string(),
      /** Distinct people put back. */
      reverted: z.number().int(),
      /** Display names (email if none) of the first 2 of them. */
      names: z.array(z.string()),
      at: z.string(),
    })
    .optional(),
  /** Held sweeps waiting for the owner, snoozed ones not counted (#412). 0 for non-admins. */
  heldSweeps: z.number().int(),
});
export type InstanceDirectory = z.infer<typeof InstanceDirectorySchema>;

export const SignInModeSchema = z.enum(["access", "direct"]);
export type SignInMode = z.infer<typeof SignInModeSchema>;
export const SignInProviderIdSchema = z.enum([
  "access",
  "google",
  "microsoft",
  "github",
  "apple",
  "email",
]);
export type SignInProviderId = z.infer<typeof SignInProviderIdSchema>;

/** The order sign-in methods are named in (emails and UI copy). */
export const SIGN_IN_METHOD_ORDER: readonly SignInProviderId[] = [
  "google",
  "microsoft",
  "github",
  "apple",
  "access",
  "email",
];

/** `methods` deduplicated, in SIGN_IN_METHOD_ORDER. */
export const orderSignInMethods = (
  methods: readonly SignInProviderId[],
): SignInProviderId[] =>
  SIGN_IN_METHOD_ORDER.filter((m) => methods.includes(m));

export const InstanceSignInSchema = z.object({
  mode: SignInModeSchema,
  providers: z.array(SignInProviderIdSchema),
  /**
   * Owners only: why a configured sign-in method is off, as full sentences
   * saying what to do (shown verbatim). Absent for everyone else; empty when
   * nothing is wrong. Optional: older servers omit it.
   */
  problems: z.array(z.string()).optional(),
});
export type InstanceSignIn = z.infer<typeof InstanceSignInSchema>;

/** How the current request was authenticated. */
export const AuthMethodSchema = z.enum([
  "access",
  "google",
  "microsoft",
  "github",
  "apple",
  "code",
  "pat",
  "oauth",
  "dev",
  "test",
  "reviewer",
  "support_impersonation",
]);
export type AuthMethod = z.infer<typeof AuthMethodSchema>;

export const MeAuthSchema = z.object({
  method: AuthMethodSchema,
  /** Capped (a guest while guests_read_only, or a restricted member): hide publish, edit, share and data writes. */
  readOnly: z.boolean(),
  /** Why readOnly, or null. */
  cap: CapReasonSchema.nullable(),
  /** Session expiry (ISO); null for PATs and OAuth bearers. */
  expiresAt: z.string().nullable(),
  /** Present only during an active read-only support impersonation session (open-artifacts-cloud#1132). */
  impersonatedBy: z
    .object({
      operator: z.string(),
      expiresAt: z.string(),
    })
    .optional(),
});
export type MeAuth = z.infer<typeof MeAuthSchema>;

/**
 * Notices R.noticeDismiss can dismiss (parity 2). guest_shares: per user
 * (each member's own list); guest_summary: install-wide (the org owner's).
 */
export const NoticeIdSchema = z.enum(["guest_shares", "guest_summary"]);
export type NoticeId = z.infer<typeof NoticeIdSchema>;

/** At most this many Me.notices.guestShares items; `more` says there are others. */
export const GUEST_SHARES_NOTICE_LIMIT = 50;

/** At most this many Me.notices.guestSummary.guestOwners; `more` says there are others. */
export const GUEST_OWNERS_NOTICE_LIMIT = 50;

/**
 * One share a guest holds above viewer on an artifact the caller owns, which
 * the guest cap (on for every install since parity 2) now reads as viewer.
 * The share row keeps its role. guestEmail is the share's address, which may
 * not have signed in yet (it becomes a guest at its first Access sign-in).
 */
export const GuestShareNoticeItemSchema = z.object({
  artifactId: z.string(),
  /** The artifact's title (the caller owns the artifact). */
  title: z.string(),
  guestEmail: z.string(),
  /** The share's stored role (above viewer). */
  role: z.enum(["editor"]),
});
export type GuestShareNoticeItem = z.infer<typeof GuestShareNoticeItemSchema>;

/** Me.notices.guestShares: newest share first, at most GUEST_SHARES_NOTICE_LIMIT. */
export const GuestSharesNoticeSchema = z.object({
  items: z.array(GuestShareNoticeItemSchema).max(GUEST_SHARES_NOTICE_LIMIT),
  /** More shares than items. */
  more: z.boolean(),
});
export type GuestSharesNotice = z.infer<typeof GuestSharesNoticeSchema>;

/** A guest who owns live artifacts (R.memberTransfer moves them). */
export const GuestOwnerSchema = z.object({
  userId: z.string(),
  email: z.string(),
  /** Live artifacts in their personal space. */
  artifacts: z.number().int().positive(),
  /** Any status: a guest who left still owns what they made. */
  status: MemberStatusSchema,
});
export type GuestOwner = z.infer<typeof GuestOwnerSchema>;

/**
 * Me.notices.guestSummary, the org owner's install-wide view: counts only for
 * shares (no titles, no guest emails), plus the guests who own artifacts.
 */
export const GuestSummaryNoticeSchema = z.object({
  /** Guest shares above viewer on live artifacts, install-wide. */
  shares: z.number().int().nonnegative(),
  /** Distinct artifact owners those shares are on. */
  owners: z.number().int().nonnegative(),
  /** Most live artifacts first, at most GUEST_OWNERS_NOTICE_LIMIT. */
  guestOwners: z.array(GuestOwnerSchema).max(GUEST_OWNERS_NOTICE_LIMIT),
  /** More guest owners than listed. */
  more: z.boolean(),
});
export type GuestSummaryNotice = z.infer<typeof GuestSummaryNoticeSchema>;

/**
 * Me.notices: one-time notices, on Access-only installs only. Each is absent
 * when empty or dismissed (R.noticeDismiss), and Me.notices is absent when
 * none is present.
 */
export const MeNoticesSchema = z.object({
  /** Any non-guest member, for artifacts they own. Dismissed per user. */
  guestShares: GuestSharesNoticeSchema.optional(),
  /** The uncapped org owner only. Dismissed install-wide. */
  guestSummary: GuestSummaryNoticeSchema.optional(),
});
export type MeNotices = z.infer<typeof MeNoticesSchema>;

/**
 * Actions the caller may take on one artifact (ArtifactSummary.can). P3's
 * internal superset is PolicyAction, so ArtifactAction doesn't clash.
 */
export const ARTIFACT_ACTIONS = [
  "edit",
  "share",
  "setVisibility",
  "delete",
  "transfer",
  "move",
  "dataWrite",
] as const;
export type ArtifactAction = (typeof ARTIFACT_ACTIONS)[number];
export const ArtifactCanSchema = z.object({
  /** Publish a version, restore, upload, patch title/description. */
  edit: z.boolean(),
  share: z.boolean(),
  setVisibility: z.boolean(),
  /** Delete and undelete. */
  delete: z.boolean(),
  /** Hand a personal artifact to another person (personal owner only). */
  transfer: z.boolean(),
  /** Move into a shared space. */
  move: z.boolean(),
  /** Live-data and storage writes, role-wise (the artifact still needs the capability). False for guests and restricted members, and for viewers when the artifact's dataWriters is "editors"; other viewers keep it. */
  dataWrite: z.boolean(),
  /** #4201: may read comments and asks (absent: older server or anonymous public viewer). */
  readComments: z.boolean().optional(),
  /** #682: may comment (absent: the shell derives it from who is viewing). */
  comment: z.boolean().optional(),
});
export type ArtifactCan = z.infer<typeof ArtifactCanSchema>;

export type HostedAccessLevel = "viewer" | "editor" | "manager" | "owner";

/**
 * The action table (P3 "Actions per level") as one pure function, shared by
 * the server and the mocks. `personal`: the artifact is in a personal space.
 * `cap`: the caller's cap; a capped caller gets viewer actions minus data writes.
 * `dataWriters`: the artifact's (#681); "editors" takes data writes from
 * viewers, and so does leaving it out (fail closed).
 * `commenterPath`: a grant path's word is Commenter. A capped guest then keeps
 * the live-data write where the page lets viewers write, as the server's can()
 * allows it (#1499).
 * `sealed`: the page is in a sealed folder (memory): it is never shared, made
 * team or public, moved or transferred, so those four flags are false.
 */
export function artifactCan(
  level: HostedAccessLevel,
  opts: {
    personal: boolean;
    cap?: CapReason | null;
    dataWriters?: "editors" | "viewers";
    commenterPath?: boolean;
    sealed?: boolean;
  },
): ArtifactCan {
  const capped = opts.cap != null;
  const write = !capped && level !== "viewer";
  const full = !capped && (level === "manager" || level === "owner");
  const out = full && opts.sealed !== true;
  const viewersWrite = (opts.dataWriters ?? "editors") === "viewers";
  return {
    edit: write,
    share: out,
    setVisibility: out,
    delete: full,
    transfer: out && level === "owner" && opts.personal,
    move: out,
    // Undefined dataWriters reads as "editors" (fail closed), as the
    // server's can() does. A capped guest writes only through a Commenter
    // path, where viewers may write.
    dataWrite: capped
      ? opts.cap === "guest" && opts.commenterPath === true && viewersWrite
      : viewersWrite || level !== "viewer",
  };
}
