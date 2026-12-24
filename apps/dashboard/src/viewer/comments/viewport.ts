import { useEffect, useState } from "react";

/** #2239: the part of the screen the reader can use. On iOS the keyboard
 * shrinks the visual viewport only; innerHeight and svh ignore it. */

/** The visible height: the visual viewport where it exists. */
export function viewHeight(): number {
  const vv = window.visualViewport;
  // Pinch zoom shrinks vv.height by the scale; the keyboard does not.
  return vv?.height ? vv.height * (vv.scale || 1) : window.innerHeight;
}

/** The viewport's visible bottom edge, in layout-viewport coordinates. */
export function viewBottom(): number {
  const vv = window.visualViewport;
  return vv ? vv.offsetTop + vv.height : window.innerHeight;
}

/** Height the on-screen keyboard takes (0 when none, or when it is ordinary browser chrome). */
export function keyboardInset(): number {
  const vv = window.visualViewport;
  if (!vv) return 0;
  // No offsetTop: iOS pans the page with the keyboard open, and that must
  // not hide it. The scale undoes pinch zoom, which is not a keyboard.
  const inset = window.innerHeight - vv.height * (vv.scale || 1);
  // Browser toolbars move by tens of pixels; a keyboard by hundreds.
  return Math.max(0, inset > 120 ? inset : 0);
}

/** How far to lift a fixed bottom sheet so it ends at the visible bottom. When
 * iOS pans the visual viewport (offsetTop > 0) that edge is offsetTop + height
 * in layout coordinates, so this is not keyboardInset().
 */
export function sheetLift(): number {
  const vv = window.visualViewport;
  if (!vv || keyboardInset() === 0) return 0;
  return Math.max(0, window.innerHeight - (vv.offsetTop + vv.height));
}

export type CollisionPadding = {
  top: number;
  right: number;
  bottom: number;
  left: number;
};

/**
 * Viewport collision padding for portaled Radix/Floating UI popovers and menus
 * (#5650).
 *
 * Floating UI (`@floating-ui/dom` `getViewportRect` with Radix's fixed
 * strategy and default `"viewport"` root boundary) already bounds collisions to
 * `window.visualViewport` (`offsetLeft`, `offsetTop`, `width`, `height`) and
 * listens to `visualViewport` `resize`/`scroll` via `autoUpdate`. Adding
 * `sheetLift()` or `visualViewport.offsetTop` here would double-count the
 * keyboard lift and pan, driving `--radix-popper-available-height` negative and
 * clipping menus above the visible area (notably on WebKit 390px).
 */
export function visualCollisionPadding(pad = 8): CollisionPadding {
  const edge = Math.max(0, pad);
  return {
    top: edge,
    right: edge,
    bottom: edge,
    left: edge,
  };
}

/** Which edge of the visible area the phone doc toolbar sits on. One switch. */
export type ToolbarEdge = "top" | "bottom";
export const TOOLBAR_EDGE: ToolbarEdge = "top";

/**
 * Where the fixed toolbar goes (layout-viewport px) so it sits on `edge` of
 * the visible area: top is the visual viewport's offsetTop, bottom the gap
 * under its bottom edge. Both follow the pan, so neither ends up behind the
 * keyboard.
 */
export function toolbarEdge(
  edge: ToolbarEdge,
): { top: number } | { bottom: number } {
  const vv = window.visualViewport;
  if (edge === "top") return { top: Math.max(0, vv?.offsetTop ?? 0) };
  return {
    bottom: vv
      ? Math.max(0, window.innerHeight - (vv.offsetTop + vv.height))
      : 0,
  };
}

/**
 * The top edge of the phone doc toolbar (#2753): under the viewer's title bar
 * while that is in view, at the visible top once it scrolls away. Both are in
 * layout-viewport px.
 */
export const toolbarTop = (headerBottom: number, visibleTop: number) =>
  Math.max(headerBottom, visibleTop);

/** The composer's cap in px: its own cap, or 40% of what is visible. */
export function fieldCap(own: number): number {
  return Math.min(own, viewHeight() * 0.4 || Number.POSITIVE_INFINITY);
}

const syncListeners = new Set<() => void>();

/** Calls `fn` when the visual viewport resizes or scrolls, or when a silent
 * iOS viewport settle changes the published metrics; returns the unsubscribe. */
export function onViewport(fn: () => void): () => void {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  syncListeners.add(fn);
  vv.addEventListener("resize", fn);
  vv.addEventListener("scroll", fn);
  return () => {
    syncListeners.delete(fn);
    vv.removeEventListener("resize", fn);
    vv.removeEventListener("scroll", fn);
  };
}

/** Calls `fn` when the visual viewport resizes (not when it pans); returns the unsubscribe. */
export function onViewportResize(fn: () => void): () => void {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  vv.addEventListener("resize", fn);
  return () => vv.removeEventListener("resize", fn);
}

/** True while the on-screen keyboard is open. */
export function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(() => keyboardInset() > 0);
  useEffect(() => {
    const sync = () => setOpen(keyboardInset() > 0);
    sync();
    return onViewport(sync);
  }, []);
  return open;
}

