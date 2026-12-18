import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAskSlots } from "../src/askSlots.js";

type Msg = { type: string; [k: string]: unknown };
let listeners: ((m: Msg) => void)[];
let sent: Msg[];
let proto: number;
let raf: FrameRequestCallback[];
let ctl: AbortController;

const bridge = () => ({
  on: (l: (m: never) => void) => {
    listeners.push(l as (m: Msg) => void);
    return () => {};
  },
  send: (m: Msg) => void sent.push(m),
  shellProtocol: () => proto,
});
const frames = () => {
  const q = raf;
  raf = [];
  for (const cb of q) cb(0);
};
const slotsMsgs = () => sent.filter((m) => m.type === "ask.slots");
const lastSlots = () =>
  slotsMsgs().at(-1)?.slots as { key: string; rect: Record<string, number> }[];
const fromShell = (m: Msg) => {
  for (const l of listeners) l(m);
};
const slot = (key: string) => {
  const d = document.createElement("div");
  d.setAttribute("data-oa-ask", key);
  document.body.append(d);
  return d;
};
const start = () => createAskSlots(bridge() as never, ctl.signal);

beforeEach(() => {
  listeners = [];
  sent = [];
  proto = 8;
  raf = [];
  ctl = new AbortController();
  document.body.innerHTML = "";
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    raf.push(cb);
    return raf.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
});
afterEach(() => {
  ctl.abort();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ask slots in the frame", () => {
  it("holds early protocol and size messages until the body is complete (#5013)", () => {
    const state = vi
      .spyOn(document, "readyState", "get")
      .mockReturnValue("loading");
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    start();
    fromShell({ type: "shell.protocol", protocol: 8 });
    fromShell({ type: "ask.slotSize", key: "late", h: 123 });
    const el = slot("late");
    frames();
    expect(observe).not.toHaveBeenCalled();
    expect(slotsMsgs()).toEqual([]);
    state.mockReturnValue("interactive");
    document.dispatchEvent(new Event("DOMContentLoaded"));
    frames();
    expect(el.style.height).toBe("123px");
    expect(lastSlots()).toMatchObject([{ key: "late" }]);
  });

  it("skips unrelated changes but discovers the first nested slot and later live links (#5013)", async () => {
    proto = 13;
    start();
    frames();
    const link = document.createElement("a");
    link.href = "#other";
    document.body.append(link);
    link.className = "selected";
    link.style.color = "red";
    link.textContent = "Next";
    await Promise.resolve();
    expect(raf).toHaveLength(0);

    const group = document.createElement("div");
    group.innerHTML = '<div data-oa-ask="late"></div>';
    document.body.append(group);
    await Promise.resolve();
    frames();
    expect(lastSlots()).toMatchObject([{ key: "late" }]);
    link.className = "expanded";
    await Promise.resolve();
    expect(raf).toHaveLength(1);
    frames();
    group.remove();
    await Promise.resolve();
    frames();
    expect(lastSlots()).toEqual([]);

    link.className = "unrelated";
    await Promise.resolve();
    expect(raf).toHaveLength(0);
    link.href = "#oa-ask-later";
    await Promise.resolve();
    frames();
    expect(lastSlots()).toMatchObject([{ kind: "reference", key: "later" }]);
  });

  it("does not start watching after disposal during parse (#5013)", () => {
    vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    start().dispose();
    document.dispatchEvent(new Event("DOMContentLoaded"));
    frames();
    expect(observe).not.toHaveBeenCalled();
    expect(slotsMsgs()).toEqual([]);
  });

  it("reports each [data-oa-ask] element by key, on the next frame", () => {
    slot("launch-day");
    slot("other-1");
    start();
    expect(slotsMsgs()).toHaveLength(0);
    frames();
    expect(lastSlots().map((s) => s.key)).toEqual(["launch-day", "other-1"]);
    expect(lastSlots()[0]?.rect).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });

  it("drops keys that do not match [a-z0-9-]{1,64}, and repeats", () => {
    for (const k of ["Bad", "has space", "a_b", "", "x".repeat(65), "ok", "ok"])
      slot(k);
    start();
    frames();
    expect(lastSlots().map((s) => s.key)).toEqual(["ok"]);
  });

  it("reports at most 20 slots", () => {
    for (let i = 0; i < 25; i++) slot(`s${i}`);
    start();
    frames();
    expect(lastSlots()).toHaveLength(20);
    expect(lastSlots().at(-1)?.key).toBe("s19");
  });

  it("clamps the rect to the contract's range", () => {
    const el = slot("far");
    el.getBoundingClientRect = () =>
      ({ left: 1e9, top: -1e9, width: 1e9, height: Number.NaN }) as DOMRect;
    start();
    frames();
    expect(lastSlots()[0]?.rect).toEqual({
      x: 100_000,
      y: -100_000,
      width: 100_000,
      height: 0,
    });
  });

  it("sends nothing to a shell older than protocol 8, until it announces 8", () => {
    proto = 7;
    slot("a");
    start();
    frames();
    expect(slotsMsgs()).toHaveLength(0);
    proto = 8;
    fromShell({ type: "shell.protocol", protocol: 8 });
    frames();
    expect(slotsMsgs()).toHaveLength(1);
  });

  it("discovers new slots on resize and measures them immediately on scroll", () => {
    start();
    frames();
    expect(slotsMsgs()).toHaveLength(0);
    const el = slot("late");
    el.getBoundingClientRect = () =>
      ({ left: 5, top: 6, width: 7, height: 8 }) as DOMRect;
    dispatchEvent(new Event("resize"));
    frames();
    expect(slotsMsgs()).toHaveLength(1);
    el.getBoundingClientRect = () =>
      ({ left: 3, top: -4, width: 7, height: 8 }) as DOMRect;
    el.dispatchEvent(new Event("scroll"));
    expect(lastSlots()[0]?.rect).toEqual({ x: 3, y: -4, width: 7, height: 8 });
    dispatchEvent(new Event("resize"));
    frames();
    expect(slotsMsgs()).toHaveLength(2);
  });

  it("drops detached slots during scroll before the next discovery frame", () => {
    const el = slot("gone");
    el.getBoundingClientRect = () =>
      ({ left: 20, top: 40, width: 10, height: 5 }) as DOMRect;
    start();
    frames();
    expect(lastSlots()[0]?.rect.y).toBe(40);
    el.remove();
    dispatchEvent(new Event("scroll"));
    expect(lastSlots()).toEqual([]);
  });

  it("sets the slot height on ask.slotSize, important, and marks it", () => {
    const el = slot("a");
    el.style.cssText = "height: 1px";
    start();
    fromShell({ type: "ask.slotSize", key: "a", h: 180 });
    expect(el.style.getPropertyValue("height")).toBe("180px");
    expect(el.style.getPropertyPriority("height")).toBe("important");
    expect(el.style.getPropertyValue("min-height")).toBe("180px");
    expect(el.getAttribute("data-oa-ask-sized")).toBe("180");
  });

  it("collapses a key the shell answered with h 0, padding and all", () => {
    const el = slot("unknown");
    el.style.cssText = "height: 300px; padding: 20px";
    start();
    fromShell({ type: "ask.slotSize", key: "unknown", h: 0 });
    expect(el.style.getPropertyValue("height")).toBe("0px");
    expect(el.style.getPropertyValue("padding")).toBe("0px");
    expect(el.getAttribute("data-oa-ask-sized")).toBe("0");
  });

  it("keeps a size for a slot that appears after the answer", () => {
    start();
    fromShell({ type: "ask.slotSize", key: "later", h: 90 });
    const el = slot("later");
    frames();
    expect(el.style.getPropertyValue("height")).toBe("90px");
  });

  it("settles when a report changes nothing (#3064 review)", () => {
    // A ResizeObserver that calls back as soon as it observes, as browsers do
    // on the initial delivery: re-observing on every report used to loop.
    const callbacks: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          callbacks.push(cb);
        }
        observe() {
          for (const cb of callbacks) cb();
        }
        disconnect() {}
      },
    );
    slot("launch-day");
    start();
    frames();
    frames();
    // One report went out; nothing is pending, so the loop has stopped.
    expect(slotsMsgs()).toHaveLength(1);
    expect(raf).toHaveLength(0);
  });

  it("watches the document only once a slot exists or the shell reads slots", () => {
    const observe = vi.fn();
    vi.stubGlobal(
      "MutationObserver",
      class {
        observe = observe;
        disconnect() {}
      },
    );
    // No slot, no protocol yet: an ordinary page pays nothing.
    proto = 0;
    start();
    frames();
    expect(observe).not.toHaveBeenCalled();
    // The shell announces protocol 8: now it watches.
    proto = 8;
    fromShell({ type: "shell.protocol", protocol: 8 });
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("caps a height at 2000 and ignores a bad key", () => {
    const el = slot("a");
    start();
    fromShell({ type: "ask.slotSize", key: "a", h: 99_999 });
    expect(el.style.getPropertyValue("height")).toBe("2000px");
    const bad = slot("Bad");
    fromShell({ type: "ask.slotSize", key: "Bad", h: 10 });
    expect(bad.style.getPropertyValue("height")).toBe("");
  });
});

