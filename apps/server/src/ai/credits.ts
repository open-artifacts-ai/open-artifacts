// Hosted Built-in Agents credit ledger, per-plan monthly allowances, atomic
// turn reservations/settlement, and burst rate limits (#5212).
//
// Invariants:
// - All monetary figures are exact integer micro-USD ($1.00 = 1_000_000).
//   Never floating-point money.
// - Monthly included allowances are non-rollover per UTC calendar month
//   (YYYY-MM) and are consumed BEFORE prepaid rollover credits.
// - Monthly period resets NEVER clobber prepaid rollover balances.
// - Pre-flight reservations enforce balance + per-user/per-workspace burst &
//   concurrency limits in a single atomic SQLite INSERT ... SELECT ... WHERE
//   statement so concurrent turns can never race-drain balance below zero.
// - Settlement runs in one atomic D1 batch transaction, consuming included
//   allowance first then prepaid balance, clamping balances >= 0, releasing
//   the reservation, and appending an immutable ledger row idempotently.
// - Self-hosted installs (HOSTED !== "1") bypass metering completely (unmetered).
import {
  AI_CREDIT_AUTO_RELOAD_DEFAULTS,
  AI_CREDIT_PACKS,
  AI_MODEL_CREDIT_WEIGHTS,
  type AiConfirmedTopupPackUsd,
  type AiCreditLedgerKind,
  type AiCreditsAutoReloadPatch,
  type AiCreditsAutoReloadView,
  type AiCreditsLedgerEntry,
  type AiCreditsView,
  type BillingStatus,
  type BillingTier,
  BillingTierSchema,
  expectedCreditMicroUsdForPackUsd,
  getAiCreditPack,
  HOSTED_AI_DEFAULT_MODEL,
  type HostedAiCreditsExhaustedDetails,
  isAiCreditPackUsd,
  MICRO_USD_PER_AI_CREDIT,
  MICRO_USD_PER_USD,
  microUsdToCredits,
  newId,
  type PlanReason,
} from "@oa/shared";
import {
  billingActive,
  billingOn,
  CHECK_KEY,
  effectivePlan,
  PLAN_KEY,
  PlanCheckSchema,
  type PlanLock,
  parseStored,
  planError,
  readPlan,
  TierAnswerSchema,
} from "../billing/plan.js";
import { memberCount } from "../billing/seats.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  CONTINUATION_LIMIT,
  ContinuationLimit,
  type LimitReason,
  MEMBER_DEBIT,
  MEMBER_RESERVATION,
  MEMBER_SETTLEMENT,
  memberCreditsEnabled,
  RECONCILE_PREPAID,
} from "./member-credits.js";
import { models } from "./models.js";
import { accountTurn, type TurnAccount } from "./turn-accounting.js";

/** Default workspace-level credit scope identifier. */
export const DEFAULT_CREDIT_SCOPE = "workspace" as const;

/** Active model tariff version identifier stored on every usage ledger row. */
export const HOSTED_AI_TARIFF_VERSION = "2026-12-19-v1" as const;

/**
 * Per-model token pricing in exact integer micro-USD per 1,000,000 tokens.
 * Extensible for Phase 2 frontier models without schema changes.
 */
export interface ModelTariff {
  readonly model: string;
  readonly tariffVersion: string;
  /** Micro-USD per 1,000,000 uncached input tokens. */
  readonly inputMicroUsdPerMillion: number;
  /** Micro-USD per 1,000,000 cached input tokens. */
  readonly cachedInputMicroUsdPerMillion: number;
  /** Micro-USD per 1,000,000 output tokens. */
  readonly outputMicroUsdPerMillion: number;
  /** Default pre-flight reservation estimate in micro-USD. */
  readonly defaultReserveMicroUsd: number;
}

/**
 * Versioned model tariff table.
 * Phase 1: `@cf/deepseek-ai/deepseek-v4.1-flash-1214`:
 * - Input:        $0.30 / 1M tokens  =   300_000 micro-USD / 1M
 * - Cached input: $0.006 / 1M tokens =     6_000 micro-USD / 1M
 * - Output:       $1.20 / 1M tokens  = 1_200_000 micro-USD / 1M
 */
export const MODEL_TARIFFS: Readonly<Record<string, ModelTariff>> =
  Object.fromEntries(
    Object.entries(models).map(([model, { credits }]) => [
      model,
      {
        model,
        tariffVersion: HOSTED_AI_TARIFF_VERSION,
        inputMicroUsdPerMillion: 300_000 * credits,
        cachedInputMicroUsdPerMillion: 6_000 * credits,
        outputMicroUsdPerMillion: 1_200_000 * credits,
        defaultReserveMicroUsd: MICRO_USD_PER_AI_CREDIT * credits,
      },
    ]),
  );

/**
 * Per-plan monthly included allowances in integer micro-USD (non-rollover):
 * - Free / Trial: $0.05 (50_000 micro-USD, 10 cr)
 * - Personal / Solo ($5/mo): $1.00 (1_000_000 micro-USD, 200 cr)
 * - Team ($10/creator/mo): $2.00 / creator (2_000_000 micro-USD, 400 cr per seat)
 * - Business ($25/creator/mo): $5.00 / creator (5_000_000 micro-USD, 1,000 cr per seat)
 */
export const PLAN_MONTHLY_ALLOWANCE_MICRO_USD: Readonly<
  Record<BillingTier, { microUsd: number; perMember: boolean }>
> = {
  free: { microUsd: 50_000, perMember: false },
  trial: { microUsd: 50_000, perMember: false },
  solo: { microUsd: 1_000_000, perMember: false },
  team: { microUsd: 2_000_000, perMember: true },
  business: { microUsd: 5_000_000, perMember: true },
};

/** Default burst & concurrency rate limits for hosted AI turns. */
export interface HostedAiRateLimits {
  readonly maxConcurrentPerUser: number;
  readonly maxConcurrentPerWorkspace: number;
  readonly maxTurnsPerUserPerWindow: number;
  readonly maxTurnsPerWorkspacePerWindow: number;
  readonly windowMs: number;
  readonly reservationTtlMs: number;
}

export const MIN_RESERVATION_TTL_MS = 1_000;
export const MAX_RESERVATION_TTL_MS = 660_000;

export const DEFAULT_HOSTED_AI_RATE_LIMITS: HostedAiRateLimits = {
  maxConcurrentPerUser: 3,
  maxConcurrentPerWorkspace: 10,
  maxTurnsPerUserPerWindow: 20,
  maxTurnsPerWorkspacePerWindow: 60,
  windowMs: 60_000,
  reservationTtlMs: 180_000,
};

export const BYO_HARNESS_HINT =
  "Connect your own local harness (Claude Code, Codex, or Gemini CLI) over MCP for free with zero hosted AI credit usage.";

/** UTC calendar month key (`YYYY-MM`) for `now` (epoch ms). */
export function utcPeriodKey(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Look up the versioned tariff for `model`, throwing 400 on unknown models. */
export function getModelTariff(
  model: string,
  extraTariffs?: Readonly<Record<string, ModelTariff>>,
): ModelTariff {
  const tariff = extraTariffs?.[model] ?? MODEL_TARIFFS[model];
  if (!tariff) {
    throw new ApiError("bad_request", `Unsupported hosted AI model: ${model}`);
  }
  return tariff;
}

/** Parse optional `AI_CREDIT_MARGIN_BPS` (0..5000 integer basis points, default 0). */
export function parseMarginBps(raw: string | undefined): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0 || n > 5_000) return 0;
  return n;
}

export interface TokenUsage {
  /** All input tokens, including cached ones. */
  inputTokens: number;
  /** The part of `inputTokens` the provider confirmed it read from its cache. */
  cachedInputTokens?: number;
  /** Output tokens. */
  outputTokens: number;
}

function assertNonNegativeInt(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ApiError(
      "bad_request",
      `${name} must be a non-negative safe integer`,
    );
  }
}

/**
 * Account for a turn at its model's tariff, with the helper the turn loop's
 * stop-guard uses. Exact multiples (e.g. 1,000,000 tokens) are exact; any
 * non-zero sub-micro-USD fraction rounds up so micro-turns never cost zero.
 */
export function calculateTurnCostMicroUsd(
  model: string,
  usage: TokenUsage,
  opts: {
    marginBps?: number;
    extraTariffs?: Readonly<Record<string, ModelTariff>>;
  } = {},
): TurnAccount & { tariff: ModelTariff } {
  const tariff = getModelTariff(model, opts.extraTariffs);
  const { inputTokens, cachedInputTokens = 0, outputTokens } = usage;
  const marginBps = opts.marginBps ?? 0;
  assertNonNegativeInt("inputTokens", inputTokens);
  assertNonNegativeInt("cachedInputTokens", cachedInputTokens);
  assertNonNegativeInt("outputTokens", outputTokens);
  assertNonNegativeInt("marginBps", marginBps);
  const account = accountTurn(
    { inputTokens, cachedInputTokens, outputTokens },
    tariff,
    marginBps,
  );
  if (!Number.isSafeInteger(account.costMicroUsd)) {
    throw new ApiError("bad_request", "Token usage overflow");
  }
  return { ...account, tariff };
}

