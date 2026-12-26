/** Chrome extension origin format: 32 lowercase characters in `a`–`p`. */
export const CHROME_EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;

/** Firefox WebExtension origin format: lowercase RFC 4122 UUID. */
export const FIREFOX_EXTENSION_ORIGIN =
  /^moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Valid single DNS host label (1-63 lowercase alphanumerics/hyphens, no
 * leading/trailing hyphen) for Chrome (`*.chromiumapp.org`) and Firefox
 * (`*.extensions.allizom.org`) extension OAuth redirect domains.
 */
const EXTENSION_HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters in redirect URIs
const REDIRECT_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export type ExtensionRedirectKind = "chrome" | "firefox";

export type ExtensionRedirectValidation =
  | { ok: true; kind: ExtensionRedirectKind; url: URL }
  | { ok: false; reason: string };

/** Returns true for valid Chrome or Firefox browser-extension `Origin` headers. */
export function isAllowedExtensionOrigin(origin: string): boolean {
  return (
    CHROME_EXTENSION_ORIGIN.test(origin) ||
    FIREFOX_EXTENSION_ORIGIN.test(origin)
  );
}

/**
 * Detects whether a hostname targets (or attempts to spoof) a browser extension
 * OAuth redirect domain (`chromiumapp.org` or `extensions.allizom.org`).
 */
export function isExtensionRedirectDomain(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "chromiumapp.org" ||
    host.endsWith(".chromiumapp.org") ||
    host.includes(".chromiumapp.org.") ||
    host.startsWith("chromiumapp.org.") ||
    host === "extensions.allizom.org" ||
    host.endsWith(".extensions.allizom.org") ||
    host.includes(".extensions.allizom.org.") ||
    host.startsWith("extensions.allizom.org.")
  );
}

/**
 * Strictly validates a browser extension OAuth redirect URI:
 * - Chrome:  `https://<valid-host-label>.chromiumapp.org/...`
 * - Firefox: `https://<valid-host-label>.extensions.allizom.org/...`
 *
 * Fails closed on non-HTTPS schemes, userinfo, non-default ports, fragments,
 * nested subdomains, bare domains, suffix spoofing, control characters,
 * backslashes, or raw/percent-encoded path traversal segments.
 */
export function validateExtensionRedirectUri(
  raw: string,
): ExtensionRedirectValidation {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, reason: "Extension redirect URI is required." };
  }
  const trimmed = raw.trim();
  if (REDIRECT_CONTROL_CHAR_RE.test(trimmed)) {
    return {
      ok: false,
      reason: "Extension redirect URI contains control characters.",
    };
  }
  if (trimmed.includes("#") || trimmed.includes("\\")) {
    return {
      ok: false,
      reason: "Extension redirect URI contains disallowed characters.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Extension redirect URI must be a valid URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Extension redirect URI must use https://." };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "Extension redirect URI must not include userinfo.",
    };
  }
  if (parsed.port !== "") {
    return {
      ok: false,
      reason: "Extension redirect URI must not specify a port.",
    };
  }

  const afterScheme = trimmed.slice(trimmed.indexOf("://") + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const rawAuthority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (rawAuthority.includes("@")) {
    return {
      ok: false,
      reason: "Extension redirect URI must not include userinfo.",
    };
  }
  if (!/^[a-z0-9.-]+$/i.test(rawAuthority)) {
    return {
      ok: false,
      reason: "Extension redirect URI host contains disallowed characters.",
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (rawAuthority.toLowerCase() !== host) {
    return {
      ok: false,
      reason: "Extension redirect URI host must be canonical ASCII.",
    };
  }
  let kind: ExtensionRedirectKind | null = null;
  let suffix = "";
  if (host.endsWith(".chromiumapp.org")) {
    kind = "chrome";
    suffix = ".chromiumapp.org";
  } else if (host.endsWith(".extensions.allizom.org")) {
    kind = "firefox";
    suffix = ".extensions.allizom.org";
  }
  if (!kind) {
    return {
      ok: false,
      reason:
        "Extension redirect URI must use *.chromiumapp.org or *.extensions.allizom.org.",
    };
  }

  const label = host.slice(0, host.length - suffix.length);
  if (!EXTENSION_HOST_LABEL_RE.test(label)) {
    return {
      ok: false,
      reason:
        "Extension redirect URI must have a single valid extension host label.",
    };
  }

  // Reject raw or percent-encoded path traversal segments (`..` / `.`)
  const pathStart = afterScheme.indexOf("/");
  const rawPath =
    pathStart === -1 ? "/" : afterScheme.slice(pathStart).split("?")[0] || "/";
  for (const seg of rawPath.split("/")) {
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return {
        ok: false,
        reason: "Extension redirect URI has invalid percent-encoding.",
      };
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return {
        ok: false,
        reason: "Extension redirect URI must not contain path traversal.",
      };
    }
  }

  return { ok: true, kind, url: parsed };
}

/**
 * Checks `redirect_uris` in an OAuth Dynamic Client Registration payload.
 * Non-extension redirect URIs are ignored here (handled by the OAuth provider);
 * any URI targeting or spoofing Chrome/Firefox extension redirect domains is
 * strictly validated with `validateExtensionRedirectUri`.
 */
export function checkExtensionRegistrationRedirects(
  redirectUris: unknown,
): string | null {
  if (!Array.isArray(redirectUris)) return null;
  for (const entry of redirectUris) {
    if (typeof entry !== "string") continue;
    let parsed: URL;
    try {
      parsed = new URL(entry.trim());
    } catch {
      continue;
    }
    if (!isExtensionRedirectDomain(parsed.hostname)) continue;
    const verdict = validateExtensionRedirectUri(entry);
    if (!verdict.ok) return verdict.reason;
  }
  return null;
}
