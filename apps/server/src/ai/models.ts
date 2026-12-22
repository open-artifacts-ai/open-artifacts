import {
  HOSTED_AI_DEFAULT_MODEL,
  type HostedAiModel,
  AI_MODEL_CREDIT_WEIGHTS as weights,
} from "@oa/shared";

// Offer v2 (H4NzGjBNY5aJ1Rk4 / #5413): lock canonical credit weights at
// 1 / 1 / 4 / 8 across server metering and UI badges.
// contextTokens is the published window for one request, prompt and response
// together. outputTokens is the part held back for the response: the published
// maximum, or the same 128k where the provider documents none (the default).
export const models = {
  [HOSTED_AI_DEFAULT_MODEL]: {
    vision: true,
    provider: "native",
    credits: weights.deepseek,
    contextTokens: 1_048_576,
    outputTokens: 128_000,
  },
  "gpt-6-luna": {
    vision: true,
    provider: "openai",
    credits: weights.luna,
    contextTokens: 1_050_000,
    outputTokens: 128_000,
  },
  "gpt-6.1-terra": {
    vision: true,
    provider: "openai",
    credits: weights.terra,
    contextTokens: 1_050_000,
    outputTokens: 128_000,
  },
  "claude-sonnet-5-5": {
    vision: true,
    provider: "anthropic",
    credits: weights.sonnet,
    contextTokens: 1_000_000,
    outputTokens: 128_000,
  },
} as const satisfies Record<
  HostedAiModel,
  {
    vision: boolean;
    provider: string;
    credits: number;
    contextTokens: number;
    outputTokens: number;
  }
>;

export function isModel(id: string): id is HostedAiModel {
  return Object.hasOwn(models, id);
}
