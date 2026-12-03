import {
  COMMENT_THREADS_MAX,
  CommentIdSchema,
  type CommentThread,
  type PinBadge,
  type ShellToArtifact,
} from "@oa/shared";

/** Where the frame says a thread sits (a hint from page code, never trusted for anything but order). */
export type FramePosition = {
  state: "exact" | "partial" | "collapsed" | "orphan" | "pin";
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
  numbering(
    threads.filter(
      (t) => t.anchor.kind === "pin" || t.anchor.kind === "element",
    ),
  );

/** Text and element anchors share one sequence on HTML pages. */
export const htmlPinNumbers = (
  threads: readonly CommentThread[],
  version: number,
) =>
  numbering(
    threads.filter(
      (t) =>
        t.anchor.kind === "text" ||
        (t.anchor.kind === "element" && t.anchor.version <= version),
    ),
  );

/**
 * The comments.set payload. Anchors, opaque ids and numbers only: no text, no
 * names, never anything from `comments`. Notes aren't drawn; ids the frame's
 * schema would refuse are left out.
 */
export function frameThreads(
  threads: readonly CommentThread[],
  active: string | null,
  versionHash?: string | null,
  /** #2019: what a pin's bubble shows; image and pdf pins only. */
  badgeOf?: (t: CommentThread) => PinBadge | undefined,
  /** #2426: true for an unanswered ask addressed to the viewer (the frame marks it amber). */
  askOf?: (t: CommentThread) => boolean,
  elementVersion?: number,
): Extract<ShellToArtifact, { type: "comments.set" }>["threads"] {
  const n = elementVersion
    ? htmlPinNumbers(threads, elementVersion)
    : numbering(threads);
  const pins = pinNumbering(threads);
  const out: Extract<ShellToArtifact, { type: "comments.set" }>["threads"] = [];
  for (const t of threads) {
    if (
      t.anchor.kind === "note" ||
      (t.anchor.kind === "element" &&
        (elementVersion === undefined || t.anchor.version > elementVersion)) ||
      !CommentIdSchema.safeParse(t.id).success
    )
      continue;
    out.push({
      id: t.id,
      anchor: t.anchor,
      ...(t.anchor.kind === "element" && t.anchor.version !== elementVersion
        ? { earlierVersion: true as const }
        : {}),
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
 * placed them, then the ones it couldn't place (by age). Orphans (even the old
 * spot is gone) are returned apart, for the "On earlier text" section.
 *
 * Notes are newest activity first (#3032): a note has no place in the page, and
 * the one just posted belongs at the top of the list, in view, not below every
 * other note.
 */
export function arrange(threads: readonly CommentThread[], pos: Positions) {
  const byAge = (a: CommentThread, b: CommentThread) =>
    a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  /** A thread's newest activity: its last comment (a thread's comments are oldest first). */
  const activity = (t: CommentThread) =>
    t.comments[t.comments.length - 1]?.createdAt ?? t.createdAt;
  // Equal activity keeps the server's order (the sort is stable): two notes
  // posted in the same second do not swap places between renders.
  const byActivityNewest = (a: CommentThread, b: CommentThread) =>
    activity(b).localeCompare(activity(a));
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
  const top = (t: CommentThread) => pos.get(t.id)?.top ?? 0;
  placed.sort((a, b) => top(a) - top(b) || byAge(a, b));
  return {
    ordered: [
      ...notes.sort(byActivityNewest),
      ...placed,
      ...unplaced.sort(byAge),
    ],
    orphans: orphans.sort(byAge),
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
