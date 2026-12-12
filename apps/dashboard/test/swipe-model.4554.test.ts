// #4554 swipe left to snooze: the gesture's numbers (design of record
// cjAfvXMs7iv8Rccz v3, Mockup 1).
import { describe, expect, it } from "vitest";
import {
  canStartSwipe,
  clampOffset,
  EDGE_GUARD_PX,
  isFull,
  lockDirection,
  releaseOutcome,
  swipeLimits,
} from "../src/inbox/swipeModel";

describe("swipeLimits", () => {
  it("keeps the design's numbers in the 380px popover", () => {
    expect(swipeLimits("snooze", 380)).toEqual({
      tray: 152,
      open: 64,
      full: 190,
      max: 285,
    });
    expect(swipeLimits("wake", 380)).toEqual({
      tray: 96,
      open: 48,
      full: 152,
      max: 285,
    });
  });

  it("needs a swipe past halfway on a wide row, and never less than the tray", () => {
    expect(swipeLimits("snooze", 1000).full).toBe(500);
    expect(swipeLimits("snooze", 200).full).toBe(176);
    expect(swipeLimits("snooze", 0)).toEqual(swipeLimits("snooze", 380));
  });
});

describe("releaseOutcome", () => {
  const l = swipeLimits("snooze", 390);
  it("closes a short swipe", () => {
    expect(releaseOutcome(-30, l)).toBe("close");
    expect(releaseOutcome(0, l)).toBe("close");
  });
  it("holds the tray open past the open line", () => {
    expect(releaseOutcome(-64, l)).toBe("open");
    expect(releaseOutcome(-150, l)).toBe("open");
  });
  it("acts past halfway", () => {
    expect(releaseOutcome(-195, l)).toBe("commit");
    expect(isFull(-195, l)).toBe(true);
    expect(isFull(-194, l)).toBe(false);
  });
});

describe("clampOffset", () => {
  const l = swipeLimits("snooze", 380);
  it("never moves right of rest, nor past max", () => {
    expect(clampOffset(40, l)).toBe(0);
    expect(clampOffset(-1000, l)).toBe(-285);
    expect(clampOffset(-100, l)).toBe(-100);
  });
});

describe("canStartSwipe", () => {
  it("takes touch and pen, not a mouse", () => {
    expect(canStartSwipe("touch", 200)).toBe(true);
    expect(canStartSwipe("pen", 200)).toBe(true);
    expect(canStartSwipe("mouse", 200)).toBe(false);
  });
  it("leaves the left edge to iOS back navigation", () => {
    expect(canStartSwipe("touch", EDGE_GUARD_PX - 1)).toBe(false);
    expect(canStartSwipe("touch", EDGE_GUARD_PX)).toBe(true);
  });
});

describe("lockDirection", () => {
  it("waits for a few pixels", () => {
    expect(lockDirection(-4, 2, false)).toBeNull();
  });
  it("lets an up or down move scroll", () => {
    expect(lockDirection(-10, 12, false)).toBe("scroll");
  });
  it("takes a leftward move", () => {
    expect(lockDirection(-12, 3, false)).toBe("swipe");
  });
  it("takes a rightward move only to close an open tray", () => {
    expect(lockDirection(12, 3, false)).toBe("scroll");
    expect(lockDirection(12, 3, true)).toBe("swipe");
  });
});
