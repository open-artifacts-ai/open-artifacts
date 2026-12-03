import {
  ANCHOR_LIMITS,
  type CommentThread,
  type SelectionAnchor,
  type TextAnchor,
} from "@oa/shared";
import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import * as Y from "yjs";

export const COMMENT_ANCHORS_KEY = new PluginKey("oaCommentAnchors");

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function encodeRelPos(rel: Y.RelativePosition): string {
  return toBase64(Y.encodeRelativePosition(rel));
}

export function decodeRelPos(b64: string): Y.RelativePosition | null {
  const bytes = fromBase64(b64);
  if (!bytes) return null;
  try {
    return Y.decodeRelativePosition(bytes);
  } catch {
    return null;
  }
}

/**
 * Walk a ProseMirror node alongside its corresponding Y.XmlFragment / Y.XmlElement,
 * invoking `visit` for every Y.XmlText with its ProseMirror content start position.
 */
function walkYXmlTexts(
  pmNode: PMNode,
  yParent: Y.XmlFragment | Y.XmlElement,
  contentStart: number,
  visit: (
    yText: Y.XmlText,
    startPos: number,
    len: number,
  ) => boolean | undefined,
): boolean {
  const yChildren = yParent.toArray();
  if (pmNode.isTextblock) {
    const yText = yChildren.find((c): c is Y.XmlText => c instanceof Y.XmlText);
    if (yText) {
      if (visit(yText, contentStart, pmNode.content.size) === true) return true;
    }
    return false;
  }
  let pos = contentStart;
  let yi = 0;
  for (let i = 0; i < pmNode.childCount; i++) {
    const child = pmNode.child(i);
    // Find matching Y.XmlElement (skipping any stray Y.XmlText at block level).
    while (yi < yChildren.length && !(yChildren[yi] instanceof Y.XmlElement)) {
      yi++;
    }
    const yChild = yChildren[yi];
    if (yChild instanceof Y.XmlElement) {
      yi++;
      if (!child.isLeaf) {
        if (walkYXmlTexts(child, yChild, pos + 1, visit)) return true;
      }
    }
    pos += child.nodeSize;
  }
  return false;
}

/** Convert a ProseMirror position inside a textblock to a Yjs RelativePosition. */
export function pmPosToRelPos(
  doc: PMNode,
  fragment: Y.XmlFragment,
  pos: number,
): Y.RelativePosition | null {
  let found: Y.RelativePosition | null = null;
  walkYXmlTexts(doc, fragment, 0, (yText, startPos, len) => {
    if (pos >= startPos && pos <= startPos + len) {
      const offset = Math.max(0, Math.min(yText.length, pos - startPos));
      found = Y.createRelativePositionFromTypeIndex(yText, offset);
      return true;
    }
    return false;
  });
  return found;
}

/** Convert a Yjs RelativePosition back to a ProseMirror position, or null if gone. */
export function relPosToPmPos(
  doc: PMNode,
  ydoc: Y.Doc,
  fragment: Y.XmlFragment,
  rel: Y.RelativePosition,
): number | null {
  const abs = Y.createAbsolutePositionFromRelativePosition(rel, ydoc);
  if (!abs || !(abs.type instanceof Y.XmlText)) return null;
  let found: number | null = null;
  walkYXmlTexts(doc, fragment, 0, (yText, startPos, len) => {
    if (yText === abs.type) {
      found = startPos + Math.max(0, Math.min(len, abs.index));
      return true;
    }
    return false;
  });
  return found;
}

/**
 * Build a SelectionAnchor from a ProseMirror selection range: exact/prefix/suffix
 * plus Yjs RelativePosition pair (when inside the collaborative Y.XmlFragment).
 */
