import type { McpServer } from "@modelcontextprotocol/server";
import { ApiError } from "../../http/errors.js";
import {
  createSupersedesLink,
  getBacklinks,
  listGraphEntities,
  readEntityTimeline,
  removeSupersedesLink,
  reviewEntityOnArtifact,
  tagEntityOnArtifact,
  untagEntityOnArtifact,
} from "../../services/knowledge-graph.js";
import { guard, ok, type ToolEnv } from "../server.js";
import { toolConfig } from "../tool-defs.js";

/**
 * #5718 Knowledge Graph Slice 1 MCP tools:
 * - get_backlinks
 * - list_entities
 * - get_entity_timeline
 * - link_artifacts
 * - tag_entity
 *
 * Omitted from tools/list when `knowledge.graph` is off (`FLAG_LISTED_TOOLS`),
 * and every call fails closed with 404 when off.
 */
export function registerKnowledgeGraphTools(
  server: McpServer,
  t: ToolEnv,
): void {
  server.registerTool(
    "get_backlinks",
    toolConfig("get_backlinks"),
    ({ artifactId, limit, cursor }) =>
      guard(async () => {
        const res = await getBacklinks(t.env, t.caller, artifactId, {
          limit,
          cursor,
        });
        return ok(
          `Found ${res.total} backlink(s), ${res.supersedes.length} supersedes link(s), and ${res.supersededBy.length} superseded-by link(s) for ${artifactId}.`,
          res as unknown as Record<string, unknown>,
        );
      }),
  );

  server.registerTool(
    "list_entities",
    toolConfig("list_entities"),
    ({ kind, q, limit, cursor }) =>
      guard(async () => {
        const res = await listGraphEntities(t.env, t.caller, {
          kind,
          q,
          limit,
          cursor,
        });
        return ok(
          `Found ${res.entities.length} entity(ies).`,
          res as unknown as Record<string, unknown>,
        );
      }),
  );

  server.registerTool(
    "get_entity_timeline",
    toolConfig("get_entity_timeline"),
    ({ entity, kinds, since, before, limit, cursor }) =>
      guard(async () => {
        const res = await readEntityTimeline(t.env, t.caller, entity, {
          kinds,
          since,
          before,
          limit,
          cursor,
        });
        return ok(
          `Found ${res.items.length} timeline item(s) for ${res.entity.displayName} (${res.entity.canonicalKey}).`,
          res as unknown as Record<string, unknown>,
        );
      }),
  );

  server.registerTool(
    "link_artifacts",
    toolConfig("link_artifacts"),
    ({
      action,
      sourceArtifactId,
      targetArtifactId,
      sourceThreadId,
      sourceCommentId,
      targetThreadId,
      targetCommentId,
    }) =>
      guard(async () => {
        if (action === "unlink") {
          await removeSupersedesLink(
            t.env,
            t.caller,
            sourceArtifactId,
            targetArtifactId,
          );
          return ok(
            `Removed supersedes link from ${sourceArtifactId} to ${targetArtifactId}.`,
            { sourceArtifactId, targetArtifactId, unlinked: true },
          );
        }
        const item = await createSupersedesLink(
          t.env,
          t.caller,
          sourceArtifactId,
          {
            targetArtifactId,
            linkKind: "supersedes_decision",
            sourceThreadId,
            sourceCommentId,
            targetThreadId,
            targetCommentId,
          },
        );
        return ok(
          `Linked ${sourceArtifactId} as superseding ${targetArtifactId}.`,
          item as unknown as Record<string, unknown>,
        );
      }),
  );

  server.registerTool(
    "tag_entity",
    toolConfig("tag_entity"),
    ({
      action,
      artifactId,
      entityId,
      kind,
      canonicalKey,
      displayName,
      source,
      status,
      confidence,
      evidence,
    }) =>
      guard(async () => {
        if (action === "untag") {
          if (!entityId) {
            throw new ApiError(
              "bad_request",
              "entityId is required for action 'untag'",
            );
          }
          await untagEntityOnArtifact(t.env, t.caller, artifactId, entityId);
          return ok(`Removed entity ${entityId} from ${artifactId}.`, {
            artifactId,
            entityId,
            removed: true,
          });
        }
        if (action === "confirm" || action === "dismiss") {
          if (!entityId) {
            throw new ApiError(
              "bad_request",
              `entityId is required for action '${action}'`,
            );
          }
          const reviewed = await reviewEntityOnArtifact(
            t.env,
            t.caller,
            artifactId,
            entityId,
            action === "confirm" ? "confirmed" : "dismissed",
          );
          return ok(
            `Marked entity ${reviewed.displayName} as ${reviewed.status} on ${artifactId}.`,
            reviewed as unknown as Record<string, unknown>,
          );
        }
        if (!kind || !displayName) {
          throw new ApiError(
            "bad_request",
            "kind and displayName are required for action 'tag'",
          );
        }
        const tagged = await tagEntityOnArtifact(t.env, t.caller, artifactId, {
          kind,
          canonicalKey,
          displayName,
          source: source ?? "explicit",
          status,
          confidence,
          evidence,
        });
        return ok(
          `Tagged ${artifactId} with ${tagged.displayName} (${tagged.status}).`,
          tagged as unknown as Record<string, unknown>,
        );
      }),
  );
}