/** Compute monthly included allowance in micro-USD for a billing tier and seat count. */
export function monthlyAllowanceForPlan(
  tier: BillingTier,
  seatCount = 1,
): number {
  const spec = PLAN_MONTHLY_ALLOWANCE_MICRO_USD[tier];
  const seats =
    Number.isSafeInteger(seatCount) && seatCount >= 1 ? seatCount : 1;
  return spec.perMember ? spec.microUsd * seats : spec.microUsd;
}

/** Compute user-facing whole monthly included AI credits for a plan tier and seat count. */
export function monthlyCreditsForPlan(
  tier: BillingTier,
  seatCount = 1,
): number {
  return microUsdToCredits(monthlyAllowanceForPlan(tier, seatCount));
}

const NO_ALLOWANCE_LOCK_REASONS: ReadonlySet<PlanReason> = new Set([
  "suspended",
  "lapsed",
  "payment_failed",
  "solo_unpaid",
  "trial_ended",
]);

export interface ResolvedCreditPlan {
  tier: BillingTier;
  seatCount: number;
  status: BillingStatus;
  lock: PlanLock | null;
  suspended: boolean;
  allowanceEligible: boolean;
}

/**
 * Resolve this hosted install's current billing tier, seat count, and status
 * for credit grants and turn gating. Respects `status` and `lock`:
 * - Suspended plans get 0 monthly allowance and refuse new turns.
 * - Lapsed / payment_failed / solo_unpaid / trial_ended plans get 0 monthly
 *   allowance (already-paid prepaid credits remain usable unless suspended).
 */
export async function resolvePlanForCredits(
  env: Env,
  now = Date.now(),
): Promise<ResolvedCreditPlan> {
  let plan = billingActive(env) ? await readPlan(env, now) : null;
  if (!plan) {
    const row = await env.DB.prepare(
      `SELECT
        (SELECT value FROM settings WHERE key = '${PLAN_KEY}') AS plan,
        (SELECT value FROM settings WHERE key = '${CHECK_KEY}') AS "check"`,
    ).first<{ plan: string | null; check: string | null }>();
    const storedPlan = parseStored(TierAnswerSchema, row?.plan);
    const storedCheck = parseStored(PlanCheckSchema, row?.check);
    if (storedPlan) {
      plan = effectivePlan(storedPlan, storedCheck, env.TIER, now);
    }
  }

  let tier: BillingTier;
  let status: BillingStatus;
  let lock: PlanLock | null;

  if (plan) {
    tier = plan.tier;
    status = plan.status;
    lock = plan.lock;
  } else {
    const envParsed = BillingTierSchema.safeParse(env.TIER?.trim());
    tier = envParsed.success ? envParsed.data : "free";
    status = "active";
    lock = null;
  }

  const suspended = status === "suspended" || lock?.reason === "suspended";
  const allowanceEligible =
    !suspended &&
    status !== "lapsed" &&
    !(lock !== null && NO_ALLOWANCE_LOCK_REASONS.has(lock.reason));

  let seatCount = 1;
  if (PLAN_MONTHLY_ALLOWANCE_MICRO_USD[tier].perMember) {
    const members = await memberCount(env);
    seatCount = Math.max(1, members);
  }
  return { tier, seatCount, status, lock, suspended, allowanceEligible };
}

interface AccountRow {
  scope_id: string;
  prepaid_balance_micro_usd: number;
  auto_reload_enabled: number;
  auto_reload_threshold_micro_usd: number;
  auto_reload_pack_usd: number;
  auto_reload_monthly_cap_micro_usd: number;
  auto_reload_month: string | null;
  auto_reload_month_spent_micro_usd: number;
  updated_at: number;
}

interface AllowanceRow {
  scope_id: string;
  period_key: string;
  plan_tier: string;
  seat_count: number;
  granted_micro_usd: number;
  used_micro_usd: number;
}

interface LedgerRow {
  id: string;
  scope_id: string;
  user_id: string | null;
  kind: string;
  period_key: string;
  model: string | null;
  tariff_version: string | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  amount_micro_usd: number;
  included_delta_micro_usd: number;
  prepaid_delta_micro_usd: number;
  reservation_id: string | null;
  idempotency_key: string | null;
  metadata_json: string;
  created_at: number;
}

/**
 * Idempotently ensure the account row and current billing-period allowance row
 * exist in D1. Never modifies `prepaid_balance_micro_usd` on period resets;
 * upgrades mid-month only ever increase `granted_micro_usd` (never reduce it
 * or reset `used_micro_usd`).
 */
export async function ensureScopeAndAllowance(
  env: Env,
  opts: {
    scopeId?: string;
    now?: number;
    tierOverride?: BillingTier;
    seatCountOverride?: number;
  } = {},
): Promise<{
  scopeId: string;
  periodKey: string;
  tier: BillingTier;
  seatCount: number;
  grantedMicroUsd: number;
  suspended: boolean;
  lock: PlanLock | null;
  allowanceEligible: boolean;
}> {
  const scopeId = opts.scopeId ?? DEFAULT_CREDIT_SCOPE;
  const now = opts.now ?? Date.now();
  const periodKey = utcPeriodKey(now);
  const resolved: ResolvedCreditPlan =
    opts.tierOverride !== undefined
      ? {
          tier: opts.tierOverride,
          seatCount: Math.max(1, opts.seatCountOverride ?? 1),
          status: "active",
          lock: null,
          suspended: false,
          allowanceEligible: true,
        }
      : await resolvePlanForCredits(env, now);

  const grantedMicroUsd = resolved.allowanceEligible
    ? monthlyAllowanceForPlan(resolved.tier, resolved.seatCount)
    : 0;
  const grantLedgerId = newId();
  const grantIdempotencyKey = `allowance:${scopeId}:${periodKey}`;

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT OR IGNORE INTO ai_credit_accounts (
        scope_id, prepaid_balance_micro_usd,
        auto_reload_enabled, auto_reload_threshold_micro_usd,
        auto_reload_pack_usd, auto_reload_monthly_cap_micro_usd,
        auto_reload_month, auto_reload_month_spent_micro_usd, updated_at
      ) VALUES (?1, 0, 0, ?2, ?3, ?4, ?5, 0, ?6)`,
    ).bind(
      scopeId,
      AI_CREDIT_AUTO_RELOAD_DEFAULTS.thresholdMicroUsd,
      AI_CREDIT_AUTO_RELOAD_DEFAULTS.packUsd,
      AI_CREDIT_AUTO_RELOAD_DEFAULTS.monthlyCapMicroUsd,
      periodKey,
      now,
    ),
  ];

  if (resolved.allowanceEligible) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO ai_credit_allowances (
          scope_id, period_key, plan_tier, seat_count, granted_micro_usd, used_micro_usd, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?6)
        ON CONFLICT (scope_id, period_key) DO UPDATE SET
          plan_tier = excluded.plan_tier,
          seat_count = MAX(ai_credit_allowances.seat_count, excluded.seat_count),
          granted_micro_usd = MAX(ai_credit_allowances.granted_micro_usd, excluded.granted_micro_usd),
          updated_at = excluded.updated_at
        WHERE excluded.granted_micro_usd > ai_credit_allowances.granted_micro_usd
           OR excluded.plan_tier <> ai_credit_allowances.plan_tier
           OR excluded.seat_count > ai_credit_allowances.seat_count`,
      ).bind(
        scopeId,
        periodKey,
        resolved.tier,
        resolved.seatCount,
        grantedMicroUsd,
        now,
      ),
    );
    if (grantedMicroUsd > 0) {
      stmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO ai_credit_ledger (
            id, scope_id, user_id, kind, period_key,
            amount_micro_usd, included_delta_micro_usd, prepaid_delta_micro_usd,
            idempotency_key, metadata_json, created_at
          ) VALUES (?1, ?2, NULL, 'allowance_grant', ?3, ?4, ?4, 0, ?5, ?6, ?7)`,
        ).bind(
          grantLedgerId,
          scopeId,
          periodKey,
          grantedMicroUsd,
          grantIdempotencyKey,
          JSON.stringify({
            tier: resolved.tier,
            seatCount: resolved.seatCount,
          }),
          now,
        ),
      );
    }
  } else {
    // Lapsed / suspended / payment_failed / solo_unpaid / trial_ended:
    // grant 0 unpaid monthly allowance (and clamp any unspent current-period
    // included allowance down to used_micro_usd so included_remaining = 0,
    // without touching prepaid credits or past usage history).
    stmts.push(
      env.DB.prepare(
        `INSERT INTO ai_credit_allowances (
          scope_id, period_key, plan_tier, seat_count, granted_micro_usd, used_micro_usd, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, 0, 0, ?5, ?5)
        ON CONFLICT (scope_id, period_key) DO UPDATE SET
          plan_tier = excluded.plan_tier,
          granted_micro_usd = MIN(ai_credit_allowances.granted_micro_usd, ai_credit_allowances.used_micro_usd),
          updated_at = excluded.updated_at
        WHERE ai_credit_allowances.granted_micro_usd > ai_credit_allowances.used_micro_usd
           OR excluded.plan_tier <> ai_credit_allowances.plan_tier`,
      ).bind(scopeId, periodKey, resolved.tier, resolved.seatCount, now),
    );
  }

  await env.DB.batch(stmts);

  return {
    scopeId,
    periodKey,
    tier: resolved.tier,
    seatCount: resolved.seatCount,
    grantedMicroUsd,
    suspended: resolved.suspended,
    lock: resolved.lock,
    allowanceEligible: resolved.allowanceEligible,
  };
}

export interface AiCreditBalanceSnapshot {
  hosted: boolean;
  unmetered: boolean;
  scopeId: string;
  planTier: BillingTier;
  seatCount: number;
  periodKey: string;
  monthlyAllowanceMicroUsd: number;
  includedUsedMicroUsd: number;
  includedRemainingMicroUsd: number;
  prepaidBalanceMicroUsd: number;
  reservedMicroUsd: number;
  availableMicroUsd: number;
  includedCredits: number;
  includedRemainingCredits: number;
  prepaidCredits: number;
  totalRemainingCredits: number;
  autoReload: AiCreditsAutoReloadView;
}

function normalizeStoredPackUsd(
  raw: number | null | undefined,
): AiConfirmedTopupPackUsd {
  if (raw === 5 || raw === 10 || raw === 20 || raw === 24) return raw;
  return AI_CREDIT_AUTO_RELOAD_DEFAULTS.packUsd;
}

function toAutoReloadView(
  row: AccountRow | null,
  periodKey: string,
  ledgerMonthlySpentMicroUsd: number,
): AiCreditsAutoReloadView {
  const packUsd = row
    ? normalizeStoredPackUsd(row.auto_reload_pack_usd)
    : AI_CREDIT_AUTO_RELOAD_DEFAULTS.packUsd;
  const legacyPack = !isAiCreditPackUsd(packUsd);
  return {
    // Fail closed (#5420): retired legacy $5/$20 rows stay paused/inactive
    // until an admin explicitly re-selects a current Offer v2 pack ($10 or $24).
    enabled: row ? row.auto_reload_enabled === 1 && !legacyPack : false,
    thresholdMicroUsd:
      row?.auto_reload_threshold_micro_usd ??
      AI_CREDIT_AUTO_RELOAD_DEFAULTS.thresholdMicroUsd,
    packUsd,
    monthlyCapMicroUsd:
      row?.auto_reload_monthly_cap_micro_usd ??
      AI_CREDIT_AUTO_RELOAD_DEFAULTS.monthlyCapMicroUsd,
    monthlySpentMicroUsd: Math.max(0, ledgerMonthlySpentMicroUsd),
    monthlyPeriodKey: periodKey,
    ...(legacyPack ? { requiresPackSelection: true } : {}),
  };
}

/** Read authoritative monthly auto-reload purchase spend (billed USD micro-USD) from immutable ai_credit_ledger. */
async function readMonthlyAutoReloadSpent(
  env: Env,
  scopeId: string,
  periodKey: string,
): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(
       COALESCE(CAST(json_extract(metadata_json, '$.packUsd') AS INTEGER) * 1000000, amount_micro_usd)
     ), 0) AS total
     FROM ai_credit_ledger
     WHERE scope_id = ?1 AND kind = 'auto_reload' AND period_key = ?2`,
  )
    .bind(scopeId, periodKey)
    .first<{ total: number }>();
  return row?.total ?? 0;
}

