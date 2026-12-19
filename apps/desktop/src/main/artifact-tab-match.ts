import type { DesktopTabSummary } from "./tab-manager.ts";

const ARTIFACT_PATH_RE = /^\/a\/([a-zA-Z0-9_-]{1,128})(?:\/v\/([1-9]\d*))?$/;
const HASH_THREAD_RE = /^#?thread-(.+)$/;

export interface CanonicalArtifactUrl {
  readonly origin: string;
  readonly artifactId: string;
  readonly version: number | null;
  readonly thread: string | null;
  readonly comment: string | null;
}

export type ArtifactUrlComparison =
  | { readonly kind: "none" }
  | { readonly kind: "exact" }
  | { readonly kind: "same-artifact"; readonly sameVersion: boolean };

export interface SameArtifactTabCandidate {
  readonly tab: DesktopTabSummary;
  readonly sameVersion: boolean;
}

export interface ArtifactTabMatchPlan {
  readonly exact: DesktopTabSummary | null;
  readonly sameArtifact: readonly SameArtifactTabCandidate[];
}

function parseHashThread(hash: string): string | null {
  const match = HASH_THREAD_RE.exec(hash);
  if (!match?.[1]) return null;
  try {
    const decoded = decodeURIComponent(match[1]).trim();
    return decoded || null;
  } catch {
    const raw = match[1].trim();
    return raw || null;
  }
}

/**
 * Parses a canonical Open Artifacts viewer URL (`/a/<id>` or `/a/<id>/v/<n>`),
 * normalizing trailing slashes, default ports, hostname casing, and `thread` /
 * `comment` targets while ignoring unrelated query parameters and parameter order.
 * Returns `null` for non-artifact routes, credentials, non-HTTP(S) schemes, or
 * specialized subroutes (`/full`, `/presenter`, `/diff/...`).
 */
export function parseCanonicalArtifactUrl(
  rawUrl: string,
): CanonicalArtifactUrl | null {
  const url = URL.parse(rawUrl);
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  ) {
    return null;
  }
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  const match = ARTIFACT_PATH_RE.exec(normalizedPath);
  if (!match?.[1]) return null;
  let version: number | null = null;
  if (match[2] !== undefined) {
    const parsedVersion = Number(match[2]);
    if (!Number.isSafeInteger(parsedVersion) || parsedVersion < 1) return null;
    version = parsedVersion;
  }
  const thread =
    url.searchParams.get("thread")?.trim() || parseHashThread(url.hash);
  const comment = url.searchParams.get("comment")?.trim() || null;
  return {
    origin: url.origin,
    artifactId: match[1],
    version,
    thread,
    comment,
  };
}

/**
 * Compares an open tab's URL against a notification/target artifact URL using
 * strict origin equality and canonical artifact/thread/comment identity.
 */
export function compareArtifactUrls(
  tabUrl: string,
  targetUrl: string,
): ArtifactUrlComparison {
  const tab = parseCanonicalArtifactUrl(tabUrl);
  const target = parseCanonicalArtifactUrl(targetUrl);
  if (!tab || !target) return { kind: "none" };
  if (tab.origin !== target.origin || tab.artifactId !== target.artifactId) {
    return { kind: "none" };
  }
  const sameVersion = tab.version === target.version;
  if (
    sameVersion &&
    tab.thread === target.thread &&
    tab.comment === target.comment
  ) {
    return { kind: "exact" };
  }
  return { kind: "same-artifact", sameVersion };
}

/**
 * Matches a target artifact URL against all open server tabs (including the
 * pinned Home tab). Returns the best live exact match (if any) and a priority-
 * ordered list of same-artifact fallback candidates (clean tabs first, same
 * version first, non-failed first, active tab first).
 */
export function matchArtifactTabs(
  tabs: readonly DesktopTabSummary[],
  targetUrl: string,
  activeTabId?: string,
): ArtifactTabMatchPlan {
  const target = parseCanonicalArtifactUrl(targetUrl);
  if (!target) return { exact: null, sameArtifact: [] };

  let exact: DesktopTabSummary | null = null;
  const sameArtifact: Array<SameArtifactTabCandidate & { order: number }> = [];

  for (let order = 0; order < tabs.length; order++) {
    const tab = tabs[order] as DesktopTabSummary;
    if (tab.zone !== "server") continue;
    const parsed = parseCanonicalArtifactUrl(tab.url);
    if (
      !parsed ||
      parsed.origin !== target.origin ||
      parsed.artifactId !== target.artifactId
    ) {
      continue;
    }
    const sameVersion = parsed.version === target.version;
    const isExact =
      sameVersion &&
      parsed.thread === target.thread &&
      parsed.comment === target.comment;
    if (isExact && !tab.loadFailed) {
      if (!exact || tab.id === activeTabId) exact = tab;
      continue;
    }
    sameArtifact.push({ tab, sameVersion, order });
  }

  sameArtifact.sort((a, b) => {
    if (a.tab.dirty !== b.tab.dirty) return a.tab.dirty ? 1 : -1;
    if (a.sameVersion !== b.sameVersion) return a.sameVersion ? -1 : 1;
    const aFailed = Boolean(a.tab.loadFailed);
    const bFailed = Boolean(b.tab.loadFailed);
    if (aFailed !== bFailed) return aFailed ? 1 : -1;
    const aActive = a.tab.id === activeTabId;
    const bActive = b.tab.id === activeTabId;
    if (aActive !== bActive) return aActive ? -1 : 1;
    return a.order - b.order;
  });

  return {
    exact,
    sameArtifact: sameArtifact.map(({ tab, sameVersion }) => ({
      tab,
      sameVersion,
    })),
  };
}

/**
 * Builds a self-contained in-page navigation script for Electron's
 * `webContents.executeJavaScript` when jumping between threads/comments on the
 * exact same artifact and version without triggering a full document reload.
 * Returns `null` unless both URLs share identical canonical origin, artifactId,
 * and version.
 */
export function buildInPageArtifactJumpScript(
  currentUrl: string,
  targetUrl: string,
): string | null {
  const current = parseCanonicalArtifactUrl(currentUrl);
  const target = parseCanonicalArtifactUrl(targetUrl);
  if (
    !current ||
    !target ||
    current.origin !== target.origin ||
    current.artifactId !== target.artifactId ||
    current.version !== target.version
  ) {
    return null;
  }
  const currentParsed = URL.parse(currentUrl);
  const targetParsed = URL.parse(targetUrl);
  if (
    !currentParsed ||
    !targetParsed ||
    targetParsed.username ||
    targetParsed.password ||
    !targetParsed.pathname.startsWith("/a/")
  ) {
    return null;
  }
  const currentPath = currentParsed.pathname.replace(/\/+$/, "");
  const nextHref = `${targetParsed.pathname}${targetParsed.search}${targetParsed.hash}`;
  return `(()=>{if(window.location.origin!==${JSON.stringify(current.origin)})return false;if(window.location.pathname.replace(/\\/+$/,"")!==${JSON.stringify(currentPath)})return false;const s=window.history.state;if(!s||typeof s!=="object"||(!("__TSR_key" in s)&&!("__TSR_index" in s)))return false;const next={...s,__TSR_index:(typeof s.__TSR_index==="number"?s.__TSR_index:0)+1};window.history.pushState(next,"",${JSON.stringify(nextHref)});return true;})()`;
}
