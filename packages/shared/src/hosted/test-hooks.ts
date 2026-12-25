// /__test/* hooks (P2 Task 14): types only, no handler lives in shared.
// Mounted only when TEST_HOOKS_ALLOWED (build time) AND TEST_HOOKS=1 with a
// 32+ char TEST_HOOK_KEY (runtime). Everything else, a wrong key included, is
// the standard 404. Hosted prod builds must leave TEST_HOOKS_ALLOWED false.
import { z } from "zod";
import { MCP_PATH, MEMORY_MCP_PATH } from "../routes.js";
import { RoleSchema } from "../schemas.js";

declare const __OA_TEST_HOOKS_ALLOWED__: boolean | undefined;
/**
 * Build-time guard. False unless the bundler defines
 * `__OA_TEST_HOOKS_ALLOWED__` as true (wrangler `define`, test and staging
 * configs only). The release template defines it as false explicitly, so the
 * hooks can't be enabled by an env var alone. The release check is
 * behavioural: the release bundle with TEST_HOOKS=1 and a valid key answers
 * 404 on every hook path.
 */
export const TEST_HOOKS_ALLOWED: boolean =
  typeof __OA_TEST_HOOKS_ALLOWED__ !== "undefined" &&
  __OA_TEST_HOOKS_ALLOWED__ === true;

export const TEST_HOOKS = {
  session: "/__test/session",
  otpLatest: "/__test/otp/latest",
  commentEmailLatest: "/__test/comment-email/latest",
  oauthClient: "/__test/oauth-client",
  audit: "/__test/audit",
  codeCapsReset: "/__test/code-caps/reset",
  directoryGroups: "/__test/directory-groups",
  directoryHeld: "/__test/directory-held",
  peoplePurge: "/__test/people-purge",
  librarySearchBench: "/__test/library-search-bench",
  libraryIndex: "/__test/library-index",
} as const;

/**
 * Why a hook refused, AFTER the key verified: the 404 body's
 * error.details.reason. Refusals before the key (hooks off, rate limit,
 * wrong key) stay the uniform 404 with no reason.
 */
export const TEST_HOOK_REFUSALS = [
  /** Not a POST, or not a known hook path. */
  "bad_route",
  /** The body failed its schema, or a bad email or spaces list. */
  "bad_input",
  /** A granted space is unprefixed, personal, deleted, or has a member outside TEST_DOMAIN. */
  "spaces_blocked",
  /** The user can't be acted on (owner, outside TEST_DOMAIN, another role, suspended). */
  "user_refused",
  /** A grant row didn't write (the space changed after the check). */
  "grant_refused",
  /** otp/latest: no code to read for that address (details.outcome says why). */
  "no_code",
  /** comment-email/latest: no comment email recorded for that address. */
  "no_email",
] as const;
export type TestHookRefusal = (typeof TEST_HOOK_REFUSALS)[number];

/**
 * otp/latest's no_code 404 (after the key) carries error.details.outcome: the
 * last code-send outcome recorded for that TEST_DOMAIN address. Only "pending"
 * means "not yet, ask again"; every other value is final for that request.
 */
export const TEST_OTP_OUTCOMES = [
  /** Requested; the send hasn't finished. */
  "pending",
  /** Sent (the 200 carries the code; never in a no_code 404). */
  "sent",
  /** The sent code was redeemed. */
  "used",
  /** The sent code is past its TTL. */
  "expired",
  /** Nothing recorded for that address. */
  "none",
  // deliverCode's own outcomes (its code_send log), plus "error" (it threw).
  "email_off",
  "ineligible",
  "pool_full",
  "capped",
  "resend_wait",
  "send_failed",
  "error",
] as const;
export type TestOtpOutcome = (typeof TEST_OTP_OUTCOMES)[number];

