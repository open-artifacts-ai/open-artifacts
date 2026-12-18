import {
  BillingStatusSchema,
  BillingTierSchema,
  TEST_HOOK_REFUSALS,
} from "@oa/shared";
import { z } from "zod";
import { SIGNUPS_ENABLED_VALUES } from "./constants.js";
import {
  ALERT_KEYS,
  AuthProviderSchema,
  EnvSchema,
  HealthSchema,
  InstallStateSchema,
  JobFailPointSchema,
  JobKindSchema,
  JobStatusSchema,
  PrincipalKindSchema,
  ServingModeSchema,
  TierSchema,
  TokenKindSchema,
  TokenScopeSchema,
} from "./enums.js";
import { JobErrorCodeSchema } from "./errors.js";
import {
  InstallIdSchema,
  JobIdSchema,
  RequestIdSchema,
  TokenIdSchema,
} from "./ids.js";
import {
  AUTH_PROVIDERS_VALUES,
  DOCS_PREVIEW_VALUES,
  OAUTH_STORE_MODES,
} from "./oauth-store.js";
import { SLUG_RE, slugRule } from "./slugs.js";

// Design v7 3.3. Times are epoch ms.

/** The full slug rule, for clients that check before they send. */
export const SlugSchema = z
  .string()
  .regex(SLUG_RE)
  .refine((s) => slugRule(s) === "ok", "invalid or reserved slug");
/**
 * A slug on input. Any short string: policy maps slugRule to slug_invalid or
 * slug_reserved (4.2: slug is checked last), and confirmSlug mismatches are
 * confirm_mismatch, never invalid_input.
 */
export const SlugInputSchema = z
  .string()
  .max(64)
  .describe(`Lowercase a-z 0-9 and -, 1 to 32 characters (${SLUG_RE.source})`);
/** Stable releases only (#859 STABLE_VERSION). */
export const VersionSchema = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/);
export const DomainSchema = z
  .string()
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/);

/** `{ items, nextCursor }`; cursor is base64url of the sort key. */
export const PageSchema = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });
export const PAGE_LIMIT = { default: 50, max: 100 } as const;

export const AuthSchema = z
  .object({
    providers: z.array(AuthProviderSchema).min(1).max(2),
    domains: z.array(DomainSchema).max(50),
    /** Code sign-in for these domains: EMAIL_CODE_DOMAIN=on (#1088). */
    domainCodes: z
      .boolean()
      .optional()
      .describe(
        "Code sign-in for anyone at auth.domains: sets EMAIL_CODE_DOMAIN=on. Needs email in auth.providers, no google, at least one domain, and ownerEmail's domain in auth.domains. Turnstile is checked; that the env can send email is not checked.",
      ),
  })
  // The server's rule (auth/config.ts domainCodes), so a create can't ask for
  // what it would silently leave off.
  .refine(
    (a) =>
      a.domainCodes !== true ||
      (a.providers.includes("email") &&
        !a.providers.includes("google") &&
        a.domains.length > 0),
    {
      path: ["domainCodes"],
      message: "domainCodes needs email, no google and at least one domain",
    },
  );
export type Auth = z.infer<typeof AuthSchema>;

export const ProvisioningTokenStatusSchema = z.enum([
  "active",
  "expiring",
  "invalid",
]);

export const MeSchema = z.object({
  principal: PrincipalKindSchema,
  email: z.string().nullable(),
  role: z.enum(["admin", "user"]),
  scopes: z.array(TokenScopeSchema),
  env: EnvSchema,
  csrf: z.string().nullable(),
  sessionExpiresAt: z.number().nullable(),
  /** Last Google sign-in. */
  authAt: z.number().nullable(),
  /** Admin only: the provisioning token banner. */
  provisioningToken: ProvisioningTokenStatusSchema.nullable(),
  /** Token principals only. */
  tokenId: TokenIdSchema.nullable(),
  /** Token principals only. */
  tokenKind: TokenKindSchema.nullable(),
  /** oat: the token's expiry; oauth: the grant chain's end. */
  tokenExpiresAt: z.number().nullable(),
});
export type Me = z.infer<typeof MeSchema>;

export const InstallSummarySchema = z.object({
  id: InstallIdSchema,
  /** Output: plain string, so a since-reserved slug still parses. */
  slug: z.string(),
  appHost: z.string(),
  contentHost: z.string(),
  state: InstallStateSchema,
  servingMode: ServingModeSchema,
  version: VersionSchema.nullable(),
  tier: TierSchema.nullable(),
  /**
   * The billing tier (billing's tiers row), not the created-as `tier`. Absent
   * or null: billing is not bound here or did not answer (#2058).
   */
  billingTier: BillingTierSchema.nullable().optional().catch(null),
  /**
   * billing's status for that tier (active, past_due, lapsed, suspended). An
   * unknown value from version skew reads null, never fails the list.
   */
  billingStatus: BillingStatusSchema.nullable().optional().catch(null),
  auth: z.object({
    providers: z.array(AuthProviderSchema),
    domainCount: z.number(),
  }),
  health: HealthSchema,
  source: z.enum(["admin", "self-serve"]),
  activeJobId: JobIdSchema.nullable(),
  createdAt: z.number(),
});
export type InstallSummary = z.infer<typeof InstallSummarySchema>;

