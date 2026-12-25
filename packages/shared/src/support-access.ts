import { z } from "zod";
import { TierSchema } from "./hosted/core.js";

/** Unused support access grants expire after 24 hours (cloud #1132, DoR J9yzBFEWY1qt38YW v1). */
export const SUPPORT_ACCESS_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

/** Short-lived read-only impersonation session bounds (15 to 30 minutes). */
export const SUPPORT_ACCESS_IMPERSONATION_MIN_MINUTES = 15;
export const SUPPORT_ACCESS_IMPERSONATION_MAX_MINUTES = 30;
export const SUPPORT_ACCESS_IMPERSONATION_DEFAULT_MINUTES = 15;

/** One-time browser handoff code lifetime (60 seconds). */
export const SUPPORT_ACCESS_HANDOFF_TTL_MS = 60_000;

/** Internal platform paths (hosted only; never public). */
export const ADMIN_TELEMETRY_PATH = "/__oa/admin/telemetry" as const;
export const ADMIN_SUPPORT_ACCESS_REDEEM_PATH =
  "/__oa/admin/support-access/redeem" as const;

export const SupportAccessStateSchema = z.enum([
  "off",
  "granted",
  "live",
  "used",
]);
export type SupportAccessState = z.infer<typeof SupportAccessStateSchema>;

/** Customer-facing support access status (GET/POST/DELETE /api/v1/me/support-access). */
export const SupportAccessStatusSchema = z.object({
  state: SupportAccessStateSchema,
  grantId: z.string().nullable(),
  /** ISO expiry timestamp while `state === "granted"` (24h unused TTL). */
  expiresAt: z.string().nullable(),
  /** ISO expiry timestamp while `state === "live"` (15-30 min session TTL). */
  impersonationExpiresAt: z.string().nullable(),
  /** ISO start timestamp of the most recent completed session when `state === "used"`. */
  lastViewedAt: z.string().nullable(),
  /** Rounded duration in whole minutes (>= 1) when `state === "used"`. */
  lastDurationMinutes: z.number().int().min(1).nullable(),
});
export type SupportAccessStatus = z.infer<typeof SupportAccessStatusSchema>;

/** Response of POST /api/v1/support-access/exit. */
export const SupportAccessExitResponseSchema = z.object({
  ok: z.literal(true),
});
export type SupportAccessExitResponse = z.infer<
  typeof SupportAccessExitResponseSchema
>;

/** Internal platform request to redeem an active unconsumed customer support-access grant. */
export const SupportAccessRedeemInputSchema = z.strictObject({
  userId: z.string().min(1).max(128),
  grantId: z.string().min(1).max(128).optional(),
  operator: z.string().trim().min(1).max(160),
  reason: z.string().trim().min(4).max(200),
  ttlMinutes: z
    .number()
    .int()
    .min(SUPPORT_ACCESS_IMPERSONATION_MIN_MINUTES)
    .max(SUPPORT_ACCESS_IMPERSONATION_MAX_MINUTES)
    .default(SUPPORT_ACCESS_IMPERSONATION_DEFAULT_MINUTES),
});
export type SupportAccessRedeemInput = z.infer<
  typeof SupportAccessRedeemInputSchema
>;

/** Internal platform response after atomically consuming a support-access grant. */
export const SupportAccessRedeemResponseSchema = z.object({
  grantId: z.string(),
  userId: z.string(),
  impersonationSid: z.string(),
  expiresAt: z.string(),
  handoffUrl: z.string(),
  handoffExpiresAt: z.string(),
});
export type SupportAccessRedeemResponse = z.infer<
  typeof SupportAccessRedeemResponseSchema
>;

/** Metadata-only active support-access grant entry (opaque IDs and timestamps only; zero emails or content). */
export const AdminTelemetrySupportGrantSchema = z.object({
  grantId: z.string(),
  userId: z.string(),
  status: z.enum(["active", "live"]),
  createdAt: z.string(),
  expiresAt: z.string(),
  impersonationExpiresAt: z.string().nullable(),
});
export type AdminTelemetrySupportGrant = z.infer<
  typeof AdminTelemetrySupportGrantSchema
>;

export const AdminTelemetrySupportMemberSchema = z.object({
  userId: z.string(),
  maskedEmail: z.string().max(120),
  role: z.enum(["owner", "admin", "member", "guest"]),
  hasGrant: z.boolean(),
  grantId: z.string().nullable(),
  grantStatus: z.enum(["none", "active", "live"]),
  grantExpiresAt: z.string().nullable(),
  impersonationExpiresAt: z.string().nullable(),
});
export type AdminTelemetrySupportMember = z.infer<
  typeof AdminTelemetrySupportMemberSchema
>;

export const AdminTelemetryErrorByCodeSchema = z.object({
  code: z.string(),
  count24h: z.number().int().min(0),
  count7d: z.number().int().min(0),
  lastSeenAt: z.string(),
});
export type AdminTelemetryErrorByCode = z.infer<
  typeof AdminTelemetryErrorByCodeSchema
>;

export const AdminTelemetryAiFeatureSchema = z.enum([
  "assistant",
  "memory",
  "capture",
  "other",
]);
export type AdminTelemetryAiFeature = z.infer<
  typeof AdminTelemetryAiFeatureSchema
>;

export const AdminTelemetryAiByFeatureSchema = z.object({
  feature: AdminTelemetryAiFeatureSchema,
  used30dCents: z.number().int().min(0),
  turns30d: z.number().int().min(0),
});
export type AdminTelemetryAiByFeature = z.infer<
  typeof AdminTelemetryAiByFeatureSchema
