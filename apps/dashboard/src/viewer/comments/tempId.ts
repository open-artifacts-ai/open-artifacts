import { useSyncExternalStore } from "react";

let tmpSeq = 0;

/** A client id no server id can equal. */
export const tmpId = () => `tmp-${Date.now().toString(36)}-${++tmpSeq}`;

/** True while a thread or comment is still optimistic (not yet assigned a server id). */
export const isSending = (id: string) => id.startsWith("tmp-");

const MAX_NOTE_SUBMIT_SEQS = 100;
const MAX_TRACKED_ARTIFACTS = 64;
const DEFAULT_ARTIFACT_KEY = "__default__";

export type NoteSubmitMeta = {
  seq: number;
  waveId: number;
  artifactId: string;
  pending: boolean;
};

let noteSubmitCounter = 0;
let waveCounter = 0;
let noteSubmitRev = 0;
const activeWaveByArtifact = new Map<
  string,
  { waveId: number; pendingIds: Set<string> }
>();
const noteSubmitMetaMap = new Map<string, NoteSubmitMeta>();
const tentativeNoteMetaMap = new Map<string, NoteSubmitMeta>();
const noteSubmitListeners = new Set<() => void>();

let globalRevealSeq = 0;
const latestNoteRevealByArtifact = new Map<string, number>();

export type FilterSnapshot = {
  asksOnly: boolean;
  showResolved: boolean;
  railFilter: "all" | "suggestions" | "comments";
};

type AutoFilterBatch = {
  gen: number;
  prev: FilterSnapshot;
};

type ArtifactFilterState = {
  userGen: number;
  lastSubmitGen: number;
  inFlightAll: number;
  succeededAtGen: boolean;
  auto: AutoFilterBatch | null;
};

let globalFilterGen = 0;
const filterStateByArtifact = new Map<string, ArtifactFilterState>();

function notifyNoteSubmit() {
  noteSubmitRev += 1;
  for (const listener of noteSubmitListeners) listener();
}

function pruneMap<K, V>(
  map: Map<K, V>,
  max: number,
  keep?: (v: V, k: K) => boolean,
) {
  if (map.size <= max) return;
  for (const [key, val] of map) {
    if (map.size <= max) break;
    if (keep?.(val, key)) continue;
    map.delete(key);
  }
}

const isArtifactActive = (artifactId: string) =>
  (activeWaveByArtifact.get(artifactId)?.pendingIds.size ?? 0) > 0 ||
  (filterStateByArtifact.get(artifactId)?.inFlightAll ?? 0) > 0;

/** Record a monotonic submission sequence and per-artifact overlapping wave id for a new whole-page note thread. */
export function recordNoteSubmitSeq(
  id: string,
  artifactId = DEFAULT_ARTIFACT_KEY,
): number {
  let wave = activeWaveByArtifact.get(artifactId);
  if (!wave || wave.pendingIds.size === 0) {
    wave = { waveId: ++waveCounter, pendingIds: new Set() };
    activeWaveByArtifact.set(artifactId, wave);
  }
  wave.pendingIds.add(id);
  const seq = ++noteSubmitCounter;
  noteSubmitMetaMap.delete(id);
  noteSubmitMetaMap.set(id, {
    seq,
    waveId: wave.waveId,
    artifactId,
    pending: true,
  });
  pruneMap(noteSubmitMetaMap, MAX_NOTE_SUBMIT_SEQS, (m) => m.pending);
  notifyNoteSubmit();
  return seq;
}

/** Transfer a pending note thread's submission sequence & wave to its confirmed server id. */
export function transferNoteSubmitSeq(tmpThreadId: string, serverId: string) {
  const entry = noteSubmitMetaMap.get(tmpThreadId);
  if (!entry) return;
  const wave = activeWaveByArtifact.get(entry.artifactId);
  if (wave) {
    wave.pendingIds.delete(tmpThreadId);
    if (wave.pendingIds.size === 0) {
      activeWaveByArtifact.delete(entry.artifactId);
    }
  }
  noteSubmitMetaMap.delete(tmpThreadId);
  tentativeNoteMetaMap.delete(serverId);
  const existing = noteSubmitMetaMap.get(serverId);
  if (!existing || entry.seq > existing.seq) {
    noteSubmitMetaMap.delete(serverId);
    noteSubmitMetaMap.set(serverId, {
      seq: entry.seq,
      waveId: entry.waveId,
      artifactId: entry.artifactId,
      pending: false,
    });
    pruneMap(noteSubmitMetaMap, MAX_NOTE_SUBMIT_SEQS, (m) => m.pending);
  }
  notifyNoteSubmit();
}

/**
 * Attach a provisional sequence binding when a pre-POST SSE/query refetch
 * delivers a confirmed server thread before its authoritative POST resolves.
 * Never overwrites an authoritative binding.
 */
export function bindTentativeNoteSubmitSeq(
  tmpThreadId: string,
  serverId: string,
) {
  if (noteSubmitMetaMap.has(serverId)) return;
  const entry = noteSubmitMetaMap.get(tmpThreadId);
  if (!entry) return;
  tentativeNoteMetaMap.set(serverId, {
    seq: entry.seq,
    waveId: entry.waveId,
    artifactId: entry.artifactId,
    pending: false,
  });
  pruneMap(tentativeNoteMetaMap, MAX_NOTE_SUBMIT_SEQS);
}

