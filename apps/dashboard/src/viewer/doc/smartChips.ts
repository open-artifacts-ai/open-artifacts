import {
  cleanChipMentionName,
  formatSmartChipDate,
  isAllowedArtifactId,
  isAllowedChipFormat,
  isAllowedChipKind,
  isAllowedChipLabel,
  isAllowedChipMeta,
  isAllowedChipToken,
  isAllowedIsoDate,
  SMART_CHIP_NODE,
  type SmartChipAttrs,
  type SmartChipKind,
  SUGGESTION_DELETE_MARK,
  SUGGESTION_INSERT_MARK,
  smartChipText,
  suggestionAttrsOf,
} from "@oa/doc-schema";
import { type ArtifactAgent, newId } from "@oa/shared";
import { type Editor, mergeAttributes, Node } from "@tiptap/core";
import { type EditorState, TextSelection } from "@tiptap/pm/state";
import { ReactNodeViewRenderer } from "@tiptap/react";
import { createContext } from "react";
import { SmartChipNodeView } from "./SmartChipNodeView";
import { SUGGESTION_TR_META, type SuggestingRuntimeState } from "./suggestions";

/** Context provided by DocEditor to every rendered SmartChipNodeView. */
export interface SmartChipContextValue {
  artifactId: string;
  version?: number;
  canComment: boolean;
  canMention: boolean;
  canPing: boolean;
  directEditing: boolean;
  editable: boolean;
  viewerId: string | null;
  suggestingEnabled: boolean;
  guest: boolean;
  agents: readonly ArtifactAgent[];
  onAskPosted?: (threadId: string) => void;
  onSuggestionClick?: (suggestionId: string, authorId?: string) => void;
  /** Optional navigation handler (tests can spy on same-origin `/a/<id>` clicks). */
  onOpenArtifact?: (href: string, artifactId: string) => void;
}

export const SmartChipContext = createContext<SmartChipContextValue>({
  artifactId: "",
  canComment: false,
  canMention: false,
  canPing: false,
  directEditing: false,
  editable: false,
  viewerId: null,
  suggestingEnabled: false,
  guest: false,
  agents: [],
});

export interface SmartChipOptions {
  /** When false (flag OFF), keep schema parity while neutralizing interactive chip UI. */
  renderStyled: boolean;
}

/**
 * Strictly validate and sanitize a pasted `span[data-smart-chip]` DOM element
 * against `@oa/doc-schema` constraints. Returns `false` if any attribute fails
 * validation so ProseMirror rejects the node and falls back to plain text.
 * Suggestion attributes are always stripped on paste.
 */
export function parseSmartChipElement(el: HTMLElement): SmartChipAttrs | false {
  const kind = el.getAttribute("data-chip-kind");
  if (!isAllowedChipKind(kind)) return false;

  const label = el.getAttribute("data-chip-label") ?? "";
  if (!isAllowedChipLabel(label)) return false;

  const agentKey = el.getAttribute("data-agent-key");
  if (!isAllowedChipToken(agentKey)) return false;
  const product = el.getAttribute("data-agent-product");
  if (!isAllowedChipMeta(product)) return false;
  const appKind = el.getAttribute("data-agent-app-kind");
  if (!isAllowedChipMeta(appKind)) return false;
  const personId = el.getAttribute("data-person-id");
  if (!isAllowedChipToken(personId)) return false;
  const handle = el.getAttribute("data-person-handle");
  if (!isAllowedChipMeta(handle)) return false;
  const artifactId = el.getAttribute("data-artifact-id");
  if (!isAllowedArtifactId(artifactId)) return false;
  const artifactFormat = el.getAttribute("data-artifact-format");
  if (!isAllowedChipFormat(artifactFormat)) return false;
  const date = el.getAttribute("data-chip-date");
  if (!isAllowedIsoDate(date)) return false;

  const trimmedLabel = label.trim();
  const baseSuggestion = {
    suggestionType: null,
    suggestionId: null,
    authorId: null,
    authorName: "",
    authorKind: "user" as const,
    createdAt: "",
  };

  if (kind === "agent") {
    if (!trimmedLabel && !agentKey) return false;
    return {
      kind: "agent",
      label: cleanChipMentionName(trimmedLabel) || agentKey || "Agent",
      agentKey,
      product,
      appKind,
      personId: null,
      handle: null,
      artifactId: null,
      artifactFormat: null,
      date: null,
      ...baseSuggestion,
    };
  }
  if (kind === "person") {
    if (!trimmedLabel && !handle) return false;
    return {
      kind: "person",
      label: cleanChipMentionName(trimmedLabel) || handle || "Person",
      agentKey: null,
      product: null,
      appKind: null,
      personId,
      handle,
      artifactId: null,
      artifactFormat: null,
      date: null,
      ...baseSuggestion,
    };
  }
  if (kind === "artifact") {
    if (!artifactId && !trimmedLabel) return false;
    return {
      kind: "artifact",
      label: trimmedLabel || artifactId || "Artifact",
      agentKey: null,
      product: null,
      appKind: null,
      personId: null,
      handle: null,
      artifactId,
      artifactFormat,
      date: null,
      ...baseSuggestion,
    };
  }
  // kind === "date": must have a valid ISO date.
  if (!date) return false;
  return {
    kind: "date",
    label: trimmedLabel || formatSmartChipDate(date),
    agentKey: null,
    product: null,
    appKind: null,
    personId: null,
    handle: null,
    artifactId: null,
    artifactFormat: null,
    date,
    ...baseSuggestion,
  };
}

