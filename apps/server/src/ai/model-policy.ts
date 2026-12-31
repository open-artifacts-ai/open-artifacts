import {
  AI_FRONTIER_MODELS_FLAG,
  type AssistantModelPref,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  type HostedAiModel,
  HostedAiModelSchema,
  type RuntimeFlags,
} from "@oa/shared";
import { billingOn } from "../billing/plan.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { type FlagUser, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { resolvePlanForCredits } from "./credits.js";
import { isModel } from "./models.js";

/** True when evaluated flags allow non-default hosted frontier models (#6142). */
export function isFrontierModelsEnabledInFlags(
  flags: Partial<RuntimeFlags> | null | undefined,
): boolean {
  return Boolean(
    flags?.[HOSTED_AI_FLAG] === true &&
      flags?.[AI_FRONTIER_MODELS_FLAG] === true,
  );
}

/** Fail-closed evaluation of `ai.frontier_models` (also requires `agents.hosted_ai`). */
export async function isFrontierModelsEnabled(
  env: Env,
  user: FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  const flags = await runtimeFlags(env, user, ctx, { allowStale: false });
  return isFrontierModelsEnabledInFlags(flags);
}

/**
 * Paid-plan check for non-default hosted frontier models (`gpt-6-luna`,
 * `gpt-6.1-terra`, `claude-sonnet-5-5`). On hosted installs (`billingOn`),
 * requires Solo, Team, or Business; free/trial stays on DeepSeek. Self-hosted
 * installs have no hosted billing tier gate.
 */
export async function isPaidPlanForFrontierModels(
  env: Env,
  now = Date.now(),
): Promise<boolean> {
  if (!billingOn(env)) return true;
  const plan = await resolvePlanForCredits(env, now);
  return (
    plan.tier === "solo" || plan.tier === "team" || plan.tier === "business"
  );
}

/**
 * Reads the member's effective default hosted model from `assistant_prefs.model`.
 * Safely falls back to `HOSTED_AI_DEFAULT_MODEL` whenever `ai.frontier_models` is
 * off, no valid model is saved, or the workspace plan is not paid.
 */
export async function getAssistantDefaultModel(
  env: Env,
  userId: string,
  opts: { frontierOn: boolean; now?: number },
): Promise<AssistantModelPref> {
  if (!opts.frontierOn) {
    return { model: HOSTED_AI_DEFAULT_MODEL, updatedAt: null };
  }
  const row = await stmt(
    env.DB,
    "select model, updated_at from assistant_prefs where user_id = ?1",
  )
    .bind(userId)
    .first<{ model: string | null; updated_at: number | null }>();
  const parsed = HostedAiModelSchema.safeParse(row?.model);
  let model: HostedAiModel = parsed.success
    ? parsed.data
    : HOSTED_AI_DEFAULT_MODEL;
  if (
    model !== HOSTED_AI_DEFAULT_MODEL &&
    !(await isPaidPlanForFrontierModels(env, opts.now))
  ) {
    model = HOSTED_AI_DEFAULT_MODEL;
  }
  return {
    model,
    updatedAt:
      row?.updated_at != null ? new Date(row.updated_at).toISOString() : null,
  };
}

/**
 * Persists the member's default hosted model in `assistant_prefs.model`, preserving
 * `custom_instructions`, `handle`, and `avatar_*` columns. Rejects non-default
 * models on free/trial hosted plans with 403 `plan_required`.
 */
export async function updateAssistantDefaultModel(
  env: Env,
  userId: string,
  model: HostedAiModel,
  now = Date.now(),
): Promise<AssistantModelPref> {
  if (
    model !== HOSTED_AI_DEFAULT_MODEL &&
    !(await isPaidPlanForFrontierModels(env, now))
  ) {
    throw new ApiError(
      "plan_required",
      "Upgrade to Solo, Team, or Business to use this model.",
    );
  }
  await stmt(
    env.DB,
    `insert into assistant_prefs (user_id, model, custom_instructions, updated_at)
     values (?1, ?2, '', ?3)
     on conflict (user_id) do update set
       model = excluded.model,
       updated_at = excluded.updated_at`,
  )
    .bind(userId, model, now)
    .run();
  return {
    model,
    updatedAt: new Date(now).toISOString(),
  };
}

/**
 * Validates an explicit per-turn hosted model selection when workspace BYOK is not active.
 * Fails closed when `ai.frontier_models` is off (403 `forbidden`) or when the
 * hosted workspace is on a free/trial tier (403 `plan_required`).
 */
export async function assertRequestedHostedModelAllowed(
  env: Env,
  flags: Partial<RuntimeFlags> | null | undefined,
  requestedModel: string | undefined,
  now = Date.now(),
): Promise<HostedAiModel> {
  if (!requestedModel || requestedModel === HOSTED_AI_DEFAULT_MODEL) {
    return HOSTED_AI_DEFAULT_MODEL;
  }
  if (!isModel(requestedModel)) {
    throw new ApiError("ai_unavailable", "Model unavailable.");
  }
  if (!isFrontierModelsEnabledInFlags(flags)) {
    throw new ApiError(
      "forbidden",
      "This model is not enabled for your workspace.",
    );
  }
  if (!(await isPaidPlanForFrontierModels(env, now))) {
    throw new ApiError(
      "plan_required",
      "Upgrade to Solo, Team, or Business to use this model.",
    );
  }
  return requestedModel;
}
