import {
  type CommentPictureReserve,
  CommentPictureReservedSchema,
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  type LibraryThreadApprovalDecision,
  LibraryThreadApprovalResultSchema,
  type LibraryThreadPromote,
  LibraryThreadSchema,
  type LibraryThreadSend,
  LibraryThreadSentToSchema,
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
  currentLibraryThreadCacheGeneration,
  LIBRARY_THREAD_QK_PREFIX,
  type LibraryThreadCacheScope,
  libraryThreadCacheScope,
  libraryThreadScopeQk,
  readLibraryThreadCache,
  writeLibraryThreadCache,
} from "./libraryThreadCache";
import { qk } from "./queries";
import { useFlag, useMePassiveQuery } from "./useFlag";

export const libraryThreadQk = LIBRARY_THREAD_QK_PREFIX;
export { libraryThreadScopeQk };

/** How often to read while a turn runs, and while an agent's reply is out. */
export const THREAD_BUSY_MS = 1_000;
export const THREAD_PENDING_MS = 8_000;
/** Short freshness window so prefetch -> panel mount reuses one response. */
const THREAD_STALE_MS = 5_000;
/** Max wait for POST /messages before aborting into a retryable timeout state (#6025). */
export const THREAD_SEND_TIMEOUT_MS = 20_000;
/** Max wait with zero turn progress (syncing/delivered/working) before surfacing a stuck error (#6025). */
export const THREAD_STALL_TIMEOUT_MS = 65_000;

const lastScopeByClient = new WeakMap<QueryClient, string>();

export const isThreadDeniedError = (err: unknown): boolean =>
  err instanceof ApiClientError && [401, 403, 404].includes(err.status);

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
  qc: QueryClient,
  scope: LibraryThreadCacheScope | null,
  signal?: AbortSignal,
): Promise<LibraryThread> {
  const gen = currentLibraryThreadCacheGeneration();
  const scopeKey = scope?.key ?? null;
  const queryKey = libraryThreadScopeQk(scopeKey);
  const meErrBefore = qc.getQueryState(qk.me)?.error;
  if (meErrBefore instanceof ApiClientError && meErrBefore.status === 401) {
    throw new DOMException("Session expired", "AbortError");
  }
  try {
    const data = await getThread(signal);
    const meErrAfter = qc.getQueryState(qk.me)?.error;
    const activeScope = lastScopeByClient.get(qc);
    const stillCurrent =
      !(meErrAfter instanceof ApiClientError && meErrAfter.status === 401) &&
      gen === currentLibraryThreadCacheGeneration() &&
      (activeScope === undefined ||
        scopeKey === null ||
        activeScope === scopeKey);
    if (!stillCurrent) {
      throw new DOMException("Stale thread fetch discarded", "AbortError");
    }
    writeLibraryThreadCache(scope, data, gen);
    return data;
  } catch (err) {
    if (isThreadDeniedError(err)) {
      if (err instanceof ApiClientError && err.status === 404) {
        clearLibraryThreadCache(scope);
      } else {
        clearAllLibraryThreadCaches();
      }
      const entry = qc.getQueryCache().find({ queryKey, exact: true });
      entry?.setState({ data: undefined, dataUpdatedAt: 0 });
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

/** Shared eligibility rule for persistent Library @Assistant thread reads. */
export function useLibraryThreadEligible(active = true): boolean {
  const hostedAiFlag = useFlag(HOSTED_AI_FLAG);
  const threadFlag = useFlag(LIBRARY_THREAD_FLAG);
  const me = useMePassiveQuery().data;
  return (
    active &&
    hostedAiFlag &&
    threadFlag &&
    !isEmbed() &&
    me?.canConnect === true &&
    me.user.role !== "guest"
  );
}

/**
 * #6023: prefetch the Library @Assistant conversation in the background as soon
 * as a signed-in member with `ai.library_thread` enters the Library or a folder,
 * in parallel with availability checks and without subscribing the page to
 * thread polling re-renders. Does nothing when the flag is off.
 */
export function usePrefetchLibraryThread(active = true) {
  const qc = useQueryClient();
  const eligible = useLibraryThreadEligible(active);
  const me = useMePassiveQuery().data;
  const scope = libraryThreadCacheScope(me);
  const scopeKey = scope?.key ?? null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by stable scopeKey
  useEffect(() => {
    if (!eligible || !scope) return;
    if (isScopeSwitch(qc, scope)) {
      clearAllLibraryThreadCaches();
      void qc.cancelQueries({ queryKey: libraryThreadQk });
      qc.removeQueries({ queryKey: libraryThreadQk });
    }
    recordScope(qc, scope);
    void qc.prefetchQuery({
      queryKey: libraryThreadScopeQk(scopeKey),
      queryFn: ({ signal }) => fetchLibraryThread(qc, scope, signal),
      staleTime: THREAD_STALE_MS,
      retry: false,
    });
  }, [eligible, qc, scopeKey]);
}

export function useLibraryThread(enabled = true, forceBusy = false) {
  const qc = useQueryClient();
  const meQuery = useMePassiveQuery();
  const me401 =
    meQuery.error instanceof ApiClientError && meQuery.error.status === 401;
  const me = me401 ? undefined : meQuery.data;
  const scope = libraryThreadCacheScope(me);
  const scopeKey = scope?.key ?? null;
  const switched = isScopeSwitch(qc, scope);

  if (switched) {
    // Purge storage synchronously so another account or workspace can never hydrate it.
    clearAllLibraryThreadCaches();
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by stable scopeKey
  useEffect(() => {
    if (!scope) return;
    if (isScopeSwitch(qc, scope)) {
      clearAllLibraryThreadCaches();
      void qc.cancelQueries({ queryKey: libraryThreadQk });
      qc.removeQueries({ queryKey: libraryThreadQk });
    }
    recordScope(qc, scope);
  }, [qc, scopeKey]);

  const query = useQuery<LibraryThread>({
    queryKey: libraryThreadScopeQk(scopeKey),
    enabled: enabled && !me401 && !switched,
    retry: false,
    staleTime: THREAD_STALE_MS,
    placeholderData: (): LibraryThread | undefined =>
      enabled && !me401 && !switched
        ? readLibraryThreadCache(scope)
        : undefined,
    queryFn: ({ signal }) => fetchLibraryThread(qc, scope, signal),
    refetchInterval: (q) =>
      isThreadDeniedError(q.state.error)
        ? false
        : forceBusy || threadBusy(q.state.data)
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
  if (isThreadDeniedError(query.error)) {
    return {
      ...query,
      data: undefined as LibraryThread | undefined,
      isPlaceholderData: false,
    };
  }
  return query;
}

export const earlierThread = (before: number) => getThread(undefined, before);

const Ok = z.object({ ok: z.boolean() });

export const sendThreadMessage = (
  input: LibraryThreadSend,
  signal?: AbortSignal,
) =>
  api.send(
    "POST",
    R.assistantThreadMessages,
    input,
    z.object({
      id: z.string(),
      status: z.string(),
      sentTo: z.array(LibraryThreadSentToSchema).optional(),
    }),
    signal,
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
export const decideThreadApproval = (input: LibraryThreadApprovalDecision) =>
  api.send(
    "POST",
    R.assistantThreadApprovals,
    input,
    LibraryThreadApprovalResultSchema,
  );
export const requestLibraryPictureUpload = (meta: CommentPictureReserve) =>
  api.send(
    "POST",
    R.assistantThreadPictures,
    meta,
    CommentPictureReservedSchema,
  );
export const libraryPictureUrl = R.assistantThreadPicture;
