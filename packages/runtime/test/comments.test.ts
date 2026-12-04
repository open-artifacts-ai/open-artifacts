import { type ArtifactToShell, parseArtifactMessage } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEPT_MS, SELECTION_MS } from "../src/comments.js";
import { elementPin, resolveEarlierElement } from "../src/element-pin.js";
import { createRuntime } from "../src/index.js";
import * as schemas from "../src/schemas.js";

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

let parent: { postMessage: ReturnType<typeof vi.fn> };
let ctl: AbortController;
const realParent = window.parent;
const roots: ShadowRoot[] = [];
let rafQueue: FrameRequestCallback[] = [];
let highlights: Map<string, { ranges: Range[] }>;
const rect = {
  top: 100,
  left: 20,
  right: 80,
  bottom: 120,
  width: 60,
  height: 20,
};

const msgs = (): ArtifactToShell[] =>
  parent.postMessage.mock.calls
    .map((c) => c[0] as ArtifactToShell)
    .filter((m) => m.type.startsWith("comment."));
const last = (type: string) =>
  msgs()
    .filter((m) => m.type === type)
    .at(-1);
const fromShell = (data: unknown, source: unknown = parent) =>
  window.dispatchEvent(
    new MessageEvent("message", { data, source: source as Window }),
  );
const send = async (data: object, source?: unknown) => {
  fromShell({ oa: 1, ...data }, source);
  await flush();
};
const frames = () => {
  const q = rafQueue;
  rafQueue = [];
  for (const cb of q) cb(0);
};
const button = () =>
  roots.at(-1)?.querySelector<HTMLButtonElement>(".btn") ?? null;

/**
 * jsdom has no FontFaceSet: a double that records `loadingdone` listeners, so a
 * test can finish a font batch the way the browser does (#1648).
 */
function fonts() {
  const listeners = new Set<() => void>();
  Object.defineProperty(document, "fonts", {
    value: {
      status: "loading",
      addEventListener: (_t: string, h: () => void) => listeners.add(h),
      removeEventListener: (_t: string, h: () => void) => listeners.delete(h),
    },
    configurable: true,
  });
  return {
    /** A finished batch: the browser fires `loadingdone` on the font set. */
    done() {
      for (const h of [...listeners]) h();
    },
    listening: () => listeners.size,
  };
}

function select(node: Node, a: number, node2: Node = node, b: number = a) {
  const r = document.createRange();
  r.setStart(node, a);
  r.setEnd(node2, b);
  const s = getSelection();
  s?.removeAllRanges();
  s?.addRange(r);
  document.dispatchEvent(new Event("selectionchange"));
  frames();
}

const PAGE =
  "<p id=a>The quick brown fox jumps over the lazy dog.</p><p id=b>Second paragraph of text.</p>";
const textOf = (id: string) => document.getElementById(id)?.firstChild as Text;

beforeEach(() => {
  ctl = new AbortController();
  parent = { postMessage: vi.fn() };
  Object.defineProperty(window, "parent", {
    value: parent,
    configurable: true,
  });
  document.body.innerHTML = PAGE;
  rafQueue = [];
  Object.assign(rect, { top: 100, left: 20, right: 80, bottom: 120 });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
    rafQueue.push(cb),
  );
  vi.stubGlobal("cancelAnimationFrame", () => {});
  highlights = new Map();
  vi.stubGlobal("CSS", { highlights });
  vi.stubGlobal(
    "Highlight",
    class {
      ranges: Range[];
      constructor(...r: Range[]) {
        this.ranges = r;
      }
    },
  );
  const attach = HTMLElement.prototype.attachShadow;
  vi.spyOn(HTMLElement.prototype, "attachShadow").mockImplementation(function (
    this: HTMLElement,
    init: ShadowRootInit,
  ) {
    const r = attach.call(this, { ...init, mode: "open" });
    roots.push(r);
    return r;
  });
  // The DOM emulator has no layout. Mirror the browser's bounding box for
  // the range fragments supplied by each test.
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Range) {
      const fragments = Array.from(this.getClientRects());
      const left = Math.min(...fragments.map((r) => r.left));
      const top = Math.min(...fragments.map((r) => r.top));
      const right = Math.max(...fragments.map((r) => r.right));
      const bottom = Math.max(...fragments.map((r) => r.bottom));
      return new DOMRect(left, top, right - left, bottom - top);
    },
  );
  vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([
    rect,
  ] as unknown as DOMRectList);
});
afterEach(() => {
  ctl.abort();
  Reflect.deleteProperty(document, "fonts");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  roots.length = 0;
  getSelection()?.removeAllRanges();
  Object.defineProperty(window, "parent", {
    value: realParent,
    configurable: true,
  });
  document.head.replaceChildren();
  document.body.replaceChildren();
  document.documentElement.querySelectorAll(":scope > div").forEach((d) => {
    d.remove();
  });
});

async function start(mode?: "view" | "select" | "pin") {
  createRuntime({ loadSchemas: async () => schemas, signal: ctl.signal });
  await flush();
  if (mode) await send({ type: "comments.mode", mode });
}

const anchorOf = (quote: string, prefix = "", suffix = "") => ({
  kind: "text" as const,
  version: 1,
  exact: quote,
  prefix,
  suffix,
});

describe("shell messages are validated", () => {
  it("ignores bad shapes and messages not from the parent", async () => {
    await start("select");
    const good = {
      type: "comments.set",
      threads: [{ id: "t1", anchor: anchorOf("quick") }],
    };
    await send({ ...good, extra: 1 });
    await send({
      type: "comments.set",
      threads: [{ id: "bad id!", anchor: anchorOf("quick") }],
    });
    await send({
      type: "comments.set",
      threads: [{ id: "t1", anchor: { kind: "note" } }],
    });
    await send({
      type: "comments.set",
      threads: [{ id: "t1", anchor: anchorOf("x".repeat(1001)) }],
    });
    await send({
      type: "comments.set",
      threads: [{ id: "t1", anchor: anchorOf("quick"), body: "hi" }],
    });
    await send({ type: "comments.mode", mode: "everything" });
    await send(good, { postMessage: vi.fn() }); // wrong source
    await send(good, window); // an artifact script posting to itself
    expect(msgs()).toEqual([]);
    await send(good);
    expect(last("comment.positions")).toBeDefined();
  });
});

/** Pointer type for the frame: matchMedia answers only (pointer: coarse). */
const pointer = (coarse: boolean) =>
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: coarse && q === "(pointer: coarse)",
    media: q,
  }));
/** The selection debounce, on the fake clock the describes below install. */
const debounce = () => vi.advanceTimersByTimeAsync(SELECTION_MS);
const fakeClock = () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
};
const sels = () => msgs().filter((m) => m.type === "comment.selection");

describe("clicking away (Google Docs)", () => {
  fakeClock();
  const down = (el: Element) =>
    el.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  it("tells the shell a pointer went down on the page, in any mode but off", async () => {
    await start("select");
    down(document.body);
    await flush();
    expect(last("comment.away")).toMatchObject({ type: "comment.away" });
  });

  it("says nothing with comments off", async () => {
    await start();
    down(document.body);
    await flush();
    expect(last("comment.away")).toBeUndefined();
  });

  it("comments.clear collapses the live selection and reports it gone", async () => {
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    await debounce();
    expect(last("comment.selection")).toMatchObject({ has: true });
    await send({ type: "comments.clear" });
    expect(getSelection()?.isCollapsed).toBe(true);
    await debounce();
    expect(last("comment.selection")).toMatchObject({ has: false });
    // and the stale quote is gone: the shell command finds nothing to comment on
    await send({ type: "comments.comment" });
    expect(last("comment.select")).toBeUndefined();
  });
});

