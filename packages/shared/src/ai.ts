import { z } from "zod";
import { AssistantIdentitySchema } from "./assistant-identity.js";
import {
  AiTurnPayerSchema,
  ByokFallbackReasonSchema,
  ByokPublicSummarySchema,
} from "./byok.js";
import {
  anchorInputSchema,
  CommentPictureRefSchema,
  CommentPictureSchema,
} from "./comments.js";
import { ConnectorPromptSchema, ConnectorTraceSchema } from "./connectors.js";
import { ArtifactSummarySchema, IdSchema } from "./schemas.js";

// Keep the selectable default in sync with the credit schedule.

import {
  type AiModelCreditFamily,
  HOSTED_AI_DEFAULT_MODEL,
} from "./hosted/ai-credits.js";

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

/** Canonical mapping between user-facing credit family keys and server hosted model IDs (#6142). */
export const HOSTED_AI_MODEL_ID_BY_FAMILY: Readonly<
  Record<AiModelCreditFamily, HostedAiModel>
> = {
  deepseek: HOSTED_AI_DEFAULT_MODEL,
  luna: "gpt-6-luna",
  terra: "gpt-6.1-terra",
  sonnet: "claude-sonnet-5-5",
};

/** Maps a canonical hosted model ID or family key to its credit family key, defaulting to `"deepseek"`. */
export function hostedAiModelFamilyOf(
  model: string | null | undefined,
): AiModelCreditFamily {
  if (!model) return "deepseek";
  const lower = model.toLowerCase();
  if (lower === "claude-sonnet-5-5" || lower === "sonnet") return "sonnet";
  if (lower === "gpt-6.1-terra" || lower === "terra") return "terra";
  if (lower === "gpt-6-luna" || lower === "luna") return "luna";
  return "deepseek";
}

/** Maps a family key or canonical model ID to its canonical `HostedAiModel` ID, defaulting to DeepSeek. */
export function hostedAiModelIdOf(
  familyOrModel: string | null | undefined,
): HostedAiModel {
  if (!familyOrModel) return HOSTED_AI_DEFAULT_MODEL;
  if (
    familyOrModel === HOSTED_AI_DEFAULT_MODEL ||
    familyOrModel === "gpt-6-luna" ||
    familyOrModel === "gpt-6.1-terra" ||
    familyOrModel === "claude-sonnet-5-5"
  ) {
    return familyOrModel;
  }
  return HOSTED_AI_MODEL_ID_BY_FAMILY[hostedAiModelFamilyOf(familyOrModel)];
}

/** GET/PATCH R.assistantModel response (#6142). */
export const AssistantModelPrefSchema = z.object({
  model: HostedAiModelSchema,
  updatedAt: z.string().nullable(),
});
export type AssistantModelPref = z.infer<typeof AssistantModelPrefSchema>;

/** PATCH R.assistantModel body (#6142). */
export const AssistantModelPatchSchema = z.strictObject({
  model: HostedAiModelSchema,
});
export type AssistantModelPatch = z.infer<typeof AssistantModelPatchSchema>;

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
/** #6078: only the persistent Library composer accepts a fifth picture. */
export const LIBRARY_PICTURES_MAX = 5;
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
  /** Canonical server model ID used for this turn (#6142). */
  model: z.string().optional(),
  /** Inline connector recovery prompt when a connector is unconnected or expired (#6217). */
  connectorPrompt: ConnectorPromptSchema.optional(),
});
export type LibraryAskResult = z.infer<typeof LibraryAskResultSchema>;

export const LibraryAvailabilitySchema = z.object({
  available: z.boolean(),
  docs: z.boolean(),
  slides: z.boolean(),
  /** Non-secret workspace BYOK summary when ai.byok is on. Never contains endpoint or key info. */
  byok: ByokPublicSummarySchema.nullable().optional(),
  /** Caller's personalized assistant identity when ai.assistant_personalization is on (#6108). */
  assistant: AssistantIdentitySchema.optional(),
  /** Caller's effective default hosted model when ai.frontier_models is on (#6142). */
  defaultModel: HostedAiModelSchema.optional(),
});
export type LibraryAvailability = z.infer<typeof LibraryAvailabilitySchema>;

// #5948: one lasting Library conversation per member, kept on the server.
export const LibraryThreadStatusSchema = z.enum([
  "idle",
  "delivered",
  "working",
  "answered",
  "stopped",
  "failed",
]);
export type LibraryThreadStatus = z.infer<typeof LibraryThreadStatusSchema>;

export const LibraryThreadTargetSchema = z.strictObject({
  name: z.string().trim().min(1).max(64),
  namespace: z.string().trim().min(1).max(64).optional(),
});
export type LibraryThreadTarget = z.infer<typeof LibraryThreadTargetSchema>;

