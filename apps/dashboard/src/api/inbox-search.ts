import {
  INBOX_SEARCH_DEFAULT_LIMIT,
  type InboxFacetKind,
  type InboxFacetsResponse,
  InboxFacetsResponseSchema,
  type InboxSearchGroup,
  type InboxSearchResponse,
  InboxSearchResponseSchema,
  type InboxSearchScope,
  R,
} from "@oa/shared";
import { keepPreviousData, useQueries, useQuery } from "@tanstack/react-query";
import { ApiClientError, api } from "./client";

export type InboxSearchParams = {
  q: string;
  scope: InboxSearchScope;
  group: InboxSearchGroup;
  page: number;
  limit?: number;
  splitLiveAway?: boolean;
};

export type InboxFacetsParams = {
  kind: InboxFacetKind;
  q: string;
  scope: InboxSearchScope;
};

export const inboxSearchKeys = {
  all: ["inbox-search"] as const,
  search: (p: InboxSearchParams) => ["inbox-search", "list", p] as const,
  facets: (p: InboxFacetsParams) => ["inbox-search", "facets", p] as const,
};

export function buildInboxSearchUrl(params: InboxSearchParams): string {
  const sp = new URLSearchParams();
  if (params.q) sp.set("q", params.q);
  sp.set("scope", params.scope);
  sp.set("group", params.group);
  sp.set("page", String(params.page));
  sp.set("limit", String(params.limit ?? INBOX_SEARCH_DEFAULT_LIMIT));
  if (params.splitLiveAway !== undefined) {
    sp.set("splitLiveAway", params.splitLiveAway ? "1" : "0");
  }
  return `${R.inboxSearch}?${sp.toString()}`;
}

export function buildInboxFacetsUrl(params: InboxFacetsParams): string {
  const sp = new URLSearchParams();
  sp.set("kind", params.kind);
  if (params.q) sp.set("q", params.q);
  sp.set("scope", params.scope);
  return `${R.inboxFacets}?${sp.toString()}`;
}

/**
 * ACL-scoped GitHub-style inbox search hook (#4145 Slice 3A).
 * Caller MUST pass `enabled: false` whenever `inbox.search_v2` is off.
 */
export function useInboxSearch(params: InboxSearchParams, enabled: boolean) {
  return useQuery<InboxSearchResponse>({
    queryKey: inboxSearchKeys.search(params),
    queryFn: ({ signal }) =>
      api.get(buildInboxSearchUrl(params), InboxSearchResponseSchema, signal),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    retry: (count, err) =>
      !(err instanceof ApiClientError && err.status < 500) && count < 1,
  });
}

/**
 * ACL-scoped inbox facet autocomplete hook (#4145 Slice 3A).
 * Uses React Query's AbortSignal so stale responses never overwrite fresher input.
 */
export function useInboxFacets(params: InboxFacetsParams, enabled: boolean) {
  return useQuery<InboxFacetsResponse>({
    queryKey: inboxSearchKeys.facets(params),
    queryFn: ({ signal }) =>
      api.get(buildInboxFacetsUrl(params), InboxFacetsResponseSchema, signal),
    enabled,
    staleTime: 15_000,
    retry: false,
  });
}

/**
 * Live count badges for desktop rail built-in presets (#4145 Slice 3A).
 * Fetches `limit=1` totals via `/api/v1/inbox/search`; returns `undefined`
 * while loading or on error so badges degrade gracefully.
 */
export function useInboxPresetCounts(
  presets: readonly { id: string; query: string; scope: InboxSearchScope }[],
  enabled: boolean,
): Record<string, number | undefined> {
  const results = useQueries({
    queries: presets.map((preset) => {
      const params: InboxSearchParams = {
        q: preset.query,
        scope: preset.scope,
        group: "date",
        page: 1,
        limit: 1,
      };
      return {
        queryKey: inboxSearchKeys.search(params),
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          api.get(
            buildInboxSearchUrl(params),
            InboxSearchResponseSchema,
            signal,
          ),
        enabled,
        staleTime: 30_000,
        retry: false,
      };
    }),
  });
  const counts: Record<string, number | undefined> = {};
  presets.forEach((preset, idx) => {
    counts[preset.id] = results[idx]?.data?.total;
  });
  return counts;
}
