import {
  GITHUB_EVENT_KINDS,
  GITHUB_FOLLOW_KINDS,
  GITHUB_REPO_VISIBILITIES,
  MEMORY_LIMITS,
  RoleSchema,
  SpaceKindSchema,
  SpaceRoleSchema,
  VisibilitySchema,
} from "@oa/shared";
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { PHYSICAL_FORMATS } from "./artifact-format.js";

const inList = (col: string, values: readonly string[]) =>
  sql.raw(`"${col}" in (${values.map((v) => `'${v}'`).join(", ")})`);

export const revokedSessions = sqliteTable(
  "revoked_sessions",
  {
    sid: text("sid").primaryKey(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("revoked_sessions_expiry").on(t.expiresAt)],
);

// EMAIL RULE: all email writes and lookups go through normalizeEmail() (@oa/auth-core),
// because SQLite COLLATE NOCASE only folds ASCII.
//
// FTS RULE (for B8): artifact_search rows use rowid = artifacts.rowid (the implicit
// integer rowid). Insert with that rowid and delete with
// `DELETE FROM artifact_search WHERE rowid = (SELECT rowid FROM artifacts WHERE id = ?)`;
// deleting by the UNINDEXED artifact_id column is a full scan.
//
// NOTE: users.email and shares.email need `COLLATE NOCASE`, which Drizzle cannot
// express; migrations/0001_init.sql is hand-edited for those two columns.
export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull().unique(),
    /** IdP name (or the sign-in default); refreshed on every sign-in. */
    name: text("name").notNull(),
    /** The name the user chose (PATCH /me); never touched by sign-in. */
    displayName: text("display_name"),
    handle: text("handle"),
    role: text("role").notNull(),
    createdAt: integer("created_at").notNull(),
    lastSeenAt: integer("last_seen_at"),
    /**
     * When an admin last invited this address (ms; null = never invited by
     * inviteMember: directory-synced, share-guest and code-joined rows).
     * Only a never-signed-in row with this set lapses (#2520).
     */
    invitedAt: integer("invited_at"),
    /** Bumped to end every session of the user (role change, link reset, P3 sync). */
    sessionEpoch: integer("session_epoch").notNull().default(0),
    /** MemberStatus (@oa/shared): active | suspended | removed. P3's sync sets it; sign-in refuses non-active. */
    status: text("status").notNull().default("active"),
    /**
     * A restriction cap (P3), from an admin's manual flag or from a restricted
     * Google group (sync keeps it, manual never lifts the group one). No CHECK:
     * 0008's precedent, an ADD COLUMN check needs a table rebuild.
     */
    restrictedManual: integer("restricted_manual").notNull().default(0),
    restrictedSync: integer("restricted_sync").notNull().default(0),
    /**
     * 1 only for a guest deactivated because their last share went (status
     * 'removed'): the one removal a new share undoes (putShare). An admin or
     * directory removal clears it, so that removal sticks (P3 T6). Its
     * CHECK (0 or 1) is inline in the ADD COLUMN (hand-edited migration): a
     * table-level check here would make drizzle-kit rebuild the table.
     */
    guestLapsed: integer("guest_lapsed").notNull().default(0),
    /**
     * When status last changed (ms; null = never). An OAuth grant issued at
     * or before it is refused, so a grant minted during a suspension, or
     * missed by the KV revocation, never survives an unsuspend (P3 T6).
     */
    statusChangedAt: integer("status_changed_at"),
    /**
     * 1 after an admin reset the user's Google link (resetIdentity): the next
     * directory users page that lists a Google user at this address relinks
     * this same row (applyUsers) instead of treating the address as recycled.
     * Cleared by whichever links the row first: that relink, or the user's
     * own Google sign-in (googleLinkStmts). Only read while the row has no
     * Google identity.
     */
    googleRelink: integer("google_relink").notNull().default(0),
    /** A different Workspace account holds this address. Mailbox proof is unsafe. */
    emailRecycled: integer("email_recycled").notNull().default(0),
    /**
     * 1 while the row is removed because directory sync removed it (a
     * directory_* reason in setUserStatus). Any other status change and a
     * restore clear it. Restore refuses it (409 directory_managed) while
     * Google sync is on: the next sync would remove them again.
     */
    removedBySync: integer("removed_by_sync").notNull().default(0),
    /**
     * When an admin erased this removed person (ms; null = never, #1204).
     * The row stays (its id is authorship), under the placeholder address
     * with no name. Never cleared: an erased row is never restored.
     */
    erasedAt: integer("erased_at"),
    /**
     * When an erase of this removed person began (ms; null = none under way,
     * #1499). Set before the purge; restore and revive refuse while set, and
     * the erase retry resumes from it.
     */
    eraseClaimedAt: integer("erase_claimed_at"),
    /**
     * 0 after the person turned off comment emails (#1467), in the dashboard
     * or by the unsubscribe link in one. New rows default to on.
     */
    commentEmail: integer("comment_email").notNull().default(1),
  },
  (t) => [
    check("users_role_check", inList("role", RoleSchema.options)),
    uniqueIndex("users_handle_unique")
      .on(t.handle)
      .where(sql`${t.handle} is not null`),
    index("users_active_owners_idx")
      .on(t.id)
      .where(sql`${t.role} = 'owner' and ${t.status} = 'active'`),
  ],
);

// P3: every artifact lives in a space. A personal space's id is its owner's
// user id - the id IS the ownership, the single source of truth (one row per
// user, created by the users_personal_space trigger), so today's installs map
// 1:1 with no access change. No FK on owner_user_id; removing a member deletes
// the space when it is empty, else re-points it at the instance owner. A
// personal space never has members, group mappings or all_members_role
// (migration triggers + a CHECK).
export const spaces = sqliteTable(
  "spaces",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    ownerUserId: text("owner_user_id"),
    /** The role every member gets in this shared space; null = none (P3 T9). */
    allMembersRole: text("all_members_role"),
    /**
     * Public links toggle (P3 T9): when 0 it refuses NEW public links only.
     * Existing public artifacts keep working (the toggle never revokes), and
     * moving a public artifact into this space rewrites it to team.
     * New rows default to 0 (fail closed); the 0009 backfill sets 1 on the
     * personal spaces that predate the toggle.
     */
    publicLinks: integer("public_links").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (t) => [
    // GET R.spaces: shared spaces by name, without walking personal ones.
    // Partial, so a user insert (its personal space) writes no index entry.
    index("spaces_kind_name_idx")
      .on(t.kind, t.name, t.id)
      .where(sql`${t.kind} = 'shared'`),
    check("spaces_kind_check", inList("kind", SpaceKindSchema.options)),
    check(
      "spaces_all_members_role_check",
      sql`${t.allMembersRole} is null or ${t.allMembersRole} in ('viewer', 'editor', 'manager')`,
    ),
    check("spaces_public_links_check", sql`${t.publicLinks} in (0, 1)`),
    // Personal spaces are one owner's: no all-members role.
    check(
      "spaces_personal_no_all_members_check",
      sql`${t.kind} = 'shared' or ${t.allMembersRole} is null`,
    ),
  ],
);

// Manual and sync roles are separate rows so a sync pass never overwrites an
// admin's manual grant; the effective role is the max over all sources.
export const spaceMembers = sqliteTable(
  "space_members",
  {
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    source: text("source").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.spaceId, t.userId, t.source] }),
    // "Which shared spaces am I in?" (list scope=spaces): a scan otherwise.
    index("space_members_user_idx").on(t.userId),
    check("space_members_role_check", inList("role", SpaceRoleSchema.options)),
    check("space_members_source_check", inList("source", ["manual", "sync"])),
  ],
);

// A Google group mapped to a space role (P3 T9/T14). Keyed by the immutable
// group id, never the email.
export const groupMappings = sqliteTable(
  "group_mappings",
  {
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    groupId: text("group_id").notNull(),
    groupEmail: text("group_email").notNull(),
    role: text("role").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.spaceId, t.groupId] }),
    check("group_mappings_role_check", inList("role", SpaceRoleSchema.options)),
  ],
);

// "Every space" group mapping (Q5): applies to every shared space, including
// spaces created later, and never to a personal space. Keyed by group id.
export const orgGroupMappings = sqliteTable(
  "org_group_mappings",
  {
    groupId: text("group_id").primaryKey(),
    groupEmail: text("group_email").notNull(),
    role: text("role").notNull(),
  },
  (t) => [
    check(
      "org_group_mappings_role_check",
      inList("role", SpaceRoleSchema.options),
    ),
  ],
);

// A space member an admin edited by hand while sync was frozen (Team), first
// edit wins. kind: override (a synced row changed; manual_role is the manual
// row from before it, null: none, and the thaw puts it back), delete (an
// explicit removal: final, the manual row stays as it is), manual (a manual
// row on a pair with no synced row: kept). The first reconcile after sync
// returns derives the synced role again, audits the outcome and deletes the
// row (P3 T15).
export const frozenEdits = sqliteTable(
  "frozen_edits",
  {
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    at: integer("at").notNull(),
    /** override: the pair's manual role before the first frozen edit; null: none. */
    manualRole: text("manual_role"),
    kind: text("kind").notNull().default("override"),
  },
  (t) => [
    primaryKey({ columns: [t.spaceId, t.userId] }),
    check(
      "frozen_edits_manual_role_check",
      sql`${t.manualRole} is null or ${t.manualRole} in ('viewer', 'editor', 'manager')`,
    ),
    check(
      "frozen_edits_kind_check",
      sql`${t.kind} in ('override', 'delete', 'manual')`,
    ),
  ],
);

// Groups whose members are capped at viewer on every surface (P3 T14).
export const restrictedGroups = sqliteTable("restricted_groups", {
  groupId: text("group_id").primaryKey(),
  groupEmail: text("group_email").notNull(),
  /** When the group was restricted (ms); null for rows written before P3 T9. */
  createdAt: integer("created_at"),
});

// Raw directory rows from the last successful read: a parent_ids list resolves
// nesting locally, and gen tags a sweep's generation (P3 T13/T14).
export const directoryGroups = sqliteTable(
  "directory_groups",
  {
    groupId: text("group_id").primaryKey(),
    email: text("email").notNull(),
    /** Display name from Google Directory (never an email); null until synced/looked up (#2458). */
    name: text("name"),
    parentIds: text("parent_ids").notNull().default("[]"),
    gen: integer("gen").notNull().default(0),
  },
  (t) => [
    check("directory_groups_parent_ids_check", sql`json_valid(${t.parentIds})`),
  ],
);

export const directoryMembers = sqliteTable(
  "directory_members",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => directoryGroups.groupId, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    gen: integer("gen").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.userId] })],
);

// One row per directory key (cursor, customerId, health timestamps); a single
// PK read on the auth path (P3 T13).
export const directoryState = sqliteTable("directory_state", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: text("id").primaryKey(),
    at: integer("at").notNull(),
    actorKind: text("actor_kind").notNull(),
    actorId: text("actor_id"),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    spaceId: text("space_id"),
    detail: text("detail").notNull().default("{}"),
    // The credential behind a user's action (#803): its kind (session, pat,
    // oauth_grant, system) and id (session issue key, PAT id, grant id),
    // never the token. Null outside a request (cron, sync, alarms).
    actorCredKind: text("actor_cred_kind"),
    actorCredId: text("actor_cred_id"),
  },
  (t) => [
    index("audit_events_at_idx").on(t.at),
    index("audit_events_actor_at_idx")
      .on(t.actorId, t.at)
      .where(sql`${t.actorId} is not null`),
    index("audit_events_action_at_idx").on(t.action, t.at),
    index("audit_events_target_at_idx").on(t.targetType, t.targetId, t.at),
    index("audit_events_cred_at_idx")
      .on(t.actorCredKind, t.at)
      .where(sql`${t.actorCredKind} in ('oauth_grant', 'pat')`),
    index("audit_events_space_at_idx")
      .on(t.spaceId, t.at)
      .where(sql`${t.spaceId} is not null`),
  ],
);

