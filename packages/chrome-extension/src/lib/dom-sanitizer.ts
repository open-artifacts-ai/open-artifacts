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
  "math",
  "set",
  "animate",
  "animatetransform",
  "animatemotion",
  "foreignobject",
  "use",
  "template",
]);

/**
 * HTML5 rawtext / RCDATA tags that ignore trailing `/` on start tags
 * (e.g. `<style/>` is NOT self-closing — everything until `</style>` is rawtext).
 */
const RAWTEXT_TAGS = new Set([
  "style",
  "title",
  "textarea",
  "xmp",
  "noscript",
  "script",
  "iframe",
]);

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "frame",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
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

function safeFromCodePoint(cp: number): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) {
    return "\uFFFD";
  }
  return String.fromCodePoint(cp);
}

/**
 * Decodes basic HTML numeric/named entities so obfuscated schemes like
 * `&#106;avascript:alert(1)` or `java&#x09;script:` are caught.
 * Guards code points outside `0..0x10FFFF` to prevent `RangeError`.
 */
function decodeBasicEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      // Strip leading zeros before length check so `&#x00000006a;` is decoded
      const trimmed = hex.replace(/^0+/, "") || "0";
      if (trimmed.length > 8) return "\uFFFD";
      return safeFromCodePoint(Number.parseInt(trimmed, 16));
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const trimmed = dec.replace(/^0+/, "") || "0";
      if (trimmed.length > 9) return "\uFFFD";
      return safeFromCodePoint(Number.parseInt(trimmed, 10));
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

export const SAFE_DATA_IMAGE_RE =
  /^image\/(png|jpeg|jpg|gif|webp|avif)(;base64)?,/;

/**
 * Returns true if the URL uses a dangerous executable scheme:
 * `javascript:`, `vbscript:`, or any `data:` URL outside the strict raster image
 * allowlist (`data:image/(png|jpeg|jpg|gif|webp|avif)(;base64)?,`).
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
    return !SAFE_DATA_IMAGE_RE.test(media);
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
 * Decodes CSS backslash escapes (`\6a `, `\6a`, `\g`) so obfuscated keywords
 * and URLs like `url(\6a avascript:alert(1))` or `\65 xpression(...)` are exposed.
 */
function decodeCssEscapes(css: string): string {
  return css
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_, hex: string) =>
      safeFromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/\\([^\n\r\f0-9a-fA-F])/g, "$1");
}

/**
 * Strips all CSS comments `/* ... *\/` (including unclosed trailing comments).
 */
function stripCssComments(css: string): string {
  let out = css;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
  } while (out !== prev);
  return out;
}

/**
 * Removes balanced `expression(...)` calls (including nested parentheses).
 */
function stripCssExpressions(css: string): string {
  let out = "";
  let i = 0;
  const lower = css.toLowerCase();

  while (i < css.length) {
    const idx = lower.indexOf("expression", i);
    if (idx < 0) {
      out += css.slice(i);
      break;
    }
    // Check word boundary before "expression"
    const prevChar = idx > 0 ? lower[idx - 1] : " ";
    if (/[a-z0-9_-]/.test(prevChar)) {
      out += css.slice(i, idx + 10);
      i = idx + 10;
      continue;
    }
    // Look ahead for optional whitespace + "("
    let j = idx + 10;
    while (j < css.length && /\s/.test(css[j])) j++;
    if (css[j] !== "(") {
      out += css.slice(i, idx + 10);
      i = idx + 10;
      continue;
    }
    out += css.slice(i, idx);
    // Skip balanced parentheses
    let depth = 0;
    let inQuote: string | null = null;
    while (j < css.length) {
      const ch = css[j];
      if (inQuote) {
        if (ch === "\\" && j + 1 < css.length) {
          j += 2;
          continue;
        }
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          j += 1;
          break;
        }
      }
      j += 1;
    }
    i = j;
  }

  return out;
}

/**
 * Sanitizes `url(...)` calls in CSS by inspecting the inner URL (with quotes
 * stripped) against `isDangerousUrl`.
 */
