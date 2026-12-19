export type SwipeDirection = "back" | "forward";

export type SwipePhase = "idle" | "pulling" | "ready" | "commit" | "cancel";

export interface SwipeHistoryState {
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

export interface SwipeOverlayState {
  readonly phase: SwipePhase;
  readonly direction: SwipeDirection | null;
  /** Accumulated horizontal overscroll in px (>= 0). */
  readonly distance: number;
  /** Clamped progress in [0, 1]. */
  readonly progress: number;
  readonly ready: boolean;
}

export interface PuckGeometry {
  readonly side: "left" | "right";
  readonly progress: number;
  readonly ready: boolean;
  /** Horizontal CSS translate offset in px from the resting edge. */
  readonly x: number;
  readonly scale: number;
  readonly opacity: number;
  readonly dashOffset: number;
}

export interface WheelSample {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly timeStamp: number;
  readonly cancelable: boolean;
  readonly defaultPrevented: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  /** True when an ancestor/target container (or canvas/editor) consumes this pan. */
  readonly canConsumePan: boolean;
  preventDefault?(): void;
}

export const SWIPE_THRESHOLD_PX = 96;
export const SWIPE_IDLE_MS = 140;
export const SWIPE_COMMIT_MS = 160;
export const SWIPE_CANCEL_MS = 200;
export const SWIPE_GESTURE_GAP_MS = 180;
export const SWIPE_HARDWARE_GATE_MS = 250;
export const SWIPE_HORIZONTAL_RATIO = 1.2;
export const SWIPE_RING_RADIUS = 20.5;
export const SWIPE_RING_CIRCUMFERENCE = 2 * Math.PI * SWIPE_RING_RADIUS;
export const SWIPE_RING_DASHARRAY = "128.8";
export const SWIPE_PUCK_SIZE_PX = 44;
export const SWIPE_EDGE_INSET_PX = 20;
export const SWIPE_COMMIT_NUDGE_PX = 6;
export const SWIPE_RUBBER_MAX_PX = 8;
export const SWIPE_RUBBER_DIVISOR_PX = 60;
export const SWIPE_READY_SCALE = 1.06;
export const SWIPE_COMMIT_SCALE = 0.88;

export const IDLE_SWIPE_STATE: SwipeOverlayState = Object.freeze({
  phase: "idle",
  direction: null,
  distance: 0,
  progress: 0,
  ready: false,
});

export function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - (1 - clamped) ** 3;
}

/**
 * Computes exact transform, opacity, scale, and SVG ring offset matching the
 * #5227 Design of Record (FeZHvJBb66RKoEzk). Returns null when idle.
 */
export function computePuckGeometry(
  state: SwipeOverlayState,
  reducedMotion = false,
): PuckGeometry | null {
  if (state.phase === "idle" || !state.direction) return null;
  const side = state.direction === "back" ? "left" : "right";
  const sign = side === "left" ? 1 : -1;
  const p = Math.max(0, Math.min(1, state.progress));
  const extra = Math.max(0, state.distance - SWIPE_THRESHOLD_PX);
  const rubber = reducedMotion
    ? 0
    : SWIPE_RUBBER_MAX_PX * (1 - Math.exp(-extra / SWIPE_RUBBER_DIVISOR_PX));
  const travel =
    -SWIPE_PUCK_SIZE_PX +
    (SWIPE_PUCK_SIZE_PX + SWIPE_EDGE_INSET_PX) * easeOutCubic(p) +
    rubber;
  const dashOffset = Number((SWIPE_RING_CIRCUMFERENCE * (1 - p)).toFixed(2));

  if (state.phase === "cancel") {
    return {
      side,
      progress: p,
      ready: false,
      x: side === "left" ? -SWIPE_PUCK_SIZE_PX : SWIPE_PUCK_SIZE_PX,
      scale: 1,
      opacity: 0,
      dashOffset,
    };
  }

  if (state.phase === "commit") {
    const nudge = reducedMotion ? 0 : sign * SWIPE_COMMIT_NUDGE_PX;
    return {
      side,
      progress: 1,
      ready: true,
      x: Number((sign * travel + nudge).toFixed(1)),
      scale: reducedMotion ? 1 : SWIPE_COMMIT_SCALE,
      opacity: 0,
      dashOffset: 0,
    };
  }

  return {
    side,
    progress: p,
    ready: state.ready,
    x: Number((sign * travel).toFixed(1)),
    scale: state.ready && !reducedMotion ? SWIPE_READY_SCALE : 1,
    opacity: state.ready ? 1 : Number(Math.min(1, p * 2.2).toFixed(3)),
    dashOffset,
  };
}

