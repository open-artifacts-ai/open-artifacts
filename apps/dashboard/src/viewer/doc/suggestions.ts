import {
  applyAcceptSuggestion,
  applyRejectSuggestion,
  DOC_IMAGE_NODE,
  extractSuggestions,
  isAllowedAuthorId,
  isAllowedAuthorName,
  isAllowedCreatedAt,
  isAllowedSuggestionId,
  isSuggestionMark,
  SMART_CHIP_NODE,
  SUGGESTION_DELETE_MARK,
  SUGGESTION_INSERT_MARK,
  type SuggestionAuthorKind,
  type SuggestionItem,
  suggestionAttrsOf,
  suggestionKey,
} from "@oa/doc-schema";
import { newId } from "@oa/shared";
import type { Editor } from "@tiptap/core";
import { Extension, Mark, mergeAttributes } from "@tiptap/core";
import { isChangeOrigin } from "@tiptap/extension-collaboration";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import {
  Mapping,
  RemoveMarkStep,
  ReplaceStep,
  type Step,
  type StepMap,
} from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";

export type DocMode = "editing" | "suggesting" | "viewing";

export interface SuggestionAuthor {
  authorId: string;
  authorName: string;
  authorKind: SuggestionAuthorKind;
}

export interface SuggestingRuntimeState {
  mode: DocMode;
  author: SuggestionAuthor;
}

export const SUGGESTION_TR_META = "oaSuggesting$";
const suggestingKey = new PluginKey("oaSuggestingMode");

function parseSuggestionMarkElement(
  el: HTMLElement,
): Record<string, unknown> | false {
  const suggestionId = el.getAttribute("data-suggestion-id");
  const authorId = el.getAttribute("data-author-id");
  if (!isAllowedSuggestionId(suggestionId) || !isAllowedAuthorId(authorId)) {
    return false;
  }
  const rawName = el.getAttribute("data-author-name") ?? "";
  const rawCreated = el.getAttribute("data-created-at") ?? "";
  return {
    suggestionId,
    authorId,
    authorName: isAllowedAuthorName(rawName) ? rawName : "",
    authorKind:
      el.getAttribute("data-author-kind") === "agent" ? "agent" : "user",
    createdAt: isAllowedCreatedAt(rawCreated) ? rawCreated : "",
  };
}

function suggestionAttributes() {
  return {
    suggestionId: {
      default: null,
      parseHTML: (el: HTMLElement) => {
        const parsed = parseSuggestionMarkElement(el);
        return parsed ? parsed.suggestionId : null;
      },
      renderHTML: (attrs: Record<string, unknown>) =>
        attrs.suggestionId
          ? { "data-suggestion-id": String(attrs.suggestionId) }
          : {},
    },
    authorId: {
      default: null,
      parseHTML: (el: HTMLElement) => {
        const parsed = parseSuggestionMarkElement(el);
        return parsed ? parsed.authorId : null;
      },
      renderHTML: (attrs: Record<string, unknown>) =>
        attrs.authorId ? { "data-author-id": String(attrs.authorId) } : {},
    },
    authorName: {
      default: "",
      parseHTML: (el: HTMLElement) => {
        const parsed = parseSuggestionMarkElement(el);
        return parsed ? parsed.authorName : "";
      },
      renderHTML: (attrs: Record<string, unknown>) =>
        attrs.authorName
          ? { "data-author-name": String(attrs.authorName) }
          : {},
    },
    authorKind: {
      default: "user",
      parseHTML: (el: HTMLElement) =>
        el.getAttribute("data-author-kind") === "agent" ? "agent" : "user",
      renderHTML: (attrs: Record<string, unknown>) => ({
        "data-author-kind": attrs.authorKind === "agent" ? "agent" : "user",
      }),
    },
    createdAt: {
      default: "",
      parseHTML: (el: HTMLElement) => {
        const parsed = parseSuggestionMarkElement(el);
        return parsed ? parsed.createdAt : "";
      },
      renderHTML: (attrs: Record<string, unknown>) =>
        attrs.createdAt ? { "data-created-at": String(attrs.createdAt) } : {},
    },
  };
}

export interface SuggestionMarkOptions {
  /** When false (flag OFF), neutralize inline suggestion styling & attributes. */
  renderStyled: boolean;
}

