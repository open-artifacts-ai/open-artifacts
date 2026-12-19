// Hosted Built-in Agents AI credits (#5212): micro-USD precision constants,
// per-plan monthly allowance schedules, prepaid top-up packs, auto-reload
// configuration, and API payload schemas.
//
// All monetary amounts are stored and exchanged as exact integer micro-USD
// ($1.00 = 1_000_000 micro-USD). Never floating-point money.
import { z } from "zod";
import { BillingTierSchema } from "./billing.js";

/** Integer micro-USD per 1 US dollar ($1.00 = 1_000_000 micro-USD). */
export const MICRO_USD_PER_USD = 1_000_000 as const;

/** Default hosted Workers AI model for Phase 1 (#5211 / #5212). */
export const HOSTED_AI_DEFAULT_MODEL =
  "@cf/deepseek-ai/deepseek-v4.1-flash-1214" as const;

/** Supported prepaid Stripe Checkout credit packs in whole USD ($5 and $20). */
export const AI_CREDIT_PACK_USD_VALUES = [5, 20] as const;
export const AiCreditPackUsdSchema = z.union([z.literal(5), z.literal(20)]);
export type AiCreditPackUsd = z.infer<typeof AiCreditPackUsdSchema>;

export interface AiCreditPackSpec {
  packUsd: AiCreditPackUsd;
  amountCents: number;
  creditMicroUsd: number;
  label: string;
}

export const AI_CREDIT_PACKS: readonly AiCreditPackSpec[] = [
  {
    packUsd: 5,
    amountCents: 500,
    creditMicroUsd: 5 * MICRO_USD_PER_USD,
    label: "$5 Hosted AI Credit Pack",
  },
  {
    packUsd: 20,
    amountCents: 2000,
    creditMicroUsd: 20 * MICRO_USD_PER_USD,
    label: "$20 Hosted AI Credit Pack",
  },
] as const;

/** Default auto-reload preferences (disabled until an admin opts in). */
export const AI_CREDIT_AUTO_RELOAD_DEFAULTS = {
  enabled: false,
  /** $1.00 threshold in micro-USD. */
  thresholdMicroUsd: 1 * MICRO_USD_PER_USD,
  packUsd: 5 as AiCreditPackUsd,
  /** $20.00 default monthly cap in micro-USD. */
  monthlyCapMicroUsd: 20 * MICRO_USD_PER_USD,
} as const;

/** Bounds for auto-reload preferences. */
export const AI_CREDIT_AUTO_RELOAD_BOUNDS = {
  minThresholdMicroUsd: 100_000, // $0.10
  maxThresholdMicroUsd: 50 * MICRO_USD_PER_USD, // $50.00
  minMonthlyCapMicroUsd: 5 * MICRO_USD_PER_USD, // $5.00
  maxMonthlyCapMicroUsd: 500 * MICRO_USD_PER_USD, // $500.00
} as const;

/** POST R.billingAiCreditsCheckout body. */
export const AiCreditsCheckoutInputSchema = z.strictObject({
  packUsd: AiCreditPackUsdSchema,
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
});
export type AiCreditsCheckoutResponse = z.infer<
  typeof AiCreditsCheckoutResponseSchema
>;

/** One confirmed prepaid credit grant returned by BillingGate GET /ai/topups. */
export const BillingConfirmedAiTopupSchema = z.object({
  grantId: z.string().min(1).max(128),
  packUsd: AiCreditPackUsdSchema,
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
  packUsd: AiCreditPackUsdSchema,
  monthlyCapMicroUsd: z.number().int().positive(),
  monthlySpentMicroUsd: z.number().int().nonnegative(),
  monthlyPeriodKey: z.string().regex(/^\d{4}-\d{2}$/),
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
  autoReload: AiCreditsAutoReloadViewSchema,
  packs: z.array(
    z.object({
      packUsd: AiCreditPackUsdSchema,
      amountCents: z.number().int().positive(),
      creditMicroUsd: z.number().int().positive(),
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
  planTier: BillingTierSchema,
  periodKey: z.string().regex(/^\d{4}-\d{2}$/),
  canTopUp: z.boolean(),
  canUpgrade: z.boolean(),
  byoHarnessHint: z.string(),
});
export type HostedAiCreditsExhaustedDetails = z.infer<
  typeof HostedAiCreditsExhaustedDetailsSchema
>;
