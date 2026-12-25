import {
  MAX_INLINED_IMAGE_BYTES,
  MAX_TOTAL_INLINED_BYTES,
} from "./constants.ts";
import {
  SAFE_DATA_IMAGE_RE,
  sanitizeCss,
  sanitizeDocument,
} from "./dom-sanitizer.ts";
import { readResponseBytesCapped } from "./file-capture.ts";

export interface CaptureOptions {
  /** Base URL used to resolve relative links/images. Defaults to `doc.URL`. */
  baseUrl?: string;
  /** Optional fetch implementation for inlining external stylesheets/images. */
  fetchFn?: typeof fetch;
  /** Whether to inline external stylesheets and images (default: true). */
  inlineAssets?: boolean;
}

export interface CapturedPage {
  title: string;
  html: string;
  sourceUrl: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function resolveUrl(href: string, baseUrl: string): string | null {
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return null;
  }
}

function resolveHttpUrl(href: string, baseUrl: string): string | null {
  try {
    const parsed = new URL(href, baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Serializes a rendered DOM Document into a self-contained, strictly sanitized
 * HTML5 document:
 * 1. Clones the document so the live page is never mutated.
 * 2. Inlines accessible `<link rel="stylesheet">` rules into `<style>` tags.
 * 3. Resolves relative image/anchor URLs and optionally inlines `<img>` bytes as data URIs
 *    (bounded by `MAX_INLINED_IMAGE_BYTES` and `MAX_TOTAL_INLINED_BYTES`).
 * 4. Runs `sanitizeDocument` to strip all `<script>`, `<noscript>`, `on*`,
 *    `javascript:`/`vbscript:`/`data:text/html`, `<meta http-equiv="refresh">`,
 *    `<iframe>`, `<object>`, and `<embed>`.
 */
export async function captureDomDocument(
  doc: Document,
  options: CaptureOptions = {},
): Promise<CapturedPage> {
  const sourceUrl = options.baseUrl ?? doc.URL ?? "about:blank";
  const inlineAssets = options.inlineAssets ?? true;
  const fetchFn =
    options.fetchFn ??
    (typeof globalThis.fetch === "function"
      ? (input: RequestInfo | URL, init?: RequestInit) =>
          globalThis.fetch(input, init)
      : undefined);

  const clone = doc.cloneNode(true) as Document;
  const head =
    clone.head ??
    clone.documentElement.insertBefore(
      clone.createElement("head"),
      clone.body ?? null,
    );

  // Ensure UTF-8 charset meta exists
  if (!clone.querySelector("meta[charset]")) {
    const meta = clone.createElement("meta");
    meta.setAttribute("charset", "utf-8");
    head.prepend(meta);
  }

  // Inline stylesheets from document.styleSheets or via fetch
  if (inlineAssets) {
    const links = Array.from(
      clone.querySelectorAll('link[rel~="stylesheet"][href]'),
    );
    let totalInlined = 0;

    for (const link of links) {
      const rawHref = link.getAttribute("href");
      if (!rawHref) continue;
      const absUrl = resolveHttpUrl(rawHref, sourceUrl);
      if (!absUrl) continue;

      let cssText: string | null = null;

      // Try reading already-parsed CSSRules from the live document first
      if (doc.styleSheets) {
        for (const sheet of Array.from(doc.styleSheets)) {
          if (sheet.href === absUrl) {
            try {
              const rules = Array.from(sheet.cssRules)
                .map((r) => r.cssText)
                .join("\n");
              cssText = rules;
            } catch {
              // Cross-origin stylesheet; fall back to fetch
            }
            break;
          }
        }
      }

      const remainingCssBudget = MAX_TOTAL_INLINED_BYTES - totalInlined;
      if (cssText === null && fetchFn && remainingCssBudget > 0) {
        try {
          const res = await fetchFn(absUrl);
          if (res.ok) {
            const cssBytes = await readResponseBytesCapped(
              res,
              remainingCssBudget,
              "Stylesheet",
            );
            cssText = new TextDecoder().decode(cssBytes);
          }
        } catch {
          // Leave stylesheet link resolved to absolute URL if unreachable or oversized
        }
      }

      if (cssText !== null) {
        const bytes = new TextEncoder().encode(cssText).byteLength;
        if (totalInlined + bytes <= MAX_TOTAL_INLINED_BYTES) {
          totalInlined += bytes;
          const styleEl = clone.createElement("style");
          styleEl.textContent = sanitizeCss(cssText);
          link.replaceWith(styleEl);
          continue;
        }
      }
      link.setAttribute("href", absUrl);
    }

    // Inline <img> sources as data URLs when fetchable & within size limits
    const imgs = Array.from(clone.querySelectorAll("img[src]"));
    for (const img of imgs) {
      const rawSrc = img.getAttribute("src");
      if (!rawSrc || rawSrc.startsWith("data:")) continue;
      const absUrl = resolveHttpUrl(rawSrc, sourceUrl);
      if (!absUrl) continue;

      let inlined = false;
      const remainingImgBudget = Math.min(
        MAX_INLINED_IMAGE_BYTES,
        MAX_TOTAL_INLINED_BYTES - totalInlined,
      );
      if (fetchFn && remainingImgBudget > 0) {
        try {
          const res = await fetchFn(absUrl);
          if (res.ok) {
            const ct = (
              res.headers.get("content-type") ?? "application/octet-stream"
            )
              .split(";")[0]
              .trim()
              .toLowerCase();
            // Only inline raster images allowed by SAFE_DATA_IMAGE_RE
            // (never inline SVG or other active/unsupported image types)
            if (SAFE_DATA_IMAGE_RE.test(`${ct};base64,`)) {
              const buf = await readResponseBytesCapped(
                res,
                remainingImgBudget,
                "Image",
              );
              if (buf.byteLength > 0) {
                totalInlined += buf.byteLength;
                img.setAttribute(
                  "src",
                  `data:${ct};base64,${bytesToBase64(buf)}`,
                );
                img.removeAttribute("srcset");
                inlined = true;
              }
            }
          }
        } catch {
          // Keep absolute URL fallback
        }
      }
      if (!inlined) {
        img.setAttribute("src", absUrl);
      }
    }
  }

  // Resolve relative anchor hrefs so links remain valid in the archived artifact
  for (const anchor of Array.from(clone.querySelectorAll("a[href]"))) {
    const rawHref = anchor.getAttribute("href");
    if (!rawHref || rawHref.startsWith("#")) continue;
    const absUrl = resolveUrl(rawHref, sourceUrl);
    if (absUrl) {
      anchor.setAttribute("href", absUrl);
    }
  }

  // Strictly sanitize the cloned DOM after inlining
  sanitizeDocument(clone);

  const title = (doc.title || "").trim() || sourceUrl;
  const html = `<!DOCTYPE html>\n${clone.documentElement.outerHTML}`;
  return { title, html, sourceUrl };
}
