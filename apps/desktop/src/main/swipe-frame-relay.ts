import {
  SWIPE_CANCEL_MS,
  SWIPE_COMMIT_MS,
  SWIPE_GESTURE_GAP_MS,
  SWIPE_HORIZONTAL_RATIO,
  SWIPE_IDLE_MS,
  SWIPE_THRESHOLD_PX,
  type SwipeDirection,
  type SwipeHistoryState,
  type SwipeOverlayState,
} from "../preload/swipe-nav.ts";

/** Dedicated Chromium isolated world ID (never collides with page main world 0). */
export const SWIPE_RELAY_WORLD_ID = 4201;

const RELAY_GLOBAL = "__oaSwipeFrameRelay";

export type ChildFrameRelayEvent =
  | { kind: "key"; direction: SwipeDirection }
  | { kind: "commit"; direction: SwipeDirection }
  | { kind: "state"; state: SwipeOverlayState };

export interface IsolatedWorldFrame {
  url: string;
  isDestroyed?(): boolean;
  executeJavaScriptInIsolatedWorld?(
    worldId: number,
    scripts: Array<{ code: string }>,
  ): Promise<unknown>;
}

/**
 * Self-contained browser script executed ONLY inside a child frame's isolated
 * world so sandboxed artifact iframes (HTML/Markdown/Slides) cannot inspect,
 * spoof, or tamper with navigation state, yet real trusted wheel and Cmd+Arrow
 * events work seamlessly above and inside iframes.
 */
