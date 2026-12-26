import {
  CAPTURE_URL_ALLOWED_CONTENT_TYPES,
  CAPTURE_URL_LIMITS,
  type Member,
  stripNameControls,
  type UrlCaptureInput,
  type UrlCapturePreview,
  type UrlCapturePreviewInput,
  type UrlCaptureResult,
} from "@oa/shared";
import { decodeHTML } from "entities";
import { captureUrl } from "../ai/ssrf.js";
import {
  callerOf,
  capOfCaller,
  planOfMember,
  suspendedMember,
} from "../auth/authz.js";
import { isGuestRole, orgCan } from "../auth/policy.js";
import { isViewOnly } from "../billing/plan.js";
import { type Cap, takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { readCappedRequest } from "../http/body.js";
import { ApiError } from "../http/errors.js";
import { logInfo, logWarn } from "../log.js";
import {
  publishCapturedPdf,
  publishOrdinary,
  resolvePrivateCaptureFolder,
} from "../page-reads/index.js";

// #5722: URL Quick Capture backend (behind Quonfig flag `capture.url`).
// Fetches a public http/https URL safely (zero cookies/credentials, strict SSRF
// check on every redirect hop), extracts clean reader-mode Markdown with YAML
// frontmatter (or verifies and stores a public PDF), and saves privately
// (`Only me`) into the chosen folder (default `Captures`, or Library root when
// `folderId` is null). Zero automatic LLM calls.

const ALLOWED_CT_SET = new Set<string>(CAPTURE_URL_ALLOWED_CONTENT_TYPES);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// HTML5 raw-text / embedded elements whose bodies must be skipped directly to
// their matching closing tag without quote-aware tag scanning or nesting.
const RAW_TEXT_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "textarea",
  "iframe",
]);

const STRIP_CONTAINER_TAGS = new Set([
  "head",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "template",
  "svg",
  "canvas",
  "audio",
  "video",
  "form",
  "button",
  "input",
  "select",
  "option",
  "nav",
  "aside",
  "footer",
  "dialog",
  "menu",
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

const HEADING_LEVEL: Record<string, number> = {
  h1: 1,
  h2: 2,
  h3: 3,
  h4: 4,
  h5: 5,
  h6: 6,
};

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "header",
  "main",
  "figure",
  "figcaption",
  "details",
  "summary",
  "address",
  "dl",
  "dt",
  "dd",
  "fieldset",
]);

export type FetchedPublicPage = {
  finalUrl: string;
  contentType: string;
  body: string;
  rawBytes?: Uint8Array;
};

export type ExtractedPage = {
  title: string;
  sourceUrl: string;
  sourceDomain: string;
  author: string | null;
  publishedAt: string | null;
  markdownBody: string;
};

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || err.name === "AbortError";
}

function isPdfMagicBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

