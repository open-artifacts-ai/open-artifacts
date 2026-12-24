import { z } from "zod";
import { FormatSchema, IdSchema } from "./schemas.js";

/**
 * #5718 Knowledge Graph Slice 1: cross-artifact backlinks, bidirectional
 * decision lineage (`supersedes` / `supersededBy`), deterministic entities,
 * reviewed opt-in suggestions, and permission-filtered entity timelines.
 * All gated behind `knowledge.graph`.
 */

export const ArtifactLinkKindSchema = z.enum([
  "artifact_ref",
  "comment_ref",
  "supersedes_decision",
]);
export type ArtifactLinkKind = z.infer<typeof ArtifactLinkKindSchema>;

export const EntityKindSchema = z.enum(["person", "company", "project"]);
export type EntityKind = z.infer<typeof EntityKindSchema>;

export const EntitySourceSchema = z.enum([
  "auto_member",
  "auto_commenter",
  "auto_domain",
  "auto_folder",
  "auto_project",
  "explicit",
  "capture_ai",
]);
export type EntitySource = z.infer<typeof EntitySourceSchema>;

export const EntityStatusSchema = z.enum([
  "confirmed",
  "suggested",
  "dismissed",
]);
export type EntityStatus = z.infer<typeof EntityStatusSchema>;

export const KgAutoExtractScopeKindSchema = z.enum(["folder", "channel"]);
export type KgAutoExtractScopeKind = z.infer<
  typeof KgAutoExtractScopeKindSchema
>;

export const BacklinkItemSchema = z.object({
  id: z.string(),
  sourceArtifactId: IdSchema,
  sourceTitle: z.string(),
  sourceFormat: FormatSchema,
  linkKind: ArtifactLinkKindSchema,
  sourceThreadId: z.string().nullable(),
  sourceCommentId: z.string().nullable(),
  targetThreadId: z.string().nullable(),
  targetCommentId: z.string().nullable(),
  updatedAt: z.string(),
});
export type BacklinkItem = z.infer<typeof BacklinkItemSchema>;

export const LineageLinkItemSchema = z.object({
  id: z.string(),
  artifactId: IdSchema,
  title: z.string(),
  format: FormatSchema,
  direction: z.enum(["supersedes", "superseded_by"]),
  sourceThreadId: z.string().nullable(),
  sourceCommentId: z.string().nullable(),
  targetThreadId: z.string().nullable(),
  targetCommentId: z.string().nullable(),
  createdAt: z.string(),
});
export type LineageLinkItem = z.infer<typeof LineageLinkItemSchema>;

export const ArtifactBacklinksResponseSchema = z.object({
  artifactId: IdSchema,
  backlinks: z.array(BacklinkItemSchema),
  total: z.number().int().min(0),
  nextCursor: z.string().nullable(),
  supersedes: z.array(LineageLinkItemSchema),
  supersededBy: z.array(LineageLinkItemSchema),
});
export type ArtifactBacklinksResponse = z.infer<
  typeof ArtifactBacklinksResponseSchema
>;

export const EntityItemSchema = z.object({
  id: z.string(),
  kind: EntityKindSchema,
  canonicalKey: z.string(),
  displayName: z.string(),
  aliases: z.array(z.string()),
  artifactCount: z.number().int().min(0),
  updatedAt: z.string(),
});
export type EntityItem = z.infer<typeof EntityItemSchema>;

