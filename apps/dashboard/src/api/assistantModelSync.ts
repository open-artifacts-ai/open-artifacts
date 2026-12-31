import type {
  AssistantModelPref,
  HostedAiModel,
  LibraryAvailability,
} from "@oa/shared";
import type { QueryClient } from "@tanstack/react-query";

export type QueuedAssistantModelSave = {
  model: HostedAiModel;
  seq: number;
  waiters: Array<{
    resolve: (pref: AssistantModelPref) => void;
    reject: (err: unknown) => void;
  }>;
};

export type AvailabilityFetchSnapshot = {
  seq: number;
  duringWrite: boolean;
};

export type AssistantModelSyncState = {
  latestSeq: number;
  inFlight: boolean;
  inFlightModel: HostedAiModel | null;
  pending: QueuedAssistantModelSave | null;
  confirmed: AssistantModelPref | null;
  errorListeners: Set<(err: unknown) => void>;
  /** Snapshot captured when the current Library availability GET started, if any. */
  libFetchStart: AvailabilityFetchSnapshot | null;
  /** True while our coordinator is updating QueryClient caches directly. */
  applyingCache: boolean;
};

const syncByClient = new WeakMap<
  QueryClient,
  Map<string, AssistantModelSyncState>
>();
const subscribedClients = new WeakSet<QueryClient>();

export function authoritativeModelOf(
  st: AssistantModelSyncState,
): HostedAiModel | null {
  return (
    st.pending?.model ??
    (st.inFlight ? st.inFlightModel : null) ??
    st.confirmed?.model ??
    null
  );
}

function ensureQueryCacheGuard(qc: QueryClient) {
  if (subscribedClients.has(qc)) return;
  subscribedClients.add(qc);
  qc.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const key = event.query.queryKey;
    if (
      key.length !== 4 ||
      key[0] !== "ai" ||
      key[1] !== "library" ||
      key[2] !== "availability"
    ) {
      return;
    }
    const uid = typeof key[3] === "string" ? key[3] : "";
    const st = syncByClient.get(qc)?.get(uid);
    if (!st || st.applyingCache) return;

    if (event.action.type === "fetch") {
      st.libFetchStart = {
        seq: st.latestSeq,
        duringWrite: st.inFlight || st.pending !== null,
      };
      return;
    }
    if (event.action.type === "error") {
      st.libFetchStart = null;
      return;
    }
    if (event.action.type === "success") {
      const data = event.query.state.data as LibraryAvailability | undefined;
      const start = st.libFetchStart;
      const overlapped =
        st.inFlight ||
        st.pending !== null ||
        (start !== null && (start.duringWrite || start.seq !== st.latestSeq));
      st.libFetchStart = null;
      if (!overlapped || !data) return;
      const authoritative = authoritativeModelOf(st);
      if (authoritative && data.defaultModel !== authoritative) {
        st.applyingCache = true;
        try {
          qc.setQueryData<LibraryAvailability>(key, {
            ...data,
            defaultModel: authoritative,
          });
        } finally {
          st.applyingCache = false;
        }
      }
    }
  });
}

export function getAssistantModelSyncState(
  qc: QueryClient,
  userId?: string,
): AssistantModelSyncState {
  ensureQueryCacheGuard(qc);
  let byUser = syncByClient.get(qc);
  if (!byUser) {
    byUser = new Map();
    syncByClient.set(qc, byUser);
  }
  const key = userId ?? "";
  let state = byUser.get(key);
  if (!state) {
    state = {
      latestSeq: 0,
      inFlight: false,
      inFlightModel: null,
      pending: null,
      confirmed: null,
      errorListeners: new Set(),
      libFetchStart: null,
      applyingCache: false,
    };
    byUser.set(key, state);
  }
  return state;
}

export function captureAvailabilityFetchSnapshot(
  qc: QueryClient,
  userId: string | undefined,
): AvailabilityFetchSnapshot {
  const st = getAssistantModelSyncState(qc, userId);
  return {
    seq: st.latestSeq,
    duringWrite: st.inFlight || st.pending !== null,
  };
}

/**
 * Reconciles a settled `GET /api/v1/ai/library` payload if a default-model write
 * was active when the read started or overlapped the read before settlement,
 * preserving all unrelated availability fields while preventing a stale
 * `defaultModel` from splitting the caches (#6142).
 */
export function reconcileAvailabilityRead(
  qc: QueryClient,
  userId: string | undefined,
  start: AvailabilityFetchSnapshot,
  avail: LibraryAvailability,
): LibraryAvailability {
  const st = getAssistantModelSyncState(qc, userId);
  const overlapped =
    st.inFlight ||
    st.pending !== null ||
    start.duringWrite ||
    st.latestSeq !== start.seq;
  if (!overlapped) return avail;
  const authoritative = authoritativeModelOf(st);
  if (!authoritative || avail.defaultModel === authoritative) return avail;
  return { ...avail, defaultModel: authoritative };
}
