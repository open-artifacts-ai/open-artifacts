import {
  normalizePath,
  type PresenterNotes,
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

export interface SlideCanvasGraphicMeta {
  type: "image" | "svg";
  alt: string;
  /** Validated relative bundle asset path or https URL; never javascript:/data:. */
  src?: string;
}

export interface SlideCanvasElement {
  id: string;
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

const CANVAS_EL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const STRICT_HEX6_RE = /^#[0-9a-f]{6}$/i;
const IGNORED_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "link",
  "meta",
]);
const GRAPHIC_TAGS = new Set(["svg", "img", "picture", "canvas", "figure"]);
const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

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
export function sanitizeCanvasText(raw: string): string {
  let out = "";
  for (
    let i = 0;
    i < raw.length && out.length < MAX_ELEMENT_TEXT_CHARS;
    i += 1
  ) {
    const code = raw.charCodeAt(i);
    if (code === 9 || code === 10 || (code >= 32 && code !== 127)) {
      out += raw[i];
    }
  }
  return out;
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

function uniqueCanvasElementId(
  base: string,
  used: ReadonlySet<string>,
): string {
  const cleaned = base
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .slice(0, 52);
  const stem = cleaned && CANVAS_EL_ID_RE.test(cleaned) ? cleaned : "el";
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
      c instanceof HTMLElement && !IGNORED_TAGS.has(c.tagName.toLowerCase()),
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

/**
 * Resolve the container whose direct element children represent the slide's
 * editable canvas blocks. Unwraps a single non-positioned transparent layout
 * wrapper `<div>` if present (common in agent-authored decks).
 */
function resolveEditableElementsContainer(root: HTMLElement): HTMLElement {
  const children = Array.from(root.children).filter(
    (c): c is HTMLElement =>
      c instanceof HTMLElement && !IGNORED_TAGS.has(c.tagName.toLowerCase()),
  );
  if (children.length !== 1) return root;
  const sole = children[0];
  if (sole?.tagName.toLowerCase() !== "div") return root;
  if (
    sole.hasAttribute("data-oa-el-id") ||
    sole.hasAttribute("data-oa-el-kind")
  ) {
    return root;
  }
  const decls = parseInlineDecls(sole);
  if (decls.get("position") === "absolute") return root;
  const hasBg = parseStrictSolidColor(
    decls.get("background-color") ?? decls.get("background") ?? "",
  );
  if (hasBg && hasBg.alpha >= 0.1) return root;
  const hasDirectText = Array.from(sole.childNodes).some(
    (n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0,
  );
  if (hasDirectText) return root;
  const grandChildren = Array.from(sole.children).filter(
    (c): c is HTMLElement =>
      c instanceof HTMLElement && !IGNORED_TAGS.has(c.tagName.toLowerCase()),
  );
  if (grandChildren.length >= 2) return sole;
  return root;
}

function listEditableChildNodes(container: HTMLElement): Element[] {
  return Array.from(container.children)
    .filter((c) => !IGNORED_TAGS.has(c.tagName.toLowerCase()))
    .slice(0, MAX_ELEMENTS_PER_SLIDE);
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
  if (GRAPHIC_TAGS.has(tag)) return "graphic";
  if (
    node.querySelector("svg, img") !== null &&
    (node.textContent ?? "").trim().length === 0
  ) {
    return "graphic";
  }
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

function extractGraphicMeta(node: Element): SlideCanvasGraphicMeta {
  const tag = node.tagName.toLowerCase();
  const img =
    tag === "img"
      ? (node as HTMLImageElement)
      : node.querySelector<HTMLImageElement>("img");
  if (img) {
    const src = sanitizeImageSrc(img.getAttribute("src"));
    const alt = sanitizeCanvasLabel(
      img.getAttribute("alt") ?? node.getAttribute("aria-label"),
      "Image",
    );
    return { type: "image", alt, ...(src ? { src } : {}) };
  }
  const svg = tag === "svg" ? node : node.querySelector("svg");
  const titleText = svg?.querySelector("title")?.textContent;
  const alt = sanitizeCanvasLabel(
    node.getAttribute("aria-label") ??
      svg?.getAttribute("aria-label") ??
      titleText,
    "Vector graphic",
  );
  return { type: "svg", alt };
}

interface ResolvedSlideCanvasInternal {
  parsed: ParsedSlideCanvas;
  doc: Document;
  root: HTMLElement;
  container: HTMLElement;
  basis: { w: number; h: number };
  entries: Array<{ element: SlideCanvasElement; node: Element }>;
}

function resolveSlideCanvasInternal(
  deck: SlidesManifest,
  html: string,
  slideIndex: number,
): ResolvedSlideCanvasInternal | null {
  if (slideIndex < 0 || slideIndex >= deck.slides.length) return null;
  const slide = deck.slides[slideIndex];
  if (!slide) return null;

  const resolved = resolveSlideDeck(deck, html);
  if (!resolved) return null;
  const slideNode = resolved.nodeForSlide(slide.id, slideIndex);
  if (!slideNode) return null;

  const root = resolveSlideContentRoot(slideNode, resolved.ctx.kind);
  const container = resolveEditableElementsContainer(root);
  const basis = detectSlideBasis(root);

  const mini = extractSlideMiniStyles([slide], html)[slide.id];
  const background = mini?.background ?? DEFAULT_CANVAS_BG;
  const foreground = mini?.color ?? DEFAULT_CANVAS_FG;

  const nodes = listEditableChildNodes(container);
  const usedIds = new Set<string>();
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

  const entries: Array<{ element: SlideCanvasElement; node: Element }> = [];

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!node) continue;
    const tag = node.tagName.toLowerCase();
    const decls = parseInlineDecls(node);
    const kind = kinds[i] ?? "text";

    const rawId = node.getAttribute("data-oa-el-id")?.trim();
    const id =
      rawId && CANVAS_EL_ID_RE.test(rawId) && !usedIds.has(rawId)
        ? rawId
        : uniqueCanvasElementId(`${slide.id}-el-${i + 1}`, usedIds);
    usedIds.add(id);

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

    const isEyebrow =
      kind === "text" &&
      !sawHeading &&
      tag === "p" &&
      (isMono || (node.textContent ?? "").trim().length <= 42) &&
      nodes.some((n, j) => j > i && HEADING_TAGS.has(n.tagName.toLowerCase()));

    if (HEADING_TAGS.has(tag)) sawHeading = true;

    let defaultLabel = "Text box";
    let graphicMeta: SlideCanvasGraphicMeta | undefined;
    if (kind === "graphic") {
      graphicMeta = extractGraphicMeta(node);
      defaultLabel = graphicMeta.alt;
    } else if (kind === "shape") {
      defaultLabel = "Card";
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

    const parsedLeft = parseDimensionPct(decls.get("left"), basis.w);
    const parsedTop = parseDimensionPct(decls.get("top"), basis.h);
    const parsedW = parseDimensionPct(decls.get("width"), basis.w);
    const parsedH = parseDimensionPct(decls.get("height"), basis.h);

    let box: { x: number; y: number; w: number; h: number };
    if (
      parsedLeft !== null &&
      parsedTop !== null &&
      parsedW !== null &&
      parsedH !== null
    ) {
      box = clampCanvasBox({
        x: parsedLeft,
        y: parsedTop,
        w: parsedW,
        h: parsedH,
      });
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
      const h = isEyebrow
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

    const text =
      kind === "graphic"
        ? (graphicMeta?.alt ?? "")
        : sanitizeCanvasText((node.textContent ?? "").trim());

    entries.push({
      node,
      element: {
        id,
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
): ParsedSlideCanvas | null {
  if (!deck || !html) return null;
  const resolved = resolveSlideCanvasInternal(deck, html, slideIndex);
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

function materializeSlideLayout(ctx: ResolvedSlideCanvasInternal): void {
  applyPositionedCanvasContainer(ctx.container);
  for (const { node, element } of ctx.entries) {
    stampElementIdentity(node, element);
    applyElementBoxStyle(node, element);
  }
}

function syncManifestForSlide(
  deck: SlidesManifest,
  slideIndex: number,
  elements: readonly SlideCanvasElement[],
): SlidesManifest {
  const existing = deck.slides[slideIndex];
  if (!existing) return deck;

  const textEls = elements.filter(
    (e) => e.kind !== "graphic" && e.text.trim().length > 0,
  );
  const heading = textEls.find((e) => HEADING_TAGS.has(e.tag));
  const titleSource = heading ?? textEls[0];
  const nextTitle = titleSource
    ? titleSource.text.trim().replace(/\s+/g, " ").slice(0, 200)
    : existing.title;

  const bodyParts = textEls
    .filter((e) => e !== titleSource)
    .map((e) => e.text.trim())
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
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex);
  if (!ctx) return null;
  const target = ctx.entries.find((e) => e.element.id === elementId);
  if (!target) return null;

  materializeSlideLayout(ctx);
  const nextBox = clampCanvasBox({
    x,
    y,
    w: target.element.w,
    h: target.element.h,
  });
  applyElementBoxStyle(target.node, nextBox);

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
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex);
  if (!ctx) return null;
  const target = ctx.entries.find((e) => e.element.id === elementId);
  if (!target) return null;

  materializeSlideLayout(ctx);
  const nextBox = clampCanvasBox(box);
  applyElementBoxStyle(target.node, nextBox);

  return {
    deck: { ...deck, slides: [...deck.slides] },
    html: serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: slideIndex,
    slideId: ctx.parsed.slideId,
    selectedElementId: target.element.id,
  };
}

/** Update a canvas text/shape element's text content (100% XSS-safe via `textContent`) and sync `slides.json`. */
export function updateCanvasElementTextInDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  slideIndex: number,
  elementId: string,
  nextText: string,
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex);
  if (!ctx) return null;
  const target = ctx.entries.find((e) => e.element.id === elementId);
  if (!target || target.element.kind === "graphic") return null;

  const sanitized = sanitizeCanvasText(nextText);
  stampElementIdentity(target.node, target.element);
  // Write strictly via textContent — NEVER innerHTML (zero XSS injection sink).
  target.node.textContent = sanitized;
  target.element.text = sanitized;

  const nextDeck = syncManifestForSlide(
    deck,
    slideIndex,
    ctx.entries.map((e) => e.element),
  );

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
): SlideCanvasMutationResult | null {
  const validColor = normalizeCanvasColor(color);
  if (!validColor) return null;
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex);
  if (!ctx) return null;
  const target = ctx.entries.find((e) => e.element.id === elementId);
  if (!target) return null;

  stampElementIdentity(target.node, target.element);
  const style = getInlineStyle(target.node);
  if (!style) return null;
  if (target.element.kind === "shape") {
    style.backgroundColor = validColor;
    style.color = contrastingInkForFill(validColor);
  } else {
    style.color = validColor;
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
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex);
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
  opts?: { text?: string; label?: string },
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex);
  if (!ctx || ctx.entries.length >= MAX_ELEMENTS_PER_SLIDE) return null;

  materializeSlideLayout(ctx);

  const usedIds = new Set(ctx.entries.map((e) => e.element.id));
  const id = uniqueCanvasElementId(`${ctx.parsed.slideId}-txt`, usedIds);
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
  node.textContent = text;
  ctx.container.appendChild(node);

  const addedEl: SlideCanvasElement = {
    id,
    kind: "text",
    label,
    tag: "p",
    ...box,
    text,
    color: textColor,
    fontSize: 16,
    fontWeight: 600,
  };
  const nextDeck = syncManifestForSlide(deck, slideIndex, [
    ...ctx.parsed.elements,
    addedEl,
  ]);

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
  opts?: { text?: string; label?: string; fill?: string },
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex);
  if (!ctx || ctx.entries.length >= MAX_ELEMENTS_PER_SLIDE) return null;

  materializeSlideLayout(ctx);

  const usedIds = new Set(ctx.entries.map((e) => e.element.id));
  const id = uniqueCanvasElementId(`${ctx.parsed.slideId}-shp`, usedIds);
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
  node.textContent = text;
  ctx.container.appendChild(node);

  const addedEl: SlideCanvasElement = {
    id,
    kind: "shape",
    label,
    tag: "div",
    ...box,
    text,
    color: ink,
    fill,
    fontSize: 14,
    fontWeight: 700,
  };
  const nextDeck = syncManifestForSlide(deck, slideIndex, [
    ...ctx.parsed.elements,
    addedEl,
  ]);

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
): SlideCanvasMutationResult | null {
  const ctx = resolveSlideCanvasInternal(deck, html, slideIndex);
  if (!ctx) return null;
  const targetIdx = ctx.entries.findIndex((e) => e.element.id === elementId);
  if (targetIdx < 0) return null;
  const target = ctx.entries[targetIdx];
  if (!target) return null;

  target.node.remove();
  const remaining = ctx.entries
    .filter((_, idx) => idx !== targetIdx)
    .map((e) => e.element);
  const nextSelected =
    remaining[Math.min(targetIdx, remaining.length - 1)]?.id ?? null;

  const nextDeck = syncManifestForSlide(deck, slideIndex, remaining);

  return {
    deck: nextDeck,
    html: serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: slideIndex,
    slideId: ctx.parsed.slideId,
    selectedElementId: nextSelected,
  };
}
