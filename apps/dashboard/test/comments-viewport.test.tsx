// #2239: the keyboard and the action row, as helpers.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  focusField,
  growField,
  KEYBOARD_ACCESSORY_CLEARANCE,
  keepCardClear,
  watchComposer,
} from "../src/viewer/comments/CommentsBody";
import {
  fieldCap,
  keyboardInset,
  onViewport,
  onViewportResize,
  sheetLift,
  syncViewportVar,
  trackViewportVar,
  viewBottom,
  viewHeight,
} from "../src/viewer/comments/viewport";

const vv = (height: number, offsetTop = 0) => {
  const t = new EventTarget() as EventTarget & Record<string, number>;
  t.height = height;
  t.offsetTop = offsetTop;
  vi.stubGlobal("visualViewport", t);
  Object.defineProperty(window, "visualViewport", {
    value: t,
    configurable: true,
  });
  return t;
};

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, "visualViewport", {
    value: undefined,
    configurable: true,
  });
});

describe("viewport helpers (#2239)", () => {
  it("fall back to the window without a visual viewport", () => {
    expect(viewHeight()).toBe(window.innerHeight);
    expect(viewBottom()).toBe(window.innerHeight);
    expect(keyboardInset()).toBe(0);
    expect(onViewport(() => {})).toBeTypeOf("function");
  });
  it("a shrunk visual viewport is the keyboard", () => {
    vv(window.innerHeight - 300);
    expect(viewHeight()).toBe(window.innerHeight - 300);
    expect(keyboardInset()).toBe(300);
  });
  it("panning with the keyboard open (offsetTop 300) is still a keyboard", () => {
    vv(window.innerHeight - 300, 300);
    expect(keyboardInset()).toBe(300);
  });
  it("a panned view lifts the sheet to the visible bottom, not by the whole inset", () => {
    vi.stubGlobal("innerHeight", 844);
    vv(500, 300);
    expect(keyboardInset()).toBe(344);
    expect(sheetLift()).toBe(44);
    expect(viewBottom()).toBe(800);
  });
  it("no lift without a keyboard", () => {
    vv(window.innerHeight);
    expect(sheetLift()).toBe(0);
  });
  it("pinch zoom (scale 2, no keyboard) is not a keyboard and keeps the full height", () => {
    const t = vv(window.innerHeight / 2);
    t.scale = 2;
    expect(keyboardInset()).toBe(0);
    expect(viewHeight()).toBe(window.innerHeight);
    expect(fieldCap(1e6)).toBe(window.innerHeight * 0.4);
  });
  it("pinch zoom plus the keyboard never goes negative", () => {
    const t = vv(250);
    t.scale = 2; // 500 visible of 844
    vi.stubGlobal("innerHeight", 844);
    expect(keyboardInset()).toBe(344);
    expect(sheetLift()).toBeGreaterThanOrEqual(0);
    t.height = 600; // zoomed taller than the layout viewport
    expect(keyboardInset()).toBe(0);
    expect(sheetLift()).toBe(0);
  });
  it("onViewportResize ignores pans", () => {
    const t = vv(800);
    const fn = vi.fn();
    const off = onViewportResize(fn);
    t.dispatchEvent(new Event("scroll"));
    expect(fn).not.toHaveBeenCalled();
    t.dispatchEvent(new Event("resize"));
    expect(fn).toHaveBeenCalledTimes(1);
    off();
  });
  it("browser chrome is not a keyboard", () => {
    vv(window.innerHeight - 60);
    expect(keyboardInset()).toBe(0);
  });
  it("the cap is 40% of the visible height", () => {
    vv(500);
    expect(fieldCap(240)).toBe(200);
    expect(fieldCap(144)).toBe(144);
  });
  it("growField caps under the keyboard", () => {
    vi.stubGlobal("CSS", { supports: () => false });
    vv(300);
    const el = document.createElement("textarea");
    Object.defineProperty(el, "scrollHeight", { value: 900 });
    growField(el);
    expect(el.style.height).toBe("120px");
  });
  it("publishes --oa-vvh and follows resizes, then cleans up", () => {
    const t = vv(800);
    const off = trackViewportVar();
    const root = document.documentElement.style;
    expect(root.getPropertyValue("--oa-vvh")).toBe("8px");
    t.height = 400;
    t.dispatchEvent(new Event("resize"));
    expect(root.getPropertyValue("--oa-vvh")).toBe("4px");
    off();
    expect(root.getPropertyValue("--oa-vvh")).toBe("");
  });
});