describe("selection state for the shell (#1732)", () => {
  fakeClock();
  it("posts has and the last rect bottom, debounced, once per change", async () => {
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    select(textOf("a"), 4, textOf("a"), 10);
    expect(sels()).toHaveLength(0);
    await debounce();
    expect(sels()).toHaveLength(1);
    expect(last("comment.selection")).toMatchObject({ has: true, bottom: 120 });
    getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await debounce();
    expect(last("comment.selection")).toMatchObject({ has: false });
    expect(sels()).toHaveLength(2);
  });

  it("reports a selection made before the shell's mode, once select arrives", async () => {
    await start();
    select(textOf("a"), 4, textOf("a"), 9);
    await debounce();
    expect(sels()).toHaveLength(0);
    await send({ type: "comments.mode", mode: "select" });
    expect(last("comment.selection")).toMatchObject({ has: true, bottom: 120 });
    expect(sels()).toHaveLength(1);
  });

  it("posts nothing in view or pin mode", async () => {
    await start("view");
    select(textOf("a"), 4, textOf("a"), 9);
    await debounce();
    expect(sels()).toHaveLength(0);
  });

  it("touch: no floating button; fine pointer keeps it", async () => {
    pointer(true);
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    expect(button()).toBeNull();
    await debounce();
    expect(last("comment.selection")).toMatchObject({ has: true });
  });

  it("the shell command runs the Comment path, even after the selection collapsed", async () => {
    pointer(true);
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    await debounce();
    getSelection()?.removeAllRanges(); // iOS: a tap outside the frame
    await send({ type: "comments.comment" });
    expect(last("comment.select")).toMatchObject({
      anchor: { kind: "text", exact: "quick" },
    });
    await debounce();
    expect(last("comment.selection")).toMatchObject({ has: false });
  });

  it("the command with nothing ever selected sends nothing", async () => {
    await start("select");
    await send({ type: "comments.comment" });
    expect(last("comment.select")).toBeUndefined();
  });

  it("touch: scrolls by the overlap when the selection ends within bar + 12px of the bottom", async () => {
    pointer(true);
    vi.stubGlobal("innerHeight", 600);
    const by = vi.fn();
    vi.stubGlobal("scrollBy", by);
    Object.assign(rect, { bottom: 570 });
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    await debounce();
    // bar 48 + 12 gap: the line must end by 540; it ends at 570.
    expect(by).toHaveBeenCalledWith(0, 30);
  });

  it("touch: scrolls once when the bar appears, not while a handle is dragged (review of #1757)", async () => {
    pointer(true);
    vi.stubGlobal("innerHeight", 600);
    const by = vi.fn();
    vi.stubGlobal("scrollBy", by);
    Object.assign(rect, { bottom: 570 });
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    await debounce();
    expect(by).toHaveBeenCalledTimes(1);
    Object.assign(rect, { bottom: 580 });
    select(textOf("a"), 4, textOf("a"), 10);
    await debounce();
    expect(by).toHaveBeenCalledTimes(1);
  });

  it("a collapsed selection is forgotten after the tap window (review of #1757)", async () => {
    pointer(true);
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    await debounce();
    getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await debounce();
    await vi.advanceTimersByTimeAsync(KEPT_MS);
    await send({ type: "comments.comment" });
    expect(last("comment.select")).toBeUndefined();
  });

  it("touch: does not scroll when clear of the bar", async () => {
    pointer(true);
    vi.stubGlobal("innerHeight", 600);
    const by = vi.fn();
    vi.stubGlobal("scrollBy", by);
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    await debounce();
    expect(by).not.toHaveBeenCalled();
  });
});

describe("selection button", () => {
  it("shows for a selection in one block and sends an anchor without a version", async () => {
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    const b = button();
    expect(b?.textContent).toBe("Comment");
    b?.click();
    await flush();
    const m = last("comment.select");
    expect(m).toMatchObject({
      anchor: {
        kind: "text",
        exact: "quick",
        prefix: "The ",
        suffix: " brown fox jumps over the lazy d",
      },
    });
    expect(Object.keys((m as { anchor: object }).anchor).sort()).toEqual([
      "exact",
      "kind",
      "prefix",
      "suffix",
    ]);
    expect(button()).toBeNull();
  });

  it("places the button again when a webfont reflows the page (#1648)", async () => {
    // The button's own width is fixed (closed shadow root, system-ui), so the
    // swap cannot change it; what moves is the selection's rect, as the page
    // reflows. The first rect puts the button at the 8px margin, the second at 30px.
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
    const f = fonts();
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    expect(button()?.style.left).toBe("8px");
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([
      { ...rect, right: 140, bottom: 200 },
    ] as unknown as DOMRectList);
    f.done();
    expect(button()?.style.left).toBe("30px");
    expect(button()?.style.top).toBe("90px");
  });

  it("leaves the button alone when it is gone by the time the fonts finish (#1648)", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
    const f = fonts();
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    await send({ type: "comments.mode", mode: "off" });
    expect(button()).toBeNull();
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([
      { ...rect, right: 140, bottom: 200 },
    ] as unknown as DOMRectList);
    f.done();
    expect(button()).toBeNull();
  });

  it("listens for font batches once and stops on dispose (#1648)", async () => {
    const f = fonts();
    createRuntime({ loadSchemas: async () => schemas, signal: ctl.signal });
    await flush();
    expect(f.listening()).toBe(1);
    ctl.abort();
    expect(f.listening()).toBe(0);
  });

  describe("late reflows (ResizeObserver)", () => {
    let sizes: { cb: () => void; on: Element[]; off: boolean }[] = [];
    beforeEach(() => {
      sizes = [];
      vi.stubGlobal(
        "ResizeObserver",
        class {
          s: { cb: () => void; on: Element[]; off: boolean };
          constructor(cb: () => void) {
            this.s = { cb, on: [], off: false };
            sizes.push(this.s);
          }
          observe(el: Element) {
            this.s.on.push(el);
          }
          disconnect() {
            this.s.off = true;
          }
        },
      );
    });
    const reflow = () => {
      for (const s of sizes) if (!s.off) s.cb();
      frames();
    };

    it("places the button again when an image load reflows the page", async () => {
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(
        100,
      );
      await start("select");
      select(textOf("a"), 4, textOf("a"), 9);
      expect(button()?.style.left).toBe("8px");
      vi.mocked(Range.prototype.getClientRects).mockReturnValue([
        { ...rect, right: 140, bottom: 200 },
      ] as unknown as DOMRectList);
      reflow();
      expect(button()?.style.left).toBe("30px");
      expect(button()?.style.top).toBe("90px");
    });

    it("observes <html> once and disconnects on dispose", async () => {
      createRuntime({ loadSchemas: async () => schemas, signal: ctl.signal });
      await flush();
      const live = sizes.filter((s) => s.on.includes(document.documentElement));
      expect(live).toHaveLength(1);
      ctl.abort();
      expect(live[0]?.off).toBe(true);
    });
  });

  it("has a bubble icon, is centered above the selection, and clamps to the viewport", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(30);
    const vw = document.documentElement.clientWidth || innerWidth;
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([
      { ...rect, top: 200, left: 300, right: 500, bottom: 220 },
    ] as unknown as DOMRectList);
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    const b = button();
    expect(b?.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    expect(b?.textContent).toBe("Comment");
    // Selection spans 300..500: centered is 400 - 50 = 350. Above: 200 - 30 - 10.
    expect(b?.style.left).toBe("350px");
    expect(b?.style.top).toBe("160px");
    expect(b?.classList.contains("below")).toBe(false);
    // Near the left edge: clamped to the margin.
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([
      { ...rect, left: 0, right: 10 },
    ] as unknown as DOMRectList);
    select(textOf("a"), 3, textOf("a"), 9);
    expect(button()?.style.left).toBe("8px");
    // Near the right edge: clamped to the viewport.
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([
      { ...rect, left: vw + 50, right: vw + 150 },
    ] as unknown as DOMRectList);
    select(textOf("a"), 4, textOf("a"), 9);
    expect(button()?.style.left).toBe(`${vw - 100 - 8}px`);
  });

  it.each([
    { top: 95, below: true },
    { top: 96, below: false },
  ])(
    "uses the prototype flip threshold at a selection top of $top px",
    async ({ top, below }) => {
      vi.mocked(Range.prototype.getClientRects).mockReturnValue([
        { ...rect, top, bottom: top + 20 },
      ] as unknown as DOMRectList);
      await start("select");
      select(textOf("a"), 4, textOf("a"), 9);
      expect(button()?.classList.contains("below")).toBe(below);
    },
  );

  it("hangs under the selection when there is no room above it", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(30);
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([
      { ...rect, top: 10, bottom: 30, left: 300, right: 500 },
    ] as unknown as DOMRectList);
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    const b = button();
    expect(b?.classList.contains("below")).toBe(true);
    // Under the last line: 30 + 10.
    expect(b?.style.top).toBe("40px");
  });

  it("centers over the bounding box of a wrapped selection", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(30);
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([
      { ...rect, top: 200, bottom: 220, left: 400, right: 600 },
      { ...rect, top: 220, bottom: 240, left: 100, right: 300 },
    ] as unknown as DOMRectList);
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    // Both lines span 100..600: center at 350, minus half the width.
    expect(button()?.style.left).toBe("300px");
    expect(button()?.style.top).toBe("160px");
  });

  it("clears every selected fragment when their visual order differs from DOM order", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(30);
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([
      { ...rect, top: 120, bottom: 140 },
      { ...rect, top: 2, bottom: 22 },
      { ...rect, top: 80, bottom: 100 },
    ] as unknown as DOMRectList);
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    expect(button()?.classList.contains("below")).toBe(true);
    expect(button()?.style.top).toBe("150px");
  });

  it("clamps a wrapped selection's pill inside the frame's edges", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(30);
    const vw = document.documentElement.clientWidth || innerWidth;
    await start("select");
    // The first line is a sliver at the left edge.
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([
      { ...rect, top: 200, bottom: 220, left: 0, right: 20 },
      { ...rect, top: 220, bottom: 240, left: 0, right: 32 },
    ] as unknown as DOMRectList);
    select(textOf("a"), 4, textOf("a"), 9);
    expect(button()?.style.left).toBe("8px");
    // ...and at the right edge.
    vi.mocked(Range.prototype.getClientRects).mockReturnValue([
      { ...rect, top: 200, bottom: 220, left: vw - 20, right: vw + 40 },
      { ...rect, top: 220, bottom: 240, left: vw - 32, right: vw },
    ] as unknown as DOMRectList);
    select(textOf("a"), 3, textOf("a"), 9);
    expect(button()?.style.left).toBe(`${vw - 100 - 8}px`);
  });

  it("the bubble follows the viewer's theme, not the OS's", async () => {
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    const layer = button()?.parentElement;
    expect(layer?.classList.contains("dark")).toBe(false);
    await send({ type: "theme", theme: "dark" });
    expect(layer?.classList.contains("dark")).toBe(true);
    await send({ type: "theme", theme: "light" });
    expect(layer?.classList.contains("dark")).toBe(false);
  });

  it("does not show for an empty selection or when off", async () => {
    await start("select");
    select(textOf("a"), 3, textOf("a"), 4); // one space
    expect(button()).toBeNull();
    await send({ type: "comments.mode", mode: "off" });
    select(textOf("a"), 4, textOf("a"), 9);
    expect(button()).toBeNull();
  });

  it("a triple-click (end at the start of the next block) quotes only the first block", async () => {
    await start("select");
    select(textOf("a"), 0, textOf("b"), 0);
    button()?.click();
    await flush();
    expect(last("comment.select")).toMatchObject({
      anchor: { exact: "The quick brown fox jumps over the lazy dog." },
    });
  });

  it("stays hidden until the shell sends a mode", async () => {
    await start();
    select(textOf("a"), 4, textOf("a"), 9);
    expect(button()).toBeNull();
  });
});

