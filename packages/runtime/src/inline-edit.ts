import {
  BLOCK_ID_RE,
  type BridgeInlineEditPatch,
  INLINE_EDIT_FORBIDDEN_TAGS,
  INLINE_EDIT_LIMITS,
  INLINE_EDIT_MARKDOWN_BLOCK_KINDS,
  INLINE_EDIT_SAFE_TAGS,
  type InlineEditLocator,
  type InlineEditMarkdownBlockKind,
  type InlineEditRemoteFocusEntry,
  inlineEditLocatorKey,
} from "@oa/shared";
import { isRuntimeStampedBlockId } from "./block-ids.js";
import type { Bridge } from "./bridge.js";
import type { ThemeSource } from "./comments.js";

const HTML_NS = "http://www.w3.org/1999/xhtml";
const SAFE_TAGS: ReadonlySet<string> = new Set(INLINE_EDIT_SAFE_TAGS);
const FORBIDDEN_TAGS: ReadonlySet<string> = new Set(INLINE_EDIT_FORBIDDEN_TAGS);
const EXTRA_FORBIDDEN_ANCESTORS: ReadonlySet<string> = new Set([
  "pre",
  "code",
  "a",
]);
const MD_BLOCK_KINDS: ReadonlySet<string> = new Set(
  INLINE_EDIT_MARKDOWN_BLOCK_KINDS,
);
const SINGLE_LINE_HTML_TAGS: ReadonlySet<string> = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "span",
  "td",
  "th",
  "dt",
  "dd",
  "figcaption",
]);
const EVENT_HANDLER_ATTR_RE = /^on[a-z]/i;
const PROTECTED_WIDGET_TAGS: ReadonlySet<string> = new Set([
  "svg",
  "canvas",
  "button",
  "input",
  "textarea",
  "select",
  "iframe",
  "object",
  "embed",
  "video",
  "audio",
]);
const BLOCKED_INPUT_TYPES: ReadonlySet<string> = new Set([
  "formatBold",
  "formatItalic",
  "formatUnderline",
  "formatStrikeThrough",
  "formatSuperscript",
  "formatSubscript",
  "formatJustifyFull",
  "formatJustifyCenter",
  "formatJustifyRight",
  "formatJustifyLeft",
  "formatIndent",
  "formatOutdent",
  "formatRemove",
  "formatSetBlockTextDirection",
  "formatSetInlineTextDirection",
  "formatBackColor",
  "formatFontColor",
  "formatFontName",
  "insertLink",
  "insertOrderedList",
  "insertUnorderedList",
  "insertHorizontalRule",
  "insertFromDrop",
  "insertFromPasteAsQuotation",
]);

const LEAF_ATTR = "data-oa-inline-leaf";
const MOBILE_MIN_FONT_ATTR = "data-oa-inline-min-font";
const MOBILE_MIN_FONT_MEDIA =
  "(pointer: coarse), (hover: none), (max-width: 767px)";
const REMOTE_FOCUS_ATTR = "data-oa-inline-remote-focus";
const PROTECTED_ATTR = "data-oa-inline-protected";
const OVERLAY_ATTR = "data-oa-inline-edit-overlay";
const STYLE_FALLBACK_ATTR = "data-oa-inline-edit-style";
const LOCAL_DEBOUNCE_MS = 180;
const SLIDE_NAV_KEYS: ReadonlySet<string> = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  " ",
  "Spacebar",
  "Home",
  "End",
  "Backspace",
  "PageUp",
  "PageDown",
]);
const SLIDE_CHROME_IDS: ReadonlySet<string> = new Set([
  "os-hud",
  "os-cur",
  "os-total",
]);

function isSlideChrome(el: Element): boolean {
  return SLIDE_CHROME_IDS.has(el.id) || el.classList.contains("os-counter");
}

function findSlideStage(): {
  stage: HTMLElement;
  selector: string;
  isOsFrame: boolean;
} | null {
  if (typeof document === "undefined" || !document.body) return null;
  const candidate = document.querySelector<HTMLElement>(
    "#os-frame.os-frame[data-osd-canvas], #os-frame",
  );
  if (candidate) {
    const pages = candidate.querySelectorAll<HTMLElement>(":scope > .os-page");
    if (pages.length > 0) {
      return {
        stage: candidate,
        selector: ":scope > .os-page",
        isOsFrame: true,
      };
    }
  }
  for (const selector of [
    "[data-slide-id]",
    "[data-slide]",
    ".slide",
  ] as const) {
    const nodes = Array.from(document.querySelectorAll<HTMLElement>(selector));
    if (nodes.length === 0) continue;
    const parent = nodes[0]?.parentElement;
    if (!parent || !nodes.every((el) => el.parentElement === parent)) continue;
    if (nodes.some((el) => el.hidden)) {
      return {
        stage: parent,
        selector: `:scope > ${selector}`,
        isOsFrame: false,
      };
    }
  }
  return null;
}

function getActiveSlidePage(info: {
  stage: HTMLElement;
  selector: string;
}): HTMLElement | null {
  const pages = Array.from(
    info.stage.querySelectorAll<HTMLElement>(info.selector),
  );
  const visible = pages.filter((page) => !page.hidden);
  return visible.length === 1 ? (visible[0] as HTMLElement) : null;
}

const normalizeNewlines = (text: string): string =>
  text.replace(/\r\n?/g, "\n");

function hasEventHandlerAttr(el: Element): boolean {
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes[i];
    if (attr && EVENT_HANDLER_ATTR_RE.test(attr.name)) return true;
  }
  return false;
}

function isProtectedMarker(el: Element): boolean {
  if (
    el.hasAttribute("data-oa-ask") ||
    el.hasAttribute("data-oa-slot") ||
    el.hasAttribute("data-oa-readonly") ||
    el.hasAttribute("data-oa-chrome") ||
    el.hasAttribute("data-oa-comment-marker")
  ) {
    return true;
  }
  const ce = el.getAttribute("contenteditable")?.trim().toLowerCase();
  if (ce === "false") return true;
  const oe = el.getAttribute("data-oa-editable")?.trim().toLowerCase();
  if (oe === "false") return true;
  if (
    el.classList.contains("oa-codeblock") ||
    el.classList.contains("mermaid") ||
    isSlideChrome(el)
  )
    return true;
  return false;
}

function hasOnlyTextChildNodes(el: Element): boolean {
  const nodes = el.childNodes;
  if (nodes.length === 0) return false;
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i]?.nodeType !== 3 /* Node.TEXT_NODE */) return false;
  }
  return (el.textContent ?? "").trim().length > 0;
}

export interface SafeLeafOptions {
  format: "html" | "markdown";
  scriptMutated?: ReadonlySet<Element> | WeakSet<Element>;
}

/**
 * Determines whether `el` is a safe leaf text element eligible for surgical
 * `contentEditable="plaintext-only"` inline editing (#4143).
 */
