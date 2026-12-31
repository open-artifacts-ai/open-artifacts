import { isAllowedLanguage } from "@oa/doc-schema";
import type { HighlightSpan } from "@oa/render/highlight";
import type { Node as PMNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey } from "@tiptap/pm/state";
import {
  Decoration,
  DecorationSet,
  type EditorView,
  type NodeView,
} from "@tiptap/pm/view";
import type { MutableRefObject } from "react";

/** Mirror `packages/render/src/markdown.ts` highlight budgets for parity. */
export const DOC_FENCE_HIGHLIGHT_MAX_BYTES = 64 * 1024;
export const DOC_HIGHLIGHT_MAX_BYTES = 256 * 1024;

export const DOC_CODE_HIGHLIGHT_KEY = new PluginKey<DecorationSet>(
  "oaDocCodeHighlight",
);
export const DOC_CODE_REFRESH_META = "oaDocCodeRefresh$";

const COPY_RESET_MS = 1800;
const SVG_NS = "http://www.w3.org/2000/svg";
const utf8 = new TextEncoder();

export interface CodeLanguageOption {
  group: "Common" | "Other";
  /** Canonical language id (`"plaintext"` stores `language: null`). */
  id: string;
  label: string;
  aliases?: readonly string[];
}

/**
 * Curated language list aligned with DoR v2 (`QqhbZpVqYjMYbZS4` v2):
 * Common languages first in exact DoR order, then Plain text + all other
 * Shiki grammars supported by `@oa/render/highlight`.
 */
export const CODE_LANGUAGES: readonly CodeLanguageOption[] = [
  {
    group: "Common",
    id: "typescript",
    label: "TypeScript",
    aliases: ["ts", "mts", "cts"],
  },
  {
    group: "Common",
    id: "javascript",
    label: "JavaScript",
    aliases: ["js", "mjs", "cjs", "node"],
  },
  {
    group: "Common",
    id: "python",
    label: "Python",
    aliases: ["py", "python3"],
  },
  { group: "Common", id: "sql", label: "SQL" },
  { group: "Common", id: "json", label: "JSON" },
  {
    group: "Common",
    id: "bash",
    label: "Bash",
    aliases: ["sh", "zsh", "shell", "shellscript"],
  },
  {
    group: "Other",
    id: "plaintext",
    label: "Plain text",
    aliases: ["text", "txt", "plain"],
  },
  { group: "Other", id: "c", label: "C", aliases: ["h"] },
  { group: "Other", id: "cpp", label: "C++", aliases: ["c++", "cc", "hpp"] },
  { group: "Other", id: "csharp", label: "C#", aliases: ["cs", "c#"] },
  { group: "Other", id: "css", label: "CSS" },
  { group: "Other", id: "dart", label: "Dart" },
  { group: "Other", id: "diff", label: "Diff", aliases: ["patch"] },
  {
    group: "Other",
    id: "dockerfile",
    label: "Dockerfile",
    aliases: ["docker"],
  },
  { group: "Other", id: "elixir", label: "Elixir", aliases: ["ex", "exs"] },
  { group: "Other", id: "go", label: "Go", aliases: ["golang"] },
  { group: "Other", id: "graphql", label: "GraphQL", aliases: ["gql"] },
  { group: "Other", id: "hcl", label: "HCL", aliases: ["tf", "terraform"] },
  { group: "Other", id: "html", label: "HTML", aliases: ["htm"] },
  { group: "Other", id: "ini", label: "INI" },
  { group: "Other", id: "java", label: "Java" },
  { group: "Other", id: "jsonc", label: "JSONC" },
  { group: "Other", id: "jsx", label: "JSX" },
  { group: "Other", id: "kotlin", label: "Kotlin", aliases: ["kt", "kts"] },
  { group: "Other", id: "lua", label: "Lua" },
  {
    group: "Other",
    id: "makefile",
    label: "Makefile",
    aliases: ["make", "mk"],
  },
  { group: "Other", id: "markdown", label: "Markdown", aliases: ["md"] },
  { group: "Other", id: "mdx", label: "MDX" },
  { group: "Other", id: "php", label: "PHP" },
  { group: "Other", id: "r", label: "R" },
  { group: "Other", id: "ruby", label: "Ruby", aliases: ["rb"] },
  { group: "Other", id: "rust", label: "Rust", aliases: ["rs"] },
  { group: "Other", id: "scss", label: "SCSS" },
  {
    group: "Other",
    id: "shellsession",
    label: "Shell session",
    aliases: ["console"],
  },
  { group: "Other", id: "svelte", label: "Svelte" },
  { group: "Other", id: "swift", label: "Swift" },
  { group: "Other", id: "toml", label: "TOML" },
  { group: "Other", id: "tsx", label: "TSX" },
  { group: "Other", id: "vue", label: "Vue" },
  { group: "Other", id: "xml", label: "XML", aliases: ["svg"] },
  { group: "Other", id: "yaml", label: "YAML", aliases: ["yml"] },
  { group: "Other", id: "zig", label: "Zig" },
];