/** Inline green-underlined tracked insertion mark synced in Yjs (#4142). */
export const SuggestionInsert = Mark.create<SuggestionMarkOptions>({
  name: SUGGESTION_INSERT_MARK,
  inclusive: false,
  excludes: `${SUGGESTION_INSERT_MARK} ${SUGGESTION_DELETE_MARK}`,
  addOptions() {
    return { renderStyled: true };
  },
  addAttributes: suggestionAttributes,
  parseHTML() {
    if (!this.options.renderStyled) return [];
    return [
      {
        tag: "ins[data-suggestion-id]",
        getAttrs: (node) =>
          node instanceof HTMLElement
            ? parseSuggestionMarkElement(node)
            : false,
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    if (!this.options.renderStyled) {
      return ["span", {}, 0];
    }
    return ["ins", mergeAttributes({ class: "oa-sug-ins" }, HTMLAttributes), 0];
  },
});

/** Inline red/muted strikethrough tracked deletion mark synced in Yjs (#4142). */
export const SuggestionDelete = Mark.create<SuggestionMarkOptions>({
  name: SUGGESTION_DELETE_MARK,
  inclusive: false,
  excludes: `${SUGGESTION_DELETE_MARK} ${SUGGESTION_INSERT_MARK}`,
  addOptions() {
    return { renderStyled: true };
  },
  addAttributes: suggestionAttributes,
  parseHTML() {
    if (!this.options.renderStyled) return [];
    return [
      {
        tag: "del[data-suggestion-id]",
        getAttrs: (node) =>
          node instanceof HTMLElement
            ? parseSuggestionMarkElement(node)
            : false,
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    if (!this.options.renderStyled) {
      return ["span", {}, 0];
    }
    return ["del", mergeAttributes({ class: "oa-sug-del" }, HTMLAttributes), 0];
  },
});

/**
 * Look for an existing suggestion mark owned by `authorId` immediately adjacent
 * to `[from, to]` (or overlapping it) inside the same textblock so consecutive
 * keystrokes or delete+insert edits merge under a single `suggestionId`.
 */
function findReusableSuggestion(
  view: EditorView,
  from: number,
  to: number,
  authorId: string,
): { suggestionId: string; createdAt: string } | null {
  const { doc } = view.state;
  const checkPos = (pos: number) => {
    if (pos < 0 || pos >= doc.content.size) return null;
    const $p = doc.resolve(pos);
    const node = $p.nodeAfter;
    if (!node?.isText) return null;
    for (const m of node.marks) {
      const attrs = suggestionAttrsOf(m);
      if (attrs && attrs.authorId === authorId) {
        return {
          suggestionId: attrs.suggestionId,
          createdAt: attrs.createdAt || new Date().toISOString(),
        };
      }
    }
    return null;
  };

  // 1. Inside selection first.
  if (from < to) {
    let found: { suggestionId: string; createdAt: string } | null = null;
    doc.nodesBetween(from, to, (node) => {
      if (found || !node.isText) return !found;
      for (const m of node.marks) {
        const attrs = suggestionAttrsOf(m);
        if (attrs && attrs.authorId === authorId) {
          found = {
            suggestionId: attrs.suggestionId,
            createdAt: attrs.createdAt || new Date().toISOString(),
          };
          return false;
        }
      }
      return true;
    });
    if (found) return found;
  }

  // 2. Immediately before `from` (within the same textblock).
  const $from = doc.resolve(from);
  if ($from.parentOffset > 0) {
    const left = checkPos(from - 1);
    if (left) return left;
  }

  // 3. Immediately after `to` (within the same textblock).
  const $to = doc.resolve(to);
  if ($to.parentOffset < $to.parent.content.size) {
    const right = checkPos(to);
    if (right) return right;
  }

  return null;
}

/**
 * Mark selected committed prose as `suggestionDelete`, remove own pending
 * `suggestionInsert` slices, and optionally insert `insertText` marked as
 * `suggestionInsert` — all in ONE atomic transaction under one `suggestionId`.
 */
function applySuggestReplace(
  view: EditorView,
  from: number,
  to: number,
  insertText: string,
  author: SuggestionAuthor,
  collapseTo?: "start" | "end",
): boolean {
  const { state } = view;
  const { schema, doc } = state;
  const insType = schema.marks[SUGGESTION_INSERT_MARK];
  const delType = schema.marks[SUGGESTION_DELETE_MARK];
  if (!insType || !delType) return false;

  // Code blocks carry no marks (`marks: ""`): refuse tracked edits inside them
  // rather than writing untracked text or failing server Commenter ACL.
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  if ($from.parent.type.spec.code || $to.parent.type.spec.code) return true;

  const reused = findReusableSuggestion(view, from, to, author.authorId);
  const attrs = {
    suggestionId: reused?.suggestionId ?? newId(),
    authorId: author.authorId,
    authorName: author.authorName,
    authorKind: author.authorKind,
    createdAt: reused?.createdAt ?? new Date().toISOString(),
  };
  const insMark = insType.create(attrs);
  const delMark = delType.create(attrs);

  const tr = state.tr.setMeta(SUGGESTION_TR_META, true);

  if (from < to) {
    const slices: {
      from: number;
      to: number;
      action:
        | "delete"
        | "markDelete"
        | "markChipDelete"
        | "markImageDelete"
        | "skip";
      chipAttrs?: Record<string, unknown>;
    }[] = [];
    doc.nodesBetween(from, to, (node, pos) => {
      if (node.type.name === DOC_IMAGE_NODE) {
        // An image is only marked when the range covers all of it.
        if (pos < from || pos + node.nodeSize > to) return false;
        const st = node.attrs.suggestionType;
        if (st === "insert" && node.attrs.authorId === author.authorId) {
          slices.push({ from: pos, to: pos + node.nodeSize, action: "delete" });
        } else if (st) {
          slices.push({ from: pos, to: pos + node.nodeSize, action: "skip" });
        } else {
          slices.push({
            from: pos,
            to: pos + node.nodeSize,
            action: "markImageDelete",
            chipAttrs: { ...node.attrs, suggestionType: "delete", ...attrs },
          });
        }
        return false;
      }
      if (node.type.name === SMART_CHIP_NODE) {
        const sFrom = Math.max(from, pos);
        const sTo = Math.min(to, pos + node.nodeSize);
        if (sFrom >= sTo) return true;
        const st = node.attrs.suggestionType;
        if (st === "insert" && node.attrs.authorId === author.authorId) {
          slices.push({ from: sFrom, to: sTo, action: "delete" });
        } else if (st === "insert" || st === "delete") {
          slices.push({ from: sFrom, to: sTo, action: "skip" });
        } else {
          slices.push({
            from: sFrom,
            to: sTo,
            action: "markChipDelete",
            chipAttrs: { ...node.attrs, suggestionType: "delete", ...attrs },
          });
        }
        return true;
      }
      if (!node.isText) return true;
      const sFrom = Math.max(from, pos);
      const sTo = Math.min(to, pos + node.nodeSize);
      if (sFrom >= sTo) return true;
      const ownIns = node.marks.find(
        (m) => m.type === insType && m.attrs.authorId === author.authorId,
      );
      if (ownIns) {
        slices.push({ from: sFrom, to: sTo, action: "delete" });
      } else if (node.marks.some(isSuggestionMark)) {
        // Leave existing deletions or other authors' suggestions untouched.
        slices.push({ from: sFrom, to: sTo, action: "skip" });
      } else {
        slices.push({ from: sFrom, to: sTo, action: "markDelete" });
      }
      return true;
    });

    // Apply in reverse order so deletes never shift earlier slice positions.
    for (let i = slices.length - 1; i >= 0; i--) {
      const s = slices[i];
      if (!s || s.action === "skip") continue;
      if (s.action === "delete") tr.delete(s.from, s.to);
      else if (
        (s.action === "markChipDelete" || s.action === "markImageDelete") &&
        s.chipAttrs
      )
        tr.setNodeMarkup(s.from, undefined, s.chipAttrs);
      else tr.addMark(s.from, s.to, delMark);
    }
  }

  if (insertText.length > 0) {
    const insertAt = tr.mapping.map(to);
    const $at = tr.doc.resolve(insertAt);
    // Carry forward non-suggestion marks (e.g., bold/italic) at the caret.
    const inherited = ($at.marks() ?? []).filter((m) => !isSuggestionMark(m));
    const textNode = schema.text(insertText, [...inherited, insMark]);
    tr.insert(insertAt, textNode);
    tr.setSelection(TextSelection.create(tr.doc, insertAt + textNode.nodeSize));
  } else if (collapseTo) {
    const target =
      collapseTo === "start" ? tr.mapping.map(from, -1) : tr.mapping.map(to);
    tr.setSelection(TextSelection.create(tr.doc, target));
  }

  if (tr.docChanged || tr.selectionSet) {
    view.dispatch(tr.scrollIntoView());
  }
  return true;
}

function authorAttrs(author: SuggestionAuthor, suggestionId: string) {
  return {
    suggestionId,
    authorId: author.authorId,
    authorName: author.authorName,
    authorKind: author.authorKind,
    createdAt: new Date().toISOString(),
  };
}

/** A caption as the schema holds it: trimmed to null when empty. */
function captionValue(value: string | null | undefined): string | null {
  const v = (value ?? "").trim();
  return v ? v : null;
}

/**
 * Suggest an image insert (#4400 S3): a tracked docImage block after the
 * selection's top-level block. The image is already uploaded (`imageId`), so
 * the node never exists in the doc untracked.
 */
export function suggestInsertImage(
  view: EditorView,
  image: { imageId: string; src: string },
  author: SuggestionAuthor,
): boolean {
  const { state } = view;
  const type = state.schema.nodes[DOC_IMAGE_NODE];
  if (!type) return false;
  const { selection, doc } = state;
  const at = selection.$to.depth > 0 ? selection.$to.after(1) : selection.to;
  const node = type.create({
    imageId: image.imageId,
    src: image.src,
    suggestionType: "insert",
    ...authorAttrs(author, newId()),
  });
  const tr = state.tr
    .setMeta(SUGGESTION_TR_META, true)
    .insert(Math.min(at, doc.content.size), node);
  view.dispatch(tr.scrollIntoView());
  return true;
}

/**
 * Suggest deleting the image at `pos`: your own pending insert is withdrawn,
 * an image with another pending suggestion is left alone.
 */
export function suggestDeleteImage(
  view: EditorView,
  pos: number,
  author: SuggestionAuthor,
): boolean {
  const { state } = view;
  const node = state.doc.nodeAt(pos);
  if (!node || node.type.name !== DOC_IMAGE_NODE) return false;
  const st = node.attrs.suggestionType;
  const tr = state.tr.setMeta(SUGGESTION_TR_META, true);
  if (st === "insert" && node.attrs.authorId === author.authorId) {
    tr.delete(pos, pos + node.nodeSize);
  } else if (st) {
    return false;
  } else {
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      suggestionType: "delete",
      pendingCaption: null,
      ...authorAttrs(author, newId()),
    });
  }
  view.dispatch(tr);
  return true;
}

/**
 * Suggest a caption for the image at `pos`. On your own pending insert the
 * caption is just part of the proposed image; on your own pending caption
 * suggestion it replaces the proposal (or withdraws it when it matches the
 * caption again); another suggestion on the image blocks it.
 */
export function suggestImageCaption(
  view: EditorView,
  pos: number,
  caption: string,
  author: SuggestionAuthor,
): boolean {
  const { state } = view;
  const node = state.doc.nodeAt(pos);
  if (!node || node.type.name !== DOC_IMAGE_NODE) return false;
  const next = captionValue(caption);
  const st = node.attrs.suggestionType;
  const own = node.attrs.authorId === author.authorId;
  const tr = state.tr.setMeta(SUGGESTION_TR_META, true);
  const currentCaption = captionValue(
    (typeof node.attrs.caption === "string" && node.attrs.caption) ||
      (typeof node.attrs.alt === "string" ? node.attrs.alt : null),
  );
  if (st === "insert" && own) {
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      caption: next,
      alt: next,
    });
  } else if (st && !(st === "caption" && own)) {
    return false;
  } else if (next === currentCaption) {
    if (!st) return false;
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      suggestionType: null,
      suggestionId: null,
      authorId: null,
      authorName: "",
      authorKind: "user",
      createdAt: "",
      pendingCaption: null,
    });
  } else {
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      suggestionType: "caption",
      pendingCaption: next ?? "",
      ...(st === "caption"
        ? {
            suggestionId: node.attrs.suggestionId,
            authorId: node.attrs.authorId,
            authorName: node.attrs.authorName,
            authorKind: node.attrs.authorKind,
            createdAt: node.attrs.createdAt,
          }
        : authorAttrs(author, newId())),
    });
  }
  view.dispatch(tr);
  return true;
}

