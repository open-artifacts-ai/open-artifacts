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
 * Viewport collision padding for portaled popovers/menus (#5650): accounts for
 * the on-screen keyboard (`sheetLift`) and any iOS visual-viewport pan
 * (`offsetTop`) so menus flip above the keyboard instead of opening behind it.
 */
export function visualCollisionPadding(pad = 8): CollisionPadding {
  if (typeof window === "undefined") {
    return { top: pad, right: pad, bottom: pad, left: pad };
  }
  const vv = window.visualViewport;
  return {
    top: Math.max(0, Math.round(vv?.offsetTop ?? 0)) + pad,
    right: pad,
    bottom: Math.round(sheetLift()) + pad,
    left: pad,
  };
}

/** Tracks visual-viewport collision padding while a portaled menu is open. */
export function useVisualCollisionPadding(
  open: boolean,
  pad = 8,
): CollisionPadding {
  const [padding, setPadding] = useState<CollisionPadding>(() =>
    visualCollisionPadding(pad),
  );
  useEffect(() => {
    if (!open) return;
    const sync = () => {
      const next = visualCollisionPadding(pad);
      setPadding((cur) =>
        cur.top === next.top &&
        cur.right === next.right &&
        cur.bottom === next.bottom &&
        cur.left === next.left
          ? cur
          : next,
      );
    };
    sync();
    const off = onViewport(sync);
    window.addEventListener("resize", sync);
    return () => {
      off();
      window.removeEventListener("resize", sync);
    };
  }, [open, pad]);
  return padding;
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

/** Calls `fn` when the visual viewport resizes or scrolls; returns the unsubscribe. */
export function onViewport(fn: () => void): () => void {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  vv.addEventListener("resize", fn);
  vv.addEventListener("scroll", fn);
  return () => {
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

let users = 0;
let stop: (() => void) | null = null;

/**
 * Publishes the keyboard's height as `--oa-kb` and the visible height as `--oa-vvh` (one hundredth of it, so
 * `calc(var(--oa-vvh, 1svh) * 40)` is 40svh that follows the keyboard).
 * Reference counted: the first user installs it, the last removes it.
 */
export function trackViewportVar(): () => void {
  const root = document.documentElement;
  // The title bar being watched for size changes (it may remount).
  let ro: ResizeObserver | null = null;
  let watched: Element | null = null;
  const set = () => {
    root.style.setProperty("--oa-vvh", `${viewHeight() / 100}px`);
    // The phone sheet is fixed to the layout viewport: lift it above the keyboard.
    root.style.setProperty("--oa-kb", `${sheetLift()}px`);
    // The doc toolbar's bottom edge, from the visual viewport alone.
    root.style.setProperty("--oa-vv-bottom", `${viewBottom()}px`);
    // The toolbar's top: under the title bar while it shows, else the top.
    const header = document.querySelector(".oa-vt");
    root.style.setProperty(
      "--oa-bar-top",
      `${toolbarTop(
        header?.getBoundingClientRect().bottom ?? 0,
        Math.max(0, window.visualViewport?.offsetTop ?? 0),
      )}px`,
    );
    if (header !== watched && ro) {
      if (watched) ro.unobserve(watched);
      if (header) ro.observe(header);
      watched = header;
    }
    // The doc toolbar's top edge: the visible area's top, panned or not.
    const vvTop = Math.max(0, window.visualViewport?.offsetTop ?? 0);
    root.style.setProperty("--oa-vv-top", `${vvTop}px`);
    // #3442: only render the .oa-bare::before status-bar cap when panned.
    if (vvTop > 0) root.dataset.oaVvPanned = "";
    else delete root.dataset.oaVvPanned;
  };
  if (users++ === 0) {
    if (typeof ResizeObserver === "function")
      ro = new ResizeObserver(() => later());
    set();
    // The title bar moves with the page and with its own wrapping: scrolls
    // come in bursts, so those run once per frame.
    let frame = 0;
    const later = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        set();
      });
    };
    const off = onViewport(() => {
      set();
      // #5016: iOS can finish panning just after the last viewport event.
      // Refresh the sheet lift before the focused composer measures this frame.
      if (
        keyboardInset() &&
        document.activeElement?.closest("[data-oa-composer]")
      )
        later();
    });
    window.addEventListener("scroll", later, true);
    window.addEventListener("resize", later);
    stop = () => {
      off();
      window.removeEventListener("scroll", later, true);
      window.removeEventListener("resize", later);
      if (frame) cancelAnimationFrame(frame);
      ro?.disconnect();
      ro = null;
      watched = null;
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