describe("view mode (#1491)", () => {
  it("paints and reports, but shows no Comment button and sends no select", async () => {
    await start("view");
    await send({
      type: "comments.set",
      threads: [{ id: "ex", anchor: anchorOf("quick brown") }],
    });
    expect(last("comment.positions")).toMatchObject({
      positions: [{ id: "ex", state: "exact", top: 100 }],
    });
    expect(
      highlights.get("oa-comment")?.ranges.map((r) => r.toString()),
    ).toEqual(["quick brown"]);
    select(textOf("a"), 4, textOf("a"), 9);
    expect(button()).toBeNull();
    expect(last("comment.select")).toBeUndefined();
  });

  it("select to view hides a showing Comment button, and view to select shows it for a present selection", async () => {
    await start("select");
    select(textOf("a"), 4, textOf("a"), 9);
    expect(button()).not.toBeNull();
    await send({ type: "comments.mode", mode: "view" });
    expect(button()).toBeNull();
    expect(last("comment.select")).toBeUndefined();
    await send({ type: "comments.mode", mode: "select" });
    expect(button()?.textContent).toBe("Comment");
  });

  it("opens a thread from a click on its highlight, and sends no pin", async () => {
    await start("view");
    await send({
      type: "comments.set",
      threads: [{ id: "ex", anchor: anchorOf("quick brown") }],
    });
    textOf("a").parentElement?.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        clientX: 40,
        clientY: 110,
      }),
    );
    await flush();
    expect(last("comment.open")).toMatchObject({ id: "ex" });
    expect(last("comment.pin")).toBeUndefined();
  });
});

describe("highlights and positions", () => {
  it("maps each resolve state to a position and paints exact and partial", async () => {
    await start("select");
    await send({
      type: "comments.set",
      threads: [
        { id: "ex", anchor: anchorOf("quick brown") },
        {
          id: "pa",
          anchor: anchorOf(
            "jumps over the lazy cat sat",
            "brown fox ",
            " dog.",
          ),
          active: true,
        },
        {
          id: "co",
          anchor: anchorOf(
            "totally gone words",
            "Second paragraph",
            " of text",
          ),
        },
        {
          id: "or",
          anchor: anchorOf("nothing here at all", "zzzzzzzz", "yyyyyyyy"),
        },
        { id: "rs", anchor: anchorOf("fox"), resolved: true },
      ],
    });
    const p = last("comment.positions") as Extract<
      ArtifactToShell,
      { type: "comment.positions" }
    >;
    expect(p.positions).toEqual([
      { id: "ex", state: "exact", top: 100 },
      { id: "pa", state: "partial", top: 100 },
      { id: "co", state: "collapsed", top: 100 },
      { id: "or", state: "orphan", top: null },
      { id: "rs", state: "exact", top: 100 },
    ]);
    expect(
      highlights.get("oa-comment")?.ranges.map((r) => r.toString()),
    ).toEqual(["quick brown"]);
    expect(
      highlights.get("oa-comment-active")?.ranges.map((r) => r.toString()),
    ).toEqual(["jumps over the lazy"]);
  });

  it("re-reports only when positions change, and after the text changes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await start("select");
    await send({
      type: "comments.set",
      threads: [{ id: "ex", anchor: anchorOf("quick") }],
    });
    const n = () => msgs().filter((m) => m.type === "comment.positions").length;
    expect(n()).toBe(1);
    window.dispatchEvent(new Event("resize"));
    frames();
    await flush();
    expect(n()).toBe(1); // same positions: nothing sent
    rect.top = 150;
    window.dispatchEvent(new Event("resize"));
    frames();
    await flush();
    expect(n()).toBe(2);
    rect.top = 100;
    textOf("a").data = `Intro. ${textOf("a").data}`;
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(n()).toBe(3);
    vi.useRealTimers();
  });

  it("a click on a link inside a shadow root is the page's too (#1473)", async () => {
    document.body.innerHTML = "<p id=a>The quick brown fox jumps.</p>";
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    const link = document.createElement("a");
    link.href = "#x";
    link.textContent = "quick";
    root.append(link);
    document.body.append(host);
    await start("select");
    await send({
      type: "comments.set",
      threads: [{ id: "ex", anchor: anchorOf("quick") }],
    });
    // `target` is the host; `composedPath()[0]` is the link inside it.
    link.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        composed: true,
        cancelable: true,
        clientX: 30,
        clientY: 110,
      }),
    );
    await flush();
    expect(last("comment.open")).toBeUndefined();
  });

  it("a click on a link inside a highlight is the page's, not the thread's (#1473)", async () => {
    document.body.innerHTML =
      '<p id=a>The <a id=lnk href="#x">quick</a> brown fox jumps.</p>';
    await start("select");
    await send({
      type: "comments.set",
      threads: [{ id: "ex", anchor: anchorOf("quick") }],
    });
    // Inside the painted rect: the link navigates, and the thread must not open
    // as well.
    document.getElementById("lnk")?.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        clientX: 30,
        clientY: 110,
      }),
    );
    await flush();
    expect(last("comment.open")).toBeUndefined();
    // The same spot on plain text still opens it.
    textOf("a").parentElement?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, clientX: 30, clientY: 110 }),
    );
    await flush();
    expect(last("comment.open")).toMatchObject({ id: "ex" });
  });

  it("paints the quote being written about, and drops it when the draft closes (#1834)", async () => {
    await start("select");
    const quote = {
      kind: "text" as const,
      exact: "quick brown",
      prefix: "The ",
      suffix: " fox",
    };
    await send({ type: "comments.set", threads: [], draft: quote });
    const active = () =>
      highlights.get("oa-comment-active") as { ranges: Range[] };
    expect(active().ranges).toHaveLength(1);
    expect(active().ranges[0]?.toString()).toBe("quick brown");
    // Nothing posted: no thread highlight, so clicking it opens nothing.
    expect(highlights.get("oa-comment")).toMatchObject({ ranges: [] });
    // The composer closed without posting: gone.
    await send({ type: "comments.set", threads: [] });
    expect(active().ranges).toHaveLength(0);
    // And it re-resolves after the page changes under it.
    await send({ type: "comments.set", threads: [], draft: quote });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    textOf("a").data = `Intro. ${textOf("a").data}`;
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    frames();
    await flush();
    vi.useRealTimers();
    expect(active().ranges[0]?.toString()).toBe("quick brown");
  });

  it("forgets the draft quote when comments go off (#1850)", async () => {
    await start("select");
    await send({
      type: "comments.set",
      threads: [],
      draft: {
        kind: "text",
        exact: "quick brown",
        prefix: "The ",
        suffix: " fox",
      },
    });
    const active = () =>
      highlights.get("oa-comment-active") as { ranges: Range[] };
    expect(active().ranges).toHaveLength(1);
    await send({ type: "comments.mode", mode: "off" });
    await send({ type: "comments.mode", mode: "select" });
    // A later set carries no draft: nothing painted from the old one.
    await send({ type: "comments.set", threads: [] });
    expect(active().ranges).toHaveLength(0);
  });

  it("clicking a highlight sends only the thread id", async () => {
    await start("select");
    await send({
      type: "comments.set",
      threads: [{ id: "ex", anchor: anchorOf("quick brown") }],
    });
    document.body.dispatchEvent(
      new MouseEvent("click", { bubbles: true, clientX: 30, clientY: 110 }),
    );
    await flush();
    expect(last("comment.open")).toMatchObject({
      type: "comment.open",
      id: "ex",
    });
    parent.postMessage.mockClear();
    document.body.dispatchEvent(
      new MouseEvent("click", { bubbles: true, clientX: 500, clientY: 500 }),
    );
    await flush();
    await flush();
    expect(last("comment.open")).toBeUndefined();
  });
});