describe("keeping the focused composer clear of the keyboard (#5016)", () => {
  const setup = () => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", undefined);
    const viewport = vv(window.innerHeight);
    const sheet = document.createElement("aside");
    sheet.dataset.sheetHeight = "half";
    sheet.innerHTML = `<div style="overflow-y:auto">
      <div data-thread><div data-oa-composer><textarea></textarea><button>Reply</button></div></div>
    </div>`;
    document.body.append(sheet);
    const box = sheet.firstElementChild as HTMLElement;
    const field = sheet.querySelector("textarea") as HTMLTextAreaElement;
    const composer = sheet.querySelector("[data-oa-composer]") as HTMLElement;
    const thread = sheet.querySelector("[data-thread]") as HTMLElement;
    // The Ask extends above the sheet and has 14px of padding below its reply.
    const y = () => 600 - box.scrollTop;
    box.getBoundingClientRect = () => new DOMRect(0, 60, 390, 680);
    thread.getBoundingClientRect = () => new DOMRect(0, y() - 760, 360, 878);
    composer.getBoundingClientRect = () => new DOMRect(0, y(), 340, 104);
    field.getBoundingClientRect = () => new DOMRect(0, y(), 340, 66);
    field.focus();
    return { viewport, sheet, box, field, composer };
  };

  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("reveals the reply and its actions when the keyboard opens after focus, without typing or a box resize", () => {
    const { viewport, box, field, composer } = setup();
    const stop = watchComposer(field);
    vi.advanceTimersByTime(300);
    expect(box.scrollTop).toBe(0);
    viewport.height = 360;
    viewport.offsetTop = 100;
    viewport.dispatchEvent(new Event("resize"));
    vi.advanceTimersToNextFrame();
    const rect = composer.getBoundingClientRect();
    expect(rect.bottom).toBeLessThanOrEqual(460);
    expect(rect.top).toBeGreaterThanOrEqual(100);
    expect((rect.top + rect.bottom) / 2).toBe(280);
    stop?.();
  });

  it("leaves a fully visible composer alone when the tall Ask extends below it", () => {
    const { viewport, box, field } = setup();
    viewport.height = 360;
    box.scrollTop = 350;
    keepCardClear(field);
    expect(box.scrollTop).toBe(350);
  });

  it("follows a pan and the sheet height transition without another resize", () => {
    const { viewport, sheet, box, field } = setup();
    viewport.height = 360;
    box.scrollTop = 490;
    const stop = watchComposer(field);
    vi.advanceTimersToNextFrame();
    expect(box.scrollTop).toBe(490);
    viewport.offsetTop = 180;
    viewport.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    expect(field.getBoundingClientRect().top).toBeGreaterThanOrEqual(180);
    sheet.dataset.sheetHeight = "full";
    box.getBoundingClientRect = () => new DOMRect(0, 255, 390, 285);
    box.scrollTop = 400;
    sheet.dispatchEvent(
      Object.assign(new Event("transitionend"), { propertyName: "height" }),
    );
    vi.advanceTimersToNextFrame();
    expect(field.getBoundingClientRect().top).toBeGreaterThanOrEqual(255);
    stop?.();
  });

  it("ignores pending work after blur and cancels listeners and frames on cleanup", () => {
    const { viewport, box, field } = setup();
    const stop = watchComposer(field);
    viewport.height = 360;
    viewport.dispatchEvent(new Event("scroll"));
    field.blur();
    vi.advanceTimersToNextFrame();
    expect(box.scrollTop).toBe(0);
    field.focus();
    viewport.dispatchEvent(new Event("resize"));
    stop?.();
    viewport.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    expect(box.scrollTop).toBe(0);
  });

  it("keeps the field below a sticky header when attachments make the composer too tall", () => {
    const { viewport, box, field, composer } = setup();
    viewport.height = 360;
    const header = document.createElement("div");
    header.dataset.commentsHeader = "";
    Object.defineProperty(header, "offsetHeight", { value: 44 });
    box.prepend(header);
    composer.getBoundingClientRect = () =>
      new DOMRect(0, 600 - box.scrollTop, 340, 400);
    keepCardClear(field);
    expect(field.getBoundingClientRect().top).toBe(104);
  });

  it("refreshes the sheet lift when offsetTop settles just after the viewport event", () => {
    const { viewport } = setup();
    const stop = trackViewportVar();
    viewport.height = 360;
    viewport.offsetTop = 140;
    viewport.dispatchEvent(new Event("scroll"));
    viewport.offsetTop = 50;
    vi.advanceTimersToNextFrame();
    const lift = document.documentElement.style.getPropertyValue("--oa-kb");
    stop();
    expect(lift).toBe(`${window.innerHeight - 410}px`);
  });
});

