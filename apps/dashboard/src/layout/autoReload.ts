import type { QueryClient } from "@tanstack/react-query";
import type { RouterHistory } from "@tanstack/react-router";
import {
  dashboardBuild,
  PRELOAD_FAILURE,
  readAutoReloadAttempted,
  recordAutoReloadAttempt,
} from "../api/dashboardBuild";
import { isSafeToAutoReload } from "./reloadSafety";

/** Continuous hidden-tab grace period before silently reloading a stale tab (#5739). */
export const HIDDEN_GRACE_MS = 15_000;
/** Continuous visible-tab window before falling back to StaleTabNotice (#5739). */
export const VISIBLE_FALLBACK_MS = 60 * 60_000;

export function shouldSuppressStaleNotice(
  build: string | null,
  fallbackBuild: string | null,
): boolean {
  if (!build || build === PRELOAD_FAILURE) return false;
  if (fallbackBuild === build) return false;
  if (readAutoReloadAttempted() === build) return false;
  return true;
}

export interface AutoReloadOptions {
  build: string;
  client: QueryClient;
  getViewerId: () => string;
  history?: RouterHistory;
  onFallback: (build: string) => void;
  monitor?: { snapshot: () => string | null };
  reload?: () => void;
  assign?: (href: string) => void;
}

/**
 * Coordinates silent background reloads (hidden tab >= 15s), seamless
 * hard-navigation on the next intentional route transition, loop guarding
 * via sessionStorage, and the 60-minute visible-tab fallback (#5739).
 */
export function installAutoReload({
  build,
  client,
  getViewerId,
  history,
  onFallback,
  monitor = dashboardBuild,
  reload = () => window.location.reload(),
  assign = (href) => window.location.assign(href),
}: AutoReloadOptions): () => void {
  if (!build || build === PRELOAD_FAILURE) return () => {};
  if (readAutoReloadAttempted() === build) {
    onFallback(build);
    return () => {};
  }

  let active = true;
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  let visibleTimer: ReturnType<typeof setTimeout> | null = null;
  let unblock: (() => void) | undefined;

  const clearTimers = () => {
    if (hiddenTimer !== null) {
      clearTimeout(hiddenTimer);
      hiddenTimer = null;
    }
    if (visibleTimer !== null) {
      clearTimeout(visibleTimer);
      visibleTimer = null;
    }
  };

  const removeListeners = () => {
    document.removeEventListener("visibilitychange", syncTimers);
    window.removeEventListener("vite:preloadError", stopAndFallback);
  };

  const stopAndFallback = () => {
    if (!active) return;
    active = false;
    clearTimers();
    removeListeners();
    unblock?.();
    unblock = undefined;
    onFallback(build);
  };

  const syncTimers = () => {
    clearTimers();
    if (!active) return;
    if (document.hidden) {
      hiddenTimer = setTimeout(() => {
        hiddenTimer = null;
        if (!active || !document.hidden) return;
        if (monitor.snapshot() !== build) return;
        if (readAutoReloadAttempted() === build) {
          stopAndFallback();
          return;
        }
        if (!isSafeToAutoReload(client, getViewerId())) return;
        if (!recordAutoReloadAttempt(build)) {
          stopAndFallback();
          return;
        }
        active = false;
        removeListeners();
        unblock?.();
        unblock = undefined;
        reload();
      }, HIDDEN_GRACE_MS);
    } else {
      visibleTimer = setTimeout(() => {
        visibleTimer = null;
        if (!active || document.hidden) return;
        if (monitor.snapshot() !== build) return;
        stopAndFallback();
      }, VISIBLE_FALLBACK_MS);
    }
  };

  document.addEventListener("visibilitychange", syncTimers);
  window.addEventListener("vite:preloadError", stopAndFallback);
  syncTimers();

  if (history) {
    unblock = history.block({
      enableBeforeUnload: false,
      blockerFn: ({ currentLocation, nextLocation, action }) => {
        if (!active || action !== "PUSH") return false;
        if (monitor.snapshot() !== build || build === PRELOAD_FAILURE)
          return false;
        if (readAutoReloadAttempted() === build) {
          stopAndFallback();
          return false;
        }
        let current: URL;
        let target: URL;
        try {
          current = new URL(currentLocation.href, window.location.href);
          target = new URL(nextLocation.href, current.href);
        } catch {
          return false;
        }
        if (
          (target.protocol !== "http:" && target.protocol !== "https:") ||
          target.origin !== window.location.origin
        )
          return false;
        // Keep hash-only jumps and same-route filter/search updates in SPA mode.
        if (target.pathname === current.pathname) return false;
        if (!isSafeToAutoReload(client, getViewerId())) return false;
        if (!recordAutoReloadAttempt(build)) {
          stopAndFallback();
          return false;
        }
        active = false;
        clearTimers();
        removeListeners();
        unblock?.();
        unblock = undefined;
        assign(target.href);
        return true;
      },
    });
  }

  return () => {
    active = false;
    clearTimers();
    removeListeners();
    unblock?.();
    unblock = undefined;
  };
}