describe("an already aborted signal (#1473)", () => {
  it("never attaches, so no overlay host and no messages", async () => {
    ctl.abort();
    createRuntime({ loadSchemas: async () => schemas, signal: ctl.signal });
    await flush();
    await send({ type: "comments.mode", mode: "select" });
    await send({
      type: "comments.set",
      threads: [{ id: "ex", anchor: anchorOf("quick") }],
    });
    expect(msgs()).toEqual([]);
    expect(document.documentElement.querySelector(":scope > div")).toBeNull();
  });
});

describe("mode and clamping", () => {
  it("paints nothing before a mode arrives, and off clears everything", async () => {
    await start();
    await send({
      type: "comments.set",
      threads: [
        { id: "ex", anchor: anchorOf("quick brown") },
        {
          id: "co",
          anchor: anchorOf(
            "totally gone words",
            "Second paragraph",
            " of text",
          ),
        },
      ],
    });
    expect(highlights.get("oa-comment")).toBeUndefined();
    expect(roots.at(-1)?.querySelector(".mark")).toBeFalsy();
    expect(msgs()).toEqual([]);
    await send({ type: "comments.mode", mode: "select" });
    expect(highlights.get("oa-comment")?.ranges).toHaveLength(1);
    expect(roots.at(-1)?.querySelector(".mark")).toBeTruthy();
    parent.postMessage.mockClear();
    await send({ type: "comments.mode", mode: "off" });
    expect(highlights.has("oa-comment")).toBe(false);
    expect(roots.at(-1)?.querySelector(".mark")).toBeFalsy();
    window.dispatchEvent(new Event("resize"));
    frames();
    await flush();
    expect(msgs()).toEqual([]);
  });

  it("clamps a negative top to 0 so the message still validates", async () => {
    rect.top = -40;
    await start("select");
    await send({
      type: "comments.set",
      threads: [{ id: "ex", anchor: anchorOf("quick") }],
    });
    const m = last("comment.positions");
    expect(m).toMatchObject({ positions: [{ id: "ex", top: 0 }] });
    expect(parseArtifactMessage(m)).not.toBeNull();
  });
});

describe("the body can change under the frame (N3)", () => {
  const settle = async () => {
    await flush();
    await vi.advanceTimersByTimeAsync(1200);
    await flush();
  };
  const newBody = (html: string) => {
    const b = document.createElement("body");
    b.innerHTML = html;
    return b;
  };

  it("a replaced body is re-resolved and selections work in the new one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await start("select");
    await send({
      type: "comments.set",
      threads: [
        {
          id: "ex",
          anchor: anchorOf("quick brown", "The ", " fox jumps over"),
        },
      ],
    });
    expect(last("comment.positions")).toMatchObject({
      positions: [{ state: "exact" }],
    });
    document.documentElement.replaceChild(
      newBody("<p id=n>Entirely new words in a new body.</p>"),
      document.body,
    );
    await settle();
    expect(last("comment.positions")).toMatchObject({
      positions: [{ id: "ex", state: "orphan" }],
    });
    const t = document.getElementById("n")?.firstChild as Text;
    select(t, 9, t, 14);
    expect(button()).not.toBeNull();
    vi.useRealTimers();
  });

  it("comments start when the body arrives after the runtime", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    document.documentElement.removeChild(document.body);
    expect(document.body).toBeNull();
    await start("select");
    await send({
      type: "comments.set",
      threads: [
        {
          id: "ex",
          anchor: anchorOf("quick brown", "The ", " fox jumps over"),
        },
      ],
    });
    expect(msgs()).toEqual([]);
    document.documentElement.append(newBody(PAGE));
    await settle();
    expect(last("comment.positions")).toMatchObject({
      positions: [{ id: "ex", state: "exact" }],
    });
    vi.useRealTimers();
  });

  it("the overlay's own changes do not trigger a re-resolve", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await start("select");
    await send({
      type: "comments.set",
      threads: [
        {
          id: "ex",
          anchor: anchorOf("quick brown", "The ", " fox jumps over"),
        },
      ],
    });
    const n = () => msgs().filter((m) => m.type === "comment.positions").length;
    const before = n();
    select(textOf("a"), 4, textOf("a"), 9); // shows the button inside the overlay
    await settle();
    expect(n()).toBe(before);
    vi.useRealTimers();
  });
});

describe("HTML element pins", () => {
  it("requests pin mode for plain C in a writable HTML frame, leaving fields and modifiers alone", async () => {
    await start("select");
    await send({ type: "shell.protocol", protocol: 10 });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "c" }));
    await flush();
    expect(last("comment.pinMode")).toBeUndefined();
    await send({ type: "shell.protocol", protocol: 11 });
    const input = document.createElement("input");
    document.body.append(input);
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "c", bubbles: true }),
    );
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "c", ctrlKey: true }),
    );
    expect(last("comment.pinMode")).toBeUndefined();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "c" }));
    await flush();
    expect(last("comment.pinMode")).toBeDefined();
  });
  it("highlights an HTML quote even when an older shell sends it a pin number", async () => {
    await start("view");
    await send({ type: "shell.protocol", protocol: 11 });
    await send({
      type: "comments.set",
      threads: [{ id: "quoted", n: 3, anchor: anchorOf("quick brown") }],
    });
    expect(roots.at(-1)?.querySelector(".pin")).toBeFalsy();
    expect(
      highlights.get("oa-comment")?.ranges.map((r) => r.toString()),
    ).toEqual(["quick brown"]);
  });

  it("keeps a moved element solid, even when hidden, before falling back to its saved heading", () => {
    document.body.innerHTML =
      '<section id="report"><h2>Revenue</h2><p>Margin</p></section>';
    const el = document.querySelector("p");
    if (!el) throw new Error("Missing paragraph fixture");
    const pin = elementPin(el, 0.2, 0.4);
    if (!pin) throw new Error("Missing anchor");
    expect(pin.heading).toBe("Revenue");
    const anchor = { ...pin, version: 1 };
    el.before(document.createElement("p"));
    el.hidden = true;
    expect(resolveEarlierElement(anchor)).toEqual({
      target: el,
      fallback: false,
    });
    el.remove();
    expect(resolveEarlierElement(anchor)).toEqual({
      target: document.querySelector("h2"),
      fallback: true,
    });
    expect(resolveEarlierElement({ ...anchor, heading: undefined })).toEqual({
      target: document.querySelector("h2"),
      fallback: true,
    });
    document.querySelector("h2")?.remove();
    expect(resolveEarlierElement(anchor)).toBeUndefined();
  });

  it("keeps an ID anchor on the same element after a copy edit", () => {
    document.body.innerHTML = '<p id="sales">Updated figures</p>';
    const anchor = {
      kind: "element" as const,
      path: "#sales",
      label: "p: Old figures",
      version: 1,
      x: 0.5,
      y: 0.5,
    };
    expect(resolveEarlierElement(anchor)).toEqual({
      target: document.querySelector("p"),
      fallback: false,
    });
  });

  it("uses a unique bounded path for a heading in a deeply nested page", () => {
    document.body.innerHTML =
      "<div>".repeat(25) + "<h2>Deep heading</h2>" + "</div>".repeat(25);
    const heading = document.querySelector("h2");
    if (!heading) throw new Error("Missing heading fixture");
    const pin = elementPin(heading, 0.5, 0.5);
    expect(pin?.path).toBe("h2:nth-of-type(1)");
  });
  it("builds an anchor on click only after protocol 9 and measures the saved element", async () => {
    document.body.innerHTML =
      '<section id="report"><h2>First</h2><h2>Q4 revenue</h2></section>';
    const heading = document.querySelectorAll("h2")[1];
    if (!heading) throw new Error("Missing heading fixture");
    vi.spyOn(heading, "getBoundingClientRect").mockReturnValue(rect as DOMRect);
    await start("pin");
    const click = () =>
      heading.dispatchEvent(
        new MouseEvent("click", { bubbles: true, clientX: 35, clientY: 110 }),
      );
    await send({ type: "shell.protocol", protocol: 8 });
    click();
    await flush();
    expect(last("comment.pin")).toBeUndefined();
    await send({ type: "shell.protocol", protocol: 9 });
    heading.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    expect(roots.at(-1)?.querySelector('[style*="outline"]')).toBeTruthy();
    click();
    await flush();
    const pin = {
      kind: "element",
      path: "#report > h2:nth-of-type(2)",
      label: "heading: Q4 revenue",
      heading: "First",
      x: 0.25,
      y: 0.5,
    };
    expect(last("comment.pin")).toMatchObject({ pin, at: { x: 35, y: 110 } });
    const threads = [{ id: "p", n: 1, anchor: { ...pin, version: 1 } }];
    await send({ type: "comments.set", threads });
    expect(last("comment.positions")).toMatchObject({
      positions: [{ id: "p", x: 35, y: 110, top: 110 }],
    });
    heading.hidden = true;
    await send({ type: "comments.set", threads });
    expect(last("comment.positions")).toMatchObject({
      positions: [{ id: "p", top: null }],
    });
    expect(roots.at(-1)?.querySelector(".pin")).toBeNull();
  });
});