export function buildChildFrameRelayScript(
  mac: boolean,
  initialHistory: SwipeHistoryState,
): string {
  const cfg = JSON.stringify({
    mac,
    back: initialHistory.canGoBack === true,
    forward: initialHistory.canGoForward === true,
    threshold: SWIPE_THRESHOLD_PX,
    idleMs: SWIPE_IDLE_MS,
    commitMs: SWIPE_COMMIT_MS,
    cancelMs: SWIPE_CANCEL_MS,
    gapMs: SWIPE_GESTURE_GAP_MS,
    ratio: SWIPE_HORIZONTAL_RATIO,
  });
  return `(() => {
    const KEY = ${JSON.stringify(RELAY_GLOBAL)};
    const prev = globalThis[KEY];
    if (prev) {
      prev.setHistory(${JSON.stringify(initialHistory.canGoBack === true)}, ${JSON.stringify(initialHistory.canGoForward === true)});
      return false;
    }
    const cfg = ${cfg};
    const EDITABLE = 'input,textarea,select,[role="textbox"],[role="combobox"],[role="searchbox"],[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"],.ProseMirror,.cm-content,.cm-editor';
    const isEditable = (n) => n instanceof HTMLElement && (n.isContentEditable || n.matches(EDITABLE));
    const consumesPan = (n, dx) => {
      if (!(n instanceof HTMLElement)) return false;
      if (isEditable(n) || n.matches("canvas,[role=application]")) return true;
      const st = getComputedStyle(n);
      if (st.overscrollBehaviorX === "contain" || st.overscrollBehaviorX === "none") return true;
      const ext = n.scrollWidth - n.clientWidth;
      if (ext <= 0 || st.overflowX === "hidden" || st.overflowX === "clip") return false;
      const left = st.direction === "rtl" ? ext + n.scrollLeft : n.scrollLeft;
      return dx < 0 ? left > 1 : left < ext - 1;
    };

    let canBack = cfg.back;
    let canForward = cfg.forward;
    const canNav = (d) => d === "back" ? canBack : canForward;

    let wake = null;
    const events = [];
    const push = (ev) => {
      if (ev.kind === "state") {
        // Coalesce consecutive state frames so 120Hz trackpads never backlog.
        const idx = events.findIndex((e) => e.kind === "state");
        if (idx >= 0) events[idx] = ev;
        else events.push(ev);
      } else if (events.length < 32) {
        events.push(ev);
      }
      if (wake && events.length) {
        const w = wake;
        wake = null;
        w(events.shift());
      }
    };

    const IDLE = { phase: "idle", direction: null, distance: 0, progress: 0, ready: false };
    let lastTs = -Infinity;
    let claimed = false;
    let finished = false;
    let dir = null;
    let signedPull = 0;
    let idleTimer;
    let exitTimer;
    let activePhase = "idle";

    const emitState = (st) => { activePhase = st.phase; push({ kind: "state", state: st }); };
    const clearIdle = () => { if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined; } };
    const clearExit = () => { if (exitTimer !== undefined) { clearTimeout(exitTimer); exitTimer = undefined; } };
    const resetToIdle = () => {
      clearIdle(); clearExit();
      claimed = false; finished = false; dir = null; signedPull = 0;
      if (activePhase !== "idle") emitState(IDLE);
    };
    const cancelActive = () => {
      if (!claimed || finished || !dir) {
        if (activePhase === "pulling" || activePhase === "ready") resetToIdle();
        return;
      }
      clearIdle(); finished = true;
      const d = dir;
      const dist = Math.max(0, d === "back" ? signedPull : -signedPull);
      const prog = Math.min(1, dist / cfg.threshold);
      clearExit();
      emitState({ phase: "cancel", direction: d, distance: dist, progress: prog, ready: false });
      exitTimer = setTimeout(() => { exitTimer = undefined; dir = null; signedPull = 0; emitState(IDLE); }, cfg.cancelMs);
    };
    const finish = () => {
      clearIdle();
      if (!claimed || !dir || finished) return;
      finished = true;
      const d = dir;
      const dist = Math.max(0, d === "back" ? signedPull : -signedPull);
      const prog = Math.min(1, dist / cfg.threshold);
      clearExit();
      if (dist >= cfg.threshold && canNav(d)) {
        emitState({ phase: "commit", direction: d, distance: dist, progress: 1, ready: true });
        push({ kind: "commit", direction: d });
        exitTimer = setTimeout(() => { exitTimer = undefined; dir = null; signedPull = 0; emitState(IDLE); }, cfg.commitMs);
      } else {
        emitState({ phase: "cancel", direction: d, distance: dist, progress: prog, ready: false });
        exitTimer = setTimeout(() => { exitTimer = undefined; dir = null; signedPull = 0; emitState(IDLE); }, cfg.cancelMs);
      }
    };

    const onWheel = (e) => {
      if (!e.isTrusted) return;
      const isStart = e.timeStamp - lastTs > cfg.gapMs;
      lastTs = e.timeStamp;
      if (isStart) {
        clearIdle(); clearExit();
        claimed = false; finished = false; dir = null; signedPull = 0;
        if (activePhase !== "idle") emitState(IDLE);
        const mod = e.ctrlKey || e.shiftKey || e.altKey || e.metaKey;
        const path = e.composedPath();
        const nodes = path.length ? path : e.target ? [e.target] : [];
        if (
          !mod &&
          e.cancelable &&
          !e.defaultPrevented &&
          e.deltaMode === 0 &&
          Math.abs(e.deltaX) > Math.abs(e.deltaY) * cfg.ratio &&
          !nodes.some((n) => consumesPan(n, e.deltaX))
        ) {
          const cand = e.deltaX < 0 ? "back" : "forward";
          if (canNav(cand)) { claimed = true; dir = cand; }
        }
      }
      if (!e.cancelable || e.defaultPrevented || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) {
        if (claimed && !finished) cancelActive();
        claimed = false;
        return;
      }
      if (!claimed || !dir) return;
      e.preventDefault();
      if (finished) return;
      if (!canNav(dir)) { cancelActive(); return; }
      signedPull += -e.deltaX;
      const dist = Math.max(0, dir === "back" ? signedPull : -signedPull);
      const prog = Math.min(1, dist / cfg.threshold);
      const ready = dist >= cfg.threshold;
      emitState({ phase: ready ? "ready" : "pulling", direction: dir, distance: dist, progress: prog, ready });
      clearIdle();
      idleTimer = setTimeout(finish, cfg.idleMs);
    };

    const onKeyDown = (e) => {
      if (!e.isTrusted || e.defaultPrevented || e.isComposing || !e.metaKey || e.shiftKey || e.altKey || e.ctrlKey) return;
      const path = e.composedPath();
      const nodes = path.length ? path : e.target ? [e.target] : [];
      if (nodes.some(isEditable)) return;
      const d = e.key === "ArrowLeft" ? "back" : e.key === "ArrowRight" ? "forward" : null;
      if (!d || !canNav(d)) return;
      e.preventDefault();
      push({ kind: "key", direction: d });
    };

    window.addEventListener("wheel", onWheel, { passive: false });
    if (cfg.mac) window.addEventListener("keydown", onKeyDown);

    globalThis[KEY] = {
      setHistory(b, f) {
        canBack = b === true;
        canForward = f === true;
        if (dir && !canNav(dir) && !finished) resetToIdle();
      },
      next() {
        if (events.length) return Promise.resolve(events.shift());
        return new Promise((resolve) => { wake = resolve; });
      },
    };
    return true;
  })()`;
}

