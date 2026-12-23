// Hosted Built-in Agents AI credits (#5212): micro-USD precision constants,
// per-plan monthly allowance schedules, prepaid top-up packs, auto-reload
// configuration, and API payload schemas.
//
// All monetary amounts are stored and exchanged as exact integer micro-USD
// ($1.00 = 1_000_000 micro-USD). Never floating-point money.
import { z } from "zod";
import { BillingQuoteSchema, BillingTierSchema } from "./billing.js";

/** Integer micro-USD per 1 US dollar ($1.00 = 1_000_000 micro-USD). */
export const MICRO_USD_PER_USD = 1_000_000 as const;

/**
 * Integer micro-USD per 1 user-facing AI credit (1 credit = 1 DeepSeek v4.1
 * Flash response = $0.005 = 5_000 micro-USD; locked on kKXGob6sk1rSPgAh).
 */
export const MICRO_USD_PER_AI_CREDIT = 5_000 as const;

/**
 * User-facing integer credit weight per model family (locked by Offer v2 on
 * H4NzGjBNY5aJ1Rk4 / #5413): DeepSeek = 1, Luna = 1, Terra = 4, Sonnet = 8.
 */
export const AI_MODEL_CREDIT_WEIGHTS = {
  deepseek: 1,
  luna: 1,
  terra: 4,
  sonnet: 8,
} as const;
export type AiModelCreditFamily = keyof typeof AI_MODEL_CREDIT_WEIGHTS;

export const AiModelCreditWeightsSchema = z.object({
  deepseek: z.number().int().positive(),
  luna: z.number().int().positive(),
  terra: z.number().int().positive(),
  sonnet: z.number().int().positive(),
});

/** Convert an integer micro-USD balance into whole user-facing AI credits (floored, never negative). */
export function microUsdToCredits(microUsd: number): number {
  if (!Number.isFinite(microUsd) || microUsd <= 0) return 0;
  return Math.floor(microUsd / MICRO_USD_PER_AI_CREDIT);
}

/** Default hosted AI model for Phase 1 (#5211 / #5212). */
export const HOSTED_AI_DEFAULT_MODEL =
  "@cf/deepseek-ai/deepseek-v4.1-flash-1214" as const;

/** Supported prepaid credit packs in whole USD ($10 and $24, Offer v2 #5413). */
export const AI_CREDIT_PACK_USD_VALUES = [10, 24] as const;
export const AiCreditPackUsdSchema = z.union([z.literal(10), z.literal(24)]);
export type AiCreditPackUsd = z.infer<typeof AiCreditPackUsdSchema>;

/** True for current Offer v2 prepaid/auto-reload pack tiers ($10 or $24). */
export function isAiCreditPackUsd(value: number): value is AiCreditPackUsd {
  return value === 10 || value === 24;
}

/** Grandfathered legacy pack tiers ($5 / $20) accepted on confirmed top-up sync only. */
export const AiConfirmedTopupPackUsdSchema = z.union([
  z.literal(5),
  z.literal(10),
  z.literal(20),
  z.literal(24),
]);
export type AiConfirmedTopupPackUsd = z.infer<
  typeof AiConfirmedTopupPackUsdSchema
>;

export interface AiCreditPackSpec {
  packUsd: AiCreditPackUsd;
  amountCents: number;
  creditMicroUsd: number;
  packCredits: number;
  label: string;
}

export const AI_CREDIT_PACKS: readonly AiCreditPackSpec[] = [
  {
    packUsd: 10,
    amountCents: 1000,
    creditMicroUsd: 1_500 * MICRO_USD_PER_AI_CREDIT,
    packCredits: 1_500,
    label: "1,500 Hosted AI Credits ($10)",
  },
  {
    packUsd: 24,
    amountCents: 2400,
    creditMicroUsd: 4_000 * MICRO_USD_PER_AI_CREDIT,
    packCredits: 4_000,
    label: "4,000 Hosted AI Credits ($24)",
  },
] as const;

/** Look up the canonical Offer v2 credit pack specification for a pack USD tier. */
export function getAiCreditPack(packUsd: AiCreditPackUsd): AiCreditPackSpec {
  return (
    AI_CREDIT_PACKS.find((p) => p.packUsd === packUsd) ?? AI_CREDIT_PACKS[0]
  );
}

/** Expected credit value (micro-USD) for any confirmed top-up pack, including grandfathered legacy $5/$20 grants. */
export function expectedCreditMicroUsdForPackUsd(
  packUsd: AiConfirmedTopupPackUsd,
): number {
  if (packUsd === 5) return 5 * MICRO_USD_PER_USD;
  if (packUsd === 20) return 20 * MICRO_USD_PER_USD;
  return getAiCreditPack(packUsd).creditMicroUsd;
}

