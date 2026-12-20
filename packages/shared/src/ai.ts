import { z } from "zod";
import { anchorInputSchema } from "./comments.js";
import { ConnectorPromptSchema, ConnectorTraceSchema } from "./connectors.js";
import { ArtifactSummarySchema, IdSchema } from "./schemas.js";

// Keep the selectable default in sync with the credit schedule.

import { HOSTED_AI_DEFAULT_MODEL } from "./hosted/ai-credits.js";

/** Canonical hosted built-in agent identity and model defaults (#5211). */
export const HOSTED_AI_AGENT_KEY = "hosted:assistant" as const;
export const HOSTED_AI_AGENT_NAME = "Assistant" as const;
export const HOSTED_AI_AGENT_HANDLE = "@Assistant" as const;
export const HOSTED_AI_IDENTITY_ID = "hosted:assistant" as const;
export const HOSTED_AI_IDENTITY_KIND = "hosted-ai" as const;
export const HOSTED_AI_IDENTITY_NAMESPACE = "hosted" as const;
export const HOSTED_AI_DEFAULT_REASONING_EFFORT = "high" as const;
export const HOSTED_AI_ATTRIBUTION_PRODUCT =
  "Hosted · DeepSeek v4.1 Flash" as const;
export const HOSTED_AI_SELF_HOSTED_ATTRIBUTION_PRODUCT =
  "Self-hosted · DeepSeek v4.1 Flash" as const;

export const HOSTED_AI_PROMPT_MAX = 8_000;
export const HOSTED_AI_ASK_PROMPT_MAX = 4_000;

export const HostedAiTokenUsageSchema = z.object({
  inputTokens: z.number().int().min(0),
  cachedInputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
});
export type HostedAiTokenUsage = z.infer<typeof HostedAiTokenUsageSchema>;

export const HostedAiStoppedReasonSchema = z.enum([
  "completed",
  "max_steps",
  "timeout",
  "token_budget",
  "unavailable",
  "credit_exhausted",
]);
export type HostedAiStoppedReason = z.infer<typeof HostedAiStoppedReasonSchema>;

export const HostedAiStatusPhaseSchema = z.enum([
  "thinking",
  "searching_memory",
  "reading_page",
  "searching_workspace",
  "editing_page",
  "commenting",
  "drafting",
  "done",
  "error",
]);
export type HostedAiStatusPhase = z.infer<typeof HostedAiStatusPhaseSchema>;

export const HostedAiModelSchema = z.enum([
  HOSTED_AI_DEFAULT_MODEL,
  "gpt-6-luna",
  "gpt-6.1-terra",
  "claude-sonnet-5-5",
]);
export type HostedAiModel = z.infer<typeof HostedAiModelSchema>;

export const HostedAiAskInputSchema = z.strictObject({
  model: HostedAiModelSchema.optional(),
  prompt: z.string().trim().min(1).max(HOSTED_AI_ASK_PROMPT_MAX),
  threadId: IdSchema.optional(),
  anchor: anchorInputSchema.optional(),
  includeContent: z.boolean().optional(),
});
export type HostedAiAskInput = z.infer<typeof HostedAiAskInputSchema>;

export const HostedAiAskResultSchema = z.object({
  threadId: z.string(),
  commentId: z.string().optional(),
  connectorTrace: ConnectorTraceSchema.optional(),
  connectorPrompt: ConnectorPromptSchema.optional(),
  reply: z.string(),
  model: z.string(),
  attribution: z.string(),
  steps: z.number().int().min(0),
  stoppedReason: HostedAiStoppedReasonSchema,
  toolCalls: z.array(z.string()),
  usage: HostedAiTokenUsageSchema,
});
export type HostedAiAskResult = z.infer<typeof HostedAiAskResultSchema>;

export const HostedAiDraftInputSchema = z.strictObject({
  model: HostedAiModelSchema.optional(),
  prompt: z.string().trim().min(1).max(HOSTED_AI_PROMPT_MAX),
  title: z.string().trim().min(1).max(200).optional(),
  format: z.enum(["doc", "markdown", "html"]).optional(),
  spaceId: IdSchema.optional(),
  folderId: IdSchema.optional(),
  visibility: z.enum(["private", "team"]).optional(),
});
export type HostedAiDraftInput = z.infer<typeof HostedAiDraftInputSchema>;

export const HostedAiDraftResultSchema = z.object({
  artifact: ArtifactSummarySchema,
  version: z.number().int().min(1),
  url: z.string(),
  connectorTrace: ConnectorTraceSchema.optional(),
  connectorPrompt: ConnectorPromptSchema.optional(),
  reply: z.string(),
  model: z.string(),
  attribution: z.string(),
  steps: z.number().int().min(0),
  stoppedReason: HostedAiStoppedReasonSchema,
  toolCalls: z.array(z.string()),
  usage: HostedAiTokenUsageSchema,
});
export type HostedAiDraftResult = z.infer<typeof HostedAiDraftResultSchema>;