export const artifacts = sqliteTable(
  "artifacts",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id),
    /**
     * The space this artifact belongs to (P3). Never null in practice: the
     * artifacts_space_default AFTER INSERT trigger fills it with owner_id for
     * old code that does not write it (rollback-safe), the BEFORE UPDATE guard
     * refuses NULL, and the backfill set it for every pre-spaces row. Nullable
     * here because ADD COLUMN cannot add NOT NULL without a default (0008).
     */
    spaceId: text("space_id").references(() => spaces.id),
    title: text("title").notNull(),
    description: text("description"),
    /** #3461: source artifact id when created via Make a copy; used to build description only for viewers who can read the original. */
    copiedFromId: text("copied_from_id"),
    format: text("format").notNull(),
    visibility: text("visibility").notNull().default("private"),
    currentVersion: integer("current_version").notNull().default(0),
    capabilities: text("capabilities")
      .notNull()
      .default('{"db":false,"viewer":false,"storage":false}'),
    allowAnonymousWrites: integer("allow_anonymous_writes")
      .notNull()
      .default(0),
    /**
     * #681: who may change live data, "viewers" (anyone who can view) or
     * "editors" (editor level and up). The CHECK is inline in 0014's ADD
     * COLUMN. allow_anonymous_writes is kept in step (viewers 1, editors 0)
     * for one release, so a rollback keeps public pages as they were.
     */
    dataWriters: text("data_writers").notNull().default("viewers"),
    /**
     * #682: the built-in comments layer, 1 on (the default) or 0 off. The
     * CHECK is inline in 0025's ADD COLUMN, as for data_writers.
     */
    comments: integer("comments").notNull().default(1),
    /**
     * #2080: who may post when comments are on: "everyone" (the column default,
     * so every artifact from before keeps today's behavior) or "signed-in"
     * (set on insert for new artifacts).
     */
    commentAccess: text("comment_access").notNull().default("everyone"),
    /**
     * #1100: 1 when the artifact is a collaborative doc. Its `format` column
     * stays "markdown" (the stored text, rendered as markdown until the doc
     * editor lands) and the API reports format "doc". Set on create only:
     * other artifacts never become docs. The CHECK is inline in 0034's ADD
     * COLUMN, as for comments.
     */
    doc: integer("doc").notNull().default(0),
    nativeDesign: integer("native_design").notNull().default(0),
    /** Current Slides identity; its stored format remains HTML. */
    slides: integer("slides").notNull().default(0),
    hasThumbnail: integer("has_thumbnail").notNull().default(0),
    /** The version thumbs/{id}.webp depicts; null = unknown (pre-0005) or none. */
    thumbnailVersion: integer("thumbnail_version"),
    lastAgentName: text("last_agent_name"),
    lastAgentVersion: text("last_agent_version"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    /** Failed purge runs so far; each failure defers the next try (cron backoff). */
    purgeAttempts: integer("purge_attempts").notNull().default(0),
    /** Not retried by the purge cron before this time (ms); null = due. */
    archived: integer("archived").notNull().default(0),
    purgeAfter: integer("purge_after"),
    /** #1499: the folder this page sits in; null is the top of its space. */
    folderId: text("folder_id").references((): AnySQLiteColumn => folders.id),
    /** #1499: the folder whose trashing took this page; null otherwise. */
    deletedVia: text("deleted_via"),
    /** #3997: optional URL-safe slug, unique per owner among live artifacts. */
    slug: text("slug"),
    /**
     * #4363: 1 = uploaded as an attachment: kept out of the Library and
     * folder grids until promoted (0); readers of a live parent read it.
     */
    attachmentOnly: integer("attachment_only").notNull().default(0),
    /** #4263: optional publish_artifact importKey, unique per (owner_id, import_key). */
    importKey: text("import_key"),
    /** #4286: JSON {identityId, namespace, name, kind} of the explicitly linked agent override. */
    linkedAgentIdentity: text("linked_agent_identity"),
    /** #4286: user id of the person whose agent is explicitly linked. */
    linkedAgentUserId: text("linked_agent_user_id"),
    /** #4286: timestamp (ms) when the explicit link was set or cleared. */
    linkedAgentUpdatedAt: integer("linked_agent_updated_at"),
  },
  (t) => [
    // Partial indexes only (#248): every index entry is a billed D1 row write,
    // and each publish bumps updated_at. Live rows: the *_live pair. Deleted
    // rows: the owner's trash listing and the purge cron.
    index("artifacts_owner_deleted_idx")
      .on(t.ownerId, t.deletedAt)
      .where(sql`${t.deletedAt} is not null`),
    index("artifacts_deleted_idx")
      .on(t.deletedAt)
      .where(sql`${t.deletedAt} is not null`),
    index("artifacts_visibility_updated_live_idx")
      .on(t.visibility, t.updatedAt)
      .where(sql`${t.deletedAt} is null`),
    index("artifacts_owner_updated_live_idx")
      .on(t.ownerId, t.updatedAt)
      .where(sql`${t.deletedAt} is null`),
    // A space's live artifacts (list scope=space, public-links-off, closeSpace).
    index("artifacts_space_live_idx")
      .on(t.spaceId)
      .where(sql`${t.deletedAt} is null`),
    // A shared space's trash (R.trash), newest deleted first.
    index("artifacts_space_deleted_idx")
      .on(t.spaceId, t.deletedAt)
      .where(sql`${t.deletedAt} is not null`),
    check(
      "artifacts_allow_anon_check",
      sql`${t.allowAnonymousWrites} in (0, 1)`,
    ),
    // #3827 traverses live and trashed pages together in id order.
    index("artifacts_folder_range")
      .on(t.spaceId, t.folderId, t.id)
      .where(sql`${t.folderId} is not null`),
    // #1499: a folder's live pages, and the rows a folder trash took.
    index("artifacts_folder_live")
      .on(t.folderId, t.spaceId)
      .where(sql`${t.folderId} is not null and ${t.deletedAt} is null`),
    index("artifacts_deleted_via")
      .on(t.deletedVia)
      .where(sql`${t.deletedVia} is not null`),
    index("artifacts_folder_trashed")
      .on(t.folderId)
      .where(sql`${t.folderId} is not null and ${t.deletedAt} is not null`),
    uniqueIndex("artifacts_owner_slug_live_idx")
      .on(t.ownerId, t.slug)
      .where(sql`${t.slug} is not null and ${t.deletedAt} is null`),
    check("artifacts_thumbnail_check", sql`${t.hasThumbnail} in (0, 1)`),
    check(
      "artifacts_capabilities_json_check",
      sql`json_valid(${t.capabilities})`,
    ),
    check("artifacts_format_check", inList("format", PHYSICAL_FORMATS)),
    check(
      "artifacts_visibility_check",
      inList("visibility", VisibilitySchema.options),
    ),
  ],
);

// #2018: references only. The profile read joins each page's current grants.
export const agentCommentActivity = sqliteTable(
  "agent_comment_activity",
  {
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    threadId: text("thread_id").notNull(),
    commentId: text("comment_id").notNull(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    identityId: text("identity_id").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.artifactId, t.commentId] }),
    index("agent_comment_recent").on(t.ownerId, t.identityId, t.createdAt),
  ],
);

export const versions = sqliteTable(
  "versions",
  {
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    entry: text("entry").notNull(),
    // JSON: [{path,key,size,contentType}]
    manifest: text("manifest").notNull().default("[]"),
    /** Per-version identity, independent of the artifact's current format. */
    slides: integer("slides").notNull().default(0),
    /** Editor-only Slides notes, never listed in the downloadable manifest. */
    presenterNotes: text("presenter_notes"),
    language: text("language"),
    message: text("message"),
    agentName: text("agent_name"),
    agentVersion: text("agent_version"),
    // The grant or token that published this version: `g:<grantId>` or
    // `t:<tokenId>` (NULL: a session, or written before 0012; `r:`: a private
    // label scrubbed when its publisher's row was deleted, SCRUBBED_VIA).
    agentVia: text("agent_via"),
    // #1968: JSON {identityId, namespace, name, kind} of the bus session the
    // publishing request proved (#1822), set by the server only. NULL: a web
    // publish, an unlinked agent, or a row from before 0031. Never in an API payload.
    agentIdentity: text("agent_identity"),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: integer("created_at").notNull(),
    textIndexed: integer("text_indexed").notNull().default(0),
    /**
     * 1: the DO dropped this version's index job after INDEX_MAX_ATTEMPTS
     * (index_failed), so the lost-job sweep skips it. Undelete resets it.
     */
    indexFailed: integer("index_failed").notNull().default(0),
    /** 1: this version's server thumbnail job ended no_thumb; the pdf sweep skips it. */
    thumbFailed: integer("thumb_failed").notNull().default(0),
    // NULL only on rows written before 0002 (or by pre-0002 code): readers fall
    // back to artifacts.format.
    format: text("format"),
    nativeDesign: integer("native_design").notNull().default(0),
    // #1100: JSON {kind: auto|named|before_agent|restore, by?: {...}} for a
    // doc version saved by the room. NULL: not a doc, or a doc's first version.
    docSave: text("doc_save"),
    // #4143: inline edit session id for coalescing auto-save pauses into one version.
    editSessionId: text("edit_session_id"),
  },
  (t) => [
    primaryKey({ columns: [t.artifactId, t.version] }),
    index("agent_version_recent")
      .on(
        t.createdBy,
        sql`json_extract(${t.agentIdentity}, '$.identityId')`,
        t.createdAt,
      )
      .where(sql`json_valid(${t.agentIdentity})`),
    check("versions_manifest_json_check", sql`json_valid(${t.manifest})`),
    check("versions_format_check", inList("format", PHYSICAL_FORMATS)),
  ],
);

/**
 * #1100: everyone who edited a doc since its previous version, people and
 * agents, written with the version row by the doc room. `key` is the user id
 * (a person), "anon" (an anonymous editor; no address is kept) or the agent's
 * key. Agent fields mirror versions.agent_*: the display layer applies the
 * same private-label rule (isPrivateAgent) on `agent_via`.
 */
export const versionContributors = sqliteTable(
  "version_contributors",
  {
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    kind: text("kind").notNull(),
    key: text("key").notNull(),
    userId: text("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    agentName: text("agent_name"),
    agentVersion: text("agent_version"),
    agentVia: text("agent_via"),
  },
  (t) => [
    primaryKey({ columns: [t.artifactId, t.version, t.kind, t.key] }),
    index("version_contributors_user_idx").on(t.userId),
    check(
      "version_contributors_kind_check",
      inList("kind", ["person", "agent"]),
    ),
  ],
);

export const designRequests = sqliteTable(
  "design_requests",
  {
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    actor: text("actor").notNull(),
    requestId: text("request_id").notNull(),
    version: integer("version").notNull(),
    fingerprint: text("fingerprint").notNull(),
    inverse: text("inverse").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.artifactId, t.actor, t.requestId] }),
    uniqueIndex("design_requests_version").on(t.artifactId, t.version),
  ],
);

export const shares = sqliteTable(
  "shares",
  {
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role").notNull(),
    /** 1 with role 'viewer': a "commenter" share (db/share-role.ts maps it). */
    canComment: integer("can_comment").notNull().default(0),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: integer("created_at").notNull(),
    /** Opaque per-share id (#2458) so deleted-share rowid reuse never misattributes audit rows. */
    shareId: text("share_id"),
  },
  (t) => [
    primaryKey({ columns: [t.artifactId, t.email] }),
    index("shares_email_idx").on(t.email),
    check("shares_role_check", inList("role", ["viewer", "editor"])),
  ],
);

/** Compatibility grants for pre-3269 shares. See migration 0054 for the legacy writer triggers. */
export const legacyViewerComments = sqliteTable(
  "legacy_viewer_comments",
  {
    id: integer("id").primaryKey(),
    artifactId: text("artifact_id").notNull(),
    email: text("email").notNull(),
    canComment: integer("can_comment").notNull(),
  },
  (t) => [
    index("legacy_viewer_by_share").on(t.artifactId, t.email, t.id),
    foreignKey({
      columns: [t.artifactId, t.email],
      foreignColumns: [shares.artifactId, shares.email],
    }).onDelete("cascade"),
  ],
);

/**
 * The open asks of every artifact, for the library (#1623): `asksForYou` and
 * the needs_answer filter. The artifact's Durable Object stays the source of
 * truth; the comments service writes this table after each DO write, and a
 * comments list read repairs it (reconcileAsks). One row per ask and person:
 * `addressee` is the asked user, or the member whose agent was asked.
 * `open` is 0 once the ask is answered or its thread resolved.
 */