export interface SwipeGestureOptions {
  canNavigate(direction: SwipeDirection): boolean;
  onState(state: SwipeOverlayState): void;
  onCommit(direction: SwipeDirection): void;
  thresholdPx?: number;
  idleMs?: number;
  commitMs?: number;
  cancelMs?: number;
  gestureGapMs?: number;
}

export interface SwipeGestureController {
  handleWheel(sample: WheelSample): boolean;
  getState(): SwipeOverlayState;
  cancel(): void;
  reset(): void;
  onHistoryChanged(history: SwipeHistoryState): void;
  dispose(): void;
}

/**
 * Pure 2-finger horizontal overscroll state machine.
 * Uses setTimeout/clearTimeout exclusively so tests run deterministically with
 * fake timers and zero real sleeps.
 */
export function createSwipeGesture(
  opts: SwipeGestureOptions,
): SwipeGestureController {
  const thresholdPx = opts.thresholdPx ?? SWIPE_THRESHOLD_PX;
  const idleMs = opts.idleMs ?? SWIPE_IDLE_MS;
  const commitMs = opts.commitMs ?? SWIPE_COMMIT_MS;
  const cancelMs = opts.cancelMs ?? SWIPE_CANCEL_MS;
  const gestureGapMs = opts.gestureGapMs ?? SWIPE_GESTURE_GAP_MS;

  let lastTimestamp = -Infinity;
  let claimed = false;
  let finished = false;
  let direction: SwipeDirection | null = null;
  let signedPull = 0;
  let state: SwipeOverlayState = IDLE_SWIPE_STATE;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function clearIdle() {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  }

  function clearExit() {
    if (exitTimer !== undefined) {
      clearTimeout(exitTimer);
      exitTimer = undefined;
    }
  }

  function emit(next: SwipeOverlayState) {
    state = next;
    opts.onState(next);
  }

  function resetToIdle() {
    clearIdle();
    clearExit();
    claimed = false;
    finished = false;
    direction = null;
    signedPull = 0;
    if (state.phase !== "idle") emit(IDLE_SWIPE_STATE);
  }

  function finishGesture() {
    clearIdle();
    if (!claimed || !direction || finished) return;
    finished = true;
    const activeDirection = direction;
    const distance = Math.max(
      0,
      activeDirection === "back" ? signedPull : -signedPull,
    );
    const progress = Math.min(1, distance / thresholdPx);
    const shouldCommit =
      distance >= thresholdPx && opts.canNavigate(activeDirection);

    clearExit();
    if (shouldCommit) {
      emit({
        phase: "commit",
        direction: activeDirection,
        distance,
        progress: 1,
        ready: true,
      });
      opts.onCommit(activeDirection);
      exitTimer = setTimeout(() => {
        exitTimer = undefined;
        direction = null;
        signedPull = 0;
        if (!disposed) emit(IDLE_SWIPE_STATE);
      }, commitMs);
    } else {
      emit({
        phase: "cancel",
        direction: activeDirection,
        distance,
        progress,
        ready: false,
      });
      exitTimer = setTimeout(() => {
        exitTimer = undefined;
        direction = null;
        signedPull = 0;
        if (!disposed) emit(IDLE_SWIPE_STATE);
      }, cancelMs);
    }
  }

  function cancelActive() {
    if (!claimed || finished || !direction) {
      if (state.phase === "pulling" || state.phase === "ready") {
        resetToIdle();
      }
      return;
    }
    clearIdle();
    finished = true;
    const activeDirection = direction;
    const distance = Math.max(
      0,
      activeDirection === "back" ? signedPull : -signedPull,
    );
    const progress = Math.min(1, distance / thresholdPx);
    clearExit();
    emit({
      phase: "cancel",
      direction: activeDirection,
      distance,
      progress,
      ready: false,
    });
    exitTimer = setTimeout(() => {
      exitTimer = undefined;
      direction = null;
      signedPull = 0;
      if (!disposed) emit(IDLE_SWIPE_STATE);
    }, cancelMs);
  }

  function handleWheel(sample: WheelSample): boolean {
    if (disposed) return false;
    const isStart = sample.timeStamp - lastTimestamp > gestureGapMs;
    lastTimestamp = sample.timeStamp;

    if (isStart) {
      clearIdle();
      clearExit();
      claimed = false;
      finished = false;
      direction = null;
      signedPull = 0;
      if (state.phase !== "idle") emit(IDLE_SWIPE_STATE);

      const hasModifier =
        sample.ctrlKey || sample.shiftKey || sample.altKey || sample.metaKey;
      const isPixelHorizontal =
        sample.deltaMode === 0 &&
        Math.abs(sample.deltaX) >
          Math.abs(sample.deltaY) * SWIPE_HORIZONTAL_RATIO;

      if (
        !hasModifier &&
        sample.cancelable &&
        !sample.defaultPrevented &&
        isPixelHorizontal &&
        !sample.canConsumePan
      ) {
        const candidate: SwipeDirection =
          sample.deltaX < 0 ? "back" : "forward";
        if (opts.canNavigate(candidate)) {
          claimed = true;
          direction = candidate;
        }
      }
    }

    if (
      !sample.cancelable ||
      sample.defaultPrevented ||
      sample.ctrlKey ||
      sample.shiftKey ||
      sample.altKey ||
      sample.metaKey
    ) {
      if (claimed && !finished) cancelActive();
      claimed = false;
      return false;
    }

    if (!claimed || !direction) return false;

    // Prevent native bounce/scroll on the claimed gesture AND its momentum tail
    // so a single swipe never traverses two history entries.
    sample.preventDefault?.();

    if (finished) return true;

    if (!opts.canNavigate(direction)) {
      cancelActive();
      return true;
    }

    signedPull += -sample.deltaX;
    const distance = Math.max(
      0,
      direction === "back" ? signedPull : -signedPull,
    );
    const progress = Math.min(1, distance / thresholdPx);
    const ready = distance >= thresholdPx;

    emit({
      phase: ready ? "ready" : "pulling",
      direction,
      distance,
      progress,
      ready,
    });

    clearIdle();
    idleTimer = setTimeout(finishGesture, idleMs);
    return true;
  }

  return {
    handleWheel,
    getState: () => state,
    cancel: cancelActive,
    reset: resetToIdle,
    onHistoryChanged(history) {
      if (direction === "back" && !history.canGoBack) {
        if (!finished) resetToIdle();
      } else if (direction === "forward" && !history.canGoForward) {
        if (!finished) resetToIdle();
      }
    },
    dispose() {
      disposed = true;
      clearIdle();
      clearExit();
      claimed = false;
      finished = true;
      direction = null;
      signedPull = 0;
    },
  };
}

