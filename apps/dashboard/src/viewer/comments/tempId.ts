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
const pendingActivitySeqMap = new Map<string, number>();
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

/** #6058: tracks the most recently submitted thread/reply so CommentsBody scrolls it into view across optimistic render, server reconciliation, and frame positioning. */
export type SubmitScrollTarget = {
  seq: number;
  artifactId: string;
  kind: "thread" | "reply";
  tmpId: string;
  threadId: string;
  commentId: string | null;
  settled: boolean;
  awaitingPosition: boolean;
  /** #5281: standalone whole-page notes recover scrollTop to 0 so the composer and new note show together when they fit. */
  preferTop?: boolean;
};

type TentativeScrollBinding = {
  threadId: string;
  commentId: string | null;
};

let submitScrollSeq = 0;
let submitScrollRev = 0;
let submitScrollSessionSeq = 0;
const submitScrollByArtifact = new Map<string, SubmitScrollTarget>();
const tentativeScrollByTmpId = new Map<string, TentativeScrollBinding>();
const activeScrollSessions = new Map<string, Set<number>>();
const submitScrollListeners = new Set<() => void>();

export type ThreadSubmitHandle = {
  onSuccess: () => boolean;
  rollback: () => void;
};
type BeforeThreadSubmitFn = (
  anchorEl: HTMLElement | null,
) => ThreadSubmitHandle;
type PendingThreadReveal = {
  handle: ThreadSubmitHandle | null;
  settled: "pending" | "success" | "failed";
};
const beforeThreadSubmitHandlers = new Map<string, BeforeThreadSubmitFn>();
const pendingThreadReveals = new Map<string, Set<PendingThreadReveal>>();

/** Register the mounted CommentsBody's hiding-filter switch/rollback handler for sibling composers (e.g. PinBeside). */
export function registerBeforeThreadSubmit(
  artifactId: string,
  handler: BeforeThreadSubmitFn,
): () => void {
  beforeThreadSubmitHandlers.set(artifactId, handler);
  const queued = pendingThreadReveals.get(artifactId);
  if (queued) {
    pendingThreadReveals.delete(artifactId);
    for (const entry of queued) {
      if (entry.settled === "failed") continue;
      entry.handle = handler(null);
      if (entry.settled === "success") {
        entry.handle.onSuccess();
      }
    }
  }
  return () => {
    if (beforeThreadSubmitHandlers.get(artifactId) === handler) {
      beforeThreadSubmitHandlers.delete(artifactId);
    }
  };
}

/** Invoke the active CommentsBody's hiding-filter handler for `artifactId`, deferring until mount if closed (e.g. PinBeside). */
export function invokeBeforeThreadSubmit(
  artifactId: string,
  anchorEl: HTMLElement | null,
): ThreadSubmitHandle {
  const existing = beforeThreadSubmitHandlers.get(artifactId);
  if (existing) return existing(anchorEl);
  const entry: PendingThreadReveal = { handle: null, settled: "pending" };
  let set = pendingThreadReveals.get(artifactId);
  if (!set) {
    set = new Set();
    pendingThreadReveals.set(artifactId, set);
  }
  set.add(entry);
  return {
    onSuccess: () => {
      entry.settled = "success";
      return entry.handle ? entry.handle.onSuccess() : true;
    },
    rollback: () => {
      entry.settled = "failed";
      pendingThreadReveals.get(artifactId)?.delete(entry);
      entry.handle?.rollback();
    },
  };
}

/** Claim a viewing session for `artifactId` so layout remounts preserve submit-scroll while navigation clears it. */
export function claimSubmitScrollSession(artifactId: string): number {
  const session = ++submitScrollSessionSeq;
  let set = activeScrollSessions.get(artifactId);
  if (!set) {
    set = new Set();
    activeScrollSessions.set(artifactId, set);
  }
  set.add(session);
  return session;
}

/** Release a viewing session; when none remain for `artifactId`, clear any pending/settled submit-scroll target. */
export function releaseSubmitScrollSession(
  artifactId: string,
  session: number,
) {
  const set = activeScrollSessions.get(artifactId);
  if (set) {
    set.delete(session);
    if (set.size > 0) return;
    activeScrollSessions.delete(artifactId);
  }
  pendingThreadReveals.delete(artifactId);
  clearSubmitScroll(artifactId, undefined, true);
}

/** True while a comments controller session owns submit-scroll lifecycle for `artifactId`. */
export const hasActiveSubmitScrollSession = (artifactId: string) =>
  (activeScrollSessions.get(artifactId)?.size ?? 0) > 0;

/** Mark a pending frame-position wait settled (e.g. when the frame responded without placing the thread). */
export function settleSubmitScrollPosition(artifactId: string, seq?: number) {
  const current = submitScrollByArtifact.get(artifactId);
  if (!current?.awaitingPosition) return;
  if (seq !== undefined && current.seq !== seq) return;
  submitScrollByArtifact.set(artifactId, {
    ...current,
    awaitingPosition: false,
  });
  notifySubmitScroll();
}

function notifySubmitScroll() {
  submitScrollRev += 1;
  for (const listener of submitScrollListeners) listener();
}

