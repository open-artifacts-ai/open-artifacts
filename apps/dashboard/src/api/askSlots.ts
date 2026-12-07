// The contract is the artifact jp3RtzkygV1sijvM, section 2: the asks this
// viewer may see in the page's `[data-oa-ask]` slots, filtered by the server.
import {
  type AskSlot,
  AskSlotListSchema,
  AskSlotSchema,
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
import { ApiClientError, api } from "./client";

export { type AskSlot, AskSlotSchema };

/** Every page's slot list; invalidated by the comments event stream and by an answer. */
export const ASK_SLOTS_KEY = ["ask-slots"] as const;
export const askSlotsKey = (id: string) => [...ASK_SLOTS_KEY, id] as const;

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
        return out;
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
  const list = marker.kind === "list";
  const cutoff = useRef<string | null>(null);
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
    initialPageParam: 0,

    queryFn: async ({
      signal,
      pageParam,
    }): Promise<{ items: AskSlot[]; nextOffset: number | null }> => {
      const params = new URLSearchParams({
        view: list ? "list" : "references",
      });
      if (list) {
        if (marker.pins?.length) params.set("pins", marker.pins.join(","));
        if (marker.agent) params.set("agent", marker.agent);
        if (marker.page) params.set("page", marker.page);
        if (marker.person) params.set("person", marker.person);
        if (seen.current.length) params.set("seen", seen.current.join(","));
        params.set("offset", String(pageParam));
        const read = () =>
          api.get(
            `${R.askSlots(artifactId)}?${params}`,
            LiveAskListPageSchema,
            signal,
            { cache: "no-store" },
          );
        if (cutoff.current) params.set("before", cutoff.current);
        const page = await read();
        // Keep older pages pageable while new arrivals append to the current visit.
        if (pageParam === 0 && cutoff.current) {
          params.delete("before");
          params.set("after", cutoff.current);
          const items = [...page.items];
          let offset: number | null = 0;
          while (offset !== null) {
            params.set("offset", String(offset));
            const delta = await read();
            if (delta.asOf) params.set("before", delta.asOf);
            items.push(...delta.items);
            offset = delta.nextOffset;
          }
          return { ...page, items };
        }
        if (pageParam === 0 && page.nextOffset !== null && page.asOf)
          cutoff.current = page.asOf;
        return page;
      }
      const items = await api.get(
        `${R.askSlots(artifactId)}?${params}`,
        AskSlotListSchema,
        signal,
        { cache: "no-store" },
      );
      return { items, nextOffset: null };
    },
    getNextPageParam: (last) => last.nextOffset ?? undefined,
    refetchInterval: (q) =>
      Math.max(
        5000,
        3000 *
          requestGroups *
          ((q.state.data?.pages.length ?? 1) + Number(!!cutoff.current)),
      ),
  });
}
