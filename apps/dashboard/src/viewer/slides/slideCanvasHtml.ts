import {
  normalizePath,
  type PresenterNotes,
  SLIDE_ELEMENT_ID_RE,
  SLIDES_LIMITS,
  type SlidesManifest,
} from "@oa/shared";
import {
  contrastRatio,
  extractSlideMiniStyles,
  parseStrictSolidColor,
  resolveSlideDeck,
  type SlideMutationResult,
  serializeDeckDocument,
} from "./slideDeckHtml";

/** Curated high-contrast color palette matching locked DoR (`Bms6qWKRAGGem2U9` v3, #4232). */
export const SLIDE_CANVAS_COLORS = [
  "#ff6b4a",
  "#7f9cff",
  "#5bc77f",
  "#f6b26b",
  "#f6f3ec",
  "#2350d0",
  "#111418",
] as const;

export type SlideCanvasPaletteColor = (typeof SLIDE_CANVAS_COLORS)[number];

export const UNSUPPORTED_CANVAS_HTML_ERROR =
  "This deck uses a custom HTML layout that can't be edited on the visual canvas. Open Source to edit deck.html and slides.json directly.";

export type CanvasElementKind = "text" | "shape" | "graphic";

export type AllowedSvgTag =
  | "svg"
  | "g"
  | "path"
  | "circle"
  | "ellipse"
  | "rect"
  | "polygon"
  | "polyline"
  | "line"
  | "defs"
  | "linearGradient"
  | "radialGradient"
  | "pattern"
  | "stop"
  | "clipPath"
  | "title"
  | "desc"
  | "text"
  | "tspan";

/** Pure-data sanitized SVG AST rendered via React elements (zero innerHTML / XSS sink). */
export interface SanitizedSvgNode {
  tag: AllowedSvgTag;
  attrs: Record<string, string>;
  text?: string;
  children: SanitizedSvgNode[];
  /** Present on the root node once local def IDs and `url(#...)` refs have been uniquely scoped. */
  idScope?: string;
}

export interface SlideCanvasGraphicMeta {
  type: "image" | "svg";
  alt: string;
  /** Validated relative bundle asset path or https URL; never javascript:/data:. */
  src?: string;
  /** Strictly sanitized inline SVG tree for visual canvas preview (zero script/foreignObject/on*). */
  svgTree?: SanitizedSvgNode;
}

export interface SlideCanvasElement {
  id: string;
  /** True only when the DOM node already carries a persisted `data-oa-el-id` in `deck.html`. */
  hasPersistedId: boolean;
  kind: CanvasElementKind;
  label: string;
  tag: string;
  /** Percentages of the 16:9 canvas (0..100). */
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  color: string;
  fill?: string;
  fontSize: number;
  fontWeight: number;
  mono?: boolean;
  graphic?: SlideCanvasGraphicMeta;
}

export interface ParsedSlideCanvas {
  slideId: string;
  slideIndex: number;
  background: string;
  foreground: string;
  elements: SlideCanvasElement[];
}

export interface SlideCanvasMutationResult extends SlideMutationResult {
  selectedElementId: string | null;
}

const DEFAULT_CANVAS_BG = "#0b0d12";
const DEFAULT_CANVAS_FG = "#f6f3ec";
const DARK_INK_HEX = "#111418";
const LIGHT_INK_HEX = "#ffffff";
const DARK_INK_LUM = 0.0056; // #111418
const LIGHT_INK_LUM = 1.0; // #ffffff

const MIN_EL_W = 12;
const MIN_EL_H = 8;
const MAX_ELEMENTS_PER_SLIDE = 80;
const MAX_ELEMENT_TEXT_CHARS = 4_000;
const MAX_LABEL_CHARS = 48;
const MAX_SVG_NODES = 500;
const MAX_SVG_DEPTH = 16;

const STRICT_HEX6_RE = /^#[0-9a-f]{6}$/i;
const SAFE_SVG_ID_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
const SAFE_SVG_LOCAL_URL_RE =
  /^url\(\s*(?:#([a-zA-Z_][a-zA-Z0-9_-]{0,63})|"#([a-zA-Z_][a-zA-Z0-9_-]{0,63})"|'#([a-zA-Z_][a-zA-Z0-9_-]{0,63})')\s*\)$/i;
const UNSAFE_SVG_ATTR_VAL_RE =
  /(?:javascript|vbscript|data)\s*:|expression\s*\(|@import|url\s*\((?!\s*(?:#[a-zA-Z_][a-zA-Z0-9_-]{0,63}|"#[a-zA-Z_][a-zA-Z0-9_-]{0,63}"|'#[a-zA-Z_][a-zA-Z0-9_-]{0,63}')\s*\))/i;
const FLOW_SPACER_ATTR = "data-oa-flow-spacer";
const FLOW_SPACER_CURSOR_ATTR = "data-oa-flow-cursor";
const FLOW_SPACER_HEIGHT_ATTR = "data-oa-flow-h";
const DELETED_IDS_ATTR = "data-oa-deleted-ids";
const MAX_PERSISTED_DELETED_IDS_PER_SLIDE = 256;

const FLOW_SPACER_STRIP_ATTRS = [
  "id",
  "data-oa-el-id",
  "data-oa-el-kind",
  "data-oa-el-label",
  "data-canvas-el",
  FLOW_SPACER_ATTR,
  FLOW_SPACER_CURSOR_ATTR,
  FLOW_SPACER_HEIGHT_ATTR,
  "name",
  "tabindex",
  "href",
  "xlink:href",
  "autofocus",
  "contenteditable",
  "accesskey",
  "for",
  "form",
  "download",
  "target",
  "ping",
  "action",
  "method",
  "autoplay",
  "controls",
] as const;

const FLOW_SPACER_FORM_CONTROL_TAGS = new Set([
  "input",
  "button",
  "select",
  "textarea",
  "fieldset",
  "option",
  "optgroup",
]);

/**
 * Raw-text, executable, form, and non-content HTML tags that must NEVER be
 * admitted as editable canvas targets or traversed (zero-XSS-sink guarantee:
 * `outerHTML` serializes raw-text tags like `<textarea>`/`<style>`/`<title>`
 * without escaping `<` / `>`).
 */
const RAW_TEXT_OR_FORBIDDEN_TAGS = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "template",
  "link",
  "meta",
  "head",
  "base",
  "object",
  "embed",
  "applet",
  "plaintext",
  "form",
  "input",
  "button",
  "select",
  "option",
  "optgroup",
  "datalist",
  "output",
  "audio",
  "video",
  "source",
  "track",
  "canvas",
  "math",
  "portal",
  "slot",
]);

/** Explicitly allowlisted safe text/shape HTML tags that may become editable canvas targets. */
const SAFE_TEXT_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "blockquote",
  "li",
  "figcaption",
  "div",
  "section",
  "article",
  "span",
]);

/** Explicitly allowlisted safe graphic tags. */
const SAFE_GRAPHIC_TAGS = new Set(["img", "svg", "figure"]);

/** Structural layout wrappers we walk through to reach allowlisted leaf elements. */
const TRAVERSABLE_CONTAINER_TAGS = new Set([
  "div",
  "section",
  "article",
  "main",
  "header",
  "footer",
  "aside",
  "nav",
  "ul",
  "ol",
  "dl",
  "figure",
  "blockquote",
  "li",
  "dd",
  "dt",
  "a",
]);

/** Safe inline phrasing tags permitted inside a single leaf text block. */
const INLINE_PHRASING_TAGS = new Set([
  "a",
  "br",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "code",
  "kbd",
  "mark",
  "small",
  "sub",
  "sup",
  "abbr",
  "cite",
  "q",
  "time",
  "wbr",
  "del",
  "ins",
  "bdi",
  "bdo",
  "data",
  "dfn",
  "samp",
  "var",
]);

const PRIMARY_TEXT_BLOCK_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "blockquote",
  "li",
  "figcaption",
]);

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

const HEADING_LEVEL: ReadonlyMap<string, number> = new Map([
  ["h1", 1],
  ["h2", 2],
  ["h3", 3],
  ["h4", 4],
  ["h5", 5],
  ["h6", 6],
]);

const RUNNING_CHROME_CLASS_RE =
  /\b(?:os[-_]?chrome|os[-_]?running[-_]?(?:hdr|ftr|head(?:er)?|foot(?:er)?)|running[-_]?head(?:er)?|running[-_]?foot(?:er)?|slide[-_]?header(?:[-_]?meta)?|slide[-_]?footer(?:[-_]?meta)?|folio|slide[-_]?num(?:ber)?|page[-_]?num(?:ber)?)\b/i;
const RUNNING_CHROME_LABEL_RE =
  /^(?:running header|running footer|header|footer|folio|slide number|page number)$/i;
const EYEBROW_CLASS_RE = /\b(?:eyebrow|kicker|overline)\b/i;

const CANONICAL_SVG_TAGS: ReadonlyMap<string, AllowedSvgTag> = new Map([
  ["svg", "svg"],
  ["g", "g"],
  ["path", "path"],
  ["circle", "circle"],
  ["ellipse", "ellipse"],
  ["rect", "rect"],
  ["polygon", "polygon"],
  ["polyline", "polyline"],
  ["line", "line"],
  ["defs", "defs"],
  ["lineargradient", "linearGradient"],
  ["radialgradient", "radialGradient"],
  ["pattern", "pattern"],
  ["stop", "stop"],
  ["clippath", "clipPath"],
  ["title", "title"],
  ["desc", "desc"],
  ["text", "text"],
  ["tspan", "tspan"],
]);

const DRAWABLE_SVG_TAGS = new Set<AllowedSvgTag>([
  "path",
  "circle",
  "ellipse",
  "rect",
  "polygon",
  "polyline",
  "line",
  "text",
]);

/** Lowercase SVG attribute -> React prop name allowlist (no on*, no href/xlink:href, no style). */
const ALLOWED_SVG_ATTRS: ReadonlyMap<string, string> = new Map([
  ["viewbox", "viewBox"],
  ["preserveaspectratio", "preserveAspectRatio"],
  ["fill", "fill"],
  ["fill-opacity", "fillOpacity"],
  ["fill-rule", "fillRule"],
  ["stroke", "stroke"],
  ["stroke-width", "strokeWidth"],
  ["stroke-dasharray", "strokeDasharray"],
  ["stroke-dashoffset", "strokeDashoffset"],
  ["stroke-linecap", "strokeLinecap"],
  ["stroke-linejoin", "strokeLinejoin"],
  ["stroke-miterlimit", "strokeMiterlimit"],
  ["stroke-opacity", "strokeOpacity"],
  ["opacity", "opacity"],
  ["d", "d"],
  ["cx", "cx"],
  ["cy", "cy"],
  ["r", "r"],
  ["rx", "rx"],
  ["ry", "ry"],
  ["x", "x"],
  ["y", "y"],
  ["x1", "x1"],
  ["y1", "y1"],
  ["x2", "x2"],
  ["y2", "y2"],
  ["fx", "fx"],
  ["fy", "fy"],
  ["fr", "fr"],
  ["width", "width"],
  ["height", "height"],
  ["points", "points"],
  ["transform", "transform"],
  ["offset", "offset"],
  ["stop-color", "stopColor"],
  ["stop-opacity", "stopOpacity"],
  ["gradientunits", "gradientUnits"],
  ["gradienttransform", "gradientTransform"],
  ["spreadmethod", "spreadMethod"],
  ["patternunits", "patternUnits"],
  ["patterncontentunits", "patternContentUnits"],
  ["patterntransform", "patternTransform"],
  ["id", "id"],
  ["clip-path", "clipPath"],
  ["clippathunits", "clipPathUnits"],
  ["clip-rule", "clipRule"],
  ["font-size", "fontSize"],
  ["font-weight", "fontWeight"],
  ["font-family", "fontFamily"],
  ["text-anchor", "textAnchor"],
  ["dominant-baseline", "dominantBaseline"],
  ["dx", "dx"],
  ["dy", "dy"],
  ["letter-spacing", "letterSpacing"],
  ["aria-label", "aria-label"],
  ["role", "role"],
]);

const PALETTE_SET = new Set<string>(
  SLIDE_CANVAS_COLORS.map((c) => c.toLowerCase()),
);

/** Returns true only for allowlisted curated palette colors or strict `#rrggbb` hex values (zero CSS injection). */
export function isAllowedCanvasColor(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase();
  return PALETTE_SET.has(trimmed) || STRICT_HEX6_RE.test(trimmed);
}

/** Normalize a validated canvas color to lowercase `#rrggbb`, returning null if invalid/unsafe. */
export function normalizeCanvasColor(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (isAllowedCanvasColor(trimmed)) return trimmed;
  return null;
}

/** Cycle to the next curated high-contrast palette color (matching DoR `COLORS` cycle). */
export function nextCanvasPaletteColor(
  current: string | undefined,
): SlideCanvasPaletteColor {
  const norm = current?.trim().toLowerCase() ?? "";
  const idx = SLIDE_CANVAS_COLORS.findIndex((c) => c.toLowerCase() === norm);
  const nextIdx = idx >= 0 ? (idx + 1) % SLIDE_CANVAS_COLORS.length : 0;
  return SLIDE_CANVAS_COLORS[nextIdx] ?? "#ff6b4a";
}

/** Pick WCAG highest-contrast text ink (`#111418` or `#ffffff`) for a solid fill color. */
export function contrastingInkForFill(fillHex: string): "#111418" | "#ffffff" {
  const parsed = parseStrictSolidColor(fillHex);
  if (!parsed) return LIGHT_INK_HEX;
  const darkC = contrastRatio(parsed.luminance, DARK_INK_LUM);
  const lightC = contrastRatio(parsed.luminance, LIGHT_INK_LUM);
  return darkC >= lightC ? DARK_INK_HEX : LIGHT_INK_HEX;
}

