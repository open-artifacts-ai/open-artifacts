import { MAX_MARKDOWN_CLIP_BYTES } from "./constants.ts";
import { sanitizeHtmlString } from "./dom-sanitizer.ts";

/**
 * Query parameters that commonly carry session credentials, OAuth tokens,
 * signed-URL secrets, or tracking identifiers and must be stripped from
 * preserved capture source URLs.
 */
const SENSITIVE_OR_TRACKING_PARAMS = new Set([
  "access_token",
  "auth",
  "auth_token",
  "authorization",
  "api_key",
  "apikey",
  "code",
  "dclid",
  "fbclid",
  "gclid",
  "id_token",
  "igshid",
  "jwt",
  "key",
  "mc_cid",
  "mc_eid",
  "msclkid",
  "password",
  "passwd",
  "ref_src",
  "ref_url",
  "refresh_token",
  "secret",
  "session",
  "session_id",
  "sessionid",
  "sid",
  "sig",
  "signature",
  "token",
  "x-amz-credential",
  "x-amz-security-token",
  "x-amz-signature",
  "x-goog-credential",
  "x-goog-signature",
]);

const SKIP_SUBTREE_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "iframe",
  "object",
  "embed",
  "applet",
  "frame",
  "frameset",
  "svg",
  "math",
  "template",
  "canvas",
  "audio",
  "video",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  "nav",
  "footer",
  "aside",
]);

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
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

export interface ClipMarkdownOptions {
  /** Source page URL. Only `http:` and `https:` URLs are accepted. */
  sourceUrl?: string;
  /** Page title override. */
  pageTitle?: string;
  /** Optional user-highlighted selection text (included in callout / used when selectionOnly). */
  selectionText?: string;
  /** Optional user note attached to the capture. */
  note?: string;
  /** ISO-8601 capture timestamp (defaults to `new Date().toISOString()`). */
  capturedAt?: string;
  /** Capture mode label recorded in frontmatter. */
  mode?: "article" | "selection" | "page";
  /** Maximum UTF-8 byte length of the emitted Markdown document. */
  maxBytes?: number;
}

export interface ClippedMarkdown {
  title: string;
  sourceUrl: string | null;
  capturedAt: string;
  markdown: string;
  bodyMarkdown: string;
  byteLength: number;
  mode: "article" | "selection" | "page";
}

/**
 * Validates and scrubs a source URL for Markdown capture headers:
 * - Accepts strictly `http:` or `https:` URLs (rejects `javascript:`, `data:`,
 *   `file:`, `chrome:`, `about:`, etc.).
 * - Rejects embedded `username:password@` credentials.
 * - Strips URL fragments containing tokens/state and strips sensitive auth or
 *   tracking query parameters.
 */
export function sanitizeCaptureSourceUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Source URL is empty.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Source URL must be a valid absolute URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported source URL protocol "${parsed.protocol}". Only http: and https: are allowed.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("Source URL must not contain embedded credentials.");
  }
  const kept: Array<[string, string]> = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lower = k.toLowerCase();
    if (lower.startsWith("utm_") || SENSITIVE_OR_TRACKING_PARAMS.has(lower)) {
      continue;
    }
    kept.push([k, v]);
  }
  const next = new URLSearchParams();
  for (const [k, v] of kept) {
    next.append(k, v);
  }
  parsed.search = next.toString();
  // Strip fragments that may carry OAuth tokens or ephemeral client secrets.
  if (
    parsed.hash &&
    /(?:access_token|id_token|refresh_token|token|api_key|apikey|secret|jwt|auth|password|sig|signature|code|state|session)=/i.test(
      parsed.hash,
    )
  ) {
    parsed.hash = "";
  }
  return parsed.toString();
}

/**
 * Percent-encodes characters that can break out of a Markdown `[label](url)` or
 * `![alt](url)` destination (`(`, `)`, `<`, `>`, and ASCII whitespace/control chars).
 */