export function buildChildFrameHistoryUpdateScript(
  history: SwipeHistoryState,
): string {
  return `globalThis[${JSON.stringify(RELAY_GLOBAL)}]?.setHistory(${JSON.stringify(history.canGoBack === true)},${JSON.stringify(history.canGoForward === true)})`;
}

const RELAY_NEXT_SCRIPT = `globalThis[${JSON.stringify(RELAY_GLOBAL)}]?.next()`;

export function parseChildFrameRelayEvent(
  raw: unknown,
): ChildFrameRelayEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "key" || obj.kind === "commit") {
    if (obj.direction === "back" || obj.direction === "forward") {
      return { kind: obj.kind, direction: obj.direction };
    }
    return null;
  }
  if (obj.kind === "state" && obj.state && typeof obj.state === "object") {
    const st = obj.state as Record<string, unknown>;
    const phase = st.phase;
    const direction = st.direction;
    if (
      phase !== "idle" &&
      phase !== "pulling" &&
      phase !== "ready" &&
      phase !== "commit" &&
      phase !== "cancel"
    )
      return null;
    if (direction !== null && direction !== "back" && direction !== "forward")
      return null;
    if (
      typeof st.distance !== "number" ||
      !Number.isFinite(st.distance) ||
      typeof st.progress !== "number" ||
      !Number.isFinite(st.progress) ||
      typeof st.ready !== "boolean"
    )
      return null;
    return {
      kind: "state",
      state: {
        phase,
        direction,
        distance: Math.max(0, st.distance),
        progress: Math.max(0, Math.min(1, st.progress)),
        ready: st.ready,
      },
    };
  }
  return null;
}

export async function attachChildFrameSwipeRelay(opts: {
  frame: IsolatedWorldFrame;
  mac: boolean;
  isActive(): boolean;
  getHistory(): SwipeHistoryState;
  onEvent(event: ChildFrameRelayEvent): void;
}): Promise<void> {
  const { frame, mac, isActive, getHistory, onEvent } = opts;
  if (!frame.executeJavaScriptInIsolatedWorld || frame.isDestroyed?.()) return;
  try {
    const installed = await frame.executeJavaScriptInIsolatedWorld(
      SWIPE_RELAY_WORLD_ID,
      [{ code: buildChildFrameRelayScript(mac, getHistory()) }],
    );
    if (installed !== true) return;
    while (isActive() && !frame.isDestroyed?.()) {
      const raw = await frame.executeJavaScriptInIsolatedWorld(
        SWIPE_RELAY_WORLD_ID,
        [{ code: RELAY_NEXT_SCRIPT }],
      );
      if (!isActive() || frame.isDestroyed?.()) return;
      const parsed = parseChildFrameRelayEvent(raw);
      if (parsed) onEvent(parsed);
      else if (raw === undefined) return;
    }
  } catch {
    // Frame was navigated away or destroyed while awaiting the next gesture.
  }
}
