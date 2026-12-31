// Hosted M1 directory sync (P3) and audit. Identity linking is
// identities(provider = "google", subject = DirUser.id): no shape carries a
// users.directory_id. Health comes from the directory binding plus those links.
import { z } from "zod";
import {
  DirectoryModeSchema,
  GroupRefSchema,
  SyncStateSchema,
} from "./core.js";

/** A Google Directory user as sync reads it. `id` equals the Google sign-in `sub`. */
export const DirUserSchema = z.object({
  id: z.string(),
  primaryEmail: z.string(),
  suspended: z.boolean(),
  /** From the showDeleted listing or a DELETE_USER event. */
  deleted: z.boolean(),
});
export type DirUser = z.infer<typeof DirUserSchema>;

/** The install's directory connection (one per install). */
export const DirectoryBindingSchema = z.object({
  provider: z.literal("google"),
  /** Google customer id recorded at connect; every sync checks it (fail closed). */
  customerId: z.string(),
  domain: z.string(),
  connectedBy: z.string(),
  connectedAt: z.string(),
});
export type DirectoryBinding = z.infer<typeof DirectoryBindingSchema>;

/** A sweep held for the owner (would remove > 50% of a group, min 5, or an empty listing). */
export const HeldSweepSchema = GroupRefSchema.extend({
  wouldRemove: z.number().int(),
  members: z.number().int(),
  since: z.string(),
  /**
   * Set while the owner snoozed this hold (R.directoryHeldSnooze), else
   * null: the hold doesn't count in Me.instance.directory.heldSweeps until
   * then. Visibility only: its removals stay held (not applied) until the
   * owner applies them, the group's Google membership changes, or this
   * passes. Defaulted so a payload from before it shipped still parses.
   */
  snoozedUntil: z.string().nullable().default(null),
  /**
   * The owner's note when snoozing (cleaned, at most HELD_SNOOZE_REASON_MAX),
   * else null. Org owner only: an admin's GET R.directory has null.
   */
  snoozeReason: z.string().nullable().default(null),
});
export type HeldSweep = z.infer<typeof HeldSweepSchema>;

/** How long a held-sweep snooze lasts (R.directoryHeldSnooze). */
export const HELD_SNOOZE_MS = 30 * 86_400_000;
/** A snooze reason's length after cleaning, in code points. */
export const HELD_SNOOZE_REASON_MAX = 200;

/**
 * POST R.directoryHeldSnooze(groupId) body (org owner). `reason` is
 * optional; the server makes it one plain line of at most
 * HELD_SNOOZE_REASON_MAX code points (empty after cleaning: none).
 */
export const HeldSnoozeInputSchema = z
  .object({ reason: z.string().max(1000).optional() })
  .strict();
export type HeldSnoozeInput = z.infer<typeof HeldSnoozeInputSchema>;

/**
 * Why a snooze ended (directory.sweep.unsnoozed detail.why): the group's
 * Google membership changed, 30 days passed, the owner applied the hold or
 * cancelled the snooze, or the hold itself ended (released, or the group
 * became unreadable).
 */
export const HeldSnoozeEndSchema = z.enum([
  "group_changed",
  "expired",
  "applied",
  "owner_cancel",
  "released",
]);
export type HeldSnoozeEnd = z.infer<typeof HeldSnoozeEndSchema>;

/**
 * GET R.directory (org owner, admin) -> SyncStatus. Also the 202 body of
 * R.directorySync and R.directoryHeldConfirm. Failure is fail static:
 * suspensions and deletions always apply, a partial read removes nobody, a
 * customer or domain mismatch fails closed. Unhealthy for 1 h: banner
 * (Me.instance.directory.banner); for 24 h: owner email and sessions capped
 * at 24 h. No stale cutoff: staleAt (7 days after lastSuccessAt) is informational.
 */
/**
 * Why a restricted group blocks the reconcile's lift of restrictions: the
 * group refused its listing, answered 404 without being deleted, was read
 * only partly, had its sweep held, or wasn't read this run.
 */