/** Tiptap inline atom node mirroring @oa/doc-schema's `smartChip` (#4142 Slice 3). */
export const SmartChip = Node.create<SmartChipOptions>({
  name: SMART_CHIP_NODE,
  inline: true,
  group: "inline",
  atom: true,
  selectable: true,

  addOptions() {
    return { renderStyled: true };
  },

  addAttributes() {
    return {
      kind: {
        default: "agent",
        parseHTML: (el: HTMLElement) => {
          const parsed = parseSmartChipElement(el);
          return parsed ? parsed.kind : "agent";
        },
        renderHTML: (attrs: Record<string, unknown>) => ({
          "data-chip-kind": String(attrs.kind ?? "agent"),
        }),
      },
      label: {
        default: "",
        parseHTML: (el: HTMLElement) => {
          const parsed = parseSmartChipElement(el);
          return parsed ? parsed.label : "";
        },
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.label ? { "data-chip-label": String(attrs.label) } : {},
      },
      agentKey: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const parsed = parseSmartChipElement(el);
          return parsed ? (parsed.agentKey ?? null) : null;
        },
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.agentKey ? { "data-agent-key": String(attrs.agentKey) } : {},
      },
      product: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const parsed = parseSmartChipElement(el);
          return parsed ? (parsed.product ?? null) : null;
        },
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.product ? { "data-agent-product": String(attrs.product) } : {},
      },
      appKind: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const parsed = parseSmartChipElement(el);
          return parsed ? (parsed.appKind ?? null) : null;
        },
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.appKind ? { "data-agent-app-kind": String(attrs.appKind) } : {},
      },
      personId: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const parsed = parseSmartChipElement(el);
          return parsed ? (parsed.personId ?? null) : null;
        },
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.personId ? { "data-person-id": String(attrs.personId) } : {},
      },
      handle: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const parsed = parseSmartChipElement(el);
          return parsed ? (parsed.handle ?? null) : null;
        },
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.handle ? { "data-person-handle": String(attrs.handle) } : {},
      },
      artifactId: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const parsed = parseSmartChipElement(el);
          return parsed ? (parsed.artifactId ?? null) : null;
        },
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.artifactId
            ? { "data-artifact-id": String(attrs.artifactId) }
            : {},
      },
      artifactFormat: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const parsed = parseSmartChipElement(el);
          return parsed ? (parsed.artifactFormat ?? null) : null;
        },
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.artifactFormat
            ? { "data-artifact-format": String(attrs.artifactFormat) }
            : {},
      },
      date: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const parsed = parseSmartChipElement(el);
          return parsed ? (parsed.date ?? null) : null;
        },
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.date ? { "data-chip-date": String(attrs.date) } : {},
      },
      suggestionType: {
        default: null,
        parseHTML: () => null,
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.suggestionType
            ? { "data-suggestion-type": String(attrs.suggestionType) }
            : {},
      },
      suggestionId: {
        default: null,
        parseHTML: () => null,
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.suggestionId
            ? { "data-suggestion-id": String(attrs.suggestionId) }
            : {},
      },
      authorId: {
        default: null,
        parseHTML: () => null,
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.authorId ? { "data-author-id": String(attrs.authorId) } : {},
      },
      authorName: {
        default: "",
        parseHTML: () => "",
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.authorName
            ? { "data-author-name": String(attrs.authorName) }
            : {},
      },
      authorKind: {
        default: "user",
        parseHTML: () => "user",
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.suggestionType
            ? {
                "data-author-kind":
                  attrs.authorKind === "agent" ? "agent" : "user",
              }
            : {},
      },
      createdAt: {
        default: "",
        parseHTML: () => "",
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.createdAt ? { "data-created-at": String(attrs.createdAt) } : {},
      },
    };
  },

  parseHTML() {
    if (!this.options.renderStyled) return [];
    return [
      {
        tag: "span[data-smart-chip]",
        getAttrs: (node) => {
          if (!(node instanceof HTMLElement)) return false;
          return parseSmartChipElement(node);
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    if (!this.options.renderStyled) {
      return ["span", {}, smartChipText(node.attrs)];
    }
    return [
      "span",
      mergeAttributes(
        {
          "data-smart-chip": "",
          class: `oa-chip oa-chip-${String(node.attrs.kind ?? "agent")}`,
        },
        HTMLAttributes,
      ),
      smartChipText(node.attrs),
    ];
  },

  renderText({ node }) {
    return smartChipText(node.attrs);
  },

  addNodeView() {
    return ReactNodeViewRenderer(SmartChipNodeView, {
      as: "span",
      className: "oa-chip-nodeview",
    });
  },
});

export interface MentionTriggerMatch {
  /** Absolute ProseMirror start position of `@`. */
  from: number;
  /** Absolute ProseMirror position of the caret. */
  to: number;
  /** Text typed after `@` up to the caret. */
  query: string;
}

const TRIGGER_RE = /(?:^|[\s([{\u2014\u2013\u00b7])@([^\n@]{0,40})$/;

/**
 * Detect an active `@<query>` mention trigger immediately before a collapsed
 * caret in a textblock that permits `smartChip` inline nodes.
 */
export function findDocMentionTrigger(
  state: EditorState,
): MentionTriggerMatch | null {
  const { selection, schema } = state;
  if (!selection.empty) return null;
  const chipType = schema.nodes[SMART_CHIP_NODE];
  if (!chipType) return null;

  const $from = selection.$from;
  const parent = $from.parent;
  if (!parent.isTextblock || parent.type.spec.code) return null;
  if (!parent.type.contentMatch.matchType(chipType)) return null;

  // Walk backwards through inline children before the caret; stop at any
  // non-text leaf (e.g., an existing smartChip or hardBreak).
  const offset = $from.parentOffset;
  let textBefore = "";
  let pos = 0;
  for (let i = 0; i < parent.childCount; i++) {
    const child = parent.child(i);
    const childEnd = pos + child.nodeSize;
    if (pos >= offset) break;
    if (child.isText) {
      const sliceEnd = Math.min(child.nodeSize, offset - pos);
      textBefore += (child.text ?? "").slice(0, sliceEnd);
    } else {
      // Non-text inline leaf breaks any preceding @-token.
      textBefore = "";
    }
    pos = childEnd;
  }

  const m = TRIGGER_RE.exec(textBefore);
  if (!m) return null;
  const query = m[1] ?? "";
  // Stop triggering once the user has typed two consecutive spaces after @.
  if (/\s{2,}/.test(query)) return null;
  const atLen = query.length + 1; // `@` + query
  const to = selection.from;
  const from = to - atLen;
  if (from < $from.start()) return null;
  return { from, to, query };
}

/** Build a strictly validated same-origin artifact path, or null if unsafe. */
export function safeArtifactHref(artifactId: unknown): string | null {
  if (typeof artifactId !== "string" || !isAllowedArtifactId(artifactId)) {
    return null;
  }
  return `/a/${encodeURIComponent(artifactId)}`;
}

/** Local calendar date as ISO `YYYY-MM-DD`, optionally offset by `daysOffset`. */
export function localIsoDate(daysOffset = 0, now = new Date()): string {
  const d = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + daysOffset,
  );
  const y = String(d.getFullYear()).padStart(4, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Compute 1-2 letter uppercase initials for a person's avatar badge. */
export function initialsOf(name: string): string {
  const clean = cleanChipMentionName(name).trim();
  if (!clean) return "?";
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[parts.length - 1]?.[0] ?? ""}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

/** Normalize raw chip attributes so schema validators always accept them. */
export function normalizeChipAttrs(input: SmartChipAttrs): SmartChipAttrs {
  const kind: SmartChipKind = input.kind;
  const rawLabel = input.label.trim().slice(0, 200);
  if (kind === "agent") {
    return {
      kind: "agent",
      label: cleanChipMentionName(rawLabel) || "Agent",
      agentKey: input.agentKey ?? null,
      product: input.product ?? null,
      appKind: input.appKind ?? null,
      personId: null,
      handle: null,
      artifactId: null,
      artifactFormat: null,
      date: null,
    };
  }
  if (kind === "person") {
    return {
      kind: "person",
      label: cleanChipMentionName(rawLabel) || "Person",
      agentKey: null,
      product: null,
      appKind: null,
      personId: input.personId ?? null,
      handle: input.handle
        ? cleanChipMentionName(input.handle).slice(0, 64)
        : null,
      artifactId: null,
      artifactFormat: null,
      date: null,
    };
  }
  if (kind === "artifact") {
    const validId = isAllowedArtifactId(input.artifactId ?? null)
      ? (input.artifactId ?? null)
      : null;
    return {
      kind: "artifact",
      label: rawLabel || validId || "Artifact",
      agentKey: null,
      product: null,
      appKind: null,
      personId: null,
      handle: null,
      artifactId: validId,
      artifactFormat: input.artifactFormat ?? null,
      date: null,
    };
  }
  const iso =
    input.date && isAllowedIsoDate(input.date) ? input.date : localIsoDate(0);
  return {
    kind: "date",
    label: formatSmartChipDate(iso),
    agentKey: null,
    product: null,
    appKind: null,
    personId: null,
    handle: null,
    artifactId: null,
    artifactFormat: null,
    date: iso,
  };
}

/**
 * Insert a `smartChip` node replacing `[range.from, range.to]` (plus a trailing
 * space). Respects Suggesting mode by wrapping both the chip (via suggestion
 * attrs) and the trailing space (via `suggestionInsert` mark) in ONE atomic
 * `SUGGESTION_TR_META` transaction so Commenter ACL and Yjs sync succeed.
 */
export function insertSmartChip(
  editor: Editor,
  range: { from: number; to: number },
  rawAttrs: SmartChipAttrs,
  suggestingState?: SuggestingRuntimeState,
): boolean {
  const { state, view } = editor;
  const chipType = state.schema.nodes[SMART_CHIP_NODE];
  if (!chipType) return false;

  const baseAttrs = normalizeChipAttrs(rawAttrs);
  const inSuggesting = suggestingState?.mode === "suggesting";

  if (!inSuggesting) {
    const chipNode = chipType.create(baseAttrs);
    const spaceNode = state.schema.text(" ");
    const tr = state.tr.replaceWith(range.from, range.to, [
      chipNode,
      spaceNode,
    ]);
    const caretPos = range.from + chipNode.nodeSize + spaceNode.nodeSize;
    tr.setSelection(TextSelection.create(tr.doc, caretPos));
    view.dispatch(tr.scrollIntoView());
    return true;
  }

  const author = suggestingState.author;
  const insType = state.schema.marks[SUGGESTION_INSERT_MARK];
  const delType = state.schema.marks[SUGGESTION_DELETE_MARK];
  if (!insType || !delType) return false;

  // Reuse an existing suggestionId from the `@query` text we are replacing, if any.
  let suggestionId: string | null = null;
  let createdAt: string | null = null;
  state.doc.nodesBetween(range.from, range.to, (node) => {
    if (suggestionId || !node.isText) return !suggestionId;
    for (const m of node.marks) {
      const attrs = suggestionAttrsOf(m);
      if (attrs && attrs.authorId === author.authorId) {
        suggestionId = attrs.suggestionId;
        createdAt = attrs.createdAt || null;
        return false;
      }
    }
    return true;
  });

  const sugAttrs = {
    suggestionId: suggestionId ?? newId(),
    authorId: author.authorId,
    authorName: author.authorName,
    authorKind: author.authorKind,
    createdAt: createdAt ?? new Date().toISOString(),
  };

  const tr = state.tr.setMeta(SUGGESTION_TR_META, true);
  // Delete own pending `@query` text, and mark any committed text in range as
  // `suggestionDelete` (preserving Commenter ACL even if `@` was committed).
  const slices: { from: number; to: number; ownIns: boolean }[] = [];
  state.doc.nodesBetween(range.from, range.to, (node, pos) => {
    if (!node.isText) return true;
    const sFrom = Math.max(range.from, pos);
    const sTo = Math.min(range.to, pos + node.nodeSize);
    if (sFrom >= sTo) return true;
    const ownIns = node.marks.some(
      (m) => m.type === insType && m.attrs.authorId === author.authorId,
    );
    slices.push({ from: sFrom, to: sTo, ownIns });
    return true;
  });

  const delMark = delType.create(sugAttrs);
  for (let i = slices.length - 1; i >= 0; i--) {
    const s = slices[i];
    if (!s) continue;
    if (s.ownIns) tr.delete(s.from, s.to);
    else tr.addMark(s.from, s.to, delMark);
  }

  const insertAt = tr.mapping.map(range.to);
  const chipNode = chipType.create({
    ...baseAttrs,
    suggestionType: "insert",
    ...sugAttrs,
  });
  const spaceNode = state.schema.text(" ", [insType.create(sugAttrs)]);
  tr.insert(insertAt, [chipNode, spaceNode]);
  tr.setSelection(
    TextSelection.create(
      tr.doc,
      insertAt + chipNode.nodeSize + spaceNode.nodeSize,
    ),
  );
  view.dispatch(tr.scrollIntoView());
  return true;
}

export {
  formatSmartChipDate,
  isAllowedArtifactId,
  isAllowedIsoDate,
  smartChipText,
};
