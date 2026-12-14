import {
  INBOX_SEARCH_DEFAULT_LIMIT,
  INBOX_SEARCH_MAX_PAGE,
  type InboxBulkResponse,
  InboxBulkResponseSchema,
  type InboxFacetKind,
  type InboxFacetsResponse,
  InboxFacetsResponseSchema,
  type InboxSavedFilter,
  type InboxSavedFilterCreateBody,
  type InboxSavedFilterPatchBody,
  InboxSavedFilterSchema,
  type InboxSavedFiltersResponse,
  InboxSavedFiltersResponseSchema,
  type InboxSearchGroup,
  type InboxSearchResponse,
  InboxSearchResponseSchema,
  type InboxSearchScope,
  type InboxSearchSort,
  parseInboxQuery,
  R,
} from "@oa/shared";
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ApiClientError, api } from "./client";
import { beginTriage, type TriageInput } from "./inbox-optimistic";

export type InboxSearchParams = {
  q: string;
  scope: InboxSearchScope;
  group: InboxSearchGroup;
  sort?: InboxSearchSort;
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
  lists: () => ["inbox-search", "list"] as const,
  search: (p: InboxSearchParams) => ["inbox-search", "list", p] as const,
  pages: (p: Omit<InboxSearchParams, "page">) =>
    ["inbox-search", "list", "pages", p] as const,
  allFacets: () => ["inbox-search", "facets"] as const,
  facets: (p: InboxFacetsParams) => ["inbox-search", "facets", p] as const,
  filters: () => ["inbox-search", "filters"] as const,
};

export function buildInboxSearchUrl(params: InboxSearchParams): string {
  const sp = new URLSearchParams();
  if (params.q) sp.set("q", params.q);
  sp.set("scope", params.scope);
  sp.set("group", params.group);
  if (params.sort && params.sort !== "newest") sp.set("sort", params.sort);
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
    // Preserve page transitions, but never show Snoozed results under All or vice versa.
    placeholderData: (previous) =>
      previous?.scope === params.scope &&
      previous.parsed.filters.is.includes("snoozed") ===
        parseInboxQuery(params.q).filters.is.includes("snoozed")
        ? previous
        : undefined,
    staleTime: 10_000,
    retry: (count, err) =>
      !(err instanceof ApiClientError && err.status < 500) && count < 1,
  });
}

/**
 * #4358: server-paged search that appends pages behind "Show more" (Inbox >
 * Decisions). Each page is one bounded `/inbox/search` call; never a client
 * list of everything.
 */
export function useInboxSearchPages(
  params: Omit<InboxSearchParams, "page">,
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: inboxSearchKeys.pages(params),
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        buildInboxSearchUrl({ ...params, page: pageParam }),
        InboxSearchResponseSchema,
        signal,
      ),
    getNextPageParam: (last: InboxSearchResponse) =>
      last.hasMore && last.page < INBOX_SEARCH_MAX_PAGE
        ? last.page + 1
        : undefined,
    enabled,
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

function sortSavedFilters(
  filters: readonly InboxSavedFilter[],
): InboxSavedFilter[] {
  return [...filters].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position;
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Per-user saved inbox filters query (#4145 Slice 3B).
 * Caller MUST pass `enabled: false` whenever `inbox.search_v2` is off.
 */
export function useInboxSavedFilters(enabled: boolean) {
  return useQuery<InboxSavedFiltersResponse>({
    queryKey: inboxSearchKeys.filters(),
    queryFn: ({ signal }) =>
      api.get(R.inboxFilters, InboxSavedFiltersResponseSchema, signal),
    enabled,
    staleTime: 30_000,
    retry: (count, err) =>
      !(err instanceof ApiClientError && err.status < 500) && count < 1,
  });
}

/** Create a custom saved inbox filter (`POST /api/v1/me/inbox/filters`). */
export function useCreateInboxFilter() {
  const qc = useQueryClient();
  return useMutation<InboxSavedFilter, unknown, InboxSavedFilterCreateBody>({
    mutationFn: (body) =>
      api.send("POST", R.inboxFilters, body, InboxSavedFilterSchema),
    onSuccess: (created) => {
      qc.setQueryData<InboxSavedFiltersResponse>(
        inboxSearchKeys.filters(),
        (prev) => ({
          filters: sortSavedFilters([
            ...(prev?.filters ?? []).filter((f) => f.id !== created.id),
            created,
          ]),
        }),
      );
      void qc.invalidateQueries({ queryKey: inboxSearchKeys.filters() });
    },
  });
}

/** Rename or update a custom saved inbox filter (`PATCH /api/v1/me/inbox/filters/:id`). */
export function useUpdateInboxFilter() {
  const qc = useQueryClient();
  return useMutation<
    InboxSavedFilter,
    unknown,
    { id: string; body: InboxSavedFilterPatchBody }
  >({
    mutationFn: ({ id, body }) =>
      api.send("PATCH", R.inboxFilter(id), body, InboxSavedFilterSchema),
    onSuccess: (updated) => {
      qc.setQueryData<InboxSavedFiltersResponse>(
        inboxSearchKeys.filters(),
        (prev) => ({
          filters: sortSavedFilters(
            (prev?.filters ?? []).map((f) =>
              f.id === updated.id ? updated : f,
            ),
          ),
        }),
      );
      void qc.invalidateQueries({ queryKey: inboxSearchKeys.filters() });
    },
  });
}

/** Delete a custom saved inbox filter (`DELETE /api/v1/me/inbox/filters/:id`). */
export function useDeleteInboxFilter() {
  const qc = useQueryClient();
  return useMutation<void, unknown, string>({
    mutationFn: (id) => api.send("DELETE", R.inboxFilter(id), undefined),
    onSuccess: (_res, id) => {
      qc.setQueryData<InboxSavedFiltersResponse>(
        inboxSearchKeys.filters(),
        (prev) => ({
          filters: (prev?.filters ?? []).filter((f) => f.id !== id),
        }),
      );
      void qc.invalidateQueries({ queryKey: inboxSearchKeys.filters() });
    },
  });
}

/**
 * Bulk triage inbox items (`POST /api/v1/me/inbox/bulk`):
 * `done`, `read`, `snooze`, or `mute_source` on up to 50 items.
 * Invalidates search lists, preset counts, facets, legacy inbox, and `/me` badge counts.
 */
export function useInboxBulkTriage() {
  const qc = useQueryClient();
  return useMutation<
    InboxBulkResponse,
    unknown,
    TriageInput,
    ReturnType<typeof beginTriage>
  >({
    mutationFn: ({ undoItems: _undoItems, ...body }) =>
      api.send("POST", R.inboxBulk, body, InboxBulkResponseSchema),
    onMutate: (body) => beginTriage(qc, inboxSearchKeys.lists(), body),
    onSuccess: (res, _body, ctx) => ctx.reconcile(res),
    onError: (_error, _body, ctx) => ctx?.reconcile(),
    onSettled: (_res, _error, _body, ctx) => ctx?.finish(),
  });
}