/**
 * Exact Design of Record CSS tokens & puck styles (FeZHvJBb66RKoEzk).
 * Used inside an isolated Shadow DOM root mounted in the workspace viewport.
 */
export const SWIPE_PUCK_CSS = `
:host {
  all: initial;
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147483647;
}
.oa-swipe-layer {
  position: fixed;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  --puck-bg: rgba(255, 255, 255, 0.94);
  --puck-bd: #d5dae3;
  --puck-icon: #374151;
  --puck-track: rgba(17, 24, 39, 0.1);
  --puck-ring: #2350d0;
  --puck-shadow: 0 6px 20px rgba(10, 16, 30, 0.14), 0 1px 4px rgba(10, 16, 30, 0.08);
  --puck-ready-bg: #2350d0;
  --puck-ready-bd: #1d43b5;
  --puck-ready-icon: #ffffff;
  --puck-ready-shadow: 0 8px 24px rgba(35, 80, 208, 0.34), 0 2px 6px rgba(10, 16, 30, 0.12);
}
.oa-swipe-layer[data-theme="dark"] {
  --puck-bg: rgba(34, 38, 46, 0.94);
  --puck-bd: rgba(255, 255, 255, 0.15);
  --puck-icon: #d7dce5;
  --puck-track: rgba(255, 255, 255, 0.12);
  --puck-ring: #7f9cff;
  --puck-shadow: 0 8px 24px rgba(0, 0, 0, 0.55), 0 2px 6px rgba(0, 0, 0, 0.35);
  --puck-ready-bg: #355ce0;
  --puck-ready-bd: #7f9cff;
  --puck-ready-icon: #ffffff;
  --puck-ready-shadow: 0 8px 26px rgba(53, 92, 224, 0.48), 0 2px 8px rgba(0, 0, 0, 0.45);
}
.oa-swipe-puck {
  box-sizing: border-box;
  position: fixed;
  top: 50%;
  width: 44px;
  height: 44px;
  border-radius: 9999px;
  pointer-events: none;
  user-select: none;
  display: grid;
  place-items: center;
  background: var(--puck-bg);
  border: 1px solid var(--puck-bd);
  color: var(--puck-icon);
  box-shadow: var(--puck-shadow);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  z-index: 40;
  will-change: translate, scale, opacity;
  transition:
    background-color 140ms ease,
    border-color 140ms ease,
    color 140ms ease,
    box-shadow 140ms ease;
}
.oa-swipe-puck.left { left: 0; }
.oa-swipe-puck.right { right: 0; }
.oa-swipe-puck.ready {
  background: var(--puck-ready-bg);
  border-color: var(--puck-ready-bd);
  color: var(--puck-ready-icon);
  box-shadow: var(--puck-ready-shadow);
}
.oa-swipe-puck[data-phase="commit"] {
  transition:
    translate 160ms ease-out,
    scale 160ms ease-out,
    opacity 160ms ease-out,
    background-color 140ms ease,
    border-color 140ms ease,
    color 140ms ease,
    box-shadow 140ms ease;
}
.oa-swipe-puck[data-phase="cancel"] {
  transition:
    translate 200ms cubic-bezier(0.22, 1, 0.36, 1),
    scale 200ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 200ms cubic-bezier(0.22, 1, 0.36, 1),
    background-color 140ms ease,
    border-color 140ms ease,
    color 140ms ease,
    box-shadow 140ms ease;
}
.oa-swipe-ring {
  position: absolute;
  inset: -1px;
  width: 44px;
  height: 44px;
  transform: rotate(-90deg);
  pointer-events: none;
}
.oa-swipe-ring circle.track {
  fill: none;
  stroke: var(--puck-track);
  stroke-width: 2;
}
.oa-swipe-ring circle.fill {
  fill: none;
  stroke: var(--puck-ring);
  stroke-width: 2;
  stroke-linecap: round;
}
.oa-swipe-puck.ready .oa-swipe-ring circle.fill {
  stroke: rgba(255, 255, 255, 0.9);
}
.oa-swipe-puck.ready .oa-swipe-ring circle.track {
  stroke: transparent;
}
.oa-swipe-arrow {
  display: block;
  width: 20px;
  height: 20px;
}
@media (prefers-reduced-motion: reduce) {
  .oa-swipe-puck,
  .oa-swipe-puck[data-phase="commit"],
  .oa-swipe-puck[data-phase="cancel"] {
    transition: opacity 120ms linear;
  }
}
`;