function sanitizeCssUrls(css: string): string {
  let out = "";
  let i = 0;
  const lower = css.toLowerCase();

  while (i < css.length) {
    const idx = lower.indexOf("url", i);
    if (idx < 0) {
      out += css.slice(i);
      break;
    }
    const prevChar = idx > 0 ? lower[idx - 1] : " ";
    if (/[a-z0-9_-]/.test(prevChar)) {
      out += css.slice(i, idx + 3);
      i = idx + 3;
      continue;
    }
    let j = idx + 3;
    while (j < css.length && /\s/.test(css[j])) j++;
    if (css[j] !== "(") {
      out += css.slice(i, idx + 3);
      i = idx + 3;
      continue;
    }

    const openParen = j;
    j += 1;
    let depth = 1;
    let inQuote: string | null = null;
    while (j < css.length && depth > 0) {
      const ch = css[j];
      if (inQuote) {
        if (ch === "\\" && j + 1 < css.length) {
          j += 2;
          continue;
        }
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
      j += 1;
    }

    const rawInner = css.slice(openParen + 1, j).trim();
    const quotedMatch = /^"([^"]*)|^'([^']*)/.exec(rawInner);
    const unquoted = quotedMatch
      ? (quotedMatch[1] ?? quotedMatch[2] ?? "")
      : rawInner;

    const endPos = j < css.length && css[j] === ")" ? j + 1 : j;
    out += css.slice(i, idx);
    if (isDangerousUrl(unquoted)) {
      out += "url()";
    } else {
      out += css.slice(idx, endPos);
    }
    i = endPos;
  }

  return out;
}

/**
 * Strips `behavior:` and `-moz-binding:` declarations from CSS.
 */
function stripCssBehaviors(css: string): string {
  return css
    .replace(/behavior\s*:\s*[^;}\n]+/gi, "")
    .replace(/-moz-binding\s*:\s*[^;}\n]+/gi, "");
}

/**
 * Sanitizes `image-set(...)` and `-webkit-image-set(...)` calls in CSS by
 * checking any quoted URL strings inside the argument list against `isDangerousUrl`.
 */
