import {
  HOSTED_AI_FLAG,
  type LibraryAskInput,
  LibraryAskResultSchema,
  LibraryAudienceResultSchema,
  LibraryAvailabilitySchema,
  type LibraryCreateInput,
  LibraryCreateResultSchema,
  R,
} from "@oa/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isEmbed } from "../embed";
import {
  getAssistantModelSyncState,
  reconcileAvailabilityRead,
} from "./assistantModelSync";
import { api } from "./client";
import { useFlag, useMePassiveQuery } from "./useFlag";

export const libraryAssistantQk = ["ai", "library"] as const;

/** Raw query wrapper so Settings can distinguish pending/error from confirmed OA routing. */
export function useLibraryAvailabilityQuery(active = true) {
  const qc = useQueryClient();
  const flag = useFlag(HOSTED_AI_FLAG);
  const me = useMePassiveQuery().data;
  const userId = me?.user.id;
  const eligible =
    active &&
    flag &&
    !isEmbed() &&
    // False for restricted and suspended members.
    me?.canConnect === true &&
    me.user.role !== "guest";
  const query = useQuery({
    queryKey: [...libraryAssistantQk, "availability", userId],
    enabled: eligible,
    retry: false,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      const startSeq = getAssistantModelSyncState(qc, userId).latestSeq;
      const avail = await api.get(
        R.aiLibrary,
        LibraryAvailabilitySchema,
        signal,
      );
      return reconcileAvailabilityRead(qc, userId, startSeq, avail);
    },
  });
  return { eligible, query };
}

/**
 * Null unless this member can use the Assistant here right now. Unknown,
 * flag off, not set up and refused all read the same, so nothing shows.
 */
export function useLibraryAvailability(active = true) {
  const { eligible, query } = useLibraryAvailabilityQuery(active);
  return eligible && !query.isError && query.data?.available
    ? query.data
    : null;
}

export function useForgetLibraryAvailability() {
  const qc = useQueryClient();
  return () => qc.resetQueries({ queryKey: libraryAssistantQk });
}

/** Asks again whether the Assistant is still available to this member. */
export function useRecheckLibraryAvailability() {
  const qc = useQueryClient();
  return () =>
    qc.invalidateQueries({
      queryKey: [...libraryAssistantQk, "availability"],
    });
}

export const askLibrary = (input: LibraryAskInput, signal: AbortSignal) =>
  api.send("POST", R.aiLibrary, input, LibraryAskResultSchema, signal);

export const createFromLibrary = (
  input: LibraryCreateInput,
  signal: AbortSignal,
) =>
  api.send("POST", R.aiLibraryCreate, input, LibraryCreateResultSchema, signal);

/** Who else would see a page made here. A member's own root needs no read. */
export function useLibraryAudience(
  dest: { spaceId?: string; folderId?: string },
  previewId: string | undefined,
) {
  const shared = Boolean(dest.spaceId || dest.folderId);
  const q = useQuery({
    queryKey: [
      ...libraryAssistantQk,
      "audience",
      dest.spaceId,
      dest.folderId,
      previewId,
    ],
    enabled: shared && previewId !== undefined,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    queryFn: ({ signal }) => {
      const qs = new URLSearchParams();
      if (dest.spaceId) qs.set("spaceId", dest.spaceId);
      if (dest.folderId) qs.set("folderId", dest.folderId);
      return api.get(
        `${R.aiLibraryAudience}?${qs}`,
        LibraryAudienceResultSchema,
        signal,
      );
    },
  });
  if (!shared) return { audience: "private" as const, failed: false, retry };
  function retry() {
    void q.refetch();
  }
  return {
    audience: q.isFetching || q.isError ? undefined : q.data?.audience,
    failed: q.isError && !q.isFetching,
    retry,
  };
}