export const LiftPausedReasonSchema = z.enum([
  "refused",
  "not_found",
  "partial",
  "held",
  "not_read",
]);
export type LiftPausedReason = z.infer<typeof LiftPausedReasonSchema>;
export const LiftPausedSchema = z.object({
  groupId: z.string(),
  reason: LiftPausedReasonSchema,
});
export type LiftPaused = z.infer<typeof LiftPausedSchema>;

export const SyncStatusSchema = z.object({
  mode: DirectoryModeSchema,
  binding: DirectoryBindingSchema.nullable(),
  /** Null when mode is off. */
  healthy: z.boolean().nullable(),
  /** SyncStateSchema: ok | backoff | auth_failed | customer_mismatch | scope_missing | never. */
  state: SyncStateSchema,
  /** First failure of the current outage, else null. */
  unhealthySince: z.string().nullable(),
  lastSuccessAt: z.string().nullable(),
  lastError: z.object({ at: z.string(), message: z.string() }).nullable(),
  nextRunAt: z.string().nullable(),
  /** lastSuccessAt + 7 days once that has passed, else null. Informational: access is unchanged when stale. */
  staleAt: z.string().nullable(),
  /** Owner alert sent for the current outage. */
  alertedAt: z.string().nullable(),
  /** Set when the token's customer differs from binding.customerId. */
  customerMismatch: z
    .object({ expected: z.string(), actual: z.string() })
    .nullable(),
  held: z.array(HeldSweepSchema),
  /**
   * Restricted groups that kept the last reconcile from lifting anyone's
   * restriction (fail closed: new restrictions still apply). Empty when
   * lifts run. Defaulted so a payload from before it shipped still parses.
   */
  liftsPaused: z.array(LiftPausedSchema).default([]),
  /**
   * state pending_confirm only (else null / false / null): active in-domain
   * directory users the binding pass would link or create, counted over at
   * most one page; `pendingCountCapped` true means "500+". Defaulted so a
   * payload from before the confirm step still parses.
   */
  pendingCount: z.number().int().nullable().default(null),
  pendingCountCapped: z.boolean().default(false),
  /** When the unconfirmed connection is dropped (24 h after consent). */
  pendingExpiresAt: z.string().nullable().default(null),
  /**
   * state pending_confirm only, else null: the consent is for a different
   * Google Workspace than the one bound before a disconnect during
   * customer_mismatch. `domain` null: unknown ("the previous Workspace").
   * Users bound to the previous Workspace don't carry over: they stay
   * refused at sign-in. Absent from servers before it shipped.
   */
  pendingCustomerChange: z
    .object({
      previous: z.object({
        customerId: z.string(),
        domain: z.string().nullable(),
      }),
      next: z.object({ customerId: z.string(), domain: z.string() }),
    })
    .nullable()
    .optional(),
});
export type SyncStatus = z.infer<typeof SyncStatusSchema>;

/** GET R.directoryGroups?q&cursor (org admin) -> Page<DirectoryGroup> (live lookup, rate limited). */
export const DirectoryGroupSchema = z.object({
  groupId: z.string(),
  email: z.string(),
  name: z.string(),
  memberCount: z.number().int().nullable(),
});
export type DirectoryGroup = z.infer<typeof DirectoryGroupSchema>;
export const DirectoryGroupsQuerySchema = z.strictObject({
  q: z.string().trim().max(200).optional(),
  cursor: z.string().optional(),
});
export type DirectoryGroupsQuery = z.infer<typeof DirectoryGroupsQuerySchema>;

/**
 * `?error=` on /settings/directory after R.directoryCallback refuses.
 * not_super_admin: the connecting account isn't a super admin (partial
 * listings look complete); domain_mismatch: hd/domains.list doesn't match the
 * install's domain; customer_mismatch: a reconnect to a different customer;
 * scopes: not every scope granted; denied: consent declined; expired: state
 * too old; failed: anything else. Success: `?connected=1`.
 */
export const DirectoryConnectErrorSchema = z.enum([
  "not_super_admin",
  "domain_mismatch",
  "customer_mismatch",
  "scopes",
  "denied",
  "expired",
  "failed",
]);
export type DirectoryConnectError = z.infer<typeof DirectoryConnectErrorSchema>;

