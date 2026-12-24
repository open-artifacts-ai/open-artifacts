import {
  type ArtifactBacklinksResponse,
  ArtifactBacklinksResponseSchema,
  type ArtifactEntitiesResponse,
  ArtifactEntitiesResponseSchema,
  type ArtifactEntityItem,
  type EntityItemSchema,
  type EntityKind,
  type EntityTimelineKind,
  EntityTimelineResponseSchema,
  type KgAutoExtractRule,
  KgAutoExtractRuleSchema,
  type KgAutoExtractScopeKind,
  type LineageLinkItem,
  type LinkArtifactInput,
  ListEntitiesResponseSchema,
  type ReviewEntityInput,
  type TagEntityInput,
} from "@oa/shared";
import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import { api } from "./client";

const BACKLINKS_PATH = (
  id: string,
  params?: { limit?: number; cursor?: string },
) => {
  const qs = new URLSearchParams();
  if (params?.limit) qs.set("limit", String(params.limit));
  if (params?.cursor) qs.set("cursor", params.cursor);
  const s = qs.toString();
  return `/api/v1/artifacts/${encodeURIComponent(id)}/backlinks${s ? `?${s}` : ""}`;
};

const ARTIFACT_ENTITIES_PATH = (
  id: string,
  params?: { includeSuggested?: boolean; includeDismissed?: boolean },
) => {
  const qs = new URLSearchParams();
  if (params?.includeSuggested === false) qs.set("includeSuggested", "false");
  if (params?.includeDismissed) qs.set("includeDismissed", "true");
  const s = qs.toString();
  return `/api/v1/artifacts/${encodeURIComponent(id)}/entities${s ? `?${s}` : ""}`;
};

const ARTIFACT_LINKS_PATH = (id: string) =>
  `/api/v1/artifacts/${encodeURIComponent(id)}/links`;

const ARTIFACT_LINK_PATH = (id: string, targetId: string) =>
  `/api/v1/artifacts/${encodeURIComponent(id)}/links/${encodeURIComponent(targetId)}`;

const ARTIFACT_ENTITY_PATH = (id: string, entityId: string) =>
  `/api/v1/artifacts/${encodeURIComponent(id)}/entities/${encodeURIComponent(entityId)}`;

const ENTITIES_PATH = (params?: {
  kind?: EntityKind;
  q?: string;
  limit?: number;
  cursor?: string;
}) => {
  const qs = new URLSearchParams();
  if (params?.kind) qs.set("kind", params.kind);
  if (params?.q) qs.set("q", params.q);
  if (params?.limit) qs.set("limit", String(params.limit));
  if (params?.cursor) qs.set("cursor", params.cursor);
  const s = qs.toString();
  return `/api/v1/entities${s ? `?${s}` : ""}`;
};

const ENTITY_TIMELINE_PATH = (
  entityRef: string,
  params?: {
    kinds?: EntityTimelineKind[];
    since?: string;
    before?: string;
    limit?: number;
    cursor?: string;
  },
) => {
  const qs = new URLSearchParams();
  if (params?.kinds?.length) qs.set("kinds", params.kinds.join(","));
  if (params?.since) qs.set("since", params.since);
  if (params?.before) qs.set("before", params.before);
  if (params?.limit) qs.set("limit", String(params.limit));
  if (params?.cursor) qs.set("cursor", params.cursor);
  const s = qs.toString();
  return `/api/v1/entities/${encodeURIComponent(entityRef)}/timeline${s ? `?${s}` : ""}`;
};

const GRAPH_RULE_PATH = (scopeKind: KgAutoExtractScopeKind, scopeId: string) =>
  `/api/v1/graph/rules/${encodeURIComponent(scopeKind)}/${encodeURIComponent(scopeId)}`;

export const kgKeys = {
  backlinks: (artifactId: string) => ["kg", "backlinks", artifactId] as const,
  artifactEntities: (artifactId: string) =>
    ["kg", "artifact-entities", artifactId] as const,
  entities: (kind?: EntityKind, q?: string) =>
    ["kg", "entities", kind ?? "", q ?? ""] as const,
  timeline: (entityRef: string, kinds?: EntityTimelineKind[]) =>
    ["kg", "timeline", entityRef, (kinds ?? []).join(",")] as const,
  rule: (scopeKind: KgAutoExtractScopeKind, scopeId: string) =>
    ["kg", "rule", scopeKind, scopeId] as const,
};

