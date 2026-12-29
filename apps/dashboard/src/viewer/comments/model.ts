import {
  COMMENT_THREADS_MAX,
  CommentIdSchema,
  type CommentThread,
  type PinBadge,
  type ShellToArtifact,
} from "@oa/shared";
import { isSending, noteSubmitMeta, pendingActivitySeq } from "./tempId";

/** Where the frame says a thread sits (a hint from page code, never trusted for anything but order). */
export type FramePosition = {
  state: "exact" | "partial" | "collapsed" | "block" | "orphan" | "pin";
  top: number | null;
  x?: number;
  y?: number;
};
export type Positions = ReadonlyMap<string, FramePosition>;

/** Thread numbers by creation order, 1 to 9999. */
export function numbering(threads: readonly CommentThread[]) {
  const sorted = [...threads].sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  return new Map(sorted.map((t, i) => [t.id, Math.min(i + 1, 9999)]));
}

/** An empty or null hash on either side means unknown: never claim the page changed. */
export const pinChanged = (
  pinHash: string | null | undefined,
  versionHash: string | null | undefined,
) => Boolean(pinHash) && Boolean(versionHash) && pinHash !== versionHash;

/** Pin numbers ("Pin 3"): by creation order among pins only, so notes and text don't take one. */
export const pinNumbering = (threads: readonly CommentThread[]) =>
  numbering(threads.filter((t) => t.anchor.kind === "pin"));

const pinNumbers = new WeakMap<readonly CommentThread[], Map<string, number>>();
/** #4540: one thread's pin number, computed once per thread list ("Pin #2"). */
export function pinNumberOf(
  threads: readonly CommentThread[],
  id: string,
): number | undefined {
  let n = pinNumbers.get(threads);
  if (!n) {
    n = pinNumbering(threads);
    pinNumbers.set(threads, n);
  }
  return n.get(id);
}

/**
 * The comments.set payload. Anchors, opaque ids and numbers only: no text, no
 * names, never anything from `comments`. Notes and legacy element anchors
 * aren't drawn; ids the frame's schema would refuse are left out.
 */
export function frameThreads(
  threads: readonly CommentThread[],
  active: string | null,
  versionHash?: string | null,
  /** #2019: what a pin's bubble shows; image and pdf pins only. */
  badgeOf?: (t: CommentThread) => PinBadge | undefined,
  /** #2426: true for an unanswered ask addressed to the viewer (the frame marks it amber). */
  askOf?: (t: CommentThread) => boolean,
): Extract<ShellToArtifact, { type: "comments.set" }>["threads"] {
  const n = numbering(threads);
  const pins = pinNumbering(threads);
  const out: Extract<ShellToArtifact, { type: "comments.set" }>["threads"] = [];
  for (const t of threads) {
    if (
      t.anchor.kind === "note" ||
      t.anchor.kind === "element" ||
      t.anchor.kind === "drawing" ||
      !CommentIdSchema.safeParse(t.id).success
    )
      continue;
    out.push({
      id: t.id,
      anchor: t.anchor,
      n: (t.anchor.kind === "pin" ? pins : n).get(t.id),
      ...(t.id === active ? { active: true } : {}),
      ...(t.status === "resolved" ? { resolved: true } : {}),
      ...(askOf?.(t) ? { ask: true } : {}),
      // #1657: the page moved under this pin: the frame marks the pin itself,
      // as the card says it in words.
      ...(t.anchor.kind === "pin" &&
      pinChanged(t.anchor.contentHash, versionHash)
        ? { changed: true }
        : {}),
      ...(t.anchor.kind === "pin" && badgeOf
        ? (() => {
            const badge = badgeOf(t);
            return badge ? { badge } : {};
          })()
        : {}),
    });
    if (out.length >= COMMENT_THREADS_MAX) break;
  }
  return out;
}

/**
 * Document order: whole-page notes first, then threads by where the frame
 * placed them, then the ones it couldn't place. Orphans (even the old
 * spot is gone) are returned apart, for the "On earlier text" section.
 *
 * Anchored (`placed`) threads keep page/document order. All non-placed buckets
 * (`notes`, `unplaced`, and `orphans`) sort newest activity first (#3032,
 * #6058) so newly posted or recently active threads surface at the top of
 * their bucket instead of disappearing at the bottom.
 */
