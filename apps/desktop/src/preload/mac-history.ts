import {
  createSwipeGesture,
  IDLE_SWIPE_STATE,
  mountSwipeNavOverlay,
  type SwipeDirection,
  type SwipeHistoryState,
  type SwipeOverlayState,
} from "./swipe-nav.ts";

type Navigate = (direction: SwipeDirection) => void;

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
 * editors, or Design canvas panning.
 */
export function consumesPan(node: EventTarget, deltaX: number): boolean {
  if (!(node instanceof HTMLElement)) return false;
  if (isEditableElement(node) || node.matches("canvas,[role=application]"))
    return true;
  const style = getComputedStyle(node);
  if (["contain", "none"].includes(style.overscrollBehaviorX)) return true;
  const extent = node.scrollWidth - node.clientWidth;
  if (extent <= 0 || ["hidden", "clip"].includes(style.overflowX)) return false;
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
    onCommit: navigate,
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
  applyOverlayState(state: SwipeOverlayState): void;
  dispose(): void;
}

/**
 * Installs Chrome-style 2-finger horizontal swipe navigation (with the live
 * floating edge arrow indicator) on all platforms supporting pixel wheel
 * gestures, plus editable-safe macOS Cmd+ArrowLeft / Cmd+ArrowRight shortcuts.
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

  const overlay = mountSwipeNavOverlay(doc, win);
  const canNavigate = (direction: SwipeDirection) =>
    direction === "back" ? history.canGoBack : history.canGoForward;

  const wheel = edgeSwipe(opts.navigate, {
    canNavigate,
    onState: (state) => {
      if (!disposed) overlay.update(state);
    },
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (!event.isTrusted) return;
    const direction = commandArrow(event);
    if (!direction) return;
    if (!canNavigate(direction)) return;
    event.preventDefault();
    opts.navigate(direction);
  };

  const onWheel = (event: WheelEvent) => {
    if (event.isTrusted) wheel(event);
  };

  if (opts.mac) {
    win.addEventListener("keydown", onKeyDown);
  }
  win.addEventListener("wheel", onWheel, { passive: false });

  return {
    setHistoryState(next) {
      history = {
        canGoBack: next.canGoBack === true,
        canGoForward: next.canGoForward === true,
      };
      wheel.controller.onHistoryChanged(history);
      const current = wheel.controller.getState();
      if (
        current.direction &&
        !canNavigate(current.direction) &&
        current.phase !== "idle"
      ) {
        overlay.update(IDLE_SWIPE_STATE);
      }
    },
    applyOverlayState(state) {
      if (disposed) return;
      if (state.phase === "idle" || !state.direction) {
        overlay.update(IDLE_SWIPE_STATE);
        return;
      }
      if (state.phase !== "commit" && state.phase !== "cancel") {
        if (!canNavigate(state.direction)) {
          overlay.update(IDLE_SWIPE_STATE);
          return;
        }
      }
      overlay.update(state);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (opts.mac) win.removeEventListener("keydown", onKeyDown);
      win.removeEventListener("wheel", onWheel);
      wheel.controller.dispose();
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