>;

export const AdminTelemetryFormatBucketSchema = z.object({
  count: z.number().int().min(0),
  bytes: z.number().int().min(0),
});
export type AdminTelemetryFormatBucket = z.infer<
  typeof AdminTelemetryFormatBucketSchema
>;

export const AdminTelemetryFlagValueSchema = z.object({
  enabled: z.boolean(),
  source: z.enum([
    "operator",
    "kill",
    "rollout",
    "default",
    "workspace",
    "off",
  ]),
});
export type AdminTelemetryFlagValue = z.infer<
  typeof AdminTelemetryFlagValueSchema
>;

/**
 * Internal metadata-only telemetry snapshot (GET /__oa/admin/telemetry, cloud #1132).
 * Strictly counts, bytes, booleans, enums, versions, timestamps, and opaque IDs.
 * Never returns artifact titles, bodies, comments, Memory text, emails, names, or tokens.
 */
export const AdminTelemetrySnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  collectedAt: z.string(),
  version: z.string(),
  plan: z.enum(["free", "paid"]),
  hosted: z.boolean(),
  tier: TierSchema.nullable(),
  lastActiveAt: z.string().nullable(),
  members: z.object({
    total: z.number().int().min(0),
    active: z.number().int().min(0),
    suspended: z.number().int().min(0),
    guests: z.number().int().min(0),
    creatorsThisMonth: z.number().int().min(0),
    creators30d: z.number().int().min(0),
    viewersOnly30d: z.number().int().min(0),
    active30d: z.number().int().min(0),
  }),
  content: z.object({
    artifactsTotal: z.number().int().min(0),
    artifactsLive: z.number().int().min(0),
    artifactsInTrash: z.number().int().min(0),
    artifacts7d: z.number().int().min(0),
    artifacts30d: z.number().int().min(0),
    versionsTotal: z.number().int().min(0),
    versions7d: z.number().int().min(0),
    versions30d: z.number().int().min(0),
    commentsTotal: z.number().int().min(0),
    comments7d: z.number().int().min(0),
    comments30d: z.number().int().min(0),
    asksTotal: z.number().int().min(0),
    asksAnsweredTotal: z.number().int().min(0),
    asksAnswered7d: z.number().int().min(0),
    asksAnswered30d: z.number().int().min(0),
    auditEventsTotal: z.number().int().min(0),
    spacesShared: z.number().int().min(0),
    foldersTotal: z.number().int().min(0),
  }),
  agents: z.object({
    active7d: z.number().int().min(0),
    active30d: z.number().int().min(0),
    activeAllTime: z.number().int().min(0),
    busMachinesTotal: z.number().int().min(0),
    busMachinesActive: z.number().int().min(0),
    oauthGrantsActive: z.number().int().min(0),
    patsActive: z.number().int().min(0),
    streamKeysActive: z.number().int().min(0),
  }),
  storage: z.object({
    storedBytesTotal: z.number().int().min(0),
    trashBytesTotal: z.number().int().min(0),
    trashItemCount: z.number().int().min(0),
    trashRetentionDays: z.number().int().min(0),
    nextPurgeAt: z.string().nullable(),
    byFormat: z.record(z.string(), AdminTelemetryFormatBucketSchema),
    sqlitePageCount: z.number().int().min(0).nullable(),
    sqlitePageSize: z.number().int().min(0).nullable(),
    sqliteBytes: z.number().int().min(0).nullable(),
    vectorCount: z.number().int().min(0),
    vectorPendingCount: z.number().int().min(0),
    vectorDimensions: z.number().int().min(1),
    lastIndexedAt: z.string().nullable(),
  }),
  config: z.object({
    defaultVisibility: z.enum(["private", "team"]),
    publicSharingEnabled: z.boolean(),
    anonymousCommentsEnabled: z.boolean(),
    domainJoinEnabled: z.boolean(),
    outsideSharingEnabled: z.boolean(),
    directoryMode: z.enum(["off", "sync_google", "sync_frozen"]),
    directoryStatus: z.string().nullable(),
    emailEnabled: z.boolean(),
    emailFromDomain: z.string().nullable(),
    byokConfiguredCount: z.number().int().min(0),
    connectorsCount: z.number().int().min(0),
    flags: z.record(z.string(), AdminTelemetryFlagValueSchema),
  }),
  aiCredits: z.object({
    configured: z.boolean(),
    balanceCents: z.number().int(),
    monthlyLimitCents: z.number().int().nullable(),
    used30dCents: z.number().int().min(0),
    byFeature: z.array(AdminTelemetryAiByFeatureSchema),
  }),
  errors: z.object({
    total24h: z.number().int().min(0),
    total7d: z.number().int().min(0),
    byCode: z.array(AdminTelemetryErrorByCodeSchema),
  }),
  sparklines30d: z.object({
    publishes: z.array(z.number().int().min(0)).length(30),
    activeMembers: z.array(z.number().int().min(0)).length(30),
    agentActivity: z.array(z.number().int().min(0)).length(30),
  }),
  supportAccess: z.object({
    enabled: z.boolean(),
    activeGrantCount: z.number().int().min(0),
    liveSessionCount: z.number().int().min(0),
    grants: z.array(AdminTelemetrySupportGrantSchema),
    members: z.array(AdminTelemetrySupportMemberSchema),
  }),
});
export type AdminTelemetrySnapshot = z.infer<
  typeof AdminTelemetrySnapshotSchema
>;