/** Read current balance snapshot for `scopeId` at `now`. */
export async function getCreditBalanceSnapshot(
  env: Env,
  opts: {
    scopeId?: string;
    now?: number;
    tierOverride?: BillingTier;
    seatCountOverride?: number;
  } = {},
): Promise<AiCreditBalanceSnapshot> {
  const scopeId = opts.scopeId ?? DEFAULT_CREDIT_SCOPE;
  const now = opts.now ?? Date.now();
  const periodKey = utcPeriodKey(now);

  if (!billingOn(env)) {
    return {
      hosted: false,
      unmetered: true,
      scopeId,
      planTier: "free",
      seatCount: 1,
      periodKey,
      monthlyAllowanceMicroUsd: 0,
      includedUsedMicroUsd: 0,
      includedRemainingMicroUsd: 0,
      prepaidBalanceMicroUsd: 0,
      reservedMicroUsd: 0,
      availableMicroUsd: 0,
      includedCredits: 0,
      includedRemainingCredits: 0,
      prepaidCredits: 0,
      totalRemainingCredits: 0,
      autoReload: toAutoReloadView(null, periodKey, 0),
    };
  }

  const ensured = await ensureScopeAndAllowance(env, opts);

  const [account, allowance, reserved, ledgerAutoReloadSpent] =
    await Promise.all([
      env.DB.prepare("SELECT * FROM ai_credit_accounts WHERE scope_id = ?1")
        .bind(scopeId)
        .first<AccountRow>(),
      env.DB.prepare(
        "SELECT * FROM ai_credit_allowances WHERE scope_id = ?1 AND period_key = ?2",
      )
        .bind(scopeId, ensured.periodKey)
        .first<AllowanceRow>(),
      env.DB.prepare(
        `SELECT COALESCE(SUM(reserved_micro_usd), 0) AS total
         FROM ai_credit_reservations
         WHERE scope_id = ?1 AND state = 'active' AND expires_at > ?2`,
      )
        .bind(scopeId, now)
        .first<{ total: number }>(),
      readMonthlyAutoReloadSpent(env, scopeId, ensured.periodKey),
    ]);

  const monthlyAllowanceMicroUsd =
    allowance?.granted_micro_usd ?? ensured.grantedMicroUsd;
  const includedUsedMicroUsd = allowance?.used_micro_usd ?? 0;
  const includedRemainingMicroUsd = Math.max(
    0,
    monthlyAllowanceMicroUsd - includedUsedMicroUsd,
  );
  const prepaidBalanceMicroUsd = account?.prepaid_balance_micro_usd ?? 0;
  const reservedMicroUsd = reserved?.total ?? 0;
  const availableMicroUsd = Math.max(
    0,
    includedRemainingMicroUsd + prepaidBalanceMicroUsd - reservedMicroUsd,
  );
  const planTier = (
    BillingTierSchema.safeParse(allowance?.plan_tier).success
      ? allowance?.plan_tier
      : ensured.tier
  ) as BillingTier;

  return {
    hosted: true,
    unmetered: false,
    scopeId,
    planTier,
    seatCount: allowance?.seat_count ?? ensured.seatCount,
    periodKey: ensured.periodKey,
    monthlyAllowanceMicroUsd,
    includedUsedMicroUsd,
    includedRemainingMicroUsd,
    prepaidBalanceMicroUsd,
    reservedMicroUsd,
    availableMicroUsd,
    includedCredits: microUsdToCredits(monthlyAllowanceMicroUsd),
    includedRemainingCredits: microUsdToCredits(includedRemainingMicroUsd),
    prepaidCredits: microUsdToCredits(prepaidBalanceMicroUsd),
    totalRemainingCredits: microUsdToCredits(availableMicroUsd),
    autoReload: toAutoReloadView(
      account,
      ensured.periodKey,
      ledgerAutoReloadSpent,
    ),
  };
}

export interface ReserveTurnInput {
  /** Fixed-budget background jobs cannot run on a partial reservation. */
  continuation?: true;
  userId: string;
  model?: string;
  scopeId?: string;
  /** Optional upper-bound micro-USD estimate to reserve (defaults to tariff defaultReserveMicroUsd). */
  estimatedMicroUsd?: number;
  now?: number;
  /** Optional bounded reservation TTL in ms (clamped to 1s..11m). */
  ttlMs?: number;
  tierOverride?: BillingTier;
  seatCountOverride?: number;
}

export interface TurnReservation {
  unmetered: boolean;
  reservationId: string | null;
  scopeId: string;
  userId: string;
  periodKey: string;
  model: string;
  reservedMicroUsd: number;
  expiresAt: number | null;
}

export interface SettleTurnInput {
  /** Background continuations may never debit more than the reserved amount. */
  limitToReservation?: boolean;
  reservationId: string | null;
  model: string;
  usage: TokenUsage;
  scopeId?: string;
  now?: number;
  metadata?: Record<string, unknown>;
}

export interface AutoReloadRecommendation {
  shouldReload: boolean;
  packUsd: AiConfirmedTopupPackUsd;
  creditMicroUsd: number;
  monthlyCapMicroUsd: number;
  monthlySpentMicroUsd: number;
  reason?:
    | "disabled"
    | "above_threshold"
    | "monthly_cap_reached"
    | "legacy_pack_requires_reconsent";
}

export interface TurnSettlement {
  unmetered: boolean;
  duplicate: boolean;
  ledgerId: string | null;
  reservationId: string | null;
  costMicroUsd: number;
  chargedMicroUsd: number;
  includedDeductedMicroUsd: number;
  prepaidDeductedMicroUsd: number;
  shortfallMicroUsd: number;
  tariffVersion: string;
  autoReload: AutoReloadRecommendation | null;
}