export const artifactAsks = sqliteTable(
  "artifact_asks",
  {
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    threadId: text("thread_id").notNull(),
    commentId: text("comment_id").notNull(),
    addressee: text("addressee").notNull(),
    open: integer("open").notNull(),
    answered: integer("answered").notNull().default(0),
    // #2512: what the inbox shows, copied from the ask when it is indexed.
    // Null on a row from before: the inbox repairs it from the DO (reconcileAsks).
    question: text("question"),
    // The asking comment's StoredActor, as JSON (read back through the comments face builder).
    asker: text("asker"),
    askedAt: text("asked_at"),
    // 1 when the ask needs a passkey or names a risky action (#2263).
    confirm: integer("confirm"),
    // 1 while the ask is held for the addressed agent's person to allow (#2577): no question, no inbox row.
    held: integer("held").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.artifactId, t.commentId, t.addressee] }),
    index("artifact_asks_thread_idx").on(t.artifactId, t.threadId),
    index("artifact_asks_open_idx")
      .on(t.addressee, t.artifactId)
      .where(sql`${t.open} = 1`),
  ],
);

// #2577: someone else's agent was asked. The comment posts; its delivery to the
// receiver's agents is held until the receiver allows it. One row per
// (receiver, sender, artifact); the DO holds the facts (the held targets and
// the words). D1 keeps ids, counts and times only, never the words.
export const heldRequests = sqliteTable(
  "held_requests",
  {
    id: text("id").primaryKey(),
    receiverId: text("receiver_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    senderId: text("sender_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
    lastAt: integer("last_at").notNull(),
    // "Not now": the receiver hears of this sender's requests again after this (ms).
    quietUntil: integer("quiet_until"),
  },
  (t) => [
    uniqueIndex("held_requests_pair_idx").on(
      t.receiverId,
      t.senderId,
      t.artifactId,
    ),
    index("held_requests_receiver_idx").on(t.receiverId, t.lastAt),
  ],
);

// One row per held comment and agent of the receiver. `way` is how it got in.
export const heldRequestItems = sqliteTable(
  "held_request_items",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id")
      .notNull()
      .references(() => heldRequests.id, { onDelete: "cascade" }),
    threadId: text("thread_id").notNull(),
    commentId: text("comment_id").notNull(),
    agentKey: text("agent_key").notNull(),
    way: text("way").notNull(),
    // held | allowed | lapsed | withdrawn
    state: text("state").notNull().default("held"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    uniqueIndex("held_items_comment_idx").on(t.commentId, t.agentKey),
    index("held_items_request_idx").on(t.requestId, t.state),
    index("held_items_expiry_idx").on(t.state, t.expiresAt),
    check("held_items_way", inList("way", ["mention", "reply", "ask", "page"])),
    check(
      "held_items_state",
      inList("state", ["held", "allowed", "lapsed", "withdrawn"]),
    ),
  ],
);

// #2577: a request that went straight to the receiver's agent because the
// sender is on their list. Ids and a time only, never words; it feeds "Who
// asked what" and nothing else (not the held list, the inbox or an allow).
// Swept after 30 days by the lapse cron.
export const listedDeliveries = sqliteTable(
  "listed_deliveries",
  {
    id: text("id").primaryKey(),
    receiverId: text("receiver_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    senderId: text("sender_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    commentId: text("comment_id").notNull(),
    agentKey: text("agent_key").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("listed_deliveries_comment_idx").on(t.commentId, t.agentKey),
    index("listed_deliveries_receiver_idx").on(t.receiverId, t.createdAt),
  ],
);

// #2577: whose requests a person's agents take without asking (the "listens
// to" list). Never trusted from the row alone: every use re-checks that the
// member is still on the team, can still edit the page, and that the page is
// not open to guests or to anyone with the link (services/agent-requests.ts).
export const agentListens = sqliteTable(
  "agent_listens",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    memberId: text("member_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(),
    artifactId: text("artifact_id").references(() => artifacts.id, {
      onDelete: "cascade",
    }),
    // scope "space": the shared space whose pages it covers (while a page is in it).
    spaceId: text("space_id").references(() => spaces.id, {
      onDelete: "cascade",
    }),
    until: integer("until").notNull(),
    createdVia: text("created_via").notNull(),
    createdAt: integer("created_at").notNull(),
    removedAt: integer("removed_at"),
  },
  (t) => [
    index("agent_listens_owner_idx").on(t.ownerId, t.memberId),
    check("agent_listens_scope", inList("scope", ["page", "space", "all"])),
  ],
);

// #2512 S2: the For you inbox's stored items (mentions and updates). Asks are
// not here: they come from artifact_asks. `key` makes a write idempotent: one
// row per (user, key), e.g. "reply:<comment id>", "share:<created at>".
export const inboxItems = sqliteTable(
  "inbox_items",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    level: text("level").notNull(),
    key: text("key").notNull(),
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    threadId: text("thread_id"),
    commentId: text("comment_id"),
    // The actor's StoredActor (or a guest/user stub), as JSON.
    actor: text("actor").notNull(),
    excerpt: text("excerpt").notNull(),
    // A mention's agent ("{author} mentioned {agent} on {page}"); null otherwise.
    agentName: text("agent_name"),
    createdAt: integer("created_at").notNull(),
    readAt: integer("read_at"),
    doneAt: integer("done_at"),
  },
  (t) => [
    uniqueIndex("inbox_items_key_idx").on(t.userId, t.key),
    index("inbox_items_read_idx").on(t.userId, t.readAt),
    index("inbox_items_done_idx").on(t.userId, t.doneAt),
    index("inbox_items_created_idx").on(t.userId, t.createdAt),
    check(
      "inbox_items_kind",
      inList("kind", ["mention", "reply", "comment", "share", "decision"]),
    ),
    check("inbox_items_level", inList("level", ["needs_you", "update"])),
  ],
);

// #2762 "Later": one replaceable wake time per user and item. Expired
// entries mark returned rows until the next snooze or the item is gone.
export const inboxLater = sqliteTable(
  "inbox_later",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    itemId: text("item_id").notNull(),
    until: integer("until").notNull(),
    used: integer("used").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    // #2512 S5: when its return was queued for push (null: not yet).
    pushedAt: integer("pushed_at"),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.itemId] }),
    index("inbox_later_due_idx").on(t.until),
  ],
);

// #2263 passkeys: one row per WebAuthn credential a member registered. It can
// confirm a pick only once `created_at` is 24 h old (services/passkeys.ts).
// public_key is the credential's COSE key, base64url; sign_count is the last
// counter the authenticator showed (0 stays 0 on authenticators without one).
export const passkeys = sqliteTable(
  "passkeys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    credentialId: text("credential_id").notNull().unique(),
    publicKey: text("public_key").notNull(),
    alg: integer("alg").notNull(),
    signCount: integer("sign_count").notNull().default(0),
    label: text("label").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    // Set when a re-auth alone asked to remove it: it still counts (confirm,
    // challenges) until this time, 24 h later; a passkey assertion removes it
    // at once, and the member can cancel.
    removalAt: integer("removal_at"),
  },
  (t) => [index("passkeys_user_idx").on(t.userId)],
);

// #2263 single-use WebAuthn challenges, one live row per (user, scope): a new
// challenge for the same scope replaces (voids) the old one. `binding` is what
// the challenge was issued for (the picked option, the exact settings change,
// the passkey to remove); a verify consumes it with a compare-and-set on
// used_at before anything is recorded.
export const pickAssertions = sqliteTable(
  "pick_assertions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    scope: text("scope").notNull(),
    binding: text("binding").notNull(),
    challenge: text("challenge").notNull(),
    expiresAt: integer("expires_at").notNull(),
    usedAt: integer("used_at"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("pick_assertions_scope_idx").on(t.userId, t.scope),
    check(
      "pick_assertions_kind_check",
      sql`${t.kind} in ('register', 'pick', 'settings', 'remove')`,
    ),
  ],
);

// #2512 S4: a member's notification choices. No row: the defaults (browser
// off, quiet hours off, time zone UTC, lock screen hides details). quiet_*
// are both set or both null; time_zone is an IANA name (checked on write).
export const notificationPrefs = sqliteTable("notification_prefs", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  needsYouBrowser: integer("needs_you_browser").notNull().default(0),
  // #3024 step 3: what interrupts this account. "mentions" (asks and
  // @-mentions, the default), "everything" (adds replies in my threads and
  // shares) or "none". needs_you_browser is kept for older reads; it is 0 only
  // when interrupt is "none".
  // Nullable on purpose: a row written before this column reads as "none" when
  // its old browser switch was off, else "mentions" (services/notification-prefs.ts).
  interrupt: text("interrupt", {
    enum: ["mentions", "everything", "none"],
  }),
  // Pause: nothing interrupts until this time (null: not paused).
  pausedUntil: integer("paused_until"),
  browserAllAsks: integer("browser_all_asks").notNull().default(0),
  quietStart: text("quiet_start"),
  quietEnd: text("quiet_end"),
  timeZone: text("time_zone").notNull().default("UTC"),
  lockDetail: integer("lock_detail").notNull().default(0),
  // #2577 S2: 1 = the member's agents hear nobody outside (no holds, mentions refused).
  agentRequestsOff: integer("agent_requests_off").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

// #2512 S4: what a member muted from browser notifications. A mute stops push
// only; the items stay in the list. kind "agent": target_id is the agent's bus
// identity id and name its name when muted; kind "page": target_id is the
// artifact id (its name is read live).
export const inboxMutes = sqliteTable(
  "inbox_mutes",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    targetId: text("target_id").notNull(),
    name: text("name"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.kind, t.targetId] }),
    check("inbox_mutes_kind", inList("kind", ["agent", "page"])),
  ],
);

// #4145 Slice 2: per-user saved inbox filter queries.
// Strictly user-owned (no page links): ordered by (position, created_at, id).
export const inboxSavedFilters = sqliteTable(
  "inbox_saved_filters",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    query: text("query").notNull(),
    position: integer("position").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("inbox_saved_filters_user_pos_idx").on(
      t.userId,
      t.position,
      t.createdAt,
    ),
  ],
);

// #2512 S5: one row per browser a member turned notifications on in. An
// endpoint belongs to one member at a time (registering it again for another
// member removes the first's row). The rows go with the member's sessions
// (the users_end_push trigger in the migration).
export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    label: text("label"),
    createdAt: integer("created_at").notNull(),
    lastSentAt: integer("last_sent_at"),
    installationId: text("installation_id"),
    lastProviderStatus: integer("last_provider_status"),
    lastProviderReason: text("last_provider_reason"),
  },
  (t) => [
    index("push_subscriptions_user_idx").on(t.userId),
    uniqueIndex("push_subscriptions_installation_idx").on(
      t.userId,
      t.installationId,
    ),
  ],
);

// #4453 Slice 2: one row per iPhone a member signed the iOS app in on (Apple
// Push). A device token belongs to one member at a time. Inert while
// mobile.apns_push is off. Delivery skips a member who is not active.
export const apnsDevices = sqliteTable(
  "apns_devices",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deviceToken: text("device_token").notNull(),
    environment: text("environment").notNull(),
    bundleId: text("bundle_id").notNull(),
    label: text("label"),
    installationId: text("installation_id"),
    // #4579: the personal token the app registered with; null for a browser.
    tokenId: text("token_id"),
    createdAt: integer("created_at").notNull(),
    lastSentAt: integer("last_sent_at"),
    lastProviderStatus: integer("last_provider_status"),
    lastProviderReason: text("last_provider_reason"),
  },
  (t) => [
    uniqueIndex("apns_devices_token_unique").on(t.deviceToken),
    index("apns_devices_user_idx").on(t.userId),
  ],
);

