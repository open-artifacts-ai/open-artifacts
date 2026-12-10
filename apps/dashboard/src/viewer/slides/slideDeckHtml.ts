import {
  type PresenterNotes,
  SLIDES_LIMITS,
  type SlidesManifest,
} from "@oa/shared";

export const UNSUPPORTED_DECK_HTML_ERROR =
  "This deck uses a custom HTML layout that can't be edited from the filmstrip. Open Source to edit deck.html and slides.json directly.";

export interface SlideMutationResult {
  deck: SlidesManifest;
  html: string;
  notes: PresenterNotes;
  selectedIndex: number;
  slideId: string;
}

const SLIDE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

/** Produce a schema-valid unique slide ID (alphanumeric start, [a-zA-Z0-9_-], <=128 chars). */
export function uniqueSlideId(
  base: string,
  existingIds: ReadonlySet<string>,
): string {
  const cleaned = base
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .slice(0, 110);
  const stem = cleaned && SLIDE_ID_RE.test(cleaned) ? cleaned : "slide";
  if (!existingIds.has(stem)) return stem;
  let suffix = 2;
  while (suffix < 10_000) {
    const candidate = `${stem}-${suffix}`.slice(0, 128);
    if (!existingIds.has(candidate)) return candidate;
    suffix += 1;
  }
  return `slide-${Date.now()}`;
}

type SlideElementMarker = "data-slide-id" | "data-slide" | "class-slide";

type RecognizedSlideDom =
  | {
      kind: "os-page";
      doc: Document;
      container: HTMLElement;
      nodes: HTMLElement[];
    }
  | {
      kind: "slide-elements";
      marker: SlideElementMarker;
      doc: Document;
      container: HTMLElement;
      nodes: HTMLElement[];
    };

type SlideDomContext = RecognizedSlideDom | { kind: "unknown"; doc: Document };

type ExplicitIdAttr = "data-slide-id" | "id" | "none";

interface ExtractedNodeId {
  id: string | null;
  attr: ExplicitIdAttr;
  ambiguous: boolean;
}

export type ResolvedSlideDeck = {
  ctx: RecognizedSlideDom;
  hasExplicitIds: boolean;
  idAttr: ExplicitIdAttr;
  nodeById: Map<string, HTMLElement>;
  nodeForSlide: (slideId: string, index: number) => HTMLElement | null;
};

function parseDeckDocument(html: string): SlideDomContext {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const osFrame =
    doc.querySelector<HTMLElement>("#os-frame.os-frame[data-osd-canvas]") ??
    doc.querySelector<HTMLElement>("#os-frame");
  if (osFrame) {
    const pages = Array.from(
      osFrame.querySelectorAll<HTMLElement>(":scope > .os-page"),
    );
    if (pages.length > 0) {
      return { kind: "os-page", doc, container: osFrame, nodes: pages };
    }
  }

  const matchSiblings = (
    selector: string,
    marker: SlideElementMarker,
  ): RecognizedSlideDom | null => {
    const nodes = Array.from(doc.querySelectorAll<HTMLElement>(selector));
    if (nodes.length === 0) return null;
    const parent = nodes[0]?.parentElement;
    if (!parent || !nodes.every((el) => el.parentElement === parent)) {
      return null;
    }
    return { kind: "slide-elements", marker, doc, container: parent, nodes };
  };

  return (
    matchSiblings("[data-slide-id]", "data-slide-id") ??
    matchSiblings("[data-slide]", "data-slide") ??
    matchSiblings(".slide", "class-slide") ?? { kind: "unknown", doc }
  );
}

function extractNodeSlideId(
  node: HTMLElement,
  kind: RecognizedSlideDom["kind"],
): ExtractedNodeId {
  const directDataId = node.getAttribute("data-slide-id")?.trim();
  if (directDataId) {
    return { id: directDataId, attr: "data-slide-id", ambiguous: false };
  }
  if (kind === "os-page") {
    const inner = Array.from(
      node.querySelectorAll<HTMLElement>("[data-slide-id]"),
    );
    if (inner.length > 1) {
      return { id: null, attr: "none", ambiguous: true };
    }
    if (inner.length === 1) {
      const innerId = inner[0]?.getAttribute("data-slide-id")?.trim();
      if (innerId) {
        return { id: innerId, attr: "data-slide-id", ambiguous: false };
      }
      return { id: null, attr: "none", ambiguous: true };
    }
  }
  const directId = node.getAttribute("id")?.trim();
  if (directId) {
    return { id: directId, attr: "id", ambiguous: false };
  }
  return { id: null, attr: "none", ambiguous: false };
}

export function resolveSlideDeck(
  deck: SlidesManifest,
  html: string,
): ResolvedSlideDeck | null {
  const ctx = parseDeckDocument(html);
  if (ctx.kind === "unknown") return null;
  if (ctx.nodes.length !== deck.slides.length) return null;

  const manifestIds = deck.slides.map((s) => s.id);
  const manifestIdSet = new Set(manifestIds);
  if (manifestIdSet.size !== manifestIds.length) return null;

  const extracted = ctx.nodes.map((node) => extractNodeSlideId(node, ctx.kind));
  if (extracted.some((e) => e.ambiguous)) return null;

  const withIds = extracted.filter((e) => e.id !== null);
  if (withIds.length === 0) {
    return {
      ctx,
      hasExplicitIds: false,
      idAttr: "none",
      nodeById: new Map(),
      nodeForSlide: (_slideId, index) => ctx.nodes[index] ?? null,
    };
  }

  // If slide nodes carry explicit IDs, require a strict 1:1 ORDER + ID match with slides.json.
  // Never mutate when HTML DOM slide order disagrees with slides.json.
  if (withIds.length !== ctx.nodes.length) return null;

  const nodeById = new Map<string, HTMLElement>();
  let hasDataSlideId = false;
  for (let i = 0; i < ctx.nodes.length; i += 1) {
    const info = extracted[i];
    const node = ctx.nodes[i];
    if (!info?.id || !node) return null;
    if (info.id !== manifestIds[i]) return null;
    if (nodeById.has(info.id)) return null;
    if (info.attr === "data-slide-id") hasDataSlideId = true;
    nodeById.set(info.id, node);
  }

  if (nodeById.size !== manifestIdSet.size) return null;

  return {
    ctx,
    hasExplicitIds: true,
    idAttr: hasDataSlideId ? "data-slide-id" : "id",
    nodeById,
    nodeForSlide: (slideId) => nodeById.get(slideId) ?? null,
  };
}

export function serializeDeckDocument(
  doc: Document,
  originalHtml: string,
): string {
  const hasDoctype = /^\s*<!doctype\b/i.test(originalHtml);
  const serialized = doc.documentElement.outerHTML;
  return hasDoctype ? `<!doctype html>\n${serialized}` : serialized;
}

function normalizeOsPages(doc: Document, container: HTMLElement): void {
  const pages = Array.from(
    container.querySelectorAll<HTMLElement>(":scope > .os-page"),
  );
  pages.forEach((page, idx) => {
    page.dataset.idx = String(idx);
    if (idx === 0) {
      page.removeAttribute("hidden");
    } else {
      page.setAttribute("hidden", "");
    }
  });
  const totalEl = doc.querySelector("#os-total");
  if (totalEl) totalEl.textContent = String(pages.length);
  const curEl = doc.querySelector("#os-cur");
  if (curEl) curEl.textContent = "1";
}