function parseContentType(header: string | null): {
  mime: string;
  charset: string;
} {
  const raw = (header ?? "").trim();
  const [mimePart, ...params] = raw.split(";");
  const mime = (mimePart ?? "").trim().toLowerCase();
  let charset = "utf-8";
  for (const p of params) {
    const eq = p.indexOf("=");
    if (eq < 0) continue;
    const k = p.slice(0, eq).trim().toLowerCase();
    if (k === "charset") {
      charset = p
        .slice(eq + 1)
        .trim()
        .replace(/^["']|["']$/g, "")
        .toLowerCase();
    }
  }
  return { mime, charset };
}

function decodeText(bytes: Uint8Array, charsetRaw: string): string {
  const cs =
    charsetRaw === "utf8" || charsetRaw === "us-ascii" || charsetRaw === "ascii"
      ? "utf-8"
      : charsetRaw === "latin1" || charsetRaw === "iso8859-1"
        ? "iso-8859-1"
        : charsetRaw;
  try {
    return new TextDecoder(cs, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

/**
 * Fetch a public `http:` or `https:` URL with strict SSRF protection on the
 * initial URL and every redirect hop (`redirect: "manual"`, max 5 hops).
 * Shares a single deadline across all redirects and body streaming, forwards
 * zero auth headers or cookies, and enforces a strict content-type allowlist
 * and streaming byte cap.
 */
export async function fetchPublicUrl(
  rawUrl: string,
  send: typeof fetch = fetch,
): Promise<FetchedPublicPage> {
  let current = captureUrl(rawUrl);
  const deadlineSignal = AbortSignal.timeout(CAPTURE_URL_LIMITS.timeoutMs);

  for (let hop = 0; hop <= CAPTURE_URL_LIMITS.maxRedirects; hop++) {
    let res: Response;
    try {
      res = await send(current.href, {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        headers: {
          Accept:
            "text/html, application/xhtml+xml, text/markdown, text/plain, application/pdf;q=0.9",
          "User-Agent": "OpenArtifacts-Capture/1.0",
        },
        signal: deadlineSignal,
      });
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (isTimeoutError(err) || deadlineSignal.aborted) {
        throw new ApiError("bad_request", "The page took too long to respond.");
      }
      throw new ApiError("bad_request", "Couldn't reach that URL.");
    }

    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new ApiError("ssrf_blocked", "Redirect target is invalid.");
      }
      if (hop >= CAPTURE_URL_LIMITS.maxRedirects) {
        throw new ApiError("bad_request", "Too many redirects.");
      }
      let nextHref: string;
      try {
        nextHref = new URL(location, current).href;
      } catch {
        throw new ApiError("ssrf_blocked", "Redirect target is invalid.");
      }
      // Re-validate SSRF on EVERY redirect hop.
      current = captureUrl(nextHref);
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw new ApiError(
        "bad_request",
        "Sign-in required to read this page. Try pasting the text instead.",
        { reason: "sign_in_required" },
      );
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ApiError(
        "bad_request",
        `Couldn't fetch this URL (HTTP ${res.status}).`,
      );
    }

    const { mime, charset } = parseContentType(res.headers.get("content-type"));
    if (!ALLOWED_CT_SET.has(mime)) {
      await res.body?.cancel().catch(() => {});
      throw new ApiError(
        "bad_request",
        "Only HTML, Markdown, plain-text, and PDF URLs are supported.",
      );
    }

    const declaredLength = Number(res.headers.get("content-length"));
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > CAPTURE_URL_LIMITS.maxResponseBytes
    ) {
      await res.body?.cancel().catch(() => {});
      throw new ApiError("too_large", "This page is too large to capture.");
    }

    let bytes: Uint8Array;
    try {
      bytes = await readCappedRequest(res, CAPTURE_URL_LIMITS.maxResponseBytes);
    } catch (e) {
      if (e instanceof ApiError && e.code === "too_large") {
        throw new ApiError("too_large", "This page is too large to capture.");
      }
      if (isTimeoutError(e) || deadlineSignal.aborted) {
        throw new ApiError("bad_request", "The page took too long to respond.");
      }
      throw e;
    }

    if (mime === "application/pdf") {
      if (!isPdfMagicBytes(bytes)) {
        throw new ApiError(
          "bad_request",
          "The file at this URL is not a valid PDF.",
        );
      }
      return {
        finalUrl: current.href,
        contentType: mime,
        body: "",
        rawBytes: bytes,
      };
    }

    return {
      finalUrl: current.href,
      contentType: mime,
      body: decodeText(bytes, charset),
    };
  }

  throw new ApiError("bad_request", "Too many redirects.");
}

// ------------------------------------------------------------ HTML utilities

function decode(s: string): string {
  return s.includes("&") ? decodeHTML(s) : s;
}

function cleanInline(raw: string, maxChars: number): string {
  return stripNameControls(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function findTagEnd(html: string, lt: number): number {
  let quote = 0;
  for (let i = lt + 1; i < html.length; i++) {
    const c = html.charCodeAt(i);
    if (quote) {
      if (c === quote) quote = 0;
    } else if (c === 34 || c === 39) {
      quote = c;
    } else if (c === 62) {
      return i;
    }
  }
  return -1;
}

/** Find the index immediately after the closing tag of an HTML5 raw-text element. */
function skipToClosingTag(html: string, from: number, tagName: string): number {
  const closeRe = new RegExp(`<\\/${tagName}(?=[\\s/>])[^>]*>`, "gi");
  closeRe.lastIndex = from;
  const m = closeRe.exec(html);
  return m ? m.index + m[0].length : html.length;
}

const ATTR_RE =
  /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m = ATTR_RE.exec(raw);
  while (m !== null) {
    const key = (m[1] ?? "").toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    if (key) attrs[key] = decode(val);
    m = ATTR_RE.exec(raw);
  }
  return attrs;
}

function isHiddenByAttrs(attrs: Record<string, string>): boolean {
  if ("hidden" in attrs) return true;
  if ((attrs["aria-hidden"] ?? "").trim().toLowerCase() === "true") return true;
  const style = (attrs.style ?? "").toLowerCase();
  if (
    /display\s*:\s*none\b/.test(style) ||
    /visibility\s*:\s*hidden\b/.test(style) ||
    /opacity\s*:\s*0(?:\.0+)?\s*(?:!important\s*)?(?:;|$)/.test(style)
  ) {
    return true;
  }
  return false;
}

function isTrackingPixel(attrs: Record<string, string>): boolean {
  const w = Number(attrs.width);
  const h = Number(attrs.height);
  if ((Number.isFinite(w) && w <= 1) || (Number.isFinite(h) && h <= 1)) {
    return true;
  }
  const style = (attrs.style ?? "").toLowerCase();
  if (
    /(?:width|height)\s*:\s*(?:0|1)px\b/.test(style) &&
    !/(?:width|height)\s*:\s*(?:[2-9]|\d{2,})px\b/.test(style)
  ) {
    return true;
  }
  return false;
}

function safeResolveHttpUrl(
  raw: string | undefined,
  baseUrl: string,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  try {
    const u = new URL(trimmed, baseUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

function escapeMdLinkText(text: string): string {
  return text.replace(/[[\]]/g, (ch) => `\\${ch}`);
}

/** Percent-encode parentheses so Markdown link/image destinations never break early. */
function encodeMdDest(url: string): string {
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

function extractMetadata(
  html: string,
  fallbackUrl: string,
): {
  title: string | null;
  author: string | null;
  publishedAt: string | null;
  canonicalUrl: string | null;
} {
  let titleTag: string | null = null;
  let ogTitle: string | null = null;
  let author: string | null = null;
  let publishedAt: string | null = null;
  let canonicalUrl: string | null = null;

  let fallbackOrigin: string | null = null;
  try {
    fallbackOrigin = new URL(fallbackUrl).origin;
  } catch {
    fallbackOrigin = null;
  }

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (titleMatch?.[1]) {
    const t = cleanInline(
      decode(titleMatch[1].replace(/<[^>]*>/g, "")),
      CAPTURE_URL_LIMITS.maxTitleChars,
    );
    if (t) titleTag = t;
  }

  const metaRe = /<meta\b([^>]*)>/gi;
  let m = metaRe.exec(html);
  while (m !== null) {
    const attrs = parseAttrs(m[1] ?? "");
    const prop = (attrs.property ?? attrs.name ?? "").trim().toLowerCase();
    const content = cleanInline(attrs.content ?? "", 240);
    if (content) {
      if (!ogTitle && (prop === "og:title" || prop === "twitter:title")) {
        ogTitle = content.slice(0, CAPTURE_URL_LIMITS.maxTitleChars);
      } else if (
        !author &&
        (prop === "author" ||
          prop === "article:author" ||
          prop === "twitter:creator")
      ) {
        author = content.slice(0, 120);
      } else if (
        !publishedAt &&
        (prop === "article:published_time" ||
          prop === "pubdate" ||
          prop === "date" ||
          prop === "dc.date")
      ) {
        publishedAt = content.slice(0, 64);
      }
    }
    m = metaRe.exec(html);
  }

  const linkRe = /<link\b([^>]*)>/gi;
  let lm = linkRe.exec(html);
  while (lm !== null) {
    const attrs = parseAttrs(lm[1] ?? "");
    if ((attrs.rel ?? "").toLowerCase().split(/\s+/).includes("canonical")) {
      const resolved = safeResolveHttpUrl(attrs.href, fallbackUrl);
      if (resolved) {
        try {
          const parsed = captureUrl(resolved);
          // Only honor same-origin canonical URLs so untrusted pages cannot spoof source_domain.
          if (fallbackOrigin && parsed.origin === fallbackOrigin) {
            canonicalUrl = parsed.href;
          }
        } catch {
          // Ignore unsafe canonical links.
        }
      }
      break;
    }
    lm = linkRe.exec(html);
  }

  return {
    title: ogTitle ?? titleTag,
    author,
    publishedAt,
    canonicalUrl,
  };
}

/** Extract the inner HTML of the first matching `<article>` or `<main>` region. */
function extractMainRegion(
  html: string,
  tagName: "article" | "main",
): string | null {
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, "i");
  const openMatch = openRe.exec(html);
  if (!openMatch) return null;
  const start = openMatch.index + openMatch[0].length;
  const tokenRe = new RegExp(`<(\\/?)${tagName}\\b[^>]*>`, "gi");
  tokenRe.lastIndex = start;
  let depth = 1;
  let m = tokenRe.exec(html);
  while (m !== null) {
    if (m[1] === "/") {
      depth--;
      if (depth === 0) return html.slice(start, m.index);
    } else {
      depth++;
    }
    m = tokenRe.exec(html);
  }
  return null;
}

/** Convert sanitized HTML into clean reader-mode Markdown. */
export function htmlToMarkdown(html: string, baseUrl: string): string {
  const blocks: string[] = [];
  const skipStack: string[] = [];
  let buf = "";
  let heading = 0;
  let blockquoteDepth = 0;
  const listStack: Array<{ ordered: boolean; index: number }> = [];
  let inLi = false;
  let inPre = false;
  let preBuf = "";
  let preLang = "";
  let inlineCode = false;
  let rowCells: string[] | null = null;
  let inCell = false;
  let firstRowInTable = false;
  let linkHref: string | null = null;
  let linkBuf = "";

  const isSkipping = () => skipStack.length > 0;

  const writeText = (text: string) => {
    if (isSkipping()) return;
    if (inPre) {
      preBuf += text;
      return;
    }
    if (linkHref !== null) {
      linkBuf += text;
      return;
    }
    buf += text;
  };

  const finishLink = () => {
    if (linkHref === null) return;
    const href = linkHref;
    const label = linkBuf.replace(/\s+/g, " ").trim();
    linkHref = null;
    linkBuf = "";
    if (!href) {
      if (label) buf += label;
      return;
    }
    const safeDest = encodeMdDest(href);
    if (label && label !== href) {
      buf += `[${escapeMdLinkText(label)}](${safeDest})`;
    } else {
      buf += `<${safeDest}>`;
    }
  };

  const formatBlockPrefix = (line: string): string => {
    if (blockquoteDepth > 0) return `${"> ".repeat(blockquoteDepth)}${line}`;
    return line;
  };

  const flushBlock = () => {
    finishLink();
    if (inPre) {
      const code = preBuf
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n")
        .split("\n")
        .map((line) => stripNameControls(line))
        .join("\n")
        .replace(/\n+$/, "");
      preBuf = "";
      if (code.length > 0) {
        const runs = code.match(/`+/g) ?? [];
        const maxTicks = runs.reduce((max, r) => Math.max(max, r.length), 0);
        const fence = "`".repeat(Math.max(3, maxTicks + 1));
        blocks.push(`${fence}${preLang}\n${code}\n${fence}`);
      }
      preLang = "";
      return;
    }
    const text = stripNameControls(buf).replace(/\s+/g, " ").trim();
    buf = "";
    if (!text) return;
    if (heading > 0) {
      blocks.push(`${"#".repeat(heading)} ${text}`);
      return;
    }
    if (inLi && listStack.length > 0) {
      const top = listStack[listStack.length - 1] as {
        ordered: boolean;
        index: number;
      };
      const indent = "  ".repeat(Math.max(0, listStack.length - 1));
      const marker = top.ordered ? `${++top.index}. ` : "- ";
      blocks.push(formatBlockPrefix(`${indent}${marker}${text}`));
      return;
    }
    blocks.push(formatBlockPrefix(text));
  };

  const finishCell = () => {
    if (!inCell || !rowCells) return;
    finishLink();
    rowCells.push(
      stripNameControls(buf).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim(),
    );
    buf = "";
    inCell = false;
  };

  const finishRow = () => {
    if (!rowCells) return;
    finishCell();
    if (rowCells.some((c) => c.length > 0)) {
      blocks.push(`| ${rowCells.join(" | ")} |`);
      if (firstRowInTable) {
        blocks.push(`| ${rowCells.map(() => "---").join(" | ")} |`);
        firstRowInTable = false;
      }
    }
    rowCells = null;
  };

  let i = 0;
  const len = html.length;
  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      writeText(decode(html.slice(i)));
      break;
    }
    if (lt > i) {
      writeText(decode(html.slice(i, lt)));
    }

    // Comments
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    // Doctype / PI
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = html.indexOf(">", lt + 2);
      i = end < 0 ? len : end + 1;
      continue;
    }

    const gt = findTagEnd(html, lt);
    if (gt < 0) {
      writeText(decode(html.slice(lt)));
      break;
    }

    const rawTag = html.slice(lt + 1, gt);
    i = gt + 1;
    const m = /^(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(rawTag);
    if (!m) {
      writeText(`<${rawTag}>`);
      continue;
    }
    const closing = m[1] === "/";
    const tag = (m[2] as string).toLowerCase();
    const selfClosing =
      !closing && (rawTag.trimEnd().endsWith("/") || VOID_TAGS.has(tag));

    // Skip HTML5 raw-text elements directly to their matching closing tag.
    if (RAW_TEXT_TAGS.has(tag)) {
      if (!closing && !selfClosing) {
        i = skipToClosingTag(html, i, tag);
      }
      continue;
    }

    if (isSkipping()) {
      const top = skipStack[skipStack.length - 1];
      if (!closing && !selfClosing && tag === top) {
        skipStack.push(tag);
      } else if (closing && tag === top) {
        skipStack.pop();
      }
      continue;
    }

    const attrs = closing ? {} : parseAttrs(rawTag.slice(m[0].length));

    if (STRIP_CONTAINER_TAGS.has(tag)) {
      if (!closing && !selfClosing) {
        skipStack.push(tag);
      }
      continue;
    }

    // Skip hidden non-void container elements (and void elements directly).
    if (!closing && isHiddenByAttrs(attrs)) {
      if (!selfClosing) skipStack.push(tag);
      continue;
    }

    // Images: drop tracking pixels and unsafe src URLs; preserve descriptive alt text.
    if (tag === "img") {
      if (!closing && !isTrackingPixel(attrs)) {
        const src = safeResolveHttpUrl(attrs.src, baseUrl);
        const alt = cleanInline(attrs.alt ?? "", 160);
        if (src && alt) {
          writeText(`![${escapeMdLinkText(alt)}](${encodeMdDest(src)})`);
        }
      }
      continue;
    }

    if (tag === "pre") {
      if (!closing) {
        flushBlock();
        inPre = true;
        preBuf = "";
        preLang = "";
      } else if (inPre) {
        flushBlock();
        inPre = false;
      }
      continue;
    }

    if (tag === "code") {
      if (inPre) {
        if (!closing && !preLang) {
          const cls = attrs.class ?? "";
          const lm = /(?:language|lang)-([a-z0-9_+-]+)/i.exec(cls);
          if (lm?.[1]) preLang = lm[1].toLowerCase();
        }
      } else if (!closing && !inlineCode) {
        inlineCode = true;
        writeText("`");
      } else if (closing && inlineCode) {
        inlineCode = false;
        writeText("`");
      }
      continue;
    }

    if (inPre) continue;

    if (tag === "strong" || tag === "b") {
      writeText("**");
      continue;
    }
    if (tag === "em" || tag === "i") {
      writeText("*");
      continue;
    }

    if (tag === "a") {
      if (!closing) {
        if (linkHref !== null) finishLink();
        const resolved = safeResolveHttpUrl(attrs.href, baseUrl);
        linkHref = resolved ?? "";
        linkBuf = "";
      } else {
        finishLink();
      }
      continue;
    }

    const hLevel = HEADING_LEVEL[tag];
    if (hLevel !== undefined) {
      if (inCell) {
        writeText(" ");
      } else if (!closing) {
        flushBlock();
        heading = hLevel;
      } else {
        flushBlock();
        heading = 0;
      }
      continue;
    }

    if (tag === "hr") {
      flushBlock();
      blocks.push("---");
      continue;
    }

    if (tag === "blockquote") {
      flushBlock();
      if (!closing) blockquoteDepth++;
      else blockquoteDepth = Math.max(0, blockquoteDepth - 1);
      continue;
    }

    if (tag === "ul" || tag === "ol") {
      flushBlock();
      if (!closing) {
        listStack.push({ ordered: tag === "ol", index: 0 });
      } else {
        listStack.pop();
        inLi = false;
      }
      continue;
    }

    if (tag === "li") {
      if (!closing) {
        flushBlock();
        inLi = true;
      } else {
        flushBlock();
        inLi = false;
      }
      continue;
    }

    if (tag === "table") {
      if (!closing) {
        flushBlock();
        firstRowInTable = true;
      } else {
        finishRow();
        firstRowInTable = false;
      }
      continue;
    }

    if (tag === "tr") {
      if (!closing) {
        if (rowCells) finishRow();
        else flushBlock();
        rowCells = [];
        inCell = false;
      } else {
        finishRow();
      }
      continue;
    }

    if (tag === "td" || tag === "th") {
      if (!closing) {
        if (!rowCells) {
          flushBlock();
          rowCells = [];
        }
        if (inCell) finishCell();
        inCell = true;
        buf = "";
      } else {
        finishCell();
      }
      continue;
    }

    if (tag === "br") {
      if (inCell) writeText(" ");
      else flushBlock();
      continue;
    }

    if (BLOCK_TAGS.has(tag)) {
      if (inCell) writeText(" ");
      else flushBlock();
    }
  }

  if (rowCells) finishRow();
  else flushBlock();

  return blocks
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function titleFromUrl(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    const seg = u.pathname.split("/").filter(Boolean).pop();
    if (seg) {
      const decoded = decodeURIComponent(seg)
        .replace(/\.[a-z0-9]{1,8}$/i, "")
        .replace(/[-_]+/g, " ")
        .trim();
      if (decoded.length >= 2)
        return cleanInline(decoded, CAPTURE_URL_LIMITS.maxTitleChars);
    }
    return u.hostname;
  } catch {
    return "Captured page";
  }
}

function pdfEntryPathFromUrl(urlStr: string): {
  title: string;
  entryPath: string;
} {
  let stem = "document";
  try {
    const u = new URL(urlStr);
    const seg = u.pathname.split("/").filter(Boolean).pop();
    if (seg) {
      const decoded = decodeURIComponent(seg)
        .replace(/\.pdf$/i, "")
        .replace(/[^a-zA-Z0-9._ -]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (decoded.length >= 1) stem = decoded.slice(0, 80);
    }
  } catch {
    // Keep default stem.
  }
  const title =
    cleanInline(
      stem.replace(/[-_]+/g, " "),
      CAPTURE_URL_LIMITS.maxTitleChars,
    ) || "Captured PDF";
  const safeFile =
    stem
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "document";
  return {
    title,
    entryPath: safeFile.endsWith(".pdf") ? safeFile : `${safeFile}.pdf`,
  };
}

export function extractReaderMarkdown(page: FetchedPublicPage): ExtractedPage {
  let sourceDomain = "unknown";
  try {
    sourceDomain = new URL(page.finalUrl).hostname.toLowerCase();
  } catch {
    // Keep fallback domain.
  }

  const isHtml =
    page.contentType === "text/html" ||
    page.contentType === "application/xhtml+xml";

  if (!isHtml) {
    let body = stripNameControls(page.body)
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/\n{4,}/g, "\n\n\n")
      .trim();
    const h1 = /^#\s+(.+)$/m.exec(body)?.[1];
    const title =
      cleanInline(h1 ?? "", CAPTURE_URL_LIMITS.maxTitleChars) ||
      titleFromUrl(page.finalUrl);
    if (body.length > CAPTURE_URL_LIMITS.maxBodyChars) {
      body = `${body.slice(0, CAPTURE_URL_LIMITS.maxBodyChars)}\n\n*(Truncated at ${CAPTURE_URL_LIMITS.maxBodyChars.toLocaleString("en-US")} characters)*`;
    }
    return {
      title,
      sourceUrl: page.finalUrl,
      sourceDomain,
      author: null,
      publishedAt: null,
      markdownBody: body || "*(Empty page)*",
    };
  }

  const meta = extractMetadata(page.body, page.finalUrl);
  const effectiveSourceUrl = meta.canonicalUrl ?? page.finalUrl;
  try {
    sourceDomain = new URL(effectiveSourceUrl).hostname.toLowerCase();
  } catch {
    // Keep original domain.
  }

  const articleHtml =
    extractMainRegion(page.body, "article") ??
    extractMainRegion(page.body, "main");
  const articleMd = articleHtml
    ? htmlToMarkdown(articleHtml, effectiveSourceUrl)
    : "";
  let body =
    articleMd.length >= 80
      ? articleMd
      : htmlToMarkdown(page.body, effectiveSourceUrl);

  const firstMdH1 = /^#\s+(.+)$/m.exec(body)?.[1];
  const title =
    meta.title ||
    cleanInline(firstMdH1 ?? "", CAPTURE_URL_LIMITS.maxTitleChars) ||
    titleFromUrl(effectiveSourceUrl);

  if (body.length > CAPTURE_URL_LIMITS.maxBodyChars) {
    body = `${body.slice(0, CAPTURE_URL_LIMITS.maxBodyChars)}\n\n*(Truncated at ${CAPTURE_URL_LIMITS.maxBodyChars.toLocaleString("en-US")} characters)*`;
  }

  return {
    title,
    sourceUrl: effectiveSourceUrl,
    sourceDomain,
    author: meta.author,
    publishedAt: meta.publishedAt,
    markdownBody: body || "*(No readable text extracted from this page)*",
  };
}

export function formatUrlCaptureMarkdown(
  extracted: ExtractedPage,
  capturedAtIso: string,
): string {
  const fmLines = [
    "---",
    `title: ${JSON.stringify(extracted.title)}`,
    `source_url: ${JSON.stringify(extracted.sourceUrl)}`,
    `source_domain: ${JSON.stringify(extracted.sourceDomain)}`,
    ...(extracted.author
      ? [`author: ${JSON.stringify(extracted.author)}`]
      : []),
    ...(extracted.publishedAt
      ? [`published_at: ${JSON.stringify(extracted.publishedAt)}`]
      : []),
    `captured_at: ${JSON.stringify(capturedAtIso)}`,
    "visibility: private",
    "---",
  ];
  const dateLabel = capturedAtIso.slice(0, 10);
  const bylineParts = [
    `[${extracted.sourceDomain}](${encodeMdDest(extracted.sourceUrl)})`,
    ...(extracted.author ? [extracted.author] : []),
    `Captured ${dateLabel}`,
  ];
  const hasLeadingH1 = /^#\s+/.test(extracted.markdownBody);
  return [
    ...fmLines,
    "",
    ...(hasLeadingH1 ? [] : [`# ${extracted.title}`, ""]),
    `*Source: ${bylineParts.join(" · ")}*`,
    "",
    "---",
    "",
    extracted.markdownBody,
  ].join("\n");
}

// ------------------------------------------------------------ Rate limits

function splitUrlRateCaps(userId: string, now: number): Cap[] {
  const iso = new Date(now).toISOString();
  return [
    [`cap_url:h:${userId}`, CAPTURE_URL_LIMITS.hourlyCap, iso.slice(0, 13)],
    [`cap_url:d:${userId}`, CAPTURE_URL_LIMITS.dailyCap, iso.slice(0, 10)],
  ];
}

function splitUrlPreviewRateCaps(userId: string, now: number): Cap[] {
  const iso = new Date(now).toISOString();
  return [
    [`cap_url:ph:${userId}`, 60, iso.slice(0, 13)],
    [`cap_url:pd:${userId}`, 200, iso.slice(0, 10)],
  ];
}

function assertMemberCanCapture(user: Member): void {
  if (
    isGuestRole(user.role) ||
    !orgCan(user, "artifact.create", {
      cap: capOfCaller(callerOf(user)),
      suspended: suspendedMember(user),
    }) ||
    isViewOnly(planOfMember(user)?.lock)
  ) {
    throw new ApiError("forbidden", "You cannot save captures right now.");
  }
}

export async function previewPublicUrl(
  env: Env,
  user: Member,
  input: UrlCapturePreviewInput,
  now = Date.now(),
  send: typeof fetch = fetch,
): Promise<UrlCapturePreview> {
  assertMemberCanCapture(user);
  const validated = captureUrl(input.url);

  const caps = splitUrlPreviewRateCaps(user.id, now);
  const refusedCap = await takeAll(env, caps);
  if (refusedCap !== -1) {
    throw new ApiError(
      "rate_limited",
      refusedCap === 0
        ? "Hourly URL capture limit reached. Try again later."
        : "Daily URL capture limit reached. Try again tomorrow.",
    );
  }

  const page = await fetchPublicUrl(validated.href, send);
  if (page.contentType === "application/pdf") {
    const { title } = pdfEntryPathFromUrl(page.finalUrl);
    let sourceDomain = "unknown";
    try {
      sourceDomain = new URL(page.finalUrl).hostname.toLowerCase();
    } catch {
      // Keep fallback domain.
    }
    return {
      sourceUrl: page.finalUrl,
      sourceDomain,
      title,
      author: null,
      kind: "pdf",
    };
  }

  const extracted = extractReaderMarkdown(page);
  return {
    sourceUrl: extracted.sourceUrl,
    sourceDomain: extracted.sourceDomain,
    title: extracted.title,
    author: extracted.author,
    kind: "page",
  };
}

export async function capturePublicUrl(
  env: Env,
  user: Member,
  input: UrlCaptureInput,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  now = Date.now(),
  send: typeof fetch = fetch,
): Promise<UrlCaptureResult> {
  assertMemberCanCapture(user);

  // Validate URL syntax/SSRF and explicit folder choice BEFORE consuming quota.
  const validated = captureUrl(input.url);
  if (typeof input.folderId === "string") {
    await resolvePrivateCaptureFolder(env, user, input.folderId);
  }

  const caps = splitUrlRateCaps(user.id, now);
  const refusedCap = await takeAll(env, caps);
  if (refusedCap !== -1) {
    throw new ApiError(
      "rate_limited",
      refusedCap === 0
        ? "Hourly URL capture limit reached. Try again later."
        : "Daily URL capture limit reached. Try again tomorrow.",
    );
  }

  // Do NOT refund rate-limit slots after the outbound fetch attempt begins.
  try {
    const page = await fetchPublicUrl(validated.href, send);
    const capturedAt = new Date(now).toISOString();
    const folder = await resolvePrivateCaptureFolder(env, user, input.folderId);

    if (page.contentType === "application/pdf") {
      if (!page.rawBytes || !isPdfMagicBytes(page.rawBytes)) {
        throw new ApiError(
          "bad_request",
          "The file at this URL is not a valid PDF.",
        );
      }
      const { title, entryPath } = pdfEntryPathFromUrl(page.finalUrl);
      let sourceDomain = "unknown";
      try {
        sourceDomain = new URL(page.finalUrl).hostname.toLowerCase();
      } catch {
        // Keep fallback domain.
      }
      const published = await publishCapturedPdf(
        env,
        user,
        {
          title,
          description: `Captured PDF from ${sourceDomain} (${capturedAt.slice(0, 10)})`,
          entryPath,
          content: page.rawBytes,
          folderId: folder.id,
        },
        now,
        ctx,
      );
      logInfo("url_captured", {
        contentType: page.contentType,
        bytes: page.rawBytes.byteLength,
      });
      return {
        id: published.id,
        url: published.url,
        title,
        sourceUrl: page.finalUrl,
        sourceDomain,
        author: null,
        publishedAt: null,
        capturedAt,
        folderId: folder.id,
        folderName: folder.name,
        visibility: "private",
        format: "pdf",
      };
    }

    const extracted = extractReaderMarkdown(page);
    const markdown = formatUrlCaptureMarkdown(extracted, capturedAt);

    const published = await publishOrdinary(
      env,
      user,
      {
        title: extracted.title,
        description: `Captured from ${extracted.sourceDomain} (${capturedAt.slice(0, 10)})`,
        format: "markdown",
        entry: "capture.md",
        content: markdown,
        visibility: "private",
        ...(folder.id ? { folderId: folder.id } : {}),
      },
      null,
      ctx,
      "create",
    );

    logInfo("url_captured", {
      contentType: page.contentType,
      bytes: markdown.length,
    });

    return {
      id: published.id,
      url: published.url,
      title: extracted.title,
      sourceUrl: extracted.sourceUrl,
      sourceDomain: extracted.sourceDomain,
      author: extracted.author,
      publishedAt: extracted.publishedAt,
      capturedAt,
      folderId: folder.id,
      folderName: folder.name,
      visibility: "private",
      format: "markdown",
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    logWarn("url_capture_failed", err);
    throw new ApiError("bad_request", "Couldn't save this URL right now.");
  }
}
