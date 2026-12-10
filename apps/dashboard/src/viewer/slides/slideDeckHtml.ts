import {
  type PresenterNotes,
  SLIDES_LIMITS,
  type SlidesManifest,
} from "@oa/shared";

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

type SlideDomContext =
  | {
      kind: "os-page";
      doc: Document;
      container: HTMLElement;
      nodes: HTMLElement[];
    }
  | {
      kind: "data-slide-id";
      doc: Document;
      container: HTMLElement;
      nodes: HTMLElement[];
    }
  | { kind: "unknown"; doc: Document };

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
  const marked = Array.from(
    doc.querySelectorAll<HTMLElement>("[data-slide-id]"),
  );
  if (marked.length > 0) {
    const parent = marked[0]?.parentElement;
    if (parent && marked.every((el) => el.parentElement === parent)) {
      return { kind: "data-slide-id", doc, container: parent, nodes: marked };
    }
  }
  const main = doc.querySelector<HTMLElement>("main");
  if (main) {
    const sections = Array.from(
      main.querySelectorAll<HTMLElement>(":scope > section"),
    );
    if (sections.length > 0) {
      return { kind: "data-slide-id", doc, container: main, nodes: sections };
    }
  }
  return { kind: "unknown", doc };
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
): HTMLElement {
  const page = doc.createElement("div");
  page.className = "os-page";
  page.dataset.idx = String(Math.max(0, slideNumber - 1));
  page.setAttribute("hidden", "");

  const main = doc.createElement("main");
  main.setAttribute("data-slide-id", slideId);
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

function buildNewSectionNode(
  doc: Document,
  slideId: string,
  title: string,
  body: string,
): HTMLElement {
  const section = doc.createElement("section");
  section.setAttribute("data-slide-id", slideId);
  const h1 = doc.createElement("h1");
  h1.textContent = title;
  const p = doc.createElement("p");
  p.textContent = body;
  section.append(h1, p);
  return section;
}

function updateClonedSlideId(node: HTMLElement, newId: string): void {
  if (node.hasAttribute("data-slide-id")) {
    node.setAttribute("data-slide-id", newId);
    return;
  }
  const inner = node.querySelector<HTMLElement>("[data-slide-id]");
  if (inner) {
    inner.setAttribute("data-slide-id", newId);
    return;
  }
  const child = node.firstElementChild;
  if (child instanceof HTMLElement) {
    child.setAttribute("data-slide-id", newId);
  } else {
    node.setAttribute("data-slide-id", newId);
  }
}

/** Insert a clean new slide into both `slides.json` and `deck.html`. */
export function addSlideToDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  opts?: { afterIndex?: number; title?: string; body?: string },
): SlideMutationResult | null {
  if (deck.slides.length >= SLIDES_LIMITS.slides) return null;
  const existingIds = new Set(deck.slides.map((s) => s.id));
  const nextNumber = deck.slides.length + 1;
  const slideId = uniqueSlideId(`slide-${nextNumber}`, existingIds);
  const title = opts?.title ?? `Slide ${nextNumber}`;
  const body = opts?.body ?? "Edit this slide or ask an agent to build it out.";
  const insertAt =
    opts?.afterIndex !== undefined &&
    opts.afterIndex >= 0 &&
    opts.afterIndex < deck.slides.length
      ? opts.afterIndex + 1
      : deck.slides.length;

  const nextSlides = [...deck.slides];
  nextSlides.splice(insertAt, 0, {
    id: slideId,
    title,
    text: body,
    alt: [],
  });

  const ctx = parseDeckDocument(html);
  if (ctx.kind === "os-page") {
    const node = buildNewOsPageNode(ctx.doc, slideId, title, body, nextNumber);
    const ref = ctx.nodes[insertAt] ?? null;
    ctx.container.insertBefore(node, ref);
    normalizeOsPages(ctx.doc, ctx.container);
  } else if (ctx.kind === "data-slide-id") {
    const node = buildNewSectionNode(ctx.doc, slideId, title, body);
    const ref = ctx.nodes[insertAt] ?? null;
    ctx.container.insertBefore(node, ref);
  }

  return {
    deck: { ...deck, slides: nextSlides },
    html: ctx.kind === "unknown" ? html : serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: insertAt,
    slideId,
  };
}

