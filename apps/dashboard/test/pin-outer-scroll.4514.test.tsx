// #4514: a rotation must not leave the document scrolled, with the top bar above the screen.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pinOuterScroll,
  resetOuterScroll,
} from "../src/viewer/comments/viewport";

let top = 0;

/** The viewer's CSS lock: .oa-bare > .oa-viewer under html. */
const lock = (on: boolean) => {
  document.body.innerHTML = on
    ? '<main class="oa-bare"><div class="oa-viewer"></div></main>'
    : '<main><div class="oa-viewer"></div></main>';
};
let scrollTo: ReturnType<typeof vi.fn>;

const vv = (height: number, scale = 1) => {
  const t = new EventTarget() as EventTarget & Record<string, number>;
  t.height = height;
  t.offsetTop = 0;
  t.scale = scale;
  Object.defineProperty(window, "visualViewport", {
    value: t,
    configurable: true,
  });
  return t;
};

beforeEach(() => {
  top = 0;
  lock(true);
  vi.stubGlobal("innerHeight", 844);
  Object.defineProperty(document.documentElement, "scrollTop", {
    get: () => top,
    configurable: true,
  });
  Object.defineProperty(document, "scrollingElement", {
    value: document.documentElement,
    configurable: true,
  });
  scrollTo = vi.fn(() => {
    top = 0;
  });
  vi.stubGlobal("scrollTo", scrollTo);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.defineProperty(window, "visualViewport", {
    value: undefined,
    configurable: true,
  });
});

describe("resetOuterScroll (#4514)", () => {
  it("scrolls a trapped document back to 0", () => {
    vv(844);
    top = 390;
    expect(resetOuterScroll()).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    expect(top).toBe(0);
  });
  it("does nothing at 0", () => {
    vv(844);
    expect(resetOuterScroll()).toBe(false);
    expect(scrollTo).not.toHaveBeenCalled();
  });
  it("does nothing where the document is meant to scroll (no CSS lock)", () => {
    vv(844);
    lock(false);
    top = 390;
    expect(resetOuterScroll()).toBe(false);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(top).toBe(390);
  });
  it("leaves a pinch-zoomed page alone", () => {
    vv(844, 2);
    top = 390;
    expect(resetOuterScroll()).toBe(false);
    expect(top).toBe(390);
  });
  it("leaves a page panned by the keyboard alone", () => {
    vv(844 - 300);
    top = 200;
    expect(resetOuterScroll()).toBe(false);
    expect(top).toBe(200);
  });
});

describe("pinOuterScroll (#4514)", () => {
  it.each([
    [
      "orientationchange",
      () => window.dispatchEvent(new Event("orientationchange")),
    ],
    ["resize", () => window.dispatchEvent(new Event("resize"))],
    [
      "visualViewport resize",
      () => window.visualViewport?.dispatchEvent(new Event("resize")),
    ],
    ["scroll", () => window.dispatchEvent(new Event("scroll"))],
  ])("resets a trapped scroll on %s", (_n, fire) => {
    vv(844);
    const off = pinOuterScroll();
    top = 390;
    fire();
    expect(top).toBe(0);
    off();
  });

  it("resets again on the next frames, when iOS applies the size late", () => {
    vv(844);
    const off = pinOuterScroll();
    window.dispatchEvent(new Event("orientationchange"));
    top = 390; // iOS traps it after the event
    vi.advanceTimersToNextFrame();
    expect(top).toBe(0);
    top = 120;
    vi.advanceTimersToNextFrame();
    expect(top).toBe(0);
    off();
  });

  it("does not yank a scrolling page on scroll or rotation without the lock", () => {
    vv(844);
    lock(false);
    const off = pinOuterScroll();
    top = 390;
    window.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("orientationchange"));
    vi.advanceTimersToNextFrame();
    expect(top).toBe(390);
    off();
  });

  it("stops after the unsubscribe", () => {
    vv(844);
    pinOuterScroll()();
    top = 390;
    window.dispatchEvent(new Event("resize"));
    vi.advanceTimersToNextFrame();
    expect(top).toBe(390);
  });
});
