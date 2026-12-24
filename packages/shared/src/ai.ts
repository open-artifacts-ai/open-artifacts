import { z } from "zod";
import {
  AiTurnPayerSchema,
  ByokFallbackReasonSchema,
  ByokPublicSummarySchema,
} from "./byok.js";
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
  /** Present when ai.byok is active for this workspace or fallback occurred. */
  payer: AiTurnPayerSchema.optional(),
  fallbackReason: ByokFallbackReasonSchema.optional(),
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

// #5425: the Library Assistant. One prompt either answers with linked sources
// or returns a preview. Nothing is saved until the user chooses Create.
export const LIBRARY_HISTORY_MAX = 12;
export const LIBRARY_DRAFT_MAX = 128 * 1024;
export const LibraryDraftFormatSchema = z.enum(["doc", "html", "slides"]);
export type LibraryDraftFormat = z.infer<typeof LibraryDraftFormatSchema>;
export const LibrarySlideSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  text: z.string().max(2_000),
});
export type LibrarySlide = z.infer<typeof LibrarySlideSchema>;

const draftBody = {
  format: LibraryDraftFormatSchema,
  title: z.string().trim().min(1).max(200),
  /** Markdown for doc, a whole page for html. */
  content: z.string().max(LIBRARY_DRAFT_MAX).optional(),
  slides: z.array(LibrarySlideSchema).min(1).max(20).optional(),
};
/** `id` is the page Create makes, and so the operation ID for a lost reply. */
export const LibraryDraftSchema = z.strictObject({
  ...draftBody,
  id: IdSchema,
  token: z.string().max(200),
});
export type LibraryDraft = z.infer<typeof LibraryDraftSchema>;

export const LibraryAskInputSchema = z.strictObject({
  model: HostedAiModelSchema.optional(),
  prompt: z.string().trim().min(1).max(HOSTED_AI_ASK_PROMPT_MAX),
  history: z
    .array(
      z.strictObject({
        role: z.enum(["user", "assistant"]),
        text: z.string().max(HOSTED_AI_PROMPT_MAX),
      }),
    )
    .max(LIBRARY_HISTORY_MAX)
    .optional(),
  /** Set when the user changes the preview's format. */
  format: LibraryDraftFormatSchema.optional(),
});
export type LibraryAskInput = z.infer<typeof LibraryAskInputSchema>;

export const LibrarySourceSchema = z.object({
  id: z.string(),
  title: z.string(),
});
export type LibrarySource = z.infer<typeof LibrarySourceSchema>;

export const LibraryAskResultSchema = z.object({
  reply: z.string(),
  sources: z.array(LibrarySourceSchema),
  draft: LibraryDraftSchema.optional(),
  /** An answer as a Doc preview, for "Save as page". No second model call. */
  saveable: LibraryDraftSchema.optional(),
  /** Present when ai.byok is active for this workspace or fallback occurred. */
  payer: AiTurnPayerSchema.optional(),
  fallbackReason: ByokFallbackReasonSchema.optional(),
});
export type LibraryAskResult = z.infer<typeof LibraryAskResultSchema>;

export const LibraryAvailabilitySchema = z.object({
  available: z.boolean(),
  docs: z.boolean(),
  slides: z.boolean(),
  /** Non-secret workspace BYOK summary when ai.byok is on. Never contains endpoint or key info. */
  byok: ByokPublicSummarySchema.nullable().optional(),
});
export type LibraryAvailability = z.infer<typeof LibraryAvailabilitySchema>;

/** Who besides the author can open a page created at a destination. */
export const LibraryAudienceSchema = z.enum([
  "private",
  "space",
  "folder",
  "space_folder",
]);
export type LibraryAudience = z.infer<typeof LibraryAudienceSchema>;
export const LibraryAudienceResultSchema = z.object({
  audience: LibraryAudienceSchema,
});

export const LibraryCreateInputSchema = z.strictObject({
  ...draftBody,
  id: IdSchema,
  token: z.string().max(200),
  spaceId: IdSchema.optional(),
  folderId: IdSchema.optional(),
  /** The audience the user saw and accepted. A change refuses the create. */
  audience: LibraryAudienceSchema,
});
export type LibraryCreateInput = z.infer<typeof LibraryCreateInputSchema>;
export const LibraryCreateResultSchema = z.object({ id: z.string() });