/** POST TEST_HOOKS.session -> TestSessionResult (a real __Host-oa_session value, p: "test"). */
export const TestSessionInputSchema = z.strictObject({
  email: z.email(),
  role: RoleSchema,
  /** Space roles to grant (manual rows), keyed by space id. */
  spaces: z
    .array(
      z.strictObject({
        spaceId: z.string(),
        role: z.enum(["viewer", "editor", "manager"]),
      }),
    )
    .optional(),
});
export type TestSessionInput = z.infer<typeof TestSessionInputSchema>;
export const TestSessionResultSchema = z.object({ cookie: z.string() });
export type TestSessionResult = z.infer<typeof TestSessionResultSchema>;

/** POST TEST_HOOKS.otpLatest -> OtpLatestResult, or 404 when none. */
export const OtpLatestInputSchema = z.strictObject({
  email: z.string(),
  /**
   * Hold the request up to this many ms while the send is still `pending`,
   * answering as soon as its outcome is final (an event from the install, not
   * a poll). Capped by the server; absent or 0 answers at once.
   */
  wait: z.number().int().min(0).max(60_000).optional(),
});
export type OtpLatestInput = z.infer<typeof OtpLatestInputSchema>;
export const OtpLatestResultSchema = z.object({ code: z.string() });
export type OtpLatestResult = z.infer<typeof OtpLatestResultSchema>;

/** POST TEST_HOOKS.commentEmailLatest -> TestCommentEmailLatestResult, or 404 when none. */
export const TestCommentEmailLatestInputSchema = z.strictObject({
  email: z.string(),
});
export type TestCommentEmailLatestInput = z.infer<
  typeof TestCommentEmailLatestInputSchema
>;
export const TestCommentEmailLatestResultSchema = z.object({
  email: z.string(),
  reason: z.enum(["ask", "mention", "reply", "thread"]),
  artifactId: z.string(),
  threadId: z.string(),
  at: z.number(),
});
export type TestCommentEmailLatestResult = z.infer<
  typeof TestCommentEmailLatestResultSchema
>;

/**
 * POST TEST_HOOKS.oauthClient with no body, `{}` or `{ resource }` -> a real
 * MCP OAuth grant for a member. `resource` names the endpoint the token is
 * for: "/mcp" (the default) or "/memory/mcp". Any other key or value is
 * refused as bad_input.
 */
export const OAuthClientHookInputSchema = z.strictObject({
  resource: z.enum([MCP_PATH, MEMORY_MCP_PATH]).optional(),
});
export type OAuthClientHookInput = z.infer<typeof OAuthClientHookInputSchema>;

export const OAuthClientHookResultSchema = z.object({
  clientId: z.string(),
  accessToken: z.string(),
});
export type OAuthClientHookResult = z.infer<typeof OAuthClientHookResultSchema>;

/**
 * POST TEST_HOOKS.codeCapsReset with exactly `{}`: deletes the CALLER's own
 * per-IP code buckets (code:ip and code:fail for its IP), nothing else.
 */
export const TestCodeCapsResetInputSchema = z.strictObject({});
export type TestCodeCapsResetInput = z.infer<
  typeof TestCodeCapsResetInputSchema
>;
export const TestCodeCapsResetResultSchema = z.object({
  reset: z.number().int().nonnegative(),
});
export type TestCodeCapsResetResult = z.infer<
  typeof TestCodeCapsResetResultSchema
>;

/** A whole run token with its delimiter, or the age-restricted sweep. */
export const TEST_PURGE_PREFIX = /^t19-(?:[a-z0-9]{1,36}-)?$/;
export const TEST_PURGE_AGE_MS = 2 * 60 * 60_000;
/** Accept older callers' limits, but bound their work too. */
export const TEST_PURGE_MAX = 25;
export const TEST_PURGE_BATCH = 2;
/**
 * POST TEST_HOOKS.peoplePurge (#2680): oldest first under TEST_DOMAIN,
 * strictly before `before` (ms), never the owner. The run prefix matches
 * TEST_RUN_HEADER. Only the sweep uses bare t19-, with a two-hour floor.
 * Zero reads progress without erasing. Resume with the same prefix and
 * cutoff. The oldest unfinished person stays first until fully erased.
 */