function encodeMarkdownUrl(url: string): string {
  return (
    url
      .replaceAll("(", "%28")
      .replaceAll(")", "%29")
      .replaceAll("<", "%3C")
      .replaceAll(">", "%3E")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: percent-encode ASCII control chars in Markdown URL destination
      .replace(/[\s\u0000-\u001f\u007f]+/g, (ch) => encodeURIComponent(ch))
  );
}

function backtickFence(content: string, minLen: number): string {
  let maxRun = 0;
  for (const m of content.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  return "`".repeat(Math.max(minLen, maxRun + 1));
}

/**
 * Safely resolves an embedded link or image URL to `http:` or `https:` only.
 * Returns `null` for `javascript:`, `vbscript:`, `data:`, `blob:`, `file:`, etc.
 */
function resolveSafeHttpHref(
  raw: string,
  baseUrl: string | null,
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#")) return null;
  // Decode basic entities before inspecting scheme.
  const decoded = decodeHtmlEntities(trimmed);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip control chars before scheme check
  const compact = decoded.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  if (
    compact.startsWith("javascript:") ||
    compact.startsWith("vbscript:") ||
    compact.startsWith("data:") ||
    compact.startsWith("file:") ||
    compact.startsWith("blob:")
  ) {
    return null;
  }
  try {
    const parsed = baseUrl ? new URL(decoded, baseUrl) : new URL(decoded);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const trimmed = hex.replace(/^0+/, "") || "0";
      if (trimmed.length > 8) return "\uFFFD";
      const cp = Number.parseInt(trimmed, 16);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : "\uFFFD";
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const trimmed = dec.replace(/^0+/, "") || "0";
      if (trimmed.length > 9) return "\uFFFD";
      const cp = Number.parseInt(trimmed, 10);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : "\uFFFD";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function yamlString(value: string): string {
  const scrubbed = value
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip control and line-separator chars before JSON quoting
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .trim();
  return JSON.stringify(scrubbed);
}

function escapeMarkdownText(text: string): string {
  return text.replace(/([\\`*_[\]<>])/g, "\\$1");
}

function normalizeWhitespace(text: string): string {
  return text.replace(/[ \t\r\n\f]+/g, " ");
}

function isHiddenByAttrs(attrs: Record<string, string>): boolean {
  if ("hidden" in attrs) return true;
  if ((attrs["aria-hidden"] ?? "").trim().toLowerCase() === "true") {
    return true;
  }
  const style = (attrs.style ?? "")
    .toLowerCase()
    .replace(/!important/g, "")
    .replace(/\s+/g, "");
  if (
    /(?:^|;)display:none(?:;|$)/.test(style) ||
    /(?:^|;)visibility:hidden(?:;|$)/.test(style) ||
    /(?:^|;)opacity:0(?:\.0+)?(?:;|$)/.test(style)
  ) {
    return true;
  }
  return false;
}

function isTrackingPixelAttrs(attrs: Record<string, string>): boolean {
  const parseDim = (v: string | undefined): number | null => {
    if (!v) return null;
    const m = /^(\d+(?:\.\d+)?)\s*(?:px)?$/i.exec(v.trim());
    return m ? Number.parseFloat(m[1]) : null;
  };
  let w = parseDim(attrs.width);
  let h = parseDim(attrs.height);
  const style = attrs.style ?? "";
  const sw =
    /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)(?:px)?\s*(?:!important)?\s*(?:;|$)/i.exec(
      style,
    );
  const sh =
    /(?:^|;)\s*height\s*:\s*(\d+(?:\.\d+)?)(?:px)?\s*(?:!important)?\s*(?:;|$)/i.exec(
      style,
    );
  if (w === null && sw) w = Number.parseFloat(sw[1]);
  if (h === null && sh) h = Number.parseFloat(sh[1]);
  if ((w !== null && w <= 1) || (h !== null && h <= 1)) {
    return true;
  }
  return false;
}

const MAX_HTML_NESTING_DEPTH = 128;

interface HtmlNode {
  kind: "element" | "text";
  tag: string;
  attrs: Record<string, string>;
  text: string;
  children: HtmlNode[];
}

function isAsciiAlpha(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isTagNameChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    ch === "-" ||
    ch === ":" ||
    ch === "_"
  );
}

function isWs(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

/**
 * Pure, zero-DOM HTML tree parser used after `sanitizeHtmlString` so conversion
 * works identically in MV3 service workers and Node without DOMParser/innerHTML.
 */
function parseSanitizedHtml(html: string): HtmlNode {
  const root: HtmlNode = {
    kind: "element",
    tag: "#root",
    attrs: {},
    text: "",
    children: [],
  };
  const stack: HtmlNode[] = [root];
  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      const text = decodeHtmlEntities(html.slice(i));
      if (text) {
        stack[stack.length - 1].children.push({
          kind: "text",
          tag: "#text",
          attrs: {},
          text,
          children: [],
        });
      }
      break;
    }

    if (lt > i) {
      const text = decodeHtmlEntities(html.slice(i, lt));
      if (text) {
        stack[stack.length - 1].children.push({
          kind: "text",
          tag: "#text",
          attrs: {},
          text,
          children: [],
        });
      }
    }

    // Comments / declarations / doctype
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end >= 0 ? end + 3 : len;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt + 2);
      i = end >= 0 ? end + 1 : len;
      continue;
    }

    // End tag
    if (html[lt + 1] === "/") {
      let j = lt + 2;
      while (j < len && isWs(html[j])) j += 1;
      const start = j;
      while (j < len && isTagNameChar(html[j])) j += 1;
      const tag = html.slice(start, j).toLowerCase();
      while (j < len && html[j] !== ">") j += 1;
      i = j < len ? j + 1 : len;
      for (let k = stack.length - 1; k > 0; k -= 1) {
        if (stack[k].tag === tag) {
          stack.length = k;
          break;
        }
      }
      continue;
    }

    if (lt + 1 >= len || !isAsciiAlpha(html[lt + 1])) {
      stack[stack.length - 1].children.push({
        kind: "text",
        tag: "#text",
        attrs: {},
        text: "<",
        children: [],
      });
      i = lt + 1;
      continue;
    }

    // Start tag
    let j = lt + 1;
    const tagStart = j;
    while (j < len && isTagNameChar(html[j])) j += 1;
    const tag = html.slice(tagStart, j).toLowerCase();
    const attrs: Record<string, string> = {};
    let selfClosing = false;

    while (j < len) {
      while (j < len && (isWs(html[j]) || html[j] === "/")) {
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
      const nameStart = j;
      while (
        j < len &&
        !isWs(html[j]) &&
        html[j] !== "=" &&
        html[j] !== ">" &&
        html[j] !== "/"
      ) {
        j += 1;
      }
      const attrName = html.slice(nameStart, j).toLowerCase();
      if (!attrName) {
        j += 1;
        continue;
      }
      while (j < len && isWs(html[j])) j += 1;
      let attrValue = "";
      if (j < len && html[j] === "=") {
        j += 1;
        while (j < len && isWs(html[j])) j += 1;
        if (j < len) {
          const quote = html[j];
          if (quote === '"' || quote === "'" || quote === "`") {
            j += 1;
            const valStart = j;
            while (j < len && html[j] !== quote) j += 1;
            attrValue = decodeHtmlEntities(html.slice(valStart, j));
            if (j < len && html[j] === quote) j += 1;
          } else {
            const valStart = j;
            while (j < len && !isWs(html[j]) && html[j] !== ">") j += 1;
            attrValue = decodeHtmlEntities(html.slice(valStart, j));
          }
        }
      }
      // Guard against prototype keys
      if (
        attrName !== "__proto__" &&
        attrName !== "constructor" &&
        attrName !== "prototype"
      ) {
        attrs[attrName] = attrValue;
      }
    }

    const node: HtmlNode = {
      kind: "element",
      tag,
      attrs,
      text: "",
      children: [],
    };
    stack[stack.length - 1].children.push(node);
    i = j;

    if (
      !selfClosing &&
      !VOID_TAGS.has(tag) &&
      stack.length < MAX_HTML_NESTING_DEPTH
    ) {
      stack.push(node);
    }
  }

  return root;
}

function findFirstElement(
  node: HtmlNode,
  predicate: (n: HtmlNode) => boolean,
  opts: { allowSkipTag?: string } = {},
): HtmlNode | null {
  if (node.kind === "element") {
    if (isHiddenByAttrs(node.attrs)) return null;
    if (predicate(node)) return node;
    if (SKIP_SUBTREE_TAGS.has(node.tag) && node.tag !== opts.allowSkipTag) {
      return null;
    }
  }
  for (const child of node.children) {
    const found = findFirstElement(child, predicate, opts);
    if (found) return found;
  }
  return null;
}

function extractTitle(root: HtmlNode): string | null {
  const titleEl = findFirstElement(root, (n) => n.tag === "title");
  if (titleEl) {
    const txt = normalizeWhitespace(collectPlainText(titleEl)).trim();
    if (txt) return txt;
  }
  const h1 = findFirstElement(root, (n) => n.tag === "h1");
  if (h1) {
    const txt = normalizeWhitespace(collectPlainText(h1)).trim();
    if (txt) return txt;
  }
  return null;
}

function collectPlainText(node: HtmlNode): string {
  if (node.kind === "text") return node.text;
  if (SKIP_SUBTREE_TAGS.has(node.tag) || isHiddenByAttrs(node.attrs)) {
    return "";
  }
  return node.children.map(collectPlainText).join("");
}

function collectRawText(node: HtmlNode): string {
  if (node.kind === "text") return node.text;
  if (node.tag === "br") return "\n";
  return node.children.map(collectRawText).join("");
}

function detectCodeLanguage(node: HtmlNode): string {
  const candidates = [
    node.attrs.class ?? "",
    ...node.children
      .filter((c) => c.kind === "element" && c.tag === "code")
      .map((c) => c.attrs.class ?? ""),
  ];
  for (const cls of candidates) {
    const m = /(?:^|\s)(?:language|lang)-([a-z0-9_+-]{1,32})(?:\s|$)/i.exec(
      cls,
    );
    if (m) return m[1].toLowerCase();
  }
  return "";
}

function renderInline(
  nodes: HtmlNode[],
  baseUrl: string | null,
  raw = false,
): string {
  let out = "";
  for (const node of nodes) {
    if (node.kind === "text") {
      out += raw
        ? node.text
        : escapeMarkdownText(normalizeWhitespace(node.text));
      continue;
    }
    if (SKIP_SUBTREE_TAGS.has(node.tag) || isHiddenByAttrs(node.attrs)) {
      continue;
    }
    switch (node.tag) {
      case "br":
        out += "\n";
        break;
      case "strong":
      case "b": {
        const inner = renderInline(node.children, baseUrl, raw).trim();
        if (inner) out += `**${inner}**`;
        break;
      }
      case "em":
      case "i": {
        const inner = renderInline(node.children, baseUrl, raw).trim();
        if (inner) out += `*${inner}*`;
        break;
      }
      case "del":
      case "s":
      case "strike": {
        const inner = renderInline(node.children, baseUrl, raw).trim();
        if (inner) out += `~~${inner}~~`;
        break;
      }
      case "code":
      case "kbd":
      case "samp": {
        const codeText = collectRawText(node).replace(/\r?\n/g, " ");
        if (codeText) {
          const fence = backtickFence(codeText, 1);
          const padded =
            codeText.startsWith("`") ||
            codeText.endsWith("`") ||
            (codeText.startsWith(" ") &&
              codeText.endsWith(" ") &&
              codeText.trim().length > 0)
              ? ` ${codeText} `
              : codeText;
          out += `${fence}${padded}${fence}`;
        }
        break;
      }
      case "a": {
        const label = renderInline(node.children, baseUrl, raw).trim();
        const href = node.attrs.href
          ? resolveSafeHttpHref(node.attrs.href, baseUrl)
          : null;
        if (href && label) {
          out += `[${label}](${encodeMarkdownUrl(href)})`;
        } else if (label) {
          out += label;
        }
        break;
      }
      case "img": {
        if (isTrackingPixelAttrs(node.attrs)) break;
        const src = node.attrs.src
          ? resolveSafeHttpHref(node.attrs.src, baseUrl)
          : null;
        if (!src) break;
        const alt = escapeMarkdownText(
          normalizeWhitespace(node.attrs.alt ?? "").trim(),
        );
        out += `![${alt}](${encodeMarkdownUrl(src)})`;
        break;
      }
      default:
        out += renderInline(node.children, baseUrl, raw);
        break;
    }
  }
  return out;
}

function renderList(
  node: HtmlNode,
  ordered: boolean,
  baseUrl: string | null,
  depth: number,
): string {
  const indent = "  ".repeat(depth);
  const items = node.children.filter(
    (c) => c.kind === "element" && c.tag === "li" && !isHiddenByAttrs(c.attrs),
  );
  const lines: string[] = [];
  let index = 1;
  for (const li of items) {
    const marker = ordered ? `${index}.` : "-";
    index += 1;
    const inlineParts: HtmlNode[] = [];
    const nestedBlocks: string[] = [];
    for (const child of li.children) {
      if (
        child.kind === "element" &&
        (child.tag === "ul" || child.tag === "ol")
      ) {
        const rendered = renderList(
          child,
          child.tag === "ol",
          baseUrl,
          depth + 1,
        );
        if (rendered) nestedBlocks.push(rendered);
      } else {
        inlineParts.push(child);
      }
    }
    const text = renderInline(inlineParts, baseUrl)
      .replace(/\s*\n\s*/g, " ")
      .trim();
    if (text || nestedBlocks.length > 0) {
      lines.push(`${indent}${marker}${text ? ` ${text}` : ""}`);
      for (const nested of nestedBlocks) {
        lines.push(nested);
      }
    }
  }
  return lines.join("\n");
}

function renderTable(node: HtmlNode, baseUrl: string | null): string {
  const rows: HtmlNode[] = [];
  const collectRows = (n: HtmlNode) => {
    for (const c of n.children) {
      if (c.kind !== "element") continue;
      if (c.tag === "tr") rows.push(c);
      else if (c.tag === "thead" || c.tag === "tbody" || c.tag === "tfoot") {
        collectRows(c);
      }
    }
  };
  collectRows(node);
  if (rows.length === 0) return "";

  const matrix = rows
    .map((tr) =>
      tr.children
        .filter(
          (c) => c.kind === "element" && (c.tag === "th" || c.tag === "td"),
        )
        .map((cell) =>
          renderInline(cell.children, baseUrl)
            .replace(/\|/g, "\\|")
            .replace(/\s*\n\s*/g, " ")
            .trim(),
        ),
    )
    .filter((row) => row.length > 0);
  if (matrix.length === 0) return "";

  const colCount = Math.max(...matrix.map((r) => r.length));
  const pad = (r: string[]) => [
    ...r,
    ...Array.from({ length: colCount - r.length }, () => ""),
  ];
  const header = pad(matrix[0]);
  const sep = header.map(() => "---");
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...matrix.slice(1).map((r) => `| ${pad(r).join(" | ")} |`),
  ];
  return lines.join("\n");
}