function buildNewOsPageNode(
  doc: Document,
  slideId: string,
  title: string,
  body: string,
  slideNumber: number,
  idAttr: ExplicitIdAttr,
): HTMLElement {
  const page = doc.createElement("div");
  page.className = "os-page";
  page.dataset.idx = String(Math.max(0, slideNumber - 1));
  page.setAttribute("hidden", "");
  if (idAttr === "id") {
    page.setAttribute("id", slideId);
  }

  const main = doc.createElement("main");
  if (idAttr === "data-slide-id") {
    main.setAttribute("data-slide-id", slideId);
  }
  main.setAttribute(
    "style",
    "width:1920px;height:1080px;padding:96px 120px;box-sizing:border-box;background:#13161b;color:#f3f4f6;display:flex;flex-direction:column;justify-content:center;gap:28px;font-family:system-ui,-apple-system,sans-serif;",
  );

  const eyebrow = doc.createElement("p");
  eyebrow.setAttribute(
    "style",
    "margin:0;font-size:24px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:#7f9cff;",
  );
  eyebrow.textContent = `SLIDE ${String(slideNumber).padStart(2, "0")}`;

  const h1 = doc.createElement("h1");
  h1.setAttribute(
    "style",
    "margin:0;font-size:96px;line-height:1.08;font-weight:750;letter-spacing:-0.03em;color:#f3f4f6;",
  );
  h1.textContent = title;

  const p = doc.createElement("p");
  p.setAttribute(
    "style",
    "margin:0;font-size:34px;line-height:1.4;max-width:44ch;color:#b7bdc6;",
  );
  p.textContent = body;

  main.append(eyebrow, h1, p);
  page.append(main);
  return page;
}

function buildNewSlideElementNode(
  doc: Document,
  marker: SlideElementMarker,
  existingNodes: readonly HTMLElement[],
  slideId: string,
  title: string,
  body: string,
  idAttr: ExplicitIdAttr,
): HTMLElement {
  const firstTag = existingNodes[0]?.tagName.toLowerCase();
  const tag =
    firstTag &&
    (firstTag === "section" || firstTag === "div" || firstTag === "article") &&
    existingNodes.every((n) => n.tagName.toLowerCase() === firstTag)
      ? firstTag
      : "section";
  const section = doc.createElement(tag);

  // Preserve every shared slide selector marker (class="slide", data-slide, data-slide-id / id)
  // so decks like `.slide[data-slide-id]` keep matching `.slide` counts after Add.
  const allHaveSlideClass =
    marker === "class-slide" ||
    (existingNodes.length > 0 &&
      existingNodes.every((n) => n.classList.contains("slide")));
  if (allHaveSlideClass) {
    section.classList.add("slide");
  }

  const allHaveDataSlide =
    marker === "data-slide" ||
    (existingNodes.length > 0 &&
      existingNodes.every((n) => n.hasAttribute("data-slide")));
  if (allHaveDataSlide) {
    section.setAttribute("data-slide", "");
  }

  if (marker === "data-slide-id" || idAttr === "data-slide-id") {
    section.setAttribute("data-slide-id", slideId);
    if (
      existingNodes.length > 0 &&
      existingNodes.every(
        (n) =>
          n.hasAttribute("id") &&
          n.getAttribute("id")?.trim() ===
            n.getAttribute("data-slide-id")?.trim(),
      )
    ) {
      section.setAttribute("id", slideId);
    }
  } else if (idAttr === "id") {
    section.setAttribute("id", slideId);
  }

  const h1 = doc.createElement("h1");
  h1.textContent = title;
  const p = doc.createElement("p");
  p.textContent = body;
  section.append(h1, p);
  return section;
}

function updateClonedSlideId(
  node: HTMLElement,
  sourceId: string,
  newId: string,
  idAttr: ExplicitIdAttr,
): void {
  if (idAttr === "none") {
    if (node.getAttribute("id") === sourceId) {
      node.removeAttribute("id");
    }
    return;
  }
  if (node.hasAttribute("data-slide-id")) {
    node.setAttribute("data-slide-id", newId);
    if (node.getAttribute("id") === sourceId) {
      node.setAttribute("id", newId);
    }
    return;
  }
  const inner = node.querySelector<HTMLElement>("[data-slide-id]");
  if (inner) {
    inner.setAttribute("data-slide-id", newId);
    if (node.getAttribute("id") === sourceId) {
      node.setAttribute("id", newId);
    }
    return;
  }
  if (idAttr === "id" || node.hasAttribute("id")) {
    node.setAttribute("id", newId);
    return;
  }
  node.setAttribute("data-slide-id", newId);
}

/** Returns true only when `deck.html` has an explicit recognized slide structure aligned 1:1 with `slides.json`. */
export function canMutateDeckHtml(deck: SlidesManifest, html: string): boolean {
  return resolveSlideDeck(deck, html) !== null;
}

/** Insert a clean new slide into both `slides.json` and `deck.html`. Fails closed (returns null) if HTML structure is unrecognized or out of sync. */
export function addSlideToDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  opts?: { afterIndex?: number; title?: string; body?: string },
): SlideMutationResult | null {
  if (deck.slides.length >= SLIDES_LIMITS.slides) return null;
  const resolved = resolveSlideDeck(deck, html);
  if (!resolved) return null;
  const { ctx } = resolved;

  const existingIds = new Set(deck.slides.map((s) => s.id));
  const nextNumber = deck.slides.length + 1;
  const slideId = uniqueSlideId(`slide-${nextNumber}`, existingIds);
  const title = opts?.title ?? `Slide ${nextNumber}`;
  const body = opts?.body ?? "Edit this slide or ask an agent to build it out.";
  const hasAfterIndex =
    opts?.afterIndex !== undefined &&
    opts.afterIndex >= 0 &&
    opts.afterIndex < deck.slides.length;
  const insertAt = hasAfterIndex
    ? (opts.afterIndex as number) + 1
    : deck.slides.length;

  const nextSlides = [...deck.slides];
  nextSlides.splice(insertAt, 0, {
    id: slideId,
    title,
    text: body,
    alt: [],
  });

  let ref: ChildNode | null =
    ctx.nodes[ctx.nodes.length - 1]?.nextSibling ?? null;
  if (hasAfterIndex) {
    const afterSlide = deck.slides[opts.afterIndex as number];
    const afterNode = afterSlide
      ? resolved.nodeForSlide(afterSlide.id, opts.afterIndex as number)
      : null;
    if (!afterNode) return null;
    ref = afterNode.nextSibling;
  }

  if (ctx.kind === "os-page") {
    const node = buildNewOsPageNode(
      ctx.doc,
      slideId,
      title,
      body,
      nextNumber,
      resolved.idAttr,
    );
    ctx.container.insertBefore(node, ref);
    normalizeOsPages(ctx.doc, ctx.container);
  } else {
    const node = buildNewSlideElementNode(
      ctx.doc,
      ctx.marker,
      ctx.nodes,
      slideId,
      title,
      body,
      resolved.idAttr,
    );
    ctx.container.insertBefore(node, ref);
  }

  return {
    deck: { ...deck, slides: nextSlides },
    html: serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: insertAt,
    slideId,
  };
}