it("negotiates live marker support and only sends public keys, filters and geometry", () => {
  document.body.innerHTML =
    '<p>Waiting on <a href="#oa-ask-release">context</a></p><div data-oa-ask-list="team" data-oa-person="*"></div>';
  proto = 12;
  start();
  frames();
  expect(lastSlots() ?? []).toEqual([]);
  proto = 13;
  fromShell({ type: "shell.protocol", protocol: 13 });
  frames();
  expect(lastSlots()).toMatchObject([
    { key: "release", kind: "reference" },
    { key: "team", kind: "list", person: "*" },
  ]);
  expect(document.querySelector("a")?.dataset.oaLiveSlot).toBe("reference");
  expect(document.body.textContent).toBe("Waiting on context");
});

it("reserves placed cards first and keeps every live occurrence independent", () => {
  document.body.innerHTML =
    '<a href="#oa-ask-release">first</a><i data-oa-ask-ref="release"></i><div data-oa-ask-list="release"></div>';
  const placed = slot("release");
  placed.setAttribute("data-oa-ask-ref", "other");
  proto = 12;
  start();
  frames();
  expect(lastSlots()).toMatchObject([{ key: "release" }]);
  expect(document.querySelector("[data-oa-live-slot]")).toBeNull();
  fromShell({ type: "ask.slotSize", key: "release", h: 128 });
  proto = 13;
  fromShell({ type: "shell.protocol", protocol: 13 });
  frames();
  expect(lastSlots()).toMatchObject([
    { key: "release" },
    { key: "release", kind: "reference", instance: 1 },
    { key: "release", kind: "reference", instance: 2 },
    { key: "release", kind: "list", instance: 3 },
  ]);
  expect(placed.style.height).toBe("128px");
  expect(document.querySelectorAll("[data-oa-ask-sized]")).toHaveLength(1);
});

