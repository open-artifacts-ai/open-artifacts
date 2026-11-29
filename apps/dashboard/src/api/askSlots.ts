// The contract is the artifact jp3RtzkygV1sijvM, section 2: the asks this
// viewer may see in the page's `[data-oa-ask]` slots, filtered by the server.
import { type AskSlot, AskSlotListSchema, AskSlotSchema, R } from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { ApiClientError, api } from "./client";

export { type AskSlot, AskSlotSchema };

/** Every page's slot list; invalidated by the comments event stream and by an answer. */
export const ASK_SLOTS_KEY = ["ask-slots"] as const;
export const askSlotsKey = (id: string) => [...ASK_SLOTS_KEY, id] as const;

/**
 * The slots the server has an ask for, on this page. A 404 (no such route yet,
 * or no slots) is an empty list. Only fetched once the frame has reported a slot.
 */
export const useAskSlots = (artifactId: string, enabled = true) =>
  useQuery({
    enabled,
    queryKey: askSlotsKey(artifactId),
    staleTime: 5_000,
    retry: (n, e) =>
      !(e instanceof ApiClientError && e.status === 404) && n < 1,
    queryFn: async ({ signal }): Promise<AskSlot[]> => {
      try {
        // #3504: the server sets `Cache-Control: private, max-age=5` (#2536),
        // while TanStack Query holds `staleTime: 5_000`. Bypass the browser's
        // HTTP cache so invalidations (answer, edit, withdraw, resolve) and
        // live comment events always fetch the server's current state.
        return await api.get(
          R.askSlots(artifactId),
          AskSlotListSchema,
          signal,
          { cache: "no-store" },
        );
      } catch (e) {
        if (e instanceof ApiClientError && e.status === 404) return [];
        throw e;
      }
    },
  });