/** Why a user's status changed (setUserStatus `why`, audit detail). */
export const AuditReasonSchema = z.enum([
  "directory_suspend",
  "directory_unsuspend",
  "directory_delete",
  "directory_new_id",
  "directory_stale",
  "admin_suspend",
  "admin_remove",
  "owner_leave",
  "admin_restore",
  "sync_revive",
]);
export type AuditReason = z.infer<typeof AuditReasonSchema>;

export const AuditActionSchema = z.enum([
  "auth.signin",
  "auth.method_removed",
  "auth.broker_check",
  "space.create",
  "space.update",
  "space.public_links",
  "space.delete",
  "space.member.add",
  "space.member.remove",
  "space.member.role",
  "space.admin_self_add",
  "mapping.set",
  "mapping.remove",
  "restricted.set",
  "restricted.remove",
  "artifact.move",
  "artifact.transfer",
  "artifact.share",
  "artifact.unshare",
  "artifact.visibility",
  "artifact.delete",
  "artifact.undelete",
  "artifact.purge",
  "artifact.agent_relinked",
  "folder.make",
  "folder.rename",
  "folder.move",
  "memory.always_on_change",
  "folder.merge",
  "folder.merge_undo",
  "folder.share",
  "folder.unshare",
  "folder.trash",
  "folder.restore",
  "folder.purge",
  "user.status",
  "user.role",
  "user.sync_managed",
  "user.readmitted_by_sync",
  "user.revive_blocked",
  "user.erased",
  "identity.reset",
  "directory.connect",
  "directory.disconnect",
  "directory.sync",
  "directory.sync.failed",
  "directory.stale",
  "directory.sweep.held",
  "directory.sweep.confirmed",
  "directory.sweep.snoozed",
  "directory.sweep.unsnoozed",
  "directory.break_glass",
  "features.change",
  "settings.space_manager_mappings",
  "bus.role.proposed",
  "bus.role.confirmed",
  "bus.role.refused",
  "bus.role.expired",
  "bus.role.moved",
  "bus.reach.proposed",
  "bus.reach.confirmed",
  "bus.reach.refused",
  "bus.reach.expired",
  "passkey.add",
  "passkey.remove",
  "passkey.remove_cancel",
  "passkey.settings",
  "agent_ask.held",
  "agent_ask.allow",
  "agent_ask.not_now",
  "site.upsert",
  "site.delete",
  "agent_listens.add",
  "agent_listens.remove",
  "agent_listens.shorten",
  "agent_requests.switch",
  "token.create",
  "token.revoke",
  "agent.grant",
  "agent.revoke",
  "agent.disable",
  "agent.enable",
  "machine.approve",
  "machine.revoke",
  "bus.run_version.set",
  "bus.updates_paused.set",
  "bus.install_now",
  "invite.create",
  "invite.accept",
  "settings.change",
  "settings.early_access_updated",
  "settings.memory_always_on_limit_updated",
  "audit.export",
  "ask.approve",
  "ask.withdraw",
  "ask.replace",
  "plan.change",
  "plan.payment_failed",
  "plan.cancel",
  "plan.lapse",
  "github.app.connect",
  "github.app.disconnect",
  "github.app.verify",
  "github.repo.save",
  "github.repo.delete",
  "github.repo.access",
  "github.grant",
  "github.read",
  "ai.byok.save",
  "ai.byok.remove",
  "support_access.grant",
  "support_access.revoke",
  "support_access.impersonate_start",
  "support_access.impersonate_end",
]);
export type AuditAction = z.infer<typeof AuditActionSchema>;

/**
 * The credential behind an audited action (#803): a browser session, a
 * personal access token, an MCP OAuth grant, or the system (sync, cron).
 * `test_hook` is reserved: nothing writes it today (the test hooks' own rows
 * leave the credential null, and the audit API never returns them), so a
 * client sees only the other four.
 */
export const AuditCredKindSchema = z.enum([
  "session",
  "pat",
  "oauth_grant",
  "machine",
  "gateway_grant",
  "system",
  "test_hook",
]);
export type AuditCredKind = z.infer<typeof AuditCredKindSchema>;