export function arrange(threads: readonly CommentThread[], pos: Positions) {
  const byAge = (a: CommentThread, b: CommentThread) =>
    a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  /** A thread's newest activity: its last comment (a thread's comments are oldest first). */
  const activity = (t: CommentThread) =>
    t.comments[t.comments.length - 1]?.createdAt ?? t.createdAt;
  const orphans: CommentThread[] = [];
  const notes: CommentThread[] = [];
  const placed: CommentThread[] = [];
  const unplaced: CommentThread[] = [];
  for (const t of threads) {
    const p = pos.get(t.id);
    if (t.anchor.kind === "note") notes.push(t);
    else if (p?.state === "orphan") orphans.push(t);
    else if (p && p.top !== null) placed.push(t);
    else unplaced.push(t);
  }
  // #3032 / #5281: while any newly submitted note is in flight, keep the active
  // submission wave (pending notes plus any newer confirmed note submitted
  // after the oldest pending note) ahead of older threads and ordered by
  // monotonic submission sequence so out-of-order responses never reverse them.
  // Once settled, ONLY settled single-comment notes that genuinely overlapped
  // in the same artifact's submission wave (waveId with >= 2 single-comment
  // notes) share that wave's newest finite settled timestamp; optimistic client
  // timestamps never pollute settled timestamps, and independent or replied-to
  // notes always use their real latest activity timestamp.
  let minPendingSeq: number | undefined;
  const waveCounts = new Map<number, number>();
  const waveMaxMs = new Map<number, number>();
  for (const t of notes) {
    const meta = noteSubmitMeta(t.id);
    const pending = isSending(t.id);
    if (pending) {
      if (meta && (minPendingSeq === undefined || meta.seq < minPendingSeq)) {
        minPendingSeq = meta.seq;
      }
    }
    if (meta && t.comments.length <= 1) {
      waveCounts.set(meta.waveId, (waveCounts.get(meta.waveId) ?? 0) + 1);
      if (!pending) {
        const ms = Date.parse(activity(t));
        if (Number.isFinite(ms)) {
          const cur = waveMaxMs.get(meta.waveId);
          if (cur === undefined || ms > cur) waveMaxMs.set(meta.waveId, ms);
        }
      }
    }
  }
  const lastCommentId = (t: CommentThread) =>
    t.comments[t.comments.length - 1]?.id;
  const hasPendingActivity = (t: CommentThread) => {
    if (isSending(t.id)) return true;
    const lastId = lastCommentId(t);
    return lastId !== undefined && isSending(lastId);
  };
  const pendingSeqOf = (t: CommentThread) => {
    const lastId = lastCommentId(t);
    if (lastId) {
      const replySeq = pendingActivitySeq(lastId);
      if (replySeq !== undefined) return replySeq;
    }
    return noteSubmitMeta(t.id)?.seq ?? pendingActivitySeq(t.id) ?? 0;
  };
  const inActiveWave = (t: CommentThread) => {
    if (hasPendingActivity(t)) return true;
    const meta = noteSubmitMeta(t.id);
    return (
      minPendingSeq !== undefined &&
      meta !== undefined &&
      meta.seq >= minPendingSeq
    );
  };
  const effectiveMs = (t: CommentThread) => {
    const meta = noteSubmitMeta(t.id);
    if (
      meta &&
      !isSending(t.id) &&
      t.comments.length <= 1 &&
      (waveCounts.get(meta.waveId) ?? 0) >= 2
    ) {
      const wMs = waveMaxMs.get(meta.waveId);
      if (wMs !== undefined) return wMs;
    }
    return Date.parse(activity(t));
  };
  const tieSeq = (t: CommentThread) => {
    const meta = noteSubmitMeta(t.id);
    return meta && t.comments.length <= 1 ? meta.seq : 0;
  };
  const byActivityNewest = (a: CommentThread, b: CommentThread) => {
    const aWave = inActiveWave(a);
    const bWave = inActiveWave(b);
    if (aWave !== bWave) return aWave ? -1 : 1;
    if (aWave && bWave) {
      const aSeq = pendingSeqOf(a);
      const bSeq = pendingSeqOf(b);
      if (aSeq !== bSeq) return bSeq - aSeq;
    }
    const aMs = effectiveMs(a);
    const bMs = effectiveMs(b);
    const aFinite = Number.isFinite(aMs);
    const bFinite = Number.isFinite(bMs);
    if (aFinite !== bFinite) return aFinite ? -1 : 1;
    if (aFinite && bFinite) {
      if (aMs !== bMs) return bMs - aMs;
      const aTie = tieSeq(a);
      const bTie = tieSeq(b);
      if (aTie !== bTie) return bTie - aTie;
      return 0;
    }
    return activity(b).localeCompare(activity(a));
  };
  const top = (t: CommentThread) => pos.get(t.id)?.top ?? 0;
  placed.sort((a, b) => top(a) - top(b) || byAge(a, b));
  return {
    ordered: [
      ...notes.sort(byActivityNewest),
      ...placed,
      ...unplaced.sort(byActivityNewest),
    ],
    orphans: orphans.sort(byActivityNewest),
  };
}

/** At most `max` passes per `windowMs`: frame messages are forgeable and may flood. */
export function createGate(max: number, windowMs: number, now = Date.now) {
  let stamps: number[] = [];
  return () => {
    const t = now();
    stamps = stamps.filter((s) => t - s < windowMs);
    if (stamps.length >= max) return false;
    stamps.push(t);
    return true;
  };
}
