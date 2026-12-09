// The contract is the artifact jp3RtzkygV1sijvM, section 2: the asks this
// viewer may see in the page's `[data-oa-ask]` slots, filtered by the server.
import {
  type AskSlot,
  AskSlotListSchema,
  AskSlotSchema,
  LIVE_ASK_SEEN_MAX,
  LiveAskListPageSchema,
  R,
} from "@oa/shared";
import {
  type QueryClient,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useRef } from "react";
import { overlayPendingAsksOnSlotList } from "./askOptimistic";
import { ApiClientError, api } from "./client";

export { type AskSlot, AskSlotSchema };

/** Every page's slot list; invalidated by the comments event stream and by an answer. */
export const ASK_SLOTS_KEY = ["ask-slots"] as const;
export const askSlotsKey = (id: string) => [...ASK_SLOTS_KEY, id] as const;

type LiveAskPage = {
  items: AskSlot[];
  olderCount: number;
  next: unknown;
};

type LiveAskInfiniteData = {
  pages: LiveAskPage[];
  pageParams: unknown[];
};

const isLiveAskInfiniteData = (d: unknown): d is LiveAskInfiniteData =>
  typeof d === "object" &&
  d !== null &&
  "pages" in d &&
  Array.isArray((d as { pages?: unknown }).pages);

const slotEntryId = (
  queryKey: readonly unknown[],
  slot: AskSlot,
  pageIdx?: number,
): string =>
  `${JSON.stringify(queryKey)}${pageIdx === undefined ? "" : `::p${pageIdx}`}::${slot.home.artifactId}::${slot.threadId}::${slot.commentId}::${slot.key}`;

/** Visit every cached AskSlot (standard and live ask surfaces) matching `match`, with its per-cache entry id. */
export function forEachAskSlotInCaches(
  qc: QueryClient,
  match: (slot: AskSlot) => boolean,
  visit: (slot: AskSlot, entryId: string) => void,
): void {
  for (const [queryKey, data] of qc.getQueriesData<unknown>({
    queryKey: ASK_SLOTS_KEY,
  })) {
    if (Array.isArray(data)) {
      for (const slot of data as AskSlot[]) {
        if (match(slot)) visit(slot, slotEntryId(queryKey, slot));
      }
    } else if (isLiveAskInfiniteData(data)) {
      data.pages.forEach((page, pageIdx) => {
        for (const slot of page.items) {
          if (match(slot)) visit(slot, slotEntryId(queryKey, slot, pageIdx));
        }
      });
    }
  }
}

/** Surgically patch every cached AskSlot (standard and live ask surfaces) matching `match`. */
export function mapAskSlotCaches(
  qc: QueryClient,
  match: (slot: AskSlot) => boolean,
  update: (slot: AskSlot, entryId: string) => AskSlot,
): void {
  for (const [queryKey, data] of qc.getQueriesData<unknown>({
    queryKey: ASK_SLOTS_KEY,
  })) {
    if (Array.isArray(data)) {
      let changed = false;
      const next = (data as AskSlot[]).map((slot) => {
        if (!match(slot)) return slot;
        const updated = update(slot, slotEntryId(queryKey, slot));
        if (updated !== slot) changed = true;
        return updated;
      });
      if (changed) qc.setQueryData(queryKey, next);
    } else if (isLiveAskInfiniteData(data)) {
      let changed = false;
      const pages = data.pages.map((page, pageIdx) => {
        let pageChanged = false;
        const items = page.items.map((slot) => {
          if (!match(slot)) return slot;
          const updated = update(slot, slotEntryId(queryKey, slot, pageIdx));
          if (updated !== slot) pageChanged = true;
          return updated;
        });
        if (!pageChanged) return page;
        changed = true;
        return { ...page, items };
      });
      if (changed) qc.setQueryData(queryKey, { ...data, pages });
    }
  }
}

/**
 * #3504: per-QueryClient refresh generation incremented when a comment/ask
 * mutation settles or a live `comments` event arrives. Normal reads omit
 * `Cache-Control` and use default fetch caching so `#2536`'s 5 s per-viewer
 * browser and server caches still hit; explicit refreshes use
 * `cache: "reload"` + `Cache-Control: no-cache` so they bypass and refresh
 * both Chromium's HTTP cache and a separately primed Worker isolate cache.
 */
const freshGen = new WeakMap<QueryClient, number>();
const seenGen = new WeakMap<QueryClient, Map<string, number>>();

const markAskSlotsFresh = (qc: QueryClient): void => {
  freshGen.set(qc, (freshGen.get(qc) ?? 0) + 1);
};

/**
 * Marks ask-slots stale and triggers a cache-bypassing refetch. If a slot GET
 * is already in flight (for instance the initial load when a mutation settles
 * before it resolves), wait for that pre-mutation fetch to land first so
 * TanStack Query does not join it and drop the invalidation (#3504, cf. #3095).
 */
