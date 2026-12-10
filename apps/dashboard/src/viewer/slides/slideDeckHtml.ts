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

  // If slide nodes carry explicit IDs, require a strict 1:1 bijection with slides.json.
  if (withIds.length !== ctx.nodes.length) return null;

  const nodeById = new Map<string, HTMLElement>();
  let hasDataSlideId = false;
  for (let i = 0; i < ctx.nodes.length; i += 1) {
    const info = extracted[i];
    const node = ctx.nodes[i];
    if (!info?.id || !node) return null;
    if (!manifestIdSet.has(info.id)) return null;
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
  slideId: string,
  title: string,
  body: string,
  idAttr: ExplicitIdAttr,
): HTMLElement {
  const section = doc.createElement("section");
  if (marker === "data-slide-id") {
    section.setAttribute("data-slide-id", slideId);
  } else if (marker === "data-slide") {
    section.setAttribute("data-slide", "");
    if (idAttr === "data-slide-id") {
      section.setAttribute("data-slide-id", slideId);
    } else if (idAttr === "id") {
      section.setAttribute("id", slideId);
    }
  } else {
    section.className = "slide";
    if (idAttr === "data-slide-id") {
      section.setAttribute("data-slide-id", slideId);
    } else if (idAttr === "id") {
      section.setAttribute("id", slideId);
    }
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