// #2512 S5: Needs-you items waiting to be pushed. One row per (member, key);
// send_after holds them for the 10-minute bundle and for quiet hours. The
// cron tick drains it; a row is deleted as it is claimed.
export const pushPending = sqliteTable(
  "push_pending",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    kind: text("kind").notNull(),
    artifactId: text("artifact_id").notNull(),
    threadId: text("thread_id").notNull(),
    // Plain text, control characters stripped, only shown with lockScreenDetail.
    askerName: text("asker_name").notNull(),
    excerpt: text("excerpt").notNull(),
    // Set when the asker is the member's own agent: who waits on whom.
    askerRef: text("asker_ref"),
    agentKey: text("agent_key"),
    sendAfter: integer("send_after").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("push_pending_key_idx").on(t.userId, t.key),
    index("push_pending_due_idx").on(t.sendAfter),
    check("push_pending_kind", inList("kind", ["ask", "later", "update"])),
  ],
);

// #2263 a member's "ask for a passkey to approve" switches. No row: the
// defaults (every action on, every pick off). ask_command is always 1.
export const passkeySettings = sqliteTable("passkey_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  askMerge: integer("ask_merge").notNull().default(1),
  askDeploy: integer("ask_deploy").notNull().default(1),
  askDelete: integer("ask_delete").notNull().default(1),
  askShare: integer("ask_share").notNull().default(1),
  askPublic: integer("ask_public").notNull().default(1),
  askCommand: integer("ask_command").notNull().default(1),
  everyPick: integer("every_pick").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

export const tokens = sqliteTable(
  "tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    label: text("label").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    revokedAt: integer("revoked_at"),
    // Issued by Desktop PKCE, never inferred from the editable token label.
    desktopClient: text("desktop_client"),
    // Versions published with this token (+1 in the publish batch).
    versionsPublished: integer("versions_published").notNull().default(0),
    // #2619 Step 2: per-token opt-in for shared GitHub repo reads (default off).
    githubReads: integer("github_reads").notNull().default(0),
    // #3997 Slice 1: access scope ('full' or 'read'; inline CHECK in 0076).
    scope: text("scope").notNull().default("full"),
    // #5782: fine-grained scoped PAT columns (NULL = legacy full/read token).
    scopes: text("scopes"),
    busRecipient: text("bus_recipient"),
    expiresAt: integer("expires_at"),
  },
  (t) => [
    index("tokens_active_user_idx")
      .on(t.userId)
      .where(sql`${t.revokedAt} is null`),
  ],
);

// #3998 Slice 2: write-only stream keys, in their own table so code that does
// not know them never authenticates one (see migration 0101). `epoch` is the
// owner's session_epoch at mint: a bump (suspend, role change, identity reset)
// ends the key for good.
export const streamKeys = sqliteTable("stream_keys", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  streamName: text("stream_name").notNull(),
  epoch: integer("epoch").notNull(),
  createdAt: integer("created_at").notNull(),
  lastUsedAt: integer("last_used_at"),
  revokedAt: integer("revoked_at"),
});

// #3998 Slice 3b: a pending request for a stream key, made by a bus machine
// and approved by the person in a browser (migration 0103). sealed_key is the
// minted key, encrypted, until the CLI claims it.
export const streamKeyRequests = sqliteTable("stream_key_requests", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  machineId: text("machine_id").notNull(),
  streamName: text("stream_name").notNull(),
  label: text("label").notNull(),
  userCode: text("user_code").notNull().unique(),
  pollHash: text("poll_hash").notNull().unique(),
  outcome: text("outcome").notNull().default("pending"),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  lastPollAt: integer("last_poll_at"),
  decidedAt: integer("decided_at"),
  keyId: text("key_id"),
  sealedKey: text("sealed_key"),
  claimedAt: integer("claimed_at"),
});

// #4591: a folder linked to an agent project (a verified bus namespace) so new
// pages from it file automatically (migration 0107). N namespaces to one
// folder; one folder per namespace per user.
export const folderProjectLinks = sqliteTable(
  "folder_project_links",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    namespace: text("namespace").notNull(),
    folderId: text("folder_id")
      .notNull()
      .references(() => folders.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("folder_project_links_user_namespace_unique").on(
      t.userId,
      t.namespace,
    ),
    index("folder_project_links_folder_idx").on(t.folderId),
  ],
);

// #1291 the bus: one row per machine a member approved through the device
// flow. token_hash is the sha256 of its bus-only `oa_machine_...` token (the
// token itself is never stored). Revoked rows stay (revoked_at) so the
// Machines list can show them; erase deletes them.
export const busMachines = sqliteTable(
  "bus_machines",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    label: text("label").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    busVersion: text("bus_version"),
    lagSince: integer("lag_since"),
    failureVersion: text("failure_version"),
    failureAt: integer("failure_at"),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    revokedAt: integer("revoked_at"),
    // #4270: the personal token (`tokens.id`) of the desktop sign-in that
    // enrolled this machine. Null: approved through /bus/approve.
    desktopTokenId: text("desktop_token_id"),
  },
  (t) => [
    index("bus_machines_user_idx").on(t.userId, t.revokedAt),
    index("bus_machines_version_idx")
      .on(t.busVersion)
      .where(sql`${t.revokedAt} is null`),
  ],
);

// #2552 the latest update report of each machine (BUS_CAPS.runVersion): one
// row, replaced by the next report. The bus hub writes it; Settings > Machines
// reads it later. switching_at / last_hello_at / stopped_at carry "the bus
// stopped": a machine whose latest report is `switching` and that has not said
// hello for 5 minutes gets stopped_at (no notice yet).
export const busMachineUpdates = sqliteTable("bus_machine_updates", {
  machineId: text("machine_id")
    .primaryKey()
    .references(() => busMachines.id, { onDelete: "cascade" }),
  event: text("event").notNull(),
  fromVersion: text("from_version").notNull(),
  toVersion: text("to_version").notNull(),
  reason: text("reason").notNull(),
  detail: text("detail"),
  rescueVersion: integer("rescue_version").notNull().default(0),
  reportedAt: integer("reported_at").notNull(),
  switchingAt: integer("switching_at"),
  lastHelloAt: integer("last_hello_at"),
  stoppedAt: integer("stopped_at"),
});

// #1291 pending device-flow codes, 10 minutes each. device_code_hash is the
// sha256 of the CLI's polling secret; user_code is the short code the person
// sees on the approval page (useless without a session that can connect).
// user_id/approved_at or denied_at are set by the approval page; the poll
// that redeems an approved code deletes the row in the same batch that
// inserts the machine.
export const busDeviceCodes = sqliteTable(
  "bus_device_codes",
  {
    id: text("id").primaryKey(),
    deviceCodeHash: text("device_code_hash").notNull().unique(),
    userCode: text("user_code").notNull().unique(),
    label: text("label").notNull(),
    ipTag: text("ip_tag").notNull(),
    // Where the request came from, shown on the confirm screen: the
    // two-letter country (cf.country) and a readable network name
    // (cf.asOrganization), never the IP or an ASN number. Null: unknown.
    originCountry: text("origin_country"),
    originNetwork: text("origin_network"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    lastPollAt: integer("last_poll_at"),
    userId: text("user_id").references(() => users.id),
    approvedAt: integer("approved_at"),
    deniedAt: integer("denied_at"),
  },
  (t) => [
    index("bus_device_codes_expires_idx").on(t.expiresAt),
    index("bus_device_codes_ip_idx").on(t.ipTag, t.expiresAt),
    index("bus_device_codes_user_idx").on(t.userId),
  ],
);

// Per OAuth grant, what the grant record (OAUTH_KV) doesn't hold: the owner's
// label and usage. Created on first use, label or publish (upserts); the KV
// grant list stays the source of which grants exist.
export const agentGrants = sqliteTable(
  "agent_grants",
  {
    grantId: text("grant_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    label: text("label"),
    // At most once a minute, plus changes to connection status.
    lastUsedAt: integer("last_used_at"),
    clientVersion: text("client_version"),
    // NULL for pre-#5090 grants until a handshake, probe or Memory request.
    artifactsConnected: integer("artifacts_connected"),
    versionsPublished: integer("versions_published").notNull().default(0),
    // #2619 Step 2: per-grant opt-in for shared GitHub repo reads (default off).
    githubReads: integer("github_reads").notNull().default(0),
  },
  // Member removal deletes by user_id.
  (t) => [index("agent_grants_user_idx").on(t.userId)],
);

export const uploads = sqliteTable("uploads", {
  id: text("id").primaryKey(),
  artifactId: text("artifact_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id),
  r2Key: text("r2_key").notNull(),
  size: integer("size").notNull(),
  contentType: text("content_type").notNull(),
  path: text("path").notNull(),
  createdAt: integer("created_at").notNull(),
  consumed: integer("consumed").notNull().default(0),
  // set once the signed PUT stored exactly `size` bytes
  receivedAt: integer("received_at"),
  // sha256 (hex) of the bytes the PUT stored; copied into the manifest digest at publish (#1490)
  digest: text("digest"),
  // Client-declared checksum; digest is populated only after R2 verifies the PUT.
  expectedSha256: text("expected_sha256"),
});

/** #4263: chunks of a shell-less MCP upload, joined on the last chunk. */
export const uploadChunks = sqliteTable(
  "upload_chunks",
  {
    uploadId: text("upload_id")
      .notNull()
      .references(() => uploads.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    r2Key: text("r2_key").notNull(),
    size: integer("size").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.uploadId, t.idx] })],
);

// ids handed out by create_upload before the first publish
export const reservedArtifacts = sqliteTable("reserved_artifacts", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id),
  createdAt: integer("created_at").notNull(),
  /** #4363: create_upload attachTo: the page this one is attached to at publish. */
  attachTo: text("attach_to"),
  /** #4363: that attachment's label. */
  attachLabel: text("attach_label"),
});

/**
 * Outside share emails by the sending message id (#2650), so a bounce or
 * complaint event can be traced to the member who sent it. Never the address.
 * Old rows are swept after 30 days.
 */
export const shareEmailMessages = sqliteTable("share_email_messages", {
  messageId: text("message_id").primaryKey(),
  userId: text("user_id").notNull(),
  createdAt: integer("created_at").notNull(),
  /** When a terminal bounce on this message was reported (#2650): three in 7 days pause the sender. */
  bouncedAt: integer("bounced_at"),
});

/**
 * The platform's event ids this install has already processed (#2650), so an
 * event served again (an ack that failed) is a no-op. Swept after 30 days; the
 * platform keeps unacknowledged events 14.
 */
export const shareEmailEventsSeen = sqliteTable("share_email_events_seen", {
  eventId: text("event_id").primaryKey(),
  createdAt: integer("created_at").notNull(),
});

/**
 * "Don't email me again" (#2590): an address that opted out of outside share
 * emails, by the SHA-256 of its normalized form (never the address itself).
 */
export const emailOptouts = sqliteTable("email_optouts", {
  addressHash: text("address_hash").primaryKey(),
  createdAt: integer("created_at").notNull(),
});