/** Default auto-reload preferences (disabled = $0 overage cap until an admin opts in). */
export const AI_CREDIT_AUTO_RELOAD_DEFAULTS = {
  enabled: false,
  /** $1.00 threshold in micro-USD (200 credits). */
  thresholdMicroUsd: 1 * MICRO_USD_PER_USD,
  packUsd: 10 as AiCreditPackUsd,
  /** $24.00 default monthly purchase cap in micro-USD (covers one $24 pack). */
  monthlyCapMicroUsd: 24 * MICRO_USD_PER_USD,
} as const;

/** Bounds for auto-reload preferences. */
export const AI_CREDIT_AUTO_RELOAD_BOUNDS = {
  minThresholdMicroUsd: 100_000, // $0.10
  maxThresholdMicroUsd: 50 * MICRO_USD_PER_USD, // $50.00
  minMonthlyCapMicroUsd: 10 * MICRO_USD_PER_USD, // $10.00
  maxMonthlyCapMicroUsd: 500 * MICRO_USD_PER_USD, // $500.00
} as const;

/** POST R.billingAiCreditsCheckout body. */
export const AiCreditsCheckoutInputSchema = z.strictObject({
  packUsd: AiCreditPackUsdSchema,
  /** The confirmed offer's quote (#5702), as on R.billingCheckout. */
  quote: BillingQuoteSchema.optional(),
});
export type AiCreditsCheckoutInput = z.infer<
  typeof AiCreditsCheckoutInputSchema
>;

/** POST R.billingAiCreditsCheckout response. */
export const AiCreditsCheckoutResponseSchema = z.object({
  url: z.string(),
  sessionId: z.string().optional(),
  packUsd: AiCreditPackUsdSchema,
  creditMicroUsd: z.number().int().positive(),
  packCredits: z.number().int().positive(),
});
export type AiCreditsCheckoutResponse = z.infer<
  typeof AiCreditsCheckoutResponseSchema
>;

/** One confirmed prepaid credit grant returned by BillingGate GET /ai/topups. */
export const BillingConfirmedAiTopupSchema = z.object({
  grantId: z.string().min(1).max(128),
  packUsd: AiConfirmedTopupPackUsdSchema,
  creditMicroUsd: z.number().int().positive().optional(),
  kind: z.enum(["prepaid_topup", "auto_reload"]).optional(),
  sessionId: z.string().min(1).max(128).optional(),
  eventId: z.string().min(1).max(128).optional(),
  userId: z.string().min(1).max(128).nullable().optional(),
  createdAt: z.number().int().positive().optional(),
});
export type BillingConfirmedAiTopup = z.infer<
  typeof BillingConfirmedAiTopupSchema
>;

/** BillingGate GET /ai/topups answer envelope. */
export const BillingConfirmedAiTopupsResponseSchema = z.object({
  grants: z.array(BillingConfirmedAiTopupSchema),
});
export type BillingConfirmedAiTopupsResponse = z.infer<
  typeof BillingConfirmedAiTopupsResponseSchema
>;

/** POST R.billingAiCreditsSync response. */
export const AiCreditsSyncResponseSchema = z.object({
  synced: z.literal(true),
  appliedCount: z.number().int().nonnegative(),
  duplicateCount: z.number().int().nonnegative(),
  creditedMicroUsd: z.number().int().nonnegative(),
  prepaidBalanceMicroUsd: z.number().int().nonnegative(),
});
export type AiCreditsSyncResponse = z.infer<typeof AiCreditsSyncResponseSchema>;

/**
 * PATCH R.billingAiCreditsAutoReload body.
 * Turning auto-reload on requires a mandatory monthly cap at least as large as
 * one reload pack so runaway charges are impossible.
 */
export const AiCreditsAutoReloadPatchSchema = z
  .strictObject({
    enabled: z.boolean(),
    thresholdMicroUsd: z
      .number()
      .int()
      .min(AI_CREDIT_AUTO_RELOAD_BOUNDS.minThresholdMicroUsd)
      .max(AI_CREDIT_AUTO_RELOAD_BOUNDS.maxThresholdMicroUsd)
      .optional(),
    packUsd: AiCreditPackUsdSchema.optional(),
    monthlyCapMicroUsd: z
      .number()
      .int()
      .min(AI_CREDIT_AUTO_RELOAD_BOUNDS.minMonthlyCapMicroUsd)
      .max(AI_CREDIT_AUTO_RELOAD_BOUNDS.maxMonthlyCapMicroUsd)
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.enabled && v.monthlyCapMicroUsd === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["monthlyCapMicroUsd"],
        message: "monthlyCapMicroUsd is required when enabling auto-reload",
      });
    }
    if (
      v.monthlyCapMicroUsd !== undefined &&
      v.packUsd !== undefined &&
      v.monthlyCapMicroUsd < v.packUsd * MICRO_USD_PER_USD
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["monthlyCapMicroUsd"],
        message: "monthlyCapMicroUsd must be at least one reload pack",
      });
    }
  });
export type AiCreditsAutoReloadPatch = z.infer<
  typeof AiCreditsAutoReloadPatchSchema
>;

