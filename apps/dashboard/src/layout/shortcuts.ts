import {
  APP_COMMAND_PALETTE_FLAG,
  INBOX_SEARCH_V2_FLAG,
  listenForChords,
  shortcutsBlocked,
} from "@oa/shared";
import { useEffect, useSyncExternalStore } from "react";
import { useFlag } from "../api/useFlag";
import { navItems } from "../palette/groups";

export { shortcutsBlocked };

const KEY = "oa:shortcuts";
const CHANGE = "oa:shortcuts-changed";

function readEnabled() {
  try {
    return localStorage.getItem(KEY) === "on";
  } catch {
    return false;
  }
}

function subscribe(notify: () => void) {
  const storage = (e: StorageEvent) => {
    if (e.key === KEY || e.key === null) notify();
  };
  window.addEventListener("storage", storage);
  window.addEventListener(CHANGE, notify);
  return () => {
    window.removeEventListener("storage", storage);
    window.removeEventListener(CHANGE, notify);
  };
}

function usePreference() {
  return useSyncExternalStore(subscribe, readEnabled, () => false);
}

export function usePaletteEnabled() {
  const rollout = useFlag(APP_COMMAND_PALETTE_FLAG);
  const enabled = usePreference();
  return rollout && enabled;
}

export function useShortcutsEnabled() {
  const rollout = useFlag(APP_COMMAND_PALETTE_FLAG);
  const enabled = usePreference();
  // Before rollout, keep the existing Inbox and Library shortcuts.
  return !rollout || enabled;
}

export function setShortcutsEnabled(enabled: boolean) {
  try {
    localStorage.setItem(KEY, enabled ? "on" : "off");
  } catch {
    return false;
  }
  // The browser only sends storage events to the other tabs.
  window.dispatchEvent(new Event(CHANGE));
  return true;
}

const FRAME_CHORD = "oa:frame-chord";

/** The frame supplies only the key. The active layout owns access and routing. */
export function frameChord(frame: HTMLIFrameElement, key: string) {
  if (document.activeElement === frame && !shortcutsBlocked(frame))
    window.dispatchEvent(new CustomEvent(FRAME_CHORD, { detail: key }));
}

/** Capture the second key before a focused Library card can interpret S as Share. */
export function listenForNavigation(
  go: (href: string) => void,
  canUseBus: boolean,
  decisionsEnabled: boolean,
) {
  const destinations = navItems({
    guest: false,
    canUseBus,
    decisionsEnabled,
    memoryEnabled: false,
  });
  const follow = (key: string) => {
    const match = destinations.find((item) => item.shortcut?.[1] === key);
    if (!match?.href) return false;
    go(match.href);
    return true;
  };
  const stop = listenForChords(follow, true);
  const fromFrame = (e: Event) => follow((e as CustomEvent<string>).detail);
  window.addEventListener(FRAME_CHORD, fromFrame);
  return () => {
    stop();
    window.removeEventListener(FRAME_CHORD, fromFrame);
  };
}

export function useNavigationShortcuts(
  member: boolean,
  bus: boolean,
  navigate: (options: { href: string }) => void,
) {
  const enabled = usePaletteEnabled();
  const decisions = useFlag("asks.phase2");
  const search = useFlag(INBOX_SEARCH_V2_FLAG);
  useEffect(() => {
    if (member && enabled)
      return listenForNavigation(
        (href) => navigate({ href }),
        bus,
        decisions && search,
      );
  }, [member, enabled, bus, decisions, search, navigate]);
}
