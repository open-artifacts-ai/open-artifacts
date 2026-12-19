import {
  createSwipeGesture,
  IDLE_SWIPE_STATE,
  mountSwipeNavOverlay,
  SWIPE_HARDWARE_GATE_MS,
  type SwipeDirection,
  type SwipeHistoryState,
  type SwipeOverlayState,
} from "./swipe-nav.ts";

export type SwipeNavigateSource =
  | "wheel"
  | "key"
  | "iframe-wheel"
  | "iframe-key";
type Navigate = (
  direction: SwipeDirection,
  source?: SwipeNavigateSource,
) => void;

const EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="searchbox"]',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  ".ProseMirror",
  ".cm-content",
  ".cm-editor",
].join(",");

const PAN_SURFACE_SELECTOR = [
  "canvas",
  '[role="application"]',
  "[data-canvas-pan-surface]",
  "[data-artboard-content]",
  "[data-html-active]",
  ".oa-design-canvas",
].join(",");

/**
 * Returns true when `node` is an editable input or rich-text editor surface
 * (including ProseMirror/CodeMirror/Live Docs and contenteditable hosts).
 */
export function isEditableElement(node: EventTarget): boolean {
  if (!(node instanceof HTMLElement)) return false;
  return node.isContentEditable || node.matches(EDITABLE_SELECTOR);
}

export function commandArrow(event: KeyboardEvent): SwipeDirection | undefined {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    !event.metaKey ||
    event.shiftKey ||
    event.altKey ||
    event.ctrlKey
  )
    return;
  const path = event.composedPath();
  const nodes = path.length ? path : event.target ? [event.target] : [];
  if (nodes.some(isEditableElement)) return;
  if (event.key === "ArrowLeft") return "back";
  if (event.key === "ArrowRight") return "forward";
}

/**
 * Returns true when an ancestor/target element consumes horizontal panning so
 * swipe navigation never hijacks wide tables, code blocks, carousels,
 * editors, or Design canvas panning (including embedded HTML artboards).
 *
 * Non-root elements with `overflow-x: visible` cannot scroll even if a child
 * protrudes past `clientWidth`, so they never block Forward swipes.
 */
export function consumesPan(node: EventTarget, deltaX: number): boolean {
  if (!(node instanceof HTMLElement)) return false;
  if (isEditableElement(node) || node.matches(PAN_SURFACE_SELECTOR))
    return true;
  const style = getComputedStyle(node);
  if (["contain", "none"].includes(style.overscrollBehaviorX)) return true;
  const isScrollingRoot = node === node.ownerDocument?.scrollingElement;
  const scrollableX =
    ["auto", "scroll", "overlay"].includes(style.overflowX) ||
    (isScrollingRoot && style.overflowX === "visible");
  if (!scrollableX) return false;
  const extent = node.scrollWidth - node.clientWidth;
  if (extent <= 0) return false;
  const left =
    style.direction === "rtl" ? extent + node.scrollLeft : node.scrollLeft;
  // 1px tolerance avoids Retina subpixel scrollLeft rounding blocking edge swipes.
  return deltaX < 0 ? left > 1 : left < extent - 1;
}

export interface EdgeSwipeOptions {
  canNavigate?: (direction: SwipeDirection) => boolean;
  onState?: (state: SwipeOverlayState) => void;
  thresholdPx?: number;
  idleMs?: number;
  commitMs?: number;
  cancelMs?: number;
}

/**
 * Creates a DOM wheel event listener backed by `createSwipeGesture`.
 * Claims only pixel-mode horizontal overscroll gestures that start at the
 * scroll edge while navigation in that direction is available.
 */
