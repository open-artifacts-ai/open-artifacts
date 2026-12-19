import { resolvePosition } from "@oa/doc-schema";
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
  return resolvePosition(doc, ydoc, fragment, rel);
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
    rawExact === exact && b - a <= ANCHOR_LIMITS.exact * 2 && relFrom && relTo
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
function flattenDocText(doc: PMNode) {
  const pieces: string[] = [];
  const segments: { offset: number; pos: number }[] = [];
  let offset = 0;
  let first = true;
  doc.descendants((node, pos) => {
    const value = node.isTextblock ? (first ? "" : "\n") : node.text;
    if (node.isTextblock) first = false;
    if (value) {
      pieces.push(value);
      segments.push({ offset, pos });
      offset += value.length;
    }
  });
  return {
    text: pieces.join(""),
    posAt: (i: number) => {
      let lo = 0,
        hi = segments.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (segments[mid]!.offset <= i) lo = mid + 1;
        else hi = mid;
      }
      const seg = segments[lo - 1];
      return seg ? seg.pos + i - seg.offset : undefined;
    },
  };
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
  const from = posAt(bestIdx);
  const lastPos = posAt(endIdx);
  if (from === undefined || lastPos === undefined) return null;
  if (lastPos + 1 - from > ANCHOR_LIMITS.exact * 2) return null;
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
        to <= doc.content.size &&
        to - from <= ANCHOR_LIMITS.exact * 2 &&
        doc.textBetween(from, to, "\n") === anchor.exact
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
  onPositions?: (
    positions: { id: string; state: "exact" | "orphan"; top: number | null }[],
  ) => void;
  onWork?: (work: {
    flattened: number;
    resolved: number;
    mapped: number;
  }) => void;
  onSelectThread?: (threadId: string, anchorEl: HTMLElement) => void;
}

/** Whether a thread contains an active (non-withdrawn, unanswered) ask. */
export function isOpenAsk(c: CommentThread["comments"][number]) {
  const a = c.ask;
  return !!a && !a.withdrawn && !a.answer && !a.closed && !a.replacedBy;
}
export function threadHasOpenAsk(t: CommentThread) {
  return t.comments.some(isOpenAsk);
}

const ANCHORS_PER_CHUNK = 32;
const CONTINUE_ANCHORS = "continue";

type AnchorTarget = {
  id: string | null;
  anchor: Parameters<typeof resolveDocAnchor>[2];
  selected: boolean;
  ask: boolean;
};
interface AnchorState {
  decorations: DecorationSet;
  pending: AnchorTarget[];
  cursor: number;
  flattened?: ReturnType<typeof flattenDocText>;
}

function decorationFor(
  target: AnchorTarget,
  range: { from: number; to: number },
) {
  const classes = ["oa-doc-anchor"];
  if (target.id === null) classes.push("oa-doc-anchor-draft");
  if (target.ask) classes.push("oa-doc-anchor-ask");
  if (target.selected) classes.push("oa-doc-anchor-active");
  return Decoration.inline(
    range.from,
    range.to,
    {
      class: classes.join(" "),
      ...(target.id !== null ? { "data-thread-id": target.id } : {}),
      ...(target.ask ? { "data-ask": "" } : {}),
      ...(target.selected ? { "data-selected": "" } : {}),
    },
    { threadId: target.id, anchor: target.anchor, ask: target.ask },
  );
}

function withChips(decorations: Decoration[], cfg: CommentAnchorsConfig) {
  const result = [...decorations];
  for (const d of decorations) {
    if (!d.spec.ask) continue;
    result.push(
      Decoration.widget(
        d.from,
        () => {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = "Ask";
          button.className = "oa-doc-ask-chip";
          button.onclick = (e) => {
            e.stopPropagation();
            cfg.onSelectThread?.(d.spec.threadId, button);
          };
          return button;
        },
        { key: "ask-" + d.spec.threadId, side: -1 },
      ),
    );
  }
  return result;
}
function resolveChunk(
  doc: PMNode,
  cfg: CommentAnchorsConfig,
  state: AnchorState,
  mapped = 0,
): AnchorState {
  let flattened = state.flattened;
  let cursor = state.cursor;
  const added: Decoration[] = [];
  const end = Math.min(state.pending.length, cursor + ANCHORS_PER_CHUNK);
  for (; cursor < end; cursor++) {
    const target = state.pending[cursor]!;
    flattened ??= flattenDocText(doc);
    const range = resolveDocAnchor(doc, cfg.ydoc, target.anchor, flattened);
    if (range) added.push(decorationFor(target, range));
  }
  cfg.onWork?.({
    flattened: !state.flattened && flattened ? 1 : 0,
    resolved: end - state.cursor,
    mapped,
  });
  return {
    decorations: state.decorations.add(doc, withChips(added, cfg)),
    pending: state.pending,
    cursor,
    flattened,
  };
}

function sameAnchor(
  a: AnchorTarget["anchor"] | undefined,
  b: AnchorTarget["anchor"],
): boolean {
  return (
    !!a &&
    a.exact === b.exact &&
    a.prefix === b.prefix &&
    a.suffix === b.suffix &&
    a.yjs?.from === b.yjs?.from &&
    a.yjs?.to === b.yjs?.to
  );
}

