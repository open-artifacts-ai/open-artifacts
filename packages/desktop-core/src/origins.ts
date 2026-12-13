export const PARTITION_SERVERS = "persist:oa-servers" as const;
export const PARTITION_LOCAL_PAGES = "persist:oa-local-pages" as const;
export const APP_SCHEME = "app:" as const;
export const CHROME_ORIGIN_HOST = "desktop" as const;
export const DEEP_LINK_SCHEME = "open-artifacts:" as const;

export type DesktopZone = "chrome" | "server" | "local-page";

export type WindowOpenDisposition =
  | "default"
  | "foreground-tab"
  | "background-tab"
  | "new-window"
  | "save-to-disk"
  | "other";

export type NavigationDecision =
  | { action: "allow"; reason: string; url: string }
  | { action: "open-external"; reason: string; url: string }
  | { action: "block"; reason: string };

export interface NormalizeOriginOptions {
  allowDevHttp?: boolean;
}

export interface NavigationInput {
  sourceZone: DesktopZone;
  targetUrl: string;
  allowedInstanceOrigins: readonly string[];
  /** Exact origins declared by this workspace document, for subframes only. */
  allowedContentOrigins?: readonly string[];
  allowDevHttp?: boolean;
  localPreviewOrigin?: string;
  /** Must be `true` for main-frame navigations; omitted or `false` fails closed on external navigation. */
  isMainFrame: boolean;
  /** True when the navigation is an HTTP/client redirect (`will-redirect`). */
  isRedirect?: boolean;
}

export interface WindowOpenInput {
  targetUrl: string;
  allowDevHttp?: boolean;
  /** Electron `HandlerDetails.disposition`; only explicit new-tab/window dispositions may open externally. */
  disposition?: WindowOpenDisposition;
}

export interface HardenedWebPreferences {
  contextIsolation: true;
  nodeIntegration: false;
  nodeIntegrationInWorker: false;
  nodeIntegrationInSubFrames: false;
  sandbox: true;
  webSecurity: true;
  allowRunningInsecureContent: false;
  webviewTag: false;
  navigateOnDragDrop: false;
  partition:
    | typeof PARTITION_SERVERS
    | typeof PARTITION_LOCAL_PAGES
    | undefined;
  preload: string | undefined;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const BLOCKED_SCHEMES = new Set([
  "file:",
  "javascript:",
  "data:",
  "blob:",
  "vbscript:",
  "chrome:",
  "devtools:",
]);
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters in URLs and paths
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const UNC_OR_NETWORK_PREFIX_RE = /^[/\\]{2}/;
const POSIX_LOCAL_ABS_RE = /^\/(?![/\\])/;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:[/\\]/;
// Sandboxed Electron renderers cannot load ESM (.mjs) preload scripts.
const PRELOAD_EXT_RE = /\.(?:js|cjs)$/i;
const ALLOWED_WINDOW_OPEN_DISPOSITIONS = new Set<WindowOpenDisposition>([
  "foreground-tab",
  "background-tab",
  "new-window",
]);

function parseSafeUrl(raw: string): URL | null {
  if (!raw || CONTROL_CHAR_RE.test(raw)) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isAllowedHttpUrl(url: URL, allowDevHttp: boolean): boolean {
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:" && allowDevHttp) {
    return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  }
  return false;
}

function isLoopbackPreviewOrigin(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    url.origin !== "null" &&
    LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) &&
    !url.username &&
    !url.password
  );
}

/**
 * Validates and normalizes an Open Artifacts instance URL to its origin.
 * Enforces HTTPS in production; allows loopback HTTP only when `allowDevHttp` is true.
 */
export function normalizeInstanceOrigin(
  raw: string,
  opts: NormalizeOriginOptions = {},
): string {
  const url = parseSafeUrl(raw.trim());
  if (!url) throw new Error("Invalid instance URL");
  if (url.username || url.password) {
    throw new Error("Instance URL must not contain credentials");
  }
  if (!isAllowedHttpUrl(url, opts.allowDevHttp === true)) {
    throw new Error(
      `Disallowed instance URL protocol or host: ${url.protocol}`,
    );
  }
  if (!url.hostname || url.origin === "null") {
    throw new Error("Instance URL must include a valid hostname");
  }
  return url.origin;
}