/** Duplicate the slide at `index` right after itself, keeping HTML, manifest, and speaker notes synced. Fails closed on unrecognized HTML. */
export function duplicateSlideInDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  index: number,
): SlideMutationResult | null {
  if (
    deck.slides.length >= SLIDES_LIMITS.slides ||
    index < 0 ||
    index >= deck.slides.length
  ) {
    return null;
  }
  const source = deck.slides[index];
  if (!source) return null;

  const resolved = resolveSlideDeck(deck, html);
  if (!resolved) return null;
  const { ctx } = resolved;
  const sourceNode = resolved.nodeForSlide(source.id, index);
  if (!sourceNode) return null;

  const existingIds = new Set(deck.slides.map((s) => s.id));
  const newId = uniqueSlideId(`${source.id}-copy`, existingIds);
  const insertAt = index + 1;
  const nextSlides = [...deck.slides];
  nextSlides.splice(insertAt, 0, {
    id: newId,
    title: source.title ? `${source.title} (copy)` : `Slide ${insertAt + 1}`,
    text: source.text,
    alt: [...source.alt],
  });

  const nextNotes: PresenterNotes = { ...notes };
  if (Object.hasOwn(notes, source.id) && notes[source.id]) {
    nextNotes[newId] = notes[source.id];
  }

  const clone = sourceNode.cloneNode(true) as HTMLElement;
  updateClonedSlideId(clone, source.id, newId, resolved.idAttr);
  ctx.container.insertBefore(clone, sourceNode.nextSibling);
  if (ctx.kind === "os-page") normalizeOsPages(ctx.doc, ctx.container);

  return {
    deck: { ...deck, slides: nextSlides },
    html: serializeDeckDocument(ctx.doc, html),
    notes: nextNotes,
    selectedIndex: insertAt,
    slideId: newId,
  };
}

/** Reorder a slide from `fromIndex` to `toIndex` across both `slides.json` and `deck.html`. Fails closed on unrecognized HTML. */
export function reorderSlideInDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  fromIndex: number,
  toIndex: number,
): SlideMutationResult | null {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= deck.slides.length ||
    toIndex >= deck.slides.length
  ) {
    return null;
  }

  const resolved = resolveSlideDeck(deck, html);
  if (!resolved) return null;
  const { ctx } = resolved;

  const nextSlides = [...deck.slides];
  const [moved] = nextSlides.splice(fromIndex, 1);
  if (!moved) return null;
  nextSlides.splice(toIndex, 0, moved);

  if (resolved.hasExplicitIds) {
    const tailAnchor = ctx.nodes[ctx.nodes.length - 1]?.nextSibling ?? null;
    for (const slide of nextSlides) {
      const node = resolved.nodeById.get(slide.id);
      if (!node) return null;
      ctx.container.insertBefore(node, tailAnchor);
    }
  } else {
    const movedNode = ctx.nodes[fromIndex];
    if (!movedNode) return null;
    const remaining = ctx.nodes.filter((n) => n !== movedNode);
    const ref = remaining[toIndex] ?? null;
    ctx.container.removeChild(movedNode);
    ctx.container.insertBefore(movedNode, ref);
  }
  if (ctx.kind === "os-page") normalizeOsPages(ctx.doc, ctx.container);

  return {
    deck: { ...deck, slides: nextSlides },
    html: serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: toIndex,
    slideId: moved.id,
  };
}

/** Delete the slide at `index` (guarded when only 1 slide remains), pruning its speaker note. Fails closed on unrecognized HTML. */
export function deleteSlideFromDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  index: number,
): SlideMutationResult | null {
  if (deck.slides.length <= 1 || index < 0 || index >= deck.slides.length) {
    return null;
  }
  const removed = deck.slides[index];
  if (!removed) return null;

  const resolved = resolveSlideDeck(deck, html);
  if (!resolved) return null;
  const { ctx } = resolved;
  const targetNode = resolved.nodeForSlide(removed.id, index);
  if (!targetNode) return null;

  const nextSlides = deck.slides.filter((_, i) => i !== index);
  const nextNotes: PresenterNotes = {};
  for (const [id, text] of Object.entries(notes)) {
    if (id !== removed.id && text.length > 0) {
      nextNotes[id] = text;
    }
  }

  ctx.container.removeChild(targetNode);
  if (ctx.kind === "os-page") normalizeOsPages(ctx.doc, ctx.container);

  const nextIndex = Math.min(index, nextSlides.length - 1);
  const nextSlide = nextSlides[nextIndex];
  return {
    deck: { ...deck, slides: nextSlides },
    html: serializeDeckDocument(ctx.doc, html),
    notes: nextNotes,
    selectedIndex: nextIndex,
    slideId: nextSlide?.id ?? "",
  };
}

export interface SlideMiniStyle {
  background: string;
  color: string;
  tagColor: string;
}

const MAX_CSS_VALUE_LEN = 400;
const MAX_CSS_VAR_DEPTH = 8;
const MAX_CSS_VAR_EXPANSIONS = 8;
const MIN_WCAG_AA_CONTRAST = 4.5;
const MIN_OPAQUE_ALPHA = 0.85;

const DARK_INK = "#111827";
const LIGHT_INK = "#f3f4f6";
const DARK_TAG = "#1e3a8a";
const LIGHT_TAG = "#7f9cff";

const UNSAFE_CSS_RE =
  /(?:url|image-set|expression|attr|env)\s*\(|@import|[;{}<>\\]/i;
const CSS_KEYWORD_SKIP_RE =
  /^(?:none|transparent|inherit|initial|unset|revert|revert-layer|currentcolor)$/i;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const NAMED_COLOR_RE = /^[a-z]{3,24}$/i;
const GRADIENT_START_RE = /^(linear|radial)-gradient\(/i;
const LINEAR_ANGLE_RE =
  /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|grad|rad|turn)$|^0$/i;
const LINEAR_DIR_RE =
  /^to\s+(?:(?:top|bottom)(?:\s+(?:left|right))?|(?:left|right)(?:\s+(?:top|bottom))?)$/i;
const STOP_POS_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|px)$|^0$/i;
const NON_NEG_LEN_PCT_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:%|px)$|^0$/i;

// Standard CSS Color Level 4 named colors grouped by hue family for exact WCAG luminance.
const CSS_NAMED_COLORS: Readonly<
  Record<string, readonly [number, number, number]>