function startResolution(
  doc: PMNode,
  cfg: CommentAnchorsConfig,
  mapped = DecorationSet.empty,
  flattened?: AnchorState["flattened"],
  defer = false,
): AnchorState {
  const targets: AnchorTarget[] = cfg.threads.flatMap((t) =>
    t.status === "resolved" || t.anchor.kind !== "text"
      ? []
      : [
          {
            id: t.id,
            anchor: t.anchor,
            selected: t.id === cfg.selectedThreadId,
            ask: threadHasOpenAsk(t),
          },
        ],
  );
  // Selection and draft feedback should never wait behind the rest of the list.
  targets.sort((a, b) => Number(b.selected) - Number(a.selected));
  if (cfg.draftAnchor)
    targets.unshift({
      id: null,
      anchor: cfg.draftAnchor,
      selected: false,
      ask: false,
    });
  const existing = new Map(
    mapped.find().map((d) => [d.spec.threadId as string | null, d]),
  );
  const kept: Decoration[] = [];
  const pending: AnchorTarget[] = [];
  for (const target of targets) {
    const prior = existing.get(target.id);
    if (
      prior &&
      prior.to - prior.from <= ANCHOR_LIMITS.exact * 2 &&
      doc.textBetween(prior.from, prior.to, "\n") === target.anchor.exact &&
      sameAnchor(prior.spec.anchor, target.anchor)
    )
      kept.push(decorationFor(target, prior));
    else pending.push(target);
  }
  if (defer) {
    cfg.onWork?.({ flattened: 0, resolved: 0, mapped: kept.length });
    return {
      decorations: DecorationSet.create(doc, withChips(kept, cfg)),
      pending,
      cursor: 0,
    };
  }
  return resolveChunk(
    doc,
    cfg,
    {
      decorations: DecorationSet.create(doc, withChips(kept, cfg)),
      pending,
      cursor: 0,
      flattened,
    },
    kept.length,
  );
}

/** Inline anchored comments, resolved in bounded chunks without dropping threads. */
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
  return new Plugin<AnchorState>({
    key: COMMENT_ANCHORS_KEY,
    state: {
      init(_, state) {
        return startResolution(state.doc, getConfig());
      },
      apply(tr, prev, _oldState, newState) {
        const meta = tr.getMeta(COMMENT_ANCHORS_KEY);
        if (tr.docChanged)
          return startResolution(
            newState.doc,
            getConfig(),
            prev.decorations.map(tr.mapping, tr.doc),
            undefined,
            true,
          );
        if (meta === CONTINUE_ANCHORS)
          return resolveChunk(newState.doc, getConfig(), prev);
        if (meta)
          return startResolution(
            newState.doc,
            getConfig(),
            prev.decorations,
            prev.flattened,
          );
        return prev;
      },
    },
    view(view) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let destroyed = false;
      let jumped: string | null = null;
      const report = (expected: AnchorState) => {
        const cfg = getConfig();
        const positions = new Map<string, number>();
        for (const d of expected.decorations.find())
          if (d.spec.threadId) positions.set(d.spec.threadId, d.from);
        cfg.onPositions?.(
          cfg.threads
            .filter((t) => t.anchor.kind === "text" && t.status === "open")
            .map((t) => ({
              id: t.id,
              state: positions.has(t.id) ? "exact" : "orphan",
              top: positions.get(t.id) ?? null,
            })),
        );
        const id = cfg.selectedThreadId;
        if (!id) {
          jumped = null;
          return;
        }
        if (jumped === id) return;
        const el = view.dom?.querySelector<HTMLElement>(
          ".oa-doc-anchor-active",
        );
        if (!el) return;
        jumped = id;
        const reduced = window.matchMedia?.(
          "(prefers-reduced-motion: reduce)",
        ).matches;
        el.scrollIntoView?.({
          behavior: reduced ? "instant" : "smooth",
          block: "center",
        });
        if (!reduced)
          el.animate?.(
            [
              { backgroundColor: "rgba(255,160,0,.6)" },
              { backgroundColor: "rgba(255,200,0,.35)" },
              { backgroundColor: "rgba(255,160,0,.6)" },
            ],
            1200,
          );
      };
      const schedule = () => {
        clearTimeout(timer);
        const expected = COMMENT_ANCHORS_KEY.getState(
          view.state,
        ) as AnchorState;
        if (destroyed) return;
        if (expected.cursor >= expected.pending.length) {
          if (getConfig().onPositions || getConfig().selectedThreadId)
            timer = setTimeout(() => report(expected), 0);
          return;
        }
        timer = setTimeout(
          () => {
            timer = undefined;
            if (
              !destroyed &&
              COMMENT_ANCHORS_KEY.getState(view.state) === expected
            )
              view.dispatch(
                view.state.tr.setMeta(COMMENT_ANCHORS_KEY, CONTINUE_ANCHORS),
              );
          },
          expected.cursor === 0 ? 150 : 0,
        );
      };
      schedule();
      return {
        update(_view, previous) {
          if (
            COMMENT_ANCHORS_KEY.getState(previous) !==
            COMMENT_ANCHORS_KEY.getState(view.state)
          )
            schedule();
        },
        destroy() {
          destroyed = true;
          clearTimeout(timer);
        },
      };
    },
    props: {
      decorations(state) {
        return (COMMENT_ANCHORS_KEY.getState(state) as AnchorState).decorations;
      },
      handleClick(_view, _pos, event) {
        const target = event.target as HTMLElement | null;
        const hit = target?.closest<HTMLElement>("[data-thread-id]");
        const ranges = (
          COMMENT_ANCHORS_KEY.getState(_view.state) as AnchorState
        )?.decorations
          .find(_pos, _pos)
          .filter((d) => d.spec.threadId && d.from <= _pos && d.to > _pos);
        const threadId =
          ranges?.sort((a, b) => a.to - a.from - (b.to - b.from))[0]?.spec
            .threadId ?? hit?.dataset.threadId;
        if (hit && threadId) getConfig().onSelectThread?.(threadId, hit);
        return false;
      },
    },
  });
}
