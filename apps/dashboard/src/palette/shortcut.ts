// #4513: which Cmd/Ctrl+K belongs to the palette.

import { isPaletteKey } from "@oa/shared";
import type { Editor } from "@tiptap/core";

export { isMacPlatform, isPaletteKey } from "@oa/shared";

/** The link form's own field: Cmd/Ctrl+K there is still Insert Link. */
export const inLinkEdit = (target: EventTarget | null): boolean =>
  target instanceof Element &&
  target.closest('input[aria-label="Link URL"]') !== null;

/**
 * Does the Tiptap editor keep Cmd/Ctrl+K for Insert Link? With the palette off
 * it always does (as before). With it on, only while text is selected or the
 * cursor is on a link.
 */
export function editorKeepsLinkKey(
  editor: Editor,
  e: KeyboardEvent,
  paletteOn: boolean,
): boolean {
  if (!isPaletteKey(e)) return false;
  if (!paletteOn) return true;
  return !editor.state.selection.empty || editor.isActive("link");
}