/** Duplicate the slide at `index` right after itself, keeping HTML, manifest, and speaker notes synced. */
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

  const ctx = parseDeckDocument(html);
  if (
    (ctx.kind === "os-page" || ctx.kind === "data-slide-id") &&
    index < ctx.nodes.length
  ) {
    const sourceNode = ctx.nodes[index];
    if (sourceNode) {
      const clone = sourceNode.cloneNode(true) as HTMLElement;
      updateClonedSlideId(clone, newId);
      const ref = ctx.nodes[insertAt] ?? null;
      ctx.container.insertBefore(clone, ref);
      if (ctx.kind === "os-page") normalizeOsPages(ctx.doc, ctx.container);
    }
  }

  return {
    deck: { ...deck, slides: nextSlides },
    html: ctx.kind === "unknown" ? html : serializeDeckDocument(ctx.doc, html),
    notes: nextNotes,
    selectedIndex: insertAt,
    slideId: newId,
  };
}

/** Reorder a slide from `fromIndex` to `toIndex` across both `slides.json` and `deck.html`. */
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

  const nextSlides = [...deck.slides];
  const [moved] = nextSlides.splice(fromIndex, 1);
  if (!moved) return null;
  nextSlides.splice(toIndex, 0, moved);

  const ctx = parseDeckDocument(html);
  if (
    (ctx.kind === "os-page" || ctx.kind === "data-slide-id") &&
    fromIndex < ctx.nodes.length &&
    toIndex < ctx.nodes.length
  ) {
    const movedNode = ctx.nodes[fromIndex];
    if (movedNode) {
      ctx.container.removeChild(movedNode);
      const remaining = Array.from(
        ctx.kind === "os-page"
          ? ctx.container.querySelectorAll<HTMLElement>(":scope > .os-page")
          : ctx.container.children,
      ).filter((el): el is HTMLElement => el instanceof HTMLElement);
      const ref = remaining[toIndex] ?? null;
      ctx.container.insertBefore(movedNode, ref);
      if (ctx.kind === "os-page") normalizeOsPages(ctx.doc, ctx.container);
    }
  }

  return {
    deck: { ...deck, slides: nextSlides },
    html: ctx.kind === "unknown" ? html : serializeDeckDocument(ctx.doc, html),
    notes: { ...notes },
    selectedIndex: toIndex,
    slideId: moved.id,
  };
}

/** Delete the slide at `index` (guarded when only 1 slide remains), pruning its speaker note. */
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

  const nextSlides = deck.slides.filter((_, i) => i !== index);
  const nextNotes: PresenterNotes = {};
  for (const [id, text] of Object.entries(notes)) {
    if (id !== removed.id && text.length > 0) {
      nextNotes[id] = text;
    }
  }

  const ctx = parseDeckDocument(html);
  if (
    (ctx.kind === "os-page" || ctx.kind === "data-slide-id") &&
    index < ctx.nodes.length
  ) {
    const targetNode = ctx.nodes[index];
    if (targetNode) {
      ctx.container.removeChild(targetNode);
      if (ctx.kind === "os-page") normalizeOsPages(ctx.doc, ctx.container);
    }
  }

  const nextIndex = Math.min(index, nextSlides.length - 1);
  const nextSlide = nextSlides[nextIndex];
  return {
    deck: { ...deck, slides: nextSlides },
    html: ctx.kind === "unknown" ? html : serializeDeckDocument(ctx.doc, html),
    notes: nextNotes,
    selectedIndex: nextIndex,
    slideId: nextSlide?.id ?? "",
  };
}
