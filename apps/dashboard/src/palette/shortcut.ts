// #4513: which Cmd/Ctrl+K belongs to the palette.
import type { Editor } from "@tiptap/core";

export const isMacPlatform = (): boolean =>
  typeof navigator !== "undefined" &&
  /mac|iphone|ipad|ipod/i.test(
    (navigator as Navigator & { userAgentData?: { platform?: string } })
      .userAgentData?.platform ??
      navigator.platform ??
      "",
  );

export const isPaletteKey = (e: KeyboardEvent): boolean =>
  (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k";

/** The link form's own field: Cmd/Ctrl+K there is still Insert Link. */
export const inLinkEdit = (target: EventTarget | null): boolean =>
  target instanceof Element &&
  target.closest('input[aria-label="Link URL"]') !== null;

/**
 * Does the Tiptap editor keep Cmd/Ctrl+K for Insert Link? With the palette off
 * it always does (as before). With it on, only while text is selected or the
 * cursor is on a link; Cmd/Ctrl+Shift+K always opens the palette.
 */
export function editorKeepsLinkKey(
  editor: Editor,
  e: KeyboardEvent,
  paletteOn: boolean,
): boolean {
  if (!paletteOn) return true;
  if (e.shiftKey) return false;
  return !editor.state.selection.empty || editor.isActive("link");
}