function applySuggestDelete(
  view: EditorView,
  direction: "backward" | "forward",
  author: SuggestionAuthor,
): boolean {
  const { state } = view;
  const { selection, doc, schema } = state;
  const { from, to } = selection;

  if (from < to) {
    return applySuggestReplace(
      view,
      from,
      to,
      "",
      author,
      direction === "backward" ? "start" : "end",
    );
  }

  const $pos = selection.$from;
  if ($pos.parent.type.spec.code) return true;

  const insType = schema.marks[SUGGESTION_INSERT_MARK];
  const delType = schema.marks[SUGGESTION_DELETE_MARK];
  if (!insType || !delType) return false;

  if (direction === "backward") {
    if ($pos.parentOffset === 0) return true;
    const charFrom = from - 1;
    const charTo = from;
    const $char = doc.resolve(charFrom);
    const node = $char.nodeAfter;
    if (node?.type.name === SMART_CHIP_NODE) {
      if (
        node.attrs.suggestionType === "insert" &&
        node.attrs.authorId === author.authorId
      ) {
        const tr = state.tr
          .setMeta(SUGGESTION_TR_META, true)
          .delete(charFrom, charTo);
        tr.setSelection(TextSelection.create(tr.doc, charFrom));
        view.dispatch(tr.scrollIntoView());
        return true;
      }
      if (node.attrs.suggestionType) {
        view.dispatch(
          state.tr
            .setSelection(TextSelection.create(doc, charFrom))
            .scrollIntoView(),
        );
        return true;
      }
      const reused = findReusableSuggestion(
        view,
        charFrom,
        charTo,
        author.authorId,
      );
      const tr = state.tr
        .setMeta(SUGGESTION_TR_META, true)
        .setNodeMarkup(charFrom, undefined, {
          ...node.attrs,
          suggestionType: "delete",
          suggestionId: reused?.suggestionId ?? newId(),
          authorId: author.authorId,
          authorName: author.authorName,
          authorKind: author.authorKind,
          createdAt: reused?.createdAt ?? new Date().toISOString(),
        });
      tr.setSelection(TextSelection.create(tr.doc, charFrom));
      view.dispatch(tr.scrollIntoView());
      return true;
    }
    if (!node?.isText) {
      view.dispatch(
        state.tr
          .setSelection(TextSelection.create(doc, charFrom))
          .scrollIntoView(),
      );
      return true;
    }
    const ownIns = node.marks.find(
      (m) => m.type === insType && m.attrs.authorId === author.authorId,
    );
    if (ownIns) {
      const tr = state.tr
        .setMeta(SUGGESTION_TR_META, true)
        .delete(charFrom, charTo);
      tr.setSelection(TextSelection.create(tr.doc, charFrom));
      view.dispatch(tr.scrollIntoView());
      return true;
    }
    if (node.marks.some(isSuggestionMark)) {
      // Skip past already-marked deletions or other authors' suggestions.
      view.dispatch(
        state.tr
          .setSelection(TextSelection.create(doc, charFrom))
          .scrollIntoView(),
      );
      return true;
    }
    const reused = findReusableSuggestion(
      view,
      charFrom,
      charTo,
      author.authorId,
    );
    const delMark = delType.create({
      suggestionId: reused?.suggestionId ?? newId(),
      authorId: author.authorId,
      authorName: author.authorName,
      authorKind: author.authorKind,
      createdAt: reused?.createdAt ?? new Date().toISOString(),
    });
    const tr = state.tr
      .setMeta(SUGGESTION_TR_META, true)
      .addMark(charFrom, charTo, delMark);
    tr.setSelection(TextSelection.create(tr.doc, charFrom));
    view.dispatch(tr.scrollIntoView());
    return true;
  }

  // Forward delete.
  if ($pos.parentOffset >= $pos.parent.content.size) return true;
  const charFrom = from;
  const charTo = from + 1;
  const node = $pos.nodeAfter;
  if (node?.type.name === SMART_CHIP_NODE) {
    if (
      node.attrs.suggestionType === "insert" &&
      node.attrs.authorId === author.authorId
    ) {
      const tr = state.tr
        .setMeta(SUGGESTION_TR_META, true)
        .delete(charFrom, charTo);
      tr.setSelection(TextSelection.create(tr.doc, charFrom));
      view.dispatch(tr.scrollIntoView());
      return true;
    }
    if (node.attrs.suggestionType) {
      view.dispatch(
        state.tr
          .setSelection(TextSelection.create(doc, charTo))
          .scrollIntoView(),
      );
      return true;
    }
    const reused = findReusableSuggestion(
      view,
      charFrom,
      charTo,
      author.authorId,
    );
    const tr = state.tr
      .setMeta(SUGGESTION_TR_META, true)
      .setNodeMarkup(charFrom, undefined, {
        ...node.attrs,
        suggestionType: "delete",
        suggestionId: reused?.suggestionId ?? newId(),
        authorId: author.authorId,
        authorName: author.authorName,
        authorKind: author.authorKind,
        createdAt: reused?.createdAt ?? new Date().toISOString(),
      });
    tr.setSelection(TextSelection.create(tr.doc, charTo));
    view.dispatch(tr.scrollIntoView());
    return true;
  }
  if (!node?.isText) {
    view.dispatch(
      state.tr.setSelection(TextSelection.create(doc, charTo)).scrollIntoView(),
    );
    return true;
  }
  const ownIns = node.marks.find(
    (m) => m.type === insType && m.attrs.authorId === author.authorId,
  );
  if (ownIns) {
    const tr = state.tr
      .setMeta(SUGGESTION_TR_META, true)
      .delete(charFrom, charTo);
    tr.setSelection(TextSelection.create(tr.doc, charFrom));
    view.dispatch(tr.scrollIntoView());
    return true;
  }
  if (node.marks.some(isSuggestionMark)) {
    view.dispatch(
      state.tr.setSelection(TextSelection.create(doc, charTo)).scrollIntoView(),
    );
    return true;
  }
  const reused = findReusableSuggestion(
    view,
    charFrom,
    charTo,
    author.authorId,
  );
  const delMark = delType.create({
    suggestionId: reused?.suggestionId ?? newId(),
    authorId: author.authorId,
    authorName: author.authorName,
    authorKind: author.authorKind,
    createdAt: reused?.createdAt ?? new Date().toISOString(),
  });
  const tr = state.tr
    .setMeta(SUGGESTION_TR_META, true)
    .addMark(charFrom, charTo, delMark);
  tr.setSelection(TextSelection.create(tr.doc, charTo));
  view.dispatch(tr.scrollIntoView());
  return true;
}

