import {
  applyAcceptSuggestion,
  applyRejectSuggestion,
  extractSuggestions,
  isSuggestionMark,
  SUGGESTION_DELETE_MARK,
  SUGGESTION_INSERT_MARK,
  type SuggestionAuthorKind,
  type SuggestionItem,
  suggestionAttrsOf,
} from "@oa/doc-schema";
import { newId } from "@oa/shared";
import type { Editor } from "@tiptap/core";
import { Extension, Mark, mergeAttributes } from "@tiptap/core";
import { isChangeOrigin } from "@tiptap/extension-collaboration";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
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

function suggestionAttributes() {
  return {
    suggestionId: {
      default: null,
      parseHTML: (el: HTMLElement) => el.getAttribute("data-suggestion-id"),
      renderHTML: (attrs: Record<string, unknown>) =>
        attrs.suggestionId
          ? { "data-suggestion-id": String(attrs.suggestionId) }
          : {},
    },
    authorId: {
      default: null,
      parseHTML: (el: HTMLElement) => el.getAttribute("data-author-id"),
      renderHTML: (attrs: Record<string, unknown>) =>
        attrs.authorId ? { "data-author-id": String(attrs.authorId) } : {},
    },
    authorName: {
      default: "",
      parseHTML: (el: HTMLElement) => el.getAttribute("data-author-name") ?? "",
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
      parseHTML: (el: HTMLElement) => el.getAttribute("data-created-at") ?? "",
      renderHTML: (attrs: Record<string, unknown>) =>
        attrs.createdAt ? { "data-created-at": String(attrs.createdAt) } : {},
    },
  };
}

/** Inline green-underlined tracked insertion mark synced in Yjs (#4142). */
export const SuggestionInsert = Mark.create({
  name: SUGGESTION_INSERT_MARK,
  inclusive: false,
  excludes: `${SUGGESTION_INSERT_MARK} ${SUGGESTION_DELETE_MARK}`,
  addAttributes: suggestionAttributes,
  parseHTML() {
    return [{ tag: "ins[data-suggestion-id]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["ins", mergeAttributes({ class: "oa-sug-ins" }, HTMLAttributes), 0];
  },
});

/** Inline red/muted strikethrough tracked deletion mark synced in Yjs (#4142). */
export const SuggestionDelete = Mark.create({
  name: SUGGESTION_DELETE_MARK,
  inclusive: false,
  excludes: `${SUGGESTION_DELETE_MARK} ${SUGGESTION_INSERT_MARK}`,
  addAttributes: suggestionAttributes,
  parseHTML() {
    return [{ tag: "del[data-suggestion-id]" }];
  },
  renderHTML({ HTMLAttributes }) {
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
      action: "delete" | "markDelete" | "skip";
    }[] = [];
    doc.nodesBetween(from, to, (node, pos) => {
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

function stopUndoCapturing(editor: Editor): void {
  for (const plugin of editor.state.plugins) {
    const st = plugin.getState(editor.state) as
      | { undoManager?: { stopCapturing?: () => void } }
      | undefined;
    if (typeof st?.undoManager?.stopCapturing === "function") {
      st.undoManager.stopCapturing();
    }
  }
}

/** Accept a suggestion in ONE atomic ProseMirror/Yjs transaction. */
export function acceptSuggestion(
  editor: Editor,
  suggestionId: string,
): boolean {
  const tr = editor.state.tr.setMeta(SUGGESTION_TR_META, true);
  if (!applyAcceptSuggestion(tr, suggestionId, editor.schema)) return false;
  stopUndoCapturing(editor);
  editor.view.dispatch(tr);
  stopUndoCapturing(editor);
  return true;
}

/** Reject (or withdraw) a suggestion in ONE atomic ProseMirror/Yjs transaction. */
export function rejectSuggestion(
  editor: Editor,
  suggestionId: string,
): boolean {
  const tr = editor.state.tr.setMeta(SUGGESTION_TR_META, true);
  if (!applyRejectSuggestion(tr, suggestionId, editor.schema)) return false;
  stopUndoCapturing(editor);
  editor.view.dispatch(tr);
  stopUndoCapturing(editor);
  return true;
}

/** Scroll to and focus a suggestion's inline marks in the editor. */
export function focusSuggestion(editor: Editor, suggestionId: string): boolean {
  const item = extractSuggestions(editor.state.doc).find(
    (s) => s.suggestionId === suggestionId,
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
  const el = editor.view.dom.querySelector<HTMLElement>(
    `[data-suggestion-id="${CSS.escape(suggestionId)}"]`,
  );
  el?.scrollIntoView({ block: "center", behavior: "smooth" });
  return true;
}

export { extractSuggestions, type SuggestionItem };