describe("pins", () => {
  beforeEach(() => {
    const meta = document.createElement("meta");
    meta.name = "oa-format";
    meta.content = "image";
    document.head.append(meta);
    document.body.innerHTML = '<div class="oa-image"><img alt="x"></div>';
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      top: 10,
      left: 20,
      right: 220,
      bottom: 110,
      width: 200,
      height: 100,
    } as DOMRect);
  });

  it("a click in pin mode sends normalized coordinates", async () => {
    await start("pin");
    document.querySelector("img")?.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        clientX: 120,
        clientY: 60,
      }),
    );
    await flush();
    expect(last("comment.pin")).toMatchObject({ pin: { x: 0.5, y: 0.5 } });
  });

  it("a pin click also says where it landed, so the box can open beside it (#2019, #2408)", async () => {
    await start("pin");
    await send({ type: "shell.protocol", protocol: 6 });
    document.querySelector("img")?.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        clientX: 120,
        clientY: 60,
      }),
    );
    await flush();
    expect(last("comment.pin")).toMatchObject({ at: { x: 120, y: 60 } });
  });

  it("the runtime's copy of the announce protocol matches the shared one (#2408)", async () => {
    const { SHELL_ANNOUNCES } = await import("../src/comments.js");
    const { PROTOCOL_SHELL_ANNOUNCES } = await import("@oa/shared");
    expect(SHELL_ANNOUNCES).toBe(PROTOCOL_SHELL_ANNOUNCES);
  });

  describe("an older shell (#2408)", () => {
    // What a tab opened before the deploy still runs: strict, so a key it
    // does not know refuses the whole message.
    const oldShell = {
      safeParse: (m: unknown) => ({
        success: Object.keys(m as object).every((k) =>
          ["oa", "nonce", "type", "pin"].includes(k),
        ),
      }),
    };
    const click = () =>
      document.querySelector("img")?.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          clientX: 120,
          clientY: 60,
        }),
      );

    it("never gets a field it would refuse: no `at` until the shell announces itself", async () => {
      await start("pin");
      click();
      await flush();
      const m = last("comment.pin");
      expect(m).toBeDefined();
      expect(m).not.toHaveProperty("at");
      expect(oldShell.safeParse(m).success).toBe(true);
    });

    it("a shell that announces a protocol below 6 gets none either", async () => {
      await start("pin");
      await send({ type: "shell.protocol", protocol: 5 });
      click();
      await flush();
      expect(last("comment.pin")).not.toHaveProperty("at");
    });

    it("comment.positions gets no `ghost` until the shell announces itself (#2408)", async () => {
      // What an old shell accepts: positions only.
      const oldPositions = (m: unknown) =>
        Object.keys(m as object).every((k) =>
          ["oa", "nonce", "type", "positions"].includes(k),
        );
      await start("pin");
      await send({
        type: "comments.set",
        threads: [],
        ghost: { x: 0.5, y: 0.5 },
      });
      const before = last("comment.positions");
      expect(before).toBeDefined();
      expect(before).not.toHaveProperty("ghost");
      expect(oldPositions(before)).toBe(true);
      // Once the shell says it knows the field, it is sent (and an old one would drop it).
      await send({ type: "shell.protocol", protocol: 6 });
      await send({
        type: "comments.set",
        threads: [],
        ghost: { x: 0.5, y: 0.5 },
      });
      const after = last("comment.positions");
      expect(after).toMatchObject({ ghost: { x: 120, y: 60 } });
      expect(oldPositions(after)).toBe(false);
    });

    it("the same old shell would drop the message once `at` is on it", async () => {
      await start("pin");
      await send({ type: "shell.protocol", protocol: 6 });
      click();
      await flush();
      expect(oldShell.safeParse(last("comment.pin")).success).toBe(false);
    });
  });

  it("reports where the new-pin flag is, and again when the page scrolls (#2386)", async () => {
    await start("pin");
    await send({ type: "shell.protocol", protocol: 6 });
    await send({
      type: "comments.set",
      threads: [],
      ghost: { x: 0.5, y: 0.5 },
    });
    expect(last("comment.positions")).toMatchObject({
      ghost: { x: 120, y: 60 },
    });
    // The image moves up 50px under the frame.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      top: -40,
      left: 20,
      right: 220,
      bottom: 60,
      width: 200,
      height: 100,
    } as DOMRect);
    window.dispatchEvent(new Event("scroll"));
    frames();
    await flush();
    expect(last("comment.positions")).toMatchObject({
      ghost: { x: 120, y: 10 },
    });
  });

  it("says nothing about a flag when none is placed (#2386)", async () => {
    await start("pin");
    await send({ type: "comments.set", threads: [] });
    expect(last("comment.positions")).not.toHaveProperty("ghost");
  });

  describe("asks (#2426)", () => {
    const pinThread = (extra: object = {}) => ({
      id: "p1",
      n: 1,
      anchor: {
        kind: "pin" as const,
        version: 1,
        x: 0.5,
        y: 0.25,
        contentHash: "h",
      },
      ...extra,
    });
    const pin = () => roots.at(-1)?.querySelector<HTMLElement>(".pin") ?? null;

    it("an ask pin is named Ask, and a plain pin is not", async () => {
      await start("select");
      await send({
        type: "comments.set",
        threads: [pinThread({ ask: true })],
      });
      expect(pin()?.classList.contains("ask")).toBe(true);
      expect(pin()?.tagName).toBe("BUTTON");
      expect(pin()?.getAttribute("aria-label")).toContain("Ask");
      await send({ type: "comments.set", threads: [pinThread()] });
      expect(pin()?.classList.contains("ask")).toBe(false);
      expect(pin()?.getAttribute("aria-label")).toBeNull();
    });

    it("an ask pin keeps its face, is ringed amber and named by its chip (#3128)", async () => {
      await start("select");
      const badge = {
        icon: '<circle cx="3" cy="3" r="2"/>',
        color: "#5f6670",
        dashed: true,
        label: "Comment by Claude Code",
      };
      await send({
        type: "comments.set",
        threads: [pinThread({ ask: true, badge })],
      });
      const p = pin();
      // Both looks are asked for: the face it carries, and the ask on top.
      expect(p?.classList.contains("ask")).toBe(true);
      expect(p?.classList.contains("face")).toBe(true);
      const css = roots.at(-1)?.querySelector("style")?.textContent ?? "";
      const rule = (sel: string) => {
        const re = new RegExp(`${sel.replace(/\./g, "\\.")}\\{([^}]*)\\}`);
        return re.exec(css)?.[1] ?? "";
      };
      // The face keeps its own colour (--face), and no ask rule repaints the
      // pin: the ring is the amber, outside the white ring.
      expect(p?.style.getPropertyValue("--face")).toBe("#5f6670");
      expect(rule(".pin.face")).toContain("background:var(--face,#1f5fbf)");
      expect(rule(".pin.ask")).not.toContain("background");
      expect(rule(".pin.ask")).toContain("0 0 0 4px #e0a000");
      // A dashed face brings its own ring; the amber still shows outside it.
      expect(rule(".pin.ask.face.dashed")).toContain("0 0 0 4px #e0a000");
      expect(rule(".dark .pin.ask")).not.toContain("background");
      expect(rule(".dark .pin.ask")).toContain("0 0 0 4px #f2b51d");
      expect(rule(".dark .pin.ask.face.dashed")).toContain("0 0 0 4px #f2b51d");
      // The dashed robot's grey ink, on its own white bubble, is still readable.
      expect(rule(".pin.face.dashed")).toContain("background:#fff");
      expect(rule(".pin.face.dashed svg")).toContain("stroke:#5f6670");
      expect(rule(".pin.ask svg")).toBe("");
      // A colour alone is not the signal: the chip the quote's ask uses names
      // it, past the bubble so the initials or the number stay visible.
      const chip =
        roots.at(-1)?.querySelector<HTMLElement>(".askchip.at-pin") ?? null;
      expect(chip?.tagName).toBe("BUTTON");
      expect(chip?.textContent).toBe("Ask");
      expect(chip?.getAttribute("aria-label")).toBe("Ask");
      expect(rule(".askchip")).toContain("font:700 10.5px/14px");
      expect(rule(".askchip.at-pin")).toContain("margin-top:-48px");
      expect(chip?.classList.contains("flip-y")).toBe(false);
      expect(chip?.style.left).toBe(p?.style.left);
      expect(chip?.style.top).toBe(p?.style.top);
      chip?.click();
      await flush();
      expect(last("comment.open")).toMatchObject({ id: "p1" });

      // Near the top the bubble hangs below its point, and the chip does too.
      await send({
        type: "comments.set",
        threads: [
          pinThread({
            ask: true,
            badge,
            anchor: {
              kind: "pin",
              version: 1,
              x: 0.5,
              y: 0.05,
              contentHash: "h",
            },
          }),
        ],
      });
      const flipped = pin();
      expect(flipped?.classList.contains("flip-y")).toBe(true);
      const below =
        roots.at(-1)?.querySelector<HTMLElement>(".askchip.at-pin") ?? null;
      expect(below?.classList.contains("flip-y")).toBe(true);
      expect(rule(".askchip.at-pin.flip-y")).toContain("margin-top:34px");
    });

    it("clicking an ask pin opens its thread: comment.open carries the id only (#3048)", async () => {
      await start("select");
      await send({ type: "shell.protocol", protocol: 7 });
      await send({
        type: "comments.set",
        threads: [pinThread({ ask: true })],
      });
      pin()?.click();
      await flush();
      const m = last("comment.open");
      expect(m).toMatchObject({ id: "p1" });
      expect(m).not.toHaveProperty("rect");
    });

    it("a non-ask pin opens the same way", async () => {
      await start("select");
      await send({ type: "shell.protocol", protocol: 7 });
      await send({ type: "comments.set", threads: [pinThread()] });
      pin()?.click();
      await flush();
      expect(last("comment.open")).not.toHaveProperty("rect");
    });
  });

  describe("badges (#2019)", () => {
    const base = (extra: object) => ({
      id: "p1",
      n: 1,
      anchor: {
        kind: "pin" as const,
        version: 1,
        x: 0.5,
        y: 0.25,
        contentHash: "h",
      },
      ...extra,
    });
    const pin = () => roots.at(-1)?.querySelector<HTMLElement>(".pin") ?? null;

    it("a pin with initials is a named button showing them", async () => {
      await start("select");
      await send({
        type: "comments.set",
        threads: [
          base({ badge: { initials: "AL", label: "Comment by Ada L" } }),
        ],
      });
      const p = pin();
      expect(p?.tagName).toBe("BUTTON");
      expect(p?.getAttribute("aria-label")).toBe("Comment by Ada L");
      expect(p?.textContent).toBe("AL");
      p?.click();
      await flush();
      expect(last("comment.open")).toMatchObject({ id: "p1" });
    });

    it("an agent's face is rebuilt from allowed shapes only", async () => {
      await start("select");
      await send({
        type: "comments.set",
        threads: [
          base({
            badge: {
              icon: '<path d="M1 1h4" onclick="x()"/><script>alert(1)</script><circle cx="3" cy="3" r="2" style="x"/><g><image href="https://e.test/a.png"/><rect x="1" y="1" width="2" height="2"/></g>',
              color: "#2456c4",
              label: "Comment by Claude Code",
            },
          }),
        ],
      });
      const p = pin();
      expect(p?.classList.contains("face")).toBe(true);
      expect(p?.style.getPropertyValue("--face")).toBe("#2456c4");
      const svg = p?.querySelector("svg");
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      expect(
        Array.from(svg?.querySelectorAll("*") ?? []).map((n) => n.localName),
      ).toEqual(["path", "circle", "g", "rect"]);
      expect(svg?.querySelector("path")?.getAttribute("onclick")).toBeNull();
      expect(svg?.querySelector("circle")?.getAttribute("style")).toBeNull();
      expect(p?.querySelector("script, image")).toBeNull();
    });

    it("copies only SVG-namespace shapes (#2388)", async () => {
      await start("select");
      await send({
        type: "comments.set",
        threads: [
          base({
            badge: {
              icon: '<path xmlns="urn:evil" d="M1 1h4"/><circle cx="3" cy="3" r="2"/>',
              color: "#2456c4",
            },
          }),
        ],
      });
      const names = Array.from(
        pin()?.querySelectorAll("svg *") ?? [],
        (n) => n.localName,
      );
      expect(names).toEqual(["circle"]);
    });

    it("the same icon is parsed once, however often the pins are measured (#2388)", async () => {
      const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
      await start("select");
      const badge = {
        icon: '<circle cx="3" cy="3" r="2"/><rect x="1" y="1" width="2" height="2"/>',
        color: "#123456",
      };
      const before = parse.mock.calls.length;
      for (let i = 0; i < 3; i++)
        await send({
          type: "comments.set",
          threads: [base({ badge }), { ...base({ badge }), id: "p2", n: 2 }],
        });
      expect(parse.mock.calls.length - before).toBe(1);
      expect(pin()?.querySelector("svg circle")).not.toBeNull();
    });

    it("ignores a badge when the page is not an image or a pdf (#2388)", async () => {
      document.head
        .querySelector<HTMLMetaElement>('meta[name="oa-format"]')
        ?.setAttribute("content", "html");
      await start("select");
      await send({
        type: "comments.set",
        threads: [
          base({ badge: { initials: "AL", label: "Comment by Ada L" } }),
        ],
      });
      // No badge or button is ever built outside image and pdf.
      expect(
        roots.at(-1)?.querySelector(".initials, .face, button") ?? null,
      ).toBeNull();
    });

    it("an agent with no face is the dashed robot mark, not initials", async () => {
      await start("select");
      await send({
        type: "comments.set",
        threads: [
          base({
            badge: {
              icon: '<path d="M12 8V4"/><rect x="4" y="8" width="16" height="12" rx="2"/>',
              color: "#5f6670",
              dashed: true,
              label: "Comment by Claude Code",
            },
          }),
        ],
      });
      const p = pin();
      expect(p?.classList.contains("dashed")).toBe(true);
      expect(p?.querySelector("svg")).not.toBeNull();
      expect(p?.textContent).toBe("");
    });

    it("a resolved pin is hidden, and faded while it is the open thread", async () => {
      await start("select");
      const badge = { initials: "AL", label: "Comment by Ada L" };
      await send({
        type: "comments.set",
        threads: [base({ badge, resolved: true })],
      });
      expect(pin()).toBeNull();
      await send({
        type: "comments.set",
        threads: [base({ badge, resolved: true, active: true })],
      });
      expect(pin()?.classList.contains("resolved")).toBe(true);
    });

    it("the pin being placed shows the author's initials, dashed, and is not a button", async () => {
      await start("pin");
      await send({
        type: "comments.set",
        threads: [],
        ghost: { x: 0.5, y: 0.5, badge: { initials: "AL" } },
      });
      const g = roots.at(-1)?.querySelector<HTMLElement>(".pin.ghost");
      expect(g?.tagName).toBe("DIV");
      expect(g?.textContent).toBe("AL");
    });

    it("keyboard focus stays on a pin through a re-measure", async () => {
      await start("select");
      const t = [
        base({ badge: { initials: "AL", label: "Comment by Ada L" } }),
      ];
      await send({ type: "comments.set", threads: t });
      pin()?.focus();
      expect(roots.at(-1)?.activeElement).toBe(pin());
      await send({ type: "comments.set", threads: t });
      expect(roots.at(-1)?.activeElement).toBe(pin());
      expect(roots.at(-1)?.activeElement?.getAttribute("aria-label")).toBe(
        "Comment by Ada L",
      );
    });
  });

  it("Esc in pin mode tells the shell, with no data; in other modes it does not", async () => {
    await start("pin");
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flush();
    expect(last("comment.escape")).toMatchObject({
      oa: 1,
      type: "comment.escape",
    });
    await send({ type: "comments.mode", mode: "select" });
    const before = msgs().filter((m) => m.type === "comment.escape").length;
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flush();
    expect(msgs().filter((m) => m.type === "comment.escape")).toHaveLength(
      before,
    );
  });

  it("leaves Esc to the page when an IME, a field or a modal owns it (#1698)", async () => {
    await start("pin");
    const count = () =>
      msgs().filter((m) => m.type === "comment.escape").length;
    const before = count();
    // A composing key.
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        isComposing: true,
      }),
    );
    // A text field.
    const field = document.createElement("textarea");
    document.body.append(field);
    field.focus();
    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    // A plain element inside an open modal dialog.
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    const inside = document.createElement("button");
    modal.append(inside);
    document.body.append(modal);
    inside.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flush();
    expect(count()).toBe(before);
    // Outside all three, pin mode's Esc still reaches the shell.
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flush();
    expect(count()).toBe(before + 1);
    field.remove();
    modal.remove();
  });

  it("does nothing in select mode, and pins are drawn in the overlay with their number", async () => {
    await start("select");
    document
      .querySelector("img")
      ?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, clientX: 120, clientY: 60 }),
      );
    await flush();
    expect(last("comment.pin")).toBeUndefined();
    await send({
      type: "comments.set",
      threads: [
        {
          id: "p1",
          n: 3,
          anchor: {
            kind: "pin",
            version: 1,
            x: 0.5,
            y: 0.25,
            contentHash: "h",
          },
        },
      ],
    });
    expect(last("comment.positions")).toMatchObject({
      positions: [{ id: "p1", state: "pin", top: 35 }],
    });
    expect(roots.at(-1)?.querySelector(".pin")?.textContent).toBe("3");
    roots.at(-1)?.querySelector<HTMLElement>(".pin")?.click();
    await flush();
    expect(last("comment.open")).toMatchObject({ id: "p1" });
  });

  it("marks a pin whose page changed, so the marker itself says what the card says (#1657)", async () => {
    await start("select");
    const pin = (changed: boolean) => ({
      id: "p1",
      n: 1,
      ...(changed ? { changed: true } : {}),
      anchor: {
        kind: "pin" as const,
        version: 1,
        x: 0.5,
        y: 0.25,
        contentHash: "h",
      },
    });
    await send({ type: "comments.set", threads: [pin(false)] });
    const plain = roots.at(-1)?.querySelector<HTMLElement>(".pin");
    expect(plain?.className).toBe("pin");
    expect(plain?.title).toBe("");
    await send({ type: "comments.set", threads: [pin(true)] });
    const marked = roots.at(-1)?.querySelector<HTMLElement>(".pin.changed");
    expect(marked).not.toBeNull();
    expect(marked?.title).toBe("Changed since this was placed.");
    // It is still the same pin: numbered, and a click still opens it.
    expect(marked?.textContent).toBe("1");
    marked?.click();
    await flush();
    expect(last("comment.open")).toMatchObject({ id: "p1" });
  });

  describe("the bubble (#682)", () => {
    const css = () => roots.at(-1)?.querySelector("style")?.textContent ?? "";
    const rule = (sel: string) => {
      const m = new RegExp(`${sel.replace(/\./g, "\\.")}\\{([^}]*)\\}`).exec(
        css(),
      );
      return m?.[1] ?? "";
    };
    const pinAt = async (extra: object = {}) => {
      await start("select");
      await send({
        type: "comments.set",
        threads: [
          {
            id: "p1",
            n: 7,
            ...extra,
            anchor: {
              kind: "pin",
              version: 1,
              x: 0.5,
              y: 0.25,
              contentHash: "h",
            },
          },
        ],
      });
      return roots.at(-1)?.querySelector<HTMLElement>(".pin") as HTMLElement;
    };

    it("its tail point is the anchor: left/top are x,y and the margin lifts the bubble by its own height", async () => {
      const pin = await pinAt();
      // The stored point, as before (the image box is 240x140 at 0,0 here).
      expect(pin.style.left).toBe("120px");
      expect(pin.style.top).toBe("35px");
      const r = rule(".pin");
      expect(r).toContain("width:30px");
      expect(r).toContain("height:30px");
      // Bottom-left corner on the point: nothing moves it sideways, and the
      // top margin is exactly minus the height.
      expect(r).toContain("margin:-30px 0 0 0");
      expect(r).toContain("border-radius:15px 15px 15px 3px");
    });

    it("near the top or right edge it flips, and the sharp corner stays exactly on x,y", async () => {
      // The image box is 200x100 at 20,10 in this DOM; make the page 230px wide.
      Object.defineProperty(document.documentElement, "clientWidth", {
        configurable: true,
        value: 230,
      });
      const cases = [
        // [x, y (fractions), classes, the sharp corner: 0 tl, 1 tr, 2 br, 3 bl]
        [0.3, 0.5, "pin", 3],
        [0.3, 0.1, "pin flip-y", 0],
        [0.95, 0.5, "pin flip-x", 2],
        [0.95, 0.1, "pin flip-y flip-x", 1],
      ] as const;
      for (const [fx, fy, cls, corner] of cases) {
        await start("select");
        await send({
          type: "comments.set",
          threads: [
            {
              id: "p1",
              n: 1,
              anchor: {
                kind: "pin",
                version: 1,
                x: fx,
                y: fy,
                contentHash: "h",
              },
            },
          ],
        });
        const pin = roots.at(-1)?.querySelector<HTMLElement>(".pin");
        expect(pin?.className).toBe(cls);
        // The both-edges rule is written .flip-x.flip-y.
        const sel = (cls.includes("flip-y flip-x") ? "pin flip-x flip-y" : cls)
          .split(" ")
          .join(".");
        const r = rule(`.${sel}`);
        const margin = /margin:([^;]*)/.exec(r)?.[1]?.split(/\s+/) ?? [];
        const [mt, , , ml] = (
          margin.length === 1 ? Array(4).fill(margin[0]) : margin
        ).map((v) => Number.parseFloat(v));
        const radii = /border-radius:([^;]*)/.exec(r)?.[1]?.split(/\s+/) ?? [];
        expect(radii.findIndex((v) => v === "3px")).toBe(corner);
        const left = Number.parseFloat(pin?.style.left ?? "");
        const top = Number.parseFloat(pin?.style.top ?? "");
        // The corner's offset in the 30px box: tl 0,0; tr 30,0; br 30,30; bl 0,30.
        const cx = corner === 1 || corner === 2 ? 30 : 0;
        const cy = corner === 2 || corner === 3 ? 30 : 0;
        expect(left + (ml ?? 0) + cx).toBeCloseTo(20 + fx * 200, 5);
        expect(top + (mt ?? 0) + cy).toBeCloseTo(10 + fy * 100, 5);
      }
      Reflect.deleteProperty(document.documentElement, "clientWidth");
    });

    it("the open pin stacks above the others, and open+changed keeps both marks visible", async () => {
      await pinAt({ active: true, changed: true });
      expect(rule(".pin.on")).toContain("z-index:1");
      expect(rule(".pin")).not.toContain("z-index");
      // The amber ring ends at 4.5px; the dashed outline starts past it.
      const ring = Number.parseFloat(
        /0 0 0 4\.5px #e0a000/.test(rule(".pin.on")) ? "4.5" : "0",
      );
      const offset = Number.parseFloat(
        /outline-offset:([\d.]+)px/.exec(rule(".pin.changed.on"))?.[1] ?? "0",
      );
      expect(ring).toBe(4.5);
      expect(offset).toBeGreaterThan(ring);
      const pin = roots.at(-1)?.querySelector<HTMLElement>(".pin");
      expect(pin?.className).toBe("pin on changed");
    });

    it("carries the pin number, never a name or initial", async () => {
      const pin = await pinAt();
      expect(pin.textContent).toBe("7");
    });

    it("has a white ring and a soft shadow; open adds a 2.5px amber ring", async () => {
      const pin = await pinAt({ active: true });
      expect(pin.className).toBe("pin on");
      expect(rule(".pin")).toContain("0 0 0 2px #fff");
      expect(rule(".pin")).toContain("rgba(0,0,0,.3)");
      expect(rule(".pin.on")).toContain("0 0 0 2px #fff,0 0 0 4.5px #e0a000");
    });

    it("placing is a translucent accent bubble; changed is a dashed outline", async () => {
      const pin = await pinAt({ changed: true });
      expect(pin.className).toBe("pin changed");
      expect(rule(".pin.ghost")).toContain("background:#1f5fbf55");
      expect(rule(".pin.ghost")).toContain("dashed");
      expect(rule(".pin.changed")).toContain("outline:2px dashed #8a5a00");
    });
  });

  it("draws a dimmed, unnumbered ghost pin for the one being composed, and clears it", async () => {
    await start("select");
    await send({
      type: "comments.set",
      threads: [],
      ghost: { x: 0.5, y: 0.25 },
    });
    const g = roots.at(-1)?.querySelector<HTMLElement>(".pin.ghost");
    expect(g).not.toBeNull();
    expect(g?.textContent).toBe("");
    expect(g?.style.left).toBe("120px");
    expect(g?.style.top).toBe("35px");
    await send({ type: "comments.set", threads: [] });
    expect(roots.at(-1)?.querySelector(".pin")).toBeNull();
  });
});

