import type { DesktopOs } from "./types.ts";

export type NativeChrome = "mac" | null;

/**
 * Says whether the operating system draws the window buttons itself.
 *
 * Inside the macOS Electron window the real close, minimize and zoom buttons
 * sit over the title bar, so the renderer must not draw its own. In a plain
 * browser (previews and visual proof) there are no real buttons and the drawn
 * ones stay.
 */
export function detectNativeChrome(os: DesktopOs): NativeChrome {
  if (
    os !== "mac" ||
    typeof navigator === "undefined" ||
    !/Macintosh/i.test(navigator.userAgent)
  )
    return null;
  return /\bElectron\//.test(navigator.userAgent ?? "") ? "mac" : null;
}