/**
 * `id`: for `session`, `<provider>:<issued at ms>` (sessions have no row);
 * for `pat`, the token id (R.tokens); for `oauth_grant`, the grant id
 * (R.oauthClients); null for `system`. Never a token or secret.
 */
export const AuditCredSchema = z.object({
  kind: AuditCredKindSchema,
  id: z.string().nullable(),
});
export type AuditCred = z.infer<typeof AuditCredSchema>;

/** Activity filter categories for Settings > Audit log (#2458). */
export const AUDIT_CATEGORIES = [
  "logins",
  "members",
  "sharing",
  "pages",
  "spaces",
  "agents",
  "directory",
  "security",
  "plan",
] as const;
export const AuditCategorySchema = z.enum(AUDIT_CATEGORIES);
export type AuditCategory = z.infer<typeof AuditCategorySchema>;

/** "By hand or agent" filter values for Settings > Audit log (#2458). */
export const AuditViaSchema = z.enum(["hand", "agent", "token"]);
export type AuditVia = z.infer<typeof AuditViaSchema>;

/** Target types accepted by the ?target=<type>:<id> audit filter (#2458). */
export const AuditTargetKindSchema = z.enum(["artifact", "space", "user"]);
export type AuditTargetKind = z.infer<typeof AuditTargetKindSchema>;

/** Export formats for GET R.auditExport (#2458). */
export const AuditExportFormatSchema = z.enum(["ndjson", "csv"]);
export type AuditExportFormat = z.infer<typeof AuditExportFormatSchema>;

/** Maximum matching rows a single CSV export serves (#2458). */
export const AUDIT_CSV_MAX_ROWS = 10_000;

/**
 * Read-time display enrichment for an AuditEvent (#2458). Optional so older
 * servers, minimal mocks, and existing API callers remain compatible.
 */
export const AuditEventDisplaySchema = z.object({
  actorName: z.string().nullable().optional(),
  actorRemoved: z.boolean().optional(),
  actorErased: z.boolean().optional(),
  credLabel: z.string().nullable().optional(),
  credClient: z.string().nullable().optional(),
  targetName: z.string().nullable().optional(),
  targetRemoved: z.boolean().optional(),
  targetErased: z.boolean().optional(),
  spaceName: z.string().nullable().optional(),
  refs: z.record(z.string(), z.string()).optional(),
});
export type AuditEventDisplay = z.infer<typeof AuditEventDisplaySchema>;

/** GET R.audit?cursor&limit (org owner, admin) -> AuditPage; R.auditExport is NDJSON or CSV of the same. */
export const AuditEventSchema = z.object({
  id: z.string(),
  at: z.string(),
  actor: z.object({
    kind: z.enum(["user", "sync", "system"]),
    id: z.string().nullable(),
    email: z.string().nullable(),
    /** The credential used; null when none was recorded (rows from before #803, sign-ins, background work). */
    cred: AuditCredSchema.nullable().optional(),
  }),
  action: AuditActionSchema,
  target: z.object({
    /** "group" ids are Google group ids. */
    type: z.enum([
      "space",
      "artifact",
      "folder",
      "user",
      "mapping",
      "group",
      "directory",
      "token",
      "agent_grant",
      "bus_machine",
      "invite",
      "settings",
      "audit",
      "ask",
      "github_app",
      "github_repo",
      "site",
    ]),
    id: z.string(),
  }),
  spaceId: z.string().nullable(),
  reason: AuditReasonSchema.nullable(),
  detail: z.record(z.string(), z.unknown()).nullable(),
  /** Optional read-time display labels resolved by the server (#2458). */
  display: AuditEventDisplaySchema.optional(),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const AuditPageSchema = z.object({
  items: z.array(AuditEventSchema),
  nextCursor: z.string().nullable(),
  /** Exact count of matching rows up to AUDIT_CSV_MAX_ROWS (first page only; optional for older servers). */
  total: z.number().int().nonnegative().optional(),
  /** True when more than AUDIT_CSV_MAX_ROWS rows match the active filters (first page only). */
  totalCapped: z.boolean().optional(),
  /** True when at least one readable event exists in the caller's window, ignoring client filters (first page only). */
  hasAny: z.boolean().optional(),
});
export type AuditPage = z.infer<typeof AuditPageSchema>;