export const LibraryThreadSentToSchema = z.object({
  name: z.string(),
  state: z.string(),
  namespace: z.string().optional(),
  error: z.string().optional(),
});
export type LibraryThreadSentTo = z.infer<typeof LibraryThreadSentToSchema>;

export const LibraryThreadSendSchema = z
  .strictObject({
    prompt: z.string().trim().max(HOSTED_AI_ASK_PROMPT_MAX).default(""),
    model: HostedAiModelSchema.optional(),
    format: LibraryDraftFormatSchema.optional(),
    /** #6022: pictures reserved with R.assistantThreadPictures. */
    pictures: z
      .array(CommentPictureRefSchema)
      .max(LIBRARY_PICTURES_MAX)
      .optional(),
    /** #6022: retry an owned user entry, preserving its attached pictures. */
    retryEntryId: IdSchema.optional(),
    /** What the member is looking at. Each id is re-authorized by the server. */
    context: z
      .strictObject({
        folderId: IdSchema.optional(),
        pageIds: z.array(IdSchema).max(5).optional(),
      })
      .optional(),
    /** Send this straight to one of the member's agents instead of @Assistant. */
    to: LibraryThreadTargetSchema.optional(),
    /** #6043: explicit checked peer recipients from WhoIsNotified (never expanded from body @mentions). */
    targets: z.array(LibraryThreadTargetSchema).min(1).max(5).optional(),
    /** #6043: known peer recipients explicitly unticked in WhoIsNotified. */
    excluded: z.array(LibraryThreadTargetSchema).max(10).optional(),
  })
  .refine(
    (v) =>
      v.prompt.length > 0 ||
      (v.pictures?.length ?? 0) > 0 ||
      v.retryEntryId !== undefined,
    "Add a message or at least one picture.",
  )
  .refine(
    (v) =>
      !v.retryEntryId ||
      (!v.to &&
        !v.targets?.length &&
        !v.excluded?.length &&
        !v.pictures?.length),
    "retryEntryId cannot be combined with pictures, to, targets, or excluded.",
  )
  .refine(
    (v) => !(v.to && v.targets?.length),
    "Specify either to or targets, not both.",
  )
  .refine(
    (v) => !(v.format && (v.to || v.targets?.length)),
    "Format options can only be used with @Assistant.",
  )
  .refine(
    (v) =>
      (!v.to && !v.targets?.length) ||
      (!v.pictures?.length && v.prompt.length > 0),
    "Pictures can only be sent to @Assistant.",
  );
export type LibraryThreadSend = z.infer<typeof LibraryThreadSendSchema>;

export const LibraryThreadSourceSchema = z.union([
  LibrarySourceSchema,
  /** A page the member can no longer open. */
  z.object({ gone: z.literal(true) }),
]);

export const LibraryApprovalScopeSchema = z.enum(["once", "1h", "always"]);
export type LibraryApprovalScope = z.infer<typeof LibraryApprovalScopeSchema>;

export const LibraryApprovalDecisionSchema = z.enum([
  "once",
  "1h",
  "always",
  "deny",
]);
export type LibraryApprovalDecision = z.infer<
  typeof LibraryApprovalDecisionSchema
>;

export const LibraryConnectorApprovalSchema = z.object({
  approvalId: z.string().min(1),
  connectorId: z.string().min(1),
  connectorName: z.string().min(1),
  presetId: z.string().nullable().optional(),
  accountLabel: z.string().nullable().optional(),
  toolName: z.string().min(1),
  access: z.enum(["read", "write"]),
  title: z.string().min(1),
  scopeText: z.string().optional(),
  argsSummary: z.record(z.string(), z.string()).optional(),
  expiresAt: z.string(),
  state: z.enum(["pending", "approved", "denied", "expired", "failed"]),
  allowScopes: z.array(LibraryApprovalScopeSchema),
  grantedScope: LibraryApprovalScopeSchema.optional(),
  grantExpiresAt: z.string().optional(),
  decidedAt: z.string().optional(),
  allowLabel: z.string().optional(),
  denyLabel: z.string().optional(),
  error: z.string().optional(),
  retryPrompt: z.string().optional(),
});
export type LibraryConnectorApproval = z.infer<
  typeof LibraryConnectorApprovalSchema
>;

export const LibraryThreadApprovalDecisionSchema = z.strictObject({
  entryId: IdSchema,
  approvalId: z.string().min(1).max(128),
  connectorId: z.string().min(1).max(128),
  decision: LibraryApprovalDecisionSchema,
});
export type LibraryThreadApprovalDecision = z.infer<
  typeof LibraryThreadApprovalDecisionSchema
>;

export const LibraryThreadApprovalResultSchema = z.object({
  status: z.enum(["approved", "denied", "expired", "chained", "failed"]),
  approval: LibraryConnectorApprovalSchema,
  resuming: z.boolean().optional(),
  notice: z.string().optional(),
  nextEntryId: z.string().optional(),
});
export type LibraryThreadApprovalResult = z.infer<
  typeof LibraryThreadApprovalResultSchema
