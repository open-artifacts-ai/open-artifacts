import { APP_COMMAND_PALETTE_FLAG, INBOX_SEARCH_V2_FLAG } from "@oa/shared";
import { useEffect, useSyncExternalStore } from "react";
import { useFlag } from "../api/useFlag";
import { navItems } from "../palette/groups";

const KEY = "oa:shortcuts";
const CHANGE = "oa:shortcuts-changed";

function readEnabled() {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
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

export function useShortcutsEnabled() {
  const rollout = useFlag(APP_COMMAND_PALETTE_FLAG);
  const enabled = useSyncExternalStore(subscribe, readEnabled, () => true);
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

const EDITABLE =
  'input, textarea, select, [contenteditable], [role="textbox"], .ProseMirror, .tiptap, .cm-editor, .CodeMirror';
const OVERLAY = [
  "dialog[open]",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="popover-content"]',
  "[data-inbox-save-popover]",
  "[data-chip-popover]",
  "[data-bottom-sheet]",
  '[data-radix-popper-content-wrapper] [data-state="open"]:not([role="tooltip"])',
].join(", ");

export function shortcutsBlocked(target: EventTarget | null) {
  if (
    (target instanceof Element && target.closest(EDITABLE)) ||
    document.activeElement?.closest(EDITABLE)
  )
    return true;
  if (
    typeof CSS !== "undefined" &&
    CSS.supports?.("selector(:popover-open)") &&
    document.querySelector(":popover-open")
  )
    return true;
  return Array.from(document.querySelectorAll(OVERLAY)).some(
    (el) =>
      !el.closest(
        '[hidden], [aria-hidden="true"], [data-state="closed"], dialog:not([open])',
      ) &&
      (el.checkVisibility?.() ?? true),
  );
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
  let until = 0;
  const reset = () => {
    until = 0;
  };
  const keydown = (e: KeyboardEvent) => {
    const key = e.key.toUpperCase();
    const now = performance.now();
    const pending = now < until;
    reset();
    if (
      (!pending && key !== "G") ||
      e.defaultPrevented ||
      e.repeat ||
      e.isComposing ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      e.shiftKey ||
      shortcutsBlocked(e.target)
    )
      return;
    if (key === "G") {
      until = now + 800;
      return;
    }
    const match = destinations.find((item) => item.shortcut?.[1] === key);
    if (!match?.href) return;
    e.preventDefault();
    e.stopPropagation();
    go(match.href);
  };
  window.addEventListener("keydown", keydown, true);
  window.addEventListener("blur", reset);
  window.addEventListener("pointerdown", reset, true);
  return () => {
    window.removeEventListener("keydown", keydown, true);
    window.removeEventListener("blur", reset);
    window.removeEventListener("pointerdown", reset, true);
  };
}

export function useNavigationShortcuts(
  member: boolean,
  bus: boolean,
  navigate: (options: { href: string }) => void,
) {
  const rollout = useFlag(APP_COMMAND_PALETTE_FLAG);
  const enabled = useShortcutsEnabled();
  const decisions = useFlag("asks.phase2");
  const search = useFlag(INBOX_SEARCH_V2_FLAG);
  useEffect(() => {
    if (member && rollout && enabled)
      return listenForNavigation(
        (href) => navigate({ href }),
        bus,
        decisions && search,
      );
  }, [member, rollout, enabled, bus, decisions, search, navigate]);
}
