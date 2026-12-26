import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  type LibraryThreadPromote,
  LibraryThreadSchema,
  type LibraryThreadSend,
  R,
} from "@oa/shared";
import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { z } from "zod";
import { isEmbed } from "../embed";
import { ApiClientError, api } from "./client";
import {
  clearAllLibraryThreadCaches,
  clearLibraryThreadCache,
  type LibraryThreadCacheScope,
  libraryThreadCacheScope,
  readLibraryThreadCache,
  writeLibraryThreadCache,
} from "./libraryThreadCache";
import { useFlag, useMePassiveQuery } from "./useFlag";

export const libraryThreadQk = ["assistant", "thread"] as const;

/** How often to read while a turn runs, and while an agent's reply is out. */
export const THREAD_BUSY_MS = 1_000;
export const THREAD_PENDING_MS = 8_000;
/** Short freshness window so prefetch -> panel mount reuses one response. */
const THREAD_STALE_MS = 5_000;

const lastScopeByClient = new WeakMap<QueryClient, string>();

export const threadBusy = (t: LibraryThread | undefined) =>
  t?.status === "delivered" ||
  t?.status === "working" ||
  !!t?.entries.some((e) => e.status === "queued");

const getThread = (signal?: AbortSignal, before?: number) =>
  api.get(
    before ? `${R.assistantThread}?before=${before}` : R.assistantThread,
    LibraryThreadSchema,
    signal,
  );

async function fetchLibraryThread(
  scope: LibraryThreadCacheScope | null,
  signal?: AbortSignal,
): Promise<LibraryThread> {
  try {
    const data = await getThread(signal);
    writeLibraryThreadCache(scope, data);
    return data;
  } catch (err) {
    if (err instanceof ApiClientError) {
      if (err.status === 401 || err.status === 403) {
        clearAllLibraryThreadCaches();
      } else if (err.status === 404) {
        clearLibraryThreadCache(scope);
      }
    }
    throw err;
  }
}

function isScopeSwitch(qc: QueryClient, scope: LibraryThreadCacheScope | null) {
  if (!scope) return false;
  const prev = lastScopeByClient.get(qc);
  return prev !== undefined && prev !== scope.key;
}

function recordScope(qc: QueryClient, scope: LibraryThreadCacheScope | null) {
  if (!scope) return;
  lastScopeByClient.set(qc, scope.key);
}

/**
 * #6023: prefetch the Library @Assistant conversation in the background as soon
 * as a signed-in member with `ai.library_thread` enters the Library or a folder,
 * in parallel with availability checks and without subscribing the page to
 * thread polling re-renders. Does nothing when the flag is off.
 */
export function usePrefetchLibraryThread(active = true) {
  const qc = useQueryClient();
  const hostedAiFlag = useFlag(HOSTED_AI_FLAG);
  const threadFlag = useFlag(LIBRARY_THREAD_FLAG);
  const me = useMePassiveQuery().data;
  const scope = libraryThreadCacheScope(me);
  const scopeKey = scope?.key ?? null;
  const eligible =
    active &&
    hostedAiFlag &&
    threadFlag &&
    !isEmbed() &&
    me?.canConnect === true &&
    me.user.role !== "guest";

  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by stable scopeKey
  useEffect(() => {
    if (!eligible || !scope) return;
    if (isScopeSwitch(qc, scope)) {
      clearAllLibraryThreadCaches();
      qc.removeQueries({ queryKey: libraryThreadQk });
    }
    recordScope(qc, scope);
    void qc.prefetchQuery({
      queryKey: libraryThreadQk,
      queryFn: ({ signal }) => fetchLibraryThread(scope, signal),
      staleTime: THREAD_STALE_MS,
      retry: false,
    });
  }, [eligible, qc, scopeKey]);
}

export function useLibraryThread(enabled = true) {
  const qc = useQueryClient();
  const me = useMePassiveQuery().data;
  const scope = libraryThreadCacheScope(me);
  const scopeKey = scope?.key ?? null;
  const switched = isScopeSwitch(qc, scope);

  if (switched) {
    // Purge storage synchronously so another account can never hydrate it.
    clearAllLibraryThreadCaches();
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by stable scopeKey
  useEffect(() => {
    if (!scope) return;
    if (isScopeSwitch(qc, scope)) {
      clearAllLibraryThreadCaches();
      qc.removeQueries({ queryKey: libraryThreadQk });
    }
    recordScope(qc, scope);
  }, [qc, scopeKey]);

  const query = useQuery<LibraryThread>({
    queryKey: libraryThreadQk,
    enabled: enabled && !switched,
    retry: false,
    staleTime: THREAD_STALE_MS,
    placeholderData: (): LibraryThread | undefined =>
      enabled && !switched ? readLibraryThreadCache(scope) : undefined,
    queryFn: ({ signal }) => fetchLibraryThread(scope, signal),
    refetchInterval: (q) =>
      threadBusy(q.state.data)
        ? THREAD_BUSY_MS
        : q.state.data?.pending.length
          ? THREAD_PENDING_MS
          : false,
  });

  if (switched) {
    return {
      ...query,
      data: undefined as LibraryThread | undefined,
      isPlaceholderData: false,
      isPending: true,
      isFetching: true,
      isError: false,
    };
  }
  return query;
}

export const earlierThread = (before: number) => getThread(undefined, before);

const Ok = z.object({ ok: z.boolean() });

export const sendThreadMessage = (input: LibraryThreadSend) =>
  api.send(
    "POST",
    R.assistantThreadMessages,
    input,
    z.object({ id: z.string(), status: z.string() }),
  );
export const stopThread = () =>
  api.send(
    "POST",
    R.assistantThreadStop,
    undefined,
    z.object({ stopped: z.boolean() }),
  );
export const promoteThread = (input: LibraryThreadPromote) =>
  api.send(
    "POST",
    R.assistantThreadPromote,
    input,
    z.object({ id: z.string() }),
  );
export const discardThreadDraft = (target?: {
  draftId: string;
  draftRevision: number;
}) => {
  const qs = target
    ? `?draftId=${encodeURIComponent(target.draftId)}&revision=${target.draftRevision}`
    : "";
  return api.send("DELETE", `${R.assistantThreadDraft}${qs}`, undefined, Ok);
};
export const eraseThread = () =>
  api.send("DELETE", R.assistantThread, undefined, Ok);
export const readThreadUpTo = (seq: number) =>
  api.send("POST", R.assistantThreadRead, { seq }, Ok);