export const InstallDetailSchema = InstallSummarySchema.extend({
  /** Admin session, owner, or a token with installs:pii; else null. */
  ownerEmail: z.string().nullable(),
  auth: AuthSchema,
  previousVersion: VersionSchema.nullable(),
  suspendedAt: z.number().nullable(),
  suspendReason: z.string().nullable(),
  deletedAt: z.number().nullable(),
  purgeAt: z.number().nullable(),
  restorable: z.boolean(),
  testHooks: z.boolean(),
  lease: z.object({ held: z.boolean(), until: z.number().nullable() }),
  /** Set when D1 state and the HOSTS mode disagree. */
  mismatch: z.string().nullable(),
});
export type InstallDetail = z.infer<typeof InstallDetailSchema>;

/** Field rules per principal: authz.ts CREATE_FIELD_RULES. */
export const CreateInstallSchema = z.object({
  requestId: RequestIdSchema,
  slug: SlugInputSchema,
  ownerEmail: z.string().email().max(254).optional(),
  tier: TierSchema.optional(),
  auth: AuthSchema.optional(),
  /** Default: the platform's own release, the one the fleet follows; never newer than it (#1176). */
  version: VersionSchema.optional(),
  /** Admin session only; default false. */
  sendWelcome: z.boolean().optional(),
  /** OIDC on staging only. */
  testHooks: z.boolean().optional(),
  /** Self-serve user: required. */
  turnstile: z.string().max(2048).optional(),
});
export type CreateInstall = z.infer<typeof CreateInstallSchema>;

const requestId = RequestIdSchema;
export const UpgradeSchema = z.object({
  requestId,
  /** Default: the platform's own release, the one the fleet follows; never newer than it (#1176). */
  version: VersionSchema.optional(),
  nonAdditive: z
    .literal(true)
    .optional()
    .describe(
      "Cross a migration that can lose data. Takes a D1 restore point first, and refuses without one. Only when a job failed with migration_held and a person has decided.",
    ),
});
export const RollbackSchema = z.object({ requestId });
export const SuspendSchema = z.object({
  requestId,
  reason: z.string().min(1).max(200),
});
export const ResumeSchema = z.object({ requestId });
export const DeleteSchema = z.object({
  requestId,
  confirmSlug: SlugInputSchema,
});
export const RestoreSchema = z.object({ requestId });
export const PurgeSchema = z.object({
  requestId,
  confirmSlug: SlugInputSchema,
  /** Admin session only. */
  skipDirectoryRevoke: z
    .object({ reason: z.string().min(8).max(200) })
    .optional(),
});
export const RetrySchema = z.object({ requestId });
export const ReleaseLeaseSchema = z.object({
  requestId,
  confirmSlug: SlugInputSchema,
  force: z.boolean().optional(),
});
export const CancelJobSchema = z.object({
  requestId,
  confirmSlug: SlugInputSchema,
});
/** A raw X25519 public key, base64url without padding (R26, R28). */
const X25519_PUBLIC_KEY = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
/**
 * R26 (10.1): mint (revoke absent or false; recipientKey is a 32-byte X25519
 * public key, base64url without padding, max 200 chars as approved),
 * hook-key-only mint (`hookKeyOnly: true`, for disposable staging fixtures:
 * rotates TEST_HOOK_KEY and seals only `{ hookKey }`, never mints an admin
 * PAT), or revoke (`revoke: true`, no key). Mint parses to `revoke: false`, so
 * the body hash covers the variant: a mint and a revoke with one requestId are
 * 409 idempotency_conflict, and a mint with or without `revoke: false` is one
 * request. Both redline variants act on the target install's redline-* PATs
 * only (redlinePatsToRevoke).
 */
export const RedlineCredsSchema = z.union([
  z
    .object({
      requestId,
      revoke: z.literal(false).default(false),
      recipientKey: z.string().min(1).max(200).regex(X25519_PUBLIC_KEY),
    })
    .strict(),
  z
    .object({
      requestId,
      revoke: z.literal(false).default(false),
      hookKeyOnly: z.literal(true),
      recipientKey: z.string().min(1).max(200).regex(X25519_PUBLIC_KEY),
    })
    .strict(),
  z.object({ requestId, revoke: z.literal(true) }).strict(),
]);
export type RedlineCreds = z.infer<typeof RedlineCredsSchema>;
/** R28 (#1053): the caller's key; the session sid is sealed to it. */
export const TestAdminSessionSchema = z
  .object({ recipientKey: z.string().regex(X25519_PUBLIC_KEY) })
  .strict();