export const AiCreditsAutoReloadViewSchema = z.object({
  enabled: z.boolean(),
  thresholdMicroUsd: z.number().int().nonnegative(),
  packUsd: AiConfirmedTopupPackUsdSchema,
  monthlyCapMicroUsd: z.number().int().positive(),
  monthlySpentMicroUsd: z.number().int().nonnegative(),
  monthlyPeriodKey: z.string().regex(/^\d{4}-\d{2}$/),
  /** True when a retired legacy $5/$20 pack is stored and requires explicit $10/$24 re-selection. */
  requiresPackSelection: z.boolean().optional(),
});
export type AiCreditsAutoReloadView = z.infer<
  typeof AiCreditsAutoReloadViewSchema
>;

export const AiCreditLedgerKindSchema = z.enum([
  "turn_usage",
  "prepaid_topup",
  "auto_reload",
  "allowance_grant",
  "adjustment",
]);
export type AiCreditLedgerKind = z.infer<typeof AiCreditLedgerKindSchema>;

export const AiCreditsLedgerEntrySchema = z.object({
  id: z.string(),
  kind: AiCreditLedgerKindSchema,
  periodKey: z.string().regex(/^\d{4}-\d{2}$/),
  userId: z.string().nullable(),
  model: z.string().nullable(),
  tariffVersion: z.string().nullable(),
  inputTokens: z.number().int().nonnegative().nullable(),
  cachedInputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  amountMicroUsd: z.number().int(),
  includedDeltaMicroUsd: z.number().int(),
  prepaidDeltaMicroUsd: z.number().int(),
  createdAt: z.string(),
});
export type AiCreditsLedgerEntry = z.infer<typeof AiCreditsLedgerEntrySchema>;

/** GET R.billingAiCredits response for Settings -> Plan & Billing. */
export const AiCreditsViewSchema = z.object({
  hosted: z.boolean(),
  unmetered: z.boolean(),
  planTier: BillingTierSchema,
  seatCount: z.number().int().min(1),
  periodKey: z.string().regex(/^\d{4}-\d{2}$/),
  monthlyAllowanceMicroUsd: z.number().int().nonnegative(),
  includedUsedMicroUsd: z.number().int().nonnegative(),
  includedRemainingMicroUsd: z.number().int().nonnegative(),
  prepaidBalanceMicroUsd: z.number().int().nonnegative(),
  reservedMicroUsd: z.number().int().nonnegative(),
  availableMicroUsd: z.number().int().nonnegative(),
  includedCredits: z.number().int().nonnegative(),
  includedRemainingCredits: z.number().int().nonnegative(),
  prepaidCredits: z.number().int().nonnegative(),
  totalRemainingCredits: z.number().int().nonnegative(),
  modelCreditWeights: AiModelCreditWeightsSchema,
  autoReload: AiCreditsAutoReloadViewSchema,
  packs: z.array(
    z.object({
      packUsd: AiCreditPackUsdSchema,
      amountCents: z.number().int().positive(),
      creditMicroUsd: z.number().int().positive(),
      packCredits: z.number().int().positive(),
      label: z.string(),
    }),
  ),
  recentLedger: z.array(AiCreditsLedgerEntrySchema),
});
export type AiCreditsView = z.infer<typeof AiCreditsViewSchema>;

/** Structured details on HTTP 402 `hosted_ai_credits_exhausted`. */
export const HostedAiCreditsExhaustedDetailsSchema = z.object({
  remainingMicroUsd: z.number().int().nonnegative(),
  includedRemainingMicroUsd: z.number().int().nonnegative(),
  prepaidBalanceMicroUsd: z.number().int().nonnegative(),
  reservedMicroUsd: z.number().int().nonnegative(),
  includedRemainingCredits: z.number().int().nonnegative(),
  prepaidCredits: z.number().int().nonnegative(),
  totalRemainingCredits: z.number().int().nonnegative(),
  planTier: BillingTierSchema,
  periodKey: z.string().regex(/^\d{4}-\d{2}$/),
  canTopUp: z.boolean(),
  canUpgrade: z.boolean(),
  byoHarnessHint: z.string(),
});
export type HostedAiCreditsExhaustedDetails = z.infer<
  typeof HostedAiCreditsExhaustedDetailsSchema
>;

/** #5579 Personal view. All amounts are exact, including partial credits. */
export const PersonalAiCreditsSchema = z.strictObject({
  periodKey: z.string().regex(/^\d{4}-\d{2}$/),
  resetsAt: z.int().nonnegative(),
  monthlyAllowanceMicroUsd: z.int().nonnegative(),
  includedRemainingMicroUsd: z.int().nonnegative(),
  assignedMicroUsd: z.int().nonnegative(),
  reservedMicroUsd: z.int().nonnegative(),
  availableMicroUsd: z.int().nonnegative(),
  workspaceLimited: z.boolean(),
});
export type PersonalAiCredits = z.infer<typeof PersonalAiCreditsSchema>;