export const ArtifactEntityItemSchema = z.object({
  entityId: z.string(),
  kind: EntityKindSchema,
  canonicalKey: z.string(),
  displayName: z.string(),
  source: EntitySourceSchema,
  status: EntityStatusSchema,
  confidence: z.number().min(0).max(1),
  evidence: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type ArtifactEntityItem = z.infer<typeof ArtifactEntityItemSchema>;

export const ArtifactEntitiesResponseSchema = z.object({
  artifactId: IdSchema,
  entities: z.array(ArtifactEntityItemSchema),
});
export type ArtifactEntitiesResponse = z.infer<
  typeof ArtifactEntitiesResponseSchema
>;

export const ListEntitiesResponseSchema = z.object({
  entities: z.array(EntityItemSchema),
  nextCursor: z.string().nullable(),
});
export type ListEntitiesResponse = z.infer<typeof ListEntitiesResponseSchema>;

export const EntityTimelineKindSchema = z.enum(["artifacts", "decisions"]);
export type EntityTimelineKind = z.infer<typeof EntityTimelineKindSchema>;

export const EntityTimelineItemSchema = z.object({
  kind: z.enum(["artifact", "decision"]),
  artifactId: IdSchema,
  title: z.string(),
  description: z.string().nullable(),
  format: FormatSchema,
  version: z.number().int().min(1),
  at: z.string(),
  source: EntitySourceSchema.nullable(),
  threadId: z.string().nullable().optional(),
  commentId: z.string().nullable().optional(),
  question: z.string().nullable().optional(),
  optionLabel: z.string().nullable().optional(),
  supersedes: z.array(IdSchema).optional(),
  supersededBy: z.array(IdSchema).optional(),
});
export type EntityTimelineItem = z.infer<typeof EntityTimelineItemSchema>;

export const EntityTimelineResponseSchema = z.object({
  entity: EntityItemSchema,
  items: z.array(EntityTimelineItemSchema),
  nextCursor: z.string().nullable(),
});
export type EntityTimelineResponse = z.infer<
  typeof EntityTimelineResponseSchema
>;

export const LinkArtifactInputSchema = z
  .object({
    targetArtifactId: IdSchema,
    linkKind: z.enum(["supersedes_decision"]).default("supersedes_decision"),
    sourceThreadId: z.string().min(1).max(128).optional(),
    sourceCommentId: z.string().min(1).max(128).optional(),
    targetThreadId: z.string().min(1).max(128).optional(),
    targetCommentId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type LinkArtifactInput = z.infer<typeof LinkArtifactInputSchema>;

export const TagEntityInputSchema = z
  .object({
    kind: EntityKindSchema,
    canonicalKey: z.string().trim().min(1).max(200).optional(),
    displayName: z.string().trim().min(1).max(200),
    source: z.enum(["explicit", "capture_ai"]).default("explicit"),
    status: z.enum(["confirmed", "suggested"]).optional(),
    confidence: z.number().min(0).max(1).optional(),
    evidence: z.string().trim().max(280).optional(),
  })
  .strict();
export type TagEntityInput = z.infer<typeof TagEntityInputSchema>;

export const ReviewEntityInputSchema = z
  .object({
    status: z.enum(["confirmed", "dismissed"]),
  })
  .strict();
export type ReviewEntityInput = z.infer<typeof ReviewEntityInputSchema>;

export const KgAutoExtractRuleSchema = z.object({
  scopeKind: KgAutoExtractScopeKindSchema,
  scopeId: z.string().min(1).max(128),
  enabled: z.boolean(),
  updatedAt: z.string().nullable(),
});
export type KgAutoExtractRule = z.infer<typeof KgAutoExtractRuleSchema>;

export const SetKgAutoExtractRuleInputSchema = z
  .object({
    enabled: z.boolean(),
  })
  .strict();
export type SetKgAutoExtractRuleInput = z.infer<
  typeof SetKgAutoExtractRuleInputSchema
>;

// --------------------------------------------------------- MCP tool inputs

export const GetBacklinksToolInputSchema = z
  .object({
    artifactId: IdSchema.describe(
      "Artifact ID to inspect backlinks and decision lineage for.",
    ),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().max(512).optional(),
  })
  .strict();

export const ListEntitiesToolInputSchema = z
  .object({
    kind: EntityKindSchema.optional(),
    q: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().max(512).optional(),
  })
  .strict();

export const GetEntityTimelineToolInputSchema = z
  .object({
    entity: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe(
        "Entity ID, canonical key (email:..., domain:..., folder:..., project:...), email, domain, or display name.",
      ),
    kinds: z.array(EntityTimelineKindSchema).optional(),
    since: z.string().max(64).optional(),
    before: z.string().max(64).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().max(512).optional(),
  })
  .strict();

export const LinkArtifactsToolInputSchema = z
  .object({
    action: z.enum(["link", "unlink"]).default("link"),
    sourceArtifactId: IdSchema.describe(
      "Newer artifact whose decision supersedes the target.",
    ),
    targetArtifactId: IdSchema.describe("Earlier artifact being superseded."),
    sourceThreadId: z.string().min(1).max(128).optional(),
    sourceCommentId: z.string().min(1).max(128).optional(),
    targetThreadId: z.string().min(1).max(128).optional(),
    targetCommentId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const TagEntityToolInputSchema = z
  .object({
    action: z.enum(["tag", "untag", "confirm", "dismiss"]).default("tag"),
    artifactId: IdSchema.describe("Artifact ID to tag, review, or untag."),
    entityId: z.string().min(1).max(64).optional(),
    kind: EntityKindSchema.optional(),
    canonicalKey: z.string().trim().min(1).max(200).optional(),
    displayName: z.string().trim().min(1).max(200).optional(),
    source: z.enum(["explicit", "capture_ai"]).optional(),
    status: z.enum(["confirmed", "suggested"]).optional(),
    confidence: z.number().min(0).max(1).optional(),
    evidence: z.string().trim().max(280).optional(),
  })
  .strict();