/**
 * Tiptap extension that intercepts editing input while in `suggesting` mode and
 * turns insertions/deletions into tracked Yjs `suggestionInsert`/`suggestionDelete`
 * marks without mutating committed prose.
 */
export function createSuggestingExtension(
  getState: () => SuggestingRuntimeState,
) {
  return Extension.create({
    name: "suggestingMode",
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: suggestingKey,
          filterTransaction(tr) {
            if (!tr.docChanged) return true;
            if (getState().mode !== "suggesting") return true;
            // Allow remote Yjs sync (and Yjs UndoManager) and our own suggesting ops.
            if (
              isChangeOrigin(tr) ||
              tr.getMeta("y-sync$") ||
              tr.getMeta(SUGGESTION_TR_META)
            ) {
              return true;
            }
            return false;
          },
          props: {
            handleTextInput(view, from, to, text) {
              const st = getState();
              if (st.mode !== "suggesting") return false;
              return applySuggestReplace(view, from, to, text, st.author);
            },
            handlePaste(view, event) {
              const st = getState();
              if (st.mode !== "suggesting") return false;
              const raw = event.clipboardData?.getData("text/plain") ?? "";
              const text = raw.replace(/\r\n?|\n/g, " ");
              if (!text) return true;
              const { from, to } = view.state.selection;
              return applySuggestReplace(view, from, to, text, st.author);
            },
            handleDrop() {
              return getState().mode === "suggesting";
            },
            handleKeyDown(view, event) {
              const st = getState();
              if (st.mode !== "suggesting") return false;
              if (event.ctrlKey || event.metaKey || event.altKey) return false;
              if (event.key === "Backspace") {
                event.preventDefault();
                return applySuggestDelete(view, "backward", st.author);
              }
              if (event.key === "Delete") {
                event.preventDefault();
                return applySuggestDelete(view, "forward", st.author);
              }
              if (event.key === "Enter") {
                event.preventDefault();
                return true;
              }
              return false;
            },
          },
        }),
      ];
    },
  });
}