/**
 * Bounded settle checkpoints (ms between ticks) covering iOS keyboard animation
 * and silent visualViewport.offsetTop snap-back (~250-400ms) without leaking
 * timers (#5658). Cumulative window: 50, 130, 230, 350, 500, 650ms.
 */
const SETTLE_DELAYS = [50, 80, 100, 120, 150, 150] as const;

let users = 0;
let stop: (() => void) | null = null;
let syncActive: ((notify?: boolean) => boolean) | null = null;

/**
 * Re-reads `window.visualViewport` and refreshes `--oa-vvh`, `--oa-kb`,
 * `--oa-vv-top`, `--oa-vv-bottom`, and `--oa-bar-top` while `trackViewportVar()`
 * is active. Returns true when any visualViewport metric changed (#5658).
 */
export function syncViewportVar(): boolean {
  return syncActive?.(true) ?? false;
}

/**
 * Publishes the keyboard's height as `--oa-kb` and the visible height as `--oa-vvh` (one hundredth of it, so
 * `calc(var(--oa-vvh, 1svh) * 40)` is 40svh that follows the keyboard).
 * Reference counted: the first user installs it, the last removes it.
 */
export function trackViewportVar(): () => void {
  const root = document.documentElement;
  if (users++ === 0) {
    // The title bar being watched for size changes (it may remount).
    let ro: ResizeObserver | null = null;
    let watched: Element | null = null;
    let frame = 0;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let initialized = false;
    let lastVvh = "";
    let lastKb = "";
    let lastVvBottom = "";
    let lastVvTop = "";
    let lastBarTop = "";
    let lastPanned: boolean | null = null;
    let lastKbInset = 0;

    const set = (notify = false): boolean => {
      const vvhVal = `${viewHeight() / 100}px`;
      const kbInset = keyboardInset();
      // The phone sheet is fixed to the layout viewport: lift it above the keyboard.
      const kbVal = `${sheetLift()}px`;
      // The doc toolbar's bottom edge, from the visual viewport alone.
      const vvBottomVal = `${viewBottom()}px`;
      // The doc toolbar's top edge: the visible area's top, panned or not.
      const vvTop = Math.max(0, window.visualViewport?.offsetTop ?? 0);
      const vvTopVal = `${vvTop}px`;
      // The toolbar's top: under the title bar while it shows, else the top.
      const header =
        [".oa-vt", "[data-topnav-mobile]", "[data-topnav-bar2]"]
          .map((sel) => document.querySelector<HTMLElement>(sel))
          .find((el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.height > 0 || r.bottom > 0;
          }) ?? null;
      const barTopVal = `${toolbarTop(
        header?.getBoundingClientRect().bottom ?? 0,
        vvTop,
      )}px`;
      const panned = vvTop > 0;

      const viewportChanged =
        initialized &&
        (vvhVal !== lastVvh ||
          kbVal !== lastKb ||
          vvBottomVal !== lastVvBottom ||
          vvTopVal !== lastVvTop ||
          kbInset !== lastKbInset);

      if (!initialized || vvhVal !== lastVvh) {
        root.style.setProperty("--oa-vvh", vvhVal);
        lastVvh = vvhVal;
      }
      if (!initialized || kbVal !== lastKb) {
        root.style.setProperty("--oa-kb", kbVal);
        lastKb = kbVal;
      }
      if (!initialized || vvBottomVal !== lastVvBottom) {
        root.style.setProperty("--oa-vv-bottom", vvBottomVal);
        lastVvBottom = vvBottomVal;
      }
      if (!initialized || barTopVal !== lastBarTop) {
        root.style.setProperty("--oa-bar-top", barTopVal);
        lastBarTop = barTopVal;
      }
      if (header !== watched && ro) {
        if (watched) ro.unobserve(watched);
        if (header) ro.observe(header);
        watched = header;
      }
      if (!initialized || vvTopVal !== lastVvTop) {
        root.style.setProperty("--oa-vv-top", vvTopVal);
        lastVvTop = vvTopVal;
      }
      // #3442: only render the .oa-bare::before status-bar cap when panned.
      if (!initialized || panned !== lastPanned) {
        if (panned) root.dataset.oaVvPanned = "";
        else delete root.dataset.oaVvPanned;
        lastPanned = panned;
      }
      lastKbInset = kbInset;
      initialized = true;

      if (notify && viewportChanged) {
        for (const fn of [...syncListeners]) fn();
      }
      return viewportChanged;
    };

    // The title bar moves with the page and with its own wrapping: scrolls
    // come in bursts, so those run once per frame.
    const later = () => {
      if (frame || typeof requestAnimationFrame !== "function") return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        set(true);
      });
    };

    const cancelSettle = () => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    const scheduleSettle = () => {
      if (!window.visualViewport) return;
      later();
      cancelSettle();
      let step = 0;
      const tick = () => {
        settleTimer = null;
        set(true);
        step++;
        if (step < SETTLE_DELAYS.length) {
          settleTimer = setTimeout(tick, SETTLE_DELAYS[step]);
        }
      };
      settleTimer = setTimeout(tick, SETTLE_DELAYS[0]);
    };

    const isEditable = (target: EventTarget | null): boolean =>
      target instanceof HTMLElement &&
      (target.matches("textarea, input, [contenteditable]") ||
        target.closest("[data-oa-composer]") !== null);

    if (typeof ResizeObserver === "function")
      ro = new ResizeObserver(() => later());
    set(false);
    syncActive = set;

    const vv = window.visualViewport;
    const onVv = () => {
      const hadLiftOrPan =
        lastKbInset > 0 || lastVvTop !== "0px" || lastKb !== "0px";
      set(false);
      // #5016, #5658: iOS can pan visualViewport.offsetTop on focus and snap
      // back over 250-400ms without firing a trailing visualViewport event.
      if (
        keyboardInset() > 0 ||
        hadLiftOrPan ||
        isEditable(document.activeElement)
      ) {
        scheduleSettle();
      }
    };
    vv?.addEventListener("resize", onVv);
    vv?.addEventListener("scroll", onVv);

    const onFocusIn = (e: FocusEvent) => {
      if (!window.visualViewport || !isEditable(e.target)) return;
      set(true);
      scheduleSettle();
    };
    const onFocusOut = () => {
      if (keyboardInset() > 0 || lastKbInset > 0 || lastVvTop !== "0px") {
        set(true);
        scheduleSettle();
      } else {
        cancelSettle();
      }
    };

    window.addEventListener("scroll", later, true);
    window.addEventListener("resize", later);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);

    stop = () => {
      vv?.removeEventListener("resize", onVv);
      vv?.removeEventListener("scroll", onVv);
      window.removeEventListener("scroll", later, true);
      window.removeEventListener("resize", later);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      cancelSettle();
      if (frame) globalThis.cancelAnimationFrame?.(frame);
      frame = 0;
      ro?.disconnect();
      ro = null;
      watched = null;
      syncActive = null;
    };
  }
  return () => {
    if (--users > 0) return;
    stop?.();
    stop = null;
    root.style.removeProperty("--oa-vvh");
    root.style.removeProperty("--oa-kb");
    root.style.removeProperty("--oa-vv-top");
    delete root.dataset.oaVvPanned;
    root.style.removeProperty("--oa-bar-top");
    root.style.removeProperty("--oa-vv-bottom");
  };
}