/** Drop a failed pending note thread's submission sequence. */
export function dropNoteSubmitSeq(id: string) {
  const entry = noteSubmitMetaMap.get(id);
  if (entry) {
    const wave = activeWaveByArtifact.get(entry.artifactId);
    if (wave) {
      wave.pendingIds.delete(id);
      if (wave.pendingIds.size === 0) {
        activeWaveByArtifact.delete(entry.artifactId);
      }
    }
  }
  if (noteSubmitMetaMap.delete(id)) {
    notifyNoteSubmit();
  }
}

/** Read a thread's session submission metadata (authoritative preferred over tentative), if any. */
export const noteSubmitMeta = (id: string): NoteSubmitMeta | undefined =>
  noteSubmitMetaMap.get(id) ?? tentativeNoteMetaMap.get(id);

/** Read a thread's session submission sequence, if it was submitted in this session. */
export const noteSubmitSeq = (id: string): number | undefined =>
  noteSubmitMeta(id)?.seq;

const subscribeNoteSubmit = (listener: () => void) => {
  noteSubmitListeners.add(listener);
  return () => void noteSubmitListeners.delete(listener);
};
const getNoteSubmitRev = () => noteSubmitRev;
const getServerNoteSubmitRev = () => 0;

/** Subscribe to authoritative note submission sequence changes so memoized ordering recomputes. */
export const useNoteSubmitRev = () =>
  useSyncExternalStore(
    subscribeNoteSubmit,
    getNoteSubmitRev,
    getServerNoteSubmitRev,
  );

/** Claim a globally monotonic per-artifact reveal token that survives remounts and evictions. */
export function claimNoteReveal(artifactId: string): number {
  const seq = ++globalRevealSeq;
  latestNoteRevealByArtifact.delete(artifactId);
  latestNoteRevealByArtifact.set(artifactId, seq);
  pruneMap(
    latestNoteRevealByArtifact,
    MAX_TRACKED_ARTIFACTS,
    (_seq, key) => key === artifactId || isArtifactActive(key),
  );
  return seq;
}

/** True if `seq` is still the latest whole-page note submission for `artifactId`. */
export const isLatestNoteReveal = (artifactId: string, seq: number) =>
  latestNoteRevealByArtifact.get(artifactId) === seq;

function getOrCreateFilterState(artifactId: string): ArtifactFilterState {
  let state = filterStateByArtifact.get(artifactId);
  if (!state) {
    const gen = ++globalFilterGen;
    state = {
      userGen: gen,
      lastSubmitGen: gen,
      inFlightAll: 0,
      succeededAtGen: false,
      auto: null,
    };
    filterStateByArtifact.set(artifactId, state);
    pruneMap(
      filterStateByArtifact,
      MAX_TRACKED_ARTIFACTS,
      (s, key) => key === artifactId || s.inFlightAll > 0,
    );
  }
  return state;
}

/** Record an explicit user filter change for `artifactId` across CommentsBody remounts. */
export function recordUserFilterChange(artifactId: string) {
  const state = getOrCreateFilterState(artifactId);
  state.userGen = ++globalFilterGen;
  state.succeededAtGen = false;
  state.auto = null;
}

export type AutoFilterSubmitToken = {
  artifactId: string;
  revealSeq: number;
};

/** Begin a whole-page note submission, recording any automatic switch away from a hiding filter. */
export function beginNoteFilterSubmit(
  artifactId: string,
  hidingPrev: FilterSnapshot | null,
): AutoFilterSubmitToken {
  const state = getOrCreateFilterState(artifactId);
  state.inFlightAll += 1;
  state.lastSubmitGen = state.userGen;
  const revealSeq = claimNoteReveal(artifactId);
  if (hidingPrev !== null) {
    state.auto = { gen: state.userGen, prev: hidingPrev };
  }
  return { artifactId, revealSeq };
}

/**
 * Mark a note submission succeeded. Returns true only when it should reveal/focus:
 * it is still the latest submission and the user has not manually changed filters since.
 */
export function completeNoteFilterSubmit(
  token: AutoFilterSubmitToken,
): boolean {
  const state = filterStateByArtifact.get(token.artifactId);
  if (!state) return isLatestNoteReveal(token.artifactId, token.revealSeq);
  state.inFlightAll = Math.max(0, state.inFlightAll - 1);
  if (state.userGen === state.lastSubmitGen) {
    state.succeededAtGen = true;
    if (state.inFlightAll === 0) state.auto = null;
  }
  return (
    isLatestNoteReveal(token.artifactId, token.revealSeq) &&
    state.userGen === state.lastSubmitGen
  );
}

/**
 * Mark a note submission failed. Returns the prior hiding filter to restore ONLY if
 * no other submissions remain in flight, none succeeded at this filter generation,
 * and the user has not manually changed filters since the automatic transition.
 */
export function failNoteFilterSubmit(
  token: AutoFilterSubmitToken,
): FilterSnapshot | null {
  const state = filterStateByArtifact.get(token.artifactId);
  if (!state) return null;
  state.inFlightAll = Math.max(0, state.inFlightAll - 1);
  if (
    state.auto &&
    state.userGen === state.auto.gen &&
    state.inFlightAll === 0 &&
    !state.succeededAtGen
  ) {
    const prev = state.auto.prev;
    state.auto = null;
    return prev;
  }
  return null;
}

/** Test-only reset for the monotonic submission sequence, reveal, and filter maps. */
export function resetNoteSubmitSeqs() {
  noteSubmitCounter = 0;
  waveCounter = 0;
  noteSubmitRev = 0;
  activeWaveByArtifact.clear();
  noteSubmitMetaMap.clear();
  tentativeNoteMetaMap.clear();
  globalRevealSeq = 0;
  latestNoteRevealByArtifact.clear();
  globalFilterGen = 0;
  filterStateByArtifact.clear();
}