describe("silent iOS viewport snap-back and single-thread keyboard clearance (#5658)", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("recovers --oa-kb, --oa-vv-top, and composer position when offsetTop pans then snaps back silently over 300ms", () => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", undefined);
    vi.stubGlobal("innerHeight", 932);
    const viewport = vv(932, 0);

    const sheet = document.createElement("aside");
    sheet.dataset.sheetHeight = "full";
    sheet.dataset.shelfKeyboard = "open";
    sheet.innerHTML = `<div class="shelf-comments" style="overflow-y:auto">
      <div data-thread><div data-oa-composer><textarea></textarea><div data-oa-actions><button>Reply</button></div></div></div>
    </div>`;
    document.body.append(sheet);
    const box = sheet.querySelector(".shelf-comments") as HTMLElement;
    const field = sheet.querySelector("textarea") as HTMLTextAreaElement;
    const composer = sheet.querySelector("[data-oa-composer]") as HTMLElement;

    // Sheet top tracks --oa-vv-top + 16 (handle 20 + tabs 45 = 65 -> scroller top = vvTop + 81).
    const vvTop = () =>
      Number.parseFloat(
        document.documentElement.style.getPropertyValue("--oa-vv-top") || "0",
      );
    const boxTop = () => vvTop() + 81;
    box.getBoundingClientRect = () => new DOMRect(0, boxTop(), 430, 349);
    const composerTop = () => boxTop() + 260 - box.scrollTop;
    composer.getBoundingClientRect = () =>
      new DOMRect(0, composerTop(), 380, 104);
    field.getBoundingClientRect = () => new DOMRect(0, composerTop(), 380, 66);

    const stopTrack = trackViewportVar();
    field.focus();
    const stopWatch = watchComposer(field);
    const synced = vi.fn();
    const offSync = onViewport(synced);

    // 1) iOS opens keyboard and transiently pans offsetTop down by 210px.
    viewport.height = 430;
    viewport.offsetTop = 210;
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
    expect(document.documentElement.style.getPropertyValue("--oa-kb")).toBe(
      "292px",
    );
    expect(document.documentElement.style.getPropertyValue("--oa-vv-top")).toBe(
      "210px",
    );
    expect(document.documentElement.dataset.oaVvPanned).toBe("");

    // Advance past the first rAF and 50ms tick while still panned.
    vi.advanceTimersByTime(100);
    expect(document.documentElement.style.getPropertyValue("--oa-kb")).toBe(
      "292px",
    );

    // 2) iOS snaps offsetTop back to 0 at ~300ms WITHOUT firing a visualViewport event.
    synced.mockClear();
    viewport.offsetTop = 0;
    vi.advanceTimersByTime(260);
    vi.advanceTimersToNextFrame();

    expect(document.documentElement.style.getPropertyValue("--oa-kb")).toBe(
      "502px",
    );
    expect(document.documentElement.style.getPropertyValue("--oa-vv-top")).toBe(
      "0px",
    );
    expect(document.documentElement.dataset.oaVvPanned).toBeUndefined();
    expect(synced).toHaveBeenCalledTimes(1);

    // Composer and its action row sit clear of the keyboard and iOS 26 accessory bar.
    const rect = composer.getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(81);
    expect(rect.bottom).toBeLessThanOrEqual(430 - KEYBOARD_ACCESSORY_CLEARANCE);

    offSync();
    stopWatch?.();
    stopTrack();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("re-syncs stale --oa-kb on composer input and selectionchange even after the settle window ends", () => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", undefined);
    vi.stubGlobal("innerHeight", 932);
    const viewport = vv(932, 0);

    const sheet = document.createElement("aside");
    sheet.dataset.sheetHeight = "full";
    sheet.dataset.shelfKeyboard = "open";
    sheet.innerHTML = `<div class="shelf-comments" style="overflow-y:auto">
      <div data-thread><div data-oa-composer><textarea></textarea><div data-oa-actions><button>Reply</button></div></div></div>
    </div>`;
    document.body.append(sheet);
    const box = sheet.querySelector(".shelf-comments") as HTMLElement;
    const field = sheet.querySelector("textarea") as HTMLTextAreaElement;
    const composer = sheet.querySelector("[data-oa-composer]") as HTMLElement;

    box.getBoundingClientRect = () => new DOMRect(0, 81, 430, 349);
    composer.getBoundingClientRect = () =>
      new DOMRect(0, 340 - box.scrollTop, 380, 104);
    field.getBoundingClientRect = () =>
      new DOMRect(0, 340 - box.scrollTop, 380, 66);

    const stopTrack = trackViewportVar();
    field.focus();
    const stopWatch = watchComposer(field);

    viewport.height = 430;
    viewport.offsetTop = 210;
    viewport.dispatchEvent(new Event("resize"));
    // Exhaust the entire 650ms settle window while still panned.
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(0);
    expect(document.documentElement.style.getPropertyValue("--oa-kb")).toBe(
      "292px",
    );

    // Silent late snap-back to offsetTop = 0, then user types.
    viewport.offsetTop = 0;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersToNextFrame();

    expect(document.documentElement.style.getPropertyValue("--oa-kb")).toBe(
      "502px",
    );
    expect(document.documentElement.style.getPropertyValue("--oa-vv-top")).toBe(
      "0px",
    );
    expect(composer.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      430 - KEYBOARD_ACCESSORY_CLEARANCE,
    );

    // Silent late height change, then caret moves (selectionchange).
    viewport.height = 380;
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersToNextFrame();
    expect(document.documentElement.style.getPropertyValue("--oa-kb")).toBe(
      "552px",
    );
    expect(document.documentElement.style.getPropertyValue("--oa-vvh")).toBe(
      "3.8px",
    );

    stopWatch?.();
    stopTrack();
    expect(syncViewportVar()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears a single-thread reply composer above iOS 26 floating accessory bar clearance in [data-shelf-keyboard]", () => {
    vi.useFakeTimers();
    vi.stubGlobal("innerHeight", 932);
    vv(430, 0);

    const sheet = document.createElement("aside");
    sheet.dataset.sheetHeight = "full";
    sheet.dataset.shelfKeyboard = "open";
    sheet.innerHTML = `<div class="shelf-comments" style="overflow-y:auto">
      <div data-thread><div data-oa-composer><textarea></textarea><div data-oa-actions><button>Reply</button></div></div></div>
    </div>`;
    document.body.append(sheet);
    const box = sheet.querySelector(".shelf-comments") as HTMLElement;
    const field = sheet.querySelector("textarea") as HTMLTextAreaElement;
    const composer = sheet.querySelector("[data-oa-composer]") as HTMLElement;

    // Single thread composer sits right at the bottom edge (310..414 in 81..430):
    // technically <= 430, but buried behind iOS 26's ~54px floating accessory pill.
    box.getBoundingClientRect = () => new DOMRect(0, 81, 430, 349);
    composer.getBoundingClientRect = () =>
      new DOMRect(0, 310 - box.scrollTop, 380, 104);
    field.getBoundingClientRect = () =>
      new DOMRect(0, 310 - box.scrollTop, 380, 66);

    field.focus();
    keepCardClear(field);

    const rect = composer.getBoundingClientRect();
    expect(box.scrollTop).toBeGreaterThan(0);
    expect(rect.top).toBeGreaterThanOrEqual(81);
    expect(rect.bottom).toBeLessThanOrEqual(430 - KEYBOARD_ACCESSORY_CLEARANCE);
  });

  it("anchors [data-shelf-keyboard] to visualViewport top and reserves bottom scroll slack in topNavV2.css", () => {
    const css = readFileSync(
      resolve(__dirname, "../src/viewer/topNavV2.css"),
      "utf8",
    );
    const block = css.slice(
      css.indexOf("&[data-sheet-height][data-shelf-keyboard]"),
    );
    expect(block).toContain("var(--oa-vv-top, 0px)");
    expect(block).toContain("bottom: auto;");
    expect(block).toContain(".shelf-comments");
    expect(block).toContain("padding-bottom:");
  });

  it("uses --oa-warning-border without a yellow fill on open Ask cards in topNavV2.css (#4780)", () => {
    const css = readFileSync(
      resolve(__dirname, "../src/viewer/topNavV2.css"),
      "utf8",
    );
    const match = css.match(
      /& \[data-thread\]:has\(\[data-needs-you\]\)\s*\{([^}]*)\}/,
    );
    expect(match?.[1]).toContain("border-color: var(--oa-warning-border);");
    expect(match?.[1]).not.toMatch(/background/);
  });
});