const BY_ID_OR_ALIAS = new Map<string, CodeLanguageOption>();
for (const opt of CODE_LANGUAGES) {
  BY_ID_OR_ALIAS.set(opt.id, opt);
  for (const alias of opt.aliases ?? []) {
    BY_ID_OR_ALIAS.set(alias.toLowerCase(), opt);
  }
}

/** Resolve any raw `codeBlock.attrs.language` to its canonical picker id. */
export function normalizeCodeLang(raw: unknown): string {
  if (typeof raw !== "string") return "plaintext";
  const key = raw.trim().toLowerCase();
  if (!key) return "plaintext";
  return BY_ID_OR_ALIAS.get(key)?.id ?? "plaintext";
}

/** Display label for the pinned code block header (`TypeScript`, `Bash`, `Plain text`, ...). */
export function codeLangLabel(raw: unknown): string {
  const id = normalizeCodeLang(raw);
  return BY_ID_OR_ALIAS.get(id)?.label ?? "Plain text";
}

/** Value persisted to ProseMirror/Yjs `codeBlock.attrs.language` (`null` for Plain text). */
export function codeLangAttr(id: string): string | null {
  const norm = normalizeCodeLang(id);
  if (norm === "plaintext") return null;
  return isAllowedLanguage(norm) ? norm : null;
}

/** Filter languages by label, id, or alias for the searchable picker. */
export function filterCodeLanguages(
  query: string,
): readonly CodeLanguageOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return CODE_LANGUAGES;
  return CODE_LANGUAGES.filter(
    (l) =>
      l.label.toLowerCase().includes(q) ||
      l.id.includes(q) ||
      (l.aliases?.some((a) => a.includes(q)) ?? false),
  );
}

/** Lazy `@oa/render/highlight` bridge so initial dashboard bundle pays zero Shiki cost. */
type HighlightModule = Pick<
  typeof import("@oa/render/highlight"),
  "isLanguageLoaded" | "loadLanguages" | "tokenizeSync"
>;
let highlightMod: HighlightModule | null = null;
let highlightModPromise: Promise<HighlightModule> | null = null;

function ensureHighlightModule(): Promise<HighlightModule> {
  if (highlightMod) return Promise.resolve(highlightMod);
  highlightModPromise ??= import("@oa/render/highlight")
    .then((m) => {
      highlightMod = m;
      return m;
    })
    .catch((err) => {
      highlightModPromise = null;
      throw err;
    });
  return highlightModPromise;
}

/** Test seam: override the highlight module loader for deterministic failure-path tests. */
export function setCodeHighlightModuleForTest(
  mod: HighlightModule | null,
): void {
  highlightMod = mod;
  highlightModPromise = mod ? Promise.resolve(mod) : null;
}

function shikiLangFor(raw: unknown): string | null {
  const id = normalizeCodeLang(raw);
  if (id === "plaintext") return null;
  if (id === "bash") return "shellscript";
  return id;
}

/** Per-node token span cache: ProseMirror reuses untouched PMNode references. */
const spanCache = new WeakMap<
  PMNode,
  { lang: string; spans: HighlightSpan[] }
>();

