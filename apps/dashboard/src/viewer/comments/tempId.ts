let tmpSeq = 0;

/** A client id no server id can equal. */
export const tmpId = () => `tmp-${Date.now().toString(36)}-${++tmpSeq}`;

/** True while a thread or comment is still optimistic (not yet assigned a server id). */
export const isSending = (id: string) => id.startsWith("tmp-");

let noteSubmitCounter = 0;
const noteSubmitSeqs = new Map<string, number>();

/** Record a monotonic submission sequence for a newly submitted whole-page note thread. */
export function recordNoteSubmitSeq(id: string): number {
  const seq = ++noteSubmitCounter;
  noteSubmitSeqs.set(id, seq);
  return seq;
}

/** Transfer a pending note thread's submission sequence to its confirmed server id. */
export function transferNoteSubmitSeq(tmpThreadId: string, serverId: string) {
  const seq = noteSubmitSeqs.get(tmpThreadId);
  if (seq === undefined) return;
  noteSubmitSeqs.delete(tmpThreadId);
  const existing = noteSubmitSeqs.get(serverId);
  if (existing === undefined || seq > existing) {
    noteSubmitSeqs.set(serverId, seq);
  }
}

/** Drop a failed pending note thread's submission sequence. */
export function dropNoteSubmitSeq(id: string) {
  noteSubmitSeqs.delete(id);
}

/** Read a thread's session submission sequence, if it was submitted in this session. */
export const noteSubmitSeq = (id: string): number | undefined =>
  noteSubmitSeqs.get(id);

/** Test-only reset for the monotonic submission sequence map. */
export function resetNoteSubmitSeqs() {
  noteSubmitCounter = 0;
  noteSubmitSeqs.clear();
}