function roundTenth(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Clamp a canvas box safely inside [0, 100] with DoR minimum dimensions (12% x 8%). */
export function clampCanvasBox(box: {
  x: number;
  y: number;
  w: number;
  h: number;
}): { x: number; y: number; w: number; h: number } {
  const safeW = Number.isFinite(box.w)
    ? Math.max(MIN_EL_W, Math.min(100, box.w))
    : 32;
  const safeH = Number.isFinite(box.h)
    ? Math.max(MIN_EL_H, Math.min(100, box.h))
    : 16;
  const safeX = Number.isFinite(box.x)
    ? Math.max(0, Math.min(100 - safeW, box.x))
    : 6;
  const safeY = Number.isFinite(box.y)
    ? Math.max(0, Math.min(100 - safeH, box.y))
    : 14;
  return {
    x: roundTenth(safeX),
    y: roundTenth(safeY),
    w: roundTenth(safeW),
    h: roundTenth(safeH),
  };
}

/** Sanitize user-edited plain text: strips control chars (keeping newline/tab) and enforces length limit. */
export function sanitizeCanvasText(
  raw: string,
  maxChars = MAX_ELEMENT_TEXT_CHARS,
): string {
  const normalized = raw.replace(/\r\n?/g, "\n");
  let out = "";
  for (let i = 0; i < normalized.length && out.length < maxChars; i += 1) {
    const code = normalized.charCodeAt(i);
    if (code === 9 || code === 10 || (code >= 32 && code !== 127)) {
      out += normalized[i];
    }
  }
  return out;
}

const BLOCK_BREAK_TAGS = new Set([
  "div",
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
]);

function nextNonEmptySibling(node: Node): Node | null {
  let sib = node.nextSibling;
  while (sib) {
    if (sib.nodeType === 1) return sib;
    if (sib.nodeType === 3 && (sib.nodeValue ?? "").length > 0) return sib;
    sib = sib.nextSibling;
  }
  return null;
}

function isBlockBreakElement(node: Node | null): boolean {
  return (
    node !== null &&
    node.nodeType === 1 &&
    BLOCK_BREAK_TAGS.has((node as Element).tagName.toLowerCase())
  );
}

function isFlowSpacerOrDescendant(el: Element, stopAt?: Element): boolean {
  let cur: Element | null = el;
  while (cur && cur !== stopAt) {
    if (cur.hasAttribute(FLOW_SPACER_ATTR)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function extractContentEditableContainer(container: Node): string {
  if (
    container.nodeType === 1 &&
    isFlowSpacerOrDescendant(container as Element)
  ) {
    return "";
  }
  const segments: string[] = [];
  let inlineBuf = "";
  let hasInline = false;
  let endsWithTextNewline = false;

  const flushInline = (): void => {
    if (hasInline) {
      // In `white-space: pre-wrap` contentEditable (used by .oa-slides-cv-el-text),
      // Chromium appends a single synthetic trailing sentinel "\n" text node on
      // Shift+Enter (e.g. `A` + Shift+Enter -> `"A\n\n"`, Shift+Enter x2 -> `"A\n\n\n"`).
      // Strip ONLY that single synthetic trailing sentinel "\n", while preserving
      // genuine double breaks and never double-stripping when a trailing `<br>`
      // sentinel was already stripped.
      const value =
        endsWithTextNewline && inlineBuf.endsWith("\n")
          ? inlineBuf.slice(0, -1)
          : inlineBuf;
      segments.push(value);
      inlineBuf = "";
      hasInline = false;
      endsWithTextNewline = false;
    }
  };

  const collectInline = (node: Node, isContainerChild: boolean): void => {
    if (node.nodeType === 3) {
      const val = (node.nodeValue ?? "").replace(/\r\n?/g, "\n");
      if (val.length > 0) {
        inlineBuf += val;
        hasInline = true;
        endsWithTextNewline = val.endsWith("\n");
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (
      RAW_TEXT_OR_FORBIDDEN_TAGS.has(tag) ||
      el.hasAttribute(FLOW_SPACER_ATTR)
    )
      return;

    if (tag === "br") {
      // Chromium inserts a trailing sentinel <br> at the end of a contentEditable
      // block, root, or inline run before a block sibling so the caret can sit on
      // an empty trailing line:
      // - `A<div><br></div>` -> [inline("A"), block("")] -> "A\n"
      // - `A<br><br>` -> first <br> emits "\n", second is trailing sentinel -> "A\n"
      // - `A<br><br><div>B</div>` -> ["A\n", "B"] -> "A\n\nB"
      // - `<br><div>A</div>` -> ["", "A"] -> "\nA"
      // - `A<div>\n<br></div>` -> trailing <br> sentinel stripped, keeping "\n" -> "A\n\n"
      // - `<br>` alone -> ""
      if (isContainerChild) {
        const nextSib = nextNonEmptySibling(el);
        if (nextSib === null) {
          endsWithTextNewline = false;
          return;
        }
        if (isBlockBreakElement(nextSib)) {
          hasInline = true;
          endsWithTextNewline = false;
          return;
        }
      }
      inlineBuf += "\n";
      hasInline = true;
      endsWithTextNewline = false;
      return;
    }

    for (const child of Array.from(el.childNodes)) {
      collectInline(child, false);
    }
  };

  for (const child of Array.from(container.childNodes)) {
    if (
      child.nodeType === 1 &&
      (child as Element).hasAttribute(FLOW_SPACER_ATTR)
    ) {
      continue;
    }
    if (isBlockBreakElement(child)) {
      flushInline();
      segments.push(extractContentEditableContainer(child));
    } else {
      collectInline(child, true);
    }
  }
  flushInline();

  return segments.join("\n");
}

/**
 * Extract plain text from a DOM element while preserving explicit line breaks
 * (`<br>`, `<div>`, `<p>`, and `\n`). Works deterministically in both real
 * browsers and jsdom (unlike `innerText`).
 *
 * - When `fromContentEditable` is true, accurately strips Chromium's trailing
 *   sentinel `<br>` without doubling newlines (`A<div><br></div>` -> `"A\n"`,
 *   `A<br><br>` -> `"A\n"`) while preserving intentional leading/trailing breaks.
 * - When reading authored/persisted HTML (`fromContentEditable` is false),
 *   trims outer HTML source-formatting whitespace on text nodes WITHOUT
 *   stripping intentional leading or trailing `<br>` line breaks.
 */
export function extractPlainTextWithLineBreaks(
  root: Node,
  opts?: { fromContentEditable?: boolean },
): string {
  if (root.nodeType === 1 && isFlowSpacerOrDescendant(root as Element)) {
    return "";
  }
  if (opts?.fromContentEditable) {
    return extractContentEditableContainer(root);
  }

  type TextChunk = { kind: "text" | "br"; value: string };
  const chunks: TextChunk[] = [];

  const pushBreak = (): void => {
    chunks.push({ kind: "br", value: "\n" });
  };

  const endsWithNewline = (): boolean => {
    const last = chunks[chunks.length - 1];
    return Boolean(last?.value.endsWith("\n"));
  };

  const walk = (node: Node, isRoot: boolean): void => {
    if (node.nodeType === 3) {
      const val = (node.nodeValue ?? "").replace(/\r\n?/g, "\n");
      if (val.length > 0) chunks.push({ kind: "text", value: val });
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (
      RAW_TEXT_OR_FORBIDDEN_TAGS.has(tag) ||
      el.hasAttribute(FLOW_SPACER_ATTR)
    )
      return;

    if (tag === "br") {
      pushBreak();
      return;
    }

    const isBlock = !isRoot && BLOCK_BREAK_TAGS.has(tag);
    if (isBlock && chunks.length > 0 && !endsWithNewline()) {
      pushBreak();
    }
    const children = Array.from(el.childNodes);
    if (
      isBlock &&
      children.length === 1 &&
      children[0]?.nodeType === 1 &&
      (children[0] as Element).tagName.toLowerCase() === "br"
    ) {
      if (!endsWithNewline()) pushBreak();
      return;
    }
    for (const child of children) {
      walk(child, false);
    }
    if (isBlock && el.nextSibling !== null && !endsWithNewline()) {
      pushBreak();
    }
  };

  walk(root, true);

  // Strip HTML source-formatting whitespace at the outer edges of text nodes
  // while strictly preserving explicit leading/trailing `<br>` chunks.
  let start = 0;
  let end = chunks.length;
  while (start < end) {
    const first = chunks[start];
    if (first?.kind === "text" && /^[ \t\r\n]+$/.test(first.value)) {
      start += 1;
    } else {
      break;
    }
  }
  while (end > start) {
    const last = chunks[end - 1];
    if (last?.kind === "text" && /^[ \t\r\n]+$/.test(last.value)) {
      end -= 1;
    } else {
      break;
    }
  }
  if (start >= end) return "";

  const sliced = chunks.slice(start, end);
  const firstChunk = sliced[0];
  if (firstChunk?.kind === "text") {
    firstChunk.value = firstChunk.value.replace(/^[ \t\r\n]+/, "");
  }
  const lastChunk = sliced[sliced.length - 1];
  if (lastChunk?.kind === "text") {
    lastChunk.value = lastChunk.value.replace(/[ \t\r\n]+$/, "");
  }

  return sliced.map((c) => c.value).join("");
}

/** Write sanitized plain text with `\n` line breaks as strictly safe Text nodes + `<br>` (zero innerHTML). */
function writePlainTextWithLineBreaks(
  doc: Document,
  node: Element,
  text: string,
): void {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      node.appendChild(doc.createElement("br"));
    }
    const line = lines[i] ?? "";
    if (line.length > 0) {
      node.appendChild(doc.createTextNode(line));
    }
  }
}

/** Sanitize a human-readable element label (never contains HTML angle brackets, quotes, or control chars). */
export function sanitizeCanvasLabel(
  raw: string | null | undefined,
  fallback: string,
): string {
  if (!raw) return fallback;
  const cleaned = raw
    .replace(/[<>"'`\r\n\t]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_LABEL_CHARS);
  return cleaned || fallback;
}

/** Validate an image src so only safe relative bundle paths or https URLs are ever rendered. */
export function sanitizeImageSrc(
  raw: string | null | undefined,
): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  if (/^https:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.protocol === "https:") return u.href;
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) {
    return undefined;
  }
  const cleanRel = trimmed.replace(/^\.\//, "");
  const norm = normalizePath(cleanRel);
  return norm.ok ? norm.path : undefined;
}

const SVG_PAINT_DEF_TAGS = new Set<AllowedSvgTag>([
  "linearGradient",
  "radialGradient",
  "pattern",
]);

function extractLocalSvgUrlId(raw: string): string | null {
  const match = raw.trim().match(SAFE_SVG_LOCAL_URL_RE);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
}

function sanitizeSvgPaintValue(
  raw: string,
  allowNone: boolean,
  allowLocalRef: boolean,
): string | undefined {
  const lower = raw.toLowerCase();
  if (allowNone && lower === "none") return "none";
  if (lower === "currentcolor") return "currentColor";
  if (lower === "transparent") return "transparent";
  if (allowLocalRef) {
    const refId = extractLocalSvgUrlId(raw);
    if (refId) return `url(#${refId})`;
  }
  const parsed = parseStrictSolidColor(raw);
  return parsed ? parsed.css : undefined;
}

function sanitizeSvgAttrValue(
  attrLower: string,
  raw: string,
): string | undefined {
  const val = raw.trim();
  if (!val || val.length > 8_192) return undefined;
  if (UNSAFE_SVG_ATTR_VAL_RE.test(val)) return undefined;
  if (attrLower === "id") {
    return SAFE_SVG_ID_RE.test(val) ? val : undefined;
  }
  if (attrLower === "clip-path") {
    if (val.toLowerCase() === "none") return "none";
    const refId = extractLocalSvgUrlId(val);
    return refId ? `url(#${refId})` : undefined;
  }
  if (attrLower === "fill" || attrLower === "stroke") {
    return sanitizeSvgPaintValue(val, true, true);
  }
  if (attrLower === "stop-color") {
    return sanitizeSvgPaintValue(val, false, false);
  }
  return val;
}

/** Build a collision-free SVG preview ID scope prefix from the element ID and slide index. */
export function makeSvgPreviewScopePrefix(
  elementId: string,
  elementIndex: number,
): string {
  const safeIdx =
    Number.isFinite(elementIndex) && elementIndex >= 0
      ? Math.floor(elementIndex)
      : 0;
  const safeId = elementId
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return safeId ? `oa-svg-${safeIdx}-${safeId}` : `oa-svg-${safeIdx}`;
}

function normalizeSvgScopePrefix(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^[^a-zA-Z_]+/, "")
    .replace(/-+$/, "")
    .slice(0, 48);
  return cleaned || "oa-svg";
}

function collectSanitizedSvgDefIds(tree: SanitizedSvgNode): {
  paintDefIds: Set<string>;
  clipDefIds: Set<string>;
} {
  const paintDefIds = new Set<string>();
  const clipDefIds = new Set<string>();

  const walk = (node: SanitizedSvgNode): void => {
    const id = node.attrs.id;
    if (id && SAFE_SVG_ID_RE.test(id)) {
      if (SVG_PAINT_DEF_TAGS.has(node.tag)) paintDefIds.add(id);
      if (node.tag === "clipPath") clipDefIds.add(id);
    }
    for (const child of node.children) walk(child);
  };
  walk(tree);
  return { paintDefIds, clipDefIds };
}

function pruneUnresolvedSvgFragmentRefs(tree: SanitizedSvgNode): void {
  const { paintDefIds, clipDefIds } = collectSanitizedSvgDefIds(tree);

  const prune = (node: SanitizedSvgNode): void => {
    for (const prop of ["fill", "stroke"] as const) {
      const val = node.attrs[prop];
      if (!val) continue;
      const refId = extractLocalSvgUrlId(val);
      if (refId !== null && !paintDefIds.has(refId)) {
        delete node.attrs[prop];
      }
    }
    if (node.attrs.clipPath) {
      const refId = extractLocalSvgUrlId(node.attrs.clipPath);
      if (refId !== null && !clipDefIds.has(refId)) {
        delete node.attrs.clipPath;
      }
    }
    if ("mask" in node.attrs) {
      delete node.attrs.mask;
    }
    for (const child of node.children) prune(child);
  };
  prune(tree);
}

/**
 * Scope all local def IDs and matching same-SVG `url(#id)` references in a
 * sanitized SVG AST so multiple inline SVGs on the same slide defining the same
 * local ID (e.g. `id="warm"`) never collide in Chromium's document-wide ID table.
 */
export function scopeSanitizedSvgTree(
  tree: SanitizedSvgNode,
  scopePrefix: string,
): SanitizedSvgNode {
  const safePrefix = normalizeSvgScopePrefix(scopePrefix);
  const { paintDefIds, clipDefIds } = collectSanitizedSvgDefIds(tree);

  const cloneScoped = (
    node: SanitizedSvgNode,
    isRoot: boolean,
  ): SanitizedSvgNode => {
    const nextAttrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(node.attrs)) {
      if (k === "mask") continue;
      if (k === "id") {
        if (SAFE_SVG_ID_RE.test(v)) {
          nextAttrs.id = `${safePrefix}-${v}`;
        }
        continue;
      }
      if (k === "fill" || k === "stroke") {
        const refId = extractLocalSvgUrlId(v);
        if (refId !== null) {
          if (paintDefIds.has(refId)) {
            nextAttrs[k] = `url(#${safePrefix}-${refId})`;
          }
          continue;
        }
      }
      if (k === "clipPath") {
        const refId = extractLocalSvgUrlId(v);
        if (refId !== null) {
          if (clipDefIds.has(refId)) {
            nextAttrs.clipPath = `url(#${safePrefix}-${refId})`;
          }
          continue;
        }
      }
      nextAttrs[k] = v;
    }
    return {
      tag: node.tag,
      attrs: nextAttrs,
      ...(node.text ? { text: node.text } : {}),
      children: node.children.map((child) => cloneScoped(child, false)),
      ...(isRoot ? { idScope: safePrefix } : {}),
    };
  };

  return cloneScoped(tree, true);
}

/**
 * Strip dangling, cross-SVG, disallowed (`mask`), or external `url(...)` paint
 * and `clip-path` references from an edited inline `<svg>` DOM subtree before
 * serializing back to `deck.html`, while preserving valid same-SVG refs.
 */
function sanitizeSerializedSvgRefs(node: Element): void {
  const svgs =
    node.tagName.toLowerCase() === "svg"
      ? [node]
      : Array.from(node.querySelectorAll("svg"));

  for (const svg of svgs) {
    const paintDefIds = new Set<string>();
    const clipDefIds = new Set<string>();

    const collectAllowedDefs = (el: Element, depth: number): void => {
      if (depth > MAX_SVG_DEPTH) return;
      const canonical = CANONICAL_SVG_TAGS.get(el.tagName.toLowerCase());
      if (!canonical) return;
      const id = el.getAttribute("id")?.trim();
      if (id && SAFE_SVG_ID_RE.test(id)) {
        if (SVG_PAINT_DEF_TAGS.has(canonical)) paintDefIds.add(id);
        if (canonical === "clipPath") clipDefIds.add(id);
      }
      for (const child of Array.from(el.children)) {
        collectAllowedDefs(child, depth + 1);
      }
    };
    collectAllowedDefs(svg, 0);

    const guardPaintValue = (
      raw: string,
      allowedIds: ReadonlySet<string>,
    ): boolean => {
      const val = raw.trim();
      if (!val) return true;
      if (UNSAFE_SVG_ATTR_VAL_RE.test(val)) return false;
      if (/url\s*\(/i.test(val)) {
        const refId = extractLocalSvgUrlId(val);
        return refId !== null && allowedIds.has(refId);
      }
      return true;
    };

    const allElements = [svg, ...Array.from(svg.querySelectorAll("*"))];
    for (const el of allElements) {
      for (const attr of ["fill", "stroke"] as const) {
        const raw = el.getAttribute(attr);
        if (raw !== null && !guardPaintValue(raw, paintDefIds)) {
          el.removeAttribute(attr);
        }
      }
      const clipAttr = el.getAttribute("clip-path");
      if (
        clipAttr !== null &&
        clipAttr.trim().toLowerCase() !== "none" &&
        !guardPaintValue(clipAttr, clipDefIds)
      ) {
        el.removeAttribute("clip-path");
      }
      const maskAttr = el.getAttribute("mask");
      if (maskAttr !== null && maskAttr.trim().toLowerCase() !== "none") {
        el.removeAttribute("mask");
      }

      const style = getInlineStyle(el);
      if (style) {
        for (const prop of ["fill", "stroke"] as const) {
          const val = style.getPropertyValue(prop);
          if (val && !guardPaintValue(val, paintDefIds)) {
            style.removeProperty(prop);
          }
        }
        const clipStyle = style.getPropertyValue("clip-path");
        if (
          clipStyle &&
          clipStyle.trim().toLowerCase() !== "none" &&
          !guardPaintValue(clipStyle, clipDefIds)
        ) {
          style.removeProperty("clip-path");
        }
        const maskStyle = style.getPropertyValue("mask");
        if (maskStyle && maskStyle.trim().toLowerCase() !== "none") {
          style.removeProperty("mask");
        }
      }
    }
  }
}

function hasDrawableSvgChild(node: SanitizedSvgNode): boolean {
  if (DRAWABLE_SVG_TAGS.has(node.tag)) return true;
  return node.children.some((c) => hasDrawableSvgChild(c));
}

/**
 * Convert an inline `<svg>` DOM element into a strictly allowlisted pure-data
 * AST for safe React rendering (no `script`, no `foreignObject`, no `on*`, no
 * `href`/`javascript:`, no `style`, no `dangerouslySetInnerHTML`).
 */
export function sanitizeInlineSvgElement(
  svgEl: Element,
  scopePrefix?: string,
): SanitizedSvgNode | null {
  if (svgEl.tagName.toLowerCase() !== "svg") return null;

  let count = 0;

  const walk = (el: Element, depth: number): SanitizedSvgNode | null => {
    if (depth > MAX_SVG_DEPTH || count >= MAX_SVG_NODES) return null;
    const lowerTag = el.tagName.toLowerCase();
    const canonical = CANONICAL_SVG_TAGS.get(lowerTag);
    if (!canonical) return null;
    count += 1;

    const attrs: Record<string, string> = {};
    for (const attr of Array.from(el.attributes)) {
      const attrLower = attr.name.toLowerCase();
      if (attrLower.startsWith("on")) continue;
      const reactKey = ALLOWED_SVG_ATTRS.get(attrLower);
      if (!reactKey) continue;
      const safeVal = sanitizeSvgAttrValue(attrLower, attr.value);
      if (safeVal !== undefined) {
        attrs[reactKey] = safeVal;
      }
    }

    const children: SanitizedSvgNode[] = [];
    let textContent = "";
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 1) {
        const next = walk(child as Element, depth + 1);
        if (next) children.push(next);
      } else if (
        child.nodeType === 3 &&
        (canonical === "text" ||
          canonical === "tspan" ||
          canonical === "title" ||
          canonical === "desc")
      ) {
        textContent += child.nodeValue ?? "";
      }
    }

    const text = textContent.trim()
      ? sanitizeCanvasText(textContent).slice(0, 500)
      : undefined;
    return {
      tag: canonical,
      attrs,
      ...(text ? { text } : {}),
      children,
    };
  };

  const tree = walk(svgEl, 0);
  if (!tree || !hasDrawableSvgChild(tree)) return null;

  // Allow local fragment refs `url(#validId)` ONLY when `validId` matches an
  // allowlisted definition inside this SAME sanitized `<svg>` tree.
  pruneUnresolvedSvgFragmentRefs(tree);

  // Ensure a clean viewBox so the SVG scales crisply inside its 16:9 canvas box.
  if (!tree.attrs.viewBox) {
    const wNum = Number.parseFloat(tree.attrs.width ?? "");
    const hNum = Number.parseFloat(tree.attrs.height ?? "");
    if (
      Number.isFinite(wNum) &&
      wNum > 0 &&
      Number.isFinite(hNum) &&
      hNum > 0
    ) {
      tree.attrs.viewBox = `0 0 ${wNum} ${hNum}`;
    }
  }
  delete tree.attrs.width;
  delete tree.attrs.height;

  return scopePrefix ? scopeSanitizedSvgTree(tree, scopePrefix) : tree;
}

const UUID_LEN = 36;
const MAX_RANDOM_ID_STEM_LEN = 64 - 1 - UUID_LEN; // 27 -> `${stem}-${uuid}` always <= 64 chars
const MAX_TRACKED_DELETED_IDS_PER_SLIDE = 2_048;

/** Session-scoped deleted element IDs per slide so reinserting NEVER reuses a deleted ID. */
const deletedElementIdsBySlide = new Map<string, Set<string>>();

function recordDeletedCanvasElementId(
  slideId: string,
  elementId: string,
): void {
  let set = deletedElementIdsBySlide.get(slideId);
  if (!set) {
    set = new Set<string>();
    deletedElementIdsBySlide.set(slideId, set);
  }
  if (set.size >= MAX_TRACKED_DELETED_IDS_PER_SLIDE) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(elementId);
}

/** Read bounded, schema-valid deleted element IDs persisted on the slide DOM across reloads. */
function readPersistedDeletedElementIds(
  ...nodes: ReadonlyArray<Element | null | undefined>
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const node of nodes) {
    const raw = node?.getAttribute(DELETED_IDS_ATTR);
    if (!raw) continue;
    for (const part of raw.split(",")) {
      const id = part.trim();
      if (!id || !SLIDE_ELEMENT_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= MAX_PERSISTED_DELETED_IDS_PER_SLIDE) return out;
    }
  }
  return out;
}

/** Persist a retired element ID onto the slide element so reloads never reassign retired positional IDs. */
function persistDeletedElementIdOnSlide(
  host: Element,
  fallbackNodes: ReadonlyArray<Element | null | undefined>,
  elementId: string,
): void {
  if (!SLIDE_ELEMENT_ID_RE.test(elementId)) return;
  const existing = readPersistedDeletedElementIds(host, ...fallbackNodes);
  const next = existing.filter((id) => id !== elementId);
  next.push(elementId);
  const bounded =
    next.length > MAX_PERSISTED_DELETED_IDS_PER_SLIDE
      ? next.slice(next.length - MAX_PERSISTED_DELETED_IDS_PER_SLIDE)
      : next;
  host.setAttribute(DELETED_IDS_ATTR, bounded.join(","));
}

function randomElementUuid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return c.randomUUID();
  }
  if (c && typeof c.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
      "",
    );
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  const randHex = (len: number) =>
    Array.from({ length: len }, () =>
      Math.floor(Math.random() * 16).toString(16),
    ).join("");
  return `${randHex(8)}-${randHex(4)}-4${randHex(3)}-8${randHex(3)}-${randHex(12)}`;
}

