import {
  isAllowedAlertType,
  isAllowedFootnoteLabel,
  isAllowedHref,
  isAllowedTableAlign,
  resolvePosition,
} from "@oa/doc-schema";
import { Extension, type Extensions, Node } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import type { Fragment, Mark } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import type { MutableRefObject } from "react";
import type * as Y from "yjs";
import {
  type CommentAnchorsConfig,
  commentAnchorsExtension,
  decodeRelPos,
} from "./commentAnchors";
import {
  CaretActivity,
  type CaretUser,
  caretKey,
  renderCaret,
  renderSelection,
} from "./cursors";
import { DocImage } from "./DocImageNode";
import { createDocMentionKeyExtension } from "./DocMentionMenu";
import { SmartChip } from "./smartChips";
import {
  createSuggestingExtension,
  type SuggestingRuntimeState,
  SuggestionDelete,
  SuggestionInsert,
} from "./suggestions";
import type { AgentEditEvent } from "./useDocRoom";

/** The one message for a link the doc would refuse. */
export const LINK_REFUSED =
  "Links must start with http://, https:// or mailto:";

/** isAllowedHref without its type guard, so a false branch keeps `string`. */
const allowed = (s: string): boolean => isAllowedHref(s);

/**
 * Turn what someone typed into a link target, or null if the doc would refuse
 * it. A bare "example.com" gets https://; any other scheme (javascript:, data:,
 * ftp:, ...) is refused, never rewritten.
 */
export function toAllowedHref(input: string): string | null {
  const text = input.trim();
  if (!text || /\s/.test(text)) return null;
  if (allowed(text)) return text;
  // "example.com:8080/x" is a host and port, not a scheme.
  const hostPort = /^[^/?#:@]+\.[^/?#:@]+:\d+(?:[/?#]|$)/.test(text);
  if (!hostPort && /^[a-z][a-z0-9+.-]*:/i.test(text)) return null;
  if (text.startsWith("/")) return null;
  return /^[^/?#:@]+\.[^/?#:@]+/.test(text) ? `https://${text}` : null;
}

/**
 * Defence in depth: a transaction that would put a link with a disallowed href
 * into the doc (a paste, a command, a bug elsewhere) is dropped, so it can
 * never reach the Y.Doc. Remote changes are never filtered.
 */
const LinkGuard = Extension.create({
  name: "linkGuard",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        filterTransaction(tr) {
          if (!tr.docChanged || tr.getMeta("y-sync$")) return true;
          const bad = (marks: readonly Mark[]) =>
            marks.some(
              (m) => m.type.name === "link" && !isAllowedHref(m.attrs.href),
            );
          for (const step of tr.steps as unknown as {
            mark?: Mark;
            slice?: { content: Fragment };
          }[]) {
            // AddMarkStep and AddNodeMarkStep carry a mark ...
            if (step.mark && bad([step.mark])) return false;
            // ... replace steps carry new content with its own marks.
            let found = false;
            step.slice?.content.descendants((node) => {
              if (bad(node.marks)) found = true;
              return !found;
            });
            if (found) return false;
          }
          return true;
        },
      }),
    ];
  },
});

/**
 * The hint in an empty doc (Product's copy). Design's mockup also says "or type
 * / for headings, lists and more": restore "type /" if a slash menu ships.
 */
export const DOC_PLACEHOLDER =
  "Start writing. Use the toolbar for headings, lists and more.";

/**
 * Shows DOC_PLACEHOLDER (CSS ::before on data-placeholder) while the doc is one
 * empty paragraph. A decoration only: nothing reaches the doc.
 */
export const Placeholder = Extension.create({
  name: "docPlaceholder",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          decorations({ doc }) {
            const first = doc.firstChild;
            if (
              doc.childCount !== 1 ||
              first?.type.name !== "paragraph" ||
              first.content.size > 0
            )
              return null;
            return DecorationSet.create(doc, [
              Decoration.node(0, first.nodeSize, {
                class: "oa-doc-empty",
                "data-placeholder": DOC_PLACEHOLDER,
              }),
            ]);
          },
        },
      }),
    ];
  },
});

export interface DocUser {
  name: string;
  color: string;
  kind: "user" | "agent";
  /** Our Y.Doc client id, so other tabs can tell two carets of one name apart. */
  cid?: number;
}

/**
 * Opens a remote caret's name flag when that client's cursor moves (or first
 * appears). Reads the provider's awareness; never writes to it.
 */
