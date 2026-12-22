import {
  HOSTED_AI_DEFAULT_MODEL,
  type HostedAiModel,
  AI_MODEL_CREDIT_WEIGHTS as weights,
} from "@oa/shared";

// Offer v2 (H4NzGjBNY5aJ1Rk4 / #5413): lock canonical credit weights at
// 1 / 1 / 4 / 8 across server metering and UI badges.
export const models = {
  [HOSTED_AI_DEFAULT_MODEL]: {
    vision: true,
    provider: "native",
    credits: weights.deepseek,
  },
  "gpt-6-luna": { vision: true, provider: "openai", credits: weights.luna },
  "gpt-6.1-terra": { vision: true, provider: "openai", credits: weights.terra },
  "claude-sonnet-5-5": {
    vision: true,
    provider: "anthropic",
    credits: weights.sonnet,
  },
} as const satisfies Record<
  HostedAiModel,
  { vision: boolean; provider: string; credits: number }
>;

export function isModel(id: string): id is HostedAiModel {
  return Object.hasOwn(models, id);
}