const LinkMutationResponseSchema = z
  .object({
    id: z.string(),
    sourceArtifactId: z.string().optional(),
    targetArtifactId: z.string().optional(),
    linkKind: z.string().optional(),
    createdAt: z.string().optional(),
  })
  .passthrough();

const EntityMutationResponseSchema = z
  .object({
    entityId: z.string(),
    kind: z.enum(["person", "company", "project"]).optional(),
    canonicalKey: z.string().optional(),
    displayName: z.string().optional(),
    source: z
      .enum([
        "auto_member",
        "auto_commenter",
        "auto_domain",
        "auto_folder",
        "auto_project",
        "explicit",
        "capture_ai",
      ])
      .optional(),
    status: z.enum(["confirmed", "suggested", "dismissed"]),
    confidence: z.number().optional(),
    evidence: z.string().nullable().optional(),
    reviewedAt: z.string().nullable().optional(),
    updatedAt: z.string().optional(),
  })
  .passthrough();

export function useBacklinks(
  artifactId: string,
  opts: { enabled: boolean; limit?: number },
) {
  const limit = opts.limit ?? 20;
  return useInfiniteQuery({
    queryKey: kgKeys.backlinks(artifactId),
    queryFn: ({ pageParam, signal }) =>
      api.get(
        BACKLINKS_PATH(artifactId, {
          limit,
          cursor: pageParam ?? undefined,
        }),
        ArtifactBacklinksResponseSchema,
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: opts.enabled,
  });
}

export function useArtifactEntities(
  artifactId: string,
  opts: { enabled: boolean; includeSuggested?: boolean },
) {
  return useQuery({
    queryKey: kgKeys.artifactEntities(artifactId),
    queryFn: ({ signal }) =>
      api.get(
        ARTIFACT_ENTITIES_PATH(artifactId, {
          includeSuggested: opts.includeSuggested ?? true,
        }),
        ArtifactEntitiesResponseSchema,
        signal,
      ),
    enabled: opts.enabled,
  });
}

export function useListEntities(
  params: { kind?: EntityKind; q?: string; limit?: number },
  opts: { enabled: boolean },
) {
  return useQuery({
    queryKey: kgKeys.entities(params.kind, params.q),
    queryFn: ({ signal }) =>
      api.get(ENTITIES_PATH(params), ListEntitiesResponseSchema, signal),
    enabled: opts.enabled,
  });
}

export function useEntityTimeline(
  entityRef: string,
  opts: { enabled: boolean; kinds?: EntityTimelineKind[]; limit?: number },
) {
  const limit = opts.limit ?? 25;
  return useInfiniteQuery({
    queryKey: kgKeys.timeline(entityRef, opts.kinds),
    queryFn: ({ pageParam, signal }) =>
      api.get(
        ENTITY_TIMELINE_PATH(entityRef, {
          kinds: opts.kinds,
          limit,
          cursor: pageParam ?? undefined,
        }),
        EntityTimelineResponseSchema,
        signal,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: opts.enabled && entityRef.length > 0,
  });
}

export function useGraphRule(
  scopeKind: KgAutoExtractScopeKind,
  scopeId: string,
  opts: { enabled: boolean },
) {
  return useQuery({
    queryKey: kgKeys.rule(scopeKind, scopeId),
    queryFn: ({ signal }) =>
      api.get(
        GRAPH_RULE_PATH(scopeKind, scopeId),
        KgAutoExtractRuleSchema,
        signal,
      ),
    enabled: opts.enabled && scopeId.length > 0,
  });
}

export function useTagEntity(artifactId: string) {
  const qc = useQueryClient();
  const key = kgKeys.artifactEntities(artifactId);
  return useMutation({
    mutationFn: (input: TagEntityInput) =>
      api.send(
        "POST",
        ARTIFACT_ENTITIES_PATH(artifactId),
        input,
        EntityMutationResponseSchema,
      ),
    onMutate: async (input) => {
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<ArtifactEntitiesResponse>(key);
      const tempId = `temp-${Date.now()}`;
      const optimistic: ArtifactEntityItem = {
        entityId: tempId,
        kind: input.kind,
        canonicalKey:
          input.canonicalKey ??
          `${input.kind}:${input.displayName.toLowerCase()}`,
        displayName: input.displayName,
        source: input.source ?? "explicit",
        status:
          input.status ??
          (input.source === "capture_ai" ? "suggested" : "confirmed"),
        confidence: input.confidence ?? 1,
        evidence: input.evidence ?? null,
        reviewedAt: null,
        updatedAt: new Date().toISOString(),
      };
      qc.setQueryData<ArtifactEntitiesResponse>(key, (cur) => ({
        artifactId,
        entities: [...(cur?.entities ?? []), optimistic],
      }));
      return { prev, tempId };
    },
    onError: (_err, _input, ctx) => {
      if (ctx?.prev !== undefined) qc.setQueryData(key, ctx.prev);
    },
    onSuccess: (res, input, ctx) => {
      qc.setQueryData<ArtifactEntitiesResponse>(key, (cur) => {
        const list = cur?.entities ?? [];
        const withoutTemp = list.filter(
          (e) => e.entityId !== ctx?.tempId && e.entityId !== res.entityId,
        );
        const reconciled: ArtifactEntityItem = {
          entityId: res.entityId,
          kind: res.kind ?? input.kind,
          canonicalKey:
            res.canonicalKey ??
            input.canonicalKey ??
            `${input.kind}:${input.displayName.toLowerCase()}`,
          displayName: res.displayName ?? input.displayName,
          source: res.source ?? input.source ?? "explicit",
          status: res.status,
          confidence: res.confidence ?? input.confidence ?? 1,
          evidence: res.evidence ?? input.evidence ?? null,
          reviewedAt: res.reviewedAt ?? null,
          updatedAt: res.updatedAt ?? new Date().toISOString(),
        };
        return { artifactId, entities: [...withoutTemp, reconciled] };
      });
      void qc.invalidateQueries({ queryKey: key });
    },
  });
}

export function useReviewEntity(artifactId: string) {
  const qc = useQueryClient();
  const key = kgKeys.artifactEntities(artifactId);
  return useMutation({
    mutationFn: ({
      entityId,
      status,
    }: {
      entityId: string;
      status: ReviewEntityInput["status"];
    }) =>
      api.send(
        "PATCH",
        ARTIFACT_ENTITY_PATH(artifactId, entityId),
        { status },
        EntityMutationResponseSchema,
      ),
    onMutate: async ({ entityId, status }) => {
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<ArtifactEntitiesResponse>(key);
      qc.setQueryData<ArtifactEntitiesResponse>(key, (cur) =>
        cur
          ? {
              ...cur,
              entities: cur.entities
                .map((e) =>
                  e.entityId === entityId
                    ? { ...e, status, reviewedAt: new Date().toISOString() }
                    : e,
                )
                .filter((e) => e.status !== "dismissed"),
            }
          : cur,
      );
      return { prev };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev !== undefined) qc.setQueryData(key, ctx.prev);
    },
    onSuccess: (res) => {
      qc.setQueryData<ArtifactEntitiesResponse>(key, (cur) =>
        cur
          ? {
              ...cur,
              entities: cur.entities
                .map((e) =>
                  e.entityId === res.entityId
                    ? {
                        ...e,
                        status: res.status,
                        reviewedAt: res.reviewedAt ?? e.reviewedAt,
                        updatedAt: res.updatedAt ?? e.updatedAt,
                      }
                    : e,
                )
                .filter((e) => e.status !== "dismissed"),
            }
          : cur,
      );
      void qc.invalidateQueries({ queryKey: key });
    },
  });
}

export function useUntagEntity(artifactId: string) {
  const qc = useQueryClient();
  const key = kgKeys.artifactEntities(artifactId);
  return useMutation({
    mutationFn: (entityId: string) =>
      api.send("DELETE", ARTIFACT_ENTITY_PATH(artifactId, entityId), undefined),
    onMutate: async (entityId) => {
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<ArtifactEntitiesResponse>(key);
      qc.setQueryData<ArtifactEntitiesResponse>(key, (cur) =>
        cur
          ? {
              ...cur,
              entities: cur.entities.filter((e) => e.entityId !== entityId),
            }
          : cur,
      );
      return { prev };
    },
    onError: (_err, _entityId, ctx) => {
      if (ctx?.prev !== undefined) qc.setQueryData(key, ctx.prev);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: key });
    },
  });
}