describe("the page is left alone", () => {
  it("adds no node to the page outside one overlay host", async () => {
    const snap = () => [document.head.outerHTML, document.body.outerHTML];
    const before = snap();
    const htmlKids = Array.from(document.documentElement.childNodes);
    await start("select");
    await send({
      type: "comments.set",
      threads: [
        {
          id: "ex",
          anchor: anchorOf("quick brown", "The ", " fox jumps over"),
        },
        {
          id: "co",
          anchor: anchorOf(
            "totally gone words",
            "Second paragraph",
            " of text",
          ),
        },
      ],
    });
    select(textOf("a"), 4, textOf("a"), 9);
    expect(button()).not.toBeNull();
    // Nothing in the page changed: the highlight rules live in an adopted
    // sheet, and a page's CSP (style-src 'self') would block an inline style.
    expect(snap()).toEqual(before);
    const added = Array.from(document.documentElement.childNodes).filter(
      (n) => !htmlKids.includes(n),
    );
    expect(added).toHaveLength(1);
    expect((added[0] as Element).tagName).toBe("DIV");
    expect((added[0] as Element).childNodes).toHaveLength(0); // everything is in the shadow root
    ctl.abort();
    expect(Array.from(document.documentElement.childNodes)).toEqual(htmlKids);
  });
});

