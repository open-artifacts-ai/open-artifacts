// #3313: the headers every custom-domain site response shares, and the two
// content policies a site may serve under. Kept in one file so the hub mode
// (site/hub.ts) and mode 1 use the same strings.
import { ARTIFACT_SANDBOX_ATTR } from "@oa/shared";

/**
 * HTML served from a site: the artifact runs in a sandbox with no
 * allow-same-origin (so it cannot read the site's cookies or storage) and no
 * top-navigation. `img-src`/`font-src` allow data: so a single-file page can
 * carry its pictures; `connect-src 'self'` keeps fetches on the site.
 */
export const ARTIFACT_SANDBOX_CSP =
  `default-src 'none'; img-src 'self' data: blob:; media-src 'self' data: blob:; ` +
  `style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; ` +
  `font-src 'self' data:; connect-src 'self'; frame-src 'self' data: blob:; ` +
  `form-action 'self'; base-uri 'none'; sandbox ${ARTIFACT_SANDBOX_ATTR}`;

/** An image (or SVG) served from a site: nothing but the image itself. */
export const IMAGE_CSP =
  "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox";

/**
 * A server-rendered page (markdown or doc): no script at all. `frame-src`
 * carries the instance origin so a doc can embed `/a/:id/full` frames.
 */
export const docPageCsp = (frameOrigins: string[]): string =>
  `default-src 'none'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; ` +
  `font-src 'self' data:; script-src 'none'; object-src 'none'; base-uri 'none'; ` +
  `form-action 'self'${
    frameOrigins.length > 0 ? `; frame-src ${frameOrigins.join(" ")}` : ""
  }`;

/**
 * The headers every site response carries (content type aside): no sniffing,
 * no referrer, readable cross-origin, and no cookies ever set from a site.
 */
export const siteHeaders = (init: HeadersInit = {}): Headers => {
  const h = new Headers(init);
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  h.set("Access-Control-Allow-Origin", "*");
  h.set("Cross-Origin-Resource-Policy", "cross-origin");
  // A site must never set a cookie: strip anything a handler left behind.
  h.delete("set-cookie");
  return h;
};