interface YUndoManagerLike {
  stopCapturing?: () => void;
  undoStack?: unknown[];
}

function getUndoManager(editor: Editor): YUndoManagerLike | null {
  for (const plugin of editor.state.plugins) {
    const st = plugin.getState(editor.state) as
      | { undoManager?: YUndoManagerLike }
      | undefined;
    if (st?.undoManager) return st.undoManager;
  }
  return null;
}

function stopUndoCapturing(editor: Editor): void {
  const um = getUndoManager(editor);
  if (typeof um?.stopCapturing === "function") um.stopCapturing();
}

type UndoTarget =
  | { kind: "range"; from: number; to: number; expectedText: string }
  | { kind: "point"; pos: number };

interface ResolutionUndoRecord {
  stackItem: unknown | null;
  /** Original forward step maps and their inverted steps, in reverse order. */
  entries: { forwardMap: StepMap; inverseStep: Step }[];
  /** Accumulated mapping of all transactions applied AFTER this resolution. */
  afterMapping: Mapping;
  /** Post-resolution affected spans/points tracked across subsequent edits. */
  targets: UndoTarget[];
  /** Set true if any subsequent transaction edited inside an affected span. */
  tainted: boolean;
}

type TrackedTx = { docChanged: boolean; mapping: Mapping };

