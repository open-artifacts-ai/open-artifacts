import { z } from "zod";
import { BillingTierSchema } from "./hosted/billing.js";

// #5711: bring your own model key. One workspace credential, managed by
// owners and admins. The key is write-only: no schema here that a server
// answers with has a field for it.

export const BYOK_PROVIDERS = [
  "anthropic",
  "openai",
  "openrouter",
  "custom",
] as const;
export const ByokProviderSchema = z.enum(BYOK_PROVIDERS);
export type ByokProvider = z.infer<typeof ByokProviderSchema>;

export type ByokModel = { id: string; label: string };
export type ByokProviderInfo = {
  id: ByokProvider;
  label: string;
  /** The pinned API base; null for `custom`, whose endpoint the admin enters. */
  endpoint: string | null;
  /** Suggested models, the default first. Any other model ID is accepted too. */
  models: ByokModel[];
};

/** Curated defaults. A model ID outside the list is always allowed. */
export const BYOK_CATALOG: readonly ByokProviderInfo[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    endpoint: "https://api.anthropic.com/v1",
    models: [
      { id: "claude-opus-5-6", label: "Claude Opus 5.6" },
      { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
    ],
  },
  {
    id: "openai",
    label: "OpenAI",
    endpoint: "https://api.openai.com/v1",
    models: [
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
      { id: "gpt-6-luna", label: "GPT-6 Luna" },
    ],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    endpoint: "https://openrouter.ai/api/v1",
    models: [
      { id: "anthropic/claude-opus-5.6", label: "Claude Opus 5.6" },
      { id: "anthropic/claude-sonnet-5.6", label: "Claude Sonnet 5.6" },
      { id: "openai/gpt-6.1-terra", label: "GPT-6.1 Terra" },
      { id: "openai/gpt-6-luna", label: "GPT-6 Luna" },
    ],
  },
  {
    id: "custom",
    label: "Custom (OpenAI compatible)",
    endpoint: null,
    models: [],
  },
];

/** Printable ASCII with no spaces: safe as a header value on every provider. */
export const ByokApiKeySchema = z
  .string()
  .trim()
  .min(8)
  .max(512)
  .regex(/^[\x21-\x7e]+$/);
export const ByokModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9@~][A-Za-z0-9._:/@~+-]*$/);
const endpoint = z.string().trim().min(1).max(2048);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

type Target = { provider: ByokProvider; endpoint?: string };
/** Only `custom` takes an endpoint; the others are pinned. */
const endpointRule = (v: Target) =>
  (v.provider === "custom") === (v.endpoint !== undefined);
const ENDPOINT_RULE = {
  path: ["endpoint"],
  message: "Only a custom provider takes an endpoint, and it needs one",
};

const config = {
  provider: ByokProviderSchema,
  endpoint: endpoint.optional(),
  model: ByokModelIdSchema,
  /** Leave out to keep the stored key (same provider and endpoint only). */
  apiKey: ByokApiKeySchema.optional(),
  /** Opt in: retry a 429 or 5xx on Open Artifacts credits. Off by default. */
  fallbackToOaCredits: z.boolean().default(false),
  /** The revision this change was made from; 0 when nothing was ever saved. */
  revision,
};

/** PUT R.aiByok. `assertion` answers POST R.aiByokChallenge for the same change. */
export const ByokPutInputSchema = z
  .strictObject({ ...config, assertion: z.unknown().optional() })
  .refine(endpointRule, ENDPOINT_RULE);
export type ByokPutInput = z.infer<typeof ByokPutInputSchema>;

/** DELETE R.aiByok. */
export const ByokDeleteInputSchema = z.strictObject({
  revision,
  assertion: z.unknown().optional(),
});
export type ByokDeleteInput = z.infer<typeof ByokDeleteInputSchema>;

/** POST R.aiByokChallenge: the exact change the passkey approves. */
export const ByokChallengeInputSchema = z.discriminatedUnion("action", [
  z
    .strictObject({ action: z.literal("save"), ...config })
    .refine(endpointRule, ENDPOINT_RULE),
  z.strictObject({ action: z.literal("remove"), revision }),
]);
export type ByokChallengeInput = z.infer<typeof ByokChallengeInputSchema>;

/**
 * POST R.aiByokTest. With `apiKey`: the unsaved key against the provider named
 * beside it. Without: the stored key, which only ever goes to its own stored
 * endpoint, so naming a provider or an endpoint is refused.
 */
export const ByokTestInputSchema = z.union([
  z
    .strictObject({
      apiKey: ByokApiKeySchema,
      provider: ByokProviderSchema,
      endpoint: endpoint.optional(),
      model: ByokModelIdSchema,
    })
    .refine(endpointRule, ENDPOINT_RULE),
  z.strictObject({ model: ByokModelIdSchema.optional() }),
]);
export type ByokTestInput = z.infer<typeof ByokTestInputSchema>;

export const ByokTestOutcomeSchema = z.enum([
  "ok",
  "invalid_key",
  "model_not_found",
  "rate_limited",
  "rejected",
  "provider_error",
  "timeout",
  "blocked",
  "unreachable",
]);
export type ByokTestOutcome = z.infer<typeof ByokTestOutcomeSchema>;
/** The message is ours; a provider's own words are never passed on. */
export const ByokTestResultSchema = z.object({
  ok: z.boolean(),
  outcome: ByokTestOutcomeSchema,
  message: z.string(),
});
export type ByokTestResult = z.infer<typeof ByokTestResultSchema>;

export const ByokEligibilitySchema = z.object({
  eligible: z.boolean(),
  reason: z.enum([
    "self_hosted",
    "paid_plan",
    "needs_paid_plan",
    "plan_inactive",
  ]),
  /** Null on a self-hosted instance. */
  tier: BillingTierSchema.nullable(),
});
export type ByokEligibility = z.infer<typeof ByokEligibilitySchema>;

/** Non-secret summary for workspace members and composers. Never contains endpoint or key info. */
export const ByokPublicSummarySchema = z.object({
  provider: ByokProviderSchema,
  model: z.string(),
});
export type ByokPublicSummary = z.infer<typeof ByokPublicSummarySchema>;

export const AiTurnPayerSchema = z.enum(["oa", "byok", "oa_fallback"]);
export type AiTurnPayer = z.infer<typeof AiTurnPayerSchema>;

export const ByokFallbackReasonSchema = z.enum([
  "rate_limited",
  "provider_error",
  "timeout",
]);
export type ByokFallbackReason = z.infer<typeof ByokFallbackReasonSchema>;

/** GET R.aiByok, and the answer to a save or a removal. Never the key. */
export const ByokSettingsSchema = z.object({
  configured: z.boolean(),
  /** Goes up with every change, removals included. 0: nothing was ever saved. */
  revision,
  provider: ByokProviderSchema.nullable(),
  endpoint: z.string().nullable(),
  model: z.string().nullable(),
  /** The key's last four characters; null for a key under 16 characters. */
  keyLast4: z.string().length(4).nullable(),
  fallbackToOaCredits: z.boolean(),
  updatedAt: z.string().nullable(),
  /** False: this server has no encryption key yet, so nothing can be saved. */
  storageReady: z.boolean(),
  eligibility: ByokEligibilitySchema,
  providers: z.array(
    z.object({
      id: ByokProviderSchema,
      label: z.string(),
      endpoint: z.string().nullable(),
      models: z.array(z.object({ id: z.string(), label: z.string() })),
    }),
  ),
});
export type ByokSettings = z.infer<typeof ByokSettingsSchema>;
