import { z } from "zod";
import { HostedAiModelSchema } from "./ai.js";
import {
  ConnectorAssistantKeySchema,
  ConnectorWritePolicySchema,
} from "./connectors.js";
import { SpaceRoleSchema } from "./hosted/core.js";
import { RoleSchema } from "./schemas.js";

/**
 * OA Instance Config MCP (#5431).
 *
 * Strictly zero-secret, provider-clean Zod schemas:
 * - No `bearerToken`, `apiKey`, or `customHeaders` fields anywhere in MCP schemas.
 * - No `const`, `exclusiveMinimum`, `exclusiveMaximum`, `$schema`, `oneOf`,
 *   `propertyNames`, or `$ref` when lowered to JSON Schema.
 */

export const CONFIG_SECTION = {
  PROFILE: "profile",
  ASSISTANT: "assistant",
  CONNECTORS: "connectors",
  SPACES: "spaces",
  MEMBERS: "members",
  SHARING: "sharing",
  BILLING: "billing",
  AUDIT: "audit",
} as const;

export const CONFIG_OP = {
  PROFILE_UPDATE: "profile.update",
  NOTIFICATIONS_UPDATE: "notifications.update",
  ASSISTANT_UPDATE: "assistant.update",
  SPACES_CREATE: "spaces.create",
  SPACES_UPDATE: "spaces.update",
  SPACES_SET_MEMBER: "spaces.set_member",
  SPACES_REMOVE_MEMBER: "spaces.remove_member",
  MEMBERS_INVITE: "members.invite",
  MEMBERS_SET_ROLE: "members.set_role",
  SHARING_UPDATE_SETTINGS: "sharing.update_settings",
  SHARING_UPDATE_LOGIN_DOMAINS: "sharing.update_login_domains",
  BILLING_UPDATE_AUTO_RELOAD: "billing.update_auto_reload",
} as const;

export const INSTANCE_CONFIG_SECTIONS = [
  CONFIG_SECTION.PROFILE,
  CONFIG_SECTION.ASSISTANT,
  CONFIG_SECTION.CONNECTORS,
  CONFIG_SECTION.SPACES,
  CONFIG_SECTION.MEMBERS,
  CONFIG_SECTION.SHARING,
  CONFIG_SECTION.BILLING,
  CONFIG_SECTION.AUDIT,
] as const;
export const InstanceConfigSectionSchema = z.enum(INSTANCE_CONFIG_SECTIONS);
export type InstanceConfigSection = z.infer<typeof InstanceConfigSectionSchema>;

export const INSTANCE_CONFIG_CHANGE_SECTIONS = [
  "profile",
  "notifications",
  "assistant",
  "connectors",
  "spaces",
  "members",
  "sharing",
  "billing",
  "security",
  "directory",
  "workspace",
] as const;
export const InstanceConfigChangeSectionSchema = z.enum(
  INSTANCE_CONFIG_CHANGE_SECTIONS,
);
export type InstanceConfigChangeSection = z.infer<
  typeof InstanceConfigChangeSectionSchema
>;

/** Tier 3 operations: permanently forbidden via MCP or @Assistant. */
export const TIER3_EXCLUDED_OPERATIONS: ReadonlySet<string> = new Set([
  "token.create",
  "token.read",
  "token.mint",
  "oauth.secret",
  "oauth.client_secret",
  "passkey.register",
  "passkey.remove",
  "passkey.settings",
  "auth.factor_change",
  "workspace.transfer_ownership",
  "member.transfer_ownership",
  "member.erase",
  "workspace.purge",
  "directory.disconnect",
  "billing.payment_method",
  "billing.stripe_raw",
]);

/** Tier 1 operations: reversible personal preferences (autonomous when untainted; Ask when afterRead === true). */
export const TIER1_OPERATIONS: ReadonlySet<string> = new Set([
  "profile.update",
  "notifications.update",
  "assistant.update",
]);

/** Tier 2 operations: workspace admin & billing mutations (ALWAYS SystemAsk + confirm: "passkey"). */
export const TIER2_OPERATIONS: ReadonlySet<string> = new Set([
  "spaces.create",
  "spaces.update",
  "spaces.set_member",
  "spaces.remove_member",
  "members.invite",
  "members.set_role",
  "sharing.update_settings",
  "sharing.update_login_domains",
  "billing.update_auto_reload",
]);