/**
 * #2276: on a touch phone the doc toolbar shows only while the keyboard is open. A
 * browser without a visual viewport cannot tell, so there it stays shown.
 */
export function phoneToolbarHidden(keyboardOpen: boolean): boolean {
  // Touch only: a narrow desktop window has a mouse and no on-screen keyboard.
  const touch =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches;
  return touch && !!window.visualViewport && !keyboardOpen;
}

/** The selector viewer.css locks the document with: no outer scroll while it matches. */
const OUTER_LOCK = "html:has(.oa-bare > .oa-viewer, .oa-bare > .oa-vstack)";

/**
 * #4514: with a viewer mounted the document never scrolls (html and body are
 * overflow:hidden, the frame scrolls inside itself), so any outer scroll offset
 * is stale, left behind by iOS after a rotation. It carries the top bar above
 * the visible area, where it cannot be reached. Returns true when it reset one.
 * It leaves alone a pinch-zoomed page (the reader panned it) and an open
 * keyboard (iOS pans the page to show the field).
 */
export function resetOuterScroll(): boolean {
  // Only while viewer.css's lock is in force (html and body overflow:hidden);
  // a page where the document is meant to scroll is never yanked to the top.
  if (!document.documentElement.matches(OUTER_LOCK)) return false;
  const vv = window.visualViewport;
  if ((vv?.scale ?? 1) > 1.01) return false;
  if (keyboardInset() > 0) return false;
  const el = document.scrollingElement;
  if (!el || (el.scrollTop === 0 && el.scrollLeft === 0)) return false;
  window.scrollTo(0, 0);
  return true;
}

/**
 * Keeps the outer document at 0,0 while a viewer is mounted (#4514): on
 * rotation (orientationchange, resize, visual viewport resize), once more on
 * the next two frames (iOS applies the new size late), and on any outer scroll.
 * Returns the unsubscribe.
 */
export function pinOuterScroll(): () => void {
  const frames = new Set<number>();
  const settle = () => {
    resetOuterScroll();
    // Two frames: iOS reports the rotated size, then lays out, a frame later.
    const a = requestAnimationFrame(() => {
      frames.delete(a);
      resetOuterScroll();
      const b = requestAnimationFrame(() => {
        frames.delete(b);
        resetOuterScroll();
      });
      frames.add(b);
    });
    frames.add(a);
  };
  const onScroll = () => {
    resetOuterScroll();
  };
  window.addEventListener("orientationchange", settle);
  window.addEventListener("resize", settle);
  window.addEventListener("scroll", onScroll);
  const vv = window.visualViewport;
  vv?.addEventListener("resize", settle);
  return () => {
    window.removeEventListener("orientationchange", settle);
    window.removeEventListener("resize", settle);
    window.removeEventListener("scroll", onScroll);
    vv?.removeEventListener("resize", settle);
    for (const f of frames) cancelAnimationFrame(f);
    frames.clear();
  };
}
