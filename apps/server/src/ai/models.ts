import {
  HOSTED_AI_DEFAULT_MODEL,
  type HostedAiModel,
  AI_MODEL_CREDIT_WEIGHTS as weights,
} from "@oa/shared";

// H4NzGjBNY5aJ1Rk4: reconcile Brainstorm v5 (1/1/4/8) and DoR v8
// (1/8/10/10) before the global flip. Use the existing billing display weights.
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