export const CONNECTOR_HANDOFF_TTL_MS = 15 * 60_000;
export const INSTANCE_CONFIG_ASK_TTL_MS = 24 * 60 * 60_000;
export const ASSISTANT_INSTRUCTIONS_MAX = 4_000;
export const INSTANCE_CONFIG_REASON_MAX = 500;

export const SECRET_FIELD_NAMES: ReadonlySet<string> = new Set([
  "bearerToken",
  "bearer_token",
  "apiKey",
  "api_key",
  "customHeaders",
  "custom_headers",
  "secret",
  "clientSecret",
  "client_secret",
  "password",
  "authorization",
  "Authorization",
  "token",
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
]);

export const SECRET_FIELD_NAMES_LOWER: ReadonlySet<string> = new Set(
  [...SECRET_FIELD_NAMES].map((k) => k.toLowerCase()),
);

/** Canonical section for each supported Tier 1/2 operation. */
export const OPERATION_SECTION: Readonly<Record<string, string>> = {
  [CONFIG_OP.PROFILE_UPDATE]: "profile",
  [CONFIG_OP.NOTIFICATIONS_UPDATE]: "notifications",
  [CONFIG_OP.ASSISTANT_UPDATE]: "assistant",
  [CONFIG_OP.SPACES_CREATE]: "spaces",
  [CONFIG_OP.SPACES_UPDATE]: "spaces",
  [CONFIG_OP.SPACES_SET_MEMBER]: "spaces",
  [CONFIG_OP.SPACES_REMOVE_MEMBER]: "spaces",
  [CONFIG_OP.MEMBERS_INVITE]: "members",
  [CONFIG_OP.MEMBERS_SET_ROLE]: "members",
  [CONFIG_OP.SHARING_UPDATE_SETTINGS]: "sharing",
  [CONFIG_OP.SHARING_UPDATE_LOGIN_DOMAINS]: "sharing",
  [CONFIG_OP.BILLING_UPDATE_AUTO_RELOAD]: "billing",
};

const RequestIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{8,64}$/);

/** The name of an API key header. The key itself is only entered in a browser. */
const HeaderNameSchema = z.string().regex(/^[a-zA-Z][\w-]{0,62}$/);

const HandoffTokenSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{24,128}$/);

/** 1. inspect_instance_config (Tier 0, read-only). */
export const InspectInstanceConfigInputSchema = z.strictObject({
  section: InstanceConfigSectionSchema,
  filter: z.string().trim().max(120).optional(),
});
export type InspectInstanceConfigInput = z.infer<
  typeof InspectInstanceConfigInputSchema
>;

/** 2. manage_connectors (Tier 1/2, strictly zero secrets in schema). */
export const ManageConnectorsInputSchema = z.strictObject({
  action: z.enum([
    "list",
    "start_oauth",
    "stage_custom",
    "toggle",
    "disconnect",
  ]),
  presetId: z.string().trim().min(1).max(80).optional(),
  connectorId: z.string().trim().min(1).max(80).optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\r\n]+$/)
    .optional(),
  serverUrl: z.string().trim().min(1).max(2048).optional(),
  authType: z.enum(["bearer", "header", "none"]).optional(),
  headerName: HeaderNameSchema.optional(),
  writePolicy: ConnectorWritePolicySchema.optional(),
  attachToAssistants: z.array(ConnectorAssistantKeySchema).max(64).optional(),
  assistantKey: ConnectorAssistantKeySchema.optional(),
  enabled: z.boolean().optional(),
  returnTo: z.string().max(2048).optional(),
});
export type ManageConnectorsInput = z.infer<typeof ManageConnectorsInputSchema>;

