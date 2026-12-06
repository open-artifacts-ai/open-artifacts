const FORBIDDEN_TAGS = new Set([
  "script",
  "noscript",
  "iframe",
  "object",
  "embed",
  "applet",
  "frame",
  "frameset",
  "base",
]);

const URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "xlink:href",
  "action",
  "formaction",
  "poster",
  "data",
  "background",
  "cite",
  "srcset",
]);

const STRIPPED_ATTRIBUTES = new Set(["srcdoc"]);

/**
 * Decodes basic HTML numeric/named entities so obfuscated schemes like
 * `&#106;avascript:alert(1)` or `java&#x09;script:` are caught.
 */
function decodeBasicEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);?/g, (_, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n");
}

/**
 * Returns true if the URL uses a dangerous executable scheme:
 * `javascript:`, `vbscript:`, `data:text/html`, `data:application/xhtml+xml`,
 * `data:image/svg+xml`, or `data:text/javascript`.
 */
export function isDangerousUrl(raw: string): boolean {
  const decoded = decodeBasicEntities(raw);
  // Strip ASCII whitespace and control characters that browsers ignore before scheme parsing.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of control chars before scheme inspection
  const compact = decoded.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  if (compact.startsWith("javascript:")) return true;
  if (compact.startsWith("vbscript:")) return true;
  if (compact.startsWith("data:")) {
    const media = compact.slice(5);
    if (
      media.startsWith("text/html") ||
      media.startsWith("application/xhtml+xml") ||
      media.startsWith("image/svg+xml") ||
      media.startsWith("text/javascript") ||
      media.startsWith("application/javascript")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Sanitizes a `srcset` attribute by removing any candidate whose URL is dangerous.
 */
function sanitizeSrcset(raw: string): string | null {
  const parts = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => {
      if (!entry) return false;
      const url = entry.split(/\s+/)[0] ?? "";
      return !isDangerousUrl(url);
    });
  return parts.length > 0 ? parts.join(", ") : null;
}

/**
 * Sanitizes inline CSS text (`<style>` contents or `style="..."` attribute)
 * to strip legacy `expression(...)`, `javascript:` / `vbscript:` `url(...)`,
 * and `-moz-binding` / `behavior:`.
 */
export function sanitizeCss(css: string): string {
  return css
    .replace(/expression\s*\([^)]*\)/gi, "")
    .replace(/behavior\s*:\s*[^;}\n]+/gi, "")
    .replace(/-moz-binding\s*:\s*[^;}\n]+/gi, "")
    .replace(
      /url\s*\(\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*'|(?:javascript|vbscript|data\s*:\s*text\/html)[^)]*)\s*\)/gi,
      "url()",
    );
}

/**
 * Strictly sanitizes a live DOM Document (or clone) in place.
 * Strips:
 * - ALL `<script>`, `<noscript>`, `<iframe>`, `<object>`, `<embed>`, `<applet>`, `<frame>`, `<frameset>`, `<base>`
 * - `<meta http-equiv="refresh">` (case-insensitive)
 * - ALL `on*` event handler attributes
 * - `srcdoc` attributes
 * - `javascript:`, `vbscript:`, and dangerous `data:` URLs on URL-bearing attributes
 * - Dangerous CSS expressions/URLs in `<style>` and `style` attributes
 */
