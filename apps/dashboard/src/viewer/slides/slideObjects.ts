import {
  type PresenterNotes,
  SLIDE_EDIT_PROPS,
  SLIDE_EDIT_TEXT_PROBE,
  SLIDE_ELEMENT_ID_RE,
  SLIDE_INSERT_TEXT,
  type SlideEditDecl,
  type SlideEditTarget,
  type SlideInsertKind,
  type SlidesManifest,
  slideInsertStyle,
} from "@oa/shared";
import {
  type SlideCanvasMutationResult,
  syncSlideManifestText,
  uniqueRandomCanvasElementId,
} from "./slideCanvasHtml";
import { resolveSlideDeck, serializeDeckDocument } from "./slideDeckHtml";

/**
 * #5257: write one object's change into the deck's own HTML. Only that
 * element's inline style, or one added or removed element, ever changes: the
 * slide's stylesheets, layout, gradients and SVG stay exactly as published.
 */
export type SlideObjectChange =
  | {
      op: "style";
      target: SlideEditTarget;
      decls: readonly SlideEditDecl[];
      /** Given to an object that has no id yet, so it can be found again. */
      elId: string;
    }
  | {
      op: "insert";
      kind: SlideInsertKind;
      elId: string;
      deckSize: { w: number; h: number };
      decls: readonly SlideEditDecl[];
    }
  | { op: "delete"; target: SlideEditTarget };

const EL_ID = "data-oa-el-id";

export const newSlideObjectId = (
  prefix: string,
  used: ReadonlySet<string> = new Set(),
) => uniqueRandomCanvasElementId(prefix, used);

/** Splits an inline style on its top-level `;`, so a `url(data:…;…)` stays whole. */
function splitDecls(style: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < style.length; i++) {
    const c = style[i];
    if (c === "\\") i++;
    else if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) {
      out.push(style.slice(start, i));
      start = i + 1;
    }
  }
  out.push(style.slice(start));
  return out.map((d) => d.trim()).filter(Boolean);
}

/** The author's inline style with only the given properties replaced, as text. */
export function mergeInlineStyle(
  style: string,
  decls: readonly SlideEditDecl[],
): string {
  const names = new Set(decls.map((d) => d.prop));
  const kept = splitDecls(style).filter(
    (d) => !names.has(d.slice(0, d.indexOf(":")).trim().toLowerCase()),
  );
  for (const d of decls)
    kept.push(`${d.prop}: ${d.value}${d.important ? " !important" : ""}`);
  return kept.length > 0 ? `${kept.join("; ")};` : "";
}

/** The frame runs the page's own code: check every value again before it is written. */
const safeDecls = (decls: readonly SlideEditDecl[]) =>
  decls.every(
    (d) =>
      Object.hasOwn(SLIDE_EDIT_PROPS, d.prop) &&
      SLIDE_EDIT_PROPS[d.prop]?.test(d.value),
  );

const textStart = (el: Element) =>
  (el.textContent ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, SLIDE_EDIT_TEXT_PROBE);

/** The saved element the frame means, or null when the page's scripts made or changed it. */
function findTarget(page: Element, t: SlideEditTarget): Element | null {
  let el: Element | null;
  try {
    el = page.querySelector(`:scope > ${t.path}`);
  } catch {
    return null;
  }
  if (
    !el ||
    el.localName.toLowerCase() !== t.tag ||
    textStart(el) !== t.text ||
    (el.getAttribute(EL_ID) ?? null) !== t.elId
  )
    return null;
  return el;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** Applies a change, or returns null and leaves everything as it was. */
export function applySlideObjectChange(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  slideIndex: number,
  change: SlideObjectChange,
): SlideCanvasMutationResult | null {
  const slide = deck.slides[slideIndex];
  const resolved = resolveSlideDeck(deck, html);
  const page = slide && resolved?.nodeForSlide(slide.id, slideIndex);
  if (!slide || !resolved || !page) return null;
  if (change.op !== "delete" && !safeDecls(change.decls)) return null;
  const { doc } = resolved.ctx;
  let nextDeck = deck;
  let selectedElementId: string | null = null;

  if (change.op === "insert") {
    if (
      !SLIDE_ELEMENT_ID_RE.test(change.elId) ||
      doc.querySelector(`[${EL_ID}="${change.elId}"]`)
    )
      return null;
    const el = doc.createElement("div");
    el.setAttribute(EL_ID, change.elId);
    el.setAttribute(
      "style",
      mergeInlineStyle(
        slideInsertStyle(change.kind, change.deckSize)
          .map(([prop, value]) => `${prop}: ${value}`)
          .join("; "),
        change.decls,
      ),
    );
    if (change.kind === "text") el.textContent = SLIDE_INSERT_TEXT;
    page.append(el);
    selectedElementId = change.elId;
    if (change.kind === "text")
      nextDeck = syncSlideManifestText(
        deck,
        slideIndex,
        page,
        resolved.ctx.kind,
      );
  } else {
    const el = findTarget(page, change.target);
    if (!el) return null;
    if (change.op === "delete") {
      const text = norm(el.textContent ?? "");
      const alts = [el, ...Array.from(el.querySelectorAll("img"))]
        .map((n) => n.getAttribute("alt"))
        .filter((alt): alt is string => !!alt);
      el.remove();
      if (text)
        nextDeck = syncSlideManifestText(
          deck,
          slideIndex,
          page,
          resolved.ctx.kind,
          text === norm(slide.title),
        );
      if (alts.length > 0) {
        const slides = [...nextDeck.slides];
        const cur = slides[slideIndex];
        if (cur) {
          const left = [...cur.alt];
          for (const alt of alts) {
            const at = left.indexOf(alt);
            if (at >= 0) left.splice(at, 1);
          }
          slides[slideIndex] = { ...cur, alt: left };
          nextDeck = { ...nextDeck, slides };
        }
      }
    } else {
      if (change.decls.length === 0) return null;
      if (!change.target.elId) {
        if (!SLIDE_ELEMENT_ID_RE.test(change.elId)) return null;
        el.setAttribute(EL_ID, change.elId);
      }
      el.setAttribute(
        "style",
        mergeInlineStyle(el.getAttribute("style") ?? "", change.decls),
      );
      selectedElementId = change.target.elId ?? change.elId;
    }
  }

  return {
    deck: nextDeck,
    html: serializeDeckDocument(doc, html),
    notes: { ...notes },
    selectedIndex: slideIndex,
    slideId: slide.id,
    selectedElementId,
  };
}