> = {
  // Whites & off-whites
  white: [255, 255, 255],
  snow: [255, 250, 250],
  ivory: [255, 255, 240],
  floralwhite: [255, 250, 240],
  ghostwhite: [248, 248, 255],
  whitesmoke: [245, 245, 245],
  seashell: [255, 245, 238],
  beige: [245, 245, 220],
  oldlace: [253, 245, 230],
  linen: [250, 240, 230],
  antiquewhite: [250, 235, 215],
  cornsilk: [255, 248, 220],
  blanchedalmond: [255, 235, 205],
  bisque: [255, 228, 196],
  papayawhip: [255, 239, 213],
  peachpuff: [255, 218, 185],
  navajowhite: [255, 222, 173],
  moccasin: [255, 228, 181],
  mintcream: [245, 255, 250],
  honeydew: [240, 255, 240],
  azure: [240, 255, 255],
  aliceblue: [240, 248, 255],
  lavenderblush: [255, 240, 245],
  mistyrose: [255, 228, 225],
  // Grays & black
  gainsboro: [220, 220, 220],
  lightgray: [211, 211, 211],
  lightgrey: [211, 211, 211],
  silver: [192, 192, 192],
  darkgray: [169, 169, 169],
  darkgrey: [169, 169, 169],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  dimgray: [105, 105, 105],
  dimgrey: [105, 105, 105],
  lightslategray: [119, 136, 153],
  lightslategrey: [119, 136, 153],
  slategray: [112, 128, 144],
  slategrey: [112, 128, 144],
  darkslategray: [47, 79, 79],
  darkslategrey: [47, 79, 79],
  black: [0, 0, 0],
  // Reds & pinks
  lightsalmon: [255, 160, 122],
  salmon: [250, 128, 114],
  darksalmon: [233, 150, 122],
  lightcoral: [240, 128, 128],
  indianred: [205, 92, 92],
  crimson: [220, 20, 60],
  firebrick: [178, 34, 34],
  red: [255, 0, 0],
  darkred: [139, 0, 0],
  maroon: [128, 0, 0],
  pink: [255, 192, 203],
  lightpink: [255, 182, 193],
  hotpink: [255, 105, 180],
  deeppink: [255, 20, 147],
  palevioletred: [219, 112, 147],
  mediumvioletred: [199, 21, 133],
  // Oranges & yellows
  coral: [255, 127, 80],
  tomato: [255, 99, 71],
  orangered: [255, 69, 0],
  darkorange: [255, 140, 0],
  orange: [255, 165, 0],
  gold: [255, 215, 0],
  yellow: [255, 255, 0],
  lightyellow: [255, 255, 224],
  lemonchiffon: [255, 250, 205],
  lightgoldenrodyellow: [250, 250, 210],
  palegoldenrod: [238, 232, 170],
  khaki: [240, 230, 140],
  darkkhaki: [189, 183, 107],
  goldenrod: [218, 165, 32],
  darkgoldenrod: [184, 134, 11],
  // Greens
  greenyellow: [173, 255, 47],
  chartreuse: [127, 255, 0],
  lawngreen: [124, 252, 0],
  lime: [0, 255, 0],
  limegreen: [50, 205, 50],
  palegreen: [152, 251, 152],
  lightgreen: [144, 238, 144],
  mediumspringgreen: [0, 250, 154],
  springgreen: [0, 255, 127],
  mediumseagreen: [60, 179, 113],
  seagreen: [46, 139, 87],
  forestgreen: [34, 139, 34],
  green: [0, 128, 0],
  darkgreen: [0, 100, 0],
  yellowgreen: [154, 205, 50],
  olivedrab: [107, 142, 35],
  olive: [128, 128, 0],
  darkolivegreen: [85, 107, 47],
  mediumaquamarine: [102, 205, 170],
  darkseagreen: [143, 188, 143],
  lightseagreen: [32, 178, 170],
  darkcyan: [0, 139, 139],
  teal: [0, 128, 128],
  // Cyans & blues
  aqua: [0, 255, 255],
  cyan: [0, 255, 255],
  lightcyan: [224, 255, 255],
  paleturquoise: [175, 238, 238],
  aquamarine: [127, 255, 212],
  turquoise: [64, 224, 208],
  mediumturquoise: [72, 209, 204],
  darkturquoise: [0, 206, 209],
  cadetblue: [95, 158, 160],
  steelblue: [70, 130, 180],
  lightsteelblue: [176, 196, 222],
  powderblue: [176, 224, 230],
  lightblue: [173, 216, 230],
  skyblue: [135, 206, 235],
  lightskyblue: [135, 206, 250],
  deepskyblue: [0, 191, 255],
  dodgerblue: [30, 144, 255],
  cornflowerblue: [100, 149, 237],
  royalblue: [65, 105, 225],
  blue: [0, 0, 255],
  mediumblue: [0, 0, 205],
  darkblue: [0, 0, 139],
  navy: [0, 0, 128],
  midnightblue: [25, 25, 112],
  // Purples & violets
  lavender: [230, 230, 250],
  thistle: [216, 191, 216],
  plum: [221, 160, 221],
  violet: [238, 130, 238],
  orchid: [218, 112, 214],
  fuchsia: [255, 0, 255],
  magenta: [255, 0, 255],
  mediumorchid: [186, 85, 211],
  mediumpurple: [147, 112, 219],
  rebeccapurple: [102, 51, 153],
  blueviolet: [138, 43, 226],
  darkviolet: [148, 0, 211],
  darkorchid: [153, 50, 204],
  darkmagenta: [139, 0, 139],
  purple: [128, 0, 128],
  indigo: [75, 0, 130],
  slateblue: [106, 90, 205],
  darkslateblue: [72, 61, 139],
  mediumslateblue: [123, 104, 238],
  // Browns & tans
  wheat: [245, 222, 179],
  burlywood: [222, 184, 135],
  tan: [210, 180, 140],
  rosybrown: [188, 143, 143],
  sandybrown: [244, 164, 96],
  peru: [205, 133, 63],
  chocolate: [210, 105, 30],
  saddlebrown: [139, 69, 19],
  sienna: [160, 82, 45],
  brown: [165, 42, 42],
};