export function edgeSwipe(navigate: Navigate, opts: EdgeSwipeOptions = {}) {
  const controller = createSwipeGesture({
    canNavigate: opts.canNavigate ?? (() => true),
    onState: opts.onState ?? (() => {}),
    onCommit: (direction) => navigate(direction, "wheel"),
    thresholdPx: opts.thresholdPx,
    idleMs: opts.idleMs,
    commitMs: opts.commitMs,
    cancelMs: opts.cancelMs,
  });

  const handler = (event: WheelEvent) => {
    const path = event.composedPath();
    const nodes = path.length ? path : event.target ? [event.target] : [];
    const canConsumePan = nodes.some((node) => consumesPan(node, event.deltaX));
    controller.handleWheel({
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      deltaMode: event.deltaMode,
      timeStamp: event.timeStamp,
      cancelable: event.cancelable,
      defaultPrevented: event.defaultPrevented,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      canConsumePan,
      preventDefault: () => event.preventDefault(),
    });
  };

  return Object.assign(handler, { controller });
}

export interface HistoryNavigationController {
  setHistoryState(state: SwipeHistoryState): void;
  cancelGesture(): void;
  cancelUncommittedGesture(): void;
  noteHardwareWheel(at?: number): void;
  noteHardwareCmdArrow(direction: SwipeDirection, at?: number): void;
  dispose(): void;
}

/**
 * Installs Chrome-style 2-finger horizontal swipe navigation (with the live
 * floating edge arrow indicator) on all platforms supporting pixel wheel
 * gestures, plus editable-safe macOS Cmd+ArrowLeft / Cmd+ArrowRight shortcuts.
 *
 * Also accepts nonce-validated artifact-iframe events forwarded by the
 * dashboard bridge, strictly gated on recent OS hardware input reported by
 * Electron's main process.
 */