export function isSafeLeafTextElement(
  el: Element,
  opts: SafeLeafOptions,
): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.namespaceURI !== HTML_NS) return false;
  const tag = el.localName.toLowerCase();
  if (!SAFE_TAGS.has(tag)) return false;
  if (opts.format === "markdown") {
    // In rendered Markdown, only annotated blocks or classic text blocks are
    // eligible (skip layout wrappers like <div class="oa-doc">).
    const hasMdMeta =
      el.hasAttribute("data-oa-md-line") && el.hasAttribute("data-oa-md-kind");
    if (!hasMdMeta && (tag === "div" || tag === "span")) return false;
  }
  if (isProtectedMarker(el) || hasEventHandlerAttr(el)) return false;
  if (opts.scriptMutated?.has(el)) return false;

  // Walk every ancestor up to documentElement.
  for (let cur = el.parentElement; cur; cur = cur.parentElement) {
    const pTag = cur.localName.toLowerCase();
    if (cur.namespaceURI !== HTML_NS) return false;
    if (FORBIDDEN_TAGS.has(pTag) || EXTRA_FORBIDDEN_ANCESTORS.has(pTag)) {
      return false;
    }
    if (isProtectedMarker(cur) || hasEventHandlerAttr(cur)) return false;
    if (opts.scriptMutated?.has(cur)) return false;
  }

  return hasOnlyTextChildNodes(el);
}

/**
 * Computes the exact deterministic structural path (`body > ... > tag:nth-of-type(n)`)
 * expected by Slice 1's `applyHtmlInlinePatches`.
 */
export function computeElementPath(el: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur) {
    const tag = cur.localName.toLowerCase();
    if (tag === "body") {
      parts.push("body");
      break;
    }
    if (tag === "html") {
      parts.push("html");
      break;
    }
    const parent: Element | null = cur.parentElement;
    let nth = 1;
    if (parent) {
      for (
        let sib = parent.firstElementChild;
        sib;
        sib = sib.nextElementSibling
      ) {
        if (sib === cur) break;
        if (sib.localName.toLowerCase() === tag) nth++;
      }
    }
    parts.push(`${tag}:nth-of-type(${nth})`);
    cur = parent;
  }
  return parts.reverse().join(" > ");
}

function inferMarkdownBlockKind(el: Element): InlineEditMarkdownBlockKind {
  const explicit = el.getAttribute("data-oa-md-kind");
  if (explicit && MD_BLOCK_KINDS.has(explicit)) {
    return explicit as InlineEditMarkdownBlockKind;
  }
  const tag = el.localName.toLowerCase();
  if (/^h[1-6]$/.test(tag)) return "heading";
  if (tag === "li") return "list_item";
  if (tag === "td" || tag === "th") return "table_cell";
  if (tag === "blockquote" || el.closest("blockquote")) return "blockquote";
  if (el.closest("li")) return "list_item";
  return "paragraph";
}

function escapeAttrVal(v: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(v);
  }
  return v.replace(/([.:\\"[\]])/g, "\\$1");
}

/**
 * Computes the exact Slice 1 `InlineEditLocator` for a safe leaf element.
 * - For HTML: prefers genuine author-supplied `data-oa-id` (ignoring runtime-stamped
 *   comment IDs from `block-ids.ts`), otherwise uses canonical `element_path`.
 * - For Markdown: uses `markdown_block` with `line`, `blockKind`, and `occurrence`
 *   disambiguation when duplicate text exists on the same line or document.
 */
export function buildInlineEditLocator(
  el: HTMLElement,
  format: "html" | "markdown",
  allLeaves: readonly HTMLElement[],
  beforeText: string,
): InlineEditLocator {
  if (format === "markdown") {
    const lineRaw = el.getAttribute("data-oa-md-line");
    const line =
      lineRaw && /^[1-9]\d{0,5}$/.test(lineRaw) ? Number(lineRaw) : undefined;
    const blockKind = inferMarkdownBlockKind(el);
    if (line !== undefined) {
      let sameLineMatches = 0;
      let occurrence = 0;
      for (const other of allLeaves) {
        const otherLine = other.getAttribute("data-oa-md-line");
        if (otherLine !== lineRaw) continue;
        const otherText = normalizeNewlines(other.textContent ?? "");
        if (other === el) {
          occurrence = sameLineMatches;
          sameLineMatches++;
        } else if (otherText.includes(beforeText)) {
          sameLineMatches++;
        }
      }
      return {
        kind: "markdown_block",
        line,
        blockKind,
        ...(sameLineMatches > 1 ? { occurrence } : {}),
      };
    }

    // Fallback when rendered Markdown lacks `data-oa-md-line`: disambiguate by occurrence.
    let sameKindMatches = 0;
    let occurrence = 0;
    for (const other of allLeaves) {
      if (inferMarkdownBlockKind(other) !== blockKind) continue;
      const otherText = normalizeNewlines(other.textContent ?? "");
      if (other === el) {
        occurrence = sameKindMatches;
        sameKindMatches++;
      } else if (otherText.includes(beforeText)) {
        sameKindMatches++;
      }
    }
    return {
      kind: "markdown_block",
      blockKind,
      ...(sameKindMatches > 1 ? { occurrence } : {}),
    };
  }

  const rawOaId = el.getAttribute("data-oa-id");
  if (
    rawOaId &&
    BLOCK_ID_RE.test(rawOaId) &&
    !isRuntimeStampedBlockId(el) &&
    el.ownerDocument
  ) {
    const matches = Array.from(
      el.ownerDocument.querySelectorAll(
        `[data-oa-id="${escapeAttrVal(rawOaId)}"]`,
      ),
    ).filter((n) => !isRuntimeStampedBlockId(n));
    const idx = matches.indexOf(el);
    if (idx >= 0) {
      return {
        kind: "oa_id",
        oaId: rawOaId,
        ...(matches.length > 1 ? { occurrence: idx } : {}),
      };
    }
  }

  return {
    kind: "element_path",
    path: computeElementPath(el),
  };
}

/** Collects all safe leaf text elements under `root`. */
export function collectEditableLeaves(
  root: Element,
  opts: SafeLeafOptions,
): HTMLElement[] {
  const searchRoot =
    opts.format === "markdown"
      ? (root.querySelector("article.oa-doc") ?? root)
      : root;
  const out: HTMLElement[] = [];
  const doc = searchRoot.ownerDocument;
  const walker = doc.createTreeWalker(searchRoot, 1 /* SHOW_ELEMENT */, {
    acceptNode(node) {
      const el = node as Element;
      const tag = el.localName.toLowerCase();
      if (
        el.namespaceURI !== HTML_NS ||
        FORBIDDEN_TAGS.has(tag) ||
        EXTRA_FORBIDDEN_ANCESTORS.has(tag) ||
        isProtectedMarker(el) ||
        hasEventHandlerAttr(el) ||
        opts.scriptMutated?.has(el)
      ) {
        return 2 /* FILTER_REJECT */;
      }
      return 1 /* FILTER_ACCEPT */;
    },
  });

  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n as Element;
    if (isSafeLeafTextElement(el, opts)) {
      out.push(el);
    }
  }
  return out;
}

/** Collects top-level protected non-editable widgets under `root` for hover/click hints. */
export function collectProtectedElements(
  root: Element,
  scriptMutated?: ReadonlySet<Element> | WeakSet<Element>,
): Element[] {
  const out: Element[] = [];
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 1 /* SHOW_ELEMENT */, {
    acceptNode(node) {
      const el = node as Element;
      const tag = el.localName.toLowerCase();
      if (
        tag === "script" ||
        tag === "style" ||
        tag === "noscript" ||
        tag === "template" ||
        el.hasAttribute("data-oa-chrome")
      ) {
        return 2 /* FILTER_REJECT */;
      }
      const isProtectedWidget =
        PROTECTED_WIDGET_TAGS.has(tag) ||
        el.classList.contains("oa-codeblock") ||
        el.classList.contains("mermaid") ||
        isSlideChrome(el) ||
        el.hasAttribute("data-oa-readonly") ||
        el.getAttribute("data-oa-editable")?.trim().toLowerCase() === "false" ||
        scriptMutated?.has(el);
      if (isProtectedWidget) {
        out.push(el);
        // Do not descend into an already-marked protected widget subtree.
        return 2 /* FILTER_REJECT */;
      }
      return 3 /* FILTER_SKIP */;
    },
  });
  while (walker.nextNode()) {
    // collected in acceptNode
  }
  return out;
}