export function createPuckElement(
  doc: Document,
  side: "left" | "right",
): { puck: HTMLDivElement; fillCircle: SVGCircleElement } {
  const svgNs = "http://www.w3.org/2000/svg";
  const puck = doc.createElement("div");
  puck.className = `oa-swipe-puck ${side}`;
  puck.setAttribute("aria-hidden", "true");

  const ring = doc.createElementNS(svgNs, "svg");
  ring.setAttribute("class", "oa-swipe-ring");
  ring.setAttribute("viewBox", "0 0 44 44");

  const track = doc.createElementNS(svgNs, "circle");
  track.setAttribute("class", "track");
  track.setAttribute("cx", "22");
  track.setAttribute("cy", "22");
  track.setAttribute("r", String(SWIPE_RING_RADIUS));

  const fillCircle = doc.createElementNS(svgNs, "circle");
  fillCircle.setAttribute("class", "fill");
  fillCircle.setAttribute("cx", "22");
  fillCircle.setAttribute("cy", "22");
  fillCircle.setAttribute("r", String(SWIPE_RING_RADIUS));
  fillCircle.setAttribute("stroke-dasharray", SWIPE_RING_DASHARRAY);
  fillCircle.setAttribute("stroke-dashoffset", SWIPE_RING_DASHARRAY);

  ring.append(track, fillCircle);

  const arrow = doc.createElementNS(svgNs, "svg");
  arrow.setAttribute("class", "oa-swipe-arrow");
  arrow.setAttribute("width", "20");
  arrow.setAttribute("height", "20");
  arrow.setAttribute("viewBox", "0 0 24 24");
  arrow.setAttribute("fill", "none");
  arrow.setAttribute("stroke", "currentColor");
  arrow.setAttribute("stroke-width", "2.1");
  arrow.setAttribute("stroke-linecap", "round");
  arrow.setAttribute("stroke-linejoin", "round");

  const shaft = doc.createElementNS(svgNs, "path");
  const head = doc.createElementNS(svgNs, "path");
  if (side === "left") {
    shaft.setAttribute("d", "M19 12H5");
    head.setAttribute("d", "m12 19-7-7 7-7");
  } else {
    shaft.setAttribute("d", "M5 12h14");
    head.setAttribute("d", "m12 5 7 7-7 7");
  }
  arrow.append(shaft, head);
  puck.append(ring, arrow);
  return { puck, fillCircle };
}

