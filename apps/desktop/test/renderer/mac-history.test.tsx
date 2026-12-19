import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  commandArrow,
  consumesPan,
  edgeSwipe,
  installHistoryNavigation,
  isEditableElement,
} from "../../src/preload/mac-history.ts";
import {
  computePuckGeometry,
  createSwipeGesture,
  SWIPE_CANCEL_MS,
  SWIPE_COMMIT_MS,
  SWIPE_IDLE_MS,
  SWIPE_RING_CIRCUMFERENCE,
  SWIPE_THRESHOLD_PX,
  type SwipeOverlayState,
} from "../../src/preload/swipe-nav.ts";

describe("Cmd+Arrow editable-field safety", () => {
  it("reserves Cmd+Arrow for caret movement inside all editors and rich text surfaces", () => {
    const cases: Array<() => HTMLElement> = [
      () => document.createElement("input"),
      () => document.createElement("textarea"),
      () => document.createElement("select"),
      () => {
        const el = document.createElement("div");
        el.setAttribute("role", "textbox");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("role", "combobox");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("role", "searchbox");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("contenteditable", "true");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("contenteditable", "");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("contenteditable", "plaintext-only");
        return el;
      },
      () => {
        const pm = document.createElement("div");
        pm.className = "ProseMirror";
        const p = document.createElement("p");
        pm.append(p);
        return p;
      },
      () => {
        const cm = document.createElement("div");
        cm.className = "cm-content";
        const line = document.createElement("div");
        cm.append(line);
        return line;
      },
      () => {
        const cm = document.createElement("div");
        cm.className = "cm-editor";
        const inner = document.createElement("span");
        cm.append(inner);
        return inner;
      },
    ];

    for (const makeTarget of cases) {
      const target = makeTarget();
      document.body.append(target.parentElement ?? target);
      for (const key of ["ArrowLeft", "ArrowRight"] as const) {
        let result: string | undefined = "unset";
        target.addEventListener("keydown", (event) => {
          result = commandArrow(event);
        });
        target.dispatchEvent(
          new KeyboardEvent("keydown", {
            metaKey: true,
            key,
            bubbles: true,
            composed: true,
          }),
        );
        expect(result).toBeUndefined();
      }
      (target.parentElement !== document.body
        ? target.parentElement
        : target
      )?.remove();
    }
  });

  it("blocks Cmd+Arrow inside an open shadow DOM input", () => {
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    const input = document.createElement("input");
    shadow.append(input);
    document.body.append(host);

    let seen: string | undefined = "unset";
    host.addEventListener("keydown", (event) => {
      seen = commandArrow(event);
    });
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        metaKey: true,
        key: "ArrowLeft",
        bubbles: true,
        composed: true,
      }),
    );
    expect(seen).toBeUndefined();
    expect(isEditableElement(input)).toBe(true);
    host.remove();
  });

  it("navigates on non-editable targets including contenteditable=false and rejects modifiers/IME/prevented", () => {
    const plain = document.createElement("div");
    const nonEditable = document.createElement("div");
    nonEditable.setAttribute("contenteditable", "false");
    document.body.append(plain, nonEditable);

    for (const target of [plain, nonEditable]) {
      let left: string | undefined;
      let right: string | undefined;
      target.addEventListener("keydown", (event) => {
        if (event.key === "ArrowLeft") left = commandArrow(event);
        if (event.key === "ArrowRight") right = commandArrow(event);
      });
      target.dispatchEvent(
        new KeyboardEvent("keydown", { metaKey: true, key: "ArrowLeft" }),
      );
      target.dispatchEvent(
        new KeyboardEvent("keydown", { metaKey: true, key: "ArrowRight" }),
      );
      expect(left).toBe("back");
      expect(right).toBe("forward");
    }

    const rejected = [
      { metaKey: false, key: "ArrowLeft" },
      { metaKey: true, altKey: true, key: "ArrowLeft" },
      { metaKey: true, shiftKey: true, key: "ArrowLeft" },
      { metaKey: true, ctrlKey: true, key: "ArrowLeft" },
      { metaKey: true, isComposing: true, key: "ArrowLeft" },
      { metaKey: true, key: "BracketLeft" },
    ];
    for (const init of rejected) {
      expect(commandArrow(new KeyboardEvent("keydown", init))).toBeUndefined();
    }

    const prevented = new KeyboardEvent("keydown", {
      metaKey: true,
      key: "ArrowLeft",
      cancelable: true,
    });
    prevented.preventDefault();
    expect(commandArrow(prevented)).toBeUndefined();

    plain.remove();
    nonEditable.remove();
  });
});