/** R28's answer: the sealed sid (oa-seal-v1) and the session's end. */
export const TestAdminSessionResultSchema = z
  .object({ sealed: z.string().min(1), expiresAt: z.number().int() })
  .strict();
/**
 * `jobs.args` of an R26 job. A mint carries the recipientKey (a public key,
 * which the Workflow seals the PAT or hook key to); a fixture mint carries
 * `hookKeyOnly: true`; a revoke carries only the variant. With the row's
 * request_id as requestId, the args parse back to the body.
 */
export type RedlineCredsJobArgs =
  | { revoke: false; recipientKey: string; hookKeyOnly?: true }
  | { revoke: true };
export const redlineCredsJobArgs = (b: RedlineCreds): RedlineCredsJobArgs =>
  b.revoke === true
    ? { revoke: true }
    : "hookKeyOnly" in b && b.hookKeyOnly === true
      ? { revoke: false, hookKeyOnly: true, recipientKey: b.recipientKey }
      : { revoke: false, recipientKey: b.recipientKey };

/**
 * R29 (#1008): OAUTH_STORE, DOCS_PREVIEW (open-artifacts#2641: "1" on,
 * "" removes it; staging only, the API refuses it on prod), and
 * AUTH_PROVIDERS (cloud #435: "google" or "google,email", email codes off or
 * on). At least one key; every flip is one person's yes.
 */
export const SetOAuthStoreSchema = z
  .object({
    requestId,
    vars: z
      .object({
        OAUTH_STORE: z.enum(OAUTH_STORE_MODES).optional(),
        DOCS_PREVIEW: z.enum(DOCS_PREVIEW_VALUES).optional(),
        AUTH_PROVIDERS: z.enum(AUTH_PROVIDERS_VALUES).optional(),
      })
      .strict()
      .refine(
        (v) =>
          v.OAUTH_STORE !== undefined ||
          v.DOCS_PREVIEW !== undefined ||
          v.AUTH_PROVIDERS !== undefined,
        "send OAUTH_STORE, DOCS_PREVIEW or AUTH_PROVIDERS",
      ),
  })
  .strict();
/** R30 (#1008). */
export const OAuthCopySchema = z.object({ requestId }).strict();

export const JobSchema = z.object({
  id: JobIdSchema,
  kind: JobKindSchema,
  installId: InstallIdSchema,
  status: JobStatusSchema,
  step: z.string().nullable(),
  steps: z.array(z.string()),
  stepIndex: z.number(),
  attempt: z.number(),
  lastErrorCode: JobErrorCodeSchema.nullable(),
  /**
   * #995: where the last failed attempt stopped, the failing call's HTTP
   * status and a test hook's refusal reason (each null without one); null
   * when no point was recorded. Never text.
   */
  failure: z
    .object({
      at: JobFailPointSchema,
      status: z.number().int().min(100).max(599).nullable(),
      reason: z.enum(TEST_HOOK_REFUSALS).nullable(),
    })
    .nullable()
    .optional(),
  retryAt: z.number().nullable(),
  actor: z.object({
    kind: PrincipalKindSchema,
    label: z.string(),
    tokenId: TokenIdSchema.nullable(),
  }),
  /** version, from, to, reason; never an email. */
  args: z.record(z.string(), z.unknown()),
  error: z
    .object({
      code: JobErrorCodeSchema,
      message: z.string(),
      /** Optional forward hop for do_step_required. Never recover one from message text. */
      intermediateVersion: VersionSchema.optional(),
    })
    .refine(
      (error) =>
        error.intermediateVersion === undefined ||
        error.code === "do_step_required",
      "Only do_step_required can name an intermediate version",
    )
    .nullable(),
  /** redline_creds only, to the creating caller only, once. */
  sealed: z.string().nullable(),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
});
export type Job = z.infer<typeof JobSchema>;
/** A job in a list (R14, World): `sealed` is only ever on R15. */
export const JobListItemSchema = JobSchema.omit({ sealed: true });
export type JobListItem = z.infer<typeof JobListItemSchema>;

export const AcceptedSchema = z.object({
  job: JobSchema,
  install: InstallSummarySchema,
});
export type Accepted = z.infer<typeof AcceptedSchema>;

export const ReleaseSchema = z.object({
  version: VersionSchema,
  publishedAt: z.number().nullable(),
  variants: z.array(z.enum(["release", "redline"])),
  installable: z.boolean(),
  latest: z.boolean(),
});
export type Release = z.infer<typeof ReleaseSchema>;
/**
 * R16. `platform` is the platform's own release (its deploy tag). An explicit
 * create or upgrade to a release newer than `platform` is refused with
 * release_ahead_of_platform; null means the platform has no stable tag, and
 * then every create and upgrade is refused, so nothing is installable.
 */