export interface SwipeNavOverlay {
  update(state: SwipeOverlayState): void;
  getTheme(): "light" | "dark";
  destroy(): void;
}

function resolveDocumentTheme(doc: Document, win: Window): "light" | "dark" {
  const attr = doc.documentElement?.getAttribute("data-theme");
  if (attr === "dark" || attr === "light") return attr;
  return win.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function isReducedMotion(win: Window): boolean {
  return win.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/**
 * Mounts the floating edge arrow indicator inside an isolated Shadow DOM host
 * attached to `document.documentElement`. Nothing is mounted inside the puck
 * layer while idle (zero DOM clutter, zero click interception).
 */
export function mountSwipeNavOverlay(
  doc: Document = document,
  win: Window = window,
): SwipeNavOverlay {
  let host: HTMLDivElement | null = null;
  let layer: HTMLDivElement | null = null;
  let activeSide: "left" | "right" | null = null;
  let activePuck: HTMLDivElement | null = null;
  let activeFill: SVGCircleElement | null = null;
  let theme: "light" | "dark" = resolveDocumentTheme(doc, win);
  let lastPhase: SwipePhase = "idle";

  const colorQuery = win.matchMedia?.("(prefers-color-scheme: dark)");

  const syncTheme = () => {
    theme = resolveDocumentTheme(doc, win);
    if (layer) layer.dataset.theme = theme;
  };

  const observer =
    typeof MutationObserver === "function" && doc.documentElement
      ? new MutationObserver(syncTheme)
      : null;
  observer?.observe(doc.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  colorQuery?.addEventListener?.("change", syncTheme);

  function ensureMounted(): HTMLDivElement {
    if (host && layer) {
      if (!host.isConnected && doc.documentElement) {
        doc.documentElement.append(host);
      }
      return layer;
    }
    host = doc.createElement("div");
    host.setAttribute("data-oa-swipe-nav", "");
    host.style.cssText =
      "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
    const shadow = host.attachShadow({ mode: "closed" });
    const style = doc.createElement("style");
    style.textContent = SWIPE_PUCK_CSS;
    layer = doc.createElement("div");
    layer.className = "oa-swipe-layer";
    layer.dataset.theme = theme;
    shadow.append(style, layer);
    doc.documentElement?.append(host);
    return layer;
  }

  function unmount() {
    if (host?.isConnected) host.remove();
    host = null;
    layer = null;
    activeSide = null;
    activePuck = null;
    activeFill = null;
  }

  function update(state: SwipeOverlayState) {
    const reduced = isReducedMotion(win);
    const geom = computePuckGeometry(state, reduced);
    if (!geom) {
      lastPhase = "idle";
      unmount();
      return;
    }

    const container = ensureMounted();
    syncTheme();

    if (activeSide !== geom.side || !activePuck || !activeFill) {
      container.replaceChildren();
      const created = createPuckElement(doc, geom.side);
      activeSide = geom.side;
      activePuck = created.puck;
      activeFill = created.fillCircle;
      container.append(activePuck);
      lastPhase = "idle";
    }

    const justEnteredReady = geom.ready && lastPhase === "pulling";
    activePuck.dataset.phase = state.phase;
    activePuck.classList.toggle("ready", geom.ready);
    activePuck.style.opacity = String(geom.opacity);
    // Use independent CSS `translate` so `scale` composes M_translate * M_scale
    // in exact DoR order (no vertical drift from scaling -50%, exact +6px nudge).
    activePuck.style.transform = "";
    activePuck.style.translate = `${geom.x}px -50%`;
    activePuck.style.scale = String(geom.scale);
    activeFill.setAttribute("stroke-dashoffset", String(geom.dashOffset));

    // Animate independent CSS `scale` so rubber-band `translateX` keeps
    // tracking finger movement smoothly during the 140ms pop.
    if (justEnteredReady && !reduced) {
      activePuck.animate?.(
        [{ scale: "1" }, { scale: String(SWIPE_READY_SCALE) }],
        { duration: 140, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      );
    }
    lastPhase = state.phase;
  }

  return {
    update,
    getTheme: () => theme,
    destroy() {
      observer?.disconnect();
      colorQuery?.removeEventListener?.("change", syncTheme);
      unmount();
    },
  };
}