export function useCreateSupersedesLink(artifactId: string) {
  const qc = useQueryClient();
  const key = kgKeys.backlinks(artifactId);
  return useMutation({
    mutationFn: (
      input: LinkArtifactInput & {
        targetTitle?: string;
        targetFormat?: LineageLinkItem["format"];
      },
    ) => {
      const { targetTitle: _t, targetFormat: _f, ...body } = input;
      return api.send(
        "POST",
        ARTIFACT_LINKS_PATH(artifactId),
        body,
        LinkMutationResponseSchema,
      );
    },
    onMutate: async (input) => {
      await qc.cancelQueries({ queryKey: key });
      const prev =
        qc.getQueryData<InfiniteData<ArtifactBacklinksResponse>>(key);
      const tempId = `temp-link-${Date.now()}`;
      const optimistic: LineageLinkItem = {
        id: tempId,
        artifactId: input.targetArtifactId,
        title: input.targetTitle ?? input.targetArtifactId,
        format: input.targetFormat ?? "html",
        direction: "supersedes",
        sourceThreadId: input.sourceThreadId ?? null,
        sourceCommentId: input.sourceCommentId ?? null,
        targetThreadId: input.targetThreadId ?? null,
        targetCommentId: input.targetCommentId ?? null,
        createdAt: new Date().toISOString(),
      };
      qc.setQueryData<InfiniteData<ArtifactBacklinksResponse>>(key, (cur) => {
        if (!cur || cur.pages.length === 0) return cur;
        const [first, ...rest] = cur.pages;
        if (!first) return cur;
        return {
          ...cur,
          pages: [
            { ...first, supersedes: [optimistic, ...first.supersedes] },
            ...rest,
          ],
        };
      });
      return { prev, tempId };
    },
    onError: (_err, _input, ctx) => {
      if (ctx?.prev !== undefined) qc.setQueryData(key, ctx.prev);
    },
    onSuccess: (res, _input, ctx) => {
      qc.setQueryData<InfiniteData<ArtifactBacklinksResponse>>(key, (cur) => {
        if (!cur || cur.pages.length === 0) return cur;
        const [first, ...rest] = cur.pages;
        if (!first) return cur;
        return {
          ...cur,
          pages: [
            {
              ...first,
              supersedes: first.supersedes.map((l) =>
                l.id === ctx?.tempId ? { ...l, id: res.id } : l,
              ),
            },
            ...rest,
          ],
        };
      });
      void qc.invalidateQueries({ queryKey: key });
    },
  });
}