function hasBalancedParens(value: string): boolean {
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function findVarCallIndex(input: string, fromIndex: number): number {
  const lower = input.toLowerCase();
  return lower.indexOf("var(", fromIndex);
}

/**
 * Expand CSS custom properties with strict length (<= 400 chars) and expansion
 * depth/budget (<= 8 expansions) checks enforced BEFORE and DURING expansion.
 * Returns null immediately on any overflow, unresolved var, or malformed syntax.
 */
function resolveCssVars(
  raw: string,
  vars: ReadonlyMap<string, string>,
  maxLen = MAX_CSS_VALUE_LEN,
): string | null {
  if (raw.length > maxLen) return null;
  let expansions = 0;

  const expand = (
    input: string,
    depth: number,
    remainingBudget: number,
  ): string | null => {
    if (input.length > maxLen) return null;
    if (findVarCallIndex(input, 0) < 0) {
      return input.length > remainingBudget ? null : input;
    }
    if (depth >= MAX_CSS_VAR_DEPTH) return null;

    let out = "";
    let i = 0;
    while (i < input.length) {
      const start = findVarCallIndex(input, i);
      if (start < 0) {
        const suffixLen = input.length - i;
        if (
          out.length + suffixLen > maxLen ||
          out.length + suffixLen > remainingBudget
        ) {
          return null;
        }
        out += input.slice(i);
        break;
      }
      const prefixLen = start - i;
      if (
        out.length + prefixLen > maxLen ||
        out.length + prefixLen > remainingBudget
      ) {
        return null;
      }
      out += input.slice(i, start);

      expansions += 1;
      if (expansions > MAX_CSS_VAR_EXPANSIONS) return null;

      let paren = 1;
      let j = start + 4;
      while (j < input.length && paren > 0) {
        if (input[j] === "(") paren += 1;
        else if (input[j] === ")") paren -= 1;
        j += 1;
      }
      if (paren !== 0) return null;

      const inner = input.slice(start + 4, j - 1).trim();
      const comma = inner.indexOf(",");
      const name = (comma >= 0 ? inner.slice(0, comma) : inner).trim();
      const fallback = comma >= 0 ? inner.slice(comma + 1).trim() : "";
      if (!/^--[A-Za-z0-9_-]+$/.test(name)) return null;

      const replacementRaw = vars.get(name) ?? (fallback || undefined);
      if (replacementRaw === undefined || replacementRaw.length > maxLen) {
        return null;
      }

      const resolved = expand(
        replacementRaw,
        depth + 1,
        remainingBudget - out.length,
      );
      if (resolved === null) return null;
      if (
        out.length + resolved.length > maxLen ||
        out.length + resolved.length > remainingBudget
      ) {
        return null;
      }
      out += resolved;
      i = j;
    }
    return out;
  };

  return expand(raw, 0, maxLen);
}

function stripImportant(value: string): string {
  return value.replace(/\s*!important\s*$/i, "").trim();
}

function rgbToLuminance(r: number, g: number, b: number): number {
  const lin = (c: number) => {
    const s = Math.max(0, Math.min(255, c)) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

const DARK_INK_LUM = rgbToLuminance(17, 24, 39);
const LIGHT_INK_LUM = rgbToLuminance(243, 244, 246);
const DARK_TAG_LUM = rgbToLuminance(30, 58, 138);
const LIGHT_TAG_LUM = rgbToLuminance(127, 156, 255);
const FILMSTRIP_SURFACE_RGBS: readonly (readonly [number, number, number])[] = [
  [255, 255, 255], // light filmstrip card surface (#ffffff)
  [28, 31, 35], // dark filmstrip card surface (#1c1f23)
];

function hslToRgb(
  h: number,
  sPct: number,
  lPct: number,
): [number, number, number] {
  const s = Math.max(0, Math.min(100, sPct)) / 100;
  const l = Math.max(0, Math.min(100, lPct)) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hp < 1) [r1, g1, b1] = [c, x, 0];
  else if (hp < 2) [r1, g1, b1] = [x, c, 0];
  else if (hp < 3) [r1, g1, b1] = [0, c, x];
  else if (hp < 4) [r1, g1, b1] = [0, x, c];
  else if (hp < 5) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  const m = l - c / 2;
  return [(r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255];
}

function parseAlphaToken(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^(?:\d+(?:\.\d+)?|\.\d+)%$/.test(trimmed)) {
    const val = Number.parseFloat(trimmed) / 100;
    return Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : null;
  }
  if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    const val = Number.parseFloat(trimmed);
    return Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : null;
  }
  return null;
}

function parseRgbChannel(
  raw: string,
): { value: number; isPercent: boolean } | null {
  const trimmed = raw.trim();
  if (/^(?:\d+(?:\.\d+)?|\.\d+)%$/.test(trimmed)) {
    const pct = Number.parseFloat(trimmed);
    return Number.isFinite(pct)
      ? {
          value: Math.max(0, Math.min(255, (pct / 100) * 255)),
          isPercent: true,
        }
      : null;
  }
  if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    const val = Number.parseFloat(trimmed);
    return Number.isFinite(val)
      ? { value: Math.max(0, Math.min(255, val)), isPercent: false }
      : null;
  }
  return null;
}

function parseHueDegrees(raw: string): number | null {
  const match = raw
    .trim()
    .match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(deg|grad|rad|turn)?$/i);
  if (!match) return null;
  const num = Number.parseFloat(match[1] ?? "");
  if (!Number.isFinite(num)) return null;
  const unit = (match[2] ?? "deg").toLowerCase();
  if (unit === "deg") return num;
  if (unit === "grad") return num * 0.9;
  if (unit === "rad") return (num * 180) / Math.PI;
  if (unit === "turn") return num * 360;
  return null;
}

export interface ParsedSolidColor {
  css: string;
  rgb: readonly [number, number, number];
  alpha: number;
  luminance: number;
}

/**
 * Strictly parse a single solid CSS color (hex, rgb/rgba, hsl/hsla, or known
 * standard CSS named color) and compute its exact sRGB relative luminance.
 */
export function parseStrictSolidColor(raw: string): ParsedSolidColor | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160) return null;
  if (UNSAFE_CSS_RE.test(trimmed) || CSS_KEYWORD_SKIP_RE.test(trimmed)) {
    return null;
  }
  const lower = trimmed.toLowerCase();

  if (HEX_COLOR_RE.test(lower)) {
    const hex = lower.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(`${hex[0]}${hex[0]}`, 16);
      const g = Number.parseInt(`${hex[1]}${hex[1]}`, 16);
      const b = Number.parseInt(`${hex[2]}${hex[2]}`, 16);
      const a =
        hex.length === 4 ? Number.parseInt(`${hex[3]}${hex[3]}`, 16) / 255 : 1;
      return {
        css: trimmed,
        rgb: [r, g, b],
        alpha: a,
        luminance: rgbToLuminance(r, g, b),
      };
    }
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return {
      css: trimmed,
      rgb: [r, g, b],
      alpha: a,
      luminance: rgbToLuminance(r, g, b),
    };
  }

  const rgbMatch = lower.match(/^rgba?\(([^()]+)\)$/);
  if (rgbMatch) {
    const inner = (rgbMatch[1] ?? "").trim();
    let parts: string[];
    let alphaRaw: string | undefined;
    if (inner.includes(",")) {
      if (inner.includes("/")) return null;
      parts = inner.split(",").map((p) => p.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      if (parts.length === 4) alphaRaw = parts[3];
    } else {
      const slash = inner.split("/");
      if (slash.length > 2) return null;
      parts = (slash[0] ?? "").trim().split(/\s+/).filter(Boolean);
      if (parts.length !== 3) return null;
      if (slash.length === 2) alphaRaw = (slash[1] ?? "").trim();
    }
    const r = parseRgbChannel(parts[0] ?? "");
    const g = parseRgbChannel(parts[1] ?? "");
    const b = parseRgbChannel(parts[2] ?? "");
    const alpha = alphaRaw !== undefined ? parseAlphaToken(alphaRaw) : 1;
    if (r === null || g === null || b === null || alpha === null) return null;
    if (r.isPercent !== g.isPercent || r.isPercent !== b.isPercent) return null;
    return {
      css: trimmed,
      rgb: [r.value, g.value, b.value],
      alpha,
      luminance: rgbToLuminance(r.value, g.value, b.value),
    };
  }

  const hslMatch = lower.match(/^hsla?\(([^()]+)\)$/);
  if (hslMatch) {
    const inner = (hslMatch[1] ?? "").trim();
    let parts: string[];
    let alphaRaw: string | undefined;
    if (inner.includes(",")) {
      if (inner.includes("/")) return null;
      parts = inner.split(",").map((p) => p.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      if (parts.length === 4) alphaRaw = parts[3];
    } else {
      const slash = inner.split("/");
      if (slash.length > 2) return null;
      parts = (slash[0] ?? "").trim().split(/\s+/).filter(Boolean);
      if (parts.length !== 3) return null;
      if (slash.length === 2) alphaRaw = (slash[1] ?? "").trim();
    }
    const h = parseHueDegrees(parts[0] ?? "");
    const sStr = parts[1] ?? "";
    const lStr = parts[2] ?? "";
    if (
      h === null ||
      !/^(?:\d+(?:\.\d+)?|\.\d+)%$/.test(sStr) ||
      !/^(?:\d+(?:\.\d+)?|\.\d+)%$/.test(lStr)
    ) {
      return null;
    }
    const alpha = alphaRaw !== undefined ? parseAlphaToken(alphaRaw) : 1;
    if (alpha === null) return null;
    const rgb = hslToRgb(h, Number.parseFloat(sStr), Number.parseFloat(lStr));
    return {
      css: trimmed,
      rgb,
      alpha,
      luminance: rgbToLuminance(rgb[0], rgb[1], rgb[2]),
    };
  }

  if (NAMED_COLOR_RE.test(lower) && Object.hasOwn(CSS_NAMED_COLORS, lower)) {
    const rgb = CSS_NAMED_COLORS[lower];
    if (rgb) {
      return {
        css: trimmed,
        rgb,
        alpha: 1,
        luminance: rgbToLuminance(rgb[0], rgb[1], rgb[2]),
      };
    }
  }

  return null;
}

function splitTopLevelWhitespace(input: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (ch === "(") {
      if (start < 0) start = i;
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return [];
    } else if (/\s/.test(ch) && depth === 0) {
      if (start >= 0) {
        tokens.push(input.slice(start, i));
        start = -1;
      }
    } else if (start < 0) {
      start = i;
    }
  }
  if (depth !== 0) return [];
  if (start >= 0) tokens.push(input.slice(start));
  return tokens;
}