describe("2-finger swipe gesture state machine & scroll-edge gating", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("claims one edge swipe past 96px on release, leaving canvases, scrollable containers, vertical scroll, and pinch zoom alone", () => {
    const navigate = vi.fn();
    const states: SwipeOverlayState[] = [];
    const swipe = edgeSwipe(navigate, {
      canNavigate: () => true,
      onState: (s) => states.push(s),
    });

    const el = document.createElement("div");
    document.body.append(el);
    let time = 0;
    function wheel(
      target: HTMLElement,
      deltaX: number,
      opts: {
        delay?: number;
        deltaY?: number;
        deltaMode?: number;
        ctrlKey?: boolean;
      } = {},
    ) {
      const event = new WheelEvent("wheel", {
        deltaX,
        deltaY: opts.deltaY ?? 0,
        deltaMode: opts.deltaMode ?? 0,
        cancelable: true,
        ctrlKey: opts.ctrlKey ?? false,
      });
      time += opts.delay ?? 300;
      Object.defineProperty(event, "timeStamp", { value: time });
      target.addEventListener("wheel", swipe, { once: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    }

    // Canvas, pinch-zoom, discrete wheel lines, and vertical-dominant scroll are ignored.
    expect(wheel(document.createElement("canvas"), -120)).toBe(false);
    expect(wheel(el, -120, { ctrlKey: true })).toBe(false);
    expect(wheel(el, -120, { deltaMode: 1 })).toBe(false);
    expect(wheel(el, -60, { deltaY: 50 })).toBe(false); // |60| <= |50| * 1.2

    // Role=application (e.g. Design canvas) and overscroll-behavior-x: contain/none block swipe.
    const app = document.createElement("div");
    app.setAttribute("role", "application");
    expect(wheel(app, -120)).toBe(false);

    const contained = document.createElement("div");
    contained.style.overscrollBehaviorX = "contain";
    expect(wheel(contained, -120)).toBe(false);

    // Wide scrollable container away from edge scrolls normally.
    Object.defineProperty(el, "scrollWidth", {
      value: 300,
      configurable: true,
    });
    Object.defineProperty(el, "clientWidth", {
      value: 100,
      configurable: true,
    });
    el.style.overflowX = "auto";
    el.scrollLeft = 40;
    expect(wheel(el, -90)).toBe(false);

    // Continuous pan reaching edge without lifting must NOT claim mid-gesture.
    el.scrollLeft = 0;
    expect(wheel(el, -90, { delay: 10 })).toBe(false);
    expect(navigate).not.toHaveBeenCalled();

    // Fresh gesture starting at left edge pulls -> crosses 96px threshold -> commits on release.
    expect(wheel(el, -45)).toBe(true);
    expect(states.at(-1)).toMatchObject({
      phase: "pulling",
      direction: "back",
      ready: false,
    });
    expect(wheel(el, -50, { delay: 15 })).toBe(true); // 95px < 96px
    expect(states.at(-1)).toMatchObject({
      phase: "pulling",
      direction: "back",
      distance: 95,
      ready: false,
    });
    expect(wheel(el, -25, { delay: 20 })).toBe(true); // 120px >= 96px
    expect(states.at(-1)).toMatchObject({
      phase: "ready",
      direction: "back",
      distance: 120,
      progress: 1,
      ready: true,
    });
    expect(navigate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(SWIPE_IDLE_MS);
    expect(navigate).toHaveBeenCalledExactlyOnceWith("back", "wheel");
    expect(states.at(-1)).toMatchObject({
      phase: "commit",
      direction: "back",
    });

    // Residual momentum arriving inside gesture gap is swallowed without a second navigation.
    expect(wheel(el, -40, { delay: 30 })).toBe(true);
    vi.advanceTimersByTime(SWIPE_COMMIT_MS);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toMatchObject({ phase: "idle", direction: null });

    // Forward swipe at right scroll edge (scrollWidth - clientWidth = 200).
    el.scrollLeft = 200;
    expect(wheel(el, 110, { delay: 300 })).toBe(true);
    vi.advanceTimersByTime(SWIPE_IDLE_MS);
    expect(navigate).toHaveBeenLastCalledWith("forward", "wheel");
    expect(navigate).toHaveBeenCalledTimes(2);
    el.remove();
  });

  it("does not block Forward swipes on overflow-x: visible protruding children, but guards scrollingElement and DesignCanvas artboards", () => {
    const visible = document.createElement("div");
    visible.style.overflowX = "visible";
    Object.defineProperty(visible, "scrollWidth", { value: 900 });
    Object.defineProperty(visible, "clientWidth", { value: 400 });
    visible.scrollLeft = 0;
    expect(consumesPan(visible, 80)).toBe(false);
    expect(consumesPan(visible, -80)).toBe(false);

    // Root scrollingElement with overflow-x: visible IS genuinely scrollable.
    const root = document.documentElement;
    const prevOverflow = root.style.overflowX;
    const prevScrollWidth = Object.getOwnPropertyDescriptor(
      root,
      "scrollWidth",
    );
    const prevClientWidth = Object.getOwnPropertyDescriptor(
      root,
      "clientWidth",
    );
    const prevScrollingElement = Object.getOwnPropertyDescriptor(
      document,
      "scrollingElement",
    );
    try {
      Object.defineProperty(document, "scrollingElement", {
        value: root,
        configurable: true,
      });
      root.style.overflowX = "visible";
      Object.defineProperty(root, "scrollWidth", {
        value: 1600,
        configurable: true,
      });
      Object.defineProperty(root, "clientWidth", {
        value: 1200,
        configurable: true,
      });
      root.scrollLeft = 0;
      expect(consumesPan(root, 80)).toBe(true); // can still scroll right
      expect(consumesPan(root, -80)).toBe(false); // already at left edge
      root.scrollLeft = 400;
      expect(consumesPan(root, 80)).toBe(false); // already at right edge
    } finally {
      root.style.overflowX = prevOverflow;
      if (prevScrollWidth)
        Object.defineProperty(root, "scrollWidth", prevScrollWidth);
      else Reflect.deleteProperty(root, "scrollWidth");
      if (prevClientWidth)
        Object.defineProperty(root, "clientWidth", prevClientWidth);
      else Reflect.deleteProperty(root, "clientWidth");
      if (prevScrollingElement)
        Object.defineProperty(
          document,
          "scrollingElement",
          prevScrollingElement,
        );
      else Reflect.deleteProperty(document, "scrollingElement");
    }

    // DesignCanvas pan surface, embedded HTML artboards, and active artboards never hijack.
    for (const setup of [
      () => {
        const el = document.createElement("div");
        el.setAttribute("data-canvas-pan-surface", "");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("data-artboard-content", "");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.setAttribute("data-html-active", "");
        return el;
      },
      () => {
        const el = document.createElement("div");
        el.className = "oa-design-canvas";
        return el;
      },
    ]) {
      expect(consumesPan(setup(), -120)).toBe(true);
    }
  });

  it("cancels cleanly below threshold and when reversing back under threshold", () => {
    const navigate = vi.fn();
    const states: SwipeOverlayState[] = [];
    const ctrl = createSwipeGesture({
      canNavigate: () => true,
      onState: (s) => states.push(s),
      onCommit: navigate,
    });

    const sample = (deltaX: number, timeStamp: number) => ({
      deltaX,
      deltaY: 0,
      deltaMode: 0,
      timeStamp,
      cancelable: true,
      defaultPrevented: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      canConsumePan: false,
      preventDefault: vi.fn(),
    });

    // Pull 110px (ready), then pull back to 60px, then release -> cancel!
    ctrl.handleWheel(sample(-110, 500));
    expect(states.at(-1)?.phase).toBe("ready");
    ctrl.handleWheel(sample(50, 520));
    expect(states.at(-1)).toMatchObject({
      phase: "pulling",
      distance: 60,
      ready: false,
    });

    vi.advanceTimersByTime(SWIPE_IDLE_MS);
    expect(navigate).not.toHaveBeenCalled();
    expect(states.at(-1)?.phase).toBe("cancel");

    vi.advanceTimersByTime(SWIPE_CANCEL_MS);
    expect(states.at(-1)?.phase).toBe("idle");
  });

  it("does not engage or emit any overlay state when canGoBack/canGoForward is false", () => {
    const navigate = vi.fn();
    const onState = vi.fn();
    const ctrl = createSwipeGesture({
      canNavigate: (dir) => dir === "forward",
      onState,
      onCommit: navigate,
    });

    const preventDefault = vi.fn();
    const claimed = ctrl.handleWheel({
      deltaX: -120,
      deltaY: 0,
      deltaMode: 0,
      timeStamp: 500,
      cancelable: true,
      defaultPrevented: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      canConsumePan: false,
      preventDefault,
    });
    expect(claimed).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(onState).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("cancels mid-gesture if history becomes unavailable and clears timers on dispose", () => {
    const navigate = vi.fn();
    const states: SwipeOverlayState[] = [];
    const ctrl = createSwipeGesture({
      canNavigate: () => true,
      onState: (s) => states.push(s),
      onCommit: navigate,
    });

    ctrl.handleWheel({
      deltaX: -100,
      deltaY: 0,
      deltaMode: 0,
      timeStamp: 500,
      cancelable: true,
      defaultPrevented: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      canConsumePan: false,
    });
    expect(states.at(-1)?.phase).toBe("ready");

    ctrl.onHistoryChanged({ canGoBack: false, canGoForward: false });
    expect(states.at(-1)?.phase).toBe("idle");

    // Re-start and dispose before idle expires -> no commit fires.
    ctrl.handleWheel({
      deltaX: -120,
      deltaY: 0,
      deltaMode: 0,
      timeStamp: 900,
      cancelable: true,
      defaultPrevented: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      canConsumePan: false,
    });
    ctrl.dispose();
    vi.advanceTimersByTime(500);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("Puck geometry & Shadow DOM overlay", () => {
  it("computes exact DoR geometry for pulling, ready, over-pull rubber band, commit, cancel, and reduced motion", () => {
    expect(
      computePuckGeometry({
        phase: "idle",
        direction: null,
        distance: 0,
        progress: 0,
        ready: false,
      }),
    ).toBeNull();

    const pulling = computePuckGeometry({
      phase: "pulling",
      direction: "back",
      distance: SWIPE_THRESHOLD_PX * 0.5,
      progress: 0.5,
      ready: false,
    });
    expect(pulling).toMatchObject({
      side: "left",
      ready: false,
      scale: 1,
      opacity: 1,
      dashOffset: Number((SWIPE_RING_CIRCUMFERENCE * 0.5).toFixed(2)),
    });
    expect(pulling?.x).toBeGreaterThan(-44);
    expect(pulling?.x).toBeLessThan(20);

    const readyLeft = computePuckGeometry({
      phase: "ready",
      direction: "back",
      distance: 96,
      progress: 1,
      ready: true,
    });
    expect(readyLeft).toEqual({
      side: "left",
      progress: 1,
      ready: true,
      x: 20,
      scale: 1.06,
      opacity: 1,
      dashOffset: 0,
    });

    const readyRight = computePuckGeometry({
      phase: "ready",
      direction: "forward",
      distance: 96,
      progress: 1,
      ready: true,
    });
    expect(readyRight).toEqual({
      side: "right",
      progress: 1,
      ready: true,
      x: -20,
      scale: 1.06,
      opacity: 1,
      dashOffset: 0,
    });

    const overPull = computePuckGeometry({
      phase: "ready",
      direction: "back",
      distance: 216,
      progress: 1,
      ready: true,
    });
    expect(overPull?.x).toBeGreaterThan(20);
    expect(overPull?.x).toBeLessThanOrEqual(28);

    const commitLeft = computePuckGeometry({
      phase: "commit",
      direction: "back",
      distance: 96,
      progress: 1,
      ready: true,
    });
    expect(commitLeft).toEqual({
      side: "left",
      progress: 1,
      ready: true,
      x: 26,
      scale: 0.88,
      opacity: 0,
      dashOffset: 0,
    });

    const cancelRight = computePuckGeometry({
      phase: "cancel",
      direction: "forward",
      distance: 60,
      progress: 60 / 96,
      ready: false,
    });
    expect(cancelRight).toMatchObject({
      side: "right",
      ready: false,
      x: 44,
      scale: 1,
      opacity: 0,
    });

    const reduced = computePuckGeometry(
      {
        phase: "commit",
        direction: "back",
        distance: 180,
        progress: 1,
        ready: true,
      },
      true,
    );
    expect(reduced).toMatchObject({
      x: 20,
      scale: 1,
      opacity: 0,
    });
  });

  it("gates iframe-relayed wheel and Cmd+Arrow events on recent OS hardware input and disables Cmd+Arrow on Windows", () => {
    vi.useFakeTimers();
    try {
      const navigate = vi.fn();
      const ctrl = installHistoryNavigation({
        mac: false,
        initialHistory: { canGoBack: false, canGoForward: false },
        navigate,
      });

      expect(document.querySelector("[data-oa-swipe-nav]")).toBeNull();

      // Spoofed iframe wheel without recent OS hardware wheel is ignored.
      ctrl.setHistoryState({ canGoBack: true, canGoForward: false });
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-wheel", {
          detail: { deltaX: -120, deltaY: 0, timeStamp: 500, cancelable: true },
        }),
      );
      expect(document.querySelector("[data-oa-swipe-nav]")).toBeNull();

      // Genuine hardware wheel opens the 250ms gate and commits with "iframe-wheel".
      ctrl.noteHardwareWheel();
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-wheel", {
          detail: { deltaX: -120, deltaY: 0, timeStamp: 900, cancelable: true },
        }),
      );
      const host = document.querySelector("[data-oa-swipe-nav]") as HTMLElement;
      expect(host).not.toBeNull();
      expect(host.style.pointerEvents).toBe("none");

      vi.advanceTimersByTime(SWIPE_IDLE_MS);
      expect(navigate).toHaveBeenCalledExactlyOnceWith("back", "iframe-wheel");
      vi.advanceTimersByTime(SWIPE_COMMIT_MS);
      expect(document.querySelector("[data-oa-swipe-nav]")).toBeNull();

      // History false suppresses iframe wheel even with fresh hardware input.
      navigate.mockClear();
      ctrl.setHistoryState({ canGoBack: false, canGoForward: false });
      ctrl.noteHardwareWheel();
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-wheel", {
          detail: {
            deltaX: -120,
            deltaY: 0,
            timeStamp: 1400,
            cancelable: true,
          },
        }),
      );
      expect(document.querySelector("[data-oa-swipe-nav]")).toBeNull();

      // Windows (mac: false) ignores both Cmd+ArrowLeft and iframe Cmd+Arrow.
      ctrl.setHistoryState({ canGoBack: true, canGoForward: false });
      ctrl.noteHardwareCmdArrow("back");
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          metaKey: true,
          key: "ArrowLeft",
          cancelable: true,
        }),
      );
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-key", {
          detail: { direction: "back" },
        }),
      );
      expect(navigate).not.toHaveBeenCalled();

      ctrl.dispose();

      // macOS accepts iframe Cmd+Arrow only once with a fresh matching hardware keypress.
      const macNav = vi.fn();
      const macCtrl = installHistoryNavigation({
        mac: true,
        initialHistory: { canGoBack: true, canGoForward: true },
        navigate: macNav,
      });
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-key", {
          detail: { direction: "back" },
        }),
      );
      expect(macNav).not.toHaveBeenCalled();
      macCtrl.noteHardwareCmdArrow("forward");
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-key", {
          detail: { direction: "back" },
        }),
      );
      expect(macNav).not.toHaveBeenCalled();
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-key", {
          detail: { direction: "forward" },
        }),
      );
      expect(macNav).toHaveBeenCalledExactlyOnceWith("forward", "iframe-key");
      // Single-use token is consumed so replay is blocked.
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-key", {
          detail: { direction: "forward" },
        }),
      );
      expect(macNav).toHaveBeenCalledTimes(1);
      macCtrl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves commit exit animation and momentum-tail preventDefault across cancelUncommittedGesture and boundary flip", () => {
    vi.useFakeTimers();
    try {
      const navigate = vi.fn();
      let onWheel: ((e: unknown) => void) | undefined;
      let onKey: ((e: unknown) => void) | undefined;
      const origAdd = window.addEventListener.bind(window);
      const addSpy = vi.spyOn(window, "addEventListener").mockImplementation(((
        type: string,
        fn: EventListenerOrEventListenerObject,
        opts?: AddEventListenerOptions | boolean,
      ) => {
        if (type === "wheel" && typeof fn === "function")
          onWheel = fn as (e: unknown) => void;
        if (type === "keydown" && typeof fn === "function")
          onKey = fn as (e: unknown) => void;
        return origAdd(type, fn, opts);
      }) as typeof window.addEventListener);

      const macCtrl = installHistoryNavigation({
        mac: true,
        initialHistory: { canGoBack: true, canGoForward: false },
        navigate,
      });
      addSpy.mockRestore();

      expect(onWheel).toBeTypeOf("function");
      expect(onKey).toBeTypeOf("function");

      // Keyboard Cmd+ArrowLeft passes source "key".
      const keyPrevent = vi.fn();
      onKey?.({
        isTrusted: true,
        defaultPrevented: false,
        isComposing: false,
        metaKey: true,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        key: "ArrowLeft",
        target: document.body,
        composedPath: () => [document.body],
        preventDefault: keyPrevent,
      });
      expect(keyPrevent).toHaveBeenCalledOnce();
      expect(navigate).toHaveBeenLastCalledWith("back", "key");

      // Wheel gesture crosses threshold -> commit -> SPA did-navigate-in-page calls
      // cancelUncommittedGesture() AND history flips canGoBack=false ->
      // 160ms commit exit animation AND momentum-tail preventDefault() MUST survive!
      onWheel?.({
        isTrusted: true,
        deltaX: -120,
        deltaY: 0,
        deltaMode: 0,
        timeStamp: 500,
        cancelable: true,
        defaultPrevented: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        target: document.body,
        composedPath: () => [document.body],
        preventDefault: vi.fn(),
      });
      vi.advanceTimersByTime(SWIPE_IDLE_MS);
      expect(navigate).toHaveBeenLastCalledWith("back", "wheel");
      expect(document.querySelector("[data-oa-swipe-nav]")).not.toBeNull();

      macCtrl.cancelUncommittedGesture();
      macCtrl.setHistoryState({ canGoBack: false, canGoForward: true });
      vi.advanceTimersByTime(SWIPE_COMMIT_MS - 20);
      expect(document.querySelector("[data-oa-swipe-nav]")).not.toBeNull();

      // Residual momentum arriving inside the gesture gap is still prevented.
      const momentumPrevent = vi.fn();
      onWheel?.({
        isTrusted: true,
        deltaX: -45,
        deltaY: 0,
        deltaMode: 0,
        timeStamp: 560,
        cancelable: true,
        defaultPrevented: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        target: document.body,
        composedPath: () => [document.body],
        preventDefault: momentumPrevent,
      });
      expect(momentumPrevent).toHaveBeenCalledOnce();

      // After the remaining 20ms, commit exit completes and unmounts cleanly.
      vi.advanceTimersByTime(20);
      expect(document.querySelector("[data-oa-swipe-nav]")).toBeNull();

      // cancelUncommittedGesture DOES cancel an uncommitted pulling gesture immediately.
      navigate.mockClear();
      macCtrl.setHistoryState({ canGoBack: true, canGoForward: false });
      onWheel?.({
        isTrusted: true,
        deltaX: -110,
        deltaY: 0,
        deltaMode: 0,
        timeStamp: 1200,
        cancelable: true,
        defaultPrevented: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        target: document.body,
        composedPath: () => [document.body],
        preventDefault: vi.fn(),
      });
      expect(document.querySelector("[data-oa-swipe-nav]")).not.toBeNull();
      macCtrl.cancelUncommittedGesture();
      expect(document.querySelector("[data-oa-swipe-nav]")).toBeNull();
      vi.advanceTimersByTime(SWIPE_IDLE_MS + SWIPE_COMMIT_MS);
      expect(navigate).not.toHaveBeenCalled();

      // Blur resets an in-flight pulling gesture immediately and prevents commit.
      onWheel?.({
        isTrusted: true,
        deltaX: -110,
        deltaY: 0,
        deltaMode: 0,
        timeStamp: 2000,
        cancelable: true,
        defaultPrevented: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        target: document.body,
        composedPath: () => [document.body],
        preventDefault: vi.fn(),
      });
      expect(document.querySelector("[data-oa-swipe-nav]")).not.toBeNull();
      window.dispatchEvent(new Event("blur"));
      expect(document.querySelector("[data-oa-swipe-nav]")).toBeNull();
      vi.advanceTimersByTime(SWIPE_IDLE_MS + SWIPE_COMMIT_MS);
      expect(navigate).not.toHaveBeenCalled();

      macCtrl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses independent CSS translate and animates CSS scale when entering threshold-ready state", () => {
    vi.useFakeTimers();
    const animateCalls: Array<Keyframe[]> = [];
    const origAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = (
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    ) => {
      if (Array.isArray(keyframes)) animateCalls.push(keyframes);
      return {
        cancel() {},
        finished: Promise.resolve(),
      } as unknown as Animation;
    };
    const origAttachShadow = Element.prototype.attachShadow;
    let capturedShadow: ShadowRoot | null = null;
    Element.prototype.attachShadow = function (init: ShadowRootInit) {
      capturedShadow = origAttachShadow.call(this, { ...init, mode: "open" });
      return capturedShadow;
    };
    try {
      const ctrl = installHistoryNavigation({
        mac: true,
        initialHistory: { canGoBack: true, canGoForward: true },
        navigate: vi.fn(),
      });
      ctrl.noteHardwareWheel();
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-wheel", {
          detail: { deltaX: -60, deltaY: 0, timeStamp: 500, cancelable: true },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("oa-desktop-frame-wheel", {
          detail: { deltaX: -70, deltaY: 0, timeStamp: 520, cancelable: true },
        }),
      );
      expect(animateCalls).toEqual([[{ scale: "1" }, { scale: "1.06" }]]);
      const shadow = capturedShadow as ShadowRoot | null;
      const puck = shadow?.querySelector(
        ".oa-swipe-puck",
      ) as HTMLElement | null;
      expect(puck?.style.transform).toBe("");
      expect(puck?.style.translate).toMatch(/px -50%$/);
      expect(puck?.style.scale).toBe("1.06");
      ctrl.dispose();
    } finally {
      HTMLElement.prototype.animate = origAnimate;
      Element.prototype.attachShadow = origAttachShadow;
      vi.useRealTimers();
    }
  });
});