function renderBlocks(nodes: HtmlNode[], baseUrl: string | null): string {
  const blocks: string[] = [];
  let inlineBuf: HtmlNode[] = [];

  const flushInline = () => {
    if (inlineBuf.length === 0) return;
    const text = renderInline(inlineBuf, baseUrl).trim();
    inlineBuf = [];
    if (text) blocks.push(text);
  };

  for (const node of nodes) {
    if (node.kind === "text") {
      inlineBuf.push(node);
      continue;
    }
    if (SKIP_SUBTREE_TAGS.has(node.tag) || isHiddenByAttrs(node.attrs)) {
      continue;
    }
    switch (node.tag) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        flushInline();
        const level = Number.parseInt(node.tag[1], 10);
        const heading = renderInline(node.children, baseUrl)
          .replace(/\s*\n\s*/g, " ")
          .trim();
        if (heading) blocks.push(`${"#".repeat(level)} ${heading}`);
        break;
      }
      case "p": {
        flushInline();
        const text = renderInline(node.children, baseUrl).trim();
        if (text) blocks.push(text);
        break;
      }
      case "hr":
        flushInline();
        blocks.push("---");
        break;
      case "pre": {
        flushInline();
        const lang = detectCodeLanguage(node);
        const rawCode = collectRawText(node).replace(/^\n+|\n+$/g, "");
        if (rawCode) {
          const fence = backtickFence(rawCode, 3);
          blocks.push(`${fence}${lang}\n${rawCode}\n${fence}`);
        }
        break;
      }
      case "blockquote": {
        flushInline();
        const inner = renderBlocks(node.children, baseUrl);
        if (inner) {
          blocks.push(
            inner
              .split("\n")
              .map((line) => (line ? `> ${line}` : ">"))
              .join("\n"),
          );
        }
        break;
      }
      case "ul":
        flushInline();
        {
          const list = renderList(node, false, baseUrl, 0);
          if (list) blocks.push(list);
        }
        break;
      case "ol":
        flushInline();
        {
          const list = renderList(node, true, baseUrl, 0);
          if (list) blocks.push(list);
        }
        break;
      case "table":
        flushInline();
        {
          const tbl = renderTable(node, baseUrl);
          if (tbl) blocks.push(tbl);
        }
        break;
      case "img": {
        if (isTrackingPixelAttrs(node.attrs)) break;
        const src = node.attrs.src
          ? resolveSafeHttpHref(node.attrs.src, baseUrl)
          : null;
        if (src) {
          flushInline();
          const alt = escapeMarkdownText(
            normalizeWhitespace(node.attrs.alt ?? "").trim(),
          );
          blocks.push(`![${alt}](${encodeMarkdownUrl(src)})`);
        }
        break;
      }
      case "div":
      case "section":
      case "article":
      case "main":
      case "header":
      case "figure":
      case "figcaption":
      case "body":
      case "html":
      case "#root": {
        flushInline();
        const inner = renderBlocks(node.children, baseUrl);
        if (inner) blocks.push(inner);
        break;
      }
      default:
        inlineBuf.push(node);
        break;
    }
  }
  flushInline();
  return blocks
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function selectMainNode(root: HtmlNode): HtmlNode {
  const article = findFirstElement(
    root,
    (n) => n.tag === "article" && !isHiddenByAttrs(n.attrs),
  );
  if (article) return article;
  const main = findFirstElement(
    root,
    (n) =>
      (n.tag === "main" ||
        (n.attrs.role ?? "").trim().toLowerCase() === "main") &&
      !isHiddenByAttrs(n.attrs),
  );
  if (main) return main;
  const body = findFirstElement(root, (n) => n.tag === "body");
  if (body) return body;
  return root;
}