/** Generate a collision-free unique element ID with a full UUID so deleting and re-adding never reuses an old ID. */
export function uniqueRandomCanvasElementId(
  prefix: string,
  used: ReadonlySet<string>,
): string {
  const cleaned = prefix
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .slice(0, MAX_RANDOM_ID_STEM_LEN)
    .replace(/-+$/, "");
  const stem = cleaned && SLIDE_ELEMENT_ID_RE.test(cleaned) ? cleaned : "el";
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = `${stem}-${randomElementUuid()}`;
    if (SLIDE_ELEMENT_ID_RE.test(candidate) && !used.has(candidate)) {
      return candidate;
    }
  }
  return uniqueCanvasElementId(`${stem}-${Date.now().toString(36)}`, used);
}

function uniqueCanvasElementId(
  base: string,
  used: ReadonlySet<string>,
): string {
  const cleaned = base
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .slice(0, 52);
  const stem = cleaned && SLIDE_ELEMENT_ID_RE.test(cleaned) ? cleaned : "el";
  if (!used.has(stem)) return stem;
  let i = 2;
  while (i < 10_000) {
    const candidate = `${stem}-${i}`.slice(0, 64);
    if (!used.has(candidate)) return candidate;
    i += 1;
  }
  return `el-${Date.now()}`;
}

function parseInlineDecls(el: Element): Map<string, string> {
  const map = new Map<string, string>();
  const raw = el.getAttribute("style");
  if (!raw) return map;
  for (const part of raw.split(";")) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (prop && val) map.set(prop, val);
  }
  return map;
}

function parseDimensionPct(
  val: string | undefined,
  basisPx: number,
): number | null {
  if (!val) return null;
  const trimmed = val.trim().toLowerCase();
  const pct = trimmed.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))%$/);
  if (pct) {
    const n = Number.parseFloat(pct[1] ?? "");
    return Number.isFinite(n) ? n : null;
  }
  const px = trimmed.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))px$/);
  if (px && basisPx > 0) {
    const n = Number.parseFloat(px[1] ?? "");
    return Number.isFinite(n) ? (n / basisPx) * 100 : null;
  }
  return null;
}

function parseFontSize(
  val: string | undefined,
  tag: string,
  slideBasisW: number,
): number {
  if (val) {
    const trimmed = val.trim().toLowerCase();
    const px = trimmed.match(/^(\d+(?:\.\d+)?)px$/);
    if (px) {
      const n = Number.parseFloat(px[1] ?? "");
      if (Number.isFinite(n) && n > 0) {
        // Scale 1920px-authored slides down to 720px reference scale (0.375)
        const scaled = slideBasisW >= 1400 ? n * (720 / slideBasisW) : n;
        return Math.max(10, Math.min(44, Math.round(scaled)));
      }
    }
    const cqw = trimmed.match(/^(\d+(?:\.\d+)?)cqw$/);
    if (cqw) {
      const n = Number.parseFloat(cqw[1] ?? "");
      if (Number.isFinite(n) && n > 0) {
        return Math.max(10, Math.min(44, Math.round(n / 0.145)));
      }
    }
  }
  if (tag === "h1") return 32;
  if (tag === "h2") return 24;
  if (tag === "h3") return 20;
  return 14;
}

function parseFontWeight(val: string | undefined, tag: string): number {
  if (val) {
    const trimmed = val.trim().toLowerCase();
    if (trimmed === "bold") return 700;
    if (trimmed === "normal") return 400;
    const n = Number.parseInt(trimmed, 10);
    if (Number.isFinite(n) && n >= 100 && n <= 900) return n;
  }
  if (tag === "h1") return 750;
  if (tag === "h2") return 700;
  if (tag === "h3") return 650;
  return 400;
}

function rgbToHex(rgb: readonly [number, number, number]): string {
  const hex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, "0");
  return `#${hex(rgb[0])}${hex(rgb[1])}${hex(rgb[2])}`;
}

function resolveSlideContentRoot(
  slideNode: HTMLElement,
  kind: "os-page" | "slide-elements",
): HTMLElement {
  const meaningfulChildren = Array.from(slideNode.children).filter(
    (c): c is HTMLElement =>
      c instanceof HTMLElement &&
      !RAW_TEXT_OR_FORBIDDEN_TAGS.has(c.tagName.toLowerCase()),
  );
  if (kind === "os-page") {
    const first = meaningfulChildren[0];
    if (
      meaningfulChildren.length === 1 &&
      first &&
      /^(main|section|article|div)$/i.test(first.tagName)
    ) {
      return first;
    }
    return slideNode;
  }
  const first = meaningfulChildren[0];
  if (
    meaningfulChildren.length === 1 &&
    first &&
    first.tagName.toLowerCase() === "main"
  ) {
    return first;
  }
  return slideNode;
}

function isHiddenElement(el: Element): boolean {
  if (el.hasAttribute("hidden")) return true;
  const decls = parseInlineDecls(el);
  return decls.get("display")?.toLowerCase() === "none";
}