const subscribeSubmitScroll = (listener: () => void) => {
  submitScrollListeners.add(listener);
  return () => void submitScrollListeners.delete(listener);
};
const getSubmitScrollRev = () => submitScrollRev;
const getServerSubmitScrollRev = () => 0;

/** Subscribe to user-submitted scroll target changes so CommentsBody reconciles scroll visibility. */
export const useSubmitScrollRev = () =>
  useSyncExternalStore(
    subscribeSubmitScroll,
    getSubmitScrollRev,
    getServerSubmitScrollRev,
  );

/** Record a newly submitted optimistic thread or reply to scroll into view. */
export function recordSubmitScroll(
  input: Omit<SubmitScrollTarget, "seq" | "settled">,
): number {
  const seq = ++submitScrollSeq;
  submitScrollByArtifact.delete(input.artifactId);
  submitScrollByArtifact.set(input.artifactId, {
    ...input,
    seq,
    settled: false,
  });
  pruneMap(
    submitScrollByArtifact,
    MAX_TRACKED_ARTIFACTS,
    (_t, key) => key === input.artifactId,
  );
  notifySubmitScroll();
  return seq;
}

/**
 * Attach a provisional server-id binding when a pre-POST refetch replaces an
 * optimistic entry inside `overlayPending`. Never notifies during render.
 */
export function bindTentativeSubmitScroll(
  tmpId: string,
  binding: TentativeScrollBinding,
) {
  tentativeScrollByTmpId.set(tmpId, binding);
  pruneMap(tentativeScrollByTmpId, MAX_NOTE_SUBMIT_SEQS);
}

/** Update the active submit-scroll target when the POST settles to real server ids. */
export function reconcileSubmitScroll(
  artifactId: string,
  tmpId: string,
  server: { threadId: string; commentId: string | null },
) {
  tentativeScrollByTmpId.delete(tmpId);
  const current = submitScrollByArtifact.get(artifactId);
  if (!current || current.tmpId !== tmpId) return;
  submitScrollByArtifact.set(artifactId, {
    ...current,
    threadId: server.threadId,
    commentId: server.commentId ?? current.commentId,
    settled: true,
  });
  notifySubmitScroll();
}

/** Clear the active submit-scroll target (optionally matching tmpId or seq). */
export function clearSubmitScroll(
  artifactId: string,
  match?: { tmpId?: string; seq?: number },
  silent = false,
) {
  if (match?.tmpId) tentativeScrollByTmpId.delete(match.tmpId);
  const current = submitScrollByArtifact.get(artifactId);
  if (!current) return;
  if (match?.tmpId !== undefined && current.tmpId !== match.tmpId) return;
  if (match?.seq !== undefined && current.seq !== match.seq) return;
  tentativeScrollByTmpId.delete(current.tmpId);
  submitScrollByArtifact.delete(artifactId);
  if (!silent) notifySubmitScroll();
}

/** Read the active submit-scroll target for `artifactId`, resolving any tentative pre-POST match. */
export function getSubmitScrollTarget(
  artifactId: string,
): SubmitScrollTarget | null {
  const current = submitScrollByArtifact.get(artifactId);
  if (!current) return null;
  if (!current.settled) {
    const tentative = tentativeScrollByTmpId.get(current.tmpId);
    if (tentative) {
      return {
        ...current,
        threadId: tentative.threadId,
        commentId: tentative.commentId ?? current.commentId,
      };
    }
  }
  return current;
}

/** Clear any active submit-scroll target if the user explicitly switched to a different thread. */
export function clearSubmitScrollIfOther(artifactId: string, threadId: string) {
  const current = getSubmitScrollTarget(artifactId);
  if (current && current.threadId !== threadId) {
    clearSubmitScroll(artifactId, { seq: current.seq }, true);
  }
}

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

/** Record a monotonic pending-activity sequence for a pending reply or non-note thread (#6058). */
export function recordPendingActivitySeq(id: string): number {
  const seq = ++noteSubmitCounter;
  pendingActivitySeqMap.delete(id);
  pendingActivitySeqMap.set(id, seq);
  pruneMap(pendingActivitySeqMap, MAX_NOTE_SUBMIT_SEQS);
  notifyNoteSubmit();
  return seq;
}

/** Drop a settled or failed pending-activity sequence. */
export function dropPendingActivitySeq(id: string) {
  if (pendingActivitySeqMap.delete(id)) {
    notifyNoteSubmit();
  }
}

/** Read a pending reply or non-note thread's monotonic submission sequence, if any. */
export const pendingActivitySeq = (id: string): number | undefined =>
  pendingActivitySeqMap.get(id);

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
  clearSubmitScroll(artifactId, undefined, true);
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
  submitScrollSeq = 0;
  submitScrollRev = 0;
  submitScrollSessionSeq = 0;
  submitScrollByArtifact.clear();
  tentativeScrollByTmpId.clear();
  activeScrollSessions.clear();
  pendingActivitySeqMap.clear();
  beforeThreadSubmitHandlers.clear();
  pendingThreadReveals.clear();
}
