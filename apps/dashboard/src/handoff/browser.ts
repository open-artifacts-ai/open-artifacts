import { isIos } from "../foryou/push";

export const AUTO_OPEN = "oa.desktop.autoOpen";

export function readAutoOpen() {
  try {
    return localStorage.getItem(AUTO_OPEN) === "true";
  } catch {
    return false;
  }
}

export function handoffPlatform(
  hostname: string,
  hosted: boolean,
  {
    userAgent,
    platform,
    maxTouchPoints,
  }: Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints">,
) {
  // Electron can load the workspace before its authenticated P31 bridge arrives.
  if (/\bElectron\//i.test(userAgent)) return null;
  if (isIos(userAgent, platform, maxTouchPoints)) {
    const safari =
      /Version\/.*Safari\//.test(userAgent) &&
      !/(CriOS|FxiOS|EdgiOS|OPiOS)\//i.test(userAgent);
    return safari && !hosted && !/(^|\.)open-artifacts\.app$/i.test(hostname)
      ? "ios"
      : null;
  }
  return /Android|Mobile|Windows Phone/i.test(userAgent) ? null : "desktop";
}

export function destination(path: string) {
  if (/^\/inbox(?:\/|$)/i.test(path)) return "inbox";
  if (/^\/(?:f|folders)\/[^/]+\/?$/i.test(path)) return "folder";
  if (/^\/a\/[^/]+/i.test(path)) return "artifact";
  if (/^\/(?:@|%40)[^/]+\/[^/]+\/?$/i.test(path)) return "slug";
  return null;
}

export function appLink(url: URL, dev = false) {
  const local =
    dev &&
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (!local && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    !destination(url.pathname)
  )
    return null;
  return `open-artifacts://open?url=${encodeURIComponent(url.href)}`;
}

export function launch() {
  // Only ever forward the address bar, never a return URL or an artifact-provided link.
  const link = appLink(new URL(location.href), import.meta.env.DEV);
  if (!link || window.oaDesktop) return;
  const anchor = document.createElement("a");
  anchor.href = link;
  anchor.click();
}