describe("forwarded slot wheels", () => {
  it.each([
    [0, 0.5, -1.25, 0.5, -1.25],
    [1, -2, 3, -32, 48],
    [2, -1, 1, -800, 480],
    [2, 100, -100, 10_000, -10_000],
  ])(
    "normalizes mode %i and clamps the resulting pixels",
    (deltaMode, deltaX, deltaY, left, top) => {
      const scrollBy = vi
        .spyOn(window, "scrollBy")
        .mockImplementation(() => {});
      vi.stubGlobal("innerHeight", 480);
      vi.stubGlobal("innerWidth", 800);
      slot("a");
      start();
      frames();
      fromShell({ type: "ask.slotWheel", key: "a", deltaMode, deltaX, deltaY });
      expect(scrollBy).toHaveBeenCalledWith({ left, top, behavior: "instant" });
      scrollBy.mockRestore();
    },
  );

  it("routes repeated live markers by instance and chains axes independently at boundaries", () => {
    document.body.innerHTML =
      '<div data-oa-ask="a"></div><section style="overflow-y:auto"><i data-oa-ask-ref="a"></i></section>';
    const section = document.querySelector("section");
    if (!section) throw new Error("Missing scroller");
    const elementScroll = vi
      .spyOn(section, "scrollBy")
      .mockImplementation(() => {});
    const windowScroll = vi
      .spyOn(window, "scrollBy")
      .mockImplementation(() => {});
    Object.defineProperties(section, {
      clientHeight: { value: 100 },
      scrollHeight: { configurable: true, value: 200 },
    });
    proto = 14;
    start();
    frames();
    const wheel = {
      type: "ask.slotWheel",
      key: "a",
      instance: 1,
      deltaMode: 0,
      deltaX: 2,
      deltaY: 3,
    };
    fromShell(wheel);
    expect(elementScroll).toHaveBeenCalledWith({ top: 3, behavior: "instant" });
    expect(windowScroll).toHaveBeenCalledWith({ left: 2, behavior: "instant" });
    section.scrollTop = 99.4;
    fromShell(wheel);
    expect(windowScroll).toHaveBeenLastCalledWith({
      left: 2,
      top: 3,
      behavior: "instant",
    });
    section.scrollTop = 0.6;
    fromShell({ ...wheel, deltaY: -3 });
    expect(windowScroll).toHaveBeenLastCalledWith({
      left: 2,
      top: -3,
      behavior: "instant",
    });
    Object.defineProperty(section, "scrollHeight", { value: 101 });
    section.scrollTop = 0;
    fromShell(wheel);
    expect(windowScroll).toHaveBeenLastCalledWith({
      left: 2,
      top: 3,
      behavior: "instant",
    });
    fromShell({ ...wheel, instance: 2 });
    expect(windowScroll).toHaveBeenCalledTimes(4);
    windowScroll.mockRestore();
  });
});