/**
 * Clean meter interface consumed by Hosted Built-in Agents runtime (#5211)
 * and billing routes (#5212).
 */
export interface HostedAiMeter {
  isMetered(): boolean;
  getBalance(opts?: {
    scopeId?: string;
    now?: number;
    tierOverride?: BillingTier;
    seatCountOverride?: number;
  }): Promise<AiCreditBalanceSnapshot>;
  reserveTurn(input: ReserveTurnInput): Promise<TurnReservation>;
  settleTurn(input: SettleTurnInput): Promise<TurnSettlement>;
  /** The most `settleTurn` could charge this reservation now, or null when unmetered. */
  fundedMicroUsd(
    reservationId: string | null,
    now?: number,
  ): Promise<number | null>;
  releaseTurn(
    reservationId: string | null,
    now?: number,
  ): Promise<{ released: boolean }>;
}

export interface HostedAiMeterOptions {
  rateLimits?: Partial<HostedAiRateLimits>;
  extraTariffs?: Readonly<Record<string, ModelTariff>>;
  marginBps?: number;
}

function creditsExhaustedError(snap: AiCreditBalanceSnapshot): ApiError {
  const details: HostedAiCreditsExhaustedDetails = {
    remainingMicroUsd: snap.availableMicroUsd,
    includedRemainingMicroUsd: snap.includedRemainingMicroUsd,
    prepaidBalanceMicroUsd: snap.prepaidBalanceMicroUsd,
    reservedMicroUsd: snap.reservedMicroUsd,
    includedRemainingCredits: snap.includedRemainingCredits,
    prepaidCredits: snap.prepaidCredits,
    totalRemainingCredits: snap.totalRemainingCredits,
    planTier: snap.planTier,
    periodKey: snap.periodKey,
    canTopUp: true,
    canUpgrade: snap.planTier !== "business",
    byoHarnessHint: BYO_HARNESS_HINT,
  };
  return new ApiError(
    "hosted_ai_credits_exhausted",
    "Hosted AI credits are exhausted. Add prepaid credits, upgrade your plan, or connect your own local harness for free.",
    details,
  );
}

/** Evaluate whether an account should trigger an auto-reload after a turn. */
export function evaluateAutoReload(
  snap: Pick<AiCreditBalanceSnapshot, "prepaidBalanceMicroUsd" | "autoReload">,
): AutoReloadRecommendation {
  const ar = snap.autoReload;
  if (!isAiCreditPackUsd(ar.packUsd)) {
    return {
      shouldReload: false,
      packUsd: ar.packUsd,
      creditMicroUsd: 0,
      monthlyCapMicroUsd: ar.monthlyCapMicroUsd,
      monthlySpentMicroUsd: ar.monthlySpentMicroUsd,
      reason: "legacy_pack_requires_reconsent",
    };
  }
  const chargeMicroUsd = ar.packUsd * MICRO_USD_PER_USD;
  const creditMicroUsd = getAiCreditPack(ar.packUsd).creditMicroUsd;
  if (!ar.enabled) {
    return {
      shouldReload: false,
      packUsd: ar.packUsd,
      creditMicroUsd,
      monthlyCapMicroUsd: ar.monthlyCapMicroUsd,
      monthlySpentMicroUsd: ar.monthlySpentMicroUsd,
      reason: "disabled",
    };
  }
  if (snap.prepaidBalanceMicroUsd >= ar.thresholdMicroUsd) {
    return {
      shouldReload: false,
      packUsd: ar.packUsd,
      creditMicroUsd,
      monthlyCapMicroUsd: ar.monthlyCapMicroUsd,
      monthlySpentMicroUsd: ar.monthlySpentMicroUsd,
      reason: "above_threshold",
    };
  }
  if (ar.monthlySpentMicroUsd + chargeMicroUsd > ar.monthlyCapMicroUsd) {
    return {
      shouldReload: false,
      packUsd: ar.packUsd,
      creditMicroUsd,
      monthlyCapMicroUsd: ar.monthlyCapMicroUsd,
      monthlySpentMicroUsd: ar.monthlySpentMicroUsd,
      reason: "monthly_cap_reached",
    };
  }
  return {
    shouldReload: true,
    packUsd: ar.packUsd,
    creditMicroUsd,
    monthlyCapMicroUsd: ar.monthlyCapMicroUsd,
    monthlySpentMicroUsd: ar.monthlySpentMicroUsd,
  };
}

// Keep legacy installs, non-seat plans and in-flight pre-rollout turns on
// pooled accounting. The rate checks and ledger writes below are shared.
const POOLED_RESERVATION = `
  WITH balance AS (
    SELECT
      COALESCE((SELECT MAX(0, granted_micro_usd - used_micro_usd) FROM ai_credit_allowances WHERE scope_id = ?2 AND period_key = ?4), 0)
      + COALESCE((SELECT prepaid_balance_micro_usd FROM ai_credit_accounts WHERE scope_id = ?2), 0)
      - COALESCE((SELECT SUM(reserved_micro_usd) FROM ai_credit_reservations WHERE scope_id = ?2 AND state = 'active' AND expires_at > ?7), 0) AS available
  )
  INSERT INTO ai_credit_reservations (
    id, scope_id, user_id, period_key, model, reserved_micro_usd, state, created_at, expires_at
  )
  SELECT ?1, ?2, ?3, ?4, ?5, MIN(?6, available), 'active', ?7, ?8
  FROM balance WHERE available > 0`;

// A pooled job can finish after a plan change or a flag rollback. Its
// estimate may have expired or be too small. Never charge through live
// member holds. Monthly holds protect their period, prepaid spans periods.
const POOLED_SETTLEMENT = `
  WITH held AS (
    SELECT COALESCE(SUM(CASE WHEN h.period_key=r.period_key THEN
      h.reserved_micro_usd-h.held_prepaid_micro_usd ELSE 0 END),0) AS included,
      COALESCE(SUM(h.held_prepaid_micro_usd),0) AS prepaid
    FROM ai_credit_reservations r JOIN ai_credit_reservations h ON h.scope_id=r.scope_id
    WHERE r.id=?11 AND h.state='active' AND h.expires_at>?10 AND h.member_limit_micro_usd IS NOT NULL
  ), balance AS (
    SELECT MIN(?7, MAX(0, COALESCE(al.granted_micro_usd - al.used_micro_usd, 0) - held.included)) AS monthly,
      MAX(0,COALESCE(ac.prepaid_balance_micro_usd, 0) - held.prepaid) AS prepaid
    FROM ai_credit_reservations r CROSS JOIN held
    LEFT JOIN ai_credit_allowances al ON al.scope_id = r.scope_id AND al.period_key = r.period_key
    LEFT JOIN ai_credit_accounts ac ON ac.scope_id = r.scope_id
    WHERE r.id = ?11
  ), charge AS (
    SELECT monthly, MIN(?7 - monthly, prepaid) AS extra FROM balance
  )`;