function applyTxToUndoRecord(rec: ResolutionUndoRecord, tx: TrackedTx): void {
  if (!tx.docChanged) return;
  for (const stepMap of tx.mapping.maps) {
    if (!rec.tainted) {
      for (const target of rec.targets) {
        stepMap.forEach((oldStart, oldEnd) => {
          if (target.kind === "range") {
            // Inserting strictly inside the resolved span or deleting/replacing
            // any part of it makes rebased Undo unsafe (would mark or delete later edits).
            const insideInsert =
              oldStart === oldEnd &&
              oldStart > target.from &&
              oldStart < target.to;
            const overlaps =
              oldStart < oldEnd && oldStart < target.to && oldEnd > target.from;
            if (insideInsert || overlaps) rec.tainted = true;
          } else if (oldStart < target.pos && oldEnd > target.pos) {
            rec.tainted = true;
          }
        });
      }
    }
    for (const target of rec.targets) {
      if (target.kind === "range") {
        const fromRes = stepMap.mapResult(target.from, 1);
        const toRes = stepMap.mapResult(target.to, -1);
        if (fromRes.deleted || toRes.deleted || fromRes.pos >= toRes.pos) {
          rec.tainted = true;
        }
        target.from = fromRes.pos;
        target.to = toRes.pos;
      } else {
        const posRes = stepMap.mapResult(target.pos, -1);
        if (posRes.deleted) rec.tainted = true;
        target.pos = posRes.pos;
      }
    }
  }
  rec.afterMapping.appendMapping(tx.mapping);
}

