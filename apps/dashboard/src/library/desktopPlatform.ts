export type DesktopTargetOs = "mac" | "win";

export type DesktopDownloadTarget = {
  os: DesktopTargetOs;
  installerId: "mac-arm64" | "mac-x64" | "win-x64" | null;
  downloadUrl: string;
  downloadLabel: "Download for Mac" | "Download for Windows";
  previewNote: string;
  analyticsOs: "macos_arm64" | "macos_x64" | "windows" | "other";
};

export interface BrowserPlatformInfo {
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
  userAgentData?: {
    platform?: string;
    getHighEntropyValues?(
      keys: string[],
    ): Promise<{ architecture?: string; bitness?: string }>;
  };
}

const DOWNLOAD_BASE = "https://open-artifacts.com/download/";

export function isEmbeddedDesktopApp(
  nav: Pick<BrowserPlatformInfo, "userAgent"> | undefined = typeof navigator !==
  "undefined"
    ? navigator
    : undefined,
  win: { oaDesktop?: unknown } | undefined = typeof window !== "undefined"
    ? window
    : undefined,
): boolean {
  if (win?.oaDesktop) return true;
  if (nav && /\bElectron\//i.test(nav.userAgent)) return true;
  return false;
}

/**
 * Synchronous OS detection for Desktop-first onboarding surfaces (#5851).
 * Returns a macOS or Windows download target only for supported desktop browsers;
 * returns `null` for Linux, ChromeOS, iPhone, iPad, Android, mobile, unsupported
 * Windows architectures (ARM64), and embedded Open Artifacts Desktop windows.
 * Never offers a macOS `.dmg` to Windows, Linux, or mobile visitors.
 */
export function detectDesktopDownloadTarget(
  browser: BrowserPlatformInfo | undefined = typeof navigator !== "undefined"
    ? (navigator as unknown as BrowserPlatformInfo)
    : undefined,
  hints?: { architecture?: string; bitness?: string },
  win: { oaDesktop?: unknown } | undefined = typeof window !== "undefined"
    ? window
    : undefined,
): DesktopDownloadTarget | null {
  if (!browser || isEmbeddedDesktopApp(browser, win)) return null;

  const { userAgent, platform, maxTouchPoints, userAgentData } = browser;
  if (/iPhone|iPad|iPod|Android|Mobile|Windows Phone/i.test(userAgent)) {
    return null;
  }

  const osHint = userAgentData?.platform || platform || "";

  if (/Mac/i.test(osHint)) {
    // iPadOS Safari reports "MacIntel" with touch points > 1.
    if (maxTouchPoints > 1) return null;

    let installerId: "mac-arm64" | "mac-x64" | null = null;
    let analyticsOs: "macos_arm64" | "macos_x64" | "other" = "other";
    if (hints?.architecture === "arm" || /arm64|aarch64/i.test(userAgent)) {
      installerId = "mac-arm64";
      analyticsOs = "macos_arm64";
    } else if (hints?.architecture === "x86" || /x86_64|x64/i.test(userAgent)) {
      installerId = "mac-x64";
      analyticsOs = "macos_x64";
    }

    return {
      os: "mac",
      installerId,
      downloadUrl: installerId
        ? `${DOWNLOAD_BASE}?installer=${installerId}`
        : DOWNLOAD_BASE,
      downloadLabel: "Download for Mac",
      previewNote:
        "Unsigned preview. Your Mac will ask you to confirm before it opens.",
      analyticsOs,
    };
  }

  if (/^Win/i.test(osHint) || /Windows NT/i.test(userAgent)) {
    if (
      hints?.bitness === "32" ||
      hints?.architecture === "arm" ||
      /ARM64|aarch64/i.test(userAgent)
    ) {
      return null;
    }
    return {
      os: "win",
      installerId: "win-x64",
      downloadUrl: `${DOWNLOAD_BASE}?installer=win-x64`,
      downloadLabel: "Download for Windows",
      previewNote:
        "Unsigned preview. Windows will ask you to confirm before it opens.",
      analyticsOs: "windows",
    };
  }

  return null;
}

/**
 * Resolves high-entropy architecture/bitness hints asynchronously when available
 * so Chromium on Apple Silicon gets `?installer=mac-arm64` directly.
 */
export async function resolveDesktopDownloadTarget(
  browser: BrowserPlatformInfo | undefined = typeof navigator !== "undefined"
    ? (navigator as unknown as BrowserPlatformInfo)
    : undefined,
  win: { oaDesktop?: unknown } | undefined = typeof window !== "undefined"
    ? window
    : undefined,
): Promise<DesktopDownloadTarget | null> {
  if (!browser) return null;
  const hints = await browser.userAgentData
    ?.getHighEntropyValues?.(["architecture", "bitness"])
    .catch(() => undefined);
  return detectDesktopDownloadTarget(browser, hints, win);
}