function pageCss(theme: "light" | "dark"): string {
  const accent = theme === "dark" ? "#7f9cff" : "#2350d0";
  const collab = theme === "dark" ? "#2dd4bf" : "#0d9488";
  const borderStrong = theme === "dark" ? "#676e78" : "#848b95";
  return `
[${LEAF_ATTR}]{cursor:text;border-radius:6px;transition:background 120ms ease,box-shadow 120ms ease,outline-color 120ms ease}
[${LEAF_ATTR}]:hover{background:color-mix(in srgb,${accent} 6%,transparent);outline:1px dashed ${accent};outline-offset:2px}
[${LEAF_ATTR}]:focus{outline:1.5px solid ${accent};outline-offset:2px;box-shadow:0 0 0 3px color-mix(in srgb,${accent} 16%,transparent)}
[${REMOTE_FOCUS_ATTR}]{outline:1.5px solid var(--oa-remote-color,${collab});outline-offset:2px;background:color-mix(in srgb,var(--oa-remote-color,${collab}) 7%,transparent)}
[${PROTECTED_ATTR}]{cursor:not-allowed}
[${PROTECTED_ATTR}]:hover{outline:1px dashed ${borderStrong};outline-offset:2px}
@media ${MOBILE_MIN_FONT_MEDIA}{[${LEAF_ATTR}][${MOBILE_MIN_FONT_ATTR}][contenteditable]:not([contenteditable="false"]){font-size:max(16px,1em)!important}}
@media print{[${LEAF_ATTR}],[${REMOTE_FOCUS_ATTR}],[${PROTECTED_ATTR}]{outline:none!important;box-shadow:none!important;background:transparent!important}}
`;
}

const HINT_CSS = `
:host{all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483640}
.hint{position:fixed;display:none;align-items:center;gap:6px;padding:4px 9px;border-radius:6px;background:#ffffff;border:1px solid #bec4cd;color:#454c56;font:500 11.5px/1.35 "Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 6px 18px rgba(20,24,30,.12);white-space:nowrap;max-width:calc(100vw - 16px);overflow:hidden;text-overflow:ellipsis}
.hint.show{display:inline-flex}
.hint.dark{background:#1c1f23;border-color:#3b414a;color:#b7bdc6;box-shadow:0 8px 24px rgba(0,0,0,.44)}
.lock{width:11px;height:11px;flex:none}
.remote-tags{position:fixed;inset:0;pointer-events:none}
.remote-tag{position:fixed;display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;color:#ffffff;font:600 10.5px/1.3 "Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;white-space:nowrap;box-shadow:0 2px 6px rgba(20,24,30,.14);max-width:calc(100vw - 16px);overflow:hidden;text-overflow:ellipsis}
`;

function supportsPlaintextOnly(el: HTMLElement): boolean {
  try {
    el.setAttribute("contenteditable", "plaintext-only");
    return el.contentEditable === "plaintext-only";
  } catch {
    return false;
  }
}

function insertPlainTextAtSelection(el: HTMLElement, text: string): void {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  const sel = win?.getSelection();
  if (sel && sel.rangeCount > 0) {
    const range = sel.getRangeAt(0);
    if (el.contains(range.commonAncestorContainer)) {
      range.deleteContents();
      const textNode = doc.createTextNode(text);
      range.insertNode(textNode);
      range.setStartAfter(textNode);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      el.normalize();
      return;
    }
  }
  el.textContent = (el.textContent ?? "") + text;
}

/** Ensures an edited leaf keeps strictly plain text nodes (never injected child tags). */
function normalizeLeafPlainText(el: HTMLElement, singleLine: boolean): string {
  let raw = normalizeNewlines(el.textContent ?? "");
  if (singleLine) raw = raw.replace(/\n+/g, " ");
  raw = raw.replaceAll("\u0000", "");
  let hasNonText = false;
  for (let i = 0; i < el.childNodes.length; i++) {
    if (el.childNodes[i]?.nodeType !== 3) {
      hasNonText = true;
      break;
    }
  }
  if (hasNonText) {
    el.textContent = raw;
  }
  return raw;
}

function isMobileOrCoarseViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    try {
      if (window.matchMedia(MOBILE_MIN_FONT_MEDIA).matches) return true;
    } catch {
      // fall through to viewport width check
    }
  }
  return (
    typeof window.innerWidth === "number" &&
    window.innerWidth > 0 &&
    window.innerWidth <= 767
  );
}

interface SavedInlineFontSize {
  value: string;
  priority: string;
  hadStyleAttr: boolean;
}

interface LeafState {
  el: HTMLElement;
  leafId: string;
  locator: InlineEditLocator;
  locatorKey: string;
  lastSentText: string;
  prevContentEditable: string | null;
  singleLine: boolean;
  mobileFontOverride: SavedInlineFontSize | null;
}

function tableCellCoordinates(
  el: Element,
): { row: number; col: number } | null {
  const rowEl = el.parentElement;
  if (rowEl?.localName.toLowerCase() !== "tr") return null;
  let col = 0;
  let foundCol = false;
  for (let sib = rowEl.firstElementChild; sib; sib = sib.nextElementSibling) {
    if (sib === el) {
      foundCol = true;
      break;
    }
    const tag = sib.localName.toLowerCase();
    if (tag === "td" || tag === "th") col++;
  }
  if (!foundCol) return null;
  const table = rowEl.closest("table");
  if (!table) return { row: 0, col };
  const rows: Element[] = Array.from(table.querySelectorAll("tr"));
  const row = rows.indexOf(rowEl);
  return { row: row >= 0 ? row : 0, col };
}