function caretFlags(
  // biome-ignore lint/suspicious/noExplicitAny: Tiptap types the provider as any.
  provider: any,
  activity: CaretActivity,
) {
  return Extension.create({
    name: "caretFlags",
    addProseMirrorPlugins() {
      return [
        new Plugin({
          view() {
            const awareness = provider.awareness;
            const last = new Map<number, string>();
            const onChange = (c: {
              added: number[];
              updated: number[];
              removed: number[];
            }) => {
              for (const id of c.removed) last.delete(id);
              for (const id of [...c.added, ...c.updated]) {
                if (id === awareness.clientID) continue;
                const state = awareness.getStates().get(id) as
                  | { user?: CaretUser; cursor?: unknown }
                  | undefined;
                const cursor = JSON.stringify(state?.cursor ?? null);
                if (!state?.user || !state.cursor) continue;
                if (last.get(id) === cursor) continue;
                last.set(id, cursor);
                activity.touch(caretKey(state.user));
              }
            };
            awareness.on("change", onChange);
            return {
              destroy() {
                awareness.off("change", onChange);
                activity.destroy();
              },
            };
          },
        }),
      ];
    },
  });
}

// Minimal schema-parity nodes mirroring @oa/doc-schema's GFM nodes (#6117 Slice 1)
// so y-prosemirror never drops Yjs table/footnote elements before Slice 2 UI lands.
const tableCellSchemaAttrs = () => ({
  colspan: { default: 1 },
  rowspan: { default: 1 },
  colwidth: { default: null },
  textAlign: {
    default: null,
    parseHTML: (el: HTMLElement) => {
      const v = (
        el.getAttribute("data-align") ||
        el.getAttribute("align") ||
        el.style.textAlign ||
        ""
      )
        .trim()
        .toLowerCase();
      return isAllowedTableAlign(v) ? v : null;
    },
    renderHTML: (attrs: Record<string, unknown>) =>
      typeof attrs.textAlign === "string" &&
      isAllowedTableAlign(attrs.textAlign)
        ? { style: `text-align: ${attrs.textAlign}` }
        : {},
  },
});

const SchemaTable = Node.create({
  name: "table",
  group: "block",
  content: "tableRow+",
  isolating: true,
  extendNodeSchema: (ext) =>
    ext.name === "table" ? { tableRole: "table" } : {},
  parseHTML: () => [{ tag: "table" }],
  renderHTML: () => ["table", ["tbody", 0]],
});

const SchemaTableRow = Node.create({
  name: "tableRow",
  content: "(tableCell | tableHeader)+",
  extendNodeSchema: (ext) =>
    ext.name === "tableRow" ? { tableRole: "row" } : {},
  parseHTML: () => [{ tag: "tr" }],
  renderHTML: () => ["tr", 0],
});

const SchemaTableHeader = Node.create({
  name: "tableHeader",
  content: "paragraph+",
  isolating: true,
  extendNodeSchema: (ext) =>
    ext.name === "tableHeader" ? { tableRole: "header_cell" } : {},
  addAttributes: tableCellSchemaAttrs,
  parseHTML: () => [{ tag: "th" }],
  renderHTML: ({ HTMLAttributes }) => ["th", HTMLAttributes, 0],
});

const SchemaTableCell = Node.create({
  name: "tableCell",
  content: "paragraph+",
  isolating: true,
  extendNodeSchema: (ext) =>
    ext.name === "tableCell" ? { tableRole: "cell" } : {},
  addAttributes: tableCellSchemaAttrs,
  parseHTML: () => [{ tag: "td" }],
  renderHTML: ({ HTMLAttributes }) => ["td", HTMLAttributes, 0],
});

const SchemaFootnoteDef = Node.create({
  name: "footnoteDef",
  group: "block",
  content: "block+",
  defining: true,
  addAttributes: () => ({
    label: {
      default: "1",
      parseHTML: (el: HTMLElement) => {
        const v = el.getAttribute("data-footnote-def") ?? "1";
        return isAllowedFootnoteLabel(v) ? v : "1";
      },
      renderHTML: (attrs: Record<string, unknown>) => {
        const v = String(attrs.label ?? "1");
        return { "data-footnote-def": isAllowedFootnoteLabel(v) ? v : "1" };
      },
    },
  }),
  parseHTML: () => [{ tag: "div[data-footnote-def]" }],
  renderHTML: ({ HTMLAttributes }) => ["div", HTMLAttributes, 0],
});