function hasDirectNonWhitespaceText(el: Element): boolean {
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3 && (child.nodeValue ?? "").trim().length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if `el` contains any nested block, graphic, raw-text/forbidden,
 * or explicit canvas-element descendant. A node where this returns true MUST
 * NEVER be treated as a single flat text box (editing it would destroy siblings).
 */
function hasChildBlockOrGraphic(el: Element): boolean {
  const parentTag = el.tagName.toLowerCase();
  const allowInlineSpan =
    PRIMARY_TEXT_BLOCK_TAGS.has(parentTag) || hasDirectNonWhitespaceText(el);
  const stack: Element[] = Array.from(el.children);
  while (stack.length > 0) {
    const child = stack.pop();
    if (!child) continue;
    const tag = child.tagName.toLowerCase();
    if (
      RAW_TEXT_OR_FORBIDDEN_TAGS.has(tag) ||
      SAFE_GRAPHIC_TAGS.has(tag) ||
      child.hasAttribute("data-canvas-el") ||
      child.hasAttribute("data-oa-el-id") ||
      child.hasAttribute(FLOW_SPACER_ATTR)
    ) {
      return true;
    }
    if (INLINE_PHRASING_TAGS.has(tag)) {
      for (const grand of Array.from(child.children)) stack.push(grand);
      continue;
    }
    if (tag === "span" && allowInlineSpan) {
      for (const grand of Array.from(child.children)) stack.push(grand);
      continue;
    }
    return true;
  }
  return false;
}

function isInsideHiddenOrForbidden(el: Element, stopAt: Element): boolean {
  let cur: Element | null = el.parentElement;
  while (cur && cur !== stopAt) {
    const tag = cur.tagName.toLowerCase();
    if (
      RAW_TEXT_OR_FORBIDDEN_TAGS.has(tag) ||
      isHiddenElement(cur) ||
      cur.hasAttribute(FLOW_SPACER_ATTR)
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function collectFlowSpacersByElId(root: HTMLElement): Map<string, Element> {
  const byId = new Map<string, Element>();
  for (const spacer of Array.from(
    root.querySelectorAll(`[${FLOW_SPACER_ATTR}]`),
  )) {
    if (isHiddenElement(spacer) || isInsideHiddenOrForbidden(spacer, root)) {
      continue;
    }
    const id = spacer.getAttribute(FLOW_SPACER_ATTR)?.trim();
    if (id && !byId.has(id)) {
      byId.set(id, spacer);
    }
  }
  return byId;
}

/**
 * Walk the slide DOM to collect allowlisted leaf text, shape, and graphic
 * elements in document order.
 *
 * - Strictly excludes raw-text/executable/non-content tags (`script`, `style`,
 *   `textarea`, `title`, `xmp`, `iframe`, `noembed`, `noframes`, `noscript`,
 *   `template`, etc.) and inert flow spacers (`[data-oa-flow-spacer]`).
 * - When hitting an inert `[data-oa-flow-spacer="<elId>"]` placeholder left by
 *   a relocated element, emits the moved element at its ORIGINAL document slot
 *   and skips the relocated copy later in the slide root.
 * - Walks through layout containers (`div`, `section`, `header`, `ul`, etc.)
 *   down to leaf text/graphic elements so editing a headline NEVER destroys
 *   sibling headings, subtitles, or SVGs.
 * - Accepts an optional `limit` (e.g. `MAX_ELEMENTS_PER_SLIDE` for interactive
 *   canvas elements, or `MAX_TEXT_SCAN_NODES` for Reading Mode manifest sync).
 */
function collectEditableLeafNodes(
  root: HTMLElement,
  limit = Number.POSITIVE_INFINITY,
  opts?: { forReadingMode?: boolean },
): Element[] {
  const out: Element[] = [];
  const forReadingMode = Boolean(opts?.forReadingMode);

  const nodeByElId = new Map<string, Element>();
  for (const el of Array.from(root.querySelectorAll("[data-oa-el-id]"))) {
    if (isFlowSpacerOrDescendant(el, root)) continue;
    const id = el.getAttribute("data-oa-el-id")?.trim();
    if (id && !nodeByElId.has(id)) {
      nodeByElId.set(id, el);
    }
  }

  const spacerTargetBySpacer = new Map<Element, Element>();
  const relocatedTargets = new Set<Element>();
  for (const spacer of Array.from(
    root.querySelectorAll(`[${FLOW_SPACER_ATTR}]`),
  )) {
    if (isHiddenElement(spacer) || isInsideHiddenOrForbidden(spacer, root)) {
      continue;
    }
    const targetId = spacer.getAttribute(FLOW_SPACER_ATTR)?.trim();
    if (!targetId) continue;
    const target = nodeByElId.get(targetId);
    if (
      !target ||
      target === spacer ||
      target.contains(spacer) ||
      spacer.contains(target) ||
      relocatedTargets.has(target)
    ) {
      continue;
    }
    spacerTargetBySpacer.set(spacer, target);
    relocatedTargets.add(target);
  }
  const emittedRelocated = new Set<Element>();

  const visitChildren = (parent: Element): void => {
    for (const child of Array.from(parent.children)) {
      if (out.length >= limit) return;
      visit(child);
    }
  };

  const visit = (el: Element, viaSpacer = false): void => {
    if (out.length >= limit) return;
    if (el.hasAttribute(FLOW_SPACER_ATTR)) {
      const target = spacerTargetBySpacer.get(el);
      if (target && !emittedRelocated.has(target)) {
        emittedRelocated.add(target);
        visit(target, true);
      }
      return;
    }
    if (!viaSpacer && relocatedTargets.has(el)) {
      return;
    }
    const tag = el.tagName.toLowerCase();
    if (RAW_TEXT_OR_FORBIDDEN_TAGS.has(tag)) return;
    if (isHiddenElement(el)) return;

    // Direct graphic leaf: <img> or <svg>
    if (tag === "img" || tag === "svg") {
      out.push(el);
      return;
    }

    // <figure>: leaf graphic when purely visual; recurse if it also contains caption/text blocks
    if (tag === "figure") {
      const explicitGraphic =
        el.getAttribute("data-oa-el-kind")?.trim().toLowerCase() === "graphic";
      const hasCaptionOrText =
        el.querySelector("figcaption, h1, h2, h3, h4, h5, h6, p") !== null;
      if (
        explicitGraphic ||
        (!hasCaptionOrText && el.querySelector("img, svg") !== null)
      ) {
        out.push(el);
      } else {
        visitChildren(el);
      }
      return;
    }

    if (SAFE_TEXT_TAGS.has(tag) || (forReadingMode && tag === "a")) {
      if (hasChildBlockOrGraphic(el)) {
        visitChildren(el);
        return;
      }
      const explicitCanvas =
        el.hasAttribute("data-oa-el-id") ||
        el.hasAttribute("data-oa-el-kind") ||
        el.hasAttribute("data-canvas-el");
      const text = extractPlainTextWithLineBreaks(el).trim();
      if (text.length > 0 || explicitCanvas) {
        out.push(el);
        return;
      }
      // Solid-filled empty card/shape div/section/article
      if (tag === "div" || tag === "section" || tag === "article") {
        const decls = parseInlineDecls(el);
        const bgRaw = decls.get("background-color") ?? decls.get("background");
        const parsedBg = bgRaw ? parseStrictSolidColor(bgRaw) : null;
        if (parsedBg && parsedBg.alpha >= 0.15) {
          out.push(el);
        }
      }
      return;
    }

    if (TRAVERSABLE_CONTAINER_TAGS.has(tag)) {
      visitChildren(el);
    }
  };

  visitChildren(root);
  return out;
}

function detectSlideBasis(root: HTMLElement): { w: number; h: number } {
  const decls = parseInlineDecls(root);
  const wPx = decls.get("width")?.match(/^(\d+(?:\.\d+)?)px$/i);
  const hPx = decls.get("height")?.match(/^(\d+(?:\.\d+)?)px$/i);
  const w = wPx ? Number.parseFloat(wPx[1] ?? "0") : 0;
  const h = hPx ? Number.parseFloat(hPx[1] ?? "0") : 0;
  if (w >= 640 && h >= 360) return { w, h };
  return { w: 720, h: 405 };
}

function inferElementKind(
  node: Element,
  decls: ReadonlyMap<string, string>,
): CanvasElementKind {
  const explicit = node.getAttribute("data-oa-el-kind")?.trim().toLowerCase();
  if (explicit === "text" || explicit === "shape" || explicit === "graphic") {
    return explicit;
  }
  const tag = node.tagName.toLowerCase();
  if (SAFE_GRAPHIC_TAGS.has(tag)) return "graphic";
  const bgRaw = decls.get("background-color") ?? decls.get("background");
  const parsedBg = bgRaw ? parseStrictSolidColor(bgRaw) : null;
  if (
    parsedBg &&
    parsedBg.alpha >= 0.15 &&
    !HEADING_TAGS.has(tag) &&
    tag !== "p"
  ) {
    return "shape";
  }
  return "text";
}

function extractGraphicMeta(
  node: Element,
  svgScopePrefix?: string,
): SlideCanvasGraphicMeta {
  const tag = node.tagName.toLowerCase();
  if (tag === "svg") {
    const titleText = node.querySelector("title")?.textContent;
    const alt = sanitizeCanvasLabel(
      node.getAttribute("aria-label") ?? titleText,
      "Vector graphic",
    );
    const svgTree = sanitizeInlineSvgElement(node, svgScopePrefix);
    return { type: "svg", alt, ...(svgTree ? { svgTree } : {}) };
  }
  const img =
    tag === "img"
      ? (node as HTMLImageElement)
      : node.querySelector<HTMLImageElement>(
          ":scope > img, :scope > picture > img",
        );
  if (img) {
    const src = sanitizeImageSrc(img.getAttribute("src"));
    const alt = sanitizeCanvasLabel(
      img.getAttribute("alt") ?? node.getAttribute("aria-label"),
      "Image",
    );
    return { type: "image", alt, ...(src ? { src } : {}) };
  }
  const svg = node.querySelector("svg");
  const titleText = svg?.querySelector("title")?.textContent;
  const alt = sanitizeCanvasLabel(
    node.getAttribute("aria-label") ??
      svg?.getAttribute("aria-label") ??
      titleText,
    "Vector graphic",
  );
  const svgTree = svg ? sanitizeInlineSvgElement(svg, svgScopePrefix) : null;
  return { type: "svg", alt, ...(svgTree ? { svgTree } : {}) };
}

function isInsideRunningChrome(node: Element, root: HTMLElement): boolean {
  const nodeTag = node.tagName.toLowerCase();
  const isTitleHeading = nodeTag === "h1" || nodeTag === "h2";
  let cur: Element | null = node.parentElement;
  while (cur && cur !== root) {
    const tag = cur.tagName.toLowerCase();
    if (tag === "footer" || tag === "nav") return true;
    const cls = cur.getAttribute("class") ?? "";
    if (RUNNING_CHROME_CLASS_RE.test(cls)) return true;
    // Semantic <header> often wraps the slide's primary <h1>/<h2> title alongside
    // an eyebrow; only treat non-heading metadata inside plain <header> as chrome.
    if (tag === "header" && !isTitleHeading) return true;
    cur = cur.parentElement;
  }
  const selfClass = node.getAttribute("class") ?? "";
  if (RUNNING_CHROME_CLASS_RE.test(selfClass)) return true;
  const label = node.getAttribute("data-oa-el-label")?.trim() ?? "";
  if (RUNNING_CHROME_LABEL_RE.test(label)) return true;
  return false;
}

function isEyebrowLikeNode(
  node: Element,
  text: string,
  decls: ReadonlyMap<string, string>,
  fontSize: number,
): boolean {
  const tag = node.tagName.toLowerCase();
  if (HEADING_TAGS.has(tag)) return false;
  const label = node.getAttribute("data-oa-el-label")?.trim().toLowerCase();
  if (label === "eyebrow") return true;
  const cls = node.getAttribute("class") ?? "";
  if (EYEBROW_CLASS_RE.test(cls)) return true;
  const isMono =
    Boolean(decls.get("font-family")?.toLowerCase().includes("mono")) ||
    (decls.get("text-transform")?.toLowerCase() === "uppercase" &&
      fontSize <= 13);
  return isMono && text.trim().length <= 42;
}

interface ResolvedSlideCanvasInternal {
  parsed: ParsedSlideCanvas;
  doc: Document;
  slideNode: HTMLElement;
  slideAttrHost: HTMLElement;
  root: HTMLElement;
  container: HTMLElement;
  basis: { w: number; h: number };
  entries: Array<{
    element: SlideCanvasElement;
    node: Element;
    hasExplicitBox: boolean;
  }>;
}

const FONT_STYLESHEET_HOST_RE =
  /^(?:fonts\.googleapis\.com|fonts\.gstatic\.com|fonts\.bunny\.net)$/i;

const SHELL_SELECTOR_TOKEN_RE =
  /^(?:html|body|\*|:root|\.os-stage|\.os-frame|\.os-page|\.os-counter|\.os-controls|\.os-progress|\.os-bar|\.os-nav|#os-frame|#os-cur|#os-total)$/i;

const SHELL_SURFACE_SELECTOR_TOKEN_RE =
  /^(?:\.os-stage|\.os-frame|\.os-page|#os-frame)$/i;

const STARTER_SLIDE_SELECTOR_RE =
  /^\.os-starter-slide(?:\s*(?:>\s*)?(?:h[1-6]|p))?$/i;

const STARTER_SLIDE_SAFE_PROPS = new Set([
  "width",
  "height",
  "max-width",
  "margin",
  "padding",
  "box-sizing",
  "display",
  "flex-direction",
  "align-items",
  "justify-content",
  "gap",
  "text-align",
  "background",
  "background-color",
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
]);

const LOSSY_SHELL_SURFACE_PROPS = new Set([
  "grid-template",
  "grid-template-columns",
  "grid-template-rows",
  "grid-template-areas",
  "grid-auto-flow",
  "grid-auto-columns",
  "grid-auto-rows",
  "gap",
  "row-gap",
  "column-gap",
  "columns",
  "column-count",
  "column-width",
  "box-shadow",
  "text-shadow",
  "clip-path",
  "mask",
  "mask-image",
  "backdrop-filter",
  "-webkit-backdrop-filter",
  "filter",
  "mix-blend-mode",
  "animation",
  "animation-name",
]);

const LOSSY_LAYOUT_PROPS = new Set([
  "grid",
  "grid-template",
  "grid-template-columns",
  "grid-template-rows",
  "grid-template-areas",
  "grid-area",
  "grid-column",
  "grid-column-start",
  "grid-column-end",
  "grid-row",
  "grid-row-start",
  "grid-row-end",
  "grid-auto-flow",
  "grid-auto-columns",
  "grid-auto-rows",
  "place-items",
  "place-content",
  "place-self",
  "align-items",
  "align-content",
  "align-self",
  "justify-items",
  "justify-content",
  "justify-self",
  "flex",
  "flex-direction",
  "flex-wrap",
  "flex-flow",
  "flex-grow",
  "flex-shrink",
  "flex-basis",
  "gap",
  "row-gap",
  "column-gap",
  "columns",
  "column-count",
  "column-width",
]);

const LOSSY_VISUAL_PROPS = new Set([
  "box-shadow",
  "text-shadow",
  "clip-path",
  "mask",
  "mask-image",
  "backdrop-filter",
  "-webkit-backdrop-filter",
  "filter",
  "mix-blend-mode",
  "transform",
  "animation",
  "animation-name",
]);

const LOSSY_SURFACE_BORDER_PROPS = new Set([
  "border",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-radius",
  "border-inline",
  "border-block",
  "outline",
]);

const LOSSY_POSITION_OFFSET_PROPS = new Set([
  "inset",
  "inset-block",
  "inset-inline",
  "top",
  "right",
  "bottom",
  "left",
  "z-index",
]);

const LOSSY_MEDIA_SIZING_PROPS = new Set([
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "aspect-ratio",
  "object-fit",
  "object-position",
]);

const LOSSY_DISPLAY_RE =
  /^(?:grid|inline-grid|flex|inline-flex|table|inline-table|table-row|table-cell|table-header-group|table-row-group|contents)$/i;
const LOSSY_POSITION_RE = /^(?:absolute|fixed|sticky)$/i;
const LOSSY_BG_FN_RE = /(?:gradient\s*\(|url\s*\(|image-set\s*\()/i;
const CSS_VAR_FN_RE = /var\s*\(/i;
const PSEUDO_ELEMENT_RE = /::?(?:before|after)\b/i;
const NON_CANVAS_HTML_TAG_RE = /^(?:table|canvas|video|audio)$/i;

interface ParsedCssStyleRule {
  selector: string;
  decls: Array<[string, string]>;
}

function isFontStylesheetUrl(raw: string): boolean {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, "");
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    return (
      (u.protocol === "https:" || u.protocol === "http:") &&
      FONT_STYLESHEET_HOST_RE.test(u.hostname)
    );
  } catch {
    return false;
  }
}

function stripCssComments(css: string): string {
  let out = "";
  let i = 0;
  let quote: '"' | "'" | null = null;
  while (i < css.length) {
    const ch = css[i];
    const next = css[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    // An escaped quote in a class name (`.before\\:content-\\[\\'\\'\\]`) opens nothing.
    if (ch === "\\" && next !== undefined) {
      out += ch + next;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) break;
      out += " ";
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function splitRespectingParens(raw: string, sep: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === sep && parenDepth === 0 && bracketDepth === 0) {
      parts.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(raw.slice(start).trim());
  return parts.filter(Boolean);
}

function parseCssDeclarations(body: string): Array<[string, string]> {
  const decls: Array<[string, string]> = [];
  for (const part of splitRespectingParens(body, ";")) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part
      .slice(colon + 1)
      .replace(/!\s*important\s*$/i, "")
      .trim();
    if (prop && val) decls.push([prop, val]);
  }
  return decls;
}

function findMatchingBrace(css: string, openIdx: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = openIdx; i < css.length; i += 1) {
    const ch = css[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractCssStyleRules(css: string): {
  rules: ParsedCssStyleRule[];
  hasNonFontImport: boolean;
  /** Some of it could not be read, so nothing is known about what it styles. */
  unreadable: boolean;
} {
  const cleaned = stripCssComments(css);
  const rules: ParsedCssStyleRule[] = [];
  let hasNonFontImport = false;
  let unreadable = false;

  const parseBlock = (src: string, depth: number): void => {
    if (depth > 6) return;
    let i = 0;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i] ?? "")) i += 1;
      if (i >= src.length) break;

      const nextBrace = src.indexOf("{", i);
      const nextSemi = src.indexOf(";", i);

      if (nextSemi >= 0 && (nextBrace < 0 || nextSemi < nextBrace)) {
        const stmt = src.slice(i, nextSemi).trim();
        if (/^@import\b/i.test(stmt)) {
          const urlMatch =
            stmt.match(/url\(\s*([^)]+)\s*\)/i) ??
            stmt.match(/^@import\s+(['"][^'"]+['"])/i);
          if (!urlMatch?.[1] || !isFontStylesheetUrl(urlMatch[1])) {
            hasNonFontImport = true;
          }
        }
        i = nextSemi + 1;
        continue;
      }

      if (nextBrace < 0) break;
      const prelude = src.slice(i, nextBrace).trim();
      const closeIdx = findMatchingBrace(src, nextBrace);
      if (closeIdx < 0) {
        unreadable = true;
        break;
      }
      const body = src.slice(nextBrace + 1, closeIdx);
      i = closeIdx + 1;

      if (!prelude) continue;
      if (prelude.startsWith("@")) {
        if (
          /^@(?:media|supports|layer|container|scope|starting-style)\b/i.test(
            prelude,
          )
        ) {
          parseBlock(body, depth + 1);
        }
        continue;
      }

      const decls = parseCssDeclarations(body);
      if (decls.length > 0) {
        rules.push({ selector: prelude, decls });
      }
    }
  };

  parseBlock(cleaned, 0);
  return { rules, hasNonFontImport, unreadable };
}

function stripSimpleShellModifiers(rawSelector: string): string | null {
  const s = rawSelector.trim();
  if (!s) return null;
  // Allow only plain attribute selectors (e.g. [hidden], [data-idx="0"],
  // [data-slide-id="cover"], [data-theme="dark"]), simple state pseudos,
  // and :root's :not([data-theme="light"]) dark-mode override.
  // Never blindly strip :has(...), :is(...), :where(...), or combinators.
  const withoutSafeAttrs = s
    .replace(/\[[a-z0-9_-]+(?:[~|^$*]?=(?:"[^"]*"|'[^']*'|[^\]]*))?\]/gi, "")
    .replace(/:not\(\s*\[data-theme=(?:"[^"]*"|'[^']*')\]\s*\)/gi, "")
    .replace(
      /::?(?:before|after|first-line|first-letter|placeholder|marker|backdrop|selection)\b/gi,
      "",
    )
    .replace(
      /:(?:hover|focus|focus-visible|focus-within|active|visited)\b/gi,
      "",
    )
    .trim();
  return withoutSafeAttrs;
}

function isPureShellSelector(rawSelector: string): boolean {
  const base = stripSimpleShellModifiers(rawSelector);
  if (base === null) return true;
  return SHELL_SELECTOR_TOKEN_RE.test(base);
}

function isShellSurfaceSelector(rawSelector: string): boolean {
  const base = stripSimpleShellModifiers(rawSelector);
  if (!base) return false;
  return SHELL_SURFACE_SELECTOR_TOKEN_RE.test(base);
}

function hasLossyShellSurfaceDecl(
  decls: ReadonlyArray<[string, string]>,
): boolean {
  for (const [prop, val] of decls) {
    const low = val.toLowerCase();
    if (LOSSY_SHELL_SURFACE_PROPS.has(prop)) return true;
    if (prop === "background-image" && low !== "none") return true;
    if (
      (prop === "background" || prop === "background-color") &&
      LOSSY_BG_FN_RE.test(low)
    ) {
      return true;
    }
    if (
      prop === "display" &&
      /^(?:flex|inline-flex|table|inline-table)$/i.test(low)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whitelist PR #5251 (#5249) `STARTER_SLIDES_HTML` rules (`.os-starter-slide`,
 * `.os-starter-slide h1`, `.os-starter-slide p`) so brand-new `+ New -> Slides`
 * decks remain editable on the visual canvas while rejecting any custom layout,
 * gradient, shadow, border, or nested class rules added on top.
 */
function isAllowedStarterSlideRule(
  rawSelector: string,
  decls: ReadonlyArray<[string, string]>,
): boolean {
  const trimmed = rawSelector.trim();
  if (!STARTER_SLIDE_SELECTOR_RE.test(trimmed)) return false;
  const isContainer = /^\.os-starter-slide$/i.test(trimmed);
  for (const [prop, val] of decls) {
    if (!STARTER_SLIDE_SAFE_PROPS.has(prop)) return false;
    const low = val.toLowerCase();
    if (LOSSY_BG_FN_RE.test(low)) return false;
    if (prop === "display") {
      if (!isContainer || low !== "flex") return false;
    }
    if (
      (prop === "background" ||
        prop === "background-color" ||
        prop === "color") &&
      CSS_VAR_FN_RE.test(low) &&
      !/^var\(\s*--(?:bg|fg|muted|accent)\s*\)$/i.test(low)
    ) {
      return false;
    }
  }
  return true;
}

const STAGE_CENTERING_PROPS = new Set([
  "position",
  "inset",
  "top",
  "right",
  "bottom",
  "left",
  "width",
  "height",
  "display",
  "align-items",
  "justify-content",
  "background",
  "background-color",
  "overflow",
]);

function isStarterShellStageFlex(
  rawSelector: string,
  decls: ReadonlyArray<[string, string]>,
): boolean {
  if (!/^\.os-stage$/i.test(rawSelector.trim())) return false;
  for (const [prop, val] of decls) {
    if (!STAGE_CENTERING_PROPS.has(prop)) return false;
    const low = val.toLowerCase();
    if (LOSSY_BG_FN_RE.test(low)) return false;
    if (prop === "display" && low !== "flex" && low !== "grid") return false;
  }
  return true;
}

function stripPseudoForMatch(selector: string): string {
  return selector
    .replace(
      /::?(?:before|after|first-line|first-letter|placeholder|marker|backdrop|selection)\b/gi,
      "",
    )
    .replace(
      /:(?:hover|focus|focus-visible|focus-within|active|visited)\b/gi,
      "",
    )
    .trim();
}

function hasLossySlideSurfaceDecl(
  decls: ReadonlyArray<[string, string]>,
): boolean {
  for (const [prop, val] of decls) {
    if (prop === "display" && LOSSY_DISPLAY_RE.test(val)) return true;
    if (LOSSY_LAYOUT_PROPS.has(prop) || LOSSY_VISUAL_PROPS.has(prop)) {
      return true;
    }
    if (LOSSY_SURFACE_BORDER_PROPS.has(prop)) {
      if (val !== "0" && val !== "none") return true;
    }
    if (prop === "background-image" && val.toLowerCase() !== "none") {
      return true;
    }
    if (
      (prop === "background" || prop === "background-color") &&
      (LOSSY_BG_FN_RE.test(val) || CSS_VAR_FN_RE.test(val))
    ) {
      return true;
    }
    if (CSS_VAR_FN_RE.test(val)) return true;
  }
  return false;
}

function hasLossyContentDecl(
  decls: ReadonlyArray<[string, string]>,
  matchesMediaOrSvg: boolean,
): boolean {
  for (const [prop, val] of decls) {
    const low = val.toLowerCase();
    if (prop === "display" && LOSSY_DISPLAY_RE.test(low)) return true;
    if (prop === "position" && LOSSY_POSITION_RE.test(low)) return true;
    if (
      LOSSY_LAYOUT_PROPS.has(prop) ||
      LOSSY_VISUAL_PROPS.has(prop) ||
      LOSSY_POSITION_OFFSET_PROPS.has(prop)
    ) {
      return true;
    }
    if (LOSSY_SURFACE_BORDER_PROPS.has(prop)) {
      if (low !== "0" && low !== "none") return true;
    }
    if (prop === "background-image" && low !== "none") return true;
    if (
      (prop === "background" || prop === "background-color") &&
      low !== "none" &&
      low !== "transparent" &&
      low !== "inherit" &&
      low !== "initial" &&
      low !== "unset"
    ) {
      return true;
    }
    if (prop === "opacity" && low !== "1") return true;
    if ((prop === "float" || prop === "clear") && low !== "none") return true;
    if (
      prop === "object-fit" ||
      prop === "object-position" ||
      prop === "aspect-ratio"
    ) {
      return true;
    }
    if (matchesMediaOrSvg && LOSSY_MEDIA_SIZING_PROPS.has(prop)) return true;
    if (CSS_VAR_FN_RE.test(val)) return true;
  }
  return false;
}

function safeQueryMatches(el: Element, selector: string): boolean {
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

function safeQuerySelectorAll(scope: Element, selector: string): Element[] {
  try {
    return Array.from(scope.querySelectorAll(selector));
  } catch {
    return [];
  }
}

function isSvgDescendant(el: Element): boolean {
  let cur: Element | null = el.parentElement;
  while (cur) {
    if (cur.tagName.toLowerCase() === "svg") return true;
    cur = cur.parentElement;
  }
  return false;
}

function hasExplicitInlineCanvasBox(
  decls: ReadonlyMap<string, string>,
): boolean {
  return (
    decls.get("position")?.toLowerCase() === "absolute" &&
    decls.has("left") &&
    decls.has("top") &&
    decls.has("width") &&
    decls.has("height")
  );
}

/**
 * Return true when a deck relies on stylesheet-driven CSS layout/visuals
 * (Grid/Flexbox, gradients, cards, borders, shadows, SVG sizing, CSS custom
 * properties, pseudo-elements, external stylesheets, tables, or media) that
 * `SlidesVisualCanvas` would strip and corrupt (#5250).
 *
 * Keeps simple box-positioned decks (and pure shell/stage stylesheets such as
 * `.os-stage`, `.os-frame`, `.os-page`, `.os-counter`, plus basic typography
 * rules like `v5`/`v6`/`v7` manual-edit fixtures) working on the visual canvas.
 */
function isStylesheetDrivenDeck(
  doc: Document,
  slideNodes: ReadonlyArray<HTMLElement>,
  contentKind: "os-page" | "slide-elements",
): boolean {
  // 1. Non-font external stylesheets cannot be reconstructed in SlidesVisualCanvas.
  for (const link of Array.from(
    doc.querySelectorAll('link[rel~="stylesheet"][href]'),
  )) {
    const href = link.getAttribute("href") ?? "";
    if (!isFontStylesheetUrl(href)) return true;
  }

  // 2. Collect all inline <style> rules in document order.
  const allRules: ParsedCssStyleRule[] = [];
  for (const styleEl of Array.from(doc.querySelectorAll("style"))) {
    const { rules, hasNonFontImport, unreadable } = extractCssStyleRules(
      styleEl.textContent ?? "",
    );
    if (hasNonFontImport || unreadable) return true;
    allRules.push(...rules);
  }

  // 3. Check every slide in the deck (both CSS rules and inline/DOM structure)
  // so no slide in a rich CSS deck is ever flattened behind SlidesVisualCanvas.
  for (const slideNode of slideNodes) {
    const root = resolveSlideContentRoot(slideNode, contentKind);

    // Check non-shell ancestors of slideNode (e.g. STARTER_SLIDES_HTML's `main { display: grid }`).
    const surfaceHosts: Element[] = [slideNode];
    if (root !== slideNode) surfaceHosts.push(root);
    let anc: Element | null = slideNode.parentElement;
    while (anc && anc !== doc.body && anc !== doc.documentElement) {
      if (
        !anc.classList.contains("os-stage") &&
        !anc.classList.contains("os-frame") &&
        anc.id !== "os-frame"
      ) {
        surfaceHosts.push(anc);
      }
      anc = anc.parentElement;
    }

    // (a) Check inline styles & unsupported HTML tags on slideNode, root, and descendants.
    const checkSurfaceInlineDecls = (
      decls: ReadonlyMap<string, string>,
    ): boolean => {
      for (const [prop, val] of decls) {
        const low = val.toLowerCase();
        if (
          (prop === "display" &&
            /^(?:grid|inline-grid|table|inline-table|table-row|table-cell)$/i.test(
              low,
            )) ||
          prop.startsWith("grid-template") ||
          prop.startsWith("grid-auto") ||
          (prop === "background-image" && low !== "none") ||
          ((prop === "background" || prop === "background-color") &&
            (LOSSY_BG_FN_RE.test(low) || CSS_VAR_FN_RE.test(low))) ||
          LOSSY_VISUAL_PROPS.has(prop) ||
          CSS_VAR_FN_RE.test(val)
        ) {
          return true;
        }
      }
      return false;
    };

    if (checkSurfaceInlineDecls(parseInlineDecls(slideNode))) {
      return true;
    }
    if (root !== slideNode && checkSurfaceInlineDecls(parseInlineDecls(root))) {
      return true;
    }

    const htmlDescendants = Array.from(root.querySelectorAll("*")).filter(
      (el) => !isFlowSpacerOrDescendant(el, root) && !isSvgDescendant(el),
    );
    for (const el of htmlDescendants) {
      const tag = el.tagName.toLowerCase();
      if (NON_CANVAS_HTML_TAG_RE.test(tag)) return true;
      if (
        tag === "iframe" &&
        !el.hasAttribute("data-oa-el-id") &&
        (el.getAttribute("src") ?? "").trim() !== "" &&
        (el.getAttribute("src") ?? "").trim().toLowerCase() !== "about:blank"
      ) {
        return true;
      }
      const decls = parseInlineDecls(el);
      if (decls.size === 0) continue;
      for (const [prop, val] of decls) {
        const low = val.toLowerCase();
        if (
          (prop === "background-image" && low !== "none") ||
          ((prop === "background" || prop === "background-color") &&
            (LOSSY_BG_FN_RE.test(low) || CSS_VAR_FN_RE.test(low))) ||
          LOSSY_VISUAL_PROPS.has(prop) ||
          CSS_VAR_FN_RE.test(val)
        ) {
          return true;
        }
      }
      if (!hasExplicitInlineCanvasBox(decls)) {
        const disp = decls.get("display")?.trim().toLowerCase() ?? "";
        if (LOSSY_DISPLAY_RE.test(disp) && el.children.length > 0) {
          return true;
        }
      }
    }

    // (b) Check stylesheet rules matching surface hosts or content descendants.
    for (const rule of allRules) {
      const selectors = splitRespectingParens(rule.selector, ",");
      for (const rawSel of selectors) {
        if (isAllowedStarterSlideRule(rawSel, rule.decls)) continue;
        if (isPureShellSelector(rawSel)) {
          // Reject rich layout/visual styling declared directly on `.os-page`,
          // `.os-frame`, `#os-frame`, or `.os-stage` (while keeping bare
          // `.os-page { position: absolute; inset: 0 }` and `.os-page { display: grid; place-items: center }`
          // shell rules compatible with existing visual-canvas decks).
          if (
            isShellSurfaceSelector(rawSel) &&
            !isStarterShellStageFlex(rawSel, rule.decls) &&
            hasLossyShellSurfaceDecl(rule.decls)
          ) {
            return true;
          }
          continue;
        }
        const isPseudoEl = PSEUDO_ELEMENT_RE.test(rawSel);
        const matchSel = stripPseudoForMatch(rawSel);
        if (!matchSel) continue;

        if (
          surfaceHosts.some((host) => safeQueryMatches(host, matchSel)) &&
          (isPseudoEl || hasLossySlideSurfaceDecl(rule.decls))
        ) {
          return true;
        }

        const matchedDescendants = safeQuerySelectorAll(root, matchSel).filter(
          (el) => !isFlowSpacerOrDescendant(el, root) && !isSvgDescendant(el),
        );
        if (matchedDescendants.length === 0) continue;
        if (isPseudoEl) return true;
        const matchesMediaOrSvg = matchedDescendants.some((el) => {
          const t = el.tagName.toLowerCase();
          return (
            t === "svg" ||
            t === "img" ||
            t === "figure" ||
            el.querySelector(":scope > svg, :scope > img") !== null
          );
        });
        if (hasLossyContentDecl(rule.decls, matchesMediaOrSvg)) {
          return true;
        }
      }
    }
  }

  return false;
}

function resolveSlideCanvasInternal(
  deck: SlidesManifest,
  html: string,
  slideIndex: number,
  extraUsedIds?: ReadonlySet<string>,
): ResolvedSlideCanvasInternal | null {
  if (slideIndex < 0 || slideIndex >= deck.slides.length) return null;
  const slide = deck.slides[slideIndex];
  if (!slide) return null;

  const resolved = resolveSlideDeck(deck, html);
  if (!resolved) return null;
  if (
    isStylesheetDrivenDeck(
      resolved.ctx.doc,
      resolved.ctx.nodes,
      resolved.ctx.kind,
    )
  ) {
    return null;
  }
  const slideNode = resolved.nodeForSlide(slide.id, slideIndex);
  if (!slideNode) return null;

  const root = resolveSlideContentRoot(slideNode, resolved.ctx.kind);
  const slideAttrHost = slideNode.hasAttribute("data-slide-id")
    ? slideNode
    : root.hasAttribute("data-slide-id")
      ? root
      : slideNode;
  const container = root;
  const basis = detectSlideBasis(root);

  const mini = extractSlideMiniStyles([slide], html)[slide.id];
  const background = mini?.background ?? DEFAULT_CANVAS_BG;
  const foreground = mini?.color ?? DEFAULT_CANVAS_FG;

  const nodes = collectEditableLeafNodes(root, MAX_ELEMENTS_PER_SLIDE);
  const flowSpacersById = collectFlowSpacersByElId(root);
  const persistedDomIds = new Set<string>();
  for (const el of Array.from(root.querySelectorAll("[data-oa-el-id]"))) {
    if (isFlowSpacerOrDescendant(el, root)) continue;
    const pid = el.getAttribute("data-oa-el-id")?.trim();
    if (pid && SLIDE_ELEMENT_ID_RE.test(pid)) {
      persistedDomIds.add(pid);
    }
  }
  const positionalUsedIds = new Set<string>(persistedDomIds);
  for (const did of readPersistedDeletedElementIds(slideNode, root)) {
    positionalUsedIds.add(did);
  }
  if (extraUsedIds) {
    for (const uid of extraUsedIds) positionalUsedIds.add(uid);
  }
  if (persistedDomIds.size > 0) {
    const deleted = deletedElementIdsBySlide.get(slide.id);
    if (deleted) {
      for (const did of deleted) positionalUsedIds.add(did);
    }
  }
  const assignedIds = new Set<string>();
  const kinds = nodes.map((node) =>
    inferElementKind(node, parseInlineDecls(node)),
  );
  const hasGraphic = kinds.includes("graphic");
  const hasText = kinds.includes("text");
  const splitTwoCol = hasGraphic && hasText;

  let cursorY = 16;
  let shapeCol = 0;
  let sawHeading = false;
  let subtitleAssigned = false;

  const entries: Array<{
    element: SlideCanvasElement;
    node: Element;
    hasExplicitBox: boolean;
  }> = [];

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!node) continue;
    const tag = node.tagName.toLowerCase();
    const decls = parseInlineDecls(node);
    const kind = kinds[i] ?? "text";

    const rawId = node.getAttribute("data-oa-el-id")?.trim();
    const hasPersistedId = Boolean(
      rawId && SLIDE_ELEMENT_ID_RE.test(rawId) && !assignedIds.has(rawId),
    );
    const id =
      hasPersistedId && rawId
        ? rawId
        : uniqueCanvasElementId(`${slide.id}-el-${i + 1}`, positionalUsedIds);
    assignedIds.add(id);
    positionalUsedIds.add(id);

    const parsedColor = parseStrictSolidColor(decls.get("color") ?? "");
    const parsedFill = parseStrictSolidColor(
      decls.get("background-color") ?? decls.get("background") ?? "",
    );

    const fontSize = parseFontSize(decls.get("font-size"), tag, basis.w);
    const fontWeight = parseFontWeight(decls.get("font-weight"), tag);
    const isMono =
      Boolean(decls.get("font-family")?.toLowerCase().includes("mono")) ||
      (decls.get("text-transform")?.toLowerCase() === "uppercase" &&
        fontSize <= 13);

    const rawText =
      kind === "graphic"
        ? ""
        : sanitizeCanvasText(extractPlainTextWithLineBreaks(node));

    const inChrome = isInsideRunningChrome(node, root);
    const isEyebrow =
      kind === "text" &&
      !sawHeading &&
      !inChrome &&
      (tag === "p" || tag === "span" || tag === "div") &&
      (isMono ||
        EYEBROW_CLASS_RE.test(node.getAttribute("class") ?? "") ||
        rawText.length <= 42) &&
      nodes.some((n, j) => j > i && HEADING_TAGS.has(n.tagName.toLowerCase()));

    if (HEADING_TAGS.has(tag) && !inChrome) sawHeading = true;

    let defaultLabel = "Text box";
    let graphicMeta: SlideCanvasGraphicMeta | undefined;
    if (kind === "graphic") {
      graphicMeta = extractGraphicMeta(node, makeSvgPreviewScopePrefix(id, i));
      defaultLabel = graphicMeta.alt;
    } else if (kind === "shape") {
      defaultLabel = "Card";
    } else if (inChrome) {
      defaultLabel = "Running header";
    } else if (tag === "h1") {
      defaultLabel = "Title box";
    } else if (tag === "h2" || tag === "h3") {
      defaultLabel = "Headline";
    } else if (isEyebrow) {
      defaultLabel = "Eyebrow";
    } else if (sawHeading && !subtitleAssigned) {
      defaultLabel = "Subtitle";
      subtitleAssigned = true;
    }

    const label = sanitizeCanvasLabel(
      node.getAttribute("data-oa-el-label"),
      defaultLabel,
    );

    const layoutWrapper = resolveLayoutWrapper(node, root);
    const ownLeft = parseDimensionPct(decls.get("left"), basis.w);
    const ownTop = parseDimensionPct(decls.get("top"), basis.h);
    const ownW = parseDimensionPct(decls.get("width"), basis.w);
    const ownH = parseDimensionPct(decls.get("height"), basis.h);
    const ownHasBox =
      ownLeft !== null && ownTop !== null && ownW !== null && ownH !== null;
    const wrapperDecls =
      !ownHasBox && layoutWrapper !== node
        ? parseInlineDecls(layoutWrapper)
        : null;
    const parsedLeft = wrapperDecls
      ? parseDimensionPct(wrapperDecls.get("left"), basis.w)
      : ownLeft;
    const parsedTop = wrapperDecls
      ? parseDimensionPct(wrapperDecls.get("top"), basis.h)
      : ownTop;
    const parsedW = wrapperDecls
      ? parseDimensionPct(wrapperDecls.get("width"), basis.w)
      : ownW;
    const parsedH = wrapperDecls
      ? parseDimensionPct(wrapperDecls.get("height"), basis.h)
      : ownH;

    const hasExplicitBox =
      parsedLeft !== null &&
      parsedTop !== null &&
      parsedW !== null &&
      parsedH !== null;
    const flowSpacer = flowSpacersById.get(id);

    let box: { x: number; y: number; w: number; h: number };
    if (hasExplicitBox) {
      box = clampCanvasBox({
        x: parsedLeft,
        y: parsedTop,
        w: parsedW,
        h: parsedH,
      });
      if (
        flowSpacer &&
        flowSpacer.getAttribute(FLOW_SPACER_CURSOR_ATTR) === "1"
      ) {
        const spacerDecls = parseInlineDecls(flowSpacer);
        const attrH = Number.parseFloat(
          flowSpacer.getAttribute(FLOW_SPACER_HEIGHT_ATTR) ?? "",
        );
        const spacerH =
          (Number.isFinite(attrH) && attrH > 0 ? attrH : null) ??
          parseDimensionPct(spacerDecls.get("height"), basis.h) ??
          box.h;
        if (kind === "shape") {
          const colH = Math.max(MIN_EL_H, Math.min(100, spacerH));
          const y = Math.min(68, Math.max(44, cursorY));
          shapeCol += 1;
          if (shapeCol % 2 === 0) cursorY = Math.min(82, y + colH + 4);
        } else if (kind !== "graphic") {
          const h = Math.max(MIN_EL_H, Math.min(100, spacerH));
          const y = Math.min(100 - h - 4, cursorY);
          cursorY = Math.min(84, y + h + 4);
        }
      }
    } else if (kind === "graphic") {
      box = clampCanvasBox(
        splitTwoCol
          ? { x: 65, y: 18, w: 29, h: 62 }
          : { x: 20, y: 18, w: 60, h: 60 },
      );
    } else if (kind === "shape") {
      const colW = 36;
      const colH = 26;
      const x = 6 + (shapeCol % 2) * 44;
      const y = Math.min(68, Math.max(44, cursorY));
      shapeCol += 1;
      if (shapeCol % 2 === 0) cursorY = Math.min(82, y + colH + 4);
      box = clampCanvasBox({ x, y, w: colW, h: colH });
    } else {
      const w = splitTwoCol ? 56 : isEyebrow ? 52 : tag === "h1" ? 78 : 68;
      const h =
        isEyebrow || inChrome
          ? 9
          : tag === "h1"
            ? 26
            : HEADING_TAGS.has(tag)
              ? 20
              : 18;
      const y = Math.min(100 - h - 4, cursorY);
      cursorY = Math.min(84, y + h + 4);
      box = clampCanvasBox({ x: 6, y, w, h });
    }

    const fill =
      kind === "shape"
        ? parsedFill
          ? rgbToHex(parsedFill.rgb)
          : "#2350d0"
        : undefined;
    const color =
      kind === "shape"
        ? parsedColor
          ? rgbToHex(parsedColor.rgb)
          : contrastingInkForFill(fill ?? "#2350d0")
        : parsedColor
          ? rgbToHex(parsedColor.rgb)
          : foreground;

    const text = kind === "graphic" ? (graphicMeta?.alt ?? "") : rawText;

    entries.push({
      node,
      hasExplicitBox,
      element: {
        id,
        hasPersistedId,
        kind,
        label,
        tag,
        x: box.x,
        y: box.y,
        w: box.w,
        h: box.h,
        text,
        color,
        ...(fill ? { fill } : {}),
        fontSize,
        fontWeight,
        ...(isMono ? { mono: true } : {}),
        ...(graphicMeta ? { graphic: graphicMeta } : {}),
      },
    });
  }

  return {
    parsed: {
      slideId: slide.id,
      slideIndex,
      background,
      foreground,
      elements: entries.map((e) => e.element),
    },
    doc: resolved.ctx.doc,
    slideNode,
    slideAttrHost,
    root,
    container,
    basis,
    entries,
  };
}

/**
 * Parse the current slide from `deck.html` into freeform 16:9 visual canvas
 * elements. Returns `null` (fail closed) whenever `deck.html` is unrecognized
 * or out of sync with `slides.json`.
 */
export function parseSlideCanvas(
  deck: SlidesManifest | null | undefined,
  html: string | null | undefined,
  slideIndex: number,
  opts?: { usedIds?: ReadonlySet<string> },
): ParsedSlideCanvas | null {
  if (!deck || !html) return null;
  const resolved = resolveSlideCanvasInternal(
    deck,
    html,
    slideIndex,
    opts?.usedIds,
  );
  return resolved ? resolved.parsed : null;
}

function applyPositionedCanvasContainer(container: HTMLElement): void {
  container.style.position = "relative";
  container.style.overflow = "hidden";
  if (!container.style.width) container.style.width = "100%";
  if (!container.style.height) container.style.height = "100%";
  container.style.boxSizing = "border-box";
}

function stampElementIdentity(
  node: Element,
  el: Pick<SlideCanvasElement, "id" | "kind" | "label">,
): void {
  node.setAttribute("data-oa-el-id", el.id);
  node.setAttribute("data-oa-el-kind", el.kind);
  node.setAttribute(
    "data-oa-el-label",
    sanitizeCanvasLabel(el.label, "Element"),
  );
}

/** Stamp stable `data-oa-el-id` attributes on all parsed entries without altering layout styles. */
function stampAllElementIdentities(
  entries: ReadonlyArray<{ element: SlideCanvasElement; node: Element }>,
): void {
  for (const { node, element } of entries) {
    stampElementIdentity(node, element);
  }
}

function getInlineStyle(node: Element): CSSStyleDeclaration | null {
  return "style" in node ? (node as HTMLElement | SVGElement).style : null;
}

function applyElementBoxStyle(
  node: Element,
  box: { x: number; y: number; w: number; h: number },
): void {
  const clamped = clampCanvasBox(box);
  const style = getInlineStyle(node);
  if (!style) return;
  style.position = "absolute";
  style.left = `${clamped.x}%`;
  style.top = `${clamped.y}%`;
  style.width = `${clamped.w}%`;
  style.height = `${clamped.h}%`;
  style.margin = "0";
  style.boxSizing = "border-box";
}

const INHERITED_PROMOTE_PROPS = [
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "letter-spacing",
  "line-height",
  "text-transform",
  "text-align",
] as const;

function preserveInheritedInlineStyles(
  node: Element,
  container: HTMLElement,
): void {
  const style = getInlineStyle(node);
  if (!style) return;
  const own = parseInlineDecls(node);
  let cur: Element | null = node.parentElement;
  while (cur && cur !== container) {
    const parentDecls = parseInlineDecls(cur);
    for (const prop of INHERITED_PROMOTE_PROPS) {
      if (!own.has(prop)) {
        const inheritedVal = parentDecls.get(prop);
        if (inheritedVal) {
          style.setProperty(prop, inheritedVal);
          own.set(prop, inheritedVal);
        }
      }
    }
    cur = cur.parentElement;
  }
  if (node.tagName.toLowerCase() === "li" && !own.has("list-style")) {
    style.setProperty("list-style", "none");
  }
}

function isSoleChildWrapper(
  parent: Element | null,
  child: Element,
  container: HTMLElement,
): parent is Element {
  if (!parent || parent === container) return false;
  if (parent.children.length !== 1 || parent.firstElementChild !== child) {
    return false;
  }
  return !hasDirectNonWhitespaceText(parent);
}

/**
 * When a canvas element (e.g. `<h1>`, `<img>`, or `<svg>`) is wrapped by an
 * enclosing `<a href="...">` inside the slide root through a chain of
 * sole-child wrapper ancestors (e.g. `<a href="#card"><div><h1>Title</h1></div></a>`)
 * where every ancestor along the chain up to and including `<a>` has NO other
 * sibling elements or non-whitespace text nodes, return that `<a>` so
 * promoting/positioning keeps the element intact inside its anchor.
 */
function resolveLayoutWrapper(node: Element, container: HTMLElement): Element {
  let cur: Element = node;
  let anchor: Element | null = null;
  while (isSoleChildWrapper(cur.parentElement, cur, container)) {
    cur = cur.parentElement;
    if (cur.tagName.toLowerCase() === "a") {
      anchor = cur;
    }
  }
  return anchor ?? node;
}

function applyAnchorChildFillStyle(node: Element): void {
  const style = getInlineStyle(node);
  if (!style) return;
  const own = parseInlineDecls(node);
  if (!own.has("width")) style.width = "100%";
  if (!own.has("height")) style.height = "100%";
  if (!own.has("display")) style.display = "block";
  if (node.tagName.toLowerCase() === "img" && !own.has("object-fit")) {
    style.objectFit = "contain";
  }
}

function findFlowSpacerForElement(
  root: HTMLElement,
  elementId: string,
): Element | null {
  for (const spacer of Array.from(
    root.querySelectorAll(`[${FLOW_SPACER_ATTR}]`),
  )) {
    if (isInsideHiddenOrForbidden(spacer, root)) continue;
    if (spacer.getAttribute(FLOW_SPACER_ATTR)?.trim() === elementId) {
      return spacer;
    }
  }
  return null;
}

/**
 * Clone the moved element itself (same tag, classes, and structure so CSS
 * stylesheet rules like `.copy > h1 { font-size; margin }` match 100%
 * pixel-for-pixel in saved `deck.html`) while stripping all identities,
 * links, focusability, and form-control interactivity from the clone and
 * every descendant.
 */
function createFlowSpacer(
  source: Element,
  elementId: string,
  preMoveHeightPct: number,
  advanceCursor: boolean,
): Element {
  const spacer = source.cloneNode(true) as Element;
  const allNodes: Element[] = [
    spacer,
    ...Array.from(spacer.querySelectorAll("*")),
  ];
  for (const node of allNodes) {
    for (const attr of FLOW_SPACER_STRIP_ATTRS) {
      node.removeAttribute(attr);
    }
    for (const attr of Array.from(node.attributes)) {
      if (attr.name.toLowerCase().startsWith("on")) {
        node.removeAttribute(attr.name);
      }
    }
    if (FLOW_SPACER_FORM_CONTROL_TAGS.has(node.tagName.toLowerCase())) {
      node.setAttribute("disabled", "");
    }
    if (node !== spacer) {
      const descStyle = getInlineStyle(node);
      if (descStyle) {
        descStyle.setProperty("visibility", "hidden", "important");
        descStyle.removeProperty("pointer-events");
        descStyle.removeProperty("user-select");
      }
    }
  }

  spacer.setAttribute(FLOW_SPACER_ATTR, elementId);
  spacer.setAttribute("aria-hidden", "true");
  spacer.setAttribute("inert", "");
  if (advanceCursor) {
    spacer.setAttribute(FLOW_SPACER_CURSOR_ATTR, "1");
    spacer.setAttribute(
      FLOW_SPACER_HEIGHT_ATTR,
      String(roundTenth(preMoveHeightPct)),
    );
  }

  const spacerStyle = getInlineStyle(spacer);
  if (spacerStyle) {
    spacerStyle.setProperty("opacity", "0", "important");
    spacerStyle.setProperty("visibility", "hidden", "important");
    spacerStyle.setProperty("pointer-events", "none", "important");
    spacerStyle.setProperty("user-select", "none", "important");
  }
  const userSelectVal = parseInlineDecls(spacer)
    .get("user-select")
    ?.toLowerCase()
    .replace(/\s+/g, " ");
  if (userSelectVal !== "none !important") {
    const existingStyle = (spacer.getAttribute("style") ?? "").trim();
    const sep = existingStyle && !existingStyle.endsWith(";") ? ";" : "";
    spacer.setAttribute(
      "style",
      `${existingStyle}${sep}user-select:none !important`,
    );
  }
  return spacer;
}

/**
 * Lift ONLY the moved/resized element (or its intact sole-child `<a>` wrapper)
 * onto the slide root so `position: absolute; left/top/width/height: %`
 * coordinates are slide-relative WITHOUT reparenting any untouched siblings
 * (leaving `.copy > p` CSS selectors and shared/sibling `<a>` wrappers intact).
 * Inserts an inert cloned flow spacer at the element's exact original DOM slot
 * to preserve exact stylesheet height/margins and Reading mode document order.
 */
function liftTargetElementToSlideRoot(
  ctx: ResolvedSlideCanvasInternal,
  target: ResolvedSlideCanvasInternal["entries"][number],
  box: { x: number; y: number; w: number; h: number },
): void {
  applyPositionedCanvasContainer(ctx.container);
  stampAllElementIdentities(ctx.entries);

  const targetLayoutNode = resolveLayoutWrapper(target.node, ctx.container);
  const liftedNode = targetLayoutNode;

  const existingSpacer = findFlowSpacerForElement(ctx.root, target.element.id);
  const oldParent = liftedNode.parentElement;
  const isNested = Boolean(oldParent && oldParent !== ctx.container);
  const needsFlowCursor =
    !target.hasExplicitBox && target.element.kind !== "graphic";

  if (!existingSpacer && oldParent && (isNested || needsFlowCursor)) {
    const spacer = createFlowSpacer(
      liftedNode,
      target.element.id,
      target.element.h,
      needsFlowCursor,
    );
    oldParent.insertBefore(spacer, liftedNode);
  }

  if (isNested) {
    preserveInheritedInlineStyles(liftedNode, ctx.container);
    ctx.container.appendChild(liftedNode);
  } else if (
    !existingSpacer &&
    needsFlowCursor &&
    oldParent === ctx.container
  ) {
    ctx.container.appendChild(liftedNode);
  }

  applyElementBoxStyle(liftedNode, box);
  if (targetLayoutNode !== target.node) {
    const anchorStyle = getInlineStyle(liftedNode);
    if (anchorStyle && !parseInlineDecls(liftedNode).has("display")) {
      anchorStyle.display = "block";
    }
    let inner: Element | null = target.node;
    while (inner && inner !== targetLayoutNode) {
      applyAnchorChildFillStyle(inner);
      inner = inner.parentElement;
    }
  }
}

function collectSlideUsedElementIds(
  ctx: ResolvedSlideCanvasInternal,
  extraUsedIds?: ReadonlySet<string>,
): Set<string> {
  const used = new Set(ctx.entries.map((e) => e.element.id));
  for (const node of Array.from(ctx.root.querySelectorAll("[data-oa-el-id]"))) {
    if (isFlowSpacerOrDescendant(node, ctx.root)) continue;
    const id = node.getAttribute("data-oa-el-id")?.trim();
    if (id) used.add(id);
  }
  for (const did of readPersistedDeletedElementIds(ctx.slideNode, ctx.root)) {
    used.add(did);
  }
  const deleted = deletedElementIdsBySlide.get(ctx.parsed.slideId);
  if (deleted) {
    for (const id of deleted) used.add(id);
  }
  if (extraUsedIds) {
    for (const id of extraUsedIds) used.add(id);
  }
  return used;
}

function normalizeTitleText(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").slice(0, 200);
}

interface SlideTextBlock {
  node: Element;
  tag: string;
  text: string;
  fontSize: number;
  isChrome: boolean;
  isEyebrow: boolean;
}

/**
 * Sync `slides.json` (Reading Mode + filmstrip metadata) by scanning ALL
 * visible text blocks in the slide DOM (never truncated at the 80-element
 * interactive canvas cap).
 */
function syncManifestForSlide(
  deck: SlidesManifest,
  slideIndex: number,
  root: HTMLElement,
  basis: { w: number; h: number },
  opts?: {
    editedNode?: Element;
    editedPreviousText?: string;
    deletedPreviousText?: string;
    /** The title block is untouched: keep the title and list every other line as text (#5257). */
    keepTitle?: boolean;
  },
): SlidesManifest {
  const existing = deck.slides[slideIndex];
  if (!existing) return deck;

  const allNodes = collectEditableLeafNodes(root, Number.POSITIVE_INFINITY, {
    forReadingMode: true,
  });
  const textBlocks: SlideTextBlock[] = [];
  for (const node of allNodes) {
    const decls = parseInlineDecls(node);
    const kind = inferElementKind(node, decls);
    if (kind === "graphic") continue;
    // Bound Reading mode extraction ONLY by SLIDES_LIMITS.textChars (48,000),
    // never the per-element interactive edit cap (4,000), so long untouched
    // paragraphs never lose trailing characters.
    const text = sanitizeCanvasText(
      extractPlainTextWithLineBreaks(node).trim(),
      SLIDES_LIMITS.textChars,
    );
    if (!text) continue;
    const tag = node.tagName.toLowerCase();
    const fontSize = parseFontSize(decls.get("font-size"), tag, basis.w);
    const isChrome = isInsideRunningChrome(node, root);
    const isEyebrow = isEyebrowLikeNode(node, text, decls, fontSize);
    textBlocks.push({ node, tag, text, fontSize, isChrome, isEyebrow });
  }

  const existingTitleNorm = normalizeTitleText(existing.title);
  const editedPrevNorm =
    opts?.editedPreviousText !== undefined
      ? normalizeTitleText(opts.editedPreviousText)
      : undefined;
  const deletedPrevNorm =
    opts?.deletedPreviousText !== undefined
      ? normalizeTitleText(opts.deletedPreviousText)
      : undefined;

  let titleSource: SlideTextBlock | undefined;
  let nextTitle: string;

  if (textBlocks.length === 0) {
    // All text elements were removed: never leave the deleted element's title stale.
    nextTitle = `Slide ${slideIndex + 1}`;
  } else {
    const nonChromeHeadings = textBlocks.filter(
      (b) => !b.isChrome && HEADING_TAGS.has(b.tag),
    );
    if (nonChromeHeadings.length > 0) {
      let best = nonChromeHeadings[0];
      for (const candidate of nonChromeHeadings) {
        if (
          best &&
          (HEADING_LEVEL.get(candidate.tag) ?? 9) <
            (HEADING_LEVEL.get(best.tag) ?? 9)
        ) {
          best = candidate;
        }
      }
      titleSource = best;
      nextTitle = best
        ? normalizeTitleText(best.text)
        : `Slide ${slideIndex + 1}`;
    } else {
      const contentBlocks = textBlocks.filter(
        (b) => !b.isChrome && !b.isEyebrow,
      );
      if (contentBlocks.length > 0) {
        const editedMatch =
          opts?.editedNode &&
          editedPrevNorm &&
          editedPrevNorm === existingTitleNorm
            ? contentBlocks.find((b) => b.node === opts.editedNode)
            : undefined;
        const existingMatch = contentBlocks.find(
          (b) => normalizeTitleText(b.text) === existingTitleNorm,
        );
        if (editedMatch) {
          titleSource = editedMatch;
          nextTitle = normalizeTitleText(editedMatch.text);
        } else if (existingMatch) {
          titleSource = existingMatch;
          nextTitle = normalizeTitleText(existingMatch.text);
        } else {
          let prominent = contentBlocks[0];
          for (const candidate of contentBlocks) {
            if (prominent && candidate.fontSize > prominent.fontSize) {
              prominent = candidate;
            }
          }
          titleSource = prominent;
          nextTitle = prominent
            ? normalizeTitleText(prominent.text)
            : `Slide ${slideIndex + 1}`;
        }
      } else {
        // Only running header / eyebrow blocks exist on this slide.
        // Never promote a running header or eyebrow to slide title unless it actually was the title.
        const editedWasTitle =
          opts?.editedNode &&
          editedPrevNorm &&
          editedPrevNorm === existingTitleNorm
            ? textBlocks.find((b) => b.node === opts.editedNode)
            : undefined;
        const deletedWasTitle =
          deletedPrevNorm !== undefined &&
          deletedPrevNorm.length > 0 &&
          deletedPrevNorm === existingTitleNorm;
        const existingChromeMatch = textBlocks.find(
          (b) => normalizeTitleText(b.text) === existingTitleNorm,
        );
        if (editedWasTitle) {
          titleSource = editedWasTitle;
          nextTitle = normalizeTitleText(editedWasTitle.text);
        } else if (deletedWasTitle) {
          nextTitle = `Slide ${slideIndex + 1}`;
        } else if (existingChromeMatch) {
          titleSource = existingChromeMatch;
          nextTitle = existing.title;
        } else {
          nextTitle = existing.title.trim()
            ? existing.title
            : `Slide ${slideIndex + 1}`;
        }
      }
    }
  }

  if (opts?.keepTitle) {
    nextTitle = existing.title;
    titleSource = textBlocks.find(
      (b) => normalizeTitleText(b.text) === existingTitleNorm,
    );
  }

  const bodyParts = textBlocks
    .filter((b) => b !== titleSource)
    .map((b) => b.text.trim())
    .filter(Boolean);
  const rawBody = bodyParts.join("\n");

  // Enforce global SLIDES_LIMITS.textChars across all slides so slides.json never fails schema validation.
  let otherChars = 0;
  for (let i = 0; i < deck.slides.length; i += 1) {
    if (i === slideIndex) continue;
    const s = deck.slides[i];
    if (!s) continue;
    otherChars += s.title.length + s.text.length;
    for (const alt of s.alt) otherChars += alt.length;
  }
  const altChars = existing.alt.reduce((sum, a) => sum + a.length, 0);
  const remainingBudget = Math.max(
    0,
    SLIDES_LIMITS.textChars - otherChars - altChars,
  );
  const safeTitle = nextTitle.slice(0, remainingBudget);
  const safeText = rawBody.slice(
    0,
    Math.max(0, remainingBudget - safeTitle.length),
  );

  const nextSlides = deck.slides.map((s, idx) =>
    idx === slideIndex
      ? {
          ...s,
          title: safeTitle,
          text: safeText,
        }
      : s,
  );
  return { ...deck, slides: nextSlides };
}

/** Move a canvas element to `(x, y)`% and persist back into `deck.html`. Fails closed on unrecognized HTML. */
export function moveCanvasElementInDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  slideIndex: number,
  elementId: string,
  x: number,
  y: number,
  opts?: { usedIds?: ReadonlySet<string> },
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex, opts?.usedIds);
  if (!ctx) return null;
  const target = ctx.entries.find((e) => e.element.id === elementId);
  if (!target) return null;

  const nextBox = clampCanvasBox({
    x,
    y,
    w: target.element.w,
    h: target.element.h,
  });
  liftTargetElementToSlideRoot(ctx, target, nextBox);
  if (target.element.kind === "graphic") {
    sanitizeSerializedSvgRefs(target.node);
  }

  return {
    deck: { ...deck, slides: [...deck.slides] },
    html: serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: slideIndex,
    slideId: ctx.parsed.slideId,
    selectedElementId: target.element.id,
  };
}

/** Resize a canvas element to `(x, y, w, h)`% and persist back into `deck.html`. Fails closed on unrecognized HTML. */
export function resizeCanvasElementInDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  slideIndex: number,
  elementId: string,
  box: { x: number; y: number; w: number; h: number },
  opts?: { usedIds?: ReadonlySet<string> },
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex, opts?.usedIds);
  if (!ctx) return null;
  const target = ctx.entries.find((e) => e.element.id === elementId);
  if (!target) return null;

  const nextBox = clampCanvasBox(box);
  liftTargetElementToSlideRoot(ctx, target, nextBox);
  if (target.element.kind === "graphic") {
    sanitizeSerializedSvgRefs(target.node);
  }

  return {
    deck: { ...deck, slides: [...deck.slides] },
    html: serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: slideIndex,
    slideId: ctx.parsed.slideId,
    selectedElementId: target.element.id,
  };
}

/** Update a canvas text/shape element's text content (100% XSS-safe via Text nodes + `<br>`) and sync `slides.json`. */
export function updateCanvasElementTextInDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  slideIndex: number,
  elementId: string,
  nextText: string,
  opts?: { usedIds?: ReadonlySet<string> },
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex, opts?.usedIds);
  if (!ctx) return null;
  const target = ctx.entries.find((e) => e.element.id === elementId);
  if (!target || target.element.kind === "graphic") return null;

  const targetTag = target.node.tagName.toLowerCase();
  if (
    !SAFE_TEXT_TAGS.has(targetTag) ||
    RAW_TEXT_OR_FORBIDDEN_TAGS.has(targetTag) ||
    hasChildBlockOrGraphic(target.node)
  ) {
    return null;
  }

  const previousText = target.element.text;
  const sanitized = sanitizeCanvasText(nextText);
  stampAllElementIdentities(ctx.entries);
  // Write strictly via Text nodes and <br> — NEVER innerHTML (zero XSS injection sink).
  writePlainTextWithLineBreaks(ctx.doc, target.node, sanitized);
  target.element.text = sanitized;

  const nextDeck = syncManifestForSlide(deck, slideIndex, ctx.root, ctx.basis, {
    editedNode: target.node,
    editedPreviousText: previousText,
  });

  return {
    deck: nextDeck,
    html: serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: slideIndex,
    slideId: ctx.parsed.slideId,
    selectedElementId: target.element.id,
  };
}

/**
 * Apply an allowlisted / strictly-validated color to a canvas element.
 * Rejects any unsafe/non-hex value (returns `null`).
 */
export function setCanvasElementColorInDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  slideIndex: number,
  elementId: string,
  color: string,
  opts?: { usedIds?: ReadonlySet<string> },
): SlideCanvasMutationResult | null {
  const validColor = normalizeCanvasColor(color);
  if (!validColor) return null;
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex, opts?.usedIds);
  if (!ctx) return null;
  const target = ctx.entries.find((e) => e.element.id === elementId);
  if (!target) return null;

  stampAllElementIdentities(ctx.entries);
  const style = getInlineStyle(target.node);
  if (!style) return null;
  if (target.element.kind === "shape") {
    style.backgroundColor = validColor;
    style.color = contrastingInkForFill(validColor);
  } else {
    style.color = validColor;
  }
  if (target.element.kind === "graphic") {
    sanitizeSerializedSvgRefs(target.node);
  }

  return {
    deck: { ...deck, slides: [...deck.slides] },
    html: serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: slideIndex,
    slideId: ctx.parsed.slideId,
    selectedElementId: target.element.id,
  };
}

/** Cycle the selected canvas element's color through the curated high-contrast palette. */
export function cycleCanvasElementColorInDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  slideIndex: number,
  elementId: string,
  opts?: { usedIds?: ReadonlySet<string> },
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex, opts?.usedIds);
  if (!ctx) return null;
  const target = ctx.entries.find((e) => e.element.id === elementId);
  if (!target) return null;
  const current =
    target.element.kind === "shape"
      ? (target.element.fill ?? target.element.color)
      : target.element.color;
  const next = nextCanvasPaletteColor(current);
  return setCanvasElementColorInDeck(
    deck,
    html,
    notes,
    slideIndex,
    elementId,
    next,
    opts,
  );
}

function findNonOverlappingSlot(
  existing: readonly SlideCanvasElement[],
  base: { x: number; y: number; w: number; h: number },
): { x: number; y: number; w: number; h: number } {
  let x = base.x;
  let y = base.y;
  for (let step = 0; step < 8; step += 1) {
    const collides = existing.some(
      (e) => Math.abs(e.x - x) < 3 && Math.abs(e.y - y) < 3,
    );
    if (!collides) break;
    x = Math.min(100 - base.w, x + 4);
    y = Math.max(8, y - 4);
  }
  return clampCanvasBox({ x, y, w: base.w, h: base.h });
}

/** Insert a new positioned text box on the current slide and persist back into `deck.html` + `slides.json`. */
export function addCanvasTextElementInDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  slideIndex: number,
  opts?: { text?: string; label?: string; usedIds?: ReadonlySet<string> },
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex, opts?.usedIds);
  if (!ctx || ctx.entries.length >= MAX_ELEMENTS_PER_SLIDE) return null;

  applyPositionedCanvasContainer(ctx.container);
  stampAllElementIdentities(ctx.entries);

  const usedIds = collectSlideUsedElementIds(ctx, opts?.usedIds);
  const id = uniqueRandomCanvasElementId(`${ctx.parsed.slideId}-txt`, usedIds);
  const label = sanitizeCanvasLabel(opts?.label, "Text box");
  const text = sanitizeCanvasText(opts?.text ?? "New callout text");
  const box = findNonOverlappingSlot(ctx.parsed.elements, {
    x: 18,
    y: 74,
    w: 38,
    h: 16,
  });

  // Choose an accent text color with strong contrast against the slide background
  const bgParsed = parseStrictSolidColor(ctx.parsed.background);
  const textColor =
    bgParsed && bgParsed.luminance > 0.5 ? "#2350d0" : "#7f9cff";

  const node = ctx.doc.createElement("p");
  stampElementIdentity(node, { id, kind: "text", label });
  applyElementBoxStyle(node, box);
  node.style.color = textColor;
  const pxSize =
    ctx.basis.w >= 1400 ? Math.round(16 * (ctx.basis.w / 720)) : 16;
  node.style.fontSize = `${pxSize}px`;
  node.style.fontWeight = "600";
  node.style.lineHeight = "1.35";
  node.style.padding = "6px 8px";
  writePlainTextWithLineBreaks(ctx.doc, node, text);
  ctx.container.appendChild(node);

  const nextDeck = syncManifestForSlide(deck, slideIndex, ctx.root, ctx.basis);

  return {
    deck: nextDeck,
    html: serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: slideIndex,
    slideId: ctx.parsed.slideId,
    selectedElementId: id,
  };
}

/** Insert a new positioned shape block on the current slide and persist back into `deck.html` + `slides.json`. */
export function addCanvasShapeElementInDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  slideIndex: number,
  opts?: {
    text?: string;
    label?: string;
    fill?: string;
    usedIds?: ReadonlySet<string>;
  },
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex, opts?.usedIds);
  if (!ctx || ctx.entries.length >= MAX_ELEMENTS_PER_SLIDE) return null;

  applyPositionedCanvasContainer(ctx.container);
  stampAllElementIdentities(ctx.entries);

  const usedIds = collectSlideUsedElementIds(ctx, opts?.usedIds);
  const id = uniqueRandomCanvasElementId(`${ctx.parsed.slideId}-shp`, usedIds);
  const label = sanitizeCanvasLabel(opts?.label, "Card");
  const text = sanitizeCanvasText(opts?.text ?? "New card");
  const fill = normalizeCanvasColor(opts?.fill) ?? "#2350d0";
  const ink = contrastingInkForFill(fill);
  const box = findNonOverlappingSlot(ctx.parsed.elements, {
    x: 56,
    y: 66,
    w: 28,
    h: 22,
  });

  const node = ctx.doc.createElement("div");
  stampElementIdentity(node, { id, kind: "shape", label });
  applyElementBoxStyle(node, box);
  node.style.backgroundColor = fill;
  node.style.color = ink;
  const pxSize =
    ctx.basis.w >= 1400 ? Math.round(14 * (ctx.basis.w / 720)) : 14;
  node.style.fontSize = `${pxSize}px`;
  node.style.borderRadius = "10px";
  node.style.display = "flex";
  node.style.alignItems = "center";
  node.style.justifyContent = "center";
  node.style.textAlign = "center";
  node.style.fontWeight = "700";
  node.style.padding = "8px";
  writePlainTextWithLineBreaks(ctx.doc, node, text);
  ctx.container.appendChild(node);

  const nextDeck = syncManifestForSlide(deck, slideIndex, ctx.root, ctx.basis);

  return {
    deck: nextDeck,
    html: serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: slideIndex,
    slideId: ctx.parsed.slideId,
    selectedElementId: id,
  };
}

