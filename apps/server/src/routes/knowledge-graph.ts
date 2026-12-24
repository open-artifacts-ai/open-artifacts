import {
  EntityKindSchema,
  type EntityTimelineKind,
  EntityTimelineKindSchema,
  isId,
  KgAutoExtractScopeKindSchema,
  LinkArtifactInputSchema,
  ReviewEntityInputSchema,
  SetKgAutoExtractRuleInputSchema,
  TagEntityInputSchema,
} from "@oa/shared";
import type { Context } from "hono";
import { caller, requireUser } from "../auth/authz.js";
import { cappedJson, JSON_BODY_MAX } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import {
  authorizeRuleScope,
  createSupersedesLink,
  getBacklinks,
  getEntitiesForArtifact,
  listGraphEntities,
  readAutoExtractRule,
  readEntityTimeline,
  removeSupersedesLink,
  reviewEntityOnArtifact,
  tagEntityOnArtifact,
  untagEntityOnArtifact,
  updateAutoExtractRule,
} from "../services/knowledge-graph.js";
import type { AppType } from "./index.js";

/**
 * #5718 Knowledge Graph Slice 1 REST routes.
 * Every route is gated by `runtimeFlag: KNOWLEDGE_GRAPH_FLAG` in ROUTE_POLICY
 * (404 when off, zero DB queries) and checks live caller ACL in page-reads.
 */
const idParam = (c: Context<AppEnv>, name: string): string => {
  const id = c.req.param(name);
  if (!id || !isId(id)) throw new ApiError("not_found", "Not found");
  return id;
};

const parseLimit = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
};

export function mountKnowledgeGraph(app: AppType): void {
  // Backlinks & bidirectional decision lineage.
  app.get("/api/v1/artifacts/:id/backlinks", async (c) => {
    const id = idParam(c, "id");
    const limit = parseLimit(c.req.query("limit"));
    const cursor = c.req.query("cursor") || undefined;
    return c.json(await getBacklinks(c.env, caller(c), id, { limit, cursor }));
  });

  app.post("/api/v1/artifacts/:id/links", async (c) => {
    requireUser(c);
    const id = idParam(c, "id");
    const input = await cappedJson(c, LinkArtifactInputSchema, JSON_BODY_MAX);
    const item = await createSupersedesLink(c.env, caller(c), id, input);
    return c.json(item, 201);
  });

  app.delete("/api/v1/artifacts/:id/links/:targetId", async (c) => {
    requireUser(c);
    const id = idParam(c, "id");
    const targetId = idParam(c, "targetId");
    await removeSupersedesLink(c.env, caller(c), id, targetId);
    return c.body(null, 204);
  });

  // Per-artifact entity tags & reviewed opt-in suggestions.
  app.get("/api/v1/artifacts/:id/entities", async (c) => {
    const id = idParam(c, "id");
    const includeSuggested = c.req.query("includeSuggested") !== "false";
    const includeDismissed = c.req.query("includeDismissed") === "true";
    return c.json(
      await getEntitiesForArtifact(c.env, caller(c), id, {
        includeSuggested,
        includeDismissed,
      }),
    );
  });

  app.post("/api/v1/artifacts/:id/entities", async (c) => {
    requireUser(c);
    const id = idParam(c, "id");
    const input = await cappedJson(c, TagEntityInputSchema, JSON_BODY_MAX);
    const item = await tagEntityOnArtifact(c.env, caller(c), id, input);
    return c.json(item, item.status === "suggested" ? 202 : 201);
  });

  app.patch("/api/v1/artifacts/:id/entities/:entityId", async (c) => {
    requireUser(c);
    const id = idParam(c, "id");
    const entityId = idParam(c, "entityId");
    const input = await cappedJson(c, ReviewEntityInputSchema, JSON_BODY_MAX);
    const item = await reviewEntityOnArtifact(
      c.env,
      caller(c),
      id,
      entityId,
      input.status,
    );
    return c.json(item);
  });

  app.delete("/api/v1/artifacts/:id/entities/:entityId", async (c) => {
    requireUser(c);
    const id = idParam(c, "id");
    const entityId = idParam(c, "entityId");
    await untagEntityOnArtifact(c.env, caller(c), id, entityId);
    return c.body(null, 204);
  });

  // Entity directory & chronological timeline.
  app.get("/api/v1/entities", async (c) => {
    const rawKind = c.req.query("kind");
    const parsedKind = rawKind ? EntityKindSchema.safeParse(rawKind) : null;
    if (rawKind && !parsedKind?.success) {
      throw new ApiError("bad_request", "Invalid entity kind");
    }
    return c.json(
      await listGraphEntities(c.env, caller(c), {
        kind: parsedKind?.success ? parsedKind.data : undefined,
        q: c.req.query("q") || undefined,
        limit: parseLimit(c.req.query("limit")),
        cursor: c.req.query("cursor") || undefined,
      }),
    );
  });

  app.get("/api/v1/entities/:id/timeline", async (c) => {
    const ref = c.req.param("id");
    if (!ref) throw new ApiError("not_found", "Not found");
    const rawKinds = c.req.query("kinds");
    let kinds: EntityTimelineKind[] | undefined;
    if (rawKinds) {
      const parts = rawKinds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      kinds = [];
      for (const p of parts) {
        const parsed = EntityTimelineKindSchema.safeParse(p);
        if (!parsed.success) {
          throw new ApiError("bad_request", `Invalid timeline kind: ${p}`);
        }
        kinds.push(parsed.data);
      }
    }
    return c.json(
      await readEntityTimeline(c.env, caller(c), ref, {
        kinds,
        since: c.req.query("since") || undefined,
        before: c.req.query("before") || undefined,
        limit: parseLimit(c.req.query("limit")),
        cursor: c.req.query("cursor") || undefined,
      }),
    );
  });

  // Off-by-default auto-extract rules per folder or channel.
  app.get("/api/v1/graph/rules/:scopeKind/:scopeId", async (c) => {
    requireUser(c);
    const kindParsed = KgAutoExtractScopeKindSchema.safeParse(
      c.req.param("scopeKind"),
    );
    if (!kindParsed.success) throw new ApiError("not_found", "Not found");
    const scopeId = c.req.param("scopeId");
    if (!scopeId || scopeId.length > 128)
      throw new ApiError("not_found", "Not found");
    return c.json(
      await readAutoExtractRule(c.env, caller(c), kindParsed.data, scopeId),
    );
  });

  app.put("/api/v1/graph/rules/:scopeKind/:scopeId", async (c) => {
    requireUser(c);
    const kindParsed = KgAutoExtractScopeKindSchema.safeParse(
      c.req.param("scopeKind"),
    );
    if (!kindParsed.success) throw new ApiError("not_found", "Not found");
    const scopeId = c.req.param("scopeId");
    if (!scopeId || scopeId.length > 128)
      throw new ApiError("not_found", "Not found");
    // Authorize before parsing body so unauthorized callers always receive 404 (no body validation oracle).
    await authorizeRuleScope(c.env, caller(c), kindParsed.data, scopeId, true);
    const input = await cappedJson(
      c,
      SetKgAutoExtractRuleInputSchema,
      JSON_BODY_MAX,
    );
    return c.json(
      await updateAutoExtractRule(
        c.env,
        caller(c),
        kindParsed.data,
        scopeId,
        input.enabled,
      ),
    );
  });
}