function canonicalLeafId(
  el: HTMLElement,
  locator: InlineEditLocator,
  baseKey: string,
  seen: Set<string>,
): string {
  let id = baseKey;
  if (locator.kind === "markdown_block" && locator.blockKind === "table_cell") {
    const coords = tableCellCoordinates(el);
    if (coords !== null) {
      id =
        locator.line !== undefined
          ? `markdown_block:${locator.line}:table_cell:c${coords.col}`
          : `markdown_block::table_cell:r${coords.row}:c${coords.col}`;
    }
  }
  if (seen.has(id)) {
    let idx = 1;
    while (seen.has(`${id}:i${idx}`)) idx++;
    id = `${id}:i${idx}`;
  }
  seen.add(id);
  return id;
}

export interface InlineEditRuntime {
  isActive(): boolean;
  setActive(active: boolean): void;
  flush(requestId?: string): void;
  dispose(): void;
}

export function createInlineEdit(
  bridge: Pick<Bridge, "on" | "send" | "appOrigin">,
  format: "html" | "markdown",
  signal?: AbortSignal,
  theme?: ThemeSource,
): InlineEditRuntime {
  if (signal?.aborted) {
    return {
      isActive: () => false,
      setActive: () => {},
      flush: () => {},
      dispose: () => {},
    };
  }
  let active = false;
  let disposed = false;
  let plaintextSupported: boolean | null = null;
  const leaves = new Map<HTMLElement, LeafState>();
  const leavesById = new Map<string, LeafState>();
  const leavesByLocatorKey = new Map<string, LeafState[]>();
  const protectedEls = new Set<Element>();
  const dirty = new Set<HTMLElement>();
  const oversizedLeaves = new Set<HTMLElement>();
  let dirtySignaled = false;
  let localTimer: ReturnType<typeof setTimeout> | undefined;
  let adoptedSheet: CSSStyleSheet | null = null;
  let fallbackStyle: HTMLStyleElement | null = null;
  let overlayHost: HTMLDivElement | null = null;
  let hintEl: HTMLDivElement | null = null;
  let remoteTagLayer: HTMLDivElement | null = null;
  let remoteFocusEntries: InlineEditRemoteFocusEntry[] = [];
  let pinnedHintTarget: Element | null = null;
  let activeEditable: HTMLElement | null = null;
  let internalDomWrite = false;
  let mobileMediaQuery: MediaQueryList | null = null;
  let slideStage: {
    stage: HTMLElement;
    selector: string;
    isOsFrame: boolean;
  } | null = null;
  let activeSlidePage: HTMLElement | null = null;
  let slideObserver: MutationObserver | null = null;
  const scriptMutated = new WeakSet<Element>();
  let mutationObserver: MutationObserver | null = null;

  const currentTheme = (): "light" | "dark" => theme?.get() ?? "light";

  // Track dynamically script-mutated nodes on HTML pages after DOMContentLoaded.
  const startMutationTracking = () => {
    if (
      disposed ||
      format !== "html" ||
      typeof MutationObserver === "undefined" ||
      !document.body ||
      mutationObserver
    ) {
      return;
    }
    mutationObserver = new MutationObserver((records) => {
      if (internalDomWrite) return;
      for (const rec of records) {
        const targetEl =
          rec.target.nodeType === 1
            ? (rec.target as Element)
            : rec.target.parentElement;
        if (!targetEl || targetEl.closest("[data-oa-chrome]")) continue;
        if (
          activeEditable &&
          (targetEl === activeEditable || activeEditable.contains(targetEl))
        ) {
          continue;
        }
        if (rec.type === "childList") {
          for (const added of Array.from(rec.addedNodes)) {
            if (added.nodeType === 1) {
              const el = added as Element;
              if (!el.hasAttribute("data-oa-chrome")) scriptMutated.add(el);
            } else if (targetEl !== document.body) {
              scriptMutated.add(targetEl);
            }
          }
        } else if (rec.type === "characterData" && targetEl !== document.body) {
          scriptMutated.add(targetEl);
        }
      }
    });
    mutationObserver.observe(document.body, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  };

  if (format === "html") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", startMutationTracking, {
        once: true,
      });
    } else {
      startMutationTracking();
    }
  }

  const applyStyles = () => {
    const css = pageCss(currentTheme());
    try {
      if (!adoptedSheet) {
        adoptedSheet = new CSSStyleSheet();
        adoptedSheet.replaceSync(css);
        document.adoptedStyleSheets = [
          ...document.adoptedStyleSheets,
          adoptedSheet,
        ];
      } else {
        adoptedSheet.replaceSync(css);
      }
    } catch {
      // Fallback for environments without constructable stylesheets (e.g. jsdom).
      if (!fallbackStyle) {
        fallbackStyle = document.createElement("style");
        fallbackStyle.setAttribute("data-oa-chrome", "");
        fallbackStyle.setAttribute(STYLE_FALLBACK_ATTR, "");
        document.head?.appendChild(fallbackStyle);
      }
      fallbackStyle.textContent = css;
    }
    if (hintEl) {
      hintEl.classList.toggle("dark", currentTheme() === "dark");
    }
  };

  const removeStyles = () => {
    if (adoptedSheet) {
      try {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
          (s) => s !== adoptedSheet,
        );
      } catch {
        // ignore
      }
      adoptedSheet = null;
    }
    if (fallbackStyle) {
      fallbackStyle.remove();
      fallbackStyle = null;
    }
  };

  const ensureOverlay = () => {
    if (overlayHost) return;
    overlayHost = document.createElement("div");
    overlayHost.setAttribute("data-oa-chrome", "");
    overlayHost.setAttribute(OVERLAY_ATTR, "");
    const shadow = overlayHost.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = HINT_CSS;
    hintEl = document.createElement("div");
    hintEl.className = `hint${currentTheme() === "dark" ? " dark" : ""}`;
    hintEl.setAttribute("role", "status");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "lock");
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("x", "3.5");
    rect.setAttribute("y", "7.5");
    rect.setAttribute("width", "9");
    rect.setAttribute("height", "6");
    rect.setAttribute("rx", "1.2");
    rect.setAttribute("fill", "none");
    rect.setAttribute("stroke", "currentColor");
    rect.setAttribute("stroke-width", "1.4");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M5.5 7.5V5.3a2.5 2.5 0 0 1 5 0v2.2");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.4");
    path.setAttribute("stroke-linecap", "round");
    svg.append(rect, path);
    const label = document.createElement("span");
    label.textContent = "Protected element · use Ask Agent";
    hintEl.append(svg, label);
    remoteTagLayer = document.createElement("div");
    remoteTagLayer.className = "remote-tags";
    shadow.append(style, remoteTagLayer, hintEl);
    document.documentElement.appendChild(overlayHost);
  };

  const hideHint = () => {
    pinnedHintTarget = null;
    hintEl?.classList.remove("show");
  };

  const showHintFor = (target: Element) => {
    if (!active || !hintEl) return;
    const rect = target.getBoundingClientRect();
    const vw = window.innerWidth || 800;
    const left = Math.max(8, Math.min(rect.left, vw - 260));
    const top = Math.max(8, rect.top > 34 ? rect.top - 30 : rect.bottom + 6);
    hintEl.style.left = `${left}px`;
    hintEl.style.top = `${top}px`;
    hintEl.classList.add("show");
  };

  const removeOverlay = () => {
    hideHint();
    overlayHost?.remove();
    overlayHost = null;
    hintEl = null;
    remoteTagLayer = null;
  };

  const findLeaf = (
    leafId: string,
    locator?: InlineEditLocator | null,
  ): LeafState | undefined => {
    if (locator) {
      // Markdown table_cell occurrence depends on cell text and can change when
      // refilling an empty cell. Prefer exact row/column leafId identity within
      // the same row before falling back to locator-key matching so refilling an
      // empty cell never targets a sibling cell.
      if (
        locator.kind === "markdown_block" &&
        locator.blockKind === "table_cell"
      ) {
        const byId = leavesById.get(leafId);
        if (
          byId &&
          byId.locator.kind === "markdown_block" &&
          byId.locator.blockKind === "table_cell" &&
          byId.locator.line === locator.line
        ) {
          return byId;
        }
        // Only fall back to locator-key matching for non-canonical caller IDs;
        // never remap a canonical column-specific leafId onto a sibling cell.
        if (!leafId.startsWith("markdown_block:")) {
          const targetKey = inlineEditLocatorKey(locator);
          const candidates = leavesByLocatorKey.get(targetKey);
          if (candidates && candidates.length === 1) {
            return candidates[0];
          }
        }
        return undefined;
      }
      const targetKey = inlineEditLocatorKey(locator);
      const candidates = leavesByLocatorKey.get(targetKey);
      if (candidates && candidates.length === 1) {
        return candidates[0];
      }
      if (candidates && candidates.length > 1) {
        return candidates.find((state) => state.leafId === leafId);
      }
      return undefined;
    }
    return leavesById.get(leafId);
  };

  const clearRemoteFocusDom = () => {
    const prevWrite = internalDomWrite;
    internalDomWrite = true;
    try {
      for (const state of leaves.values()) {
        if (state.el.hasAttribute(REMOTE_FOCUS_ATTR)) {
          state.el.removeAttribute(REMOTE_FOCUS_ATTR);
          state.el.style.removeProperty("--oa-remote-color");
        }
      }
    } finally {
      internalDomWrite = prevWrite;
    }
    if (remoteTagLayer) {
      remoteTagLayer.textContent = "";
    }
  };

  const renderRemoteFocus = () => {
    clearRemoteFocusDom();
    if (!active || remoteFocusEntries.length === 0) return;
    const vw = window.innerWidth || 800;
    const compact = vw <= 520;
    const prevWrite = internalDomWrite;
    internalDomWrite = true;
    try {
      for (const entry of remoteFocusEntries) {
        const state = findLeaf(entry.leafId, entry.locator ?? null);
        if (!state) continue;
        state.el.setAttribute(REMOTE_FOCUS_ATTR, entry.editorKey);
        state.el.style.setProperty("--oa-remote-color", entry.color);
        if (!remoteTagLayer) continue;
        const rect = state.el.getBoundingClientRect();
        const tag = document.createElement("span");
        tag.className = "remote-tag";
        tag.setAttribute("data-oa-remote-editor", entry.editorKey);
        tag.style.background = entry.color;
        const shownName = compact
          ? (entry.displayName.trim().split(/\s+/)[0] ?? entry.displayName)
          : entry.displayName;
        tag.textContent = `${shownName} · editing`;
        const left = Math.max(8, Math.min(rect.left + 8, vw - 160));
        const top = Math.max(
          4,
          rect.top > 20 ? rect.top - 15 : rect.bottom + 4,
        );
        tag.style.left = `${left}px`;
        tag.style.top = `${top}px`;
        remoteTagLayer.appendChild(tag);
      }
    } finally {
      internalDomWrite = prevWrite;
    }
  };

  const restoreInlineFontSize = (state: LeafState) => {
    const saved = state.mobileFontOverride;
    if (!saved) return;
    const hasOurOverride =
      state.el.style.getPropertyValue("font-size") === "16px" &&
      state.el.style.getPropertyPriority("font-size") === "important";
    if (hasOurOverride) {
      if (saved.value) {
        state.el.style.setProperty("font-size", saved.value, saved.priority);
      } else {
        state.el.style.removeProperty("font-size");
        if (!saved.hadStyleAttr && state.el.style.length === 0) {
          state.el.removeAttribute("style");
        }
      }
    }
    state.mobileFontOverride = null;
  };

  const syncMobileFontGuards = () => {
    if (
      typeof window === "undefined" ||
      typeof window.getComputedStyle !== "function"
    ) {
      return;
    }
    if (leaves.size === 0) return;
    const prevWrite = internalDomWrite;
    internalDomWrite = true;
    try {
      const states = Array.from(leaves.values());
      for (const state of states) {
        restoreInlineFontSize(state);
        if (state.el.hasAttribute(MOBILE_MIN_FONT_ATTR)) {
          state.el.removeAttribute(MOBILE_MIN_FONT_ATTR);
        }
      }
      const needsGuard: LeafState[] = [];
      for (const state of states) {
        const px = Number.parseFloat(
          window.getComputedStyle(state.el).fontSize,
        );
        if (Number.isFinite(px) && px > 0 && px < 16) {
          needsGuard.push(state);
        }
      }
      const applyInlineFloor = isMobileOrCoarseViewport();
      for (const state of needsGuard) {
        state.el.setAttribute(MOBILE_MIN_FONT_ATTR, "");
        if (applyInlineFloor) {
          state.mobileFontOverride = {
            value: state.el.style.getPropertyValue("font-size"),
            priority: state.el.style.getPropertyPriority("font-size"),
            hadStyleAttr: state.el.hasAttribute("style"),
          };
          state.el.style.setProperty("font-size", "16px", "important");
        }
      }
    } finally {
      internalDomWrite = prevWrite;
    }
  };

  const onViewportChange = () => {
    if (active && remoteFocusEntries.length > 0) {
      renderRemoteFocus();
    }
  };

  const onMediaQueryChange = () => {
    if (!active) return;
    syncMobileFontGuards();
  };

  const onResize = () => {
    if (!active) return;
    syncMobileFontGuards();
    onViewportChange();
  };

  const applyRemotePatch = (
    leafId: string,
    locator: InlineEditLocator,
    afterText: string,
  ) => {
    if (!active) return;
    const state = findLeaf(leafId, locator);
    if (!state) return;
    let next = normalizeNewlines(afterText).replaceAll("\u0000", "");
    if (state.singleLine) next = next.replace(/\n+/g, " ");
    const curText = normalizeNewlines(state.el.textContent ?? "");
    if (curText === next) {
      state.lastSentText = next;
      dirty.delete(state.el);
      oversizedLeaves.delete(state.el);
      return;
    }
    const isFocused = activeEditable === state.el;
    // Never clobber an actively-focused local leaf while un-emitted local typing is in progress.
    if (isFocused && dirty.has(state.el)) {
      return;
    }
    let savedOffset: number | null = null;
    const sel = isFocused ? window.getSelection() : null;
    if (isFocused && sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      if (state.el.contains(range.startContainer)) {
        savedOffset = range.startOffset;
      }
    }
    const prevWrite = internalDomWrite;
    internalDomWrite = true;
    try {
      state.el.textContent = next;
      if (isFocused && sel && savedOffset !== null && state.el.firstChild) {
        const clamped = Math.min(savedOffset, next.length);
        const range = document.createRange();
        range.setStart(state.el.firstChild, clamped);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } finally {
      internalDomWrite = prevWrite;
    }
    state.lastSentText = next;
    dirty.delete(state.el);
    oversizedLeaves.delete(state.el);
    if (remoteFocusEntries.length > 0) {
      renderRemoteFocus();
    }
  };

  const formatLimit = (n: number): string =>
    String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  const markDirty = (target: HTMLElement) => {
    dirty.add(target);
    if (!dirtySignaled) {
      dirtySignaled = true;
      bridge.send({ oa: 1, type: "inlineEdit.dirty", dirty: true });
    }
  };

  const emitDirty = (): boolean => {
    clearTimeout(localTimer);
    localTimer = undefined;
    if (dirty.size === 0) {
      if (dirtySignaled && oversizedLeaves.size === 0) {
        dirtySignaled = false;
        bridge.send({ oa: 1, type: "inlineEdit.dirty", dirty: false });
      }
      return oversizedLeaves.size > 0;
    }
    const patches: Array<BridgeInlineEditPatch & { leafId: string }> = [];
    const oversizedNow: LeafState[] = [];
    const clearedLeafIds: string[] = [];
    for (const el of Array.from(dirty)) {
      const state = leaves.get(el);
      if (!state) {
        dirty.delete(el);
        oversizedLeaves.delete(el);
        continue;
      }
      const afterText = normalizeLeafPlainText(el, state.singleLine);
      if (afterText === state.lastSentText) {
        dirty.delete(el);
        if (oversizedLeaves.delete(el)) {
          clearedLeafIds.push(state.leafId);
        }
        continue;
      }
      if (
        afterText.length > INLINE_EDIT_LIMITS.maxPatchTextChars ||
        state.lastSentText.length > INLINE_EDIT_LIMITS.maxPatchTextChars
      ) {
        // Keep dirty state intact and do NOT advance lastSentText so an
        // oversized paste/edit is never silently dropped or treated as saved.
        oversizedLeaves.add(el);
        oversizedNow.push(state);
        continue;
      }
      if (state.lastSentText === undefined || state.lastSentText === null) {
        dirty.delete(el);
        oversizedLeaves.delete(el);
        continue;
      }
      oversizedLeaves.delete(el);
      let patchLocator: InlineEditLocator = state.locator;
      if (
        format === "markdown" &&
        state.locator.kind === "markdown_block" &&
        state.locator.blockKind === "table_cell" &&
        state.lastSentText === "" &&
        state.locator.line !== undefined
      ) {
        // Disambiguate which empty table cell on this row is being refilled
        // against the exact sequential state seen by the server as patches
        // apply in order (including any originally-empty sibling cells in <tr>).
        let emptyCount = 0;
        let occ = 0;
        const rowParent = el.parentElement;
        if (rowParent && rowParent.localName.toLowerCase() === "tr") {
          for (
            let sib = rowParent.firstElementChild;
            sib;
            sib = sib.nextElementSibling
          ) {
            const sibTag = sib.localName.toLowerCase();
            if (sibTag !== "td" && sibTag !== "th") continue;
            const sibEl = sib as HTMLElement;
            const sibState = leaves.get(sibEl);
            const sibText = sibState
              ? sibState.lastSentText
              : normalizeLeafPlainText(sibEl, true);
            if (sibText === "") {
              if (sibEl === el) occ = emptyCount;
              emptyCount++;
            }
          }
        } else {
          for (const [otherEl, otherState] of leaves) {
            if (
              otherState.locator.kind === "markdown_block" &&
              otherState.locator.line === state.locator.line &&
              otherState.locator.blockKind === "table_cell" &&
              otherState.lastSentText === ""
            ) {
              if (otherEl === el) occ = emptyCount;
              emptyCount++;
            }
          }
        }
        patchLocator =
          emptyCount > 1
            ? {
                kind: "markdown_block",
                line: state.locator.line,
                blockKind: "table_cell",
                occurrence: occ,
              }
            : {
                kind: "markdown_block",
                line: state.locator.line,
                blockKind: "table_cell",
              };
      }
      patches.push({
        leafId: state.leafId,
        locator: patchLocator,
        beforeText: state.lastSentText,
        afterText,
      });
      state.lastSentText = afterText;
      dirty.delete(el);
    }
    for (const leafId of clearedLeafIds) {
      bridge.send({ oa: 1, type: "inlineEdit.errorCleared", leafId });
    }
    if (patches.length > 0) {
      bridge.send({ oa: 1, type: "inlineEdit.patch", patches });
    }
    for (const state of oversizedNow) {
      bridge.send({
        oa: 1,
        type: "inlineEdit.error",
        code: "text_too_long",
        leafId: state.leafId,
        message: `Edited text exceeds the ${formatLimit(INLINE_EDIT_LIMITS.maxPatchTextChars)}-character limit. Shorten it to save.`,
      });
    }
    const hasOversized = oversizedLeaves.size > 0;
    if (dirty.size === 0 && !hasOversized) {
      if (dirtySignaled && patches.length === 0) {
        bridge.send({ oa: 1, type: "inlineEdit.dirty", dirty: false });
      }
      dirtySignaled = false;
    }
    return hasOversized;
  };

  const scheduleEmit = () => {
    clearTimeout(localTimer);
    localTimer = setTimeout(emitDirty, LOCAL_DEBOUNCE_MS);
  };

  const onInput = (e: Event) => {
    if (!active) return;
    const target = e.currentTarget as HTMLElement | null;
    if (!target || !leaves.has(target)) return;
    markDirty(target);
    scheduleEmit();
  };

  const onFocusIn = (e: Event) => {
    const target = e.currentTarget as HTMLElement | null;
    const state = target ? leaves.get(target) : undefined;
    if (target && state) {
      activeEditable = target;
      hideHint();
      bridge.send({
        oa: 1,
        type: "inlineEdit.focus",
        leafId: state.leafId,
        locator: state.locator,
      });
    }
  };

  const onBlur = (e: Event) => {
    const target = e.currentTarget as HTMLElement | null;
    if (!target || !leaves.has(target)) return;
    if (activeEditable === target) {
      activeEditable = null;
      bridge.send({
        oa: 1,
        type: "inlineEdit.focus",
        leafId: null,
        locator: null,
      });
    }
    dirty.add(target);
    emitDirty();
  };

  const onBeforeInput = (e: Event) => {
    if (!active) return;
    const ie = e as InputEvent;
    if (ie.inputType && BLOCKED_INPUT_TYPES.has(ie.inputType)) {
      e.preventDefault();
    }
  };

  const onPaste = (e: Event) => {
    if (!active) return;
    const ce = e as ClipboardEvent;
    const target = e.currentTarget as HTMLElement | null;
    const state = target ? leaves.get(target) : undefined;
    if (!target || !state) return;
    e.preventDefault();
    let plain = ce.clipboardData?.getData("text/plain") ?? "";
    plain = normalizeNewlines(plain).replaceAll("\u0000", "");
    if (state.singleLine) {
      plain = plain.replace(/\n+/g, " ");
    }
    internalDomWrite = true;
    try {
      insertPlainTextAtSelection(target, plain);
    } finally {
      internalDomWrite = false;
    }
    markDirty(target);
    scheduleEmit();
  };

  const onDrop = (e: Event) => {
    if (!active) return;
    e.preventDefault();
  };

  const onKeyDown = (e: Event) => {
    if (!active) return;
    const ke = e as KeyboardEvent;
    const target = e.currentTarget as HTMLElement | null;
    const state = target ? leaves.get(target) : undefined;
    if (!target || !state) return;
    if (ke.key === "Escape") {
      ke.preventDefault();
      if (slideStage) ke.stopPropagation();
      target.blur();
      return;
    }
    if (slideStage && SLIDE_NAV_KEYS.has(ke.key)) {
      // Prevent Arrow / Space / Home / End / Backspace / Page keys from
      // triggering slide deck navigation while editing text in place.
      ke.stopPropagation();
      return;
    }
    if (ke.key === "Enter") {
      if (state.singleLine) {
        ke.preventDefault();
        if (slideStage) ke.stopPropagation();
        dirty.add(target);
        emitDirty();
        target.blur();
        return;
      }
      if (plaintextSupported === false) {
        ke.preventDefault();
        internalDomWrite = true;
        try {
          insertPlainTextAtSelection(target, "\n");
        } finally {
          internalDomWrite = false;
        }
        markDirty(target);
        scheduleEmit();
      }
    }
  };

  const onSlideWindowKeyDown = (e: Event) => {
    if (!active || !slideStage || !activeEditable) return;
    const ke = e as KeyboardEvent;
    if (!SLIDE_NAV_KEYS.has(ke.key) && ke.key !== "Escape") return;
    const t = ke.target;
    if (!(t instanceof Node) || !activeEditable.contains(t)) return;
    if (ke.key === "Escape") {
      ke.preventDefault();
      ke.stopPropagation();
      activeEditable.blur();
      return;
    }
    ke.stopPropagation();
  };

  const onProtectedEnter = (e: Event) => {
    if (!active || pinnedHintTarget) return;
    const target = e.currentTarget as Element | null;
    if (target) showHintFor(target);
  };

  const onProtectedLeave = () => {
    if (!pinnedHintTarget) hideHint();
  };

  const onProtectedClick = (e: Event) => {
    if (!active) return;
    const target = e.currentTarget as Element | null;
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    if (pinnedHintTarget === target) {
      hideHint();
    } else {
      pinnedHintTarget = target;
      showHintFor(target);
    }
  };

  const onDocumentPointerDown = (e: Event) => {
    if (!pinnedHintTarget) return;
    const t = e.target as Node | null;
    if (t && !pinnedHintTarget.contains(t)) {
      hideHint();
    }
  };

  const clearLeafBindings = () => {
    clearRemoteFocusDom();
    for (const state of leaves.values()) {
      const { el, prevContentEditable } = state;
      el.removeEventListener("input", onInput);
      el.removeEventListener("focusin", onFocusIn);
      el.removeEventListener("blur", onBlur);
      el.removeEventListener("beforeinput", onBeforeInput);
      el.removeEventListener("paste", onPaste);
      el.removeEventListener("drop", onDrop);
      el.removeEventListener("keydown", onKeyDown);
      el.removeAttribute(LEAF_ATTR);
      el.removeAttribute(MOBILE_MIN_FONT_ATTR);
      restoreInlineFontSize(state);
      if (prevContentEditable === null) {
        el.removeAttribute("contenteditable");
      } else {
        el.setAttribute("contenteditable", prevContentEditable);
      }
    }
    leaves.clear();
    leavesById.clear();
    leavesByLocatorKey.clear();
    for (const el of protectedEls) {
      el.removeEventListener("mouseenter", onProtectedEnter);
      el.removeEventListener("mouseleave", onProtectedLeave);
      el.removeEventListener("click", onProtectedClick, true);
      el.removeAttribute(PROTECTED_ATTR);
    }
    protectedEls.clear();
  };

  const bindScope = (root: HTMLElement) => {
    const eligible = collectEditableLeaves(root, {
      format,
      scriptMutated,
    });
    const seenLeafIds = new Set<string>();
    for (const el of eligible) {
      const beforeText = normalizeNewlines(el.textContent ?? "");
      const locator = buildInlineEditLocator(el, format, eligible, beforeText);
      const locatorKey = inlineEditLocatorKey(locator);
      const leafId = canonicalLeafId(el, locator, locatorKey, seenLeafIds);
      const prevContentEditable = el.getAttribute("contenteditable");
      if (plaintextSupported === null) {
        plaintextSupported = supportsPlaintextOnly(el);
      }
      el.setAttribute(
        "contenteditable",
        plaintextSupported ? "plaintext-only" : "true",
      );
      el.setAttribute(LEAF_ATTR, "");
      const singleLine =
        format === "markdown" ||
        SINGLE_LINE_HTML_TAGS.has(el.localName.toLowerCase());
      const leafState: LeafState = {
        el,
        leafId,
        locator,
        locatorKey,
        lastSentText: beforeText,
        prevContentEditable,
        singleLine,
        mobileFontOverride: null,
      };
      leaves.set(el, leafState);
      leavesById.set(leafState.leafId, leafState);
      const bucket = leavesByLocatorKey.get(locatorKey);
      if (bucket) {
        bucket.push(leafState);
      } else {
        leavesByLocatorKey.set(locatorKey, [leafState]);
      }
      el.addEventListener("input", onInput);
      el.addEventListener("focusin", onFocusIn);
      el.addEventListener("blur", onBlur);
      el.addEventListener("beforeinput", onBeforeInput);
      el.addEventListener("paste", onPaste);
      el.addEventListener("drop", onDrop);
      el.addEventListener("keydown", onKeyDown);
    }
    // Measure computed fontSize AFTER contenteditable and LEAF_ATTR are set so
    // edit-mode CSS rules (both sub-16px reductions and >=16px headings) are evaluated accurately.
    syncMobileFontGuards();
    const prot = collectProtectedElements(root, scriptMutated);
    for (const el of prot) {
      if (leaves.has(el as HTMLElement)) continue;
      el.setAttribute(PROTECTED_ATTR, "");
      el.addEventListener("mouseenter", onProtectedEnter);
      el.addEventListener("mouseleave", onProtectedLeave);
      el.addEventListener("click", onProtectedClick, true);
      protectedEls.add(el);
    }
    if (remoteFocusEntries.length > 0) {
      renderRemoteFocus();
    }
  };

  const syncActiveSlidePage = () => {
    if (!active || !slideStage || disposed) return;
    const nextPage = getActiveSlidePage(slideStage);
    if (nextPage === activeSlidePage) return;
    // Flush any in-progress edit on the previous slide BEFORE detaching bindings.
    const prevFocused =
      activeEditable && leaves.has(activeEditable) ? activeEditable : null;
    if (prevFocused) {
      dirty.add(prevFocused);
      activeEditable = null;
      bridge.send({
        oa: 1,
        type: "inlineEdit.focus",
        leafId: null,
        locator: null,
      });
    }
    emitDirty();
    clearTimeout(localTimer);
    localTimer = undefined;
    const clearedOversizedIds: string[] = [];
    for (const el of oversizedLeaves) {
      const st = leaves.get(el);
      if (st) clearedOversizedIds.push(st.leafId);
    }
    dirty.clear();
    oversizedLeaves.clear();
    for (const leafId of clearedOversizedIds) {
      bridge.send({ oa: 1, type: "inlineEdit.errorCleared", leafId });
    }
    if (dirtySignaled) {
      dirtySignaled = false;
      bridge.send({ oa: 1, type: "inlineEdit.dirty", dirty: false });
    }
    hideHint();
    internalDomWrite = true;
    try {
      clearLeafBindings();
      activeSlidePage = nextPage;
      if (activeSlidePage) {
        bindScope(activeSlidePage);
      }
    } finally {
      internalDomWrite = false;
    }
    if (prevFocused) {
      try {
        prevFocused.blur();
      } catch {
        // ignore
      }
    }
    bridge.send({
      oa: 1,
      type: "inlineEdit.state",
      active: true,
      editableCount: leaves.size,
    });
  };

  const deactivate = (notify: boolean) => {
    if (!active) return;
    emitDirty();
    active = false;
    activeEditable = null;
    clearTimeout(localTimer);
    localTimer = undefined;
    dirty.clear();
    oversizedLeaves.clear();
    dirtySignaled = false;
    remoteFocusEntries = [];
    slideObserver?.disconnect();
    slideObserver = null;
    slideStage = null;
    activeSlidePage = null;
    window.removeEventListener("keydown", onSlideWindowKeyDown, true);
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    window.removeEventListener("scroll", onViewportChange, true);
    window.removeEventListener("resize", onResize);
    if (mobileMediaQuery) {
      try {
        if (typeof mobileMediaQuery.removeEventListener === "function") {
          mobileMediaQuery.removeEventListener("change", onMediaQueryChange);
        }
      } catch {
        // ignore
      }
      mobileMediaQuery = null;
    }
    internalDomWrite = true;
    try {
      clearLeafBindings();
      removeStyles();
      removeOverlay();
    } finally {
      internalDomWrite = false;
    }
    if (notify) {
      bridge.send({
        oa: 1,
        type: "inlineEdit.state",
        active: false,
        editableCount: 0,
      });
    }
  };

  const activate = () => {
    if (disposed || active || !document.body) return;
    active = true;
    oversizedLeaves.clear();
    dirtySignaled = false;
    const detectedStage = format === "html" ? findSlideStage() : null;
    slideStage = detectedStage;
    activeSlidePage = slideStage ? getActiveSlidePage(slideStage) : null;
    const initialRoot = slideStage ? activeSlidePage : document.body;
    internalDomWrite = true;
    try {
      applyStyles();
      ensureOverlay();
      if (initialRoot) {
        bindScope(initialRoot);
      }
      if (slideStage) {
        window.addEventListener("keydown", onSlideWindowKeyDown, true);
        if (typeof MutationObserver !== "undefined") {
          slideObserver = new MutationObserver(() => {
            if (internalDomWrite) return;
            syncActiveSlidePage();
          });
          slideObserver.observe(slideStage.stage, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["hidden"],
          });
        }
      }
      document.addEventListener("pointerdown", onDocumentPointerDown, true);
      window.addEventListener("scroll", onViewportChange, {
        capture: true,
        passive: true,
      });
      window.addEventListener("resize", onResize, { passive: true });
      if (typeof window.matchMedia === "function") {
        try {
          mobileMediaQuery = window.matchMedia(MOBILE_MIN_FONT_MEDIA);
          if (typeof mobileMediaQuery.addEventListener === "function") {
            mobileMediaQuery.addEventListener("change", onMediaQueryChange);
          }
        } catch {
          mobileMediaQuery = null;
        }
      }
    } finally {
      internalDomWrite = false;
    }
    bridge.send({
      oa: 1,
      type: "inlineEdit.state",
      active: true,
      editableCount: leaves.size,
    });
  };

  const flush = (requestId?: string) => {
    let hasError = false;
    if (active) {
      if (activeEditable && leaves.has(activeEditable)) {
        dirty.add(activeEditable);
      }
      hasError = emitDirty();
    }
    if (requestId) {
      bridge.send({
        oa: 1,
        type: "inlineEdit.flushed",
        requestId,
        ...(hasError ? { hasError: true } : {}),
      });
    }
  };

  const offBridge = bridge.on((m, origin) => {
    if (disposed) return;
    if (
      m.type === "inlineEdit.mode" ||
      m.type === "inlineEdit.flush" ||
      m.type === "inlineEdit.remotePatch" ||
      m.type === "inlineEdit.remoteFocus"
    ) {
      if (!bridge.appOrigin || origin !== bridge.appOrigin) return;
      if (m.type === "inlineEdit.mode") {
        if (m.active) activate();
        else deactivate(true);
      } else if (m.type === "inlineEdit.flush") {
        flush(m.requestId);
      } else if (m.type === "inlineEdit.remotePatch") {
        applyRemotePatch(m.leafId, m.locator, m.afterText);
      } else if (m.type === "inlineEdit.remoteFocus") {
        remoteFocusEntries = m.editors;
        if (active) renderRemoteFocus();
      }
    }
  });

  const offTheme = theme?.on(() => {
    if (active) applyStyles();
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    deactivate(false);
    offBridge();
    offTheme?.();
    mutationObserver?.disconnect();
    mutationObserver = null;
  };

  signal?.addEventListener("abort", dispose, { once: true });

  return {
    isActive: () => active,
    setActive: (next: boolean) => {
      if (next) activate();
      else deactivate(true);
    },
    flush,
    dispose,
  };
}
