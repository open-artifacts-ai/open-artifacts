const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "ref_src",
  "ref_url",
]);

/**
 * Validates and normalizes an Open Artifacts instance URL.
 * Requires `https://`, except `http://localhost` or `http://127.0.0.1` for local dev.
 * Strips path/query/hash and trailing slash so only the origin is stored.
 */
export function validateInstanceUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Workspace address is required.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Workspace address must be a valid URL.");
  }

  if (parsed.username || parsed.password) {
    throw new Error("Workspace address must not include credentials.");
  }

  const isHttps = parsed.protocol === "https:";
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");

  if (!isHttps && !isLocalHttp) {
    throw new Error(
      "Workspace address must use https:// (http:// is only allowed for localhost or 127.0.0.1).",
    );
  }

  return parsed.origin;
}

/**
 * Normalizes a captured page URL for `normalizedUrl -> artifactId` tracking:
 * - Lowercases scheme and host
 * - Drops default ports (:80 for http, :443 for https)
 * - Drops URL fragment (#...)
 * - Strips common tracking query params (utm_*, fbclid, gclid, etc.)
 * - Sorts remaining query params deterministically
 * - Removes trailing slash on non-root paths
 */
export function normalizePageUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("Invalid page URL.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }

  parsed.hash = "";

  const kept: Array<[string, string]> = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lower = k.toLowerCase();
    if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) continue;
    kept.push([k, v]);
  }
  kept.sort(([aKey, aVal], [bKey, bVal]) =>
    aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey),
  );

  const nextSearch = new URLSearchParams();
  for (const [k, v] of kept) {
    nextSearch.append(k, v);
  }

  let pathname = parsed.pathname || "/";
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.replace(/\/+$/, "");
  }

  const query = nextSearch.toString();
  return `${parsed.origin}${pathname}${query ? `?${query}` : ""}`;
}

/**
 * Builds the composite key for URL -> artifactId mapping scoped per instance origin,
 * so switching instances never collides artifact IDs across servers.
 */
export function urlArtifactKey(
  instanceOrigin: string,
  pageUrl: string,
): string {
  return `${validateInstanceUrl(instanceOrigin)}::${normalizePageUrl(pageUrl)}`;
}

/**
 * Checks whether a candidate URL is strictly same-origin with the configured instance.
 * Prevents credentials from ever being sent to a different origin.
 */
export function isSameOrigin(
  instanceOrigin: string,
  targetUrl: string,
): boolean {
  try {
    return new URL(instanceOrigin).origin === new URL(targetUrl).origin;
  } catch {
    return false;
  }
}

/**
 * Validates that a target URL (e.g., signed upload URL or published artifact URL)
 * uses https: (or http://localhost / http://127.0.0.1 for local dev) and is
 * strictly same-origin with the configured Open Artifacts instance.
 */
export function assertInstanceTargetUrl(
  instanceOrigin: string,
  targetUrl: string,
  label = "URL",
): string {
  const safeOrigin = validateInstanceUrl(instanceOrigin);
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error(`Invalid ${label}: must be an absolute URL.`);
  }

  const isHttps = parsed.protocol === "https:";
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");

  if (!isHttps && !isLocalHttp) {
    throw new Error(
      `Refusing ${label} with unsafe protocol "${parsed.protocol}".`,
    );
  }

  if (parsed.origin !== safeOrigin) {
    throw new Error(
      `Refusing ${label} outside configured workspace origin (${safeOrigin}).`,
    );
  }

  return parsed.toString();
}