/** Delete the selected canvas element from the current slide and persist back into `deck.html` + `slides.json`. */
export function deleteCanvasElementInDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  slideIndex: number,
  elementId: string,
  opts?: { usedIds?: ReadonlySet<string> },
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex, opts?.usedIds);
  if (!ctx) return null;
  const targetIdx = ctx.entries.findIndex((e) => e.element.id === elementId);
  if (targetIdx < 0) return null;
  const target = ctx.entries[targetIdx];
  if (!target) return null;

  // Stamp stable data-oa-el-id onto all surviving elements BEFORE removing target
  // so positional IDs never shift and re-parsing preserves exact survivor identity.
  stampAllElementIdentities(ctx.entries);
  const survivor =
    ctx.entries[targetIdx + 1] ?? ctx.entries[targetIdx - 1] ?? null;
  const nextSelected = survivor?.element.id ?? null;

  recordDeletedCanvasElementId(ctx.parsed.slideId, target.element.id);
  persistDeletedElementIdOnSlide(
    ctx.slideAttrHost,
    [ctx.slideNode, ctx.root],
    target.element.id,
  );
  const usedIds = collectSlideUsedElementIds(ctx, opts?.usedIds);
  const targetLayoutNode = resolveLayoutWrapper(target.node, ctx.container);
  targetLayoutNode.remove();
  for (const spacer of Array.from(
    ctx.root.querySelectorAll(`[${FLOW_SPACER_ATTR}]`),
  )) {
    if (spacer.getAttribute(FLOW_SPACER_ATTR)?.trim() === target.element.id) {
      spacer.remove();
    }
  }

  // If removing this element promotes an unstamped element past the 80-element
  // cap into the visible canvas window (e.g. paragraph 81 on an 81-paragraph
  // slide), persist a non-reused ID on it immediately so even a full reload
  // never reassigns the deleted element's positional ID (e.g. cover-el-80).
  const afterNodes = collectEditableLeafNodes(ctx.root, MAX_ELEMENTS_PER_SLIDE);
  for (let i = 0; i < afterNodes.length; i += 1) {
    const node = afterNodes[i];
    if (!node) continue;
    const existingId = node.getAttribute("data-oa-el-id")?.trim();
    if (existingId && SLIDE_ELEMENT_ID_RE.test(existingId)) continue;
    const nextId = uniqueCanvasElementId(
      `${ctx.parsed.slideId}-el-${i + 1}`,
      usedIds,
    );
    usedIds.add(nextId);
    node.setAttribute("data-oa-el-id", nextId);
  }

  const nextDeck = syncManifestForSlide(deck, slideIndex, ctx.root, ctx.basis, {
    deletedPreviousText:
      target.element.kind !== "graphic" ? target.element.text : undefined,
  });

  return {
    deck: nextDeck,
    html: serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: slideIndex,
    slideId: ctx.parsed.slideId,
    selectedElementId: nextSelected,
  };
}

/** slides.json for one slide after text was added to or removed from its HTML (#5257). */
export function syncSlideManifestText(
  deck: SlidesManifest,
  slideIndex: number,
  slideNode: HTMLElement,
  kind: "os-page" | "slide-elements",
  titleRemoved = false,
): SlidesManifest {
  const root = resolveSlideContentRoot(slideNode, kind);
  return syncManifestForSlide(deck, slideIndex, root, detectSlideBasis(root), {
    keepTitle: !titleRemoved,
  });
}