/** Compute syntax decorations for all fenced code blocks in `doc`. */
export function buildCodeBlockDecorations(
  doc: PMNode,
  missingLangs: Set<string>,
  failedLangs?: ReadonlySet<string>,
): DecorationSet {
  const decos: Decoration[] = [];
  let usedBytes = 0;

  doc.descendants((node, pos) => {
    if (node.type.name !== "codeBlock") return true;
    const lang = shikiLangFor(node.attrs.language);
    if (!lang) return false;
    const text = node.textContent;
    if (!text) return false;
    const bytes = utf8.encode(text).length;
    if (
      bytes > DOC_FENCE_HIGHLIGHT_MAX_BYTES ||
      usedBytes + bytes > DOC_HIGHLIGHT_MAX_BYTES
    ) {
      return false;
    }
    usedBytes += bytes;

    if (!highlightMod?.isLanguageLoaded(lang)) {
      if (!failedLangs?.has(lang)) missingLangs.add(lang);
      return false;
    }

    let cached = spanCache.get(node);
    if (!cached || cached.lang !== lang) {
      const spans = highlightMod.tokenizeSync(text, lang);
      if (spans === null) {
        if (!failedLangs?.has(lang)) missingLangs.add(lang);
        return false;
      }
      cached = { lang, spans };
      spanCache.set(node, cached);
    }

    const base = pos + 1;
    for (const s of cached.spans) {
      decos.push(
        Decoration.inline(base + s.from, base + s.to, { class: s.cls }),
      );
    }
    return false;
  });

  return decos.length > 0
    ? DecorationSet.create(doc, decos)
    : DecorationSet.empty;
}

/** Eagerly load Shiki grammars for `langs` (also useful in tests). */
export async function preloadCodeLanguages(
  langs: Iterable<string>,
): Promise<void> {
  const resolved = new Set<string>();
  for (const l of langs) {
    const id = shikiLangFor(l);
    if (id) resolved.add(id);
  }
  if (resolved.size === 0) return;
  const mod = await ensureHighlightModule();
  await mod.loadLanguages(resolved);
}

interface YUndoManagerLike {
  stopCapturing?: () => void;
}

function stopUndoCapturing(state: EditorState): void {
  for (const plugin of state.plugins) {
    const st = plugin.getState(state) as
      | { undoManager?: YUndoManagerLike }
      | undefined;
    if (typeof st?.undoManager?.stopCapturing === "function") {
      st.undoManager.stopCapturing();
      return;
    }
  }
}

/** Copy plain text using Clipboard API with execCommand fallback, preserving focus & selection direction. */
export async function copyCodeText(
  text: string,
  fallbackFocusEl?: HTMLElement | null,
): Promise<boolean> {
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  if (typeof document === "undefined") return false;
  const prevActive =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const sel =
    typeof window !== "undefined" && typeof window.getSelection === "function"
      ? window.getSelection()
      : null;
  const savedAnchor =
    sel && sel.rangeCount === 1 && sel.anchorNode && sel.focusNode
      ? {
          anchorNode: sel.anchorNode,
          anchorOffset: sel.anchorOffset,
          focusNode: sel.focusNode,
          focusOffset: sel.focusOffset,
        }
      : null;
  const savedRanges: Range[] = [];
  if (sel) {
    for (let i = 0; i < sel.rangeCount; i++) {
      try {
        savedRanges.push(sel.getRangeAt(i).cloneRange());
      } catch {
        // Ignore detached ranges.
      }
    }
  }

  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);

  // Restore focus BEFORE restoring DOM selection so focusing a button or editor
  // never clobbers the restored selection direction.
  const focusTarget =
    prevActive?.isConnected && prevActive !== document.body
      ? prevActive
      : fallbackFocusEl?.isConnected && fallbackFocusEl !== document.body
        ? fallbackFocusEl
        : null;
  if (focusTarget) {
    try {
      focusTarget.focus({ preventScroll: true });
    } catch {
      // Ignore focus errors.
    }
  }
  if (sel) {
    try {
      if (
        savedAnchor?.anchorNode.isConnected &&
        savedAnchor.focusNode.isConnected
      ) {
        if (typeof sel.setBaseAndExtent === "function") {
          sel.setBaseAndExtent(
            savedAnchor.anchorNode,
            savedAnchor.anchorOffset,
            savedAnchor.focusNode,
            savedAnchor.focusOffset,
          );
        } else if (
          typeof sel.collapse === "function" &&
          typeof sel.extend === "function"
        ) {
          sel.collapse(savedAnchor.anchorNode, savedAnchor.anchorOffset);
          sel.extend(savedAnchor.focusNode, savedAnchor.focusOffset);
        } else {
          sel.removeAllRanges();
          for (const r of savedRanges) {
            if (r.startContainer.isConnected && r.endContainer.isConnected) {
              sel.addRange(r);
            }
          }
        }
      } else {
        sel.removeAllRanges();
        for (const r of savedRanges) {
          if (r.startContainer.isConnected && r.endContainer.isConnected) {
            sel.addRange(r);
          }
        }
      }
    } catch {
      // Ignore selection restoration errors in detached DOMs.
    }
  }
  return ok;
}

