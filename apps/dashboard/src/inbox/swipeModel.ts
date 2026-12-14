// #4554 swipe left to snooze: the gesture's numbers, from the design of record
// (https://artifacts.leourbina.com/a/cjAfvXMs7iv8Rccz v3, Mockup 1, "Tray +
// full swipe"). Pure, so the thresholds are tested without a pointer.

/** "snooze": a Needs you row (tray: 1 h, Pick time). "wake": a Later or snoozed row (tray: Wake now). */
export type SwipeKind = "snooze" | "wake";

/** Where a swipe ends: back at rest, the tray held open, or the action taken. */
export type SwipeOutcome = "close" | "open" | "commit";

/** A touch that starts this close to the left edge is left to iOS back navigation. */
export const EDGE_GUARD_PX = 24;

/** Movement before the gesture picks a direction (sideways: ours; up or down: scroll). */
export const SLOP_PX = 8;

export type SwipeLimits = {
  /** The tray's width: where an open row rests. */
  tray: number;
  /** Past this (leftward) on release, the tray stays open. */
  open: number;
  /** Past this on release, the action is taken (snooze 1 h, or wake). */
  full: number;
  /** The row never moves further than this. */
  max: number;
};

/**
 * The design's numbers at the 380px popover (tray 152 or 96, open at 64 or 48,
 * full at 175 or 150, at most 240), scaled so a wider row still needs a
 * swipe past halfway (snooze) or past 40% (wake) to act.
 */
export function swipeLimits(kind: SwipeKind, rowWidth: number): SwipeLimits {
  const w = Number.isFinite(rowWidth) && rowWidth > 0 ? rowWidth : 380;
  if (kind === "snooze")
    return {
      tray: 152,
      open: 64,
      full: Math.max(176, Math.round(w * 0.5)),
      max: Math.max(240, Math.round(w * 0.75)),
    };
  return {
    tray: 96,
    open: 48,
    full: Math.max(150, Math.round(w * 0.4)),
    max: Math.max(240, Math.round(w * 0.75)),
  };
}

/** Offsets are zero or negative (left); never right of rest, never past max. */
export const clampOffset = (x: number, l: SwipeLimits): number =>
  Math.min(0, Math.max(-l.max, x));

/** Past the full line: the row shows the action it will take. */
export const isFull = (offset: number, l: SwipeLimits): boolean =>
  offset <= -l.full;

export function releaseOutcome(offset: number, l: SwipeLimits): SwipeOutcome {
  if (offset <= -l.full) return "commit";
  if (offset <= -l.open) return "open";
  return "close";
}

/** A gesture may start here: touch or pen (mouse keeps the buttons), and clear of the left edge. */
export const canStartSwipe = (pointerType: string, clientX: number): boolean =>
  (pointerType === "touch" || pointerType === "pen") &&
  clientX >= EDGE_GUARD_PX;

/**
 * After SLOP_PX of movement: "swipe" when sideways wins (and leftward, or the
 * tray is open so a right swipe can close it), "scroll" when up or down wins,
 * null while still undecided.
 */
export function lockDirection(
  dx: number,
  dy: number,
  trayOpen: boolean,
): "swipe" | "scroll" | null {
  if (Math.abs(dx) < SLOP_PX && Math.abs(dy) < SLOP_PX) return null;
  if (Math.abs(dy) >= Math.abs(dx)) return "scroll";
  if (dx < 0 || trayOpen) return "swipe";
  return "scroll";
}