function sanitizeCssImageSets(css: string): string {
  let out = "";
  let i = 0;
  const lower = css.toLowerCase();

  while (i < css.length) {
    const idxStd = lower.indexOf("image-set", i);
    if (idxStd < 0) {
      out += css.slice(i);
      break;
    }
    // Check if preceded by `-webkit-`
    const hasWebkitPrefix =
      idxStd >= 8 && lower.slice(idxStd - 8, idxStd) === "-webkit-";
    const fnStart = hasWebkitPrefix ? idxStd - 8 : idxStd;
    const fnEnd = idxStd + 9; // length of "image-set"

    const prevChar = fnStart > 0 ? lower[fnStart - 1] : " ";
    if (/[a-z0-9_-]/.test(prevChar)) {
      out += css.slice(i, fnEnd);
      i = fnEnd;
      continue;
    }

    let j = fnEnd;
    while (j < css.length && /\s/.test(css[j])) j++;
    if (css[j] !== "(") {
      out += css.slice(i, fnEnd);
      i = fnEnd;
      continue;
    }

    const openParen = j;
    j += 1;
    let depth = 1;
    let inQuote: string | null = null;
    while (j < css.length && depth > 0) {
      const ch = css[j];
      if (inQuote) {
        if (ch === "\\" && j + 1 < css.length) {
          j += 2;
          continue;
        }
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
      j += 1;
    }

    const inner = css.slice(openParen + 1, j);
    const endPos = j < css.length && css[j] === ")" ? j + 1 : j;

    // Inspect every quoted string inside image-set(...)
    let hasDangerous = false;
    const stringRe =
      /"([^"\\]*(?:\\.[^"\\]*)*)(?:"|$)|'([^'\\]*(?:\\.[^'\\]*)*)(?:'|$)/g;
    for (const m of inner.matchAll(stringRe)) {
      const val = m[1] ?? m[2] ?? "";
      if (isDangerousUrl(val)) {
        hasDangerous = true;
        break;
      }
    }

    out += css.slice(i, fnStart);
    if (hasDangerous) {
      out += `${css.slice(fnStart, fnEnd)}()`;
    } else {
      out += css.slice(fnStart, endPos);
    }
    i = endPos;
  }

  return out;
}

/**
 * Strips `@import ...;` rules from CSS.
 */
function stripCssImports(css: string): string {
  return css.replace(
    /@import\b(?:[^;"'}]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:;|$)/gi,
    "",
  );
}

/**
 * Escapes `<` (including any `</style` sequence, case-insensitive) inside
 * `<style>` text as CSS hex escape `\3c ` so inlined CSS can never break out
 * of a `<style>` element on HTML serialization.
 */
export function escapeStyleTagBreakout(css: string): string {
  return css
    .replace(/<\s*\/\s*style/gi, "\\3c /style")
    .replaceAll("<", "\\3c ");
}

/**
 * Sanitizes inline CSS text (`<style>` contents or `style="..."` attribute):
 * - Runs comments, backslash-escape decoding, `@import`, `expression(...)`,
 *   `behavior:` / `-moz-binding:`, `url(...)`, and `image-set(...)` sanitization
 *   in a bounded fixed-point loop (up to 10 passes) until output stabilizes
 * - Strips any remaining literal `\` characters and runs a final cleanup pass
 *   so multi-encoded or reassembled payloads (`@\5c 69 mport`, `@expression()import`)
 *   can never survive
 * - Escapes `<` and `</style` breakout sequences
 */
export function sanitizeCss(css: string): string {
  let cleaned = css;
  for (let pass = 0; pass < 10; pass++) {
    const prev = cleaned;
    cleaned = stripCssComments(cleaned);
    cleaned = decodeCssEscapes(cleaned);
    cleaned = stripCssComments(cleaned);
    cleaned = stripCssImports(cleaned);
    cleaned = stripCssExpressions(cleaned);
    cleaned = stripCssBehaviors(cleaned);
    cleaned = sanitizeCssUrls(cleaned);
    cleaned = sanitizeCssImageSets(cleaned);
    if (cleaned === prev) break;
  }

  // Strip any remaining literal backslashes so no escape sequence can survive
  // or reassemble after the fixed-point loop, then run a bounded fixed-point
  // cleanup loop until output stabilizes.
  if (cleaned.includes("\\")) {
    cleaned = cleaned.replaceAll("\\", "");
    for (let pass = 0; pass < 10; pass++) {
      const prev = cleaned;
      cleaned = stripCssComments(cleaned);
      cleaned = stripCssImports(cleaned);
      cleaned = stripCssExpressions(cleaned);
      cleaned = stripCssBehaviors(cleaned);
      cleaned = sanitizeCssUrls(cleaned);
      cleaned = sanitizeCssImageSets(cleaned);
      if (cleaned === prev) break;
    }
  }

  cleaned = escapeStyleTagBreakout(cleaned);
  return cleaned;
}

/**
 * Strictly sanitizes a live DOM Document (or clone) in place.
 * Strips:
 * - ALL forbidden elements (`<script>`, `<noscript>`, `<iframe>`, `<object>`,
 *   `<embed>`, `<applet>`, `<frame>`, `<frameset>`, `<base>`, `<math>`,
 *   SVG `<set>`, `<animate>`, `<animateTransform>`, `<animateMotion>`,
 *   `<foreignObject>`, `<use>`)
 * - `<meta http-equiv="refresh">` (case-insensitive)
 * - `<link rel="modulepreload">` and `<link as="script">`
 * - ALL `on*` event handler attributes and `srcdoc`
 * - `javascript:`, `vbscript:`, and dangerous `data:` URLs on URL-bearing attributes
 * - Dangerous CSS constructs and `</style` breakouts in `<style>` and `style` attributes
 */
export function sanitizeDocument(doc: Document): void {
  const elements = Array.from(doc.querySelectorAll("*"));
  for (const el of elements) {
    if (!el.parentNode && el !== doc.documentElement) continue;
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

interface ParsedAttr {
  name: string;
  value: string;
  hasValue: boolean;
}

function escapeAttrValue(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function isAsciiAlpha(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    ch === "-" ||
    ch === ":" ||
    ch === "_"
  );
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

/**
 * State-machine HTML tokenizer and sanitizer for environments without `DOMParser`
 * (such as MV3 service workers). Properly handles:
 * - Quoted `>` inside attributes (`<img title=">" onerror=...>`)
 * - `/` as attribute separator (`<svg/onload=...>`, `<a/href="javascript:...">`)
 * - Double-quoted, single-quoted, backtick-quoted, and unquoted attribute values
 * - HTML comments (`<!-- ... -->`) and CDATA sections (`<![CDATA[ ... ]]>`)
 * - Forbidden tags and their nested/rawtext bodies (`<script>`, `<math>`,
 *   `<svg>` animation/use/foreignObject elements, `<iframe>`, etc.)
 * - `<style>` rawtext body sanitization + `</style` breakout escaping
 */
export function sanitizeHtmlString(html: string): string {
  const len = html.length;
  let i = 0;
  let out = "";
  const forbiddenStack: string[] = [];

  while (i < len) {
    const ch = html[i];

    if (ch !== "<") {
      if (forbiddenStack.length === 0) {
        out += ch;
      }
      i += 1;
      continue;
    }

    // HTML comment: <!-- ... -->
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end >= 0 ? end + 3 : len;
      continue;
    }

    // CDATA section: <![CDATA[ ... ]]>
    if (html.slice(i, i + 9).toLowerCase() === "<![cdata[") {
      const end = html.indexOf("]]>", i + 9);
      i = end >= 0 ? end + 3 : len;
      continue;
    }

    // DOCTYPE declaration: <!DOCTYPE ...>
    if (html.slice(i, i + 9).toLowerCase() === "<!doctype") {
      const end = html.indexOf(">", i + 9);
      if (end >= 0) {
        if (forbiddenStack.length === 0) {
          out += html.slice(i, end + 1);
        }
        i = end + 1;
      } else {
        i = len;
      }
      continue;
    }

    // Other bogus declarations / processing instructions (<!..., <?...)
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      const end = html.indexOf(">", i + 2);
      i = end >= 0 ? end + 1 : len;
      continue;
    }

    // End tag: </tagName ...>
    if (html[i + 1] === "/") {
      let j = i + 2;
      while (j < len && isWhitespace(html[j])) j += 1;
      const nameStart = j;
      while (j < len && isTagNameChar(html[j])) j += 1;
      const endTagName = html.slice(nameStart, j).toLowerCase();
      while (j < len && html[j] !== ">") j += 1;
      const nextPos = j < len ? j + 1 : len;

      if (endTagName && FORBIDDEN_TAGS.has(endTagName)) {
        const stackIdx = forbiddenStack.lastIndexOf(endTagName);
        if (stackIdx >= 0) {
          forbiddenStack.splice(stackIdx);
        }
        i = nextPos;
        continue;
      }

      if (forbiddenStack.length === 0 && endTagName) {
        out += `</${endTagName}>`;
      }
      i = nextPos;
      continue;
    }

    // Start tag: must begin with ASCII alpha after `<`
    if (i + 1 >= len || !isAsciiAlpha(html[i + 1])) {
      if (forbiddenStack.length === 0) {
        out += "&lt;";
      }
      i += 1;
      continue;
    }

    let j = i + 1;
    const tagStart = j;
    while (j < len && isTagNameChar(html[j])) j += 1;
    const tagName = html.slice(tagStart, j).toLowerCase();

    // Parse attributes with a proper state machine
    const attrs: ParsedAttr[] = [];
    let selfClosing = false;

    while (j < len) {
      // Skip whitespace and `/` separators (HTML5 treats `/` between attrs as separator)
      while (j < len && (isWhitespace(html[j]) || html[j] === "/")) {
        if (html[j] === "/" && html[j + 1] === ">") {
          selfClosing = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (j >= len) break;
      if (html[j] === ">") {
        j += 1;
        break;
      }

      // Parse attribute name
      const attrNameStart = j;
      while (
        j < len &&
        !isWhitespace(html[j]) &&
        html[j] !== "=" &&
        html[j] !== ">" &&
        html[j] !== "/"
      ) {
        j += 1;
      }
      const attrName = html.slice(attrNameStart, j);
      if (!attrName) {
        j += 1;
        continue;
      }

      while (j < len && isWhitespace(html[j])) j += 1;

      let hasValue = false;
      let attrValue = "";

      if (j < len && html[j] === "=") {
        hasValue = true;
        j += 1;
        while (j < len && isWhitespace(html[j])) j += 1;
        if (j < len) {
          const quote = html[j];
          if (quote === '"' || quote === "'" || quote === "`") {
            j += 1;
            const valStart = j;
            while (j < len && html[j] !== quote) j += 1;
            attrValue = html.slice(valStart, j);
            if (j < len && html[j] === quote) j += 1;
          } else {
            const valStart = j;
            while (j < len && !isWhitespace(html[j]) && html[j] !== ">") {
              j += 1;
            }
            attrValue = html.slice(valStart, j);
          }
        }
      }

      attrs.push({ name: attrName, value: attrValue, hasValue });
    }

    i = j;

    // Handle forbidden tags
    if (FORBIDDEN_TAGS.has(tagName)) {
      // HTML5 ignores trailing `/` on rawtext tags (`<script/>`, `<noscript/>`, `<iframe/>`)
      // and always parses rawtext until their matching closing tag.
      if (
        tagName === "script" ||
        tagName === "noscript" ||
        tagName === "iframe"
      ) {
        const closeRe = new RegExp(`<\\/\\s*${tagName}\\b[^>]*>`, "i");
        const rest = html.slice(i);
        const match = closeRe.exec(rest);
        i = match ? i + match.index + match[0].length : len;
      } else if (!selfClosing && !VOID_TAGS.has(tagName)) {
        forbiddenStack.push(tagName);
      }
      continue;
    }

    // If currently inside a forbidden element's subtree, discard everything
    if (forbiddenStack.length > 0) {
      continue;
    }

    // Drop <meta http-equiv="refresh">
    if (tagName === "meta") {
      const httpEquiv = attrs.find(
        (a) => a.name.toLowerCase() === "http-equiv",
      );
      if (httpEquiv && httpEquiv.value.trim().toLowerCase() === "refresh") {
        continue;
      }
    }

    // Drop <link rel="modulepreload"> and <link as="script">
    if (tagName === "link") {
      const rel =
        attrs
          .find((a) => a.name.toLowerCase() === "rel")
          ?.value.toLowerCase() ?? "";
      const asAttr =
        attrs.find((a) => a.name.toLowerCase() === "as")?.value.toLowerCase() ??
        "";
      if (rel.includes("modulepreload") || asAttr === "script") {
        continue;
      }
    }

    // Sanitize attributes on allowed tags
    const cleanAttrs: string[] = [];
    for (const attr of attrs) {
      const lowerName = attr.name.toLowerCase();
      if (lowerName.startsWith("on") || STRIPPED_ATTRIBUTES.has(lowerName)) {
        continue;
      }

      if (lowerName === "style") {
        const cleaned = sanitizeCss(attr.value);
        if (cleaned.trim()) {
          cleanAttrs.push(`style="${escapeAttrValue(cleaned)}"`);
        }
        continue;
      }

      if (URL_ATTRIBUTES.has(lowerName)) {
        if (lowerName === "srcset") {
          const cleaned = sanitizeSrcset(attr.value);
          if (cleaned !== null) {
            cleanAttrs.push(`srcset="${escapeAttrValue(cleaned)}"`);
          }
        } else if (!isDangerousUrl(attr.value)) {
          cleanAttrs.push(`${lowerName}="${escapeAttrValue(attr.value)}"`);
        }
        continue;
      }

      if (attr.hasValue) {
        cleanAttrs.push(`${lowerName}="${escapeAttrValue(attr.value)}"`);
      } else {
        cleanAttrs.push(lowerName);
      }
    }

    const attrStr = cleanAttrs.length > 0 ? ` ${cleanAttrs.join(" ")}` : "";
    const closingSlash =
      selfClosing && !VOID_TAGS.has(tagName) && !RAWTEXT_TAGS.has(tagName)
        ? " /"
        : "";

    // Handle <style> rawtext body (HTML5 ignores trailing `/` on `<style/>`)
    if (tagName === "style") {
      const closeRe = /<\/\s*style\b[^>]*>/i;
      const rest = html.slice(i);
      const match = closeRe.exec(rest);
      const rawCss = match ? rest.slice(0, match.index) : rest;
      const safeCss = sanitizeCss(decodeBasicEntities(rawCss));
      out += `<style${attrStr}>${safeCss}</style>`;
      i = match ? i + match.index + match[0].length : len;
      continue;
    }

    out += `<${tagName}${attrStr}${closingSlash}>`;
  }

  return out;
}

/**
 * Sanitizes an HTML document string using `DOMParser` + `sanitizeDocument` when
 * available (browser/tab/happy-dom) and falls back to the state-machine
 * `sanitizeHtmlString` in DOM-less environments (service workers).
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