describe("focusField after blur (#2267)", () => {
  it("stops adjusting once the field loses focus", () => {
    vi.useFakeTimers();
    const t = vv(window.innerHeight);
    const sc = document.createElement("div");
    sc.style.overflowY = "auto";
    sc.innerHTML = "<textarea></textarea>";
    const el = sc.lastElementChild as HTMLTextAreaElement;
    sc.getBoundingClientRect = () => ({ top: 0, bottom: 400 }) as DOMRect;
    el.getBoundingClientRect = () => ({ top: 330, bottom: 380 }) as DOMRect;
    document.body.append(sc);
    focusField(el);
    el.blur();
    t.height = 300;
    t.dispatchEvent(new Event("resize"));
    expect(sc.scrollTop).toBe(0);
    vi.useRealTimers();
    sc.remove();
  });
});

describe("focusField re-measures after layout (#2239)", () => {
  it("clears the action row once its height is known, and again when the keyboard shrinks the view", () => {
    vi.useFakeTimers();
    const cbs: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          cbs.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    const t = vv(window.innerHeight);
    const sc = document.createElement("div");
    sc.style.overflowY = "auto";
    sc.innerHTML = "<div data-oa-action-outlet></div><textarea></textarea>";
    const outlet = sc.firstElementChild as HTMLElement;
    const el = sc.lastElementChild as HTMLTextAreaElement;
    let rowH = 0; // 0 at focus time: the sheet has not claimed the outlet yet
    Object.defineProperty(outlet, "offsetHeight", { get: () => rowH });
    sc.getBoundingClientRect = () => ({ top: 0, bottom: 400 }) as DOMRect;
    el.getBoundingClientRect = () => ({ top: 330, bottom: 380 }) as DOMRect;
    document.body.append(sc);
    sc.scrollTop = 0;
    focusField(el);
    expect(sc.scrollTop).toBe(0); // nothing covers it yet
    rowH = 60; // layout settles: the row now covers 340..400
    for (const cb of cbs) cb();
    expect(sc.scrollTop).toBe(40); // field bottom 380 -> 340
    // The keyboard leaves 300px: the field must end above that too.
    sc.scrollTop = 0;
    rowH = 0;
    t.height = 300;
    t.dispatchEvent(new Event("resize"));
    expect(sc.scrollTop).toBe(80); // field bottom 380 -> 300
    vi.advanceTimersByTime(1100);
    t.dispatchEvent(new Event("resize"));
    sc.scrollTop = 0;
    t.dispatchEvent(new Event("resize"));
    expect(sc.scrollTop).toBe(0); // the watch ended
    vi.useRealTimers();
    sc.remove();
  });
});

describe("focusField's cleanup after teardown", () => {
  it("does not throw when cancelAnimationFrame is gone by the time it runs", () => {
    vi.useFakeTimers();
    const el = document.createElement("textarea");
    document.body.append(el);
    focusField(el);
    const cancel = globalThis.cancelAnimationFrame;
    // jsdom teardown removes the window's globals before a pending timer fires.
    // biome-ignore lint/suspicious/noExplicitAny: removing a global on purpose.
    (globalThis as any).cancelAnimationFrame = undefined;
    try {
      expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
    } finally {
      globalThis.cancelAnimationFrame = cancel;
      vi.useRealTimers();
      el.remove();
    }
  });
});