/** Create a D1-backed HostedAiMeter for the given Worker environment. */
export function createHostedAiMeter(
  env: Env,
  options: HostedAiMeterOptions = {},
): HostedAiMeter {
  const limits: HostedAiRateLimits = {
    ...DEFAULT_HOSTED_AI_RATE_LIMITS,
    ...options.rateLimits,
  };
  const marginBps = options.marginBps ?? 0;

  return {
    isMetered(): boolean {
      return billingOn(env);
    },

    async getBalance(opts = {}): Promise<AiCreditBalanceSnapshot> {
      return getCreditBalanceSnapshot(env, opts);
    },

    async reserveTurn(input: ReserveTurnInput): Promise<TurnReservation> {
      const scopeId = input.scopeId ?? DEFAULT_CREDIT_SCOPE;
      const now = input.now ?? Date.now();
      const model = input.model ?? HOSTED_AI_DEFAULT_MODEL;
      const periodKey = utcPeriodKey(now);

      // Self-hosted bypass: completely unmetered, zero D1/Stripe dependency.
      if (!billingOn(env)) {
        return {
          unmetered: true,
          reservationId: null,
          scopeId,
          userId: input.userId,
          periodKey,
          model,
          reservedMicroUsd: 0,
          expiresAt: null,
        };
      }

      const tariff = getModelTariff(model, options.extraTariffs);
      const maxReserve =
        input.estimatedMicroUsd !== undefined
          ? input.estimatedMicroUsd
          : tariff.defaultReserveMicroUsd;
      if (!Number.isSafeInteger(maxReserve) || maxReserve <= 0) {
        throw new ApiError(
          "bad_request",
          "estimatedMicroUsd must be a positive integer",
        );
      }

      const ensured = await ensureScopeAndAllowance(env, {
        scopeId,
        now,
        tierOverride: input.tierOverride,
        seatCountOverride: input.seatCountOverride,
      });

      if (ensured.suspended) {
        throw planError(
          ensured.lock ?? {
            mode: "readOnly",
            tier: ensured.tier,
            reason: "suspended",
          },
        );
      }

      const memberLimit =
        PLAN_MONTHLY_ALLOWANCE_MICRO_USD[ensured.tier].perMember &&
        (await memberCreditsEnabled(env))
          ? ensured.allowanceEligible
            ? monthlyAllowanceForPlan(ensured.tier)
            : 0
          : null;
      const reservationId = `res_${newId()}`;
      const ttlMs =
        input.ttlMs !== undefined && Number.isFinite(input.ttlMs)
          ? Math.min(
              MAX_RESERVATION_TTL_MS,
              Math.max(MIN_RESERVATION_TTL_MS, Math.floor(input.ttlMs)),
            )
          : limits.reservationTtlMs;
      const expiresAt = now + ttlMs;
      const windowStart = now - limits.windowMs;

      // Single atomic transaction: expire stale reservations, then insert a new
      // active reservation ONLY when per-user/per-workspace concurrency, burst
      // window limits, and remaining unreserved balance (> 0) all hold.
      const batch = await env.DB.batch([
        env.DB.prepare(
          `UPDATE ai_credit_reservations
           SET state = 'expired', settled_at = ?1
           WHERE scope_id = ?2 AND state = 'active' AND expires_at <= ?1`,
        ).bind(now, scopeId),
        env.DB.prepare(
          `${memberLimit !== null ? MEMBER_RESERVATION : POOLED_RESERVATION}
          AND (SELECT COUNT(*) FROM ai_credit_reservations WHERE scope_id = ?2 AND user_id = ?3 AND state = 'active' AND expires_at > ?7) < ?9
          AND (SELECT COUNT(*) FROM ai_credit_reservations WHERE scope_id = ?2 AND state = 'active' AND expires_at > ?7) < ?10
          AND (SELECT COUNT(*) FROM ai_credit_reservations WHERE scope_id = ?2 AND user_id = ?3 AND created_at >= ?11) < ?12
          AND (SELECT COUNT(*) FROM ai_credit_reservations WHERE scope_id = ?2 AND created_at >= ?11) < ?13
          RETURNING id, reserved_micro_usd`,
        ).bind(
          reservationId,
          scopeId,
          input.userId,
          ensured.periodKey,
          model,
          maxReserve,
          now,
          expiresAt,
          limits.maxConcurrentPerUser,
          limits.maxConcurrentPerWorkspace,
          windowStart,
          limits.maxTurnsPerUserPerWindow,
          limits.maxTurnsPerWorkspacePerWindow,
          ...(memberLimit === null
            ? []
            : [memberLimit, input.continuation ? maxReserve : 1]),
        ),
        ...(memberLimit !== null && input.continuation
          ? [
              env.DB.prepare(CONTINUATION_LIMIT).bind(
                scopeId,
                input.userId,
                ensured.periodKey,
                memberLimit,
                now,
                maxReserve,
              ),
            ]
          : []),
      ]);

      const inserted = batch[1]?.results[0] as
        | { id: string; reserved_micro_usd: number }
        | undefined;
      if (inserted) {
        return {
          unmetered: false,
          reservationId: inserted.id,
          scopeId,
          userId: input.userId,
          periodKey: ensured.periodKey,
          model,
          reservedMicroUsd: inserted.reserved_micro_usd,
          expiresAt,
        };
      }

      // Diagnose the exact refusal reason cleanly (rate limit vs credit exhaustion).
      const counts = await env.DB.prepare(
        `SELECT
          (SELECT COUNT(*) FROM ai_credit_reservations WHERE scope_id = ?1 AND user_id = ?2 AND state = 'active' AND expires_at > ?3) AS user_active,
          (SELECT COUNT(*) FROM ai_credit_reservations WHERE scope_id = ?1 AND state = 'active' AND expires_at > ?3) AS ws_active,
          (SELECT COUNT(*) FROM ai_credit_reservations WHERE scope_id = ?1 AND user_id = ?2 AND created_at >= ?4) AS user_window,
          (SELECT COUNT(*) FROM ai_credit_reservations WHERE scope_id = ?1 AND created_at >= ?4) AS ws_window`,
      )
        .bind(scopeId, input.userId, now, windowStart)
        .first<{
          user_active: number;
          ws_active: number;
          user_window: number;
          ws_window: number;
        }>();

      const retryAfterSec = String(
        Math.max(1, Math.ceil(limits.windowMs / 1000)),
      );
      if ((counts?.user_active ?? 0) >= limits.maxConcurrentPerUser) {
        throw new ApiError(
          "rate_limited",
          "Too many concurrent hosted AI requests for this user.",
          { scope: "user", reason: "concurrent_limit" },
          { "retry-after": "5" },
        );
      }
      if ((counts?.ws_active ?? 0) >= limits.maxConcurrentPerWorkspace) {
        throw new ApiError(
          "rate_limited",
          "Too many concurrent hosted AI requests for this workspace.",
          { scope: "workspace", reason: "concurrent_limit" },
          { "retry-after": "5" },
        );
      }
      if ((counts?.user_window ?? 0) >= limits.maxTurnsPerUserPerWindow) {
        throw new ApiError(
          "rate_limited",
          "Hosted AI turn rate limit reached for this user. Try again shortly.",
          { scope: "user", reason: "burst_limit" },
          { "retry-after": retryAfterSec },
        );
      }
      if ((counts?.ws_window ?? 0) >= limits.maxTurnsPerWorkspacePerWindow) {
        throw new ApiError(
          "rate_limited",
          "Hosted AI turn rate limit reached for this workspace. Try again shortly.",
          { scope: "workspace", reason: "burst_limit" },
          { "retry-after": retryAfterSec },
        );
      }

      if (memberLimit !== null) {
        const refusal = batch[2]?.results[0] as
          | { reason: LimitReason }
          | undefined;
        if (input.continuation && refusal)
          throw new ContinuationLimit(refusal.reason);
        // Never include workspace balances or a purchase action in a member refusal.
        throw new ApiError(
          "hosted_ai_credits_exhausted",
          "There are no credits available for this request.",
          {
            remainingMicroUsd: 0,
            includedRemainingMicroUsd: 0,
            prepaidBalanceMicroUsd: 0,
            reservedMicroUsd: 0,
            includedRemainingCredits: 0,
            prepaidCredits: 0,
            totalRemainingCredits: 0,
            planTier: ensured.tier,
            periodKey: ensured.periodKey,
            canTopUp: false,
            canUpgrade: false,
            byoHarnessHint: BYO_HARNESS_HINT,
          } satisfies HostedAiCreditsExhaustedDetails,
        );
      }

      const snap = await getCreditBalanceSnapshot(env, {
        scopeId,
        now,
        tierOverride: input.tierOverride,
        seatCountOverride: input.seatCountOverride,
      });
      throw creditsExhaustedError(snap);
    },

    async settleTurn(input: SettleTurnInput): Promise<TurnSettlement> {
      const now = input.now ?? Date.now();
      const calc = calculateTurnCostMicroUsd(input.model, input.usage, {
        marginBps,
        extraTariffs: options.extraTariffs,
      });

      // Self-hosted bypass only. On hosted, reservationId is mandatory (fail closed).
      if (!billingOn(env)) {
        return {
          unmetered: true,
          duplicate: false,
          ledgerId: null,
          reservationId: input.reservationId,
          costMicroUsd: calc.costMicroUsd,
          chargedMicroUsd: 0,
          includedDeductedMicroUsd: 0,
          prepaidDeductedMicroUsd: 0,
          shortfallMicroUsd: 0,
          tariffVersion: calc.tariff.tariffVersion,
          autoReload: null,
        };
      }
      if (!input.reservationId?.trim()) {
        throw new ApiError(
          "bad_request",
          "reservationId is required to settle a hosted AI turn",
        );
      }

      const reservation = await env.DB.prepare(
        "SELECT id, scope_id, user_id, period_key, reserved_micro_usd, member_limit_micro_usd, state FROM ai_credit_reservations WHERE id = ?1",
      )
        .bind(input.reservationId)
        .first<{
          id: string;
          scope_id: string;
          user_id: string;
          period_key: string;
          member_limit_micro_usd: number | null;
          reserved_micro_usd: number;
          state: string;
        }>();

      if (!reservation) {
        throw new ApiError(
          "not_found",
          `Unknown AI credit reservation: ${input.reservationId}`,
        );
      }

      const memberMetered = reservation.member_limit_micro_usd !== null;
      const idempotencyKey = `turn:${reservation.id}`;
      const ledgerId = `led_${newId()}`;
      const metaJson = JSON.stringify({
        ...(input.metadata ?? {}),
        computedCostMicroUsd: calc.costMicroUsd,
        marginBps,
      });

      // Single atomic D1 batch transaction:
      // 1. Compute live included-first then prepaid split inside SQLite and
      //    insert the immutable ledger row only for active or expired holds.
      // 2. Apply exact included delta to ai_credit_allowances.
      // 3. Apply exact prepaid delta to ai_credit_accounts (never below 0).
      // 4. Debit the member or reconcile a pooled shortfall using the new row.
      // 5. Mark reservation 'settled'.
      const batch = await env.DB.batch([
        env.DB.prepare(
          `${memberMetered ? MEMBER_SETTLEMENT : POOLED_SETTLEMENT}
          INSERT OR IGNORE INTO ai_credit_ledger (
            id, scope_id, user_id, kind, period_key, model, tariff_version,
            input_tokens, cached_input_tokens, output_tokens,
            amount_micro_usd, included_delta_micro_usd, prepaid_delta_micro_usd,
            reservation_id, idempotency_key, metadata_json, created_at
          )
          SELECT
            ?1, r.scope_id, r.user_id, 'turn_usage', r.period_key, ?2, ?3,
            ?4, ?5, ?6,
            -(monthly + extra), -monthly, -extra,
            r.id, ?8, ?9, ?10
          FROM ai_credit_reservations r CROSS JOIN charge
          WHERE r.id = ?11 AND r.state IN ('active', 'expired')
          RETURNING id, amount_micro_usd, included_delta_micro_usd, prepaid_delta_micro_usd`,
        ).bind(
          ledgerId,
          input.model,
          calc.tariff.tariffVersion,
          calc.uncachedInput,
          calc.cachedInput,
          calc.output,
          input.limitToReservation
            ? Math.min(reservation.reserved_micro_usd, calc.costMicroUsd)
            : calc.costMicroUsd,
          idempotencyKey,
          metaJson,
          now,
          reservation.id,
        ),
        env.DB.prepare(
          `UPDATE ai_credit_allowances
           SET used_micro_usd = used_micro_usd - (
                 SELECT included_delta_micro_usd FROM ai_credit_ledger WHERE id = ?1
               ),
               updated_at = ?2
           WHERE scope_id = ?3 AND period_key = ?4
             AND EXISTS (
               SELECT 1 FROM ai_credit_ledger
               WHERE id = ?1 AND included_delta_micro_usd < 0
             )`,
        ).bind(ledgerId, now, reservation.scope_id, reservation.period_key),
        env.DB.prepare(
          `UPDATE ai_credit_accounts
           SET prepaid_balance_micro_usd = prepaid_balance_micro_usd + (
                 SELECT prepaid_delta_micro_usd FROM ai_credit_ledger WHERE id = ?1
               ),
               updated_at = ?2
           WHERE scope_id = ?3
             AND EXISTS (
               SELECT 1 FROM ai_credit_ledger
               WHERE id = ?1 AND prepaid_delta_micro_usd < 0
             )`,
        ).bind(ledgerId, now, reservation.scope_id),
        memberMetered
          ? env.DB.prepare(MEMBER_DEBIT).bind(
              ledgerId,
              now,
              reservation.scope_id,
              reservation.user_id,
            )
          : env.DB.prepare(RECONCILE_PREPAID).bind(
              reservation.scope_id,
              ledgerId,
              now,
            ),
        env.DB.prepare(
          `UPDATE ai_credit_reservations
           SET state = 'settled', settled_at = ?1
           WHERE id = ?2 AND state IN ('active', 'expired')
             AND EXISTS (SELECT 1 FROM ai_credit_ledger WHERE id = ?3)`,
        ).bind(now, reservation.id, ledgerId),
      ]);

      const inserted = batch[0]?.results[0] as
        | {
            id: string;
            amount_micro_usd: number;
            included_delta_micro_usd: number;
            prepaid_delta_micro_usd: number;
          }
        | undefined;

      if (!inserted) {
        // Already settled (idempotent replay) or released.
        const existing = await env.DB.prepare(
          `SELECT id, amount_micro_usd, included_delta_micro_usd, prepaid_delta_micro_usd, tariff_version
           FROM ai_credit_ledger WHERE idempotency_key = ?1`,
        )
          .bind(idempotencyKey)
          .first<{
            id: string;
            amount_micro_usd: number;
            included_delta_micro_usd: number;
            prepaid_delta_micro_usd: number;
            tariff_version: string | null;
          }>();
        if (!existing) {
          throw new ApiError(
            "conflict",
            "Reservation is no longer active and was not settled.",
            { reservationId: reservation.id, state: reservation.state },
          );
        }
        const charged =
          existing.amount_micro_usd === 0 ? 0 : -existing.amount_micro_usd;
        const includedDeducted =
          existing.included_delta_micro_usd === 0
            ? 0
            : -existing.included_delta_micro_usd;
        const prepaidDeducted =
          existing.prepaid_delta_micro_usd === 0
            ? 0
            : -existing.prepaid_delta_micro_usd;
        return {
          unmetered: false,
          duplicate: true,
          ledgerId: existing.id,
          reservationId: reservation.id,
          costMicroUsd: calc.costMicroUsd,
          chargedMicroUsd: charged,
          includedDeductedMicroUsd: includedDeducted,
          prepaidDeductedMicroUsd: prepaidDeducted,
          shortfallMicroUsd: Math.max(0, calc.costMicroUsd - charged),
          tariffVersion: existing.tariff_version ?? calc.tariff.tariffVersion,
          autoReload: null,
        };
      }

      const charged =
        inserted.amount_micro_usd === 0 ? 0 : -inserted.amount_micro_usd;
      const includedDeducted =
        inserted.included_delta_micro_usd === 0
          ? 0
          : -inserted.included_delta_micro_usd;
      const prepaidDeducted =
        inserted.prepaid_delta_micro_usd === 0
          ? 0
          : -inserted.prepaid_delta_micro_usd;
      const [postAccount, postAutoReloadSpent] = await Promise.all([
        env.DB.prepare("SELECT * FROM ai_credit_accounts WHERE scope_id = ?1")
          .bind(reservation.scope_id)
          .first<AccountRow>(),
        readMonthlyAutoReloadSpent(
          env,
          reservation.scope_id,
          reservation.period_key,
        ),
      ]);
      const autoReload = evaluateAutoReload({
        prepaidBalanceMicroUsd: postAccount?.prepaid_balance_micro_usd ?? 0,
        autoReload: toAutoReloadView(
          postAccount,
          reservation.period_key,
          postAutoReloadSpent,
        ),
      });

      return {
        unmetered: false,
        duplicate: false,
        ledgerId: inserted.id,
        reservationId: reservation.id,
        costMicroUsd: calc.costMicroUsd,
        chargedMicroUsd: charged,
        includedDeductedMicroUsd: includedDeducted,
        prepaidDeductedMicroUsd: prepaidDeducted,
        shortfallMicroUsd: Math.max(0, calc.costMicroUsd - charged),
        tariffVersion: calc.tariff.tariffVersion,
        autoReload,
      };
    },

    async fundedMicroUsd(
      reservationId: string | null,
      now = Date.now(),
    ): Promise<number | null> {
      if (!billingOn(env) || !reservationId) return null;
      const reservation = await env.DB.prepare(
        "SELECT member_limit_micro_usd FROM ai_credit_reservations WHERE id = ?1 AND state IN ('active', 'expired')",
      )
        .bind(reservationId)
        .first<{ member_limit_micro_usd: number | null }>();
      if (!reservation) return 0;
      // Ask the settlement's own balance query for its ceiling, so the two
      // agree on allowances, prepaid credit and other members' live holds.
      const row = await env.DB.prepare(
        `${reservation.member_limit_micro_usd !== null ? MEMBER_SETTLEMENT : POOLED_SETTLEMENT}
        SELECT monthly + extra AS funded FROM charge`,
      )
        .bind(
          ...Array<null>(6).fill(null),
          Number.MAX_SAFE_INTEGER,
          null,
          null,
          now,
          reservationId,
        )
        .first<{ funded: number }>();
      return row?.funded ?? 0;
    },

    async releaseTurn(
      reservationId: string | null,
      now = Date.now(),
    ): Promise<{ released: boolean }> {
      if (!billingOn(env) || !reservationId) return { released: false };
      const res = await env.DB.prepare(
        `UPDATE ai_credit_reservations
         SET state = 'released', settled_at = ?1
         WHERE id = ?2 AND state = 'active'
         RETURNING id`,
      )
        .bind(now, reservationId)
        .first<{ id: string }>();
      return { released: res !== null };
    },
  };
}