function isValidCssPosition(tokens: readonly string[]): boolean {
  const isH = (t: string) => t === "left" || t === "right";
  const isV = (t: string) => t === "top" || t === "bottom";
  const isC = (t: string) => t === "center";
  const isL = (t: string) => STOP_POS_RE.test(t);

  if (tokens.length === 1) {
    const t0 = tokens[0] ?? "";
    return isH(t0) || isV(t0) || isC(t0) || isL(t0);
  }
  if (tokens.length === 2) {
    const t0 = tokens[0] ?? "";
    const t1 = tokens[1] ?? "";
    // Standard x-then-y order, OR swapped keyword-only y-then-x order.
    // Never allows two horizontal keywords (left/right) or two vertical keywords (top/bottom).
    const orderedXY =
      (isH(t0) || isC(t0) || isL(t0)) && (isV(t1) || isC(t1) || isL(t1));
    const swappedKeywordsYX = (isV(t0) || isC(t0)) && (isH(t1) || isC(t1));
    return orderedXY || swappedKeywordsYX;
  }
  if (tokens.length === 3) {
    const t0 = tokens[0] ?? "";
    const t1 = tokens[1] ?? "";
    const t2 = tokens[2] ?? "";
    return (
      (isH(t0) && isL(t1) && (isV(t2) || isC(t2))) ||
      (isV(t0) && isL(t1) && (isH(t2) || isC(t2))) ||
      ((isV(t0) || isC(t0)) && isH(t1) && isL(t2)) ||
      ((isH(t0) || isC(t0)) && isV(t1) && isL(t2))
    );
  }
  if (tokens.length === 4) {
    const t0 = tokens[0] ?? "";
    const t1 = tokens[1] ?? "";
    const t2 = tokens[2] ?? "";
    const t3 = tokens[3] ?? "";
    return (
      (isH(t0) && isL(t1) && isV(t2) && isL(t3)) ||
      (isV(t0) && isL(t1) && isH(t2) && isL(t3))
    );
  }
  return false;
}

function isValidRadialPrelude(arg: string): boolean {
  const normalized = arg.trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized) return false;
  const atParts = normalized.split(/\bat\b/);
  if (atParts.length > 2) return false;

  const shapeAndSize = (atParts[0] ?? "").trim();
  const posPart = atParts.length === 2 ? (atParts[1] ?? "").trim() : "";

  if (atParts.length === 2 && !posPart) return false;
  if (!shapeAndSize && !posPart) return false;

  if (shapeAndSize) {
    const tokens = shapeAndSize.split(/\s+/).filter(Boolean);
    if (tokens.length > 3) return false;
    let shape: "circle" | "ellipse" | null = null;
    let sawExtent = false;
    let sizeCount = 0;
    let sawPercentSize = false;
    for (const tok of tokens) {
      if (tok === "circle" || tok === "ellipse") {
        if (shape !== null) return false;
        shape = tok;
      } else if (
        tok === "closest-side" ||
        tok === "farthest-side" ||
        tok === "closest-corner" ||
        tok === "farthest-corner"
      ) {
        if (sawExtent || sizeCount > 0) return false;
        sawExtent = true;
      } else if (NON_NEG_LEN_PCT_RE.test(tok)) {
        if (sawExtent || sizeCount >= 2) return false;
        sizeCount += 1;
        if (tok.endsWith("%")) sawPercentSize = true;
      } else {
        return false;
      }
    }
    if (shape === "circle" && (sizeCount > 1 || sawPercentSize)) return false;
    if (shape === "ellipse" && sizeCount === 1) return false;
    if (shape === null && sizeCount === 1 && sawPercentSize) return false;
  }

  if (posPart) {
    const posTokens = posPart.split(/\s+/).filter(Boolean);
    if (!isValidCssPosition(posTokens)) return false;
  }

  return true;
}

function parseStrictColorStop(arg: string): ParsedSolidColor | null {
  const tokens = splitTopLevelWhitespace(arg.trim());
  if (tokens.length === 0 || tokens.length > 3) return null;
  const color = parseStrictSolidColor(tokens[0] ?? "");
  if (!color || color.alpha < MIN_OPAQUE_ALPHA) return null;
  for (let i = 1; i < tokens.length; i += 1) {
    if (!STOP_POS_RE.test(tokens[i] ?? "")) return null;
  }
  return color;
}

interface EffectiveBackdropStop {
  rgb: readonly [number, number, number];
  luminance: number;
}

interface ParsedBackground {
  css: string;
  stops: EffectiveBackdropStop[];
  stopLuminances: number[];
}

function resolveEffectiveBackdropStops(
  stops: readonly ParsedSolidColor[],
): EffectiveBackdropStop[] {
  const effective: EffectiveBackdropStop[] = [];
  for (const stop of stops) {
    if (stop.alpha < 1) {
      for (const surfaceRgb of FILMSTRIP_SURFACE_RGBS) {
        const rgb = compositeRgbOver(stop.rgb, stop.alpha, surfaceRgb);
        effective.push({
          rgb,
          luminance: rgbToLuminance(rgb[0], rgb[1], rgb[2]),
        });
      }
    } else {
      effective.push({
        rgb: stop.rgb,
        luminance: stop.luminance,
      });
    }
  }
  return effective;
}

function isBrowserSupportedBackground(candidate: string): boolean {
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function") {
    return true;
  }
  try {
    return CSS.supports("background", candidate);
  } catch {
    return false;
  }
}

function sanitizeCssColor(
  raw: string | undefined,
  vars: ReadonlyMap<string, string>,
): ParsedSolidColor | null {
  if (!raw) return null;
  const trimmedRaw = raw.trim();
  if (!trimmedRaw || trimmedRaw.length > MAX_CSS_VALUE_LEN) return null;
  const expanded = resolveCssVars(
    stripImportant(trimmedRaw),
    vars,
    MAX_CSS_VALUE_LEN,
  );
  if (expanded === null) return null;
  const cleaned = stripImportant(expanded);
  if (!cleaned || cleaned.length > 160) return null;
  if (findVarCallIndex(cleaned, 0) >= 0 || UNSAFE_CSS_RE.test(cleaned)) {
    return null;
  }
  if (!hasBalancedParens(cleaned)) return null;
  return parseStrictSolidColor(cleaned);
}

/**
 * Strictly parse a slide miniature background as EITHER:
 *  (a) a single validated opaque solid color (hex / rgb / rgba / hsl / hsla / known CSS named color), OR
 *  (b) a single linear-gradient(...) or radial-gradient(...) ending at its single matching `)`
 *      with only valid direction/angle/shape and valid parsed opaque color stops (+ optional %/px position).
 * Rejects multi-layer backgrounds, url(), image-set(), extra tokens, and unbounded var() chains.
 */