describe("what the frame sends", () => {
  it("only carries anchors, ids, states, positions and pin coordinates", async () => {
    await start("select");
    await send({
      type: "comments.set",
      threads: [
        {
          id: "ex",
          anchor: anchorOf("quick brown", "The ", " fox jumps over"),
        },
      ],
    });
    select(textOf("a"), 4, textOf("a"), 9);
    button()?.click();
    await flush();
    document.body.dispatchEvent(
      new MouseEvent("click", { bubbles: true, clientX: 30, clientY: 110 }),
    );
    await flush();
    const allowed: Record<string, string[]> = {
      "comment.select": ["anchor", "oa", "type"],
      "comment.positions": ["oa", "positions", "type"],
      "comment.open": ["id", "oa", "type"],
      "comment.pin": ["oa", "pin", "type"],
      "comment.escape": ["oa", "type"],
      "comment.away": ["oa", "type"],
    };
    const seen = msgs();
    expect(seen.map((m) => m.type).sort()).toEqual([
      "comment.open",
      "comment.positions",
      "comment.select",
    ]);
    for (const m of seen) {
      expect(Object.keys(m).sort()).toEqual(allowed[m.type]);
      expect(parseArtifactMessage(m)).not.toBeNull();
    }
    const pos = last("comment.positions") as Extract<
      ArtifactToShell,
      { type: "comment.positions" }
    >;
    for (const p of pos.positions)
      expect(Object.keys(p).sort()).toEqual(["id", "state", "top"]);
  });
});