/** A member whose outside share emails are paused until `untilAt` (ms): a bounce or complaint on one of them (#2650). */
export const shareEmailPauses = sqliteTable("share_email_pauses", {
  userId: text("user_id").primaryKey(),
  untilAt: integer("until_at").notNull(),
  reason: text("reason").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// The OAuth provider's key-value records (grants, tokens, clients, consent
// transactions, OIDC replay markers) when OAUTH_STORE is dual or d1
// (mcp/oauth-store.ts): KV's shape in the install's own D1. `key` uses the
// BINARY collation, so listing by prefix walks KV's byte order. WITHOUT ROWID
// (hand-edited into 0020): one b-tree, one row written per put. expires_at is
// unix seconds (null: never); a read treats a row past it as missing, and the
// nightly cron deletes such rows. metadata is the KV key metadata (JSON).
export const oauthKv = sqliteTable(
  "oauth_kv",
  {
    key: text("key").primaryKey(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at"),
    metadata: text("metadata"),
  },
  (t) => [
    index("oauth_kv_exp")
      .on(t.expiresAt)
      .where(sql`${t.expiresAt} is not null`),
  ],
);

// Self-serve billing (hosted only): who was a creator in each UTC calendar
// month, the list behind each bill (billing/creators.ts CREATOR). One row per
// user and month, written once (insert or ignore) by a version publish or a
// live-data write; restores, moves and transfers never write one. user_id is
// the opaque per-install id billing receives (never an email).
export const creatorMonths = sqliteTable(
  "creator_months",
  {
    month: text("month").notNull(),
    userId: text("user_id").notNull(),
    /** What made them a creator first this month: "version" or "data". */
    source: text("source").notNull(),
    firstAt: integer("first_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.month, t.userId] }),
    check(
      "creator_months_source_check",
      sql`${t.source} in ('version', 'data')`,
    ),
  ],
);

// Small D1 counters and markers (e.g. daily OAuth client registrations), kept
// out of KV because KV writes are the scarcer Free-plan quota.
export const counters = sqliteTable("counters", {
  key: text("key").primaryKey(),
  n: integer("n").notNull(),
  day: text("day").notNull(),
});

// The only link between a person and an IdP account (P2). For Google,
// subject = the OIDC `sub` = the Directory API user id, so P3's sync and
// sign-in meet on one row. Access sign-in stays email-keyed (no rows).
export const identities = sqliteTable(
  "identities",
  {
    provider: text("provider").notNull(),
    subject: text("subject").notNull(),
    /** The verified tenant (Google hd) at link time. */
    tenant: text("tenant").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
    /**
     * 1 once the directory's user id is linked (P3 T12/T14). A synced user is
     * one with a bound Google identity while a directory is connected; the
     * staleness rule keys off it (P3 T18). No CHECK, as for users.status.
     */
    directoryBound: integer("directory_bound").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.subject] }),
    uniqueIndex("identities_user_provider").on(t.userId, t.provider),
  ],
);

// Emailed one-time sign-in codes (P2), one row per request so a stranger's
// request can't replace a victim's pending code. No plaintext: email_key and
// code_hash are HMACs under deriveKey("oa:login-codes").
export const loginCodes = sqliteTable(
  "login_codes",
  {
    emailKey: text("email_key").notNull(),
    requestId: text("request_id").notNull(),
    codeHash: text("code_hash").notNull(),
    expiresAt: integer("expires_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.emailKey, t.requestId] })],
);

// Collaboration suite (#1292): an agent address in the member's bus follows
// an artifact. Read access is checked at follow time and again per notice; a
// follow that fails it then is deleted. Soft delete removes an artifact's
// follows; purge and the user cascade cover the rest. last_notice_at: when
// the last `changed` notice to this address was due (ms), for the one per
// minute window.
export const follows = sqliteTable(
  "follows",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    namespace: text("namespace").notNull(),
    agentName: text("agent_name").notNull(),
    createdAt: integer("created_at").notNull(),
    lastNoticeAt: integer("last_notice_at"),
  },
  (t) => [
    primaryKey({
      columns: [t.userId, t.artifactId, t.namespace, t.agentName],
    }),
    index("follows_artifact_idx").on(t.artifactId),
    index("follows_address_idx").on(t.userId, t.namespace, t.agentName),
  ],
);

// Scoped Ask answer subscriptions (#5062). No name-based identity fallback.
export const askFollows = sqliteTable(
  "ask_follows",
  {
    id: integer("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    subscriber: text("subscriber").notNull(),
    artifactId: text("artifact_id").references(() => artifacts.id, {
      onDelete: "cascade",
    }),
    folderId: text("folder_id").references((): AnySQLiteColumn => folders.id, {
      onDelete: "cascade",
    }),
    spaceId: text("space_id").references(() => spaces.id, {
      onDelete: "cascade",
    }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    check(
      "ask_follows_scope",
      sql`(${t.artifactId} is not null) + (${t.folderId} is not null) + (${t.spaceId} is not null) = 1`,
    ),
    index("ask_follows_subscriber").on(t.userId, t.subscriber),
    uniqueIndex("ask_follows_artifact")
      .on(t.artifactId, t.userId, t.subscriber)
      .where(sql`${t.artifactId} is not null`),
    uniqueIndex("ask_follows_folder")
      .on(t.folderId, t.userId, t.subscriber)
      .where(sql`${t.folderId} is not null`),
    uniqueIndex("ask_follows_space")
      .on(t.spaceId, t.userId, t.subscriber)
      .where(sql`${t.spaceId} is not null`),
  ],
);

// The member's "agents that get share notices" (#1292): bus addresses, none
// by default (a `shared` notice with none picked is dropped).
export const shareNoticeAgents = sqliteTable(
  "share_notice_agents",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    namespace: text("namespace").notNull(),
    agentName: text("agent_name").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.namespace, t.agentName] })],
);

/**
 * FREE_DATA_DAILY_WRITES_TOTAL (billing/caps.ts): the install's live-data
 * writes in one UTC day. A single row (`id` 1); `day` is the UTC day number
 * (ms / 86_400_000) its `n` counts, and a write on a later day restarts n.
 */
export const dataWritesTotal = sqliteTable("data_writes_total", {
  id: integer("id").primaryKey(),
  day: integer("day").notNull(),
  n: integer("n").notNull(),
});

/**
 * Pictures on comments (#2508). A row is a reservation (received_at null), then
 * an uploaded picture, then attached to a comment (comment_id set). The bytes
 * are in R2 under r2_key, private: only the artifact-authorized route serves
 * them. thread_id lets a deleted thread take its pictures with it.
 */
export const commentPictures = sqliteTable(
  "comment_pictures",
  {
    id: text("id").primaryKey(),
    artifactId: text("artifact_id").notNull(),
    userId: text("user_id").notNull(),
    /** The type the reservation asked for, then the checked one. */
    type: text("type").notNull(),
    r2Key: text("r2_key").notNull(),
    /** Declared at reserve; the stored size after the PUT. */
    bytes: integer("bytes").notNull(),
    w: integer("w").notNull().default(0),
    h: integer("h").notNull().default(0),
    expectedSha256: text("expected_sha256"),
    alt: text("alt"),
    commentId: text("comment_id"),
    threadId: text("thread_id"),
    createdAt: integer("created_at").notNull(),
    /** Null until the PUT stored the bytes; -1 while one is in flight. */
    receivedAt: integer("received_at"),
  },
  (t) => [
    index("comment_pictures_artifact_idx").on(t.artifactId, t.commentId),
    index("comment_pictures_user_idx").on(t.userId, t.createdAt),
    index("comment_pictures_thread_idx").on(t.threadId),
  ],
);

/** #1499: a folder inside one space. See migration NNNN_folders and the share-row contract. */
export const folders = sqliteTable(
  "folders",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id),
    parentId: text("parent_id").references((): AnySQLiteColumn => folders.id),
    name: text("name").notNull(),
    /** 'sealed' is set only by server code (memory, #1218). */
    kind: text("kind").notNull().default("normal"),
    /** 1 for a top folder, at most 20. */
    depth: integer("depth").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    /** The folder whose trashing took this one. */
    deletedVia: text("deleted_via"),
  },
  (t) => [
    // Live sibling names, ASCII case-insensitive; coalesce because NULLs are
    // distinct in a unique index.
    uniqueIndex("folders_sibling_name_live")
      .on(
        t.spaceId,
        sql`coalesce(${t.parentId}, '')`,
        sql`${t.name} collate nocase`,
      )
      .where(sql`${t.deletedAt} is null`),
    // One top-level sealed folder (the Memory root, #1218) per space.
    uniqueIndex("folders_sealed_root")
      .on(t.spaceId)
      .where(
        sql`${t.kind} = 'sealed' and ${t.parentId} is null and ${t.deletedAt} is null`,
      ),
    index("folders_parent_live")
      .on(t.parentId)
      .where(sql`${t.parentId} is not null and ${t.deletedAt} is null`),
    index("folders_space_deleted")
      .on(t.spaceId, t.deletedAt)
      .where(sql`${t.deletedAt} is not null`),
    index("folders_deleted_via")
      .on(t.deletedVia)
      .where(sql`${t.deletedVia} is not null`),
    // Every sealed folder's id, for the list filter's "not in (sealed folders)".
    index("folders_sealed").on(t.id).where(sql`${t.kind} = 'sealed'`),
    index("folders_trashed_at")
      .on(t.deletedAt)
      .where(sql`${t.deletedAt} is not null`),
    index("folders_parent_trashed")
      .on(t.parentId)
      .where(sql`${t.parentId} is not null and ${t.deletedAt} is not null`),
    check("folders_kind_check", inList("kind", ["normal", "sealed"])),
    check("folders_depth_check", sql`${t.depth} between 1 and 20`),
  ],
);

/**
 * #1218: one project key is one sealed folder under the person's Memory root.
 * The migration declares this table WITHOUT ROWID, which Drizzle cannot express.
 */
export const memoryProjects = sqliteTable(
  "memory_projects",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    folderId: text("folder_id")
      .notNull()
      .references(() => folders.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.key] }),
    uniqueIndex("memory_projects_folder").on(t.folderId),
    check("memory_projects_key_check", sql`length(${t.key}) between 1 and 200`),
  ],
);

/**
 * #1218: the byte total of one sealed folder's memory, recomputed in the same
 * batch as each save so the CHECK refuses a total over the cap at commit. The
 * migration declares this table WITHOUT ROWID. The cap is
 * `MEMORY_LIMITS.globalBytes` (= `projectBytes`, 262,144 since migration
 * 0092_memory_scope_cap_256k; a test pins the migration to it).
 */
export const memoryScopes = sqliteTable(
  "memory_scopes",
  {
    folderId: text("folder_id")
      .primaryKey()
      .references(() => folders.id, { onDelete: "cascade" }),
    bytes: integer("bytes").notNull(),
  },
  (t) => [
    check(
      "memory_scope_cap",
      sql`${t.bytes} >= 0 and ${t.bytes} <= ${sql.raw(String(MEMORY_LIMITS.globalBytes))}`,
    ),
  ],
);

/**
 * #1218: the member's own reason for forgetting an item. Never in the audit
 * log. No foreign key to the artifact, so a purge leaves it; the member's
 * erasure removes it. The migration declares this table WITHOUT ROWID.
 */
export const memoryForgets = sqliteTable(
  "memory_forgets",
  {
    artifactId: text("artifact_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    at: integer("at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.artifactId, t.at] }),
    index("memory_forgets_user").on(t.userId),
    check("memory_forgets_reason_check", sql`length(${t.reason}) <= 200`),
  ],
);

/**
 * #1218: Bitter-Lesson L0/L1/L2 metadata for a sealed memory page: always-on
 * flag, provenance source pointers (JSON), usage tracking (`last_used_at`,
 * `hit_count`), and optional TTL (`expires_at`). Sealed folder kind remains the
 * sole marker of a memory page. The migration declares this table WITHOUT ROWID.
 */
export const memoryMeta = sqliteTable(
  "memory_meta",
  {
    artifactId: text("artifact_id")
      .primaryKey()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    alwaysOn: integer("always_on").notNull().default(0),
    alwaysOnVersion: integer("always_on_version"),
    alwaysOnTitle: text("always_on_title"),
    alwaysOnChars: integer("always_on_chars"),
    sources: text("sources"),
    lastUsedAt: integer("last_used_at"),
    hitCount: integer("hit_count").notNull().default(0),
    expiresAt: integer("expires_at"),
  },
  (t) => [
    index("memory_meta_user").on(t.userId),
    index("memory_meta_user_always_on").on(
      t.userId,
      t.alwaysOn,
      t.lastUsedAt,
      t.hitCount,
    ),
    check("memory_meta_always_on_check", sql`${t.alwaysOn} in (0, 1)`),
    check(
      "memory_meta_always_on_version_check",
      sql`${t.alwaysOnVersion} is null or ${t.alwaysOnVersion} >= 1`,
    ),
    check("memory_meta_hit_count_check", sql`${t.hitCount} >= 0`),
  ],
);

/**
 * #1218: server-authored Ask card binding for confirming an always-on global
 * memory rule (Leo's decision La72ZFBH7y8rU2RR: confirm-card). An agent can
 * propose an always-on rule, but it stays off until the owner taps Confirm on
 * the bound Ask card in an interactive browser session. WITHOUT ROWID in SQL.
 */