function buildFrontmatter(meta: {
  title: string;
  sourceUrl: string | null;
  capturedAt: string;
  mode: "article" | "selection" | "page";
  note?: string;
}): string {
  const lines = [
    "---",
    `title: ${yamlString(meta.title)}`,
    ...(meta.sourceUrl ? [`source_url: ${yamlString(meta.sourceUrl)}`] : []),
    `captured_at: ${yamlString(meta.capturedAt)}`,
    `capture_mode: ${meta.mode}`,
    "visibility: private",
    "---",
  ];
  const parts = [lines.join("\n")];
  if (meta.note?.trim()) {
    const escapedNote = escapeMarkdownText(meta.note.trim()).replace(
      /\r?\n/g,
      "\n> ",
    );
    parts.push(`> **Note:** ${escapedNote}`);
  }
  return parts.join("\n\n");
}

function enforceByteCap(markdown: string, maxBytes: number): number {
  const byteLength = new TextEncoder().encode(markdown).byteLength;
  if (byteLength <= 0) {
    throw new Error("Clipped Markdown content is empty.");
  }
  if (byteLength > maxBytes) {
    throw new Error(
      `Clipped Markdown exceeds the ${Math.round(maxBytes / (1024 * 1024)) || 1} MB limit (${byteLength} bytes).`,
    );
  }
  return byteLength;
}

