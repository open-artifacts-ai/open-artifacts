import { type RefObject, useCallback, useEffect, useRef } from "react";
import { keyboardInset } from "../viewer/comments/viewport";

const VV_TOP_VAR = "--oa-shell-vv-top";

function updateVvTopVar(header: HTMLElement, vvTop: number): boolean {
  const currentVar = header.style.getPropertyValue(VV_TOP_VAR);
  if (vvTop > 0) {
    const next = `${vvTop}px`;
    if (currentVar !== next) {
      header.style.setProperty(VV_TOP_VAR, next);
      return true;
    }
    return false;
  }
  if (currentVar) {
    header.style.removeProperty(VV_TOP_VAR);
    return true;
  }
  return false;
}

/**
 * Syncs only `--oa-shell-vv-top` from `visualViewport.offsetTop` without
 * reading layout (`getBoundingClientRect`) or calling `window.scrollTo`, so
 * continuous `visualViewport` scroll events never fight iOS rubber-banding or
 * momentum scrolling.
 */
export function syncShellHeaderVvTop(header: HTMLElement | null): boolean {
  if (!header) return false;
  if (getComputedStyle(header).position !== "sticky") {
    if (header.style.getPropertyValue(VV_TOP_VAR)) {
      header.style.removeProperty(VV_TOP_VAR);
      return true;
    }
    return false;
  }
  const vv = window.visualViewport;
  if ((vv?.scale ?? 1) > 1.01) return false;
  if (keyboardInset() > 0) return false;
  return updateVvTopVar(header, Math.max(0, vv?.offsetTop ?? 0));
}

/**
 * #5480: keeps the mobile App Shell header reachable at the top of the visual
 * viewport when iOS standalone PWAs resume or dismiss a keyboard/sheet with a
 * stale negative scroll or visualViewport.offsetTop. Leaves desktop (static
 * header), pinch-zoomed pages, open keyboards, and normal scrolling alone.
 */
export function reconcileShellHeader(header: HTMLElement | null): boolean {
  if (!header) return false;
  if (getComputedStyle(header).position !== "sticky") {
    if (header.style.getPropertyValue(VV_TOP_VAR)) {
      header.style.removeProperty(VV_TOP_VAR);
      return true;
    }
    return false;
  }
  const vv = window.visualViewport;
  if ((vv?.scale ?? 1) > 1.01) return false;
  if (keyboardInset() > 0) return false;

  let changed = false;
  const scrollEl = document.scrollingElement;
  const scrollX = scrollEl?.scrollLeft ?? window.scrollX;
  const scrollY = scrollEl?.scrollTop ?? window.scrollY;
  if (scrollY < 0) {
    window.scrollTo(scrollX, 0);
    changed = true;
  }

  const vvTop = Math.max(0, vv?.offsetTop ?? 0);
  if (updateVvTopVar(header, vvTop)) changed = true;

  // If WebKit stranded the sticky header above the visible top edge despite
  // matching top/offsetTop, re-sync the current scroll position (never yanking
  // a normally scrolled page back to 0).
  const clampedY = Math.max(0, scrollY);
  if (scrollY >= 0 && header.getBoundingClientRect().top < vvTop - 0.5) {
    window.scrollTo(scrollX, clampedY);
    changed = true;
  }

  return changed;
}

/**
 * Subscribes the App Shell header to resume, viewport, orientation, and input
 * blur events so iOS WebKit cannot strand the sticky header off-screen.
 * Returns a trigger to schedule recovery after sheet/drawer dismissal.
 */
export function useShellHeaderRecovery(
  headerRef: RefObject<HTMLElement | null>,
): () => void {
  const framesRef = useRef<Set<number>>(new Set());

  const settle = useCallback(() => {
    reconcileShellHeader(headerRef.current);
    const frames = framesRef.current;
    const a = requestAnimationFrame(() => {
      frames.delete(a);
      reconcileShellHeader(headerRef.current);
      const b = requestAnimationFrame(() => {
        frames.delete(b);
        reconcileShellHeader(headerRef.current);
      });
      frames.add(b);
    });
    frames.add(a);
  }, [headerRef]);

  useEffect(() => {
    const header = headerRef.current;
    const onVisibility = () => {
      if (document.visibilityState === "visible") settle();
    };
    const onFocusOut = (e: FocusEvent) => {
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        target.matches(
          "input, textarea, select, [contenteditable]:not([contenteditable='false'])",
        )
      ) {
        settle();
      }
    };
    const onVvScroll = () => {
      syncShellHeaderVvTop(headerRef.current);
    };
    window.addEventListener("pageshow", settle);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("orientationchange", settle);
    window.addEventListener("resize", settle);
    document.addEventListener("focusout", onFocusOut);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", settle);
    vv?.addEventListener("scroll", onVvScroll);
    reconcileShellHeader(header);
    const frames = framesRef.current;
    return () => {
      window.removeEventListener("pageshow", settle);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("orientationchange", settle);
      window.removeEventListener("resize", settle);
      document.removeEventListener("focusout", onFocusOut);
      vv?.removeEventListener("resize", settle);
      vv?.removeEventListener("scroll", onVvScroll);
      for (const f of frames) cancelAnimationFrame(f);
      frames.clear();
      header?.style.removeProperty(VV_TOP_VAR);
    };
  }, [headerRef, settle]);

  return settle;
}