export const TestPeoplePurgeInputSchema = z.strictObject({
  prefix: z.string().regex(TEST_PURGE_PREFIX),
  before: z.number().int().nonnegative(),
  limit: z.number().int().min(0).max(TEST_PURGE_MAX),
});
export type TestPeoplePurgeInput = z.infer<typeof TestPeoplePurgeInputSchema>;
export const TestPeoplePurgeResultSchema = z.object({
  erased: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  left: z.number().int().nonnegative(),
  /** Progress within the first remaining person, without identifying them. */
  cursor: z
    .object({
      artifacts: z.number().int().nonnegative(),
      removed: z.boolean(),
    })
    .nullable(),
});
export type TestPeoplePurgeResult = z.infer<typeof TestPeoplePurgeResultSchema>;

/** Hook group ids: the hook spaces' `test-` rule (checked again in SQL). */
export const TEST_GROUP_ID = /^test-[A-Za-z0-9_-]{1,59}$/;
/** Most groups one TEST_HOOKS.directoryGroups call seeds. */
export const TEST_DIRECTORY_GROUPS_MAX = 20;
/**
 * POST TEST_HOOKS.directoryGroups: upserts directory_groups rows (id and
 * email) for `test-` ids with emails under TEST_DOMAIN only, so a space
 * mapping can name a group on an install with no directory binding. Never
 * touches any other row.
 */
export const TestDirectoryGroupsInputSchema = z.strictObject({
  groups: z
    .array(
      z.strictObject({
        groupId: z.string().regex(TEST_GROUP_ID),
        email: z.email(),
      }),
    )
    .min(1)
    .max(TEST_DIRECTORY_GROUPS_MAX),
});
export type TestDirectoryGroupsInput = z.infer<
  typeof TestDirectoryGroupsInputSchema
>;
export const TestDirectoryGroupsResultSchema = z.object({
  seeded: z.number().int().nonnegative(),
});
export type TestDirectoryGroupsResult = z.infer<
  typeof TestDirectoryGroupsResultSchema
>;

/**
 * POST TEST_HOOKS.directoryHeld (#1078): `held: true` puts a held sweep
 * (kind 'sweep', one removal waiting) on a suite group: a `test-` id whose
 * directory_groups row (TEST_HOOKS.directoryGroups) carries exactly this
 * TEST_DOMAIN email. `held: false` takes it off again (a snooze of it ends,
 * audited "released", as for a real release). Written where real sync keeps
 * holds (the DirectorySync DO and the D1 health row), so the owner's snooze
 * routes act on it unchanged. Never touches any other group's hold.
 */
export const TestDirectoryHeldInputSchema = z.strictObject({
  groupId: z.string().regex(TEST_GROUP_ID),
  email: z.email(),
  held: z.boolean(),
});
export type TestDirectoryHeldInput = z.infer<
  typeof TestDirectoryHeldInputSchema
>;
/** `held`: whether the group is held now. */
export const TestDirectoryHeldResultSchema = z.object({ held: z.boolean() });
export type TestDirectoryHeldResult = z.infer<
  typeof TestDirectoryHeldResultSchema
>;

/** Most rows POST TEST_HOOKS.audit returns. */
export const TEST_AUDIT_LIMIT = 200;

/**
 * A suite names its own hook calls with this header (a TEST_RUN_TAG value). The
 * audit row of a call whose key verified carries the tag. An unfiltered
 * POST TEST_HOOKS.audit leaves tagged rows out, so one suite's many calls never
 * push another suite's rows past TEST_AUDIT_LIMIT; `run` reads that suite's own.
 */
export const TEST_RUN_HEADER = "x-oa-test-run";
export const TEST_RUN_TAG = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * POST TEST_HOOKS.audit: `since` is ms since the epoch (rows with at >= since).
 * Without `run`: the rows no suite tagged. With `run`: only that tag's rows.
 */
export const TestAuditInputSchema = z.strictObject({
  since: z.number().int().nonnegative(),
  run: z.string().regex(TEST_RUN_TAG).optional(),
});
export type TestAuditInput = z.infer<typeof TestAuditInputSchema>;
/** One `test_hook.*` audit row. Never any other event. */
export const TestAuditEventSchema = z.object({
  action: z.string().startsWith("test_hook."),
  at: z.number(),
  actorId: z.string().nullable(),
  targetId: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()),
});
export type TestAuditEvent = z.infer<typeof TestAuditEventSchema>;
/** Newest first, at most TEST_AUDIT_LIMIT. */
export const TestAuditResultSchema = z.object({
  events: z.array(TestAuditEventSchema),
});
export type TestAuditResult = z.infer<typeof TestAuditResultSchema>;

