import type { SuggestionItem } from "@oa/doc-schema";
import {
  type CommentThread,
  type PresenterNotes,
  SLIDE_EDIT_LABEL_MAX,
  SLIDE_EDIT_TEXT_MAX,
  type SlideEdit,
  type SlidesManifest,
} from "@oa/shared";
import {
  deleteCanvasElementInDeck,
  normalizeCanvasColor,
  type ParsedSlideCanvas,
  resizeCanvasElementInDeck,
  type SlideCanvasElement,
  type SlideCanvasMutationResult,
  sanitizeCanvasText,
  setCanvasElementColorInDeck,
  updateCanvasElementTextInDeck,
} from "./slideCanvasHtml";

/**
 * A tracked Slides canvas edit proposed in Suggesting mode (#4232 Slice 3).
 * It lives on an open note thread whose anchor carries `slideEdit`, so it
 * shares permissions, replies and the Comments & Suggestions rail with Docs.
 */
export interface SlideSuggestion {
  suggestionId: string;
  threadId: string;
  /** The thread's root comment (the readable summary); shown as the card, not as a reply. */
  rootCommentId: string | null;
  authorId: string;
  authorName: string;
  authorKind: "user" | "agent";
  createdAt: string;
  slideId: string;
  elementId: string;
  edit: SlideEdit;
}

/** The rail card for a slide suggestion: a Docs `SuggestionItem` plus the slide context it names. */
export interface SlideRailSuggestion extends SuggestionItem {
  slide: {
    /** e.g. `Slide 2 · Title`. */
    context: string;
    op: SlideEdit["op"];
    /** Plain words for a non-text change, e.g. `Move and resize`. */
    change: string;
    rootCommentId: string | null;
  };
}

/** Author id a thread's root comment stands for: a member id, else a stable guest key. */
export function slideSuggestionAuthorId(t: CommentThread): string {
  const a = t.comments[0]?.author;
  if (!a) return "unknown";
  return a.id ?? `${a.kind}:${a.name}`;
}

/** Open note threads that carry a tracked slide edit, oldest first. */
export function slideSuggestionsFromThreads(
  threads: readonly CommentThread[],
): SlideSuggestion[] {
  const out: SlideSuggestion[] = [];
  for (const t of threads) {
    if (t.status !== "open" || t.anchor.kind !== "note") continue;
    const { suggestionId, slideId, elementId, slideEdit } = t.anchor as {
      suggestionId?: string;
      slideId?: string;
      elementId?: string;
      slideEdit?: SlideEdit;
    };
    if (!suggestionId || !slideId || !elementId || !slideEdit) continue;
    const root = t.comments[0];
    out.push({
      suggestionId,
      threadId: t.id,
      rootCommentId: root?.id ?? null,
      authorId: slideSuggestionAuthorId(t),
      authorName: root?.author.name ?? "Someone",
      authorKind: root?.author.kind === "agent" ? "agent" : "user",
      createdAt: root?.createdAt ?? t.createdAt,
      slideId,
      elementId,
      edit: slideEdit,
    });
  }
  out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return out;
}

const OP_CHANGE: Record<SlideEdit["op"], string> = {
  text: "Edit text",
  box: "Move and resize",
  color: "Change color",
  delete: "Delete element",
};

function clip(s: string, max = 120): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Maps a slide suggestion onto the shared rail card shape (`Slide N · Label: old new`). */
export function toSlideRailSuggestion(
  s: SlideSuggestion,
  slideNumber: number | null,
): SlideRailSuggestion {
  const where = slideNumber === null ? "Slide" : `Slide ${slideNumber}`;
  const label = s.edit.label.trim();
  const context = label ? `${where} · ${label}` : where;
  const deletedText =
    s.edit.op === "text" || s.edit.op === "delete" ? clip(s.edit.before) : "";
  const insertedText = s.edit.op === "text" ? clip(s.edit.after) : "";
  return {
    suggestionId: s.suggestionId,
    authorId: s.authorId,
    authorName: s.authorName,
    authorKind: s.authorKind,
    createdAt: s.createdAt,
    kind:
      s.edit.op === "text"
        ? deletedText
          ? insertedText
            ? "replace"
            : "delete"
          : "insert"
        : s.edit.op === "delete"
          ? "delete"
          : "replace",
    deletedText,
    insertedText,
    from: 0,
    to: 0,
    slide: {
      context,
      op: s.edit.op,
      change: OP_CHANGE[s.edit.op],
      rootCommentId: s.rootCommentId,
    },
  };
}

/** The readable root comment body an agent sees in list_comments. */
export function slideSuggestionBody(
  edit: SlideEdit,
  slideNumber: number,
): string {
  const where = `Slide ${slideNumber}${edit.label ? ` · ${edit.label}` : ""}`;
  switch (edit.op) {
    case "text":
      return clip(
        `Suggested edit on ${where}: replace "${clip(edit.before, 400)}" with "${clip(edit.after, 400)}"`,
        1900,
      );
    case "box":
      return `Suggested edit on ${where}: move and resize to x ${edit.after.x}%, y ${edit.after.y}%, ${edit.after.w}% × ${edit.after.h}%`;
    case "color":
      return `Suggested edit on ${where}: change color to ${edit.after}`;
    case "delete":
      return `Suggested edit on ${where}: delete this element`;
  }
}