describe("a selection spanning several elements (#1708)", () => {
  const cases: {
    name: string;
    html: string;
    from: [string, number];
    to: [string, number];
    exact: string;
    first: string;
    last: string;
  }[] = [
    {
      name: "two list items",
      html: "<ul><li id=x>First item</li><li id=y>Second item</li></ul>",
      from: ["x", 6],
      to: ["y", 6],
      exact: "item Second",
      first: "item",
      last: "Second",
    },
    {
      name: "two paragraphs",
      html: "<p id=x>Alpha beta</p><p id=y>Gamma delta</p>",
      from: ["x", 6],
      to: ["y", 5],
      exact: "beta Gamma",
      first: "beta",
      last: "Gamma",
    },
    {
      name: "two table cells",
      html: "<table><tr><td id=x>Left cell</td><td id=y>Right cell</td></tr></table>",
      from: ["x", 5],
      to: ["y", 5],
      exact: "cell Right",
      first: "cell",
      last: "Right",
    },
    {
      name: "a span inside one item that ends in the next item",
      html: "<ul><li><span id=x>First <b>item</b></span></li><li id=y>Second item</li></ul>",
      from: ["x", 3],
      to: ["y", 6],
      exact: "st item Second",
      first: "st ",
      last: "Second",
    },
    {
      name: "two ordered list items (#1721)",
      html: "<ol><li id=x>First step</li><li id=y>Second step</li></ol>",
      from: ["x", 6],
      to: ["y", 6],
      exact: "step Second",
      first: "step",
      last: "Second",
    },
    {
      name: "out of a nested list into the next outer item (#1721)",
      html: "<ul><li>Parent<ul><li id=x>Child one</li><li id=y>Child two</li></ul></li><li id=z>Next item</li></ul>",
      from: ["y", 6],
      to: ["z", 4],
      exact: "two Next",
      first: "two",
      last: "Next",
    },
  ];
  for (const c of cases) {
    it(`shows the button, saves one anchor and re-highlights both sides: ${c.name}`, async () => {
      document.body.innerHTML = c.html;
      const text = (id: string) => {
        const el = document.getElementById(id) as Element;
        const w = document.createTreeWalker(el, 4);
        return w.nextNode() as Text;
      };
      await start("select");
      select(text(c.from[0]), c.from[1], text(c.to[0]), c.to[1]);
      expect(button()).not.toBeNull();
      button()?.click();
      await flush();
      const m = last("comment.select") as unknown as {
        anchor: { exact: string; prefix: string; suffix: string };
      };
      expect(m.anchor.exact).toBe(c.exact);

      // A fresh frame state: the anchor resolves exactly and paints the whole range.
      await send({
        type: "comments.set",
        threads: [
          { id: "t1", anchor: { ...m.anchor, kind: "text", version: 1 } },
        ],
      });
      expect(last("comment.positions")).toMatchObject({
        positions: [{ id: "t1", state: "exact" }],
      });
      const ranges = highlights.get("oa-comment")?.ranges ?? [];
      expect(ranges).toHaveLength(1);
      const r = ranges[0];
      expect(r.startContainer).toBe(text(c.from[0]));
      expect(r.endContainer).toBe(text(c.to[0]));
      expect(r.toString().startsWith(c.first)).toBe(true);
      expect(r.toString().endsWith(c.last)).toBe(true);
    });
  }
});

describe("asks on quotes (#2426)", () => {
  const ask = { id: "t1", anchor: anchorOf("quick"), ask: true };

  it("an unanswered ask's quote is painted apart from a normal one, with an Ask button", async () => {
    await start("select");
    await send({
      type: "comments.set",
      threads: [ask, { id: "t2", anchor: anchorOf("lazy") }],
    });
    expect(
      highlights.get("oa-comment-ask")?.ranges.map((r) => r.toString()),
    ).toEqual(["quick"]);
    expect(
      highlights.get("oa-comment")?.ranges.map((r) => r.toString()),
    ).toEqual(["lazy"]);
    const chips = roots.at(-1)?.querySelectorAll<HTMLButtonElement>(".askchip");
    expect(chips).toHaveLength(1);
    expect(chips?.[0].getAttribute("aria-label")).toContain("Ask");
  });

  it("the Ask chip opens the thread by id, with no box (#3048)", async () => {
    await start("select");
    await send({ type: "shell.protocol", protocol: 7 });
    await send({ type: "comments.set", threads: [ask] });
    roots.at(-1)?.querySelector<HTMLButtonElement>(".askchip")?.click();
    await flush();
    expect(last("comment.open")).toMatchObject({ id: "t1" });
    expect(last("comment.open")).not.toHaveProperty("rect");
  });

  it("a resolved ask is not marked", async () => {
    await start("select");
    await send({
      type: "comments.set",
      threads: [{ ...ask, resolved: true }],
    });
    expect(roots.at(-1)?.querySelector(".askchip") ?? null).toBeNull();
  });
});