const resolutionUndoStore = new WeakMap<
  Editor,
  {
    records: Map<string, ResolutionUndoRecord>;
    attached: boolean;
    dispatchingTr: unknown | null;
    dispatchAppended: readonly TrackedTx[];
  }
>();

function undoSlotFor(editor: Editor) {
  let slot = resolutionUndoStore.get(editor);
  if (!slot) {
    slot = {
      records: new Map(),
      attached: false,
      dispatchingTr: null,
      dispatchAppended: [],
    };
    resolutionUndoStore.set(editor, slot);
  }
  if (!slot.attached) {
    slot.attached = true;
    const currentSlot = slot;
    const records = currentSlot.records;
    const onTx = ({
      transaction,
      appendedTransactions = [],
    }: {
      transaction: TrackedTx;
      appendedTransactions?: readonly TrackedTx[];
    }) => {
      if (transaction === currentSlot.dispatchingTr) {
        currentSlot.dispatchAppended = appendedTransactions;
      }
      if (records.size === 0) return;
      const allTxs: readonly TrackedTx[] = [
        transaction,
        ...appendedTransactions,
      ];
      for (const tx of allTxs) {
        if (!tx.docChanged) continue;
        for (const rec of records.values()) {
          applyTxToUndoRecord(rec, tx);
        }
      }
    };
    editor.on("transaction", onTx);
    editor.on("destroy", () => {
      records.clear();
      editor.off("transaction", onTx);
    });
  }
  return slot;
}

function undoRecordsFor(editor: Editor): Map<string, ResolutionUndoRecord> {
  return undoSlotFor(editor).records;
}

function recordAndDispatchResolution(
  editor: Editor,
  key: string,
  tr: ReturnType<Editor["state"]["tr"]["setMeta"]>,
): void {
  const entries: { forwardMap: StepMap; inverseStep: Step }[] = [];
  const targets: UndoTarget[] = [];
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i];
    if (!step) continue;
    const tailMap = tr.mapping.slice(i + 1);
    if (step instanceof RemoveMarkStep) {
      const from = tailMap.map(step.from, 1);
      const to = tailMap.map(step.to, -1);
      if (from < to) {
        targets.push({
          kind: "range",
          from,
          to,
          expectedText: tr.doc.textBetween(from, to, "\0", "\0"),
        });
      }
    } else if (step instanceof ReplaceStep) {
      targets.push({
        kind: "point",
        pos: tailMap.map(step.from, -1),
      });
    }
  }
  for (let i = tr.steps.length - 1; i >= 0; i--) {
    const step = tr.steps[i];
    const docBefore = tr.docs[i];
    if (step && docBefore) {
      entries.push({
        forwardMap: step.getMap(),
        inverseStep: step.invert(docBefore),
      });
    }
  }
  const slot = undoSlotFor(editor);
  const records = slot.records;
  stopUndoCapturing(editor);
  slot.dispatchingTr = tr;
  slot.dispatchAppended = [];
  try {
    editor.view.dispatch(tr);
  } finally {
    slot.dispatchingTr = null;
  }
  stopUndoCapturing(editor);
  const stack = getUndoManager(editor)?.undoStack;
  const stackItem =
    Array.isArray(stack) && stack.length > 0 ? stack[stack.length - 1] : null;
  const rec: ResolutionUndoRecord = {
    stackItem,
    entries,
    afterMapping: new Mapping(),
    targets,
    tainted: false,
  };
  for (const appended of slot.dispatchAppended) {
    applyTxToUndoRecord(rec, appended);
  }
  slot.dispatchAppended = [];
  records.set(key, rec);
}