>;

export const LibraryThreadEntrySchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  role: z.enum(["user", "assistant", "agent"]),
  body: z.string(),
  createdAt: z.string(),
  /** On the member's own messages. `queued` goes after the running one. */
  status: z
    .enum([
      "queued",
      "delivered",
      "working",
      "answered",
      "stopped",
      "failed",
      "sent",
    ])
    .optional(),
  error: z.string().optional(),
  sources: z.array(LibraryThreadSourceSchema).optional(),
  steps: z.array(z.string()).optional(),
  /** #6022: pictures attached to a user message. */
  pictures: z.array(CommentPictureSchema).optional(),
  /** An answer that can be saved as a page with `promote`. */
  saveable: z.boolean().optional(),
  /** Canonical server-resolved page title for a `saveable` answer (even if its prompt is outside the loaded window). */
  saveTitle: z.string().optional(),
  /** On a reply: the `seq` of the message it answers. */
  replyTo: z.number().int().optional(),
  /** On a reply that made or revised the living draft. */
  drafted: z.boolean().optional(),
  /** Canonical model ID that produced this assistant reply (#6142). */
  model: z.string().optional(),
  /** The agent that wrote an `agent` entry. */
  agent: z.string().optional(),
  /** The namespace of the agent that wrote an `agent` entry (#6043). */
  agentNamespace: z.string().optional(),
  /** Agents this message was passed to, with the bus receipt state. */
  sentTo: z.array(LibraryThreadSentToSchema).optional(),
  /** Live ACL-checked closest page when a search found no direct match. */
  closestPage: z.lazy(() => LibrarySourceSchema).optional(),
  /** One alternative search term when a search found no direct match. */
  searchTerm: z.string().optional(),
  /** #6139: inline personal connector elicitation / write approval card. */
  connectorApproval: LibraryConnectorApprovalSchema.optional(),
  /** #6217: inline personal connector Connect / Reconnect recovery prompt. */
  connectorPrompt: ConnectorPromptSchema.optional(),
  /** The page `promote` made. */
  made: z
    .object({
      id: z.string(),
      title: z.string(),
      audience: z.lazy(() => LibraryAudienceSchema),
      /** The folder's name, or "Library" for the member's own root. */
      place: z.string().optional(),
    })
    .optional(),
});
export type LibraryThreadEntry = z.infer<typeof LibraryThreadEntrySchema>;

export const LibraryThreadDraftSchema = z.object({
  id: IdSchema,
  revision: z.number().int(),
  format: LibraryDraftFormatSchema,
  title: z.string(),
  content: z.string().optional(),
  slides: z.array(LibrarySlideSchema).optional(),
});
export type LibraryThreadDraft = z.infer<typeof LibraryThreadDraftSchema>;

export const LibraryThreadSchema = z.object({
  status: LibraryThreadStatusSchema,
  /** Oldest first. The newest page unless `before` was given. */
  entries: z.array(LibraryThreadEntrySchema),
  hasEarlier: z.boolean(),
  /** Older turns are summarized for @Assistant. They can still be read. */
  summarized: z.boolean(),
  draft: LibraryThreadDraftSchema.nullable(),
  /** Steps of the running turn. */
  steps: z.array(z.string()),
  /** Agents whose reply has not arrived yet. */
  pending: z.array(z.object({ agent: z.string(), sentAt: z.string() })),
  unread: z.boolean(),
  empty: z.boolean(),
});
export type LibraryThread = z.infer<typeof LibraryThreadSchema>;

export const LibraryThreadPromoteSchema = z
  .strictObject({
    /** The answer to save. Leave out to save the living draft. */
    entryId: IdSchema.optional(),
    /** Reviewed title for `entryId`; if the server's canonical title differs, refuses the create (409). */
    title: z.string().min(1).max(120).optional(),
    draftId: IdSchema.optional(),
    /** The exact draft revision reviewed by the user; a newer revision refuses the create (409). */
    draftRevision: z.number().int().min(1).optional(),
    spaceId: IdSchema.optional(),
    folderId: IdSchema.optional(),
    /** The audience the member saw; a change refuses the create. */
    audience: z.lazy(() => LibraryAudienceSchema),
  })
  .refine((v) => !v.entryId !== !v.draftId, "Name an entry or a draft.")
  .refine(
    (v) => v.draftRevision === undefined || v.draftId !== undefined,
    "draftRevision requires draftId.",
  )
  .refine(
    (v) => v.title === undefined || v.entryId !== undefined,
    "title requires entryId.",
  );
export type LibraryThreadPromote = z.infer<typeof LibraryThreadPromoteSchema>;

export const LibraryThreadReadSchema = z.strictObject({
  seq: z.number().int().min(0),
});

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
