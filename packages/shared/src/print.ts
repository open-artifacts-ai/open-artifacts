import { isMacPlatform, isPlatformShortcut } from "./navigation-shortcuts.js";

export type PrintShortcutOptions = {
  /** Override platform detection (defaults to `isMacPlatform()`). */
  isMac?: () => boolean;
};

/**
 * Match the platform print shortcut while leaving Ctrl+P untouched on Apple
 * platforms (macOS / iOS / iPadOS) for native Cocoa/Emacs up-line navigation.
 */
export function isPrintShortcut(
  event: Pick<
    KeyboardEvent,
    "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey"
  > & { isComposing?: boolean },
  mac: boolean = isMacPlatform(),
): boolean {
  return isPlatformShortcut(event, "p", mac);
}

/** Route the browser print shortcut while a viewer or its artifact owns focus. */
export function onPrintShortcut(
  print: () => void,
  options?: PrintShortcutOptions,
): () => void {
  const isMac = options?.isMac ?? isMacPlatform;
  const onKey = (event: KeyboardEvent) => {
    if (!isPrintShortcut(event, isMac())) return;
    event.preventDefault();
    if (!event.repeat) print();
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
