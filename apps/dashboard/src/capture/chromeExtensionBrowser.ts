import { CHROME_EXTENSION_STORE_URL } from "@oa/shared";
import {
  type BrowserPlatformInfo,
  isEmbeddedDesktopApp,
} from "../library/desktopPlatform";

export interface ChromeExtensionBrowserInfo extends BrowserPlatformInfo {
  userAgentData?: BrowserPlatformInfo["userAgentData"] & {
    mobile?: boolean;
    brands?: ReadonlyArray<{ brand: string; version: string }>;
  };
}

const MOBILE_UA_RE =
  /iPhone|iPad|iPod|Android|Mobile|Windows Phone|CriOS\/|FxiOS\/|EdgiOS\/|OPiOS\//i;

const CHROMIUM_BRAND_RE =
  /\b(?:Chromium|Google Chrome|Microsoft Edge|Brave|Opera)\b/i;

const CHROMIUM_UA_RE = /\b(?:Chrome|Chromium|HeadlessChrome)\/\d/i;

/**
 * True only on a desktop/laptop computer running Chrome or a Chromium-based
 * browser that can install Chrome extensions (Chrome, Chromium, Edge, Brave,
 * Arc, Vivaldi, Opera). Returns false on mobile/tablet (including iPadOS
 * desktop-mode Safari), Firefox, Safari, and the embedded Open Artifacts
 * Desktop app (Electron / `window.oaDesktop`). (#6011)
 */
export function canRunChromeExtension(
  browser: ChromeExtensionBrowserInfo | undefined = typeof navigator !==
  "undefined"
    ? (navigator as unknown as ChromeExtensionBrowserInfo)
    : undefined,
  win: { oaDesktop?: unknown } | undefined = typeof window !== "undefined"
    ? window
    : undefined,
): boolean {
  if (!browser || isEmbeddedDesktopApp(browser, win)) return false;

  const {
    userAgent = "",
    platform = "",
    maxTouchPoints = 0,
    userAgentData,
  } = browser;
  if (userAgentData?.mobile === true) return false;
  if (MOBILE_UA_RE.test(userAgent)) return false;

  // iPadOS Safari reports "MacIntel" with touch points > 1.
  const osHint = userAgentData?.platform || platform || "";
  if (/Mac/i.test(osHint) && maxTouchPoints > 1) return false;

  if (/\bFirefox\//i.test(userAgent)) return false;
  if (/\bSafari\//i.test(userAgent) && !CHROMIUM_UA_RE.test(userAgent)) {
    return false;
  }

  if (Array.isArray(userAgentData?.brands) && userAgentData.brands.length > 0) {
    if (userAgentData.brands.some((b) => /Electron/i.test(b.brand))) {
      return false;
    }
    if (userAgentData.brands.some((b) => CHROMIUM_BRAND_RE.test(b.brand))) {
      return true;
    }
  }

  return CHROMIUM_UA_RE.test(userAgent);
}

/** Opens the Chrome Web Store listing in a new tab with noopener/noreferrer. */
export function openChromeExtensionStore(): void {
  window.open(CHROME_EXTENSION_STORE_URL, "_blank", "noopener,noreferrer");
}
