type PlatformNavigator = {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
};

export const isMacPlatform = (
  nav: PlatformNavigator | undefined = typeof navigator !== "undefined"
    ? (navigator as PlatformNavigator)
    : undefined,
): boolean => {
  if (!nav) return false;
  const platform = nav.userAgentData?.platform || nav.platform;
  if (platform) return /mac|darwin|iphone|ipad|ipod|\bios\b/i.test(platform);
  return /macintosh|mac os|iphone|ipad|ipod/i.test(nav.userAgent ?? "");
};

export function isPlatformShortcut(
  e: Pick<
    KeyboardEvent,
    "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey"
  > & { isComposing?: boolean },
  key: string,
  mac: boolean = isMacPlatform(),
): boolean {
  return (
    !e.isComposing &&
    !e.altKey &&
    !e.shiftKey &&
    (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
    e.key.toLowerCase() === key
  );
}

/** Leave Ctrl+K to native text editing on macOS, including inside frames. */
export function isPaletteKey(e: KeyboardEvent): boolean {
  return isPlatformShortcut(e, "k");
}

export const NAV_SHORTCUT: Record<string, string[]> = {
  library: ["G", "L"],
  inbox: ["G", "I"],
  decisions: ["G", "D"],
  agents: ["G", "A"],
  settings: ["G", "S"],
};

export function isNavigationKey(key: unknown): key is string {
  return Object.values(NAV_SHORTCUT).some((chord) => chord[1] === key);
}

export const EDITABLE =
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

/** Recognize the whole chord in the document that owns keyboard focus. */
export function listenForChords(
  onChord: (key: string) => boolean,
  capture = false,
) {
  let until = 0;
  const reset = () => {
    until = 0;
  };
  const keydown = (e: KeyboardEvent) => {
    if (e.key === "Shift") return;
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
      shortcutsBlocked(e.composedPath()[0] ?? e.target)
    )
      return;
    if (key === "G") {
      until = now + 800;
      return;
    }
    if (!isNavigationKey(key) || !onChord(key)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener("keydown", keydown, capture);
  window.addEventListener("blur", reset);
  window.addEventListener("pointerdown", reset, true);
  return () => {
    window.removeEventListener("keydown", keydown, capture);
    window.removeEventListener("blur", reset);
    window.removeEventListener("pointerdown", reset, true);
  };
}
