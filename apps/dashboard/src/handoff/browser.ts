import { safeNext } from "../auth/safeNext";
import { isIos } from "../foryou/push";

export const AUTO_OPEN = "oa.desktop.autoOpen";
export const WEB_STAY_SESSION = "oa.desktop.webStay";
export const POST_LOGIN_HANDOFF = "oa.desktop.postLogin";
export const AUTO_FALLBACK_MS = 4_000;

export function readAutoOpen() {
  try {
    return localStorage.getItem(AUTO_OPEN) === "true";
  } catch {
    return false;
  }
}

export function writeAutoOpen(next: boolean) {
  try {
    localStorage.setItem(AUTO_OPEN, String(next));
    if (next) clearWebStay();
    return true;
  } catch {
    return false;
  }
}

export function hasWebBypass(search: string) {
  return new URLSearchParams(search).get("web") === "1";
}

export function readWebStay() {
  try {
    return sessionStorage.getItem(WEB_STAY_SESSION) === "1";
  } catch {
    return false;
  }
}

export function markWebStay() {
  try {
    sessionStorage.setItem(WEB_STAY_SESSION, "1");
  } catch {
    // Session storage unavailable.
  }
}

export function clearWebStay() {
  try {
    sessionStorage.removeItem(WEB_STAY_SESSION);
  } catch {
    // Session storage unavailable.
  }
}

export function normalizePostLoginTarget(raw: string): string | null {
  const safe = safeNext(raw);
  try {
    const url = new URL(safe, "https://oa.invalid");
    const pathname =
      url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
    return `${pathname}${url.search}`;
  } catch {
    return null;
  }
}

export function markPostLoginHandoff(next: string) {
  const target = normalizePostLoginTarget(next);
  if (!target) return;
  try {
    sessionStorage.setItem(POST_LOGIN_HANDOFF, target);
  } catch {
    // Session storage unavailable.
  }
}

export function readPostLoginHandoff(): string | null {
  try {
    const value = sessionStorage.getItem(POST_LOGIN_HANDOFF);
    return value?.startsWith("/") ? value : null;
  } catch {
    return null;
  }
}

export function hasPostLoginHandoff() {
  return readPostLoginHandoff() !== null;
}

function isBackForwardNavigation() {
  try {
    const nav = performance.getEntriesByType("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined;
    return nav?.type === "back_forward";
  } catch {
    return false;
  }
}

export function matchesPostLoginHandoff(pathname: string, search: string) {
  if (isBackForwardNavigation()) return false;
  const expected = readPostLoginHandoff();
  if (!expected) return false;
  const actual = normalizePostLoginTarget(`${pathname}${search}`);
  return actual !== null && actual === expected;
}

export function clearPostLoginHandoff() {
  try {
    sessionStorage.removeItem(POST_LOGIN_HANDOFF);
  } catch {
    // Session storage unavailable.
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
  if (/^\/(?:(?:mine|shared|team)\/?)?$/i.test(path)) return "library";
  if (/^\/inbox(?:\/|$)/i.test(path)) return "inbox";
  if (/^\/(?:f|folders)\/[^/]+\/?$/i.test(path)) return "folder";
  if (/^\/a\/[^/]+/i.test(path)) return "artifact";
  if (/^\/(?:@|%40)[^/]+\/[^/]+\/?$/i.test(path)) return "slug";
  return null;
}

export type HandoffDestination = NonNullable<ReturnType<typeof destination>>;

/**
 * Keep the existing manual "Open in app" button strictly on the Viewer, Folder,
 * and Inbox surfaces where it already exists (#6092: zero new Library chrome).
 */
export function isManualButtonDestination(
  kind: HandoffDestination | null,
): kind is Exclude<HandoffDestination, "library"> {
  return kind !== null && kind !== "library";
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