/**
 * Converts raw or rendered HTML into a strictly sanitized, private-by-default
 * Markdown document with YAML frontmatter preserving source URL (`http:`/`https:`
 * only, auth params stripped), title, capture timestamp, and optional user note.
 */
export function clipHtmlToMarkdown(
  html: string,
  options: ClipMarkdownOptions = {},
): ClippedMarkdown {
  const maxBytes = options.maxBytes ?? MAX_MARKDOWN_CLIP_BYTES;
  const sourceUrl = options.sourceUrl
    ? sanitizeCaptureSourceUrl(options.sourceUrl)
    : null;
  const capturedAt = options.capturedAt ?? new Date().toISOString();
  const mode = options.mode ?? "article";

  const sanitizedHtml = sanitizeHtmlString(html);
  const root = parseSanitizedHtml(sanitizedHtml);
  const mainNode = mode === "selection" ? root : selectMainNode(root);
  const derivedTitle = extractTitle(root);
  const title = (
    options.pageTitle?.trim() ||
    derivedTitle ||
    sourceUrl ||
    "Captured Page"
  ).slice(0, 200);

  const bodyMarkdown = renderBlocks(mainNode.children, sourceUrl);
  const header = buildFrontmatter({
    title,
    sourceUrl,
    capturedAt,
    mode,
    note: options.note,
  });

  const sections = [header];
  if (bodyMarkdown) {
    sections.push(bodyMarkdown);
  } else if (options.selectionText?.trim()) {
    sections.push(
      escapeMarkdownText(options.selectionText.replace(/\r\n?/g, "\n").trim()),
    );
  }
  const markdown = `${sections.join("\n\n")}\n`;
  const byteLength = enforceByteCap(markdown, maxBytes);

  return {
    title,
    sourceUrl,
    capturedAt,
    markdown,
    bodyMarkdown,
    byteLength,
    mode,
  };
}