export function buildDocAnchor(
  doc: PMNode,
  ydoc: Y.Doc,
  from: number,
  to: number,
): SelectionAnchor | null {
  const a = Math.max(0, Math.min(from, to));
  const b = Math.min(doc.content.size, Math.max(from, to));
  if (a >= b) return null;
  const rawExact = doc.textBetween(a, b, "\n");
  if (!rawExact.trim()) return null;
  const exact = rawExact.slice(0, ANCHOR_LIMITS.exact);
  const preStart = Math.max(0, a - ANCHOR_LIMITS.context * 2);
  const sufEnd = Math.min(doc.content.size, b + ANCHOR_LIMITS.context * 2);
  const prefix = doc
    .textBetween(preStart, a, "\n")
    .slice(-ANCHOR_LIMITS.context);
  const suffix = doc
    .textBetween(b, sufEnd, "\n")
    .slice(0, ANCHOR_LIMITS.context);

  const fragment = ydoc.getXmlFragment("default");
  const relFrom = pmPosToRelPos(doc, fragment, a);
  const relTo = pmPosToRelPos(doc, fragment, b);
  const yjs =
    relFrom && relTo
      ? { from: encodeRelPos(relFrom), to: encodeRelPos(relTo) }
      : undefined;

  return {
    kind: "text",
    exact,
    prefix,
    suffix,
    ...(yjs ? { yjs } : {}),
  };
}

/**
 * Flatten ProseMirror text nodes with a character-index -> PM-pos table so quote
 * fallback can resolve exact/prefix/suffix anchors (including agent comments).
 */
function flattenDocText(doc: PMNode): { text: string; posAt: number[] } {
  let text = "";
  const posAt: number[] = [];
  let needSep = false;
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      if (needSep) {
        text += "\n";
        posAt.push(pos);
      }
      needSep = true;
      return true;
    }
    if (node.isText && node.text) {
      for (let i = 0; i < node.text.length; i++) {
        text += node.text[i];
        posAt.push(pos + i);
      }
    }
    return true;
  });
  return { text, posAt };
}