function createSvg(
  cls: string,
  viewBox: string,
  strokeWidth: string,
  children: Array<{ tag: "path" | "rect"; attrs: Record<string, string> }>,
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  if (cls) svg.setAttribute("class", cls);
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", strokeWidth);
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const child of children) {
    const el = document.createElementNS(SVG_NS, child.tag);
    for (const [k, v] of Object.entries(child.attrs)) {
      el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }
  return svg;
}

const openMenuClosers = new Set<() => void>();
const modeSyncListeners = new Set<() => void>();

function closeOtherCodeMenus(except?: () => void): void {
  for (const closer of [...openMenuClosers]) {
    if (closer !== except) closer();
  }
}

/**
 * ProseMirror plugin providing Shiki syntax-highlighting decorations for
 * `codeBlock` nodes and notifying mounted NodeViews when `directEditing` flips.
 */
export function createDocCodeHighlightPlugin(): Plugin<DecorationSet> {
  const pendingLoad = new Set<string>();
  const inflight = new Set<string>();
  const failedLangs = new Set<string>();

  return new Plugin<DecorationSet>({
    key: DOC_CODE_HIGHLIGHT_KEY,
    state: {
      init(_cfg, state) {
        return buildCodeBlockDecorations(state.doc, pendingLoad, failedLangs);
      },
      apply(tr, prev, _oldState, newState) {
        if (tr.getMeta(DOC_CODE_REFRESH_META)) {
          for (const sync of modeSyncListeners) sync();
        }
        if (tr.docChanged || tr.getMeta(DOC_CODE_HIGHLIGHT_KEY)) {
          return buildCodeBlockDecorations(
            newState.doc,
            pendingLoad,
            failedLangs,
          );
        }
        return prev;
      },
    },
    props: {
      decorations(state) {
        return DOC_CODE_HIGHLIGHT_KEY.getState(state) ?? DecorationSet.empty;
      },
    },
    view(editorView) {
      let destroyed = false;

      const flushPending = () => {
        if (destroyed || pendingLoad.size === 0) return;
        const toLoad: string[] = [];
        for (const lang of pendingLoad) {
          if (!inflight.has(lang) && !failedLangs.has(lang)) {
            inflight.add(lang);
            toLoad.push(lang);
          }
        }
        pendingLoad.clear();
        if (toLoad.length === 0) return;
        void ensureHighlightModule()
          .then(async (mod) => {
            await mod.loadLanguages(toLoad);
            return mod;
          })
          .then((mod) => {
            let newlyLoaded = false;
            for (const lang of toLoad) {
              inflight.delete(lang);
              if (mod.isLanguageLoaded(lang)) {
                failedLangs.delete(lang);
                newlyLoaded = true;
              } else {
                failedLangs.add(lang);
              }
            }
            if (newlyLoaded && !destroyed && !editorView.isDestroyed) {
              editorView.dispatch(
                editorView.state.tr.setMeta(DOC_CODE_HIGHLIGHT_KEY, true),
              );
            }
          })
          .catch(() => {
            for (const lang of toLoad) {
              inflight.delete(lang);
              failedLangs.add(lang);
            }
          });
      };

      flushPending();

      return {
        update() {
          flushPending();
        },
        destroy() {
          destroyed = true;
        },
      };
    },
  });
}