export const memoryAlwaysOnProposals = sqliteTable(
  "memory_always_on_proposals",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    title: text("title").notNull(),
    proposedSummary: text("proposed_summary"),
    priorSummary: text("prior_summary"),
    askArtifactId: text("ask_artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    threadId: text("thread_id").notNull(),
    commentId: text("comment_id").notNull(),
    status: text("status").notNull().default("pending"),
    discardedArtifact: integer("discarded_artifact"),
    revertedVersion: integer("reverted_version"),
    createdAt: integer("created_at").notNull(),
    decidedAt: integer("decided_at"),
  },
  (t) => [
    uniqueIndex("memory_always_on_proposals_card").on(
      t.askArtifactId,
      t.threadId,
      t.commentId,
    ),
    index("memory_always_on_proposals_user").on(t.userId, t.status),
    index("memory_always_on_proposals_artifact").on(t.artifactId, t.status),
    check("memory_always_on_proposals_version_check", sql`${t.version} >= 1`),
    check(
      "memory_always_on_proposals_discarded_artifact_check",
      sql`${t.discardedArtifact} is null or ${t.discardedArtifact} in (0, 1)`,
    ),
    check(
      "memory_always_on_proposals_reverted_version_check",
      sql`${t.revertedVersion} is null or ${t.revertedVersion} >= 1`,
    ),
    check(
      "memory_always_on_proposals_status_check",
      inList("status", ["pending", "confirmed", "rejected", "discarded"]),
    ),
  ],
);

/** #1499: the closure of folders.parent_id; one row per folder and each ancestor or itself. */
export const folderPaths = sqliteTable(
  "folder_paths",
  {
    folderId: text("folder_id").notNull(),
    ancestorId: text("ancestor_id").notNull(),
    distance: integer("distance").notNull(),
  },
  (t) => [
    // The migration declares this table WITHOUT ROWID, which Drizzle cannot express.
    primaryKey({ columns: [t.folderId, t.ancestorId] }),
    index("folder_paths_ancestor").on(t.ancestorId, t.folderId),
  ],
);

/**
 * #1499: one grant of one role on one resource to one grantee (the share-row
 * contract). grantee_id is BINARY in the migration (the default collation, so
 * Drizzle needs no annotation): writers bind the canonical value.
 */
export const shareRows = sqliteTable(
  "share_rows",
  {
    id: text("id").primaryKey(),
    resourceKind: text("resource_kind").notNull(),
    /** No FK: purge deletes rows in code. */
    resourceId: text("resource_id").notNull(),
    granteeKind: text("grantee_kind").notNull(),
    granteeId: text("grantee_id").notNull(),
    role: text("role").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("share_rows_key").on(
      t.resourceKind,
      t.resourceId,
      t.granteeKind,
      t.granteeId,
    ),
    index("share_rows_grantee").on(
      t.granteeKind,
      t.granteeId,
      t.resourceKind,
      t.resourceId,
    ),
    check(
      "share_rows_resource_kind_check",
      inList("resource_kind", ["artifact", "folder"]),
    ),
    check(
      "share_rows_grantee_kind_check",
      inList("grantee_kind", ["email", "group", "remote"]),
    ),
    check(
      "share_rows_role_check",
      inList("role", ["viewer", "commenter", "editor"]),
    ),
    check(
      "share_rows_email_canonical_check",
      sql`${t.granteeKind} <> 'email' or ${t.granteeId} = lower(trim(${t.granteeId}))`,
    ),
  ],
);

/**
 * Connected GitHub repositories (#2619 Step 1). Managed exclusively by org
 * owners/admins. `suspendedAt` marks installations or repos suspended/removed
 * by GitHub webhook (`installation` / `installation_repositories`).
 */
export const githubRepos = sqliteTable(
  "github_repos",
  {
    repo: text("repo").primaryKey(),
    visibility: text("visibility").notNull(),
    installationId: integer("installation_id"),
    insiderLogins: text("insider_logins").notNull().default("[]"),
    addedBy: text("added_by").references(() => users.id, {
      onDelete: "set null",
    }),
    suspendedAt: integer("suspended_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    verificationGeneration: text("verification_generation"),
  },
  (t) => [
    index("github_repos_installation_idx").on(t.installationId),
    check(
      "github_repos_visibility_check",
      inList("visibility", GITHUB_REPO_VISIBILITIES),
    ),
  ],
);

/**
 * Explicit allowlist of instance members who may follow/view events for a
 * private connected repository (#2619 OA Axe: instance membership alone is not
 * enough; guests never).
 */
export const githubRepoAccess = sqliteTable(
  "github_repo_access",
  {
    repo: text("repo")
      .notNull()
      .references(() => githubRepos.repo, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    grantedBy: text("granted_by"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.repo, t.userId] }),
    index("github_repo_access_user_idx").on(t.userId),
  ],
);

/**
 * Agent bus subscriptions to connected GitHub pull requests (`targetKind='pr'`,
 * `prNumber>=1`) or repository releases (`targetKind='releases'`, `prNumber=0`).
 * Counts toward `FOLLOW_LIMIT` alongside `follows`.
 */
export const githubFollows = sqliteTable(
  "github_follows",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    repo: text("repo")
      .notNull()
      .references(() => githubRepos.repo, { onDelete: "cascade" }),
    targetKind: text("target_kind").notNull(),
    prNumber: integer("pr_number").notNull(),
    targetId: text("target_id").notNull(),
    namespace: text("namespace").notNull(),
    agentName: text("agent_name").notNull(),
    createdAt: integer("created_at").notNull(),
    lastNoticeAt: integer("last_notice_at"),
  },
  (t) => [
    primaryKey({
      columns: [
        t.userId,
        t.repo,
        t.targetKind,
        t.prNumber,
        t.namespace,
        t.agentName,
      ],
    }),
    index("github_follows_target_idx").on(t.repo, t.targetKind, t.prNumber),
    index("github_follows_address_idx").on(t.userId, t.namespace, t.agentName),
    index("github_follows_tid_idx").on(t.userId, t.targetId),
    check(
      "github_follows_kind_check",
      inList("target_kind", GITHUB_FOLLOW_KINDS),
    ),
  ],
);

/**
 * Verified latest head SHA per pull request (#2619 OA Axe): check results count
 * only for a repo's own branch head or a PR head SHA followed by an insider.
 */
export const githubPrs = sqliteTable(
  "github_prs",
  {
    repo: text("repo")
      .notNull()
      .references(() => githubRepos.repo, { onDelete: "cascade" }),
    prNumber: integer("pr_number").notNull(),
    headSha: text("head_sha").notNull(),
    isSameRepo: integer("is_same_repo").notNull().default(0),
    closed: integer("closed").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.repo, t.prNumber] }),
    index("github_prs_sha_idx").on(t.repo, t.headSha),
  ],
);

/**
 * Verified head SHAs of the repository's own branches (via verified `push`
 * events); `refHash` is SHA-256 of ref so branch names never persist or leak.
 */
export const githubBranchHeads = sqliteTable(
  "github_branch_heads",
  {
    repo: text("repo")
      .notNull()
      .references(() => githubRepos.repo, { onDelete: "cascade" }),
    refHash: text("ref_hash").notNull(),
    headSha: text("head_sha").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.repo, t.refHash] }),
    index("github_branch_heads_sha_idx").on(t.repo, t.headSha),
  ],
);

/**
 * Seen `X-GitHub-Delivery` IDs for replay rejection, swept after retention window.
 */
export const githubDeliveries = sqliteTable(
  "github_deliveries",
  {
    deliveryId: text("delivery_id").primaryKey(),
    bodySha256: text("body_sha256").notNull(),
    receivedAt: integer("received_at").notNull(),
  },
  (t) => [
    uniqueIndex("github_deliveries_body_idx").on(t.bodySha256),
    index("github_deliveries_received_idx").on(t.receivedAt),
  ],
);

/**
 * Fixed-field log of verified GitHub events (including outsider events that woke
 * nobody, so agents with repo access can list them without untrusted push).
 */