export function sanitizeDocument(doc: Document): void {
  const elements = Array.from(doc.querySelectorAll("*"));
  for (const el of elements) {
    const tag = el.tagName.toLowerCase();

    if (FORBIDDEN_TAGS.has(tag)) {
      el.remove();
      continue;
    }

    if (tag === "meta") {
      const httpEquiv = (el.getAttribute("http-equiv") ?? "")
        .trim()
        .toLowerCase();
      if (httpEquiv === "refresh") {
        el.remove();
        continue;
      }
    }

    // Remove <link rel="preload" as="script"> or modulepreload script hints
    if (tag === "link") {
      const rel = (el.getAttribute("rel") ?? "").toLowerCase();
      const asAttr = (el.getAttribute("as") ?? "").toLowerCase();
      if (rel.includes("modulepreload") || asAttr === "script") {
        el.remove();
        continue;
      }
    }

    if (tag === "style" && el.textContent) {
      el.textContent = sanitizeCss(el.textContent);
    }

    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();

      if (name.startsWith("on") || STRIPPED_ATTRIBUTES.has(name)) {
        el.removeAttribute(attr.name);
        continue;
      }

      if (name === "style") {
        const cleaned = sanitizeCss(attr.value);
        if (cleaned.trim()) {
          el.setAttribute(attr.name, cleaned);
        } else {
          el.removeAttribute(attr.name);
        }
        continue;
      }

      if (URL_ATTRIBUTES.has(name)) {
        if (name === "srcset") {
          const cleaned = sanitizeSrcset(attr.value);
          if (cleaned === null) {
            el.removeAttribute(attr.name);
          } else {
            el.setAttribute(attr.name, cleaned);
          }
        } else if (isDangerousUrl(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    }
  }
}

/**
 * Pure string-based sanitizer fallback for environments without DOMParser
 * (such as MV3 service workers). Removes forbidden elements, meta refresh,
 * `on*` attributes, `srcdoc`, and dangerous URLs.
 */
export function sanitizeHtmlString(html: string): string {
  let out = html;

  // Strip forbidden paired tags and their bodies (iterate to defeat nesting tricks like <scr<script>ipt>)
  const pairedPattern =
    /<(script|noscript|iframe|object|embed|applet|frame|frameset)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
  let prev: string;
  do {
    prev = out;
    out = out.replace(pairedPattern, "");
  } while (out !== prev);

  // Strip self-closing or unclosed forbidden tags and <base>
  out = out.replace(
    /<\/?(script|noscript|iframe|object|embed|applet|frame|frameset|base)\b[^>]*>/gi,
    "",
  );

  // Strip <meta http-equiv="refresh" ...>
  out = out.replace(
    /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"\s*refresh\s*"|'\s*refresh\s*'|refresh\b)[^>]*>/gi,
    "",
  );

  // Sanitize <style> blocks
  out = out.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi,
    (_m, open: string, body: string, close: string) =>
      `${open}${sanitizeCss(body)}${close}`,
  );

  // Strip on* handlers and srcdoc attributes on remaining tags
  out = out.replace(/<([a-z][a-z0-9:-]*)(\s[^>]*)?>/gi, (full, tag, attrs) => {
    if (!attrs) return full;
    let cleaned = String(attrs);
    // Remove on* and srcdoc attributes (double-quoted, single-quoted, or unquoted)
    cleaned = cleaned.replace(
      /\s+(?:on[a-z0-9_-]+|srcdoc)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
      "",
    );
    // Remove bare boolean on* attributes
    cleaned = cleaned.replace(/\s+on[a-z0-9_-]+(?=\s|$)/gi, "");
    // Sanitize URL attributes
    cleaned = cleaned.replace(
      /\s+(href|src|xlink:href|action|formaction|poster|data|background|cite)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
      (
        match: string,
        _attr: string,
        dq: string | undefined,
        sq: string | undefined,
        uq: string | undefined,
      ) => {
        const val = dq ?? sq ?? uq ?? "";
        return isDangerousUrl(val) ? "" : match;
      },
    );
    // Sanitize inline style attributes
    cleaned = cleaned.replace(
      /\s+style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
      (_match: string, dq: string | undefined, sq: string | undefined) => {
        const quote = dq !== undefined ? '"' : "'";
        const val = sanitizeCss(dq ?? sq ?? "");
        return ` style=${quote}${val}${quote}`;
      },
    );
    return `<${tag}${cleaned}>`;
  });

  return out;
}

/**
 * Sanitizes an HTML document string using DOMParser when available (browser/happy-dom)
 * and falls back to `sanitizeHtmlString` in DOM-less environments (service workers).
 */
export function sanitizeHtmlDocument(html: string): string {
  if (typeof DOMParser !== "undefined") {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, "text/html");
    sanitizeDocument(doc);
    return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
  }
  return sanitizeHtmlString(html);
}