const SchemaFootnoteRef = Node.create({
  name: "footnoteRef",
  inline: true,
  group: "inline",
  atom: true,
  selectable: true,
  addAttributes: () => ({
    label: {
      default: "1",
      parseHTML: (el: HTMLElement) => {
        const v = el.getAttribute("data-footnote-ref") ?? "1";
        return isAllowedFootnoteLabel(v) ? v : "1";
      },
      renderHTML: (attrs: Record<string, unknown>) => {
        const v = String(attrs.label ?? "1");
        return { "data-footnote-ref": isAllowedFootnoteLabel(v) ? v : "1" };
      },
    },
  }),
  parseHTML: () => [{ tag: "sup[data-footnote-ref]" }],
  renderHTML: ({ node, HTMLAttributes }) => {
    const v = String(node.attrs.label ?? "1");
    return ["sup", HTMLAttributes, isAllowedFootnoteLabel(v) ? v : "1"];
  },
});

/**
 * The content extensions: exactly the set @oa/doc-schema mirrors (see its
 * test/tiptap.test.ts). Change one and the schema-equality test fails.
 */
export function contentExtensions(opts?: {
  /** When false (flag OFF), keep schema parity while neutralizing suggestion mark rendering. */
  suggestingEnabled?: boolean;
}): Extensions {
  const renderStyled = opts?.suggestingEnabled ?? true;
  return [
    StarterKit.configure({
      underline: false,
      // Collaboration brings its own undo/redo.
      undoRedo: false,
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      link: {
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        protocols: ["http", "https", "mailto"],
        defaultProtocol: "https",
        validate: (url) => isAllowedHref(url),
        isAllowedUri: (url) => isAllowedHref(url),
        shouldAutoLink: (url) => isAllowedHref(url),
        HTMLAttributes: { target: "_blank", rel: "noopener noreferrer" },
      },
    }).extend({
      addExtensions() {
        return (this.parent?.() ?? []).map((ext) => {
          if (ext.name === "code") return ext.extend({ excludes: "" });
          if (ext.name === "blockquote")
            return ext.extend({
              addAttributes() {
                return {
                  alert: {
                    default: null,
                    parseHTML: (el: HTMLElement) => {
                      const v = el.getAttribute("data-alert");
                      return typeof v === "string" && isAllowedAlertType(v)
                        ? v
                        : null;
                    },
                    renderHTML: (attrs: Record<string, unknown>) => {
                      const v = attrs.alert;
                      if (typeof v === "string" && isAllowedAlertType(v)) {
                        return { "data-alert": v };
                      }
                      return {};
                    },
                  },
                };
              },
            });
          if (ext.name === "bulletList")
            return ext.extend({ content: "(listItem | taskItem)+" });
          if (ext.name === "orderedList")
            return ext.extend({ content: "(listItem | taskItem)+" });
          // A heading takes no break, so Shift+Enter there does nothing (the
          // default would split the heading and lead the new paragraph with a
          // break).
          if (ext.name === "hardBreak")
            return ext.extend({
              addKeyboardShortcuts() {
                const keys = this.parent?.() ?? {};
                return Object.fromEntries(
                  Object.entries(keys).map(([key, run]) => [
                    key,
                    (args: Parameters<typeof run>[0]) => {
                      const parent = this.editor.state.selection.$from.parent;
                      // No break in a heading: do nothing.
                      if (parent.type.name === "heading") return true;
                      // In a code block a break is a newline; the default
                      // would exit the block.
                      if (parent.type.spec.code)
                        return this.editor.commands.command(({ tr }) => {
                          tr.insertText("\n");
                          return true;
                        });
                      return run(args);
                    },
                  ]),
                );
              },
            });
          // A heading is one line in Markdown: text only, so no hardBreak
          // (docSchema says the same).
          if (ext.name === "heading") return ext.extend({ content: "text*" });
          // Only the attributes docSchema has: href and title.
          if (ext.name === "link")
            return ext.extend({
              addAttributes() {
                return { href: { default: null }, title: { default: null } };
              },
            });
          return ext;
        });
      },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    SchemaTable,
    SchemaTableRow,
    SchemaTableHeader,
    SchemaTableCell,
    SchemaFootnoteDef,
    SchemaFootnoteRef,
    DocImage,
    SmartChip.configure({ renderStyled }),
    SuggestionInsert.configure({ renderStyled }),
    SuggestionDelete.configure({ renderStyled }),
    LinkGuard,
  ];
}

const AGENT_EDIT_KEY = new PluginKey("oaAgentEdit");
const AGENT_HIGHLIGHT_MS = 3000;

/**
 * Renders transient fading highlights over regions recently edited by an agent
 * (#2118 / #1100), resolved via Yjs RelativePosition so concurrent typing stays aligned.
 */
function agentEditHighlightExtension(
  ydoc: Y.Doc,
  subscribe: (cb: (e: AgentEditEvent) => void) => () => void,
  outsider: boolean,
  enabled: () => boolean,
) {
  return Extension.create({
    name: "agentEditHighlight",
    addProseMirrorPlugins() {
      const active = new Map<
        number,
        {
          from: Y.RelativePosition;
          to: Y.RelativePosition;
          color: string;
          timer: ReturnType<typeof setTimeout>;
        }
      >();
      let seq = 0;
      return [
        new Plugin({
          key: AGENT_EDIT_KEY,
          view(view) {
            const refresh = () => {
              if (!view.isDestroyed) {
                view.dispatch(view.state.tr.setMeta(AGENT_EDIT_KEY, true));
              }
            };
            const unsub = subscribe((ev) => {
              if (!enabled()) return;
              const from = decodeRelPos(ev.from);
              const to = decodeRelPos(ev.to);
              if (!from || !to) return;
              const id = ++seq;
              const color =
                outsider || !/^#[0-9a-f]{6}$/i.test(ev.agent.color ?? "")
                  ? "#6b7280"
                  : (ev.agent.color as string);
              const timer = setTimeout(() => {
                active.delete(id);
                refresh();
              }, AGENT_HIGHLIGHT_MS);
              active.set(id, { from, to, color, timer });
              refresh();
            });
            return {
              destroy() {
                unsub();
                for (const e of active.values()) clearTimeout(e.timer);
                active.clear();
              },
            };
          },
          props: {
            decorations(state) {
              if (!enabled() || active.size === 0) return null;
              const frag = ydoc.getXmlFragment("default");
              const decos: Decoration[] = [];
              for (const entry of active.values()) {
                const a = resolvePosition(
                  state.doc,
                  ydoc,
                  frag,
                  entry.from,
                  true,
                );
                const b = resolvePosition(
                  state.doc,
                  ydoc,
                  frag,
                  entry.to,
                  true,
                );
                if (a !== null && b !== null && a < b) {
                  decos.push(
                    Decoration.inline(a, b, {
                      class: "oa-doc-agent-edit",
                      style: `--oa-agent-color: ${entry.color}`,
                    }),
                  );
                }
              }
              return decos.length > 0
                ? DecorationSet.create(state.doc, decos)
                : null;
            },
          },
        }),
      ];
    },
  });
}

export function collabExtensions(opts: {
  ydoc: Y.Doc;
  // biome-ignore lint/suspicious/noExplicitAny: Tiptap types the provider as any.
  provider: any;
  user: DocUser;
  /** Signed-out or guest viewers never see agent details. */
  outsider: boolean;
  /** Where the carets live, for the flag timers; the editor's DOM. */
  root?: () => ParentNode | null;
  /** True while the doc is at its 2 MB cap (allows deletes only). */
  /** Inline comment & Ask anchor decorations (#2535). */
  commentAnchors?: () => CommentAnchorsConfig;
  /** Subscribe to transient agent edit range events (#2118 / #1100). */
  highlightsEnabled?: () => boolean;
  onAgentEdit?: (cb: (e: AgentEditEvent) => void) => () => void;
  /** Live Suggesting mode state getter (#4142). */
  suggesting?: () => SuggestingRuntimeState;
  /** High-priority keydown handler ref for the grouped `@`-mention popover (#4142 Slice 3). */
  mentionKeyHandlerRef?: MutableRefObject<
    ((event: KeyboardEvent) => boolean) | null
  >;
}): Extensions {
  const activity = new CaretActivity(opts.root ?? (() => document));
  return [
    Placeholder,
    ...(opts.commentAnchors
      ? [commentAnchorsExtension(opts.commentAnchors)]
      : []),
    ...(opts.onAgentEdit
      ? [
          agentEditHighlightExtension(
            opts.ydoc,
            opts.onAgentEdit,
            opts.outsider,
            opts.highlightsEnabled ?? (() => true),
          ),
        ]
      : []),
    Collaboration.configure({ document: opts.ydoc, field: "default" }),
    CollaborationCaret.configure({
      provider: opts.provider,
      user: { ...opts.user, cid: opts.ydoc.clientID },
      render: (u) =>
        u.kind === "agent" && opts.highlightsEnabled?.() === false
          ? document.createElement("span")
          : renderCaret(u, opts.outsider, activity),
      selectionRender: (u) =>
        u.kind === "agent" && opts.highlightsEnabled?.() === false
          ? {}
          : renderSelection(u, opts.outsider),
    }),
    caretFlags(opts.provider, activity),
    ...(opts.mentionKeyHandlerRef
      ? [createDocMentionKeyExtension(opts.mentionKeyHandlerRef)]
      : []),
    ...(opts.suggesting ? [createSuggestingExtension(opts.suggesting)] : []),
  ];
}