function parseStrictBackground(
  raw: string | undefined,
  vars: ReadonlyMap<string, string>,
): ParsedBackground | null {
  if (!raw) return null;
  const trimmedRaw = raw.trim();
  if (!trimmedRaw || trimmedRaw.length > MAX_CSS_VALUE_LEN) return null;
  const expanded = resolveCssVars(
    stripImportant(trimmedRaw),
    vars,
    MAX_CSS_VALUE_LEN,
  );
  if (expanded === null) return null;
  const cleaned = stripImportant(expanded);
  if (!cleaned || cleaned.length > MAX_CSS_VALUE_LEN) return null;
  if (findVarCallIndex(cleaned, 0) >= 0 || UNSAFE_CSS_RE.test(cleaned)) {
    return null;
  }
  if (CSS_KEYWORD_SKIP_RE.test(cleaned)) return null;
  if (!hasBalancedParens(cleaned)) return null;

  // (a) Single validated solid color
  const solid = parseStrictSolidColor(cleaned);
  if (solid) {
    if (solid.alpha < MIN_OPAQUE_ALPHA) return null;
    if (!isBrowserSupportedBackground(cleaned)) return null;
    const effectiveStops = resolveEffectiveBackdropStops([solid]);
    return {
      css: cleaned,
      stops: effectiveStops,
      stopLuminances: effectiveStops.map((s) => s.luminance),
    };
  }

  // (b) Single linear-gradient(...) or radial-gradient(...) ending at its single matching `)`
  const gradMatch = cleaned.match(GRADIENT_START_RE);
  if (!gradMatch) return null;
  const kind = (gradMatch[1] ?? "").toLowerCase();
  const openParen = gradMatch[0].length - 1;
  let depth = 0;
  let closeParen = -1;
  for (let i = openParen; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        closeParen = i;
        break;
      }
    }
  }
  // Reject trailing comma-separated layers, url(), image-set(), or any extra tokens!
  if (closeParen !== cleaned.length - 1) return null;

  const inner = cleaned.slice(openParen + 1, closeParen).trim();
  if (!inner) return null;
  const args = splitCssList(inner, ",").map((a) => a.trim());
  if (args.length < 2 || args.some((a) => !a)) return null;

  let stopStart = 0;
  const firstArg = args[0] ?? "";
  if (kind === "linear") {
    if (LINEAR_ANGLE_RE.test(firstArg) || LINEAR_DIR_RE.test(firstArg)) {
      stopStart = 1;
    }
  } else if (kind === "radial") {
    if (
      parseStrictColorStop(firstArg) === null &&
      isValidRadialPrelude(firstArg)
    ) {
      stopStart = 1;
    }
  }

  const stopArgs = args.slice(stopStart);
  if (stopArgs.length < 2 || stopArgs.length > 16) return null;

  const rawStops: ParsedSolidColor[] = [];
  for (const stopArg of stopArgs) {
    const parsedStop = parseStrictColorStop(stopArg);
    if (!parsedStop) return null;
    rawStops.push(parsedStop);
  }

  if (!isBrowserSupportedBackground(cleaned)) return null;
  const effectiveStops = resolveEffectiveBackdropStops(rawStops);
  return {
    css: cleaned,
    stops: effectiveStops,
    stopLuminances: effectiveStops.map((s) => s.luminance),
  };
}

