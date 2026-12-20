let tmpSeq = 0;

/** A client id no server id can equal. */
export const tmpId = () => `tmp-${Date.now().toString(36)}-${++tmpSeq}`;

/** True while a thread or comment is still optimistic (not yet assigned a server id). */
export const isSending = (id: string) => id.startsWith("tmp-");

const MAX_NOTE_SUBMIT_SEQS = 100;
const MAX_TRACKED_ARTIFACTS = 64;

let noteSubmitCounter = 0;
const noteSubmitSeqs = new Map<string, number>();
const latestNoteRevealByArtifact = new Map<string, number>();

function pruneMap<K, V>(map: Map<K, V>, max: number) {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Record a monotonic submission sequence for a newly submitted whole-page note thread. */
export function recordNoteSubmitSeq(id: string): number {
  const seq = ++noteSubmitCounter;
  noteSubmitSeqs.delete(id);
  noteSubmitSeqs.set(id, seq);
  pruneMap(noteSubmitSeqs, MAX_NOTE_SUBMIT_SEQS);
  return seq;
}

/** Transfer a pending note thread's submission sequence to its confirmed server id. */
export function transferNoteSubmitSeq(tmpThreadId: string, serverId: string) {
  const seq = noteSubmitSeqs.get(tmpThreadId);
  if (seq === undefined) return;
  noteSubmitSeqs.delete(tmpThreadId);
  const existing = noteSubmitSeqs.get(serverId);
  if (existing === undefined || seq > existing) {
    noteSubmitSeqs.delete(serverId);
    noteSubmitSeqs.set(serverId, seq);
    pruneMap(noteSubmitSeqs, MAX_NOTE_SUBMIT_SEQS);
  }
}

/** Drop a failed pending note thread's submission sequence. */
export function dropNoteSubmitSeq(id: string) {
  noteSubmitSeqs.delete(id);
}

/** Read a thread's session submission sequence, if it was submitted in this session. */
export const noteSubmitSeq = (id: string): number | undefined =>
  noteSubmitSeqs.get(id);

/** Claim a monotonic per-artifact reveal token that survives CommentsBody remounts. */
export function claimNoteReveal(artifactId: string): number {
  const seq = (latestNoteRevealByArtifact.get(artifactId) ?? 0) + 1;
  latestNoteRevealByArtifact.delete(artifactId);
  latestNoteRevealByArtifact.set(artifactId, seq);
  pruneMap(latestNoteRevealByArtifact, MAX_TRACKED_ARTIFACTS);
  return seq;
}

/** True if `seq` is still the latest whole-page note submission for `artifactId`. */
export const isLatestNoteReveal = (artifactId: string, seq: number) =>
  latestNoteRevealByArtifact.get(artifactId) === seq;

/** Test-only reset for the monotonic submission sequence and reveal maps. */
export function resetNoteSubmitSeqs() {
  noteSubmitCounter = 0;
  noteSubmitSeqs.clear();
  latestNoteRevealByArtifact.clear();
}