function mapLedgerRow(r: LedgerRow): AiCreditsLedgerEntry {
  return {
    id: r.id,
    kind: r.kind as AiCreditLedgerKind,
    periodKey: r.period_key,
    userId: r.user_id,
    model: r.model,
    tariffVersion: r.tariff_version,
    inputTokens: r.input_tokens,
    cachedInputTokens: r.cached_input_tokens,
    outputTokens: r.output_tokens,
    amountMicroUsd: r.amount_micro_usd,
    includedDeltaMicroUsd: r.included_delta_micro_usd,
    prepaidDeltaMicroUsd: r.prepaid_delta_micro_usd,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

/** Full Settings -> Plan & Billing view for `GET /api/v1/billing/ai-credits`. */
export async function getAiCreditsView(
  env: Env,
  opts: {
    scopeId?: string;
    now?: number;
    ledgerLimit?: number;
    tierOverride?: BillingTier;
    seatCountOverride?: number;
  } = {},
): Promise<AiCreditsView> {
  const scopeId = opts.scopeId ?? DEFAULT_CREDIT_SCOPE;
  const limit = Math.min(100, Math.max(1, opts.ledgerLimit ?? 25));
  const snap = await getCreditBalanceSnapshot(env, opts);

  const recent = snap.hosted
    ? (
        await env.DB.prepare(
          `SELECT * FROM ai_credit_ledger
           WHERE scope_id = ?1
           ORDER BY created_at DESC, id DESC
           LIMIT ?2`,
        )
          .bind(scopeId, limit)
          .all<LedgerRow>()
      ).results.map(mapLedgerRow)
    : [];

  return {
    hosted: snap.hosted,
    unmetered: snap.unmetered,
    planTier: snap.planTier,
    seatCount: snap.seatCount,
    periodKey: snap.periodKey,
    monthlyAllowanceMicroUsd: snap.monthlyAllowanceMicroUsd,
    includedUsedMicroUsd: snap.includedUsedMicroUsd,
    includedRemainingMicroUsd: snap.includedRemainingMicroUsd,
    prepaidBalanceMicroUsd: snap.prepaidBalanceMicroUsd,
    reservedMicroUsd: snap.reservedMicroUsd,
    availableMicroUsd: snap.availableMicroUsd,
    includedCredits: snap.includedCredits,
    includedRemainingCredits: snap.includedRemainingCredits,
    prepaidCredits: snap.prepaidCredits,
    totalRemainingCredits: snap.totalRemainingCredits,
    modelCreditWeights: { ...AI_MODEL_CREDIT_WEIGHTS },
    autoReload: snap.autoReload,
    packs: AI_CREDIT_PACKS.map((p) => ({ ...p })),
    recentLedger: recent,
  };
}

/**
 * Update optional auto-reload preferences for `scopeId`.
 * Validates that the resulting `monthlyCapMicroUsd >= packUsd * MICRO_USD_PER_USD`
 * when auto-reload is enabled. Legacy `$5`/`$20` rows preserve their stored
 * `packUsd` when disabling and require an explicit `packUsd` (`10 | 24`) to enable.
 */
export async function updateAutoReloadConfig(
  env: Env,
  patch: AiCreditsAutoReloadPatch,
  opts: { scopeId?: string; now?: number } = {},
): Promise<AiCreditsAutoReloadView> {
  const scopeId = opts.scopeId ?? DEFAULT_CREDIT_SCOPE;
  const now = opts.now ?? Date.now();
  const periodKey = utcPeriodKey(now);

  await ensureScopeAndAllowance(env, { scopeId, now });

  const current = await env.DB.prepare(
    "SELECT * FROM ai_credit_accounts WHERE scope_id = ?1",
  )
    .bind(scopeId)
    .first<AccountRow>();

  const storedPackUsd = current
    ? normalizeStoredPackUsd(current.auto_reload_pack_usd)
    : AI_CREDIT_AUTO_RELOAD_DEFAULTS.packUsd;
  const nextPackUsd: AiConfirmedTopupPackUsd = patch.packUsd ?? storedPackUsd;
  if (patch.enabled && !isAiCreditPackUsd(nextPackUsd)) {
    throw new ApiError(
      "bad_request",
      "Your previous auto-reload pack is retired. Select a current credit pack ($10 or $24) to enable auto-reload.",
      { path: "packUsd", reason: "legacy_pack_requires_reconsent" },
    );
  }
  const nextThreshold =
    patch.thresholdMicroUsd ??
    current?.auto_reload_threshold_micro_usd ??
    AI_CREDIT_AUTO_RELOAD_DEFAULTS.thresholdMicroUsd;
  const nextMonthlyCap =
    patch.monthlyCapMicroUsd ??
    current?.auto_reload_monthly_cap_micro_usd ??
    AI_CREDIT_AUTO_RELOAD_DEFAULTS.monthlyCapMicroUsd;

  if (patch.enabled && nextMonthlyCap < nextPackUsd * MICRO_USD_PER_USD) {
    throw new ApiError(
      "bad_request",
      "monthlyCapMicroUsd must be at least one reload pack",
      { path: "monthlyCapMicroUsd" },
    );
  }

  await env.DB.prepare(
    `UPDATE ai_credit_accounts
     SET auto_reload_enabled = ?1,
         auto_reload_threshold_micro_usd = ?2,
         auto_reload_pack_usd = ?3,
         auto_reload_monthly_cap_micro_usd = ?4,
         updated_at = ?5
     WHERE scope_id = ?6`,
  )
    .bind(
      patch.enabled ? 1 : 0,
      nextThreshold,
      nextPackUsd,
      nextMonthlyCap,
      now,
      scopeId,
    )
    .run();

  const [updated, ledgerMonthlySpent] = await Promise.all([
    env.DB.prepare("SELECT * FROM ai_credit_accounts WHERE scope_id = ?1")
      .bind(scopeId)
      .first<AccountRow>(),
    readMonthlyAutoReloadSpent(env, scopeId, periodKey),
  ]);

  return toAutoReloadView(updated, periodKey, ledgerMonthlySpent);
}

export interface CreditPrepaidTopUpInput {
  scopeId?: string;
  userId?: string | null;
  packUsd: AiConfirmedTopupPackUsd;
  creditMicroUsd?: number;
  /** Unique idempotency key (e.g. `billing:session:<cs_id>`). */
  idempotencyKey: string;
  kind?: "prepaid_topup" | "auto_reload";
  /**
   * When `kind === "auto_reload"`, enforce `auto_reload_enabled = 1` and the
   * monthly cap atomically against `ai_credit_ledger` (default `true`).
   * Set `false` ONLY when ingesting already-paid confirmed grants from trusted
   * `BillingGate GET /ai/topups` so paid grants are never dropped or poison sync.
   */
  enforceAutoReloadCap?: boolean;
  metadata?: Record<string, unknown>;
  /** Effective purchase timestamp for the immutable ledger and billing month. */
  now?: number;
  /** Live ingestion time for deciding which reservations are still active. */
  reconcileNow?: number;
}

export interface CreditPrepaidTopUpResult {
  credited: boolean;
  duplicate: boolean;
  ledgerId: string;
  creditMicroUsd: number;
  prepaidBalanceMicroUsd: number;
}

/**
 * Atomically and idempotently credit a `$10` or `$24` prepaid top-up (or
 * auto-reload) into `ai_credit_accounts` and append an immutable ledger row.
 *
 * Replays with the same `idempotencyKey` NEVER double-credit, even under
 * concurrent webhook deliveries. For `kind === "auto_reload"`, atomically
 * enforces `auto_reload_enabled = 1` and the monthly purchase cap in billed USD.
 */
export async function creditPrepaidTopUp(
  env: Env,
  input: CreditPrepaidTopUpInput,
): Promise<CreditPrepaidTopUpResult> {
  const scopeId = input.scopeId ?? DEFAULT_CREDIT_SCOPE;
  const now = input.now ?? Date.now();
  const reconcileNow = input.reconcileNow ?? now;
  const periodKey = utcPeriodKey(now);
  const kind = input.kind ?? "prepaid_topup";
  const chargeMicroUsd = input.packUsd * MICRO_USD_PER_USD;
  const creditMicroUsd =
    input.creditMicroUsd ?? expectedCreditMicroUsdForPackUsd(input.packUsd);

  if (!Number.isSafeInteger(creditMicroUsd) || creditMicroUsd <= 0) {
    throw new ApiError(
      "bad_request",
      "creditMicroUsd must be a positive safe integer",
    );
  }
  if (!input.idempotencyKey.trim()) {
    throw new ApiError("bad_request", "idempotencyKey is required");
  }

  const ledgerId = `led_${newId()}`;
  const metaJson = JSON.stringify({
    ...(input.metadata ?? {}),
    packUsd: input.packUsd,
  });

  if (kind === "auto_reload") {
    const enforceCap = input.enforceAutoReloadCap !== false;
    // Monthly auto-reload purchase spend is derived atomically from immutable
    // `ai_credit_ledger` (billed packUsd * $1, never discounted credit value),
    // and `auto_reload_month` never rolls backwards.
    const insertLedgerStmt = enforceCap
      ? env.DB.prepare(
          `INSERT OR IGNORE INTO ai_credit_ledger (
            id, scope_id, user_id, kind, period_key,
            amount_micro_usd, included_delta_micro_usd, prepaid_delta_micro_usd,
            idempotency_key, metadata_json, created_at
          )
          SELECT
            ?1, ac.scope_id, ?2, 'auto_reload', ?3,
            ?4, 0, ?4,
            ?5, ?6, ?7
          FROM ai_credit_accounts ac
          WHERE ac.scope_id = ?8
            AND ac.auto_reload_enabled = 1
            AND ac.auto_reload_pack_usd IN (10, 24)
            AND ?10 IN (10, 24)
            AND (
              COALESCE((
                SELECT SUM(
                  COALESCE(CAST(json_extract(l.metadata_json, '$.packUsd') AS INTEGER) * 1000000, l.amount_micro_usd)
                )
                FROM ai_credit_ledger l
                WHERE l.scope_id = ac.scope_id
                  AND l.kind = 'auto_reload'
                  AND l.period_key = ?3
              ), 0) + ?9
            ) <= ac.auto_reload_monthly_cap_micro_usd
          RETURNING id`,
        ).bind(
          ledgerId,
          input.userId ?? null,
          periodKey,
          creditMicroUsd,
          input.idempotencyKey,
          metaJson,
          now,
          scopeId,
          chargeMicroUsd,
          input.packUsd,
        )
      : env.DB.prepare(
          `INSERT OR IGNORE INTO ai_credit_ledger (
            id, scope_id, user_id, kind, period_key,
            amount_micro_usd, included_delta_micro_usd, prepaid_delta_micro_usd,
            idempotency_key, metadata_json, created_at
          ) VALUES (?1, ?2, ?3, 'auto_reload', ?4, ?5, 0, ?5, ?6, ?7, ?8)
          RETURNING id`,
        ).bind(
          ledgerId,
          scopeId,
          input.userId ?? null,
          periodKey,
          creditMicroUsd,
          input.idempotencyKey,
          metaJson,
          now,
        );

    const batch = await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO ai_credit_accounts (
          scope_id, prepaid_balance_micro_usd,
          auto_reload_enabled, auto_reload_threshold_micro_usd,
          auto_reload_pack_usd, auto_reload_monthly_cap_micro_usd,
          auto_reload_month, auto_reload_month_spent_micro_usd, updated_at
        ) VALUES (?1, 0, 0, ?2, ?3, ?4, ?5, 0, ?6)`,
      ).bind(
        scopeId,
        AI_CREDIT_AUTO_RELOAD_DEFAULTS.thresholdMicroUsd,
        AI_CREDIT_AUTO_RELOAD_DEFAULTS.packUsd,
        AI_CREDIT_AUTO_RELOAD_DEFAULTS.monthlyCapMicroUsd,
        periodKey,
        now,
      ),
      insertLedgerStmt,
      env.DB.prepare(RECONCILE_PREPAID).bind(scopeId, ledgerId, reconcileNow),
      env.DB.prepare(
        `UPDATE ai_credit_accounts
         SET prepaid_balance_micro_usd = prepaid_balance_micro_usd + ?1,
             auto_reload_month = CASE
               WHEN ?2 >= COALESCE(auto_reload_month, '') THEN ?2
               ELSE auto_reload_month
             END,
             auto_reload_month_spent_micro_usd = COALESCE((
               SELECT SUM(
                 COALESCE(CAST(json_extract(l.metadata_json, '$.packUsd') AS INTEGER) * 1000000, l.amount_micro_usd)
               )
               FROM ai_credit_ledger l
               WHERE l.scope_id = ai_credit_accounts.scope_id
                 AND l.kind = 'auto_reload'
                 AND l.period_key = CASE
                   WHEN ?2 >= COALESCE(ai_credit_accounts.auto_reload_month, '') THEN ?2
                   ELSE ai_credit_accounts.auto_reload_month
                 END
             ), 0),
             updated_at = ?3
         WHERE scope_id = ?4
           AND EXISTS (SELECT 1 FROM ai_credit_ledger WHERE id = ?5)`,
      ).bind(creditMicroUsd, periodKey, now, scopeId, ledgerId),
    ]);

    const inserted = batch[1]?.results[0] as { id: string } | undefined;
    if (inserted) {
      const acc = await env.DB.prepare(
        "SELECT prepaid_balance_micro_usd FROM ai_credit_accounts WHERE scope_id = ?1",
      )
        .bind(scopeId)
        .first<{ prepaid_balance_micro_usd: number }>();
      return {
        credited: true,
        duplicate: false,
        ledgerId: inserted.id,
        creditMicroUsd,
        prepaidBalanceMicroUsd:
          acc?.prepaid_balance_micro_usd ?? creditMicroUsd,
      };
    }

    // Either duplicate idempotencyKey OR auto-reload disabled/cap reached.
    const [existing, acc, ledgerSpent] = await Promise.all([
      env.DB.prepare(
        "SELECT id, amount_micro_usd FROM ai_credit_ledger WHERE idempotency_key = ?1",
      )
        .bind(input.idempotencyKey)
        .first<{ id: string; amount_micro_usd: number }>(),
      env.DB.prepare("SELECT * FROM ai_credit_accounts WHERE scope_id = ?1")
        .bind(scopeId)
        .first<AccountRow>(),
      readMonthlyAutoReloadSpent(env, scopeId, periodKey),
    ]);

    if (existing) {
      return {
        credited: false,
        duplicate: true,
        ledgerId: existing.id,
        creditMicroUsd: existing.amount_micro_usd,
        prepaidBalanceMicroUsd: acc?.prepaid_balance_micro_usd ?? 0,
      };
    }

    const ar = toAutoReloadView(acc, periodKey, ledgerSpent);
    if (
      !isAiCreditPackUsd(input.packUsd) ||
      (acc && !isAiCreditPackUsd(acc.auto_reload_pack_usd))
    ) {
      throw new ApiError(
        "conflict",
        "Auto-reload is paused until a current credit pack ($10 or $24) is selected.",
        {
          reason: "auto_reload_legacy_pack",
          packUsd:
            acc && !isAiCreditPackUsd(acc.auto_reload_pack_usd)
              ? acc.auto_reload_pack_usd
              : input.packUsd,
          monthlyCapMicroUsd: ar.monthlyCapMicroUsd,
          monthlySpentMicroUsd: ar.monthlySpentMicroUsd,
          requestedMicroUsd: creditMicroUsd,
        },
      );
    }
    throw new ApiError(
      "conflict",
      ar.enabled
        ? "Auto-reload monthly cap reached."
        : "Auto-reload is disabled.",
      {
        reason: ar.enabled ? "auto_reload_cap_reached" : "auto_reload_disabled",
        monthlyCapMicroUsd: ar.monthlyCapMicroUsd,
        monthlySpentMicroUsd: ar.monthlySpentMicroUsd,
        requestedMicroUsd: creditMicroUsd,
      },
    );
  }

  // Standard one-time prepaid top-up (`prepaid_topup`): atomic + idempotent.
  const batch = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO ai_credit_accounts (
        scope_id, prepaid_balance_micro_usd,
        auto_reload_enabled, auto_reload_threshold_micro_usd,
        auto_reload_pack_usd, auto_reload_monthly_cap_micro_usd,
        auto_reload_month, auto_reload_month_spent_micro_usd, updated_at
      ) VALUES (?1, 0, 0, ?2, ?3, ?4, ?5, 0, ?6)`,
    ).bind(
      scopeId,
      AI_CREDIT_AUTO_RELOAD_DEFAULTS.thresholdMicroUsd,
      AI_CREDIT_AUTO_RELOAD_DEFAULTS.packUsd,
      AI_CREDIT_AUTO_RELOAD_DEFAULTS.monthlyCapMicroUsd,
      periodKey,
      now,
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO ai_credit_ledger (
        id, scope_id, user_id, kind, period_key,
        amount_micro_usd, included_delta_micro_usd, prepaid_delta_micro_usd,
        idempotency_key, metadata_json, created_at
      ) VALUES (?1, ?2, ?3, 'prepaid_topup', ?4, ?5, 0, ?5, ?6, ?7, ?8)
      RETURNING id`,
    ).bind(
      ledgerId,
      scopeId,
      input.userId ?? null,
      periodKey,
      creditMicroUsd,
      input.idempotencyKey,
      metaJson,
      now,
    ),
    env.DB.prepare(RECONCILE_PREPAID).bind(scopeId, ledgerId, reconcileNow),
    env.DB.prepare(
      `UPDATE ai_credit_accounts
       SET prepaid_balance_micro_usd = prepaid_balance_micro_usd + ?1,
           updated_at = ?2
       WHERE scope_id = ?3
         AND EXISTS (SELECT 1 FROM ai_credit_ledger WHERE id = ?4)`,
    ).bind(creditMicroUsd, now, scopeId, ledgerId),
  ]);

  const inserted = batch[1]?.results[0] as { id: string } | undefined;
  const acc = await env.DB.prepare(
    "SELECT prepaid_balance_micro_usd FROM ai_credit_accounts WHERE scope_id = ?1",
  )
    .bind(scopeId)
    .first<{ prepaid_balance_micro_usd: number }>();

  if (inserted) {
    return {
      credited: true,
      duplicate: false,
      ledgerId: inserted.id,
      creditMicroUsd,
      prepaidBalanceMicroUsd: acc?.prepaid_balance_micro_usd ?? creditMicroUsd,
    };
  }

  const existing = await env.DB.prepare(
    "SELECT id, amount_micro_usd FROM ai_credit_ledger WHERE idempotency_key = ?1",
  )
    .bind(input.idempotencyKey)
    .first<{ id: string; amount_micro_usd: number }>();

  return {
    credited: false,
    duplicate: true,
    ledgerId: existing?.id ?? ledgerId,
    creditMicroUsd: existing?.amount_micro_usd ?? creditMicroUsd,
    prepaidBalanceMicroUsd: acc?.prepaid_balance_micro_usd ?? 0,
  };
}