export const githubEvents = sqliteTable(
  "github_events",
  {
    id: text("id").primaryKey(),
    deliveryId: text("delivery_id").notNull(),
    repo: text("repo")
      .notNull()
      .references(() => githubRepos.repo, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    prNumber: integer("pr_number").notNull().default(0),
    commitSha: text("commit_sha"),
    result: text("result"),
    insider: integer("insider").notNull(),
    pushed: integer("pushed").notNull().default(0),
    receivedAt: integer("received_at").notNull(),
  },
  (t) => [
    index("github_events_repo_idx").on(t.repo, t.receivedAt),
    check("github_events_kind_check", inList("kind", GITHUB_EVENT_KINDS)),
  ],
);

/**
 * Self-hosted GitHub App metadata (#2619 Step 2). Private keys and tokens NEVER
 * live in D1; only non-secret App ID, slug, and verified read-only status.
 */
export const githubAppConfig = sqliteTable("github_app_config", {
  id: text("id").primaryKey(),
  appId: text("app_id").notNull(),
  appSlug: text("app_slug").notNull(),
  permissionsOk: integer("permissions_ok").notNull().default(0),
  permissionsError: text("permissions_error"),
  permissionsCheckedAt: integer("permissions_checked_at"),
  connectedBy: text("connected_by").references(() => users.id, {
    onDelete: "set null",
  }),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * ETag-backed shared GitHub API read cache (#2619 Step 2). Cascades on repo disconnect.
 */
export const githubReadCache = sqliteTable(
  "github_read_cache",
  {
    cacheKey: text("cache_key").primaryKey(),
    repo: text("repo")
      .notNull()
      .references(() => githubRepos.repo, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    etag: text("etag"),
    payloadJson: text("payload_json").notNull(),
    fetchedAt: integer("fetched_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    index("github_read_cache_repo_idx").on(t.repo),
    index("github_read_cache_expires_idx").on(t.expiresAt),
  ],
);

/**
 * #1499: who and what to close after a write that shrinks access. The write
 * inserts these rows in its own batch, before it mutates anything; a drainer
 * closes them and deletes only the ones it closed.
 */
export const revokeOutbox = sqliteTable(
  "revoke_outbox",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    targetId: text("target_id").notNull(),
    reason: text("reason").notNull(),
    createdAt: integer("created_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    index("revoke_outbox_created").on(t.createdAt),
    check("revoke_outbox_kind_check", inList("kind", ["user", "artifact"])),
  ],
);

/**
 * #1499: the effect a widening write's preview computed, stored under its
 * token id; the commit compares its recomputed effect with these rows. See
 * migration NNNN_folders for the principal and resource_id forms.
 */
export const confirmEffects = sqliteTable(
  "confirm_effects",
  {
    tokenId: text("token_id").notNull(),
    principal: text("principal").notNull(),
    resourceKind: text("resource_kind").notNull(),
    resourceId: text("resource_id").notNull(),
    before: text("before").notNull(),
    after: text("after").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    // The migration declares this table WITHOUT ROWID, which Drizzle cannot express.
    primaryKey({
      columns: [t.tokenId, t.principal, t.resourceKind, t.resourceId],
    }),
    index("confirm_effects_created").on(t.createdAt),
    index("confirm_effects_range").on(t.tokenId, t.resourceKind, t.resourceId),
    check(
      "confirm_effects_kind_check",
      inList("resource_kind", ["artifact", "folder", "account", "delivery"]),
    ),
  ],
);

/** #1499: the people in each class principal of a stored effect. */
export const confirmEffectMembers = sqliteTable(
  "confirm_effect_members",
  {
    tokenId: text("token_id").notNull(),
    classKey: text("class_key").notNull(),
    userId: text("user_id").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tokenId, t.classKey, t.userId] }),
    index("confirm_effect_members_created").on(t.createdAt),
  ],
);

/** #1499: server-side binding between an MCP folder/page move Ask card and its signed confirmToken. */
export const folderMoveConfirms = sqliteTable(
  "folder_move_confirms",
  {
    id: text("id").primaryKey(),
    commentId: text("comment_id").notNull().unique(),
    askArtifactId: text("ask_artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    threadId: text("thread_id").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id),
    action: text("action").notNull(),
    itemId: text("item_id").notNull(),
    destinationId: text("destination_id"),
    confirmToken: text("confirm_token").notNull(),
    previewBody: text("preview_body").notNull(),
    previewQuestion: text("preview_question").notNull(),
    status: text("status").notNull().default("pending"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    index("folder_move_confirms_expires").on(t.expiresAt),
    index("folder_move_confirms_actor_artifact").on(t.askArtifactId, t.actorId),
    check(
      "folder_move_confirms_action_check",
      inList("action", ["artifact.move_folder", "folder.move"]),
    ),
    check(
      "folder_move_confirms_status_check",
      inList("status", ["pending", "confirmed", "cancelled"]),
    ),
  ],
);

/** #3997 Slice 2: permanent 308 redirects from previous artifact slugs on rename. */
export const artifactSlugRedirects = sqliteTable(
  "artifact_slug_redirects",
  {
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    oldSlug: text("old_slug").notNull(),
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ownerId, t.oldSlug] }),
    index("artifact_slug_redirects_artifact_idx").on(t.artifactId),
  ],
);

/** #4296: a user's previous @handles, so /@<old>/<slug> links 308 to the current one. */
export const userHandleRedirects = sqliteTable(
  "user_handle_redirects",
  {
    oldHandle: text("old_handle").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("user_handle_redirects_user_idx").on(t.userId)],
);

/** #4005: legal e-signing requests bound immutably to (artifact_id, version, content_hash). */
export const signatureRequests = sqliteTable(
  "signature_requests",
  {
    id: text("id").primaryKey(),
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id),
    version: integer("version").notNull(),
    contentHash: text("content_hash").notNull(),
    status: text("status").notNull().default("pending"),
    supersedesId: text("supersedes_id"),
    title: text("title").notNull(),
    message: text("message"),
    consentTextVersion: text("consent_text_version").notNull(),
    certificateJson: text("certificate_json"),
    certificateSig: text("certificate_sig"),
    certificateKid: text("certificate_kid"),
    createdAt: integer("created_at").notNull(),
    completedAt: integer("completed_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("signature_requests_artifact_idx").on(t.artifactId, t.createdAt),
    index("signature_requests_artifact_version_idx").on(
      t.artifactId,
      t.version,
    ),
    index("signature_requests_owner_idx").on(t.ownerId, t.createdAt),
    check(
      "signature_requests_status_check",
      inList("status", [
        "pending",
        "completed",
        "declined",
        "withdrawn",
        "superseded",
      ]),
    ),
  ],
);

/** #4005: invited signers on a signature request. */
export const signatureParties = sqliteTable(
  "signature_parties",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id")
      .notNull()
      .references(() => signatureRequests.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    email: text("email").notNull(),
    role: text("role").notNull(),
    org: text("org"),
    status: text("status").notNull().default("pending"),
    signedAt: integer("signed_at"),
    signedUserId: text("signed_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    authMethod: text("auth_method"),
    typedLegalName: text("typed_legal_name"),
    consentAcceptedAt: integer("consent_accepted_at"),
    consentIpHash: text("consent_ip_hash"),
    userAgentHash: text("user_agent_hash"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("signature_parties_request_email_uniq").on(
      t.requestId,
      t.email,
    ),
    index("signature_parties_email_idx").on(t.email, t.status),
    check(
      "signature_parties_status_check",
      inList("status", ["pending", "signed", "declined"]),
    ),
  ],
);

/** #4005: append-only audit log for signature requests. */
export const signatureEvents = sqliteTable(
  "signature_events",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id")
      .notNull()
      .references(() => signatureRequests.id, { onDelete: "cascade" }),
    partyId: text("party_id").references(() => signatureParties.id, {
      onDelete: "set null",
    }),
    eventType: text("event_type").notNull(),
    actorId: text("actor_id"),
    actorKind: text("actor_kind").notNull(),
    metadataJson: text("metadata_json"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("signature_events_request_idx").on(t.requestId, t.createdAt, t.id),
    check(
      "signature_events_actor_kind_check",
      inList("actor_kind", ["user", "system"]),
    ),
  ],
);

/** Persisted public-only Ed25519 JWKs for legal e-signing across secret rotations. */
export const signingPublicKeys = sqliteTable("signing_public_keys", {
  kid: text("kid").primaryKey(),
  x: text("x").notNull(),
  createdAt: integer("created_at").notNull(),
});

/** #4143: superseded R2 keys from coalesced inline-edit saves awaiting deferred GC. */
export const inlineEditSupersededKeys = sqliteTable(
  "inline_edit_superseded_keys",
  {
    r2Key: text("r2_key").primaryKey(),
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    supersededAt: integer("superseded_at").notNull(),
  },
  (t) => [index("inline_edit_superseded_keys_at_idx").on(t.supersededAt)],
);

/** #4270: Single-use SHA-256-hashed consent handles & PKCE S256 authorization codes for Open Artifacts Desktop. */
export const desktopAuthCodes = sqliteTable(
  "desktop_auth_codes",
  {
    tokenHash: text("token_hash").primaryKey(),
    kind: text("kind").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    state: text("state").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    sessionMeta: text("session_meta"),
    client: text("client"),
  },
  (t) => [
    index("desktop_auth_codes_expires").on(t.expiresAt),
    index("desktop_auth_codes_user").on(t.userId),
    check("desktop_auth_codes_kind_check", inList("kind", ["consent", "code"])),
  ],
);

/**
 * #3929: one person's pin on a page (Library pins). Keyed on the page, not
 * its folder, so a moved page keeps its pin. Never grants access: reads join
 * the guarded list predicate. The migration declares this table WITHOUT
 * ROWID and its user index `created_at DESC`, which Drizzle cannot express.
 */
export const userArtifactPins = sqliteTable(
  "user_artifact_pins",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.artifactId] }),
    index("idx_user_artifact_pins_user_created").on(t.userId, t.createdAt),
    index("idx_user_artifact_pins_artifact").on(t.artifactId),
  ],
);

/**
 * #4363: a page attached to another (document attachments). Detaching
 * deletes the row only. Inherited read access (an attachment_only page read
 * through a parent the caller can read, one hop, read-only) is decided in
 * page-reads/attachments.ts, never from this table alone.
 */
export const artifactAttachments = sqliteTable(
  "artifact_attachments",
  {
    id: text("id").primaryKey(),
    parentArtifactId: text("parent_artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    attachedArtifactId: text("attached_artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    label: text("label"),
    position: integer("position").notNull().default(0),
    attachedBy: text("attached_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("artifact_attachments_parent_attached_unique").on(
      t.parentArtifactId,
      t.attachedArtifactId,
    ),
    index("idx_artifact_attachments_parent").on(
      t.parentArtifactId,
      t.position,
      t.createdAt,
    ),
    index("idx_artifact_attachments_attached").on(t.attachedArtifactId),
    check(
      "artifact_attachments_not_self",
      sql`${t.parentArtifactId} <> ${t.attachedArtifactId}`,
    ),
  ],
);

// #4730. artifact:<page>:<thread>:<comment> or system:<id> with a null host.
export const askEffects = sqliteTable(
  "ask_effects",
  {
    id: text("id").primaryKey(),
    askRef: text("ask_ref").notNull().unique(),
    // A standalone card has no ArtifactRuntime to reserve its answer.
    claimToken: text("claim_token"),
    claimUntil: integer("claim_until"),
    kind: text("kind").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    askArtifactId: text("ask_artifact_id").references(() => artifacts.id, {
      onDelete: "cascade",
    }),
    targetArtifactId: text("target_artifact_id").references(
      () => artifacts.id,
      { onDelete: "cascade" },
    ),
    confirmOptionId: text("confirm_option_id").notNull(),
    cancelOptionId: text("cancel_option_id"),
    requireUnedited: integer("require_unedited", { mode: "boolean" })
      .notNull()
      .default(true),
    payloadJson: text("payload_json").notNull(),
    status: text("status", {
      enum: ["pending", "committed", "cancelled", "expired"],
    })
      .notNull()
      .default("pending"),
    resultJson: text("result_json"),
    expiresAt: integer("expires_at"),
    createdAt: integer("created_at").notNull(),
    decidedAt: integer("decided_at"),
  },
  (t) => [
    index("ask_effects_expiry")
      .on(t.expiresAt)
      .where(sql`${t.expiresAt} is not null`),
    index("ask_effects_actor").on(t.actorId, t.kind, t.status),
    index("ask_effects_ask_artifact").on(t.askArtifactId),
    index("ask_effects_target").on(t.targetArtifactId, t.status),
    index("ask_effects_card").on(
      sql`json_extract(${t.payloadJson},'$.commentId')`,
    ),
    check(
      "ask_effects_status_check",
      sql`${t.status} in ('pending','committed','cancelled','expired')`,
    ),
    check("ask_effects_unedited_check", sql`${t.requireUnedited} in (0,1)`),
    check("ask_effects_payload_check", sql`json_valid(${t.payloadJson})`),
    check(
      "ask_effects_result_check",
      sql`${t.resultJson} is null or json_valid(${t.resultJson})`,
    ),
  ],
);

// #5212: Hosted Built-in Agents prepaid credit balance & auto-reload preferences
// (integer micro-USD: $1.00 = 1_000_000 micro-USD).
export const aiCreditAccounts = sqliteTable(
  "ai_credit_accounts",
  {
    scopeId: text("scope_id").primaryKey(),
    prepaidBalanceMicroUsd: integer("prepaid_balance_micro_usd")
      .notNull()
      .default(0),
    autoReloadEnabled: integer("auto_reload_enabled").notNull().default(0),
    autoReloadThresholdMicroUsd: integer("auto_reload_threshold_micro_usd")
      .notNull()
      .default(1_000_000),
    autoReloadPackUsd: integer("auto_reload_pack_usd").notNull().default(10),
    autoReloadMonthlyCapMicroUsd: integer("auto_reload_monthly_cap_micro_usd")
      .notNull()
      .default(24_000_000),
    autoReloadMonth: text("auto_reload_month"),
    autoReloadMonthSpentMicroUsd: integer("auto_reload_month_spent_micro_usd")
      .notNull()
      .default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    check(
      "ai_credit_accounts_prepaid_check",
      sql`${t.prepaidBalanceMicroUsd} >= 0`,
    ),
    check(
      "ai_credit_accounts_enabled_check",
      sql`${t.autoReloadEnabled} in (0, 1)`,
    ),
    check(
      "ai_credit_accounts_threshold_check",
      sql`${t.autoReloadThresholdMicroUsd} >= 0`,
    ),
    check(
      "ai_credit_accounts_pack_check",
      sql`${t.autoReloadPackUsd} in (5, 10, 20, 24)`,
    ),
    check(
      "ai_credit_accounts_cap_check",
      sql`${t.autoReloadMonthlyCapMicroUsd} >= 5000000`,
    ),
    check(
      "ai_credit_accounts_month_spent_check",
      sql`${t.autoReloadMonthSpentMicroUsd} >= 0`,
    ),
  ],
);

// #5579: Spending limits against the existing prepaid account. Assigning a
// share neither transfers money nor creates another balance.
export const aiCreditAllocations = sqliteTable(
  "ai_credit_allocations",
  {
    scopeId: text("scope_id")
      .notNull()
      .references(() => aiCreditAccounts.scopeId, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    remainingMicroUsd: integer("remaining_micro_usd").notNull(),
    revision: text("revision").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scopeId, t.userId] }),
    check(
      "ai_credit_allocations_remaining_check",
      sql`${t.remainingMicroUsd} >= 0`,
    ),
  ],
);

// #5212: Non-rollover monthly included allowance grants per (scope_id, period_key).
export const aiCreditAllowances = sqliteTable(
  "ai_credit_allowances",
  {
    scopeId: text("scope_id").notNull(),
    periodKey: text("period_key").notNull(),
    planTier: text("plan_tier").notNull(),
    seatCount: integer("seat_count").notNull().default(1),
    grantedMicroUsd: integer("granted_micro_usd").notNull(),
    usedMicroUsd: integer("used_micro_usd").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scopeId, t.periodKey] }),
    check(
      "ai_credit_allowances_tier_check",
      inList("plan_tier", ["free", "solo", "trial", "team", "business"]),
    ),
    check("ai_credit_allowances_seats_check", sql`${t.seatCount} >= 1`),
    check("ai_credit_allowances_granted_check", sql`${t.grantedMicroUsd} >= 0`),
    check("ai_credit_allowances_used_check", sql`${t.usedMicroUsd} >= 0`),
  ],
);