/** Accept a suggestion in ONE atomic ProseMirror/Yjs transaction. */
export function acceptSuggestion(
  editor: Editor,
  suggestionId: string,
  authorId?: string,
): boolean {
  const tr = editor.state.tr.setMeta(SUGGESTION_TR_META, true);
  if (!applyAcceptSuggestion(tr, suggestionId, editor.schema, authorId))
    return false;
  recordAndDispatchResolution(
    editor,
    suggestionKey(suggestionId, authorId ?? ""),
    tr,
  );
  return true;
}

/** Reject (or withdraw) a suggestion in ONE atomic ProseMirror/Yjs transaction. */
export function rejectSuggestion(
  editor: Editor,
  suggestionId: string,
  authorId?: string,
): boolean {
  const tr = editor.state.tr.setMeta(SUGGESTION_TR_META, true);
  if (!applyRejectSuggestion(tr, suggestionId, editor.schema, authorId))
    return false;
  recordAndDispatchResolution(
    editor,
    suggestionKey(suggestionId, authorId ?? ""),
    tr,
  );
  return true;
}

/**
 * Undo a prior Accept or Reject on a resolved session card (#4142):
 * - When that resolution is still the top atomic item on Yjs UndoManager,
 *   reverts it directly via `editor.commands.undo()`.
 * - Otherwise rebases the resolution's inverted steps through subsequent
 *   transactions and applies them in ONE atomic ProseMirror/Yjs transaction.
 */
export function undoSuggestionResolution(
  editor: Editor,
  suggestionId: string,
  authorId?: string,
): boolean {
  const records = undoRecordsFor(editor);
  const key = suggestionKey(suggestionId, authorId ?? "");
  const rec = records.get(key);
  if (!rec) return false;

  // Refuse safely if any later local or remote edit touched the affected span,
  // changed the expected post-resolution text, or added another suggestion mark
  // inside it (preventing rebased marks from swallowing newly typed prose).
  if (rec.tainted) return false;
  const doc = editor.state.doc;
  for (const target of rec.targets) {
    if (target.kind === "range") {
      if (
        target.from < 0 ||
        target.to > doc.content.size ||
        target.from >= target.to
      ) {
        return false;
      }
      if (
        doc.textBetween(target.from, target.to, "\0", "\0") !==
        target.expectedText
      ) {
        return false;
      }
      let hasSuggestionMark = false;
      doc.nodesBetween(target.from, target.to, (node) => {
        if (node.isText && node.marks.some(isSuggestionMark)) {
          hasSuggestionMark = true;
          return false;
        }
        return !hasSuggestionMark;
      });
      if (hasSuggestionMark) return false;
    } else if (target.pos < 0 || target.pos > doc.content.size) {
      return false;
    }
  }

  const stack = getUndoManager(editor)?.undoStack;
  if (
    rec.afterMapping.maps.length === 0 &&
    rec.stackItem !== null &&
    Array.isArray(stack) &&
    stack.length > 0 &&
    stack[stack.length - 1] === rec.stackItem
  ) {
    records.delete(key);
    return editor.commands.undo();
  }

  const tr = editor.state.tr.setMeta(SUGGESTION_TR_META, true);
  let running = new Mapping([...rec.afterMapping.maps]);
  for (const { forwardMap, inverseStep } of rec.entries) {
    const mapped = inverseStep.map(running);
    if (!mapped) return false;
    const res = tr.maybeStep(mapped);
    if (res.failed) return false;
    running = new Mapping([forwardMap, ...running.maps, mapped.getMap()]);
  }
  if (!tr.docChanged) return false;
  records.delete(key);
  stopUndoCapturing(editor);
  editor.view.dispatch(tr);
  stopUndoCapturing(editor);
  return true;
}

/** Scroll to and focus a suggestion's inline marks in the editor. */
export function focusSuggestion(
  editor: Editor,
  suggestionId: string,
  authorId?: string,
): boolean {
  const item = extractSuggestions(editor.state.doc).find(
    (s) =>
      s.suggestionId === suggestionId &&
      (authorId === undefined || s.authorId === authorId),
  );
  if (!item) return false;
  const clamped = Math.min(
    Math.max(1, item.from),
    Math.max(1, editor.state.doc.content.size),
  );
  const tr = editor.state.tr
    .setSelection(TextSelection.near(editor.state.doc.resolve(clamped)))
    .scrollIntoView();
  editor.view.dispatch(tr);
  const selector =
    authorId !== undefined
      ? `[data-suggestion-id="${CSS.escape(suggestionId)}"][data-author-id="${CSS.escape(authorId)}"]`
      : `[data-suggestion-id="${CSS.escape(suggestionId)}"]`;
  const el = editor.view.dom.querySelector<HTMLElement>(selector);
  el?.scrollIntoView({ block: "center", behavior: "smooth" });
  return true;
}

export { extractSuggestions, type SuggestionItem, suggestionKey };