/**
 * NodeView for `codeBlock` matching Design of Record v2 (`QqhbZpVqYjMYbZS4` v2):
 * - Pinned 36px header bar with searchable language picker (Edit mode) or
 *   static language label (Read-Only / Suggesting mode) + 1-click Copy button.
 * - Horizontal scroll strictly inside `<pre class="shiki oa-cb-pre">` with
 *   `contentDOM` on `<code>` so ProseMirror editing and Yjs stay 100% lossless.
 */
export function createDocCodeBlockNodeView(
  initialNode: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
  directEditingRef: MutableRefObject<boolean> | null,
): NodeView {
  let currentNode = initialNode;
  let menuOpen = false;
  let destroyed = false;
  let copySeq = 0;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let activeOptionIdx = -1;

  const isDirectEditing = (): boolean =>
    view.editable && (directEditingRef ? directEditingRef.current : true);

  const root = document.createElement("div");
  root.className = "oa-cb";
  root.setAttribute("data-code-block", "");

  const head = document.createElement("div");
  head.className = "oa-cb-head";
  head.contentEditable = "false";

  const langWrap = document.createElement("div");
  langWrap.className = "oa-cb-lang-wrap";

  const langBtn = document.createElement("button");
  langBtn.type = "button";
  langBtn.className = "oa-cb-lang-btn";
  langBtn.setAttribute("aria-haspopup", "listbox");
  langBtn.setAttribute("aria-expanded", "false");
  langBtn.setAttribute("aria-label", "Change code language");
  langBtn.setAttribute("data-cb-lang-btn", "");

  const langText = document.createElement("span");
  langText.className = "oa-cb-lang-text";
  langBtn.appendChild(langText);
  langBtn.appendChild(
    createSvg("oa-cb-chevron", "0 0 12 12", "1.6", [
      { tag: "path", attrs: { d: "M3 4.5L6 7.5L9 4.5" } },
    ]),
  );

  const langStatic = document.createElement("span");
  langStatic.className = "oa-cb-lang-static";
  langStatic.setAttribute("data-cb-lang-static", "");

  const menu = document.createElement("div");
  menu.className = "oa-cb-menu";
  menu.setAttribute("role", "dialog");
  menu.setAttribute("aria-label", "Select language");
  menu.setAttribute("data-cb-lang-menu", "");

  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.className = "oa-cb-search";
  searchInput.placeholder = "Search languages...";
  searchInput.setAttribute("aria-label", "Search languages");

  const listEl = document.createElement("div");
  listEl.className = "oa-cb-list";
  listEl.setAttribute("role", "listbox");

  menu.appendChild(searchInput);
  menu.appendChild(listEl);

  langWrap.appendChild(langBtn);
  langWrap.appendChild(langStatic);
  langWrap.appendChild(menu);

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "oa-cb-copy";
  copyBtn.setAttribute("aria-label", "Copy code");
  copyBtn.setAttribute("data-cb-copy", "");
  copyBtn.appendChild(
    createSvg("icon-copy", "0 0 16 16", "1.5", [
      {
        tag: "rect",
        attrs: { x: "5.5", y: "5.5", width: "8", height: "8", rx: "1.5" },
      },
      {
        tag: "path",
        attrs: {
          d: "M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5",
        },
      },
    ]),
  );
  copyBtn.appendChild(
    createSvg("icon-check", "0 0 16 16", "1.8", [
      { tag: "path", attrs: { d: "M3.2 8.5l3 3 6.6-7" } },
    ]),
  );
  const copyLabel = document.createElement("span");
  copyLabel.className = "copy-label";
  copyLabel.textContent = "Copy";
  copyBtn.appendChild(copyLabel);

  const copyStatus = document.createElement("span");
  copyStatus.className = "oa-cb-sr-only";
  copyStatus.setAttribute("role", "status");
  copyStatus.setAttribute("aria-live", "polite");
  copyStatus.setAttribute("data-cb-copy-status", "");

  head.appendChild(langWrap);
  head.appendChild(copyBtn);
  head.appendChild(copyStatus);

  const pre = document.createElement("pre");
  pre.className = "shiki oa-cb-pre";
  const codeEl = document.createElement("code");
  pre.appendChild(codeEl);

  root.appendChild(head);
  root.appendChild(pre);

  const syncLanguageDisplay = () => {
    const raw = currentNode.attrs.language;
    const norm = normalizeCodeLang(raw);
    const label = codeLangLabel(raw);
    root.setAttribute("data-lang", norm);
    langText.textContent = label;
    langStatic.textContent = label;
    if (typeof raw === "string" && raw.trim()) {
      codeEl.className = `language-${raw.trim()}`;
    } else {
      codeEl.removeAttribute("class");
    }
  };

  const closeMenu = (restoreFocus = false) => {
    if (!menuOpen) return;
    menuOpen = false;
    activeOptionIdx = -1;
    menu.classList.remove("is-open");
    langBtn.setAttribute("aria-expanded", "false");
    openMenuClosers.delete(closeMenu);
    if (restoreFocus && langBtn.isConnected && isDirectEditing()) {
      langBtn.focus();
    }
  };

  const syncMode = () => {
    const editable = isDirectEditing();
    root.setAttribute("data-cb-editable", editable ? "true" : "false");
    if (!editable) closeMenu(false);
  };

  const applyLanguage = (langId: string) => {
    if (!isDirectEditing() || view.isDestroyed) {
      closeMenu(false);
      return;
    }
    const pos = getPos();
    if (typeof pos !== "number") {
      closeMenu(false);
      return;
    }
    const liveNode = view.state.doc.nodeAt(pos);
    if (liveNode?.type.name !== "codeBlock") {
      closeMenu(false);
      return;
    }
    const nextAttr = codeLangAttr(langId);
    if ((liveNode.attrs.language ?? null) !== nextAttr) {
      stopUndoCapturing(view.state);
      view.dispatch(
        view.state.tr.setNodeMarkup(pos, undefined, {
          ...liveNode.attrs,
          language: nextAttr,
        }),
      );
    }
    closeMenu(true);
  };

  const renderOptions = (filter: string) => {
    const currentId = normalizeCodeLang(currentNode.attrs.language);
    const matches = filterCodeLanguages(filter);
    listEl.replaceChildren();
    activeOptionIdx = -1;

    if (matches.length === 0) {
      const empty = document.createElement("div");
      empty.className = "oa-cb-empty";
      empty.textContent = "No matching language";
      listEl.appendChild(empty);
      return;
    }

    let lastGroup = "";
    for (const item of matches) {
      if (item.group !== lastGroup) {
        lastGroup = item.group;
        const groupEl = document.createElement("div");
        groupEl.className = "oa-cb-group";
        groupEl.textContent = lastGroup;
        listEl.appendChild(groupEl);
      }
      const opt = document.createElement("button");
      opt.type = "button";
      opt.className = "oa-cb-opt";
      opt.setAttribute("role", "option");
      opt.setAttribute("data-lang-id", item.id);
      opt.setAttribute("aria-selected", String(item.id === currentId));

      const span = document.createElement("span");
      span.textContent = item.label;
      opt.appendChild(span);
      opt.appendChild(
        createSvg("oa-cb-opt-check", "0 0 16 16", "2", [
          { tag: "path", attrs: { d: "M3.2 8.5l3 3 6.6-7" } },
        ]),
      );

      // WebKit/iOS touch safety: never preventDefault on touch pointerdown.
      opt.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "mouse") e.preventDefault();
      });
      opt.addEventListener("click", (e) => {
        e.stopPropagation();
        applyLanguage(item.id);
      });
      listEl.appendChild(opt);
    }
  };

  const openMenu = () => {
    if (!isDirectEditing()) return;
    closeOtherCodeMenus(closeMenu);
    menuOpen = true;
    searchInput.value = "";
    renderOptions("");
    menu.classList.add("is-open");
    langBtn.setAttribute("aria-expanded", "true");
    openMenuClosers.add(closeMenu);
    searchInput.focus();
  };

  const highlightOption = (idx: number) => {
    const opts = listEl.querySelectorAll<HTMLButtonElement>(".oa-cb-opt");
    if (opts.length === 0) return;
    const clamped = ((idx % opts.length) + opts.length) % opts.length;
    activeOptionIdx = clamped;
    opts.forEach((o, i) => {
      if (i === clamped) {
        o.setAttribute("data-active", "true");
        o.scrollIntoView?.({ block: "nearest" });
      } else {
        o.removeAttribute("data-active");
      }
    });
  };

  // WebKit/iOS touch safety: only suppress focus theft for desktop mouse pointers.
  langBtn.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse") e.preventDefault();
  });
  langBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (menuOpen) closeMenu(false);
    else openMenu();
  });

  searchInput.addEventListener("input", () => {
    renderOptions(searchInput.value);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    }
    const opts = listEl.querySelectorAll<HTMLButtonElement>(".oa-cb-opt");
    if (e.key === "ArrowDown" && opts.length > 0) {
      e.preventDefault();
      highlightOption(activeOptionIdx + 1);
    } else if (e.key === "ArrowUp" && opts.length > 0) {
      e.preventDefault();
      highlightOption(
        activeOptionIdx <= 0 ? opts.length - 1 : activeOptionIdx - 1,
      );
    } else if (e.key === "Enter" && opts.length > 0) {
      e.preventDefault();
      const target = opts[activeOptionIdx >= 0 ? activeOptionIdx : 0];
      const id = target?.getAttribute("data-lang-id");
      if (id) applyLanguage(id);
    }
  });
  menu.addEventListener("click", (e) => e.stopPropagation());

  const resetCopyUi = () => {
    copyBtn.removeAttribute("data-copied");
    copyBtn.removeAttribute("data-copy-error");
    copyLabel.textContent = "Copy";
    copyBtn.setAttribute("aria-label", "Copy code");
    copyStatus.textContent = "";
  };

  copyBtn.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse") e.preventDefault();
  });
  copyBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const rawText = currentNode.textContent;
    const seq = ++copySeq;
    // Optimistic immediate Copied confirmation per DoR v2 & AGENTS.md.
    copyBtn.removeAttribute("data-copy-error");
    copyBtn.setAttribute("data-copied", "true");
    copyLabel.textContent = "Copied";
    copyBtn.setAttribute("aria-label", "Copied");
    copyStatus.textContent = "Copied to clipboard";
    if (copyTimer !== null) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
    void copyCodeText(rawText, copyBtn).then((ok) => {
      if (destroyed || seq !== copySeq) return;
      if (!ok) {
        copyBtn.removeAttribute("data-copied");
        copyBtn.setAttribute("data-copy-error", "true");
        copyLabel.textContent = "Copy failed";
        copyBtn.setAttribute("aria-label", "Copy failed");
        copyStatus.textContent = "Copy failed";
      }
      copyTimer = setTimeout(() => {
        copyTimer = null;
        if (!destroyed && seq === copySeq) resetCopyUi();
      }, COPY_RESET_MS);
    });
  });

  const onDocClick = (e: MouseEvent) => {
    if (!menuOpen) return;
    const target = e.target;
    if (target instanceof globalThis.Node && langWrap.contains(target)) return;
    closeMenu(false);
  };
  const onDocKeyDown = (e: KeyboardEvent) => {
    if (menuOpen && e.key === "Escape") {
      e.preventDefault();
      closeMenu(true);
    }
  };
  document.addEventListener("click", onDocClick);
  document.addEventListener("keydown", onDocKeyDown);
  modeSyncListeners.add(syncMode);

  syncLanguageDisplay();
  syncMode();

  return {
    dom: root,
    contentDOM: codeEl,
    update(updated: PMNode) {
      if (updated.type !== currentNode.type) return false;
      currentNode = updated;
      syncLanguageDisplay();
      syncMode();
      return true;
    },
    stopEvent(event: Event) {
      const target = event.target;
      return target instanceof globalThis.Node && head.contains(target);
    },
    ignoreMutation(mutation) {
      if (mutation.type === "selection") return false;
      return !codeEl.contains(mutation.target);
    },
    destroy() {
      destroyed = true;
      closeMenu(false);
      if (copyTimer !== null) {
        clearTimeout(copyTimer);
        copyTimer = null;
      }
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onDocKeyDown);
      modeSyncListeners.delete(syncMode);
    },
  };
}