function splitCssList(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote && input[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (ch === delimiter && depth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

interface ParsedCssDecls {
  bg?: string;
  color?: string;
  vars: Map<string, string>;
}

function parseCssDeclarations(body: string): ParsedCssDecls {
  let bg: string | undefined;
  let color: string | undefined;
  const vars = new Map<string, string>();
  for (const item of splitCssList(body, ";")) {
    const colon = item.indexOf(":");
    if (colon <= 0) continue;
    const prop = item.slice(0, colon).trim().toLowerCase();
    const val = item.slice(colon + 1).trim();
    if (!val) continue;
    if (prop.startsWith("--")) {
      vars.set(prop, stripImportant(val));
    } else if (
      prop === "background" ||
      prop === "background-color" ||
      prop === "background-image"
    ) {
      bg = val;
    } else if (prop === "color") {
      color = val;
    }
  }
  return { bg, color, vars };
}

interface ParsedCssRule {
  selectors: string[];
  decls: ParsedCssDecls;
}

function parseStyleRules(css: string): ParsedCssRule[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: ParsedCssRule[] = [];
  let i = 0;
  while (i < stripped.length) {
    while (i < stripped.length && /\s/.test(stripped[i] ?? "")) i += 1;
    if (i >= stripped.length) break;
    if (stripped[i] === "@") {
      const semi = stripped.indexOf(";", i);
      const brace = stripped.indexOf("{", i);
      if (semi >= 0 && (brace < 0 || semi < brace)) {
        i = semi + 1;
        continue;
      }
      if (brace < 0) break;
      let depth = 1;
      let j = brace + 1;
      while (j < stripped.length && depth > 0) {
        if (stripped[j] === "{") depth += 1;
        else if (stripped[j] === "}") depth -= 1;
        j += 1;
      }
      i = j;
      continue;
    }
    const brace = stripped.indexOf("{", i);
    if (brace < 0) break;
    const selectorText = stripped.slice(i, brace).trim();
    let depth = 1;
    let j = brace + 1;
    while (j < stripped.length && depth > 0) {
      if (stripped[j] === "{") depth += 1;
      else if (stripped[j] === "}") depth -= 1;
      j += 1;
    }
    const body = stripped.slice(brace + 1, j - 1);
    const selectors = splitCssList(selectorText, ",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (selectors.length > 0) {
      rules.push({ selectors, decls: parseCssDeclarations(body) });
    }
    i = j;
  }
  return rules;
}

export function contrastRatio(l1: number, l2: number): number {
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function compositeRgbOver(
  fg: readonly [number, number, number],
  alpha: number,
  bg: readonly [number, number, number],
): [number, number, number] {
  const a = Math.max(0, Math.min(1, alpha));
  const inv = 1 - a;
  return [
    a * fg[0] + inv * bg[0],
    a * fg[1] + inv * bg[1],
    a * fg[2] + inv * bg[2],
  ];
}

function minContrastAgainstStops(
  inkLum: number,
  stops: readonly number[],
): number {
  let worst = Number.POSITIVE_INFINITY;
  for (const stopLum of stops) {
    const ratio = contrastRatio(stopLum, inkLum);
    if (ratio < worst) worst = ratio;
  }
  return worst;
}

function minInkContrastAgainstStops(
  ink: ParsedSolidColor,
  stops: readonly EffectiveBackdropStop[],
): number {
  let worst = Number.POSITIVE_INFINITY;
  for (const stop of stops) {
    const effectiveLum =
      ink.alpha < 1
        ? rgbToLuminance(...compositeRgbOver(ink.rgb, ink.alpha, stop.rgb))
        : ink.luminance;
    const ratio = contrastRatio(stop.luminance, effectiveLum);
    if (ratio < worst) worst = ratio;
  }
  return worst;
}

function isSpecificSlideSelector(selector: string): boolean {
  return (
    selector.includes("#") ||
    /\[data-slide-id\b|\[data-idx\b|:(?:nth-child|nth-of-type|first-child|last-child)\b/i.test(
      selector,
    )
  );
}

function matchesSelectorSafely(el: HTMLElement, selector: string): boolean {
  if (/::|:(?:hover|focus|active|visited|focus-visible)\b/i.test(selector)) {
    return false;
  }
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

function isSkipBackgroundKeyword(raw: string): boolean {
  return CSS_KEYWORD_SKIP_RE.test(stripImportant(raw.trim()));
}

/**
 * Extract per-slide miniature background & contrasting text colors from `deck.html`
 * for the edit-only filmstrip (inline background/background-color, data-bg, or
 * per-slide CSS rules matching slide id / data-slide-id / data-idx / nth-child).
 */
export function extractSlideMiniStyles(
  slides: readonly SlidesManifest["slides"][number][],
  html: string | null | undefined,
): Record<string, SlideMiniStyle> {
  if (!html || slides.length === 0) return {};
  const ctx = parseDeckDocument(html);
  const doc = ctx.doc;

  // Map each manifest slide to its DOM element (preferring explicit ID match, falling back to index).
  const slideNodes: Array<{
    slideId: string;
    node: HTMLElement;
    inner: HTMLElement | null;
  }> = [];

  if (ctx.kind !== "unknown") {
    const byId = new Map<string, HTMLElement>();
    for (const node of ctx.nodes) {
      const info = extractNodeSlideId(node, ctx.kind);
      if (info.id && !byId.has(info.id)) {
        byId.set(info.id, node);
      }
    }
    slides.forEach((slide, idx) => {
      const node = byId.get(slide.id) ?? ctx.nodes[idx];
      if (!node) return;
      const inner =
        ctx.kind === "os-page"
          ? (node.querySelector<HTMLElement>(
              ":scope > main, :scope > section, :scope > article, :scope > div",
            ) ?? null)
          : (node.querySelector<HTMLElement>(":scope > main") ?? null);
      slideNodes.push({ slideId: slide.id, node, inner });
    });
  } else {
    const allWithDataId = Array.from(
      doc.querySelectorAll<HTMLElement>("[data-slide-id]"),
    );
    for (const slide of slides) {
      const node =
        allWithDataId.find(
          (el) => el.getAttribute("data-slide-id")?.trim() === slide.id,
        ) ?? doc.getElementById(slide.id);
      if (node) {
        slideNodes.push({ slideId: slide.id, node, inner: null });
      }
    }
  }

  if (slideNodes.length === 0) return {};

  // Parse all <style> rules and collect :root / html / body custom properties.
  const cssText = Array.from(doc.querySelectorAll("style"))
    .map((s) => s.textContent ?? "")
    .join("\n");
  const rules = cssText ? parseStyleRules(cssText) : [];
  const rootVars = new Map<string, string>();

  for (const rule of rules) {
    const isRoot = rule.selectors.some((sel) =>
      /^(?::root|html|body)$/i.test(sel),
    );
    if (isRoot) {
      for (const [k, v] of rule.decls.vars) rootVars.set(k, v);
    }
  }

  const out: Record<string, SlideMiniStyle> = {};

  for (const entry of slideNodes) {
    const targets = entry.inner ? [entry.node, entry.inner] : [entry.node];
    const localVars = new Map(rootVars);

    // Collect inline custom properties from node & inner.
    for (const el of targets) {
      const styleAttr = el.getAttribute("style");
      if (styleAttr) {
        const parsed = parseCssDeclarations(styleAttr);
        for (const [k, v] of parsed.vars) localVars.set(k, v);
      }
    }

    let bgTier = -1;
    let bestBg: ParsedBackground | null = null;
    let colorTier = -1;
    let bestColor: ParsedSolidColor | null = null;

    // Tier 1 (shared slide CSS) & Tier 2 (per-slide CSS rules)
    for (const rule of rules) {
      if (!rule.decls.bg && !rule.decls.color) continue;
      for (const sel of rule.selectors) {
        if (/^(?::root|html|body|\*)$/i.test(sel)) continue;
        const matched = targets.some((t) => matchesSelectorSafely(t, sel));
        if (!matched) continue;
        const tier = isSpecificSlideSelector(sel) ? 2 : 1;
        if (
          rule.decls.bg &&
          !isSkipBackgroundKeyword(rule.decls.bg) &&
          tier >= bgTier
        ) {
          bgTier = tier;
          bestBg = parseStrictBackground(rule.decls.bg, localVars);
        }
        if (rule.decls.color && tier >= colorTier) {
          const safeColor = sanitizeCssColor(rule.decls.color, localVars);
          if (safeColor) {
            colorTier = tier;
            bestColor = safeColor;
          }
        }
      }
    }

    // Tier 3: inline style & data-bg / data-fg / data-color (inner overrides outer wrapper)
    for (const el of targets) {
      const styleAttr = el.getAttribute("style");
      if (styleAttr) {
        const parsed = parseCssDeclarations(styleAttr);
        if (parsed.bg && !isSkipBackgroundKeyword(parsed.bg)) {
          bgTier = 3;
          bestBg = parseStrictBackground(parsed.bg, localVars);
        }
        const safeColor = sanitizeCssColor(parsed.color, localVars);
        if (safeColor) {
          colorTier = 3;
          bestColor = safeColor;
        }
      }
      const rawDataBg = el.getAttribute("data-bg");
      if (rawDataBg && !isSkipBackgroundKeyword(rawDataBg)) {
        bgTier = 3;
        bestBg = parseStrictBackground(rawDataBg, localVars);
      }
      const dataFg = sanitizeCssColor(
        el.getAttribute("data-fg") ??
          el.getAttribute("data-color") ??
          undefined,
        localVars,
      );
      if (dataFg) {
        colorTier = 3;
        bestColor = dataFg;
      }
    }

    if (!bestBg || bestBg.stopLuminances.length === 0) continue;

    // Pick whichever ink (#111827 dark vs #f3f4f6 light) yields the higher exact
    // worst-case WCAG contrast ratio across all parsed stops; fall back to the
    // default dark miniature background + light ink if neither achieves >= 4.5:1.
    const darkContrast = minContrastAgainstStops(
      DARK_INK_LUM,
      bestBg.stopLuminances,
    );
    const lightContrast = minContrastAgainstStops(
      LIGHT_INK_LUM,
      bestBg.stopLuminances,
    );
    const useDarkInk = darkContrast >= lightContrast;
    const bestInkContrast = useDarkInk ? darkContrast : lightContrast;
    if (bestInkContrast < MIN_WCAG_AA_CONTRAST) continue;

    const fallbackFg = useDarkInk ? DARK_INK : LIGHT_INK;
    const tagColor = useDarkInk
      ? minContrastAgainstStops(DARK_TAG_LUM, bestBg.stopLuminances) >=
        MIN_WCAG_AA_CONTRAST
        ? DARK_TAG
        : DARK_INK
      : minContrastAgainstStops(LIGHT_TAG_LUM, bestBg.stopLuminances) >=
          MIN_WCAG_AA_CONTRAST
        ? LIGHT_TAG
        : LIGHT_INK;

    let finalColor = fallbackFg;
    if (
      bestColor &&
      bestColor.alpha >= MIN_OPAQUE_ALPHA &&
      minInkContrastAgainstStops(bestColor, bestBg.stops) >=
        MIN_WCAG_AA_CONTRAST
    ) {
      finalColor = bestColor.css;
    }

    out[entry.slideId] = {
      background: bestBg.css,
      color: finalColor,
      tagColor,
    };
  }

  return out;
}