function elementColor(el: SlideCanvasElement): string | null {
  return normalizeCanvasColor(
    el.kind === "shape" ? (el.fill ?? el.color) : el.color,
  );
}

function sameBox(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): boolean {
  const eps = 0.11;
  return (
    Math.abs(a.x - b.x) < eps &&
    Math.abs(a.y - b.y) < eps &&
    Math.abs(a.w - b.w) < eps &&
    Math.abs(a.h - b.h) < eps
  );
}

const roundTenth = (n: number) => Math.round(n * 10) / 10;

/**
 * Builds a tracked edit from what the canvas reports, against the real (not
 * previewed) element. Returns null when nothing would change.
 */
export function buildSlideEdit(
  el: SlideCanvasElement,
  change:
    | { op: "text"; text: string }
    | { op: "box"; box: { x: number; y: number; w: number; h: number } }
    | { op: "color"; color: string }
    | { op: "delete" },
): SlideEdit | null {
  const label = el.label.slice(0, SLIDE_EDIT_LABEL_MAX);
  switch (change.op) {
    case "text": {
      const after = sanitizeCanvasText(change.text, SLIDE_EDIT_TEXT_MAX);
      const before = el.text.slice(0, SLIDE_EDIT_TEXT_MAX);
      if (after === before) return null;
      return { op: "text", label, before, after };
    }
    case "box": {
      const before = {
        x: roundTenth(el.x),
        y: roundTenth(el.y),
        w: roundTenth(el.w),
        h: roundTenth(el.h),
      };
      const after = {
        x: roundTenth(change.box.x),
        y: roundTenth(change.box.y),
        w: roundTenth(change.box.w),
        h: roundTenth(change.box.h),
      };
      if (sameBox(before, after)) return null;
      return { op: "box", label, before, after };
    }
    case "color": {
      const after = normalizeCanvasColor(change.color);
      const before = elementColor(el);
      if (!after || after === before) return null;
      return { op: "color", label, before, after };
    }
    case "delete":
      return {
        op: "delete",
        label,
        before:
          el.kind === "graphic" ? "" : el.text.slice(0, SLIDE_EDIT_TEXT_MAX),
      };
  }
}

/** Index of a slide by its stable id, or -1. */
export function slideIndexOf(deck: SlidesManifest, slideId: string): number {
  return deck.slides.findIndex((s) => s.id === slideId);
}

export type ApplySlideEditResult =
  | { ok: true; result: SlideCanvasMutationResult }
  | { ok: false; reason: "missing" | "changed" | "unsupported" };

/**
 * Applies a tracked edit to the deck. A text edit applies only while the
 * element still reads what the suggestion replaced; other edits apply while
 * the element exists.
 */
export function applySlideEditToDeck(
  deck: SlidesManifest,
  html: string,
  notes: PresenterNotes,
  s: Pick<SlideSuggestion, "slideId" | "elementId" | "edit">,
  parse: (slideIndex: number) => ParsedSlideCanvas | null,
  opts?: { usedIds?: ReadonlySet<string> },
): ApplySlideEditResult {
  const idx = slideIndexOf(deck, s.slideId);
  if (idx < 0) return { ok: false, reason: "missing" };
  const canvas = parse(idx);
  if (!canvas) return { ok: false, reason: "unsupported" };
  const el = canvas.elements.find((e) => e.id === s.elementId);
  if (!el) return { ok: false, reason: "missing" };
  let result: SlideCanvasMutationResult | null = null;
  switch (s.edit.op) {
    case "text":
      if (el.text !== s.edit.before) return { ok: false, reason: "changed" };
      result = updateCanvasElementTextInDeck(
        deck,
        html,
        notes,
        idx,
        s.elementId,
        s.edit.after,
        opts,
      );
      break;
    case "box":
      result = resizeCanvasElementInDeck(
        deck,
        html,
        notes,
        idx,
        s.elementId,
        s.edit.after,
        opts,
      );
      break;
    case "color":
      result = setCanvasElementColorInDeck(
        deck,
        html,
        notes,
        idx,
        s.elementId,
        s.edit.after,
        opts,
      );
      break;
    case "delete":
      result = deleteCanvasElementInDeck(
        deck,
        html,
        notes,
        idx,
        s.elementId,
        opts,
      );
      break;
  }
  return result ? { ok: true, result } : { ok: false, reason: "unsupported" };
}

/**
 * The deck as Suggesting mode shows it: every pending suggestion applied in
 * order, skipping any that no longer apply (like Docs, where suggestions read
 * inline until accepted or rejected).
 */
export function previewDeckWithSuggestions(
  deck: SlidesManifest,
  html: string,
  suggestions: readonly SlideSuggestion[],
  parseWith: (
    deck: SlidesManifest,
    html: string,
    slideIndex: number,
  ) => ParsedSlideCanvas | null,
  opts?: { usedIds?: ReadonlySet<string> },
): { deck: SlidesManifest; html: string } {
  let cur = { deck, html };
  for (const s of suggestions) {
    const applied = applySlideEditToDeck(
      cur.deck,
      cur.html,
      {},
      s,
      (i) => parseWith(cur.deck, cur.html, i),
      opts,
    );
    if (applied.ok) {
      cur = { deck: applied.result.deck, html: applied.result.html };
    }
  }
  return cur;
}

/** A fresh suggestion id, safe for `SUGGESTION_ID_RE`. */
export function newSlideSuggestionId(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return `ss-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
