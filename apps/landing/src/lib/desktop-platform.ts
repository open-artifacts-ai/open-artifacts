import type { InstallerId } from "./desktop-release";

interface BrowserInfo {
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
  userAgentData?: {
    platform: string;
    getHighEntropyValues?(
      keys: string[],
    ): Promise<{ architecture?: string; bitness?: string }>;
  };
}

export function isMac(browser: BrowserInfo) {
  return (
    /Mac/i.test(browser.userAgentData?.platform || browser.platform) &&
    browser.maxTouchPoints <= 1
  );
}

export async function desktopPlatform(
  browser: BrowserInfo,
): Promise<InstallerId | null> {
  const { userAgent, platform, userAgentData } = browser;
  const windows = /^Win/i.test(userAgentData?.platform || platform);
  if (!isMac(browser) && !windows) return null;

  const hints = await userAgentData
    ?.getHighEntropyValues?.(["architecture", "bitness"])
    .catch(() => undefined);
  if (hints?.bitness === "32") return null;
  if (windows) {
    if (hints?.architecture === "arm" || /ARM64|aarch64/i.test(userAgent))
      return null;
    return hints?.bitness === "64" || /Win64|x64|WOW64/i.test(userAgent)
      ? "win-x64"
      : null;
  }
  if (hints?.architecture === "arm") return "mac-arm64";
  if (hints?.architecture === "x86") return "mac-x64";
  // MacIntel and "Intel Mac OS X" are also reported on Apple Silicon.
  // Leave the choice to the visitor when the browser withholds the chip.
  if (/arm64|aarch64/i.test(userAgent)) return "mac-arm64";
  if (/x86_64|x64/i.test(userAgent)) return "mac-x64";
  return null;
}