/**
 * POST TEST_HOOKS.librarySearchBench (#5705 / #5706): staging-only single-path
 * runner for the 4-path semantic Library search comparison. Requires
 * TEST_HOOKS_ALLOWED (build time), TEST_HOOKS=1, valid key, TEST_DOMAIN user,
 * and search.semantic_library enabled. Dropped from release builds.
 */
export const TestLibrarySearchBenchPathSchema = z.enum([
  "current_shared",
  "current_local",
  "bge_small_shared",
  "bge_small_local",
]);
export const TestLibrarySearchBenchMatrixSchema = z.strictObject({
  generation: z.string().min(1).max(120),
  dimensions: z.number().int().min(1).max(1024),
  rows: z
    .array(
      z.strictObject({
        vectorId: z.string().min(1).max(128),
        artifactId: z.string().min(1).max(64),
        values: z.array(z.number().finite()).min(1).max(1024),
      }),
    )
    .max(1000),
});
export const TestLibrarySearchBenchInputSchema = z.strictObject({
  email: z.email(),
  pathId: TestLibrarySearchBenchPathSchema,
  q: z.string().min(1).max(400),
  limit: z.number().int().min(1).max(100).optional(),
  spaceId: z.string().optional(),
  mode: z.enum(["live", "lookup_only"]).optional(),
  precomputedQueryVector: z.array(z.number().finite()).max(1024).optional(),
  minScoreOverride: z.number().finite().min(-1).max(1).nullable().optional(),
  matrix: TestLibrarySearchBenchMatrixSchema.optional(),
  bgeSmallVectorToArtifact: z.record(z.string(), z.string()).optional(),
});
export type TestLibrarySearchBenchInput = z.infer<
  typeof TestLibrarySearchBenchInputSchema
>;

export const TEST_LIBRARY_INDEX_DEFAULT_TICKS = 10;
export const TEST_LIBRARY_INDEX_MAX_TICKS = 20;

/**
 * POST TEST_HOOKS.libraryIndex (#5706): staging-only bounded indexer for
 * semantic Library search benchmarks. Runs production `indexLibrary(env)`
 * until drained or `maxTicks` is reached. Clamped to 1..20 (default 10).
 * Requires TEST_HOOKS_ALLOWED (build time), TEST_HOOKS=1, valid key, and
 * search.semantic_library enabled. Dropped from release builds.
 */
export const TestLibraryIndexInputSchema = z.strictObject({
  maxTicks: z.number().int().optional(),
});
export type TestLibraryIndexInput = z.infer<typeof TestLibraryIndexInputSchema>;
export const TestLibraryIndexResultSchema = z.object({
  ok: z.literal(true),
  ticks: z.number().int().nonnegative(),
  indexed: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});
export type TestLibraryIndexResult = z.infer<
  typeof TestLibraryIndexResultSchema
>;

/**
 * GET /healthz. testHooks: true only on staging installs (hooks mounted);
 * false in tests and on every release install. Prod is built separately (the
 * staging bundle is never promoted) and the release asserts testHooks: false.
 */
export const HealthzSchema = z.object({
  ok: z.literal(true),
  plan: z.enum(["free", "paid"]),
  version: z.string(),
  /** Hosted M1; optional so older servers parse. */
  testHooks: z.boolean().optional(),
  /**
   * Hosted installs only: the trimmed INSTALL_ID. Opaque, non-secret, and
   * proof of routing only - never an authorization signal.
   */
  installId: z.string().optional(),
  /**
   * How list_user_decisions answers a q search: "hybrid" when meaning matching
   * is available, "keyword" when only keywords are. Optional so older servers
   * parse.
   */
  recall: z.enum(["hybrid", "keyword"]).optional(),
});
export type Healthz = z.infer<typeof HealthzSchema>;