/** Flat, provider-clean patch object (avoids oneOf/propertyNames/$ref). */
export const InstanceConfigPatchSchema = z.strictObject({
  // profile
  displayName: z.string().trim().min(1).max(80).optional(),
  handle: z
    .string()
    .trim()
    .min(2)
    .max(30)
    .regex(/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/)
    .optional(),
  commentEmail: z.boolean().optional(),
  // notifications
  emailEnabled: z.boolean().optional(),
  pushNeedsYou: z.boolean().optional(),
  // assistant
  model: HostedAiModelSchema.optional(),
  customInstructions: z.string().max(ASSISTANT_INSTRUCTIONS_MAX).optional(),
  // spaces
  name: z.string().trim().min(1).max(80).optional(),
  userId: z.string().trim().min(1).max(80).optional(),
  spaceRole: SpaceRoleSchema.optional(),
  publicLinks: z.boolean().optional(),
  // members
  email: z.string().trim().email().max(254).optional(),
  role: RoleSchema.optional(),
  // sharing
  defaultVisibility: z.enum(["private", "team"]).optional(),
  outsideSharing: z.boolean().optional(),
  allowedDomains: z.array(z.string().trim().min(1).max(253)).max(20).optional(),
  autoJoin: z.boolean().optional(),
  // billing (Offer v2 auto-reload packs: $10 | $24)
  autoReloadEnabled: z.boolean().optional(),
  packUsd: z
    .number()
    .int()
    .min(10)
    .max(24)
    .refine((v): v is 10 | 24 => v === 10 || v === 24, {
      message: "Select a current credit pack ($10 or $24).",
    })
    .optional(),
  thresholdMicroUsd: z.number().int().min(0).max(1_000_000_000).optional(),
  monthlyCapMicroUsd: z
    .number()
    .int()
    .min(10_000_000)
    .max(1_000_000_000)
    .optional(),
});
export type InstanceConfigPatch = z.infer<typeof InstanceConfigPatchSchema>;

/** 3. propose_instance_change (Tier 1/2 governance). */
export const ProposeInstanceChangeInputSchema = z.strictObject({
  section: InstanceConfigChangeSectionSchema.describe(
    "Use the part of the operation before the dot, e.g. profile for profile.update.",
  ),
  operation: z
    .string()
    .trim()
    .min(3)
    .max(80)
    .regex(/^[a-z][a-z0-9_.]*$/)
    .describe(`Choose one of ${Object.keys(OPERATION_SECTION).join(", ")}.`),
  targetId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "Omit for personal settings. Supply the space ID for changes to an existing space or the member ID for members.set_role.",
    ),
  patch: InstanceConfigPatchSchema.describe(
    "Include only requested fields. For profile.update use displayName, handle or commentEmail. For notifications.update use emailEnabled or pushNeedsYou. For assistant.update use model or customInstructions.",
  ),
  reason: z.string().trim().min(1).max(INSTANCE_CONFIG_REASON_MAX),
  requestId: RequestIdSchema.describe(
    "Generate a fresh ID for each proposal. Use 8 to 64 letters, digits, underscores or hyphens. Do not retry an uncertain write.",
  ),
});
export type ProposeInstanceChangeInput = z.infer<
  typeof ProposeInstanceChangeInputSchema
>;

/** Browser-only secret entry completion payload for a staged custom MCP handoff. */
export const ConnectorHandoffCompleteSchema = z.strictObject({
  bearerToken: z
    .string()
    .trim()
    .min(1)
    .max(8192)
    .regex(/^[!-~]+$/)
    .optional(),
  customHeaders: z
    .record(
      HeaderNameSchema,
      z
        .string()
        .max(4096)
        .regex(/^[ -~]*$/),
    )
    .optional(),
  writePolicy: ConnectorWritePolicySchema.optional(),
  attachToAssistants: z.array(ConnectorAssistantKeySchema).max(64).optional(),
});
export type ConnectorHandoffComplete = z.infer<
  typeof ConnectorHandoffCompleteSchema
>;

export const ConnectorHandoffTokenSchema = HandoffTokenSchema;

export const InstanceConfigDiffSchema = z.object({
  section: z.string(),
  operation: z.string(),
  targetId: z.string().nullable(),
  /** What the target is called now (a space, connector or address). */
  targetLabel: z.string().optional(),
  /** The person a membership change is about. */
  subject: z.string().optional(),
  before: z.record(z.string(), z.unknown()),
  after: z.record(z.string(), z.unknown()),
  reason: z.string(),
});
export type InstanceConfigDiff = z.infer<typeof InstanceConfigDiffSchema>;

/** Optional OAuth scope for external /mcp clients making Tier 2 admin proposals. */
export const ADMIN_CONFIG_SCOPE = "admin:config" as const;

/** Safe, non-secret assistant preferences stored per user. */
export const AssistantPrefsSchema = z.object({
  handle: z.string().regex(/^@[A-Za-z0-9_]{2,24}$/),
  model: HostedAiModelSchema,
  customInstructions: z.string().max(ASSISTANT_INSTRUCTIONS_MAX),
  updatedAt: z.string().nullable(),
});
export type AssistantPrefs = z.infer<typeof AssistantPrefsSchema>;
