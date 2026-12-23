import { useState, useSyncExternalStore } from "react";

// #5719: the member's pause of the pill's moving rim, kept on this device.
const KEY = "oa.library.rim-paused";
const REDUCE = "(prefers-reduced-motion: reduce)";

function stored() {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

const onReduce = (changed: () => void) => {
  const m = window.matchMedia?.(REDUCE);
  m?.addEventListener?.("change", changed);
  return () => m?.removeEventListener?.("change", changed);
};
const isReduced = () => window.matchMedia?.(REDUCE).matches ?? false;

export function useRimPause() {
  const [paused, setPaused] = useState(stored);
  // The system setting already holds the rim still, so there is no control.
  const reduced = useSyncExternalStore(onReduce, isReduced, () => false);
  const toggle = () => {
    const next = !paused;
    setPaused(next);
    try {
      if (next) localStorage.setItem(KEY, "1");
      else localStorage.removeItem(KEY);
    } catch {
      // Storage blocked: the choice lasts while this page stays open.
    }
  };
  return { paused, reduced, toggle };
}
