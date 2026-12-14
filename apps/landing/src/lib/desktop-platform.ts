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

export function isWindows(browser: BrowserInfo) {
  return /^Win/i.test(browser.userAgentData?.platform || browser.platform);
}

export async function desktopPlatform(
  browser: BrowserInfo,
): Promise<InstallerId | null> {
  const { userAgent, platform, maxTouchPoints, userAgentData } = browser;
  const os = userAgentData?.platform || platform;
  const mac = /Mac/i.test(os) && maxTouchPoints <= 1;
  const windows = isWindows(browser);
  if (!mac && !windows) return null;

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
