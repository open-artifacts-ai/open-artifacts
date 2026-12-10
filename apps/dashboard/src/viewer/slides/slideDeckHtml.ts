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

interface ResolvedSlideDeck {
  ctx: RecognizedSlideDom;
  hasExplicitIds: boolean;
  idAttr: ExplicitIdAttr;
  nodeById: Map<string, HTMLElement>;
  nodeForSlide: (slideId: string, index: number) => HTMLElement | null;
}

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

function resolveSlideDeck(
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

function serializeDeckDocument(doc: Document, originalHtml: string): string {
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

const UNSAFE_CSS_RE =
  /(?:url|image-set|expression|attr|env)\s*\(|@import|[;{}<>\\]/i;
const CSS_KEYWORD_SKIP_RE =
  /^(?:none|transparent|inherit|initial|unset|revert|revert-layer|currentcolor)$/i;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC_COLOR_RE =
  /^(?:rgb|rgba|hsl|hsla|hwb|oklch|oklab|lch|lab|color-mix)\([^;{}<>\\]+\)$/i;
const GRADIENT_RE =
  /^(?:repeating-)?(?:linear|radial|conic)-gradient\([^;{}<>\\]+\)$/i;
const NAMED_COLOR_RE = /^[a-z]{3,24}$/i;

const NAMED_RGB: Readonly<Record<string, [number, number, number]>> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  ivory: [255, 255, 240],
  beige: [245, 245, 220],
  linen: [250, 240, 230],
  snow: [255, 250, 250],
  cream: [255, 253, 208],
  whitesmoke: [245, 245, 245],
  gainsboro: [220, 220, 220],
  lightgray: [211, 211, 211],
  lightgrey: [211, 211, 211],
  silver: [192, 192, 192],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  darkgray: [169, 169, 169],
  darkgrey: [169, 169, 169],
  dimgray: [105, 105, 105],
  dimgrey: [105, 105, 105],
  slategray: [112, 128, 144],
  darkslategray: [47, 79, 79],
  navy: [0, 0, 128],
  midnightblue: [25, 25, 112],
  darkblue: [0, 0, 139],
  blue: [0, 0, 255],
  royalblue: [65, 105, 225],
  skyblue: [135, 206, 235],
  lightblue: [173, 216, 230],
  aliceblue: [240, 248, 255],
  teal: [0, 128, 128],
  cyan: [0, 255, 255],
  aqua: [0, 255, 255],
  mintcream: [245, 255, 250],
  green: [0, 128, 0],
  darkgreen: [0, 100, 0],
  forestgreen: [34, 139, 34],
  lime: [0, 255, 0],
  yellow: [255, 255, 0],
  lightyellow: [255, 255, 224],
  gold: [255, 215, 0],
  orange: [255, 165, 0],
  coral: [255, 127, 80],
  tomato: [255, 99, 71],
  red: [255, 0, 0],
  darkred: [139, 0, 0],
  crimson: [220, 20, 60],
  maroon: [128, 0, 0],
  pink: [255, 192, 203],
  lavender: [230, 230, 250],
  purple: [128, 0, 128],
  indigo: [75, 0, 130],
  violet: [238, 130, 238],
  plum: [221, 160, 221],
  brown: [165, 42, 42],
  tan: [210, 180, 140],
  wheat: [245, 222, 179],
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

function resolveCssVars(
  raw: string,
  vars: ReadonlyMap<string, string>,
  depth = 0,
): string {
  if (depth > 4 || !raw.includes("var(")) return raw;
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const start = raw.indexOf("var(", i);
    if (start < 0) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, start);
    let paren = 1;
    let j = start + 4;
    while (j < raw.length && paren > 0) {
      if (raw[j] === "(") paren += 1;
      else if (raw[j] === ")") paren -= 1;
      j += 1;
    }
    if (paren !== 0) {
      out += raw.slice(start);
      break;
    }
    const inner = raw.slice(start + 4, j - 1).trim();
    const comma = inner.indexOf(",");
    const name = (comma >= 0 ? inner.slice(0, comma) : inner).trim();
    const fallback = comma >= 0 ? inner.slice(comma + 1).trim() : "";
    const resolved = vars.get(name);
    if (resolved !== undefined) {
      out += resolveCssVars(resolved, vars, depth + 1);
    } else if (fallback) {
      out += resolveCssVars(fallback, vars, depth + 1);
    } else {
      out += raw.slice(start, j);
    }
    i = j;
  }
  return out;
}

function stripImportant(value: string): string {
  return value.replace(/\s*!important\s*$/i, "").trim();
}

function sanitizeCssColor(
  raw: string | undefined,
  vars: ReadonlyMap<string, string>,
): string | null {
  if (!raw) return null;
  const cleaned = stripImportant(resolveCssVars(raw.trim(), vars));
  if (!cleaned || cleaned.length > 160) return null;
  if (cleaned.includes("var(") || UNSAFE_CSS_RE.test(cleaned)) return null;
  if (CSS_KEYWORD_SKIP_RE.test(cleaned)) return null;
  if (!hasBalancedParens(cleaned)) return null;
  if (
    HEX_COLOR_RE.test(cleaned) ||
    FUNC_COLOR_RE.test(cleaned) ||
    (NAMED_COLOR_RE.test(cleaned) &&
      Object.hasOwn(NAMED_RGB, cleaned.toLowerCase()))
  ) {
    return cleaned;
  }
  return null;
}

function sanitizeCssBackground(
  raw: string | undefined,
  vars: ReadonlyMap<string, string>,
): string | null {
  if (!raw) return null;
  const cleaned = stripImportant(resolveCssVars(raw.trim(), vars));
  if (!cleaned || cleaned.length > 400) return null;
  if (cleaned.includes("var(") || UNSAFE_CSS_RE.test(cleaned)) return null;
  if (CSS_KEYWORD_SKIP_RE.test(cleaned)) return null;
  if (!hasBalancedParens(cleaned)) return null;

  if (GRADIENT_RE.test(cleaned)) {
    return cleaned;
  }
  const directColor = sanitizeCssColor(cleaned, vars);
  if (directColor) return directColor;

  // Handle CSS shorthand values like `#0f2636 no-repeat center` or `linear-gradient(...) #0f2636`
  const gradMatch = cleaned.match(
    /(?:repeating-)?(?:linear|radial|conic)-gradient\(/i,
  );
  if (gradMatch && gradMatch.index !== undefined) {
    const start = gradMatch.index;
    let depth = 0;
    let end = start;
    for (let i = start; i < cleaned.length; i += 1) {
      if (cleaned[i] === "(") depth += 1;
      else if (cleaned[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    const candidate = cleaned.slice(start, end).trim();
    if (GRADIENT_RE.test(candidate)) return candidate;
  }

  for (const token of cleaned.split(/\s+/)) {
    const color = sanitizeCssColor(token, vars);
    if (color) return color;
  }
  return null;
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

function rgbToLuminance(r: number, g: number, b: number): number {
  const lin = (c: number) => {
    const s = Math.max(0, Math.min(255, c)) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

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

function parseColorLuminance(token: string): number | null {
  const t = token.trim().toLowerCase();
  if (HEX_COLOR_RE.test(t)) {
    const hex = t.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(`${hex[0]}${hex[0]}`, 16);
      const g = Number.parseInt(`${hex[1]}${hex[1]}`, 16);
      const b = Number.parseInt(`${hex[2]}${hex[2]}`, 16);
      return rgbToLuminance(r, g, b);
    }
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    return rgbToLuminance(r, g, b);
  }
  const rgbMatch = t.match(
    /^rgba?\(\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)/,
  );
  if (rgbMatch) {
    const ch = (s: string | undefined) => {
      if (!s) return 0;
      return s.endsWith("%")
        ? (Number.parseFloat(s) / 100) * 255
        : Number.parseFloat(s);
    };
    return rgbToLuminance(ch(rgbMatch[1]), ch(rgbMatch[2]), ch(rgbMatch[3]));
  }
  const hslMatch = t.match(
    /^hsla?\(\s*([0-9.-]+)(?:deg)?\s*[,\s]\s*([0-9.]+)%\s*[,\s]\s*([0-9.]+)%/,
  );
  if (hslMatch) {
    const [r, g, b] = hslToRgb(
      Number.parseFloat(hslMatch[1] ?? "0"),
      Number.parseFloat(hslMatch[2] ?? "0"),
      Number.parseFloat(hslMatch[3] ?? "50"),
    );
    return rgbToLuminance(r, g, b);
  }
  const oklchMatch = t.match(/^oklch\(\s*([0-9.]+)(%?)/);
  if (oklchMatch) {
    const rawL = Number.parseFloat(oklchMatch[1] ?? "0");
    const normL = oklchMatch[2] === "%" ? rawL / 100 : rawL;
    // Approximate sRGB relative luminance from OKLCH perceptual lightness L.
    const clamped = Math.max(0, Math.min(1, normL));
    return clamped ** 3;
  }
  if (Object.hasOwn(NAMED_RGB, t)) {
    const rgb = NAMED_RGB[t];
    if (rgb) return rgbToLuminance(rgb[0], rgb[1], rgb[2]);
  }
  return null;
}

function estimateBackgroundLuminance(bg: string): number | null {
  const direct = parseColorLuminance(bg);
  if (direct !== null) return direct;
  const matches = bg.match(/#[0-9a-f]{3,8}\b|(?:rgba?|hsla?|oklch)\([^)]+\)/gi);
  if (!matches || matches.length === 0) return null;
  let sum = 0;
  let count = 0;
  for (const m of matches.slice(0, 4)) {
    const lum = parseColorLuminance(m);
    if (lum !== null) {
      sum += lum;
      count += 1;
    }
  }
  return count > 0 ? sum / count : null;
}

function contrastRatio(l1: number, l2: number): number {
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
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
    let bestBg: string | null = null;
    let colorTier = -1;
    let bestColor: string | null = null;

    // Tier 1 (shared slide CSS) & Tier 2 (per-slide CSS rules)
    for (const rule of rules) {
      if (!rule.decls.bg && !rule.decls.color) continue;
      for (const sel of rule.selectors) {
        if (/^(?::root|html|body|\*)$/i.test(sel)) continue;
        const matched = targets.some((t) => matchesSelectorSafely(t, sel));
        if (!matched) continue;
        const tier = isSpecificSlideSelector(sel) ? 2 : 1;
        if (rule.decls.bg && tier >= bgTier) {
          const safeBg = sanitizeCssBackground(rule.decls.bg, localVars);
          if (safeBg) {
            bgTier = tier;
            bestBg = safeBg;
          }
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
        const safeBg = sanitizeCssBackground(parsed.bg, localVars);
        if (safeBg) {
          bgTier = 3;
          bestBg = safeBg;
        }
        const safeColor = sanitizeCssColor(parsed.color, localVars);
        if (safeColor) {
          colorTier = 3;
          bestColor = safeColor;
        }
      }
      const dataBg = sanitizeCssBackground(
        el.getAttribute("data-bg") ?? undefined,
        localVars,
      );
      if (dataBg) {
        bgTier = 3;
        bestBg = dataBg;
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

    if (!bestBg) continue;

    const bgLum = estimateBackgroundLuminance(bestBg);
    const isLight = bgLum !== null && bgLum > 0.42;
    const fallbackFg = isLight ? "#111418" : "#f3f4f6";
    const tagColor = isLight ? "#3b5bdb" : "#7f9cff";

    let finalColor = fallbackFg;
    if (bestColor) {
      const fgLum = parseColorLuminance(bestColor);
      if (
        bgLum === null ||
        fgLum === null ||
        contrastRatio(bgLum, fgLum) >= 3.0
      ) {
        finalColor = bestColor;
      }
    }

    out[entry.slideId] = {
      background: bestBg,
      color: finalColor,
      tagColor,
    };
  }

  return out;
}