function findQuoteRange(
  doc: PMNode,
  anchor: Pick<TextAnchor, "exact" | "prefix" | "suffix">,
  flattened?: ReturnType<typeof flattenDocText>,
): { from: number; to: number } | null {
  if (!anchor.exact) return null;
  const { text, posAt } = flattened ?? flattenDocText(doc);
  let bestIdx = -1;
  let bestScore = -1;
  let searchFrom = 0;
  let matches = 0;
  while (searchFrom <= text.length - anchor.exact.length && matches++ < 64) {
    const idx = text.indexOf(anchor.exact, searchFrom);
    if (idx === -1) break;
    let score = 0;
    if (anchor.prefix) {
      const before = text.slice(Math.max(0, idx - anchor.prefix.length), idx);
      if (before === anchor.prefix) score += 2;
      else if (before.endsWith(anchor.prefix.slice(-16))) score += 1;
    }
    if (anchor.suffix) {
      const end = idx + anchor.exact.length;
      const after = text.slice(end, end + anchor.suffix.length);
      if (after === anchor.suffix) score += 2;
      else if (after.startsWith(anchor.suffix.slice(0, 16))) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
    searchFrom = idx + 1;
  }
  if (bestIdx === -1) return null;
  const endIdx = bestIdx + anchor.exact.length - 1;
  const from = posAt[bestIdx];
  const lastPos = posAt[endIdx];
  if (from === undefined || lastPos === undefined) return null;
  return { from, to: lastPos + 1 };
}

/**
 * Resolve a text anchor in the live ProseMirror doc:
 * 1. Yjs RelativePosition pair (survives concurrent edits seamlessly)
 * 2. Quote fallback via exact/prefix/suffix (handles agent comments & rewrites)
 */
export function resolveDocAnchor(
  doc: PMNode,
  ydoc: Y.Doc,
  anchor: Pick<TextAnchor, "exact" | "prefix" | "suffix" | "yjs">,
  flattened?: ReturnType<typeof flattenDocText>,
): { from: number; to: number } | null {
  if (anchor.yjs) {
    const relFrom = decodeRelPos(anchor.yjs.from);
    const relTo = decodeRelPos(anchor.yjs.to);
    if (relFrom && relTo) {
      const fragment = ydoc.getXmlFragment("default");
      const from = relPosToPmPos(doc, ydoc, fragment, relFrom);
      const to = relPosToPmPos(doc, ydoc, fragment, relTo);
      if (
        from !== null &&
        to !== null &&
        from < to &&
        from >= 0 &&
        to <= doc.content.size
      ) {
        return { from, to };
      }
    }
  }
  return findQuoteRange(doc, anchor, flattened);
}

export interface CommentAnchorsConfig {
  ydoc: Y.Doc;
  threads: readonly CommentThread[];
  selectedThreadId: string | null;
  draftAnchor: SelectionAnchor | null;
  onWork?: (work: {
    flattened: number;
    resolved: number;
    mapped: number;
  }) => void;
  onSelectThread?: (threadId: string, anchorEl: HTMLElement) => void;
}

/** Whether a thread contains an active (non-withdrawn, unanswered) ask. */
export function threadHasOpenAsk(t: CommentThread): boolean {
  return t.comments.some((c) => {
    const a = c.ask;
    return !!a && !a.withdrawn && !a.answer;
  });
}

function buildDecorations(
  doc: PMNode,
  cfg: CommentAnchorsConfig,
  mapped?: DecorationSet,
): DecorationSet {
  const decos: Decoration[] = [];
  let flattened: ReturnType<typeof flattenDocText> | undefined;
  let attempts = 0;
  const resolve = (anchor: TextAnchor) => {
    if (++attempts > 128) return null;
    flattened ??= flattenDocText(doc);
    return resolveDocAnchor(doc, cfg.ydoc, anchor, flattened);
  };
  const existing = new Map(mapped?.find().map((d) => [d.spec.threadId, d]));
  for (const t of cfg.threads) {
    if (t.status === "resolved" || t.anchor.kind !== "text") continue;
    const prior = existing.get(t.id);
    if (prior) {
      decos.push(prior);
      continue;
    }
    const range = resolve(t.anchor);
    if (!range) continue;
    const isSelected = t.id === cfg.selectedThreadId;
    const hasAsk = threadHasOpenAsk(t);
    const classes = ["oa-doc-anchor"];
    if (hasAsk) classes.push("oa-doc-anchor-ask");
    if (isSelected) classes.push("oa-doc-anchor-active");
    decos.push(
      Decoration.inline(
        range.from,
        range.to,
        {
          class: classes.join(" "),
          "data-thread-id": t.id,
          ...(hasAsk ? { "data-ask": "" } : {}),
          ...(isSelected ? { "data-selected": "" } : {}),
        },
        { threadId: t.id },
      ),
    );
  }
  if (cfg.draftAnchor) {
    const range = resolve(cfg.draftAnchor as TextAnchor);
    if (range) {
      decos.push(
        Decoration.inline(range.from, range.to, {
          class: "oa-doc-anchor oa-doc-anchor-draft",
        }),
      );
    }
  }
  cfg.onWork?.({
    flattened: flattened ? 1 : 0,
    resolved: attempts,
    mapped: existing.size,
  });
  return DecorationSet.create(doc, decos);
}

/**
 * ProseMirror extension that highlights anchored comments & asks inline in a
 * collaborative doc and opens/focuses the thread when clicked.
 */
export function commentAnchorsExtension(getConfig: () => CommentAnchorsConfig) {
  return Extension.create({
    name: "commentAnchors",
    addProseMirrorPlugins() {
      return [createCommentAnchorsPlugin(getConfig)];
    },
  });
}

export function createCommentAnchorsPlugin(
  getConfig: () => CommentAnchorsConfig,
) {
  return new Plugin({
    key: COMMENT_ANCHORS_KEY,
    state: {
      init(_, state) {
        return buildDecorations(state.doc, getConfig());
      },
      apply(tr, prev, _oldState, newState) {
        if (tr.getMeta(COMMENT_ANCHORS_KEY)) {
          return buildDecorations(newState.doc, getConfig());
        }
        if (tr.docChanged) {
          return buildDecorations(
            newState.doc,
            getConfig(),
            prev.map(tr.mapping, tr.doc),
          );
        }
        return prev;
      },
    },
    props: {
      decorations(state) {
        return COMMENT_ANCHORS_KEY.getState(state) as DecorationSet;
      },
      handleClick(_view, _pos, event) {
        const target = event.target as HTMLElement | null;
        const hit = target?.closest<HTMLElement>("[data-thread-id]");
        const threadId = hit?.dataset.threadId;
        if (hit && threadId) {
          getConfig().onSelectThread?.(threadId, hit);
          return false;
        }
        return false;
      },
    },
  });
}