// #5212: In-flight hosted AI turn reservations for atomic concurrency safety.
export const aiCreditReservations = sqliteTable(
  "ai_credit_reservations",
  {
    id: text("id").primaryKey(),
    scopeId: text("scope_id").notNull(),
    userId: text("user_id").notNull(),
    periodKey: text("period_key").notNull(),
    model: text("model").notNull(),
    reservedMicroUsd: integer("reserved_micro_usd").notNull(),
    memberLimitMicroUsd: integer("member_limit_micro_usd"),
    heldPrepaidMicroUsd: integer("held_prepaid_micro_usd"),
    state: text("state").notNull().default("active"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    settledAt: integer("settled_at"),
  },
  (t) => [
    check(
      "ai_credit_reservations_member_limit_check",
      sql`${t.memberLimitMicroUsd} >= 0`,
    ),
    check(
      "ai_credit_reservations_member_hold_check",
      sql`(${t.memberLimitMicroUsd} IS NULL AND ${t.heldPrepaidMicroUsd} IS NULL) OR
      (${t.memberLimitMicroUsd} IS NOT NULL AND ${t.heldPrepaidMicroUsd} IS NOT NULL AND ${t.heldPrepaidMicroUsd} BETWEEN 0 AND ${t.reservedMicroUsd})`,
    ),
    index("idx_ai_credit_reservations_scope_active").on(
      t.scopeId,
      t.state,
      t.expiresAt,
    ),
    index("idx_ai_credit_reservations_user_created").on(t.userId, t.createdAt),
    index("idx_ai_credit_reservations_scope_created").on(
      t.scopeId,
      t.createdAt,
    ),
    check(
      "ai_credit_reservations_reserved_check",
      sql`${t.reservedMicroUsd} > 0`,
    ),
    check(
      "ai_credit_reservations_state_check",
      inList("state", ["active", "settled", "released", "expired"]),
    ),
  ],
);

// #5212: Immutable hosted AI credit usage & prepaid top-up ledger.
export const aiCreditLedger = sqliteTable(
  "ai_credit_ledger",
  {
    id: text("id").primaryKey(),
    scopeId: text("scope_id").notNull(),
    userId: text("user_id"),
    kind: text("kind").notNull(),
    periodKey: text("period_key").notNull(),
    model: text("model"),
    tariffVersion: text("tariff_version"),
    inputTokens: integer("input_tokens"),
    cachedInputTokens: integer("cached_input_tokens"),
    outputTokens: integer("output_tokens"),
    amountMicroUsd: integer("amount_micro_usd").notNull(),
    includedDeltaMicroUsd: integer("included_delta_micro_usd")
      .notNull()
      .default(0),
    prepaidDeltaMicroUsd: integer("prepaid_delta_micro_usd")
      .notNull()
      .default(0),
    reservationId: text("reservation_id"),
    idempotencyKey: text("idempotency_key"),
    metadataJson: text("metadata_json").notNull().default("{}"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("ai_credit_ledger_idempotency_unique")
      .on(t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    index("idx_ai_credit_ledger_scope_created").on(
      t.scopeId,
      t.createdAt,
      t.id,
    ),
    index("idx_ai_credit_ledger_member_period").on(
      t.scopeId,
      t.userId,
      t.periodKey,
      t.kind,
    ),
    index("idx_ai_credit_ledger_user_created")
      .on(t.userId, t.createdAt)
      .where(sql`${t.userId} is not null`),
    check(
      "ai_credit_ledger_kind_check",
      inList("kind", [
        "turn_usage",
        "prepaid_topup",
        "auto_reload",
        "allowance_grant",
        "adjustment",
      ]),
    ),
    check(
      "ai_credit_ledger_metadata_json_check",
      sql`json_valid(${t.metadataJson})`,
    ),
  ],
);

// #5643: one open batch of memory proposals per member. Private to owner_id.
export const memoryProposalBatches = sqliteTable(
  "memory_proposal_batches",
  {
    id: text("id").primaryKey().notNull(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    resolvedAt: integer("resolved_at"),
  },
  (t) => [
    index("memory_proposal_batches_owner").on(t.ownerId),
    uniqueIndex("memory_proposal_batches_open")
      .on(t.ownerId)
      .where(sql`${t.status} = 'pending'`),
    check(
      "memory_proposal_batches_status_check",
      inList("status", ["pending", "resolved"]),
    ),
  ],
);

// #5643: a decided row keeps its title and outcome; its text is emptied.
export const memoryProposals = sqliteTable(
  "memory_proposals",
  {
    id: text("id").primaryKey().notNull(),
    batchId: text("batch_id")
      .notNull()
      .references(() => memoryProposalBatches.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    body: text("body").notNull(),
    scope: text("scope").notNull(),
    projectKey: text("project_key"),
    cadence: text("cadence").notNull(),
    provenanceJson: text("provenance_json").notNull().default("{}"),
    redactionCount: integer("redaction_count").notNull().default(0),
    status: text("status").notNull().default("pending"),
    approvedArtifactId: text("approved_artifact_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    resolvedAt: integer("resolved_at"),
  },
  (t) => [
    index("memory_proposals_owner").on(t.ownerId, t.status),
    index("memory_proposals_batch").on(t.batchId),
    check(
      "memory_proposals_source_check",
      inList("source", ["agent", "distill"]),
    ),
    check(
      "memory_proposals_scope_check",
      inList("scope", ["global", "project"]),
    ),
    check(
      "memory_proposals_cadence_check",
      inList("cadence", ["alwaysOn", "onDemand"]),
    ),
    check(
      "memory_proposals_status_check",
      inList("status", ["pending", "approved", "dismissed"]),
    ),
    check(
      "memory_proposals_provenance_check",
      sql`json_valid(${t.provenanceJson})`,
    ),
    check("memory_proposals_redaction_check", sql`${t.redactionCount} >= 0`),
    check(
      "memory_proposals_project_check",
      sql`(${t.scope} = 'project') = (${t.projectKey} is not null)`,
    ),
    check(
      "memory_proposals_approved_check",
      sql`(${t.status} = 'approved') = (${t.approvedArtifactId} is not null)`,
    ),
  ],
);

// #5725: per-user rotatable personal inbound email capture address.
export const emailCaptureAddresses = sqliteTable(
  "email_capture_addresses",
  {
    userId: text("user_id")
      .primaryKey()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    localPartToken: text("local_part_token").notNull().unique(),
    enabled: integer("enabled").notNull().default(1),
    senderPolicy: text("sender_policy").notNull().default("own_email_only"),
    createdAt: integer("created_at").notNull(),
    rotatedAt: integer("rotated_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    check("email_capture_enabled_check", sql`${t.enabled} in (0, 1)`),
    check(
      "email_capture_sender_policy_check",
      inList("sender_policy", ["own_email_only", "any_verified"]),
    ),
  ],
);

// #5643: idempotent distill receipts so dropped connections never double-charge.
export const memoryDistillReceipts = sqliteTable(
  "memory_distill_receipts",
  {
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    receiptId: text("receipt_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    status: text("status").notNull().default("pending"),
    reservationId: text("reservation_id"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    resultJson: text("result_json"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ownerId, t.receiptId] }),
    index("memory_distill_receipts_expiry").on(t.expiresAt),
    check(
      "memory_distill_receipts_status_check",
      inList("status", ["pending", "completed", "failed", "unknown"]),
    ),
    check(
      "memory_distill_receipts_input_tokens_check",
      sql`${t.inputTokens} is null or ${t.inputTokens} >= 0`,
    ),
    check(
      "memory_distill_receipts_output_tokens_check",
      sql`${t.outputTokens} is null or ${t.outputTokens} >= 0`,
    ),
    check(
      "memory_distill_receipts_result_check",
      sql`${t.resultJson} is null or json_valid(${t.resultJson})`,
    ),
  ],
);

/** #5718 Knowledge Graph Slice 1: internal links and decision lineage. */
export const artifactLinks = sqliteTable(
  "artifact_links",
  {
    id: text("id").primaryKey(),
    sourceArtifactId: text("source_artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    sourceCommentId: text("source_comment_id"),
    sourceThreadId: text("source_thread_id"),
    targetArtifactId: text("target_artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    targetThreadId: text("target_thread_id"),
    targetCommentId: text("target_comment_id"),
    linkKind: text("link_kind").notNull(),
    createdBy: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("idx_artifact_links_target").on(
      t.targetArtifactId,
      t.updatedAt,
      t.sourceArtifactId,
    ),
    index("idx_artifact_links_source").on(t.sourceArtifactId, t.linkKind),
    check(
      "artifact_links_kind_check",
      inList("link_kind", [
        "artifact_ref",
        "comment_ref",
        "supersedes_decision",
      ]),
    ),
  ],
);

/** #5718 Knowledge Graph Slice 1: canonical people, companies, and projects. */
export const entities = sqliteTable(
  "entities",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    canonicalKey: text("canonical_key").notNull().unique(),
    displayName: text("display_name").notNull(),
    aliasesJson: text("aliases_json").notNull().default("[]"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("idx_entities_kind_name").on(t.kind, t.displayName),
    check(
      "entities_kind_check",
      inList("kind", ["person", "company", "project"]),
    ),
    check("entities_aliases_check", sql`json_valid(${t.aliasesJson})`),
  ],
);

/** #5718 Knowledge Graph Slice 1: confirmed and suggested artifact-entity links. */
export const artifactEntities = sqliteTable(
  "artifact_entities",
  {
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    entityId: text("entity_id")
      .notNull()
      .references(() => entities.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    status: text("status").notNull().default("confirmed"),
    confidence: real("confidence").notNull().default(1.0),
    evidence: text("evidence"),
    createdBy: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    reviewedBy: text("reviewed_by").references(() => users.id, {
      onDelete: "set null",
    }),
    reviewedAt: integer("reviewed_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.artifactId, t.entityId] }),
    index("idx_artifact_entities_entity").on(t.entityId, t.status, t.updatedAt),
    index("idx_artifact_entities_artifact_status").on(t.artifactId, t.status),
  ],
);

/** #5718 Knowledge Graph Slice 1: off-by-default auto-extract rules per folder or channel. */
export const kgAutoExtractRules = sqliteTable(
  "kg_auto_extract_rules",
  {
    id: text("id").primaryKey(),
    scopeKind: text("scope_kind").notNull(),
    scopeId: text("scope_id").notNull(),
    enabled: integer("enabled").notNull().default(0),
    updatedBy: text("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("kg_auto_extract_rules_scope_unique").on(
      t.scopeKind,
      t.scopeId,
    ),
    check(
      "kg_auto_extract_scope_check",
      inList("scope_kind", ["folder", "channel"]),
    ),
    check("kg_auto_extract_enabled_check", sql`${t.enabled} in (0, 1)`),
  ],
);

/** open-artifacts-cloud#1132: hosted customer-consented one-time support access grants and short-lived read-only impersonation sessions. */
export const supportAccessGrants = sqliteTable(
  "support_access_grants",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("active"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
    redeemedAt: integer("redeemed_at"),
    impersonationSid: text("impersonation_sid"),
    impersonationExpiresAt: integer("impersonation_expires_at"),
    impersonationEndedAt: integer("impersonation_ended_at"),
    handoffJtiHash: text("handoff_jti_hash"),
    handoffExpiresAt: integer("handoff_expires_at"),
    handoffConsumedAt: integer("handoff_consumed_at"),
    operatorId: text("operator_id"),
    reason: text("reason"),
  },
  (t) => [
    index("support_access_grants_user_idx").on(t.userId, t.createdAt),
    uniqueIndex("support_access_grants_sid_idx")
      .on(t.impersonationSid)
      .where(sql`${t.impersonationSid} is not null`),
    index("support_access_grants_expiry_idx").on(t.expiresAt),
    check(
      "support_access_grants_status_check",
      inList("status", ["active", "live", "ended", "revoked"]),
    ),
  ],
);

/** open-artifacts-cloud#1132: hourly allowlisted API error-code counters for hosted platform telemetry (14-day retention). */
export const apiErrorCounts = sqliteTable(
  "api_error_counts",
  {
    bucketHour: integer("bucket_hour").notNull(),
    errorCode: text("error_code").notNull(),
    count: integer("count").notNull().default(0),
    lastSeenAt: integer("last_seen_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.bucketHour, t.errorCode] }),
    check("api_error_counts_count_check", sql`${t.count} >= 0`),
  ],
);