describe("sticky/fixed occlusion clipping (#4373)", () => {
  const realGCS = window.getComputedStyle.bind(window);

  const mockEFP = (fn: (x: number, y: number) => Element[]) => {
    (document as any).elementsFromPoint = fn;
  };

  const mockGCS = (targets: Map<Element, string>) => {
    vi.stubGlobal("getComputedStyle", (target: Element) => {
      const base = realGCS(target);
      const pos = targets.get(target);
      if (pos) {
        return {
          ...base,
          position: pos,
          display: "block",
          visibility: "visible",
          opacity: "1",
        } as CSSStyleDeclaration;
      }
      return base;
    });
  };

  afterEach(() => {
    delete (document as any).elementsFromPoint;
  });

  it("reports clipTop when a sticky header overlaps the slot from above", () => {
    const header = document.createElement("header");
    document.body.append(header);
    const el = slot("a");

    mockGCS(new Map([[header, "sticky"]]));

    header.getBoundingClientRect = () =>
      ({
        left: 0,
        right: 400,
        top: 0,
        bottom: 50,
        width: 400,
        height: 50,
      }) as DOMRect;
    el.getBoundingClientRect = () =>
      ({
        left: 10,
        right: 310,
        top: 30,
        bottom: 130,
        width: 300,
        height: 100,
      }) as DOMRect;

    mockEFP(() => [header, el, document.body]);

    start();
    frames();

    const slots = lastSlots();
    expect(slots).toHaveLength(1);
    expect(slots[0].rect.clipTop).toBe(20);
    expect(slots[0].rect.clipBottom).toBeUndefined();
  });

  it("reports clipBottom when a fixed footer overlaps the slot from below", () => {
    const footer = document.createElement("footer");
    document.body.append(footer);
    const el = slot("b");

    mockGCS(new Map([[footer, "fixed"]]));

    footer.getBoundingClientRect = () =>
      ({
        left: 0,
        right: 400,
        top: 450,
        bottom: 500,
        width: 400,
        height: 50,
      }) as DOMRect;
    el.getBoundingClientRect = () =>
      ({
        left: 10,
        right: 310,
        top: 400,
        bottom: 480,
        width: 300,
        height: 80,
      }) as DOMRect;

    mockEFP(() => [footer, el, document.body]);

    start();
    frames();

    const slots = lastSlots();
    expect(slots).toHaveLength(1);
    expect(slots[0].rect.clipTop).toBeUndefined();
    expect(slots[0].rect.clipBottom).toBe(30);
  });

  it("does not clip when sticky element is an ancestor of the slot", () => {
    const wrapper = document.createElement("div");
    document.body.append(wrapper);
    const el = document.createElement("div");
    el.setAttribute("data-oa-ask", "nested");
    wrapper.append(el);

    mockGCS(new Map([[wrapper, "sticky"]]));

    wrapper.getBoundingClientRect = () =>
      ({
        left: 0,
        right: 400,
        top: 0,
        bottom: 200,
        width: 400,
        height: 200,
      }) as DOMRect;
    el.getBoundingClientRect = () =>
      ({
        left: 10,
        right: 310,
        top: 20,
        bottom: 120,
        width: 300,
        height: 100,
      }) as DOMRect;

    mockEFP(() => [wrapper, el, document.body]);

    start();
    frames();

    const slots = lastSlots();
    expect(slots).toHaveLength(1);
    expect(slots[0].rect.clipTop).toBeUndefined();
    expect(slots[0].rect.clipBottom).toBeUndefined();
  });

  it("does not clip when sticky element has no horizontal overlap", () => {
    const header = document.createElement("header");
    document.body.append(header);
    const el = slot("c");

    mockGCS(new Map([[header, "sticky"]]));

    header.getBoundingClientRect = () =>
      ({
        left: 500,
        right: 900,
        top: 0,
        bottom: 50,
        width: 400,
        height: 50,
      }) as DOMRect;
    el.getBoundingClientRect = () =>
      ({
        left: 10,
        right: 310,
        top: 30,
        bottom: 130,
        width: 300,
        height: 100,
      }) as DOMRect;

    mockEFP(() => [header, el, document.body]);

    start();
    frames();

    const slots = lastSlots();
    expect(slots).toHaveLength(1);
    expect(slots[0].rect.clipTop).toBeUndefined();
    expect(slots[0].rect.clipBottom).toBeUndefined();
  });

  it("does not clip when sticky element is behind the slot in hit-test order", () => {
    const header = document.createElement("header");
    document.body.append(header);
    const el = slot("d");

    mockGCS(new Map([[header, "fixed"]]));

    header.getBoundingClientRect = () =>
      ({
        left: 0,
        right: 400,
        top: 0,
        bottom: 50,
        width: 400,
        height: 50,
      }) as DOMRect;
    el.getBoundingClientRect = () =>
      ({
        left: 10,
        right: 310,
        top: 30,
        bottom: 130,
        width: 300,
        height: 100,
      }) as DOMRect;

    mockEFP(() => [el, header, document.body]);

    start();
    frames();

    const slots = lastSlots();
    expect(slots).toHaveLength(1);
    expect(slots[0].rect.clipTop).toBeUndefined();
    expect(slots[0].rect.clipBottom).toBeUndefined();
  });

  it("continues clipping clipTop when slot scrolls past y=0 under a top:0 sticky header", () => {
    const header = document.createElement("header");
    document.body.append(header);
    const el = slot("e");

    mockGCS(new Map([[header, "sticky"]]));

    header.getBoundingClientRect = () =>
      ({
        left: 0,
        right: 400,
        top: 0,
        bottom: 56,
        width: 400,
        height: 56,
      }) as DOMRect;
    el.getBoundingClientRect = () =>
      ({
        left: 10,
        right: 310,
        top: -20,
        bottom: 180,
        width: 300,
        height: 200,
      }) as DOMRect;

    const probes: [number, number][] = [];
    mockEFP((x, y) => {
      probes.push([x, y]);
      // Only hit-test inside visible viewport (y >= 0).
      return y >= 0 && y <= 56 ? [header, el, document.body] : [];
    });

    start();
    frames();

    const slots = lastSlots();
    expect(slots).toHaveLength(1);
    expect(slots[0].rect.clipTop).toBe(76);
    expect(slots[0].rect.clipBottom).toBeUndefined();
    expect(probes.length).toBeGreaterThan(0);
    expect(probes[0][1]).toBeGreaterThanOrEqual(0);
  });
});