export function installHistoryNavigation(opts: {
  mac: boolean;
  initialHistory?: SwipeHistoryState;
  navigate: Navigate;
  doc?: Document;
  win?: Window;
}): HistoryNavigationController {
  const doc = opts.doc ?? document;
  const win = opts.win ?? window;
  let history: SwipeHistoryState = opts.initialHistory ?? {
    canGoBack: false,
    canGoForward: false,
  };
  let disposed = false;
  let activeSource: "wheel" | "iframe-wheel" = "wheel";
  let lastHardwareWheelAt = -Infinity;
  let lastHardwareCmdArrow: { direction: SwipeDirection; at: number } | null =
    null;

  const overlay = mountSwipeNavOverlay(doc, win);
  const canNavigate = (direction: SwipeDirection) =>
    direction === "back" ? history.canGoBack : history.canGoForward;

  const wheel = createSwipeGesture({
    canNavigate,
    onState: (state) => {
      if (!disposed) overlay.update(state);
    },
    onCommit: (direction) => opts.navigate(direction, activeSource),
  });

  const cancelGesture = () => {
    if (disposed) return;
    wheel.reset();
    overlay.update(IDLE_SWIPE_STATE);
  };

  const cancelUncommittedGesture = () => {
    if (disposed) return;
    const current = wheel.getState();
    // Preserve an already-committed exit animation and its momentum-tail
    // preventDefault() guard across SPA did-navigate-in-page transitions.
    if (current.phase === "pulling" || current.phase === "ready") {
      wheel.reset();
      overlay.update(IDLE_SWIPE_STATE);
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!event.isTrusted) return;
    const direction = commandArrow(event);
    if (!direction) return;
    if (!canNavigate(direction)) return;
    event.preventDefault();
    opts.navigate(direction, "key");
  };

  const onWheel = (event: WheelEvent) => {
    if (!event.isTrusted) return;
    const path = event.composedPath();
    const nodes = path.length ? path : event.target ? [event.target] : [];
    const canConsumePan = nodes.some((node) => consumesPan(node, event.deltaX));
    const prevSource = activeSource;
    activeSource = "wheel";
    const claimed = wheel.handleWheel({
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      deltaMode: event.deltaMode,
      timeStamp: event.timeStamp,
      cancelable: event.cancelable,
      defaultPrevented: event.defaultPrevented,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      canConsumePan,
      preventDefault: () => event.preventDefault(),
    });
    if (!claimed) activeSource = prevSource;
  };

  const onFrameWheel = (event: Event) => {
    if (disposed) return;
    if (Date.now() - lastHardwareWheelAt > SWIPE_HARDWARE_GATE_MS) return;
    const detail = (event as CustomEvent<unknown>).detail;
    if (!detail || typeof detail !== "object") return;
    const { deltaX, deltaY, timeStamp, cancelable } = detail as Record<
      string,
      unknown
    >;
    if (
      typeof deltaX !== "number" ||
      !Number.isFinite(deltaX) ||
      typeof deltaY !== "number" ||
      !Number.isFinite(deltaY) ||
      typeof timeStamp !== "number" ||
      !Number.isFinite(timeStamp) ||
      typeof cancelable !== "boolean"
    )
      return;
    const prevSource = activeSource;
    activeSource = "iframe-wheel";
    const claimed = wheel.handleWheel({
      deltaX,
      deltaY,
      deltaMode: 0,
      timeStamp,
      cancelable,
      defaultPrevented: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      canConsumePan: false,
    });
    if (!claimed) activeSource = prevSource;
  };

  const onFrameKey = (event: Event) => {
    if (disposed || !opts.mac) return;
    const detail = (event as CustomEvent<unknown>).detail;
    if (!detail || typeof detail !== "object") return;
    const direction = (detail as Record<string, unknown>).direction;
    if (direction !== "back" && direction !== "forward") return;
    if (
      !lastHardwareCmdArrow ||
      lastHardwareCmdArrow.direction !== direction ||
      Date.now() - lastHardwareCmdArrow.at > SWIPE_HARDWARE_GATE_MS
    )
      return;
    if (!canNavigate(direction)) return;
    lastHardwareCmdArrow = null;
    opts.navigate(direction, "iframe-key");
  };

  const onVisibilityChange = () => {
    if (doc.visibilityState === "hidden") cancelGesture();
  };

  if (opts.mac) {
    win.addEventListener("keydown", onKeyDown);
    win.addEventListener("oa-desktop-frame-key", onFrameKey);
  }
  win.addEventListener("wheel", onWheel, { passive: false });
  win.addEventListener("oa-desktop-frame-wheel", onFrameWheel);
  win.addEventListener("blur", cancelGesture);
  doc.addEventListener("visibilitychange", onVisibilityChange);

  return {
    setHistoryState(next) {
      history = {
        canGoBack: next.canGoBack === true,
        canGoForward: next.canGoForward === true,
      };
      wheel.onHistoryChanged(history);
      const current = wheel.getState();
      // Preserve in-flight commit/cancel exit animations when history flips at
      // a boundary (e.g., navigating from page 2 -> page 1 sets canGoBack=false).
      if (
        current.direction &&
        !canNavigate(current.direction) &&
        (current.phase === "pulling" || current.phase === "ready")
      ) {
        overlay.update(IDLE_SWIPE_STATE);
      }
    },
    cancelGesture,
    cancelUncommittedGesture,
    noteHardwareWheel(at = Date.now()) {
      lastHardwareWheelAt = at;
    },
    noteHardwareCmdArrow(direction, at = Date.now()) {
      lastHardwareCmdArrow = { direction, at };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (opts.mac) {
        win.removeEventListener("keydown", onKeyDown);
        win.removeEventListener("oa-desktop-frame-key", onFrameKey);
      }
      win.removeEventListener("wheel", onWheel);
      win.removeEventListener("oa-desktop-frame-wheel", onFrameWheel);
      win.removeEventListener("blur", cancelGesture);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      wheel.dispose();
      overlay.destroy();
    },
  };
}

export function installMacHistory(
  navigate: Navigate,
  initialHistory?: SwipeHistoryState,
) {
  return installHistoryNavigation({
    mac: true,
    navigate,
    initialHistory,
  });
}
