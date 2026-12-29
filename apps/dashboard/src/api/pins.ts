import {
  type ArtifactPin,
  ArtifactPinSchema,
  type ArtifactSummary,
  ArtifactSummarySchema,
  MAX_PINS_PER_FOLDER,
  type Me,
  type Page,
  PageSchema,
  PINNED_ROOT,
  R,
} from "@oa/shared";
import {
  type InfiniteData,
  onlineManager,
  type QueryClient,
  useInfiniteQuery,
  useMutationState,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { dismissToast, toast } from "../layout/toast";
import { uniqueItems } from "../library/useInfinite";
import { ApiClientError, api } from "./client";
import { fk } from "./folders";
import { mapMatching, mapPages, useOptimisticMutation } from "./optimistic";
import { qk } from "./queries";
import { useFlag } from "./useFlag";

type List = Page<ArtifactSummary>;
const pageSchema = PageSchema(ArtifactSummarySchema);
// Moves, archive, trash and access changes already invalidate ["artifacts"].
// Keep the personal lists separate from ordinary list filters and from each other.
const pinKey = (userId?: string, folderId?: string) =>
  ["artifacts", "pins", userId, folderId ?? null] as const;

const pinLoadErrorToastId = (userId: string | undefined, folderId: string) =>
  `oa-pins-load-error:${userId ?? ""}:${folderId}`;

const networkFetchCounts = new WeakMap<QueryClient, Map<string, number>>();
const loadErrorShownAtFetch = new WeakMap<QueryClient, Map<string, number>>();
const retryingLoadToasts = new WeakMap<QueryClient, Set<string>>();

function networkCountsFor(client: QueryClient) {
  let map = networkFetchCounts.get(client);
  if (!map) {
    map = new Map();
    networkFetchCounts.set(client, map);
  }
  return map;
}

function shownFetchCountsFor(client: QueryClient) {
  let map = loadErrorShownAtFetch.get(client);
  if (!map) {
    map = new Map();
    loadErrorShownAtFetch.set(client, map);
  }
  return map;
}

function retryingFor(client: QueryClient) {
  let set = retryingLoadToasts.get(client);
  if (!set) {
    set = new Set();
    retryingLoadToasts.set(client, set);
  }
  return set;
}

const pinQueryOptions = (
  client: QueryClient,
  userId?: string,
  folderId?: string,
) => {
  const fetchKey = pinLoadErrorToastId(userId, folderId ?? "");
  return {
    queryKey: pinKey(userId, folderId),
    retry: false as const,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({
      pageParam,
      signal,
    }: {
      pageParam: string | undefined;
      signal: AbortSignal;
    }) => {
      // The pinned endpoint is exclusive of scope, sort and all other filters.
      const params = new URLSearchParams({ pinned: "true" });
      if (folderId) params.set("folderId", folderId);
      if (pageParam) params.set("cursor", pageParam);
      const result = await api.get(
        `${R.artifacts}?${params}`,
        pageSchema,
        signal,
      );
      if (!signal.aborted) {
        const counts = networkCountsFor(client);
        counts.set(fetchKey, (counts.get(fetchKey) ?? 0) + 1);
      }
      return result;
    },
    getNextPageParam: (last: List) => last.nextCursor ?? undefined,
  };
};

export function usePinnedPages(userId?: string, folderId?: string) {
  const client = useQueryClient();
  const enabled = useFlag("library.pins") && !!userId;
  const query = useInfiniteQuery({
    ...pinQueryOptions(client, userId, folderId),
    enabled,
  });
  const items =
    enabled && query.data ? uniqueItems(query.data.pages) : undefined;
  const {
    status,
    fetchStatus,
    isError,
    isRefetchError,
    isPaused,
    dataUpdatedAt,
    isFetchNextPageError,
    fetchNextPage,
    refetch,
  } = query;
  const retry = useCallback(() => {
    void (isFetchNextPageError ? fetchNextPage() : refetch());
  }, [isFetchNextPageError, fetchNextPage, refetch]);
  const error = enabled && (isError || isPaused);
  const isOffline = enabled && (isPaused || (isError && offline()));
  const hint = error ? pinErrorHint(query.error, isPaused) : undefined;
  const settledSuccess =
    enabled &&
    status === "success" &&
    fetchStatus === "idle" &&
    !isError &&
    !isRefetchError &&
    !isPaused;
  return {
    items,
    count: query.hasNextPage ? undefined : items?.length,
    atLimit: (items?.length ?? 0) >= MAX_PINS_PER_FOLDER,
    loading: enabled && query.isPending && !isPaused,
    error,
    offline: isOffline,
    hint,
    settledSuccess,
    dataUpdatedAt,
    retry,
    more: enabled && query.hasNextPage,
    loadingMore: query.isFetchingNextPage,
    loadMore: () => void query.fetchNextPage(),
  };
}

export type PinLocation = {
  /** Absent when a cross-folder result doesn't disclose the containing folder. */
  id?: string;
  name: string;
  count?: number;
  /** A partial page can prove the cap has been reached without an exact total. */
  atLimit: boolean;
};

type Change = {
  artifact: ArtifactSummary;
  location: PinLocation;
  pin: ArtifactPin;
  recheck?: boolean;
};

function changeList(
  data: InfiniteData<List>,
  artifact: ArtifactSummary,
  pin: ArtifactPin,
  confirmed: boolean,
) {
  // Retain every cursor, including when removing the final row of a page.
  const pages = data.pages.map((page, index) => {
    const items = page.items.filter((row) => row.id !== pin.id);
    if (pin.pinned && index === 0) {
      items.unshift({ ...artifact, ...pin });
      // The local clock may lag the server. Optimistic pins always go first.
      if (confirmed) {
        // Match the server cursor's descending timestamp and binary ID order.
        items.sort((a, b) => {
          if (a.pinnedAt !== b.pinnedAt)
            return (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "");
          return a.id === b.id ? 0 : a.id > b.id ? -1 : 1;
        });
      }
    }
    return items.length === page.items.length &&
      items.every((row, i) => row === page.items[i])
      ? page
      : { ...page, items };
  });
  return { ...data, pages };
}

const offline = () => !onlineManager.isOnline() || !navigator.onLine;
export const OFFLINE_PINS = "You’re offline. Reconnect to retry.";
export const NETWORK_PINS_HINT = "Check your connection and try again.";
export const LOAD_PINS_ERROR = "Couldn’t load pinned pages";

const PIN_LIMIT_TOAST_ID = "oa-pin-limit-reached";

const pinActionErrorToastId = (artifactId: string, pinned: boolean) =>
  `oa-pin-action-error:${artifactId}:${pinned ? "pin" : "unpin"}`;

function isConnectivityError(error: unknown): boolean {
  if (error instanceof ApiClientError) return error.status === 0;
  if (error instanceof TypeError) return true;
  return false;
}

function pinErrorHint(error?: unknown, paused = false): string | undefined {
  if (paused || offline()) return OFFLINE_PINS;
  if (isConnectivityError(error)) return NETWORK_PINS_HINT;
  return undefined;
}

export function usePinActions(userId?: string) {
  const client = useQueryClient();
  const scope = `library.pins:${userId}`;
  const pending = useMutationState({
    filters: { mutationKey: [scope], status: "pending" },
    select: (m) => (m.state.variables as Change).pin.id,
  });

  // An old Undo or Retry toast must not act on a different person's session.
  function run(change: Change) {
    const session = client.getQueryState<Me>(qk.me);
    const me = session?.data;
    if (
      !userId ||
      me?.user.id !== userId ||
      !me.flags["library.pins"] ||
      (session?.error instanceof ApiClientError && session.error.status === 401)
    )
      return;
    if (
      client.isMutating({
        mutationKey: [scope],
        predicate: (m) =>
          (m.state.variables as Change).pin.id === change.pin.id,
      })
    )
      return;
    if (offline()) {
      failure(change);
      return;
    }
    mutate(change);
  }

  function failure(change: Change, error?: unknown) {
    toast({
      id: pinActionErrorToastId(change.pin.id, change.pin.pinned),
      title: change.pin.pinned ? "Couldn’t pin" : "Couldn’t unpin",
      description: pinErrorHint(error),
      tone: "danger",
      action: {
        label: "Retry",
        onClick: () => run({ ...change, recheck: true }),
      },
    });
  }

  const { mutate } = useOptimisticMutation<Change, ArtifactPin>({
    scope,
    mutationFn: async ({ pin, recheck }) => {
      // A lost response doesn't mean the write failed. Re-read before retry.
      if (recheck) {
        const current = await api.get(
          R.artifact(pin.id),
          ArtifactSummarySchema,
        );
        if (current.pinned === pin.pinned) {
          return {
            id: pin.id,
            pinned: pin.pinned,
            pinnedAt: current.pinnedAt ?? null,
          };
        }
      }
      return api.send(
        pin.pinned ? "POST" : "DELETE",
        R.artifactPin(pin.id),
        undefined,
        ArtifactPinSchema,
      );
    },
    edit(edit, { artifact, location, pin }) {
      const match = (row: ArtifactSummary) => row.id === artifact.id;
      const apply = (row: ArtifactSummary, result = pin) => ({
        ...row,
        ...result,
      });
      edit<ArtifactSummary>(qk.artifact(artifact.id), apply);
      // Ordinary lists have a parsed query object in slot two. Pinned lists
      // need membership edits, not just a changed glyph.
      for (const key of [["artifacts", {}], fk.childrenAll, ["search"]]) {
        edit<List | { pages: List[] }>(
          key,
          (data, result) =>
            mapPages<List>(data, (page) => {
              const items = mapMatching(page.items, match, (row) =>
                apply(row, result),
              );
              return items === page.items ? page : { ...page, items };
            }),
          true,
        );
      }
      for (const folderId of location.id
        ? [undefined, location.id]
        : [undefined]) {
        edit<InfiniteData<List>>(pinKey(userId, folderId), (data, result) =>
          changeList(data, artifact, result ?? pin, !!result),
        );
      }
    },
    onSuccess(result, { artifact, location }) {
      // Some cross-folder lists don't disclose locations. Don't guess root
      // membership. Reads still starting when we wrote had no snapshot to edit.
      const key = ["artifacts", "pins", userId];
      void client.invalidateQueries({
        queryKey: key,
        predicate: (q) => {
          const scope = q.queryKey[3];
          if (!location.id) return true;
          if (scope && scope !== location.id) return false;
          if (
            !scope &&
            result.pinned &&
            location.id !== PINNED_ROOT &&
            !artifact.folder
          )
            return true;
          const data = q.state.data as InfiniteData<List> | undefined;
          return (
            data?.pages.some((p) => p.items.some((a) => a.id === result.id)) !==
            result.pinned
          );
        },
      });
      dismissToast(pinActionErrorToastId(result.id, result.pinned));
      toast({
        title: result.pinned
          ? `Pinned to top of ${location.name}.`
          : `Unpinned “${artifact.title}”.`,
        action: {
          label: "Undo",
          onClick: () => toggle(artifact, location, !result.pinned),
        },
      });
    },
    onError(error, change) {
      if (
        error instanceof ApiClientError &&
        error.code === "pin_limit_reached"
      ) {
        const name = change.location.name;
        toast({
          id: PIN_LIMIT_TOAST_ID,
          title: `Folder pin limit reached (${MAX_PINS_PER_FOLDER}/${MAX_PINS_PER_FOLDER}).`,
          description: `Unpin an item in “${name}” to pin another.`,
          tone: "neutral",
        });
        void client.invalidateQueries({
          queryKey: ["artifacts", "pins", userId],
        });
      } else {
        failure(change, error);
      }
    },
  });

  function toggle(
    artifact: ArtifactSummary,
    location: PinLocation,
    pinned: boolean,
  ) {
    run({
      artifact,
      location,
      pin: {
        id: artifact.id,
        pinned,
        pinnedAt: pinned ? new Date().toISOString() : null,
      },
    });
  }

  return (artifact: ArtifactSummary, location: PinLocation) => ({
    pinned: !!artifact.pinned,
    pending: pending.includes(artifact.id),
    limited: !artifact.pinned && location.atLimit,
    location,
    toggle: () => toggle(artifact, location, !artifact.pinned),
  });
}

export type PinAction = ReturnType<ReturnType<typeof usePinActions>>;

type LoadErrorTarget = {
  toastId: string;
  queryKey: ReturnType<typeof pinKey>;
  userId?: string;
  folderId: string;
};

export function useViewerPin(artifact: ArtifactSummary, userId?: string) {
  const client = useQueryClient();
  const enabled =
    useFlag("library.pins") &&
    !!userId &&
    !artifact.archived &&
    !artifact.deletedAt;
  const folder = artifact.folder;
  const pinScope = folder?.id ?? PINNED_ROOT;
  const queryKey = pinKey(enabled ? userId : undefined, pinScope);
  const loadErrorToastId = pinLoadErrorToastId(userId, pinScope);
  const activeScope = `${artifact.id}:${userId ?? ""}:${pinScope}`;
  const pins = usePinnedPages(enabled ? userId : undefined, pinScope);
  const action = usePinActions(userId);
  const mountedRef = useRef(true);
  const activeScopeRef = useRef(activeScope);
  activeScopeRef.current = activeScope;
  const [retryingScope, setRetryingScope] = useState<string | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const currentNetworkFetchCount =
    networkCountsFor(client).get(loadErrorToastId) ?? 0;
  useEffect(() => {
    if (!pins.settledSuccess) return;
    const snapshots = shownFetchCountsFor(client);
    const shownCount = snapshots.get(loadErrorToastId);
    if (shownCount === undefined) return;
    if (currentNetworkFetchCount > shownCount) {
      snapshots.delete(loadErrorToastId);
      dismissToast(loadErrorToastId);
    }
  }, [client, pins.settledSuccess, currentNetworkFetchCount, loadErrorToastId]);

  // A page-only grant does not reveal the folder. Never apply the root cap
  // to a shared page unless we know it is an unfiled pin.
  const locationFor = (
    items?: ArtifactSummary[],
    hasNextPage = false,
  ): PinLocation => {
    const root =
      !folder &&
      (artifact.access === "owner" ||
        items?.some((row) => row.id === artifact.id));
    const scoped = Boolean(folder || root);
    return {
      id: folder?.id ?? (root ? PINNED_ROOT : undefined),
      name: folder?.name ?? (root ? "Library" : "Folder"),
      count: scoped && !hasNextPage ? items?.length : undefined,
      atLimit: scoped && (items?.length ?? 0) >= MAX_PINS_PER_FOLDER,
    };
  };

  function showLoadError(target: LoadErrorTarget, description?: string) {
    shownFetchCountsFor(client).set(
      target.toastId,
      networkCountsFor(client).get(target.toastId) ?? 0,
    );
    toast({
      id: target.toastId,
      title: LOAD_PINS_ERROR,
      description,
      tone: "danger",
      action: {
        label: "Retry",
        onClick: () => {
          void retryLoad(target, false);
        },
      },
    });
  }

  async function retryLoad(target: LoadErrorTarget, proceedAfterLoad: boolean) {
    const inFlight = retryingFor(client);
    if (inFlight.has(target.toastId)) return;
    if (offline()) {
      showLoadError(target, OFFLINE_PINS);
      return;
    }
    const startedScope = activeScopeRef.current;
    const beforeFetchCount = networkCountsFor(client).get(target.toastId) ?? 0;
    inFlight.add(target.toastId);
    if (proceedAfterLoad && mountedRef.current) setRetryingScope(startedScope);
    try {
      const existing = client
        .getQueryCache()
        .find({ queryKey: target.queryKey, exact: true });
      if (existing && !existing.isDisabled()) {
        await client.refetchQueries({ queryKey: target.queryKey, exact: true });
      } else {
        await client
          .fetchInfiniteQuery({
            ...pinQueryOptions(client, target.userId, target.folderId),
            staleTime: 0,
          })
          .catch(() => {});
      }
      const state = client.getQueryState<InfiniteData<List>>(target.queryKey);
      const afterFetchCount = networkCountsFor(client).get(target.toastId) ?? 0;
      const failed =
        !state ||
        state.status === "error" ||
        state.fetchStatus === "paused" ||
        afterFetchCount <= beforeFetchCount;
      if (failed) {
        showLoadError(
          target,
          pinErrorHint(state?.error, state?.fetchStatus === "paused"),
        );
        return;
      }
      shownFetchCountsFor(client).delete(target.toastId);
      dismissToast(target.toastId);
      if (
        !proceedAfterLoad ||
        !mountedRef.current ||
        activeScopeRef.current !== startedScope
      ) {
        return;
      }
      const nextItems = state.data ? uniqueItems(state.data.pages) : undefined;
      const nextHasMore = Boolean(
        state.data?.pages[state.data.pages.length - 1]?.nextCursor,
      );
      const nextLocation = locationFor(nextItems, nextHasMore);
      if (!artifact.pinned && nextLocation.atLimit) {
        toast({
          id: PIN_LIMIT_TOAST_ID,
          title: `Folder pin limit reached (${MAX_PINS_PER_FOLDER}/${MAX_PINS_PER_FOLDER}).`,
          description: `Unpin an item in “${nextLocation.name}” to pin another.`,
          tone: "neutral",
        });
        return;
      }
      action(artifact, nextLocation).toggle();
    } finally {
      inFlight.delete(target.toastId);
      if (proceedAfterLoad && mountedRef.current) {
        setRetryingScope((cur) => (cur === startedScope ? null : cur));
      }
    }
  }

  const base = action(artifact, locationFor(pins.items, pins.more));
  const currentTarget: LoadErrorTarget = {
    toastId: loadErrorToastId,
    queryKey,
    userId: enabled ? userId : undefined,
    folderId: pinScope,
  };
  return enabled
    ? {
        ...base,
        pending: base.pending || retryingScope === activeScope,
        toggle: () => {
          if (pins.error) {
            void retryLoad(currentTarget, true);
            return;
          }
          base.toggle();
        },
      }
    : undefined;
}