/**
 * Wraps a plain-text user highlight/selection into a private Markdown capture
 * preserving source URL (`http:`/`https:` only), title, timestamp, and note.
 */
export function clipSelectionToMarkdown(
  selectionText: string,
  options: ClipMarkdownOptions = {},
): ClippedMarkdown {
  const maxBytes = options.maxBytes ?? MAX_MARKDOWN_CLIP_BYTES;
  const sourceUrl = options.sourceUrl
    ? sanitizeCaptureSourceUrl(options.sourceUrl)
    : null;
  const capturedAt = options.capturedAt ?? new Date().toISOString();
  const title = (
    options.pageTitle?.trim() ||
    (sourceUrl
      ? `Selection from ${new URL(sourceUrl).hostname}`
      : "Captured Selection")
  ).slice(0, 200);

  const trimmed = selectionText.replace(/\r\n?/g, "\n").trim();
  if (!trimmed) {
    throw new Error("Selection text is empty.");
  }

  const quoted = escapeMarkdownText(trimmed)
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");

  const header = buildFrontmatter({
    title,
    sourceUrl,
    capturedAt,
    mode: "selection",
    note: options.note,
  });
  const markdown = `${header}\n\n${quoted}\n`;
  const byteLength = enforceByteCap(markdown, maxBytes);

  return {
    title,
    sourceUrl,
    capturedAt,
    markdown,
    bodyMarkdown: quoted,
    byteLength,
    mode: "selection",
  };
}