export function useRemoveSupersedesLink(artifactId: string) {
  const qc = useQueryClient();
  const key = kgKeys.backlinks(artifactId);
  return useMutation({
    mutationFn: (targetId: string) =>
      api.send("DELETE", ARTIFACT_LINK_PATH(artifactId, targetId), undefined),
    onMutate: async (targetId) => {
      await qc.cancelQueries({ queryKey: key });
      const prev =
        qc.getQueryData<InfiniteData<ArtifactBacklinksResponse>>(key);
      qc.setQueryData<InfiniteData<ArtifactBacklinksResponse>>(key, (cur) => {
        if (!cur || cur.pages.length === 0) return cur;
        const [first, ...rest] = cur.pages;
        if (!first) return cur;
        return {
          ...cur,
          pages: [
            {
              ...first,
              supersedes: first.supersedes.filter(
                (l) => l.artifactId !== targetId,
              ),
            },
            ...rest,
          ],
        };
      });
      return { prev };
    },
    onError: (_err, _targetId, ctx) => {
      if (ctx?.prev !== undefined) qc.setQueryData(key, ctx.prev);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: key });
    },
  });
}

export function useUpdateGraphRule(
  scopeKind: KgAutoExtractScopeKind,
  scopeId: string,
) {
  const qc = useQueryClient();
  const key = kgKeys.rule(scopeKind, scopeId);
  return useMutation({
    mutationFn: (enabled: boolean) =>
      api.send(
        "PUT",
        GRAPH_RULE_PATH(scopeKind, scopeId),
        { enabled },
        KgAutoExtractRuleSchema,
      ),
    onMutate: async (enabled) => {
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<KgAutoExtractRule>(key);
      qc.setQueryData<KgAutoExtractRule>(key, (cur) => ({
        scopeKind,
        scopeId,
        enabled,
        updatedAt: cur?.updatedAt ?? new Date().toISOString(),
      }));
      return { prev };
    },
    onError: (_err, _enabled, ctx) => {
      if (ctx?.prev !== undefined) qc.setQueryData(key, ctx.prev);
    },
    onSuccess: (res) => {
      qc.setQueryData(key, res);
    },
  });
}

export type { EntityItemSchema };
