import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { APP_SCHEME, CHROME_ORIGIN_HOST } from "@oa/desktop-core";

export const APP_PROTOCOL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const ALLOWED_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
});

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters in request paths
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export interface AppProtocolHandlerOptions {
  readonly distDir: string;
}

function isContainedIn(rootReal: string, targetReal: string): boolean {
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return targetReal === rootReal || targetReal.startsWith(prefix);
}

function textError(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Creates a Fetch-compatible Electron `protocol.handle("app", ...)` handler serving signed
 * static Chrome UI assets from `distDir` under `app://desktop/*` with canonical symlink
 * containment, strict MIME allowlist, and zero-`unsafe-inline` CSP headers.
 */
export function createAppProtocolHandler(
  opts: AppProtocolHandlerOptions,
): (request: Request) => Promise<Response> {
  const realDistDir = realpathSync.native(opts.distDir);

  return async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return textError(405, "Method Not Allowed");
    }

    if (
      /(?:^|[/\\])(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:[/\\]|$)/i.test(request.url)
    ) {
      return textError(403, "Forbidden");
    }

    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return textError(403, "Forbidden");
    }

    if (
      parsed.protocol !== APP_SCHEME ||
      parsed.hostname.toLowerCase() !== CHROME_ORIGIN_HOST ||
      parsed.port !== "" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return textError(403, "Forbidden");
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return textError(403, "Forbidden");
    }

    if (
      CONTROL_CHAR_RE.test(decodedPath) ||
      decodedPath.includes("\\") ||
      parsed.pathname.includes("..")
    ) {
      return textError(403, "Forbidden");
    }

    const segments = decodedPath.split("/").filter((s) => s.length > 0);
    if (segments.some((s) => s === "." || s === "..")) {
      return textError(403, "Forbidden");
    }

    const relPath = segments.length === 0 ? "index.html" : segments.join("/");
    const candidate = resolve(realDistDir, relPath);
    if (!isContainedIn(realDistDir, candidate)) {
      return textError(403, "Forbidden");
    }

    let realFile: string;
    try {
      realFile = realpathSync.native(candidate);
    } catch {
      return textError(404, "Not Found");
    }

    if (!isContainedIn(realDistDir, realFile)) {
      return textError(403, "Forbidden");
    }

    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(realFile);
    } catch {
      return textError(404, "Not Found");
    }
    if (!stat.isFile()) {
      return textError(404, "Not Found");
    }

    const mime = ALLOWED_MIME_TYPES[extname(realFile).toLowerCase()];
    if (!mime) {
      return textError(403, "Forbidden");
    }

    const body = method === "HEAD" ? null : readFileSync(realFile);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Content-Security-Policy": APP_PROTOCOL_CSP,
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cache-Control": "no-store",
      },
    });
  };
}