export const invalidateAskSlots = async (qc: QueryClient): Promise<void> => {
  markAskSlotsFresh(qc);
  const inFlight = qc
    .getQueryCache()
    .findAll({ queryKey: ASK_SLOTS_KEY, fetchStatus: "fetching" });
  if (inFlight.length > 0) {
    await Promise.all(inFlight.map((q) => q.promise?.catch(() => undefined)));
  }
  await qc.invalidateQueries({ queryKey: ASK_SLOTS_KEY });
};

/**
 * The slots the server has an ask for, on this page. A 404 (no such route yet,
 * or no slots) is an empty list. Only fetched once the frame has reported a slot.
 */
export const useAskSlots = (artifactId: string, enabled = true) => {
  const qc = useQueryClient();
  return useQuery({
    enabled,
    queryKey: askSlotsKey(artifactId),
    staleTime: 5_000,
    retry: (n, e) =>
      !(e instanceof ApiClientError && e.status === 404) && n < 1,
    queryFn: async ({ signal }): Promise<AskSlot[]> => {
      const target = freshGen.get(qc) ?? 0;
      let seen = seenGen.get(qc);
      if (!seen) {
        seen = new Map();
        seenGen.set(qc, seen);
      }
      const fresh = target > (seen.get(artifactId) ?? 0);
      const recordSeen = () => {
        if ((seen.get(artifactId) ?? 0) < target) seen.set(artifactId, target);
      };
      try {
        const out = await api.get(
          R.askSlots(artifactId),
          AskSlotListSchema,
          signal,
          fresh
            ? { cache: "reload", headers: { "Cache-Control": "no-cache" } }
            : undefined,
        );
        recordSeen();
        return overlayPendingAsksOnSlotList(qc, out);
      } catch (e) {
        if (e instanceof ApiClientError && e.status === 404) {
          recordSeen();
          return [];
        }
        throw e;
      }
    },
  });
};

export function useLiveAsks(
  artifactId: string,
  marker: import("../viewer/bridge").ReportedAskSlot,
  visit: string,
  requestGroups: number,
  seen: { current: string[] },
) {
  const qc = useQueryClient();
  const list = marker.kind === "list";
  const cutoff = useRef<string | null>(null);
  type Cursor = { older: number | null; newer: number | null; asOf?: string };
  const first: Cursor = { older: 0, newer: 0 };
  return useInfiniteQuery({
    queryKey: [
      ...askSlotsKey(artifactId),
      list ? "list" : "references",
      list ? visit : null,
      marker.agent,
      marker.page,
      marker.person,
      marker.pins,
    ],
    retry: false,
    gcTime: 0,
    initialPageParam: first,

    queryFn: async ({
      signal,
      pageParam,
    }): Promise<{
      items: AskSlot[];
      olderCount: number;
      next: Cursor | undefined;
    }> => {
      const params = new URLSearchParams({
        view: list ? "list" : "references",
      });
      if (list) {
        if (marker.pins?.length) params.set("pins", marker.pins.join(","));
        if (marker.agent) params.set("agent", marker.agent);
        if (marker.page) params.set("page", marker.page);
        if (marker.person) params.set("person", marker.person);
        if (seen.current.length)
          params.set(
            "seen",
            seen.current.slice(0, LIVE_ASK_SEEN_MAX).join(","),
          );
        const read = () =>
          api.get(
            `${R.askSlots(artifactId)}?${params}`,
            LiveAskListPageSchema,
            signal,
            { cache: "no-store" },
          );
        // Read at most one older and one newer batch per loaded page. Both
        // cursors survive Show more, even when arrivals outpace polling.
        const items: AskSlot[] = [];
        let older: number | null = null;
        let newer: number | null = null;
        let asOf = pageParam.asOf;
        const before = cutoff.current;
        if (pageParam.older !== null) {
          params.set("offset", String(pageParam.older));
          if (before) params.set("before", before);
          const page = await read();
          items.push(...page.items);
          older = page.nextOffset;
          cutoff.current ??= page.asOf ?? null;
        }
        const olderCount = items.length;
        if (before && pageParam.newer !== null) {
          params.delete("before");
          if (asOf) params.set("before", asOf);
          params.set("after", before);
          params.set("offset", String(pageParam.newer));
          const delta = await read();
          items.push(...delta.items);
          newer = delta.nextOffset;
          asOf ??= delta.asOf;
        }
        return {
          items: overlayPendingAsksOnSlotList(qc, items),
          olderCount,
          next:
            older !== null || newer !== null
              ? { older, newer, asOf }
              : undefined,
        };
      }
      const items = await api.get(
        `${R.askSlots(artifactId)}?${params}`,
        AskSlotListSchema,
        signal,
        { cache: "no-store" },
      );
      return {
        items: overlayPendingAsksOnSlotList(qc, items),
        olderCount: items.length,
        next: undefined,
      };
    },
    getNextPageParam: (last) => last.next,
    refetchInterval: (q) =>
      Math.max(
        5000,
        3000 *
          requestGroups *
          (q.state.data?.pages.length ?? 1) *
          (list && cutoff.current ? 2 : 1),
      ),
  });
}