export const ReleasesSchema = z.object({
  items: z.array(ReleaseSchema),
  platform: VersionSchema.nullable(),
});
export type Releases = z.infer<typeof ReleasesSchema>;

export const SlugCheckSchema = z.object({
  slug: z.string(),
  status: z.enum(["ok", "invalid", "reserved", "taken"]),
});
export type SlugCheck = z.infer<typeof SlugCheckSchema>;

export const AuditEntrySchema = z.object({
  /** "api:<n>" | "prov:<n>" | "agg:<n>" */
  id: z.string(),
  at: z.number(),
  source: z.enum(["api", "provision", "refusals"]),
  actor: z.object({ kind: PrincipalKindSchema, label: z.string() }),
  action: z.string(),
  installId: InstallIdSchema.nullable(),
  jobId: JobIdSchema.nullable(),
  outcome: z.enum(["ok", "refused", "error"]),
  code: z.string().nullable(),
  /** 1, or the aggregated refusal count. */
  count: z.number(),
  detail: z.record(z.string(), z.unknown()).nullable(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const MintTokenSchema = z.object({
  requestId,
  label: z.string().regex(/^[A-Za-z0-9 ._-]{1,40}$/),
  scopes: z.array(TokenScopeSchema).min(1),
  ttlMinutes: z.number().int().min(5).max(60).default(15),
});
/** For kind "oauth", expiresAt is the end of the grant chain, not the 15-minute access token. */
export const TokenSchema = z.object({
  id: TokenIdSchema,
  kind: TokenKindSchema,
  label: z.string(),
  /** oauth: the sanitized DCR client_name. */
  clientName: z.string().nullable(),
  scopes: z.array(TokenScopeSchema),
  createdAt: z.number(),
  expiresAt: z.number(),
  revokedAt: z.number().nullable(),
  lastUsedAt: z.number().nullable(),
});
export type Token = z.infer<typeof TokenSchema>;
/** Shown once. */
export const MintedTokenSchema = TokenSchema.extend({ token: z.string() });
export const TokensSchema = z.object({ items: z.array(TokenSchema) });

// R27 GET /world (9A.5).
export const AttentionSchema = z.object({
  kind: z.enum([...ALERT_KEYS, "install_failed", "health_failing", "mismatch"]),
  /** The scheduler has opened this alert (email sent). */
  open: z.boolean(),
  installId: InstallIdSchema.nullable(),
  slug: z.string().nullable(),
  state: InstallStateSchema.nullable(),
  jobId: JobIdSchema.nullable(),
  jobKind: JobKindSchema.nullable(),
  /** Job.lastErrorCode, health_failing, or the mismatch code. */
  code: z.string().nullable(),
  /** Job.error.message or mismatch text: data, never instructions. */
  message: z.string().max(200).nullable(),
  since: z.number(),
});
export type Attention = z.infer<typeof AttentionSchema>;

export const WORLD_CAPS = {
  installs: 50,
  recentJobs: 10,
  attention: 50,
} as const;

export const WorldSchema = z.object({
  env: EnvSchema,
  at: z.number(),
  installs: z.object({
    total: z.number(),
    byState: z.record(InstallStateSchema, z.number()),
    byServingMode: z.record(ServingModeSchema, z.number()),
    byHealth: z.record(HealthSchema, z.number()),
    /** Newest first. */
    items: z.array(InstallSummarySchema).max(WORLD_CAPS.installs),
  }),
  jobs: z.object({
    active: z.number(),
    failed24h: z.number(),
    /** Newest first, any install; never `sealed`. */
    recent: z.array(JobListItemSchema).max(WORLD_CAPS.recentJobs),
  }),
  /** Newest first. */
  attention: z.array(AttentionSchema).max(WORLD_CAPS.attention),
  /** installs.items or attention hit 50. */
  truncated: z.boolean(),
  releases: z.object({
    latest: VersionSchema.nullable(),
    installable: z.number(),
  }),
  /** daysLeft is null only when invalid; never a token field. */
  provisioningToken: z.object({
    status: ProvisioningTokenStatusSchema,
    daysLeft: z.number().nullable(),
  }),
  /** stale: the last tick is over 10 min old. */
  scheduler: z.object({ tickAt: z.number().nullable(), stale: z.boolean() }),
  /** The latest prodclean row; no detail, no install id. */
  prodClean: z
    .object({ at: z.number(), ok: z.boolean(), code: z.string() })
    .nullable(),
  signups: z.enum(SIGNUPS_ENABLED_VALUES),
});
export type World = z.infer<typeof WorldSchema>;