// A CSP host-source can restrict paths, match wildcards or omit the scheme.
// Never turn those into grants for an entire origin via URL normalization.
function contentOrigin(raw: string, allowDevHttp: boolean): string | undefined {
  const match = /^https?:\/\/([a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?\/?$/i.exec(
    raw,
  );
  if (!match) return;
  const url = parseSafeUrl(raw);
  if (!url) return;
  // The dev server separates its workspace and content using a .localhost
  // subdomain. Keep this exception out of instance and external-link policy.
  const devContent =
    allowDevHttp &&
    url.protocol === "http:" &&
    url.hostname.endsWith(".localhost");
  if (!isAllowedHttpUrl(url, allowDevHttp) && !devContent) return;
  // Reject numeric aliases of loopback and malformed DNS labels accepted by URL.
  if (match[1].toLowerCase() !== url.hostname) return;
  if (
    !url.hostname.startsWith("[") &&
    url.hostname
      .split(".")
      .some(
        (label) =>
          !label ||
          label.length > 63 ||
          label.startsWith("-") ||
          label.endsWith("-"),
      )
  )
    return;
  return url.origin;
}

/** Read the concrete content host emitted by the server's shellCsp. */
export function contentOriginsFromCsp(
  policy: string,
  opts: NormalizeOriginOptions = {},
): string[] {
  // Multiple policies are conjunctive. Never union their permissions.
  if (policy.includes(",")) return [];
  const sources = new Map<string, Set<string>>();
  for (const directive of policy.split(";")) {
    const [key, ...tokens] = directive.trim().split(/\s+/);
    const name = key.toLowerCase();
    if (name !== "frame-src" && name !== "connect-src") continue;
    if (sources.has(name)) return [];
    const origins = new Set<string>();
    for (const token of tokens) {
      const origin = contentOrigin(token, opts.allowDevHttp === true);
      if (origin) origins.add(origin);
    }
    sources.set(name, origins);
  }
  // The optional challenge widget is framed too, but only the content
  // host is also a connection target. Reject ambiguous declarations.
  const connections = sources.get("connect-src");
  const candidates = [...(sources.get("frame-src") ?? [])].filter(
    (origin) => !connections || connections.has(origin),
  );
  return candidates.length === 1 ? candidates : [];
}

/**
 * Decides how Electron should handle a navigation (`will-navigate` / `will-redirect`)
 * for a given trust zone.
 */
export function decideNavigation(input: NavigationInput): NavigationDecision {
  const url = parseSafeUrl(input.targetUrl.trim());
  if (!url) return { action: "block", reason: "invalid_url" };
  if (url.username || url.password) {
    return { action: "block", reason: "credentials_disallowed" };
  }
  const protocol = url.protocol.toLowerCase();
  if (BLOCKED_SCHEMES.has(protocol)) {
    return { action: "block", reason: `blocked_scheme:${protocol}` };
  }

  const allowDevHttp = input.allowDevHttp === true;
  const isRedirect = input.isRedirect === true;
  const allowedOrigins = new Set<string>();
  for (const origin of input.allowedInstanceOrigins) {
    try {
      allowedOrigins.add(normalizeInstanceOrigin(origin, { allowDevHttp }));
    } catch {
      // Ignore malformed entries fail-closed.
    }
  }

  if (input.sourceZone === "chrome") {
    if (protocol === APP_SCHEME) {
      if (
        url.hostname.toLowerCase() === CHROME_ORIGIN_HOST &&
        !url.port &&
        !url.username &&
        !url.password
      ) {
        return { action: "allow", reason: "chrome_app_route", url: url.href };
      }
      return { action: "block", reason: "chrome_unpinned_app_host" };
    }
    if (isRedirect) {
      return { action: "block", reason: "redirect_off_allowed_origin" };
    }
    if (input.isMainFrame !== true) {
      return { action: "block", reason: "chrome_subframe_external_blocked" };
    }
    if (isAllowedHttpUrl(url, allowDevHttp)) {
      return {
        action: "open-external",
        reason: "chrome_external_link",
        url: url.href,
      };
    }
    return { action: "block", reason: "chrome_disallowed_scheme" };
  }

  if (input.sourceZone === "server") {
    const contentFrame =
      input.isMainFrame === false &&
      input.allowedContentOrigins?.some(
        (origin) => contentOrigin(origin, allowDevHttp) === url.origin,
      );
    if (isAllowedHttpUrl(url, allowDevHttp) || contentFrame) {
      if (allowedOrigins.has(url.origin)) {
        return {
          action: "allow",
          reason: "server_allowed_instance",
          url: url.href,
        };
      }
      if (contentFrame) {
        return {
          action: "allow",
          reason: "server_allowed_content_subframe",
          url: url.href,
        };
      }
      if (isRedirect) {
        return { action: "block", reason: "redirect_off_allowed_origin" };
      }
      if (input.isMainFrame !== true) {
        return { action: "block", reason: "server_subframe_external_blocked" };
      }
      return {
        action: "open-external",
        reason: "server_external_link",
        url: url.href,
      };
    }
    return { action: "block", reason: "server_disallowed_scheme" };
  }

  // sourceZone === "local-page"
  if (url.origin !== "null" && allowedOrigins.has(url.origin)) {
    return { action: "block", reason: "local_page_cannot_target_instance" };
  }
  if (input.localPreviewOrigin) {
    const previewUrl = parseSafeUrl(input.localPreviewOrigin.trim());
    if (
      previewUrl &&
      isLoopbackPreviewOrigin(previewUrl) &&
      !allowedOrigins.has(previewUrl.origin) &&
      url.origin !== "null" &&
      url.origin === previewUrl.origin
    ) {
      return { action: "allow", reason: "local_preview_origin", url: url.href };
    }
  }
  return { action: "block", reason: "local_page_navigation_blocked" };
}

/**
 * Decides `setWindowOpenHandler`: never spawns Electron popups; fails closed unless
 * `disposition` is an explicit new-tab/window disposition and the target is a safe HTTP(S) URL.
 */
export function decideWindowOpen(
  input: WindowOpenInput,
): Exclude<NavigationDecision, { action: "allow" }> {
  if (
    !input.disposition ||
    !ALLOWED_WINDOW_OPEN_DISPOSITIONS.has(input.disposition)
  ) {
    return { action: "block", reason: "window_open_disallowed_disposition" };
  }
  const url = parseSafeUrl(input.targetUrl.trim());
  if (!url) return { action: "block", reason: "invalid_url" };
  if (url.username || url.password) {
    return { action: "block", reason: "credentials_disallowed" };
  }
  const protocol = url.protocol.toLowerCase();
  if (BLOCKED_SCHEMES.has(protocol)) {
    return { action: "block", reason: `blocked_scheme:${protocol}` };
  }
  if (isAllowedHttpUrl(url, input.allowDevHttp === true)) {
    return {
      action: "open-external",
      reason: "external_browser",
      url: url.href,
    };
  }
  return { action: "block", reason: "disallowed_scheme" };
}

function assertValidPreloadPath(preloadPath: string): string {
  if (
    !preloadPath ||
    CONTROL_CHAR_RE.test(preloadPath) ||
    UNC_OR_NETWORK_PREFIX_RE.test(preloadPath)
  ) {
    throw new Error("Invalid preloadPath");
  }
  const isLocalAbs =
    POSIX_LOCAL_ABS_RE.test(preloadPath) ||
    WINDOWS_DRIVE_ABS_RE.test(preloadPath);
  if (!isLocalAbs) {
    throw new Error(
      "Chrome preloadPath must be a local absolute path (UNC/network shares are disallowed)",
    );
  }
  const segments = preloadPath.split(/[/\\]+/);
  if (segments.includes("..")) {
    throw new Error("Chrome preloadPath must not contain parent traversal");
  }
  if (!PRELOAD_EXT_RE.test(preloadPath)) {
    throw new Error(
      "Chrome preloadPath must end in .js or .cjs (sandboxed renderers cannot load .mjs)",
    );
  }
  return preloadPath;
}

/**
 * Builds hardened Electron WebPreferences for a given trust zone.
 * Chrome and workspace preloads are distinct. Local previews never get either.
 */
export function webPreferencesForZone(
  zone: DesktopZone,
  opts: { preloadPath?: string; workspacePreloadPath?: string } = {},
): HardenedWebPreferences {
  const base = {
    contextIsolation: true as const,
    nodeIntegration: false as const,
    nodeIntegrationInWorker: false as const,
    nodeIntegrationInSubFrames: false as const,
    sandbox: true as const,
    webSecurity: true as const,
    allowRunningInsecureContent: false as const,
    webviewTag: false as const,
    navigateOnDragDrop: false as const,
  };

  if (
    opts.workspacePreloadPath !== undefined &&
    (zone !== "server" ||
      !/[\\/]workspace\.cjs$/.test(opts.workspacePreloadPath))
  ) {
    throw new Error("Invalid workspace preload");
  }
  if (zone === "chrome") {
    if (!opts.preloadPath) {
      throw new Error("Chrome zone requires an explicit preloadPath");
    }
    return {
      ...base,
      partition: undefined,
      preload: assertValidPreloadPath(opts.preloadPath),
    };
  }

  if (opts.preloadPath !== undefined) {
    throw new Error(`Zone "${zone}" must never attach a preload script`);
  }

  return {
    ...base,
    partition: zone === "server" ? PARTITION_SERVERS : PARTITION_LOCAL_PAGES,
    preload:
      opts.workspacePreloadPath === undefined
        ? undefined
        : assertValidPreloadPath(opts.workspacePreloadPath),
  };
}
