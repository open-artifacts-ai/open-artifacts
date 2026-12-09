import {
  INLINE_EDIT_FORBIDDEN_TAGS,
  INLINE_EDIT_SAFE_TAGS,
  type InlineEditElementPathLocator,
  type InlineEditMarkdownBlockKind,
  type InlineEditMarkdownBlockLocator,
  type InlineEditPatch,
  type InlineEditPatchFailure,
  type InlineEditPatchOutcome,
} from "@oa/shared";
import { decodeHTML } from "entities";
import MarkdownIt from "markdown-it";
import { type DefaultTreeAdapterTypes, parse } from "parse5";

const HTML_NS = "http://www.w3.org/1999/xhtml";
const SAFE_TAGS: ReadonlySet<string> = new Set(INLINE_EDIT_SAFE_TAGS);
const FORBIDDEN_TAGS: ReadonlySet<string> = new Set(INLINE_EDIT_FORBIDDEN_TAGS);
const EVENT_HANDLER_ATTR_RE = /^on[a-z]/i;
const SEGMENT_RE = /^([a-z][a-z0-9-]*)(?::nth-of-type\(([1-9][0-9]{0,5})\))?$/;
const ID_SEGMENT_RE = /^#([A-Za-z_][A-Za-z0-9_-]*)$/;

type DocumentNode = DefaultTreeAdapterTypes.Document;
type ElementNode = DefaultTreeAdapterTypes.Element;
type TextNode = DefaultTreeAdapterTypes.TextNode;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type TemplateNode = DefaultTreeAdapterTypes.Template;

/** Escape plain text for safe insertion as HTML text content (never tags/entities). */
export function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function isElement(node: ChildNode): node is ElementNode {
  return "tagName" in node;
}

function isTextNode(node: ChildNode): node is TextNode {
  return node.nodeName === "#text";
}

function isTemplate(node: ElementNode): node is TemplateNode {
  return node.tagName === "template" && "content" in node;
}

function attrOf(node: ElementNode, name: string): string | null {
  const lower = name.toLowerCase();
  for (const attr of node.attrs) {
    if (attr.name.toLowerCase() === lower) return attr.value;
  }
  return null;
}

function hasAttr(node: ElementNode, name: string): boolean {
  const lower = name.toLowerCase();
  return node.attrs.some((attr) => attr.name.toLowerCase() === lower);
}

/** Whether an element carries an explicit non-editable / protected OA marker. */
function isProtectedElement(node: ElementNode): boolean {
  return (
    hasAttr(node, "data-oa-ask") ||
    hasAttr(node, "data-oa-slot") ||
    hasAttr(node, "data-oa-readonly") ||
    attrOf(node, "contenteditable")?.trim().toLowerCase() === "false" ||
    attrOf(node, "data-oa-editable")?.trim().toLowerCase() === "false"
  );
}

interface IndexedElement {
  node: ElementNode;
  tag: string;
  namespace: string;
  id: string | null;
  oaId: string | null;
  nthOfType: number;
  parent: IndexedElement | null;
  hasForbiddenAncestor: boolean;
  hasProtectedAncestor: boolean;
}

function indexHtmlTree(doc: DocumentNode): {
  all: IndexedElement[];
  byOaId: Map<string, IndexedElement[]>;
} {
  const all: IndexedElement[] = [];
  const byOaId = new Map<string, IndexedElement[]>();

  const walkChildren = (
    children: readonly ChildNode[],
    parent: IndexedElement | null,
    ancestorForbidden: boolean,
    ancestorProtected: boolean,
  ): void => {
    const tagCounts = new Map<string, number>();
    for (const child of children) {
      if (!isElement(child)) continue;
      const tag = child.tagName.toLowerCase();
      const nthOfType = (tagCounts.get(tag) ?? 0) + 1;
      tagCounts.set(tag, nthOfType);

      const id = attrOf(child, "id");
      const oaId = attrOf(child, "data-oa-id");
      const entry: IndexedElement = {
        node: child,
        tag,
        namespace: child.namespaceURI,
        id,
        oaId,
        nthOfType,
        parent,
        hasForbiddenAncestor: ancestorForbidden,
        hasProtectedAncestor: ancestorProtected,
      };
      all.push(entry);
      if (oaId !== null) {
        const list = byOaId.get(oaId);
        if (list) list.push(entry);
        else byOaId.set(oaId, [entry]);
      }

      const nextForbidden =
        ancestorForbidden ||
        FORBIDDEN_TAGS.has(tag) ||
        child.namespaceURI !== HTML_NS;
      const nextProtected = ancestorProtected || isProtectedElement(child);

      if (child.childNodes.length > 0) {
        walkChildren(child.childNodes, entry, nextForbidden, nextProtected);
      }
      if (isTemplate(child) && child.content.childNodes.length > 0) {
        walkChildren(child.content.childNodes, entry, true, true);
      }
    }
  };

  walkChildren(doc.childNodes, null, false, false);
  return { all, byOaId };
}

/** Build the canonical deterministic structural path for an indexed element (e.g. `body > p:nth-of-type(2)`). */
function canonicalPathOf(el: IndexedElement): string {
  const parts: string[] = [];
  let cur: IndexedElement | null = el;
  while (cur) {
    if (cur.tag === "body") {
      parts.push("body");
      break;
    }
    if (cur.tag === "html") {
      parts.push("html");
      break;
    }
    parts.push(`${cur.tag}:nth-of-type(${cur.nthOfType})`);
    cur = cur.parent;
  }
  return parts.reverse().join(" > ");
}

type PathSegment =
  | { kind: "id"; id: string }
  | { kind: "tag"; tag: string; nth?: number };

function parseElementPath(path: string): PathSegment[] | null {
  const rawSegments = path.split(">").map((s) => s.trim());
  if (rawSegments.length === 0) return null;
  const out: PathSegment[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i] ?? "";
    const idMatch = ID_SEGMENT_RE.exec(seg);
    if (idMatch) {
      if (i !== 0) return null;
      out.push({ kind: "id", id: idMatch[1] as string });
      continue;
    }
    const tagMatch = SEGMENT_RE.exec(seg);
    if (!tagMatch) return null;
    const tag = tagMatch[1] as string;
    const nth = tagMatch[2] ? Number(tagMatch[2]) : undefined;
    out.push(
      nth === undefined ? { kind: "tag", tag } : { kind: "tag", tag, nth },
    );
  }
  return out;
}

function matchesElementPath(
  el: IndexedElement,
  segments: readonly PathSegment[],
): boolean {
  let cur: IndexedElement | null = el;
  for (let i = segments.length - 1; i >= 0; i--) {
    if (!cur) return false;
    const seg = segments[i] as PathSegment;
    if (seg.kind === "id") {
      if (cur.id !== seg.id) return false;
    } else {
      if (cur.tag !== seg.tag) return false;
      if (seg.nth !== undefined && cur.nthOfType !== seg.nth) return false;
      if (i === 0 && seg.tag === "html" && cur.parent !== null) return false;
      if (
        i === 0 &&
        seg.tag === "body" &&
        (cur.parent === null || cur.parent.tag !== "html")
      ) {
        return false;
      }
    }
    cur = cur.parent;
  }
  return true;
}

function resolveHtmlLocator(
  patch: InlineEditPatch,
  patchIndex: number,
  indexed: { all: IndexedElement[]; byOaId: Map<string, IndexedElement[]> },
): { ok: true; element: IndexedElement } | InlineEditPatchFailure {
  const { locator } = patch;
  if (locator.kind === "markdown_block") {
    return {
      ok: false,
      code: "rejected",
      reason: "invalid_locator_for_format",
      patchIndex,
      message: `Patch ${patchIndex} uses markdown_block locator on an HTML artifact.`,
    };
  }

  let matches: IndexedElement[];
  if (locator.kind === "oa_id") {
    matches = indexed.byOaId.get(locator.oaId) ?? [];
  } else {
    const parsed = parseElementPath(locator.path);
    if (!parsed) {
      return {
        ok: false,
        code: "rejected",
        reason: "invalid_locator_for_format",
        patchIndex,
        message: `Patch ${patchIndex} has an invalid element_path "${locator.path}".`,
      };
    }
    matches = indexed.all.filter((el) => matchesElementPath(el, parsed));
  }

  if (matches.length === 0) {
    return {
      ok: false,
      code: "conflict",
      reason: "locator_not_found",
      patchIndex,
      message:
        locator.kind === "oa_id"
          ? `Patch ${patchIndex}: element with data-oa-id="${locator.oaId}" not found.`
          : `Patch ${patchIndex}: element matching path "${(locator as InlineEditElementPathLocator).path}" not found.`,
    };
  }

  if (locator.occurrence !== undefined) {
    const chosen = matches[locator.occurrence];
    if (!chosen) {
      return {
        ok: false,
        code: "conflict",
        reason: "locator_not_found",
        patchIndex,
        matchCount: matches.length,
        message: `Patch ${patchIndex}: occurrence ${locator.occurrence} out of range (${matches.length} matches).`,
      };
    }
    return { ok: true, element: chosen };
  }

  if (matches.length > 1) {
    return {
      ok: false,
      code: "conflict",
      reason: "ambiguous_locator",
      patchIndex,
      matchCount: matches.length,
      message: `Patch ${patchIndex}: locator matched ${matches.length} elements; specify occurrence to disambiguate.`,
    };
  }

  return { ok: true, element: matches[0] as IndexedElement };
}

function validateAndLocateInnerSpan(
  html: string,
  el: IndexedElement,
  patchIndex: number,
):
  | { ok: true; start: number; end: number; decodedText: string }
  | InlineEditPatchFailure {
  if (el.namespace !== HTML_NS) {
    return {
      ok: false,
      code: "rejected",
      reason: "forbidden_namespace",
      patchIndex,
      message: `Patch ${patchIndex}: element <${el.tag}> is not in the HTML namespace.`,
    };
  }

  if (!SAFE_TAGS.has(el.tag)) {
    return {
      ok: false,
      code: "rejected",
      reason: "forbidden_tag",
      patchIndex,
      message: `Patch ${patchIndex}: <${el.tag}> is not an allowed inline-editable leaf text element.`,
    };
  }

  if (el.hasForbiddenAncestor) {
    return {
      ok: false,
      code: "rejected",
      reason: "forbidden_ancestor",
      patchIndex,
      message: `Patch ${patchIndex}: <${el.tag}> is inside a forbidden element and cannot be edited inline.`,
    };
  }

  for (const attr of el.node.attrs) {
    if (EVENT_HANDLER_ATTR_RE.test(attr.name)) {
      return {
        ok: false,
        code: "rejected",
        reason: "event_handler_attribute",
        patchIndex,
        message: `Patch ${patchIndex}: element <${el.tag}> has event handler attribute "${attr.name}" and cannot be edited inline.`,
      };
    }
  }

  if (isProtectedElement(el.node) || el.hasProtectedAncestor) {
    return {
      ok: false,
      code: "rejected",
      reason: "non_editable_element",
      patchIndex,
      message: `Patch ${patchIndex}: element <${el.tag}> or one of its ancestors is marked non-editable.`,
    };
  }

  // Defense-in-depth: walk every ancestor up to the document root.
  for (let cur: IndexedElement | null = el.parent; cur; cur = cur.parent) {
    if (cur.namespace !== HTML_NS || FORBIDDEN_TAGS.has(cur.tag)) {
      return {
        ok: false,
        code: "rejected",
        reason: "forbidden_ancestor",
        patchIndex,
        message: `Patch ${patchIndex}: <${el.tag}> is inside forbidden ancestor <${cur.tag}>.`,
      };
    }
    if (isProtectedElement(cur.node)) {
      return {
        ok: false,
        code: "rejected",
        reason: "non_editable_element",
        patchIndex,
        message: `Patch ${patchIndex}: <${el.tag}> is inside non-editable ancestor <${cur.tag}>.`,
      };
    }
  }

  for (const child of el.node.childNodes) {
    if (!isTextNode(child)) {
      return {
        ok: false,
        code: "rejected",
        reason: "non_leaf_element",
        patchIndex,
        message: `Patch ${patchIndex}: <${el.tag}> contains non-text child nodes and is not a leaf text element.`,
      };
    }
  }

  const loc = el.node.sourceCodeLocation;
  if (!loc?.startTag) {
    return {
      ok: false,
      code: "rejected",
      reason: "unpatchable_source_location",
      patchIndex,
      message: `Patch ${patchIndex}: element <${el.tag}> has no explicit source start tag.`,
    };
  }

  const rawStartTag = html.slice(
    loc.startTag.startOffset,
    loc.startTag.endOffset,
  );
  if (rawStartTag.trimEnd().endsWith("/>")) {
    return {
      ok: false,
      code: "rejected",
      reason: "unpatchable_source_location",
      patchIndex,
      message: `Patch ${patchIndex}: self-closing <${el.tag}/> cannot be patched inline.`,
    };
  }

  let start: number;
  let end: number;
  if (loc.endTag) {
    start = loc.startTag.endOffset;
    end = loc.endTag.startOffset;
  } else if (el.node.childNodes.length === 0) {
    start = loc.startTag.endOffset;
    end = loc.startTag.endOffset;
  } else {
    const first = el.node.childNodes[0];
    const last = el.node.childNodes[el.node.childNodes.length - 1];
    const firstLoc = first?.sourceCodeLocation;
    const lastLoc = last?.sourceCodeLocation;
    if (
      !firstLoc ||
      !lastLoc ||
      firstLoc.startOffset < loc.startTag.endOffset ||
      lastLoc.endOffset < firstLoc.startOffset
    ) {
      return {
        ok: false,
        code: "rejected",
        reason: "unpatchable_source_location",
        patchIndex,
        message: `Patch ${patchIndex}: element <${el.tag}> lacks reliable source text offsets.`,
      };
    }
    start = firstLoc.startOffset;
    end = lastLoc.endOffset;
  }

  if (start < 0 || end < start || end > html.length) {
    return {
      ok: false,
      code: "rejected",
      reason: "unpatchable_source_location",
      patchIndex,
      message: `Patch ${patchIndex}: computed source offsets [${start}, ${end}] are out of range.`,
    };
  }

  // Verify the raw inner HTML slice contains ZERO `<` characters (no ignored
  // stray closing tags, comments, CDATA, processing instructions, or
  // parser-reparented/foster-parented markup) and that parsed #text nodes
  // contiguously cover [start, end) with identical decoded text.
  const rawInner = html.slice(start, end);
  if (rawInner.includes("<")) {
    return {
      ok: false,
      code: "rejected",
      reason: "unsafe_markup",
      patchIndex,
      message: `Patch ${patchIndex}: raw inner HTML of <${el.tag}> contains markup or ignored/reparented tags and cannot be patched safely.`,
    };
  }

  if (el.node.childNodes.length === 0) {
    if (rawInner.length > 0) {
      return {
        ok: false,
        code: "rejected",
        reason: "unsafe_markup",
        patchIndex,
        message: `Patch ${patchIndex}: empty <${el.tag}> has non-empty raw inner source.`,
      };
    }
  } else {
    let cursor = start;
    for (const child of el.node.childNodes) {
      const cLoc = child.sourceCodeLocation;
      if (
        !cLoc ||
        cLoc.startOffset !== cursor ||
        cLoc.endOffset < cLoc.startOffset
      ) {
        return {
          ok: false,
          code: "rejected",
          reason: "unsafe_markup",
          patchIndex,
          message: `Patch ${patchIndex}: text node offsets of <${el.tag}> do not contiguously match its raw inner span.`,
        };
      }
      cursor = cLoc.endOffset;
    }
    if (cursor !== end) {
      return {
        ok: false,
        code: "rejected",
        reason: "unsafe_markup",
        patchIndex,
        message: `Patch ${patchIndex}: raw inner HTML of <${el.tag}> contains trailing ignored or reparented content.`,
      };
    }
  }

  const decodedText = el.node.childNodes
    .map((n) => (n as TextNode).value)
    .join("");
  if (
    normalizeNewlines(decodeHTML(rawInner)) !== normalizeNewlines(decodedText)
  ) {
    return {
      ok: false,
      code: "rejected",
      reason: "unsafe_markup",
      patchIndex,
      message: `Patch ${patchIndex}: raw inner HTML of <${el.tag}> does not decode identically to parsed text content.`,
    };
  }

  return { ok: true, start, end, decodedText };
}

/**
 * Surgically patches leaf-text elements in raw HTML source using `parse5`
 * character offsets. Untouched bytes (`<style>`, `<script>`, comments, SVG,
 * attributes, `data-oa-id`, whitespace, doctype) remain 100% byte-for-byte
 * verbatim.
 */
export function applyHtmlInlinePatches(
  html: string,
  patches: readonly InlineEditPatch[],
): InlineEditPatchOutcome {
  if (patches.length === 0) {
    return { ok: true, content: html, appliedPatches: 0 };
  }

  const doc = parse(html, { sourceCodeLocationInfo: true });
  const indexed = indexHtmlTree(doc);

  const pending = new Map<
    string,
    { start: number; end: number; currentText: string; replacement: string }
  >();

  for (let i = 0; i < patches.length; i++) {
    const patch = patches[i] as InlineEditPatch;
    const located = resolveHtmlLocator(patch, i, indexed);
    if (!located.ok) return located;

    const span = validateAndLocateInnerSpan(html, located.element, i);
    if (!span.ok) return span;

    const key = `${span.start}:${span.end}`;
    const existing = pending.get(key);
    const currentText = existing ? existing.currentText : span.decodedText;
    const expectedBefore = normalizeNewlines(patch.beforeText);

    if (currentText !== expectedBefore) {
      return {
        ok: false,
        code: "conflict",
        reason: "before_text_mismatch",
        patchIndex: i,
        actualText: currentText,
        message: `Patch ${i} (${canonicalPathOf(located.element)}): beforeText does not match current element text.`,
      };
    }

    pending.set(key, {
      start: span.start,
      end: span.end,
      currentText: normalizeNewlines(patch.afterText),
      replacement: escapeHtmlText(patch.afterText),
    });
  }

  const edits = [...pending.values()].sort((a, b) => b.start - a.start);
  for (let i = 0; i + 1 < edits.length; i++) {
    const right = edits[i] as (typeof edits)[number];
    const left = edits[i + 1] as (typeof edits)[number];
    if (left.end > right.start) {
      return {
        ok: false,
        code: "conflict",
        reason: "overlapping_patch",
        patchIndex: i,
        message: `Overlapping HTML edit spans detected at offsets [${left.start}, ${left.end}] and [${right.start}, ${right.end}].`,
      };
    }
  }

  let out = html;
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }

  return { ok: true, content: out, appliedPatches: patches.length };
}

// ------------------------------------------------------------------ Markdown

interface MarkdownLine {
  lineNumber: number; // 1-based
  start: number; // offset of first char of line
  contentEnd: number; // offset before \r\n or \n
  rawEnd: number; // offset after \r\n or \n
  text: string;
}

interface CharRange {
  start: number;
  end: number;
}

function indexMarkdownLines(markdown: string): MarkdownLine[] {
  const lines: MarkdownLine[] = [];
  let pos = 0;
  let lineNumber = 1;
  const len = markdown.length;
  while (pos < len) {
    let end = pos;
    while (end < len) {
      const ch = markdown.charCodeAt(end);
      if (ch === 10 /* \n */ || ch === 13 /* \r */) break;
      end++;
    }
    if (end === len) {
      lines.push({
        lineNumber,
        start: pos,
        contentEnd: len,
        rawEnd: len,
        text: markdown.slice(pos, len),
      });
      break;
    }
    const ch = markdown.charCodeAt(end);
    const rawEnd =
      ch === 13 && end + 1 < len && markdown.charCodeAt(end + 1) === 10
        ? end + 2
        : end + 1;
    lines.push({
      lineNumber,
      start: pos,
      contentEnd: end,
      rawEnd,
      text: markdown.slice(pos, end),
    });
    pos = rawEnd;
    lineNumber++;
  }
  if (lines.length === 0) {
    lines.push({
      lineNumber: 1,
      start: 0,
      contentEnd: 0,
      rawEnd: 0,
      text: "",
    });
  }
  return lines;
}

const mdParser = new MarkdownIt("default", { html: true, linkify: false });

const RAW_HTML_FORBIDDEN_RE =
  /<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const REF_LINK_DEF_RE =
  /^(?:[ ]{0,3}(?:>[ ]?|(?:[-*+]|\d{1,9}[.)])[ \t]+))*[ ]{0,3}\[[^\]\r\n]+\]:[ \t]*(.*)$/;
const REF_TITLE_ONLY_RE =
  /^(?:[ ]{0,3}(?:>[ ]?)*)[ ]{0,3}(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\))[ \t]*$/;
const TABLE_DELIMITER_RE =
  /^(?:[ ]{0,3}>[ ]?)*[ ]{0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)+\|?[ \t]*$/;
const URI_AUTOLINK_RE = /^<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>$/;
const EMAIL_AUTOLINK_RE =
  /^<[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*>$/;
const RAW_HTML_TAG_RE = /^<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/][^<>]*)?>$/;
/** Characters/sequences that can inject Markdown structure or HTML in plain-text edits. */
const UNSAFE_MARKDOWN_AFTER_RE = /[\r\n`<[\]]|~~/;

/** Sort and merge ranges into disjoint ascending intervals in O(R log R). */
function mergeSortedRanges(ranges: readonly CharRange[]): CharRange[] {
  const valid = ranges.filter((r) => r.end > r.start);
  if (valid.length <= 1) return valid.map((r) => ({ ...r }));
  valid.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: CharRange[] = [{ ...(valid[0] as CharRange) }];
  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i] as CharRange;
    const prev = merged[merged.length - 1] as CharRange;
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

/** O(log R) overlap check against disjoint sorted ranges. */
function overlapsAnySorted(
  start: number,
  end: number,
  merged: readonly CharRange[],
): boolean {
  if (merged.length === 0 || end <= start) return false;
  let lo = 0;
  let hi = merged.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((merged[mid] as CharRange).start < end) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return candidate !== -1 && (merged[candidate] as CharRange).end > start;
}

/** O(log R) check whether `[start, end)` is completely covered by a single merged range. */
function isCoveredBySorted(
  start: number,
  end: number,
  merged: readonly CharRange[],
): boolean {
  if (merged.length === 0 || end <= start) return false;
  let lo = 0;
  let hi = merged.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((merged[mid] as CharRange).start <= start) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return candidate !== -1 && (merged[candidate] as CharRange).end >= end;
}

function isAsciiSpace(ch: number): boolean {
  return (
    ch === 32 /* space */ ||
    ch === 9 /* \t */ ||
    ch === 10 /* \n */ ||
    ch === 13 /* \r */ ||
    ch === 11 /* \v */ ||
    ch === 12 /* \f */
  );
}

/**
 * Finds the matching `)` for an inline link `(` at `openParenIdx` within
 * `[openParenIdx, limit)` following CommonMark §6.3:
 * - optional leading ASCII whitespace
 * - optional destination: either `<...>` (no unescaped `<`, `>`, or line
 *   break) or a bare destination (any non-whitespace non-control chars —
 *   including apostrophes `'` and quotes `"` — with balanced parentheses up
 *   to depth 32)
 * - optional whitespace + title (`"..."`, `'...'`, or `(...)`)
 * - optional trailing whitespace + `)`
 */
function findInlineLinkCloseParen(
  text: string,
  openParenIdx: number,
  limit: number,
): number {
  let i = openParenIdx + 1;
  while (i < limit && isAsciiSpace(text.charCodeAt(i))) i++;
  if (i >= limit) return -1;
  if (text.charCodeAt(i) === 41 /* ) */) return i;

  // 1. Parse destination.
  if (text.charCodeAt(i) === 60 /* < */) {
    i++;
    let closedAngle = false;
    while (i < limit) {
      const ch = text.charCodeAt(i);
      if (ch === 92 /* \ */) {
        if (i + 1 >= limit) return -1;
        i += 2;
        continue;
      }
      if (ch === 62 /* > */) {
        i++;
        closedAngle = true;
        break;
      }
      if (ch === 10 || ch === 13 || ch === 60 /* < */) return -1;
      i++;
    }
    if (!closedAngle) return -1;
  } else {
    let parenDepth = 0;
    while (i < limit) {
      const ch = text.charCodeAt(i);
      if (ch === 92 /* \ */) {
        if (i + 1 >= limit) return -1;
        i += 2;
        continue;
      }
      if (ch === 40 /* ( */) {
        parenDepth++;
        if (parenDepth > 32) return -1;
        i++;
        continue;
      }
      if (ch === 41 /* ) */) {
        if (parenDepth === 0) return i;
        parenDepth--;
        i++;
        continue;
      }
      if (ch <= 0x20 || ch === 0x7f) {
        if (parenDepth !== 0) return -1;
        break;
      }
      i++;
    }
    if (parenDepth !== 0) return -1;
  }

  // 2. Whitespace after destination; either `)` or an optional title follows.
  const wsStart = i;
  while (i < limit && isAsciiSpace(text.charCodeAt(i))) i++;
  if (i >= limit) return -1;
  if (text.charCodeAt(i) === 41 /* ) */) return i;
  if (i === wsStart) return -1;

  // 3. Optional title delimited by `"..."`, `'...'`, or `(...)`.
  const opener = text.charCodeAt(i);
  if (opener !== 34 /* " */ && opener !== 39 /* ' */ && opener !== 40 /* ( */) {
    return -1;
  }
  const closer = opener === 40 ? 41 : opener;
  i++;
  let closedTitle = false;
  while (i < limit) {
    const ch = text.charCodeAt(i);
    if (ch === 92 /* \ */) {
      if (i + 1 >= limit) return -1;
      i += 2;
      continue;
    }
    if (ch === closer) {
      i++;
      closedTitle = true;
      break;
    }
    if (opener === 40 && ch === 40) return -1;
    i++;
  }
  if (!closedTitle) return -1;

  // 4. Optional trailing whitespace before `)`.
  while (i < limit && isAsciiSpace(text.charCodeAt(i))) i++;
  return i < limit && text.charCodeAt(i) === 41 /* ) */ ? i : -1;
}

/** CommonMark §4.7 link reference label `[ref]`: max 999 chars, no unescaped `[`. */
function findReferenceLinkCloseBracket(
  text: string,
  openBracketIdx: number,
  limit: number,
): number {
  const maxEnd = Math.min(limit, openBracketIdx + 1001);
  let i = openBracketIdx + 1;
  while (i < maxEnd) {
    const ch = text.charCodeAt(i);
    if (ch === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (ch === 91 /* [ */) return -1;
    if (ch === 93 /* ] */) return i;
    i++;
  }
  return -1;
}

/**
 * Single-pass O(L) scanner for inline protected Markdown spans inside a single
 * block slice `[rangeStart, rangeEnd)` (never crossing block boundaries):
 * - inline code spans (`` `...` ``) with lazily pre-indexed backtick runs
 * - autolinks (`<https://...>`, `<user@example.com>`)
 * - raw HTML tags, comments, processing instructions, CDATA
 * - images (`![alt](dest)`, `![alt][ref]`)
 * - link syntax & destinations (`[` and `](dest "title")` / `][ref]`) via a
 *   linear O(L) bracket stack, while keeping visible link labels inspectable.
 */
function scanInlineProtectedRanges(
  text: string,
  rangeStart: number,
  rangeEnd: number,
  out: CharRange[],
): void {
  let backtickIndex: Map<
    number,
    { positions: number[]; cursor: number }
  > | null = null;
  const findClosingBacktickRun = (from: number, len: number): number => {
    if (!backtickIndex) {
      backtickIndex = new Map();
      let p = rangeStart;
      while (p < rangeEnd) {
        if (text.charCodeAt(p) === 96 /* ` */) {
          let run = 1;
          while (p + run < rangeEnd && text.charCodeAt(p + run) === 96) run++;
          let bucket = backtickIndex.get(run);
          if (!bucket) {
            bucket = { positions: [], cursor: 0 };
            backtickIndex.set(run, bucket);
          }
          bucket.positions.push(p);
          p += run;
        } else {
          p++;
        }
      }
    }
    const bucket = backtickIndex.get(len);
    if (!bucket) return -1;
    while (
      bucket.cursor < bucket.positions.length &&
      (bucket.positions[bucket.cursor] as number) < from
    ) {
      bucket.cursor++;
    }
    return bucket.cursor < bucket.positions.length
      ? (bucket.positions[bucket.cursor] as number)
      : -1;
  };

  let noMoreGt = false;
  let noMorePiEnd = false;
  let noMoreCdataEnd = false;
  // Separate strictly-ascending stacks for `[` (link) and `![` (image) openers:
  // deactivating earlier link openers on a matched link is O(1) (`linkStack.length = 0`)
  // without scanning pending `![` image openers (CommonMark §6.3).
  const linkStack: Array<{ start: number; openBracket: number }> = [];
  const imageStack: Array<{ start: number; openBracket: number }> = [];

  let i = rangeStart;
  while (i < rangeEnd) {
    const ch = text.charCodeAt(i);
    if (ch === 92 /* \ */) {
      i += 2;
      continue;
    }

    // Inline code spans (CommonMark §6.1) — take precedence over brackets.
    if (ch === 96 /* ` */) {
      let k = 1;
      while (i + k < rangeEnd && text.charCodeAt(i + k) === 96) k++;
      const close = findClosingBacktickRun(i + k, k);
      if (close !== -1) {
        out.push({ start: i, end: close + k });
        i = close + k;
      } else {
        i += k;
      }
      continue;
    }

    // Autolinks, HTML comments, PIs, CDATA, and raw HTML tags.
    if (ch === 60 /* < */) {
      if (text.startsWith("<!--", i)) {
        const close = text.indexOf("-->", i + 4);
        const end =
          close !== -1 && close + 3 <= rangeEnd ? close + 3 : rangeEnd;
        out.push({ start: i, end });
        i = end;
        continue;
      }
      if (!noMorePiEnd && text.startsWith("<?", i)) {
        const close = text.indexOf("?>", i + 2);
        if (close !== -1 && close + 2 <= rangeEnd) {
          out.push({ start: i, end: close + 2 });
          i = close + 2;
          continue;
        }
        noMorePiEnd = true;
      }
      if (!noMoreCdataEnd && text.startsWith("<![CDATA[", i)) {
        const close = text.indexOf("]]>", i + 9);
        if (close !== -1 && close + 3 <= rangeEnd) {
          out.push({ start: i, end: close + 3 });
          i = close + 3;
          continue;
        }
        noMoreCdataEnd = true;
      }
      if (!noMoreGt) {
        const gt = text.indexOf(">", i + 1);
        if (gt === -1 || gt >= rangeEnd) {
          noMoreGt = true;
        } else {
          const slice = text.slice(i, gt + 1);
          if (
            URI_AUTOLINK_RE.test(slice) ||
            EMAIL_AUTOLINK_RE.test(slice) ||
            RAW_HTML_TAG_RE.test(slice)
          ) {
            out.push({ start: i, end: gt + 1 });
            i = gt + 1;
            continue;
          }
        }
      }
      i++;
      continue;
    }

    // Open image `![` or link `[` bracket onto its respective linear stack.
    if (
      ch === 33 /* ! */ &&
      i + 1 < rangeEnd &&
      text.charCodeAt(i + 1) === 91 /* [ */
    ) {
      imageStack.push({ start: i, openBracket: i + 1 });
      i += 2;
      continue;
    }
    if (ch === 91 /* [ */) {
      linkStack.push({ start: i, openBracket: i });
      i++;
      continue;
    }

    // Closing `]`: pop nearest opener across `linkStack` and `imageStack` in O(1).
    if (ch === 93 /* ] */ && (linkStack.length > 0 || imageStack.length > 0)) {
      const topLink =
        linkStack.length > 0 ? linkStack[linkStack.length - 1] : undefined;
      const topImage =
        imageStack.length > 0 ? imageStack[imageStack.length - 1] : undefined;
      const isImage =
        topImage !== undefined &&
        (topLink === undefined || topImage.openBracket > topLink.openBracket);
      const opener = (isImage ? imageStack.pop() : linkStack.pop()) as {
        start: number;
        openBracket: number;
      };
      if (i + 1 < rangeEnd) {
        const nextCh = text.charCodeAt(i + 1);
        if (nextCh === 40 /* ( */) {
          const closeParen = findInlineLinkCloseParen(text, i + 1, rangeEnd);
          if (closeParen !== -1) {
            if (isImage) {
              out.push({ start: opener.start, end: closeParen + 1 });
            } else {
              out.push({
                start: opener.openBracket,
                end: opener.openBracket + 1,
              });
              out.push({ start: i, end: closeParen + 1 });
              // CommonMark §6.3: links cannot contain other links; images can.
              linkStack.length = 0;
            }
            i = closeParen + 1;
            continue;
          }
        } else if (nextCh === 91 /* [ */) {
          const closeRef = findReferenceLinkCloseBracket(text, i + 1, rangeEnd);
          if (closeRef !== -1) {
            if (isImage) {
              out.push({ start: opener.start, end: closeRef + 1 });
            } else {
              out.push({
                start: opener.openBracket,
                end: opener.openBracket + 1,
              });
              out.push({ start: i, end: closeRef + 1 });
              linkStack.length = 0;
            }
            i = closeRef + 1;
            continue;
          }
        }
      }
    }

    i++;
  }
}

/**
 * Scans `[sliceStart, sliceEnd)` with `scanInlineProtectedRanges`, subtracting
 * any overlapping `blockForbidden` ranges in amortized O(1) using a shared
 * monotonic cursor across sorted non-overlapping blocks.
 */
function scanBlockExcludingForbidden(
  text: string,
  sliceStart: number,
  sliceEnd: number,
  blockForbidden: readonly CharRange[],
  forbiddenCursor: { index: number },
  out: CharRange[],
): void {
  if (sliceEnd <= sliceStart) return;
  let idx = forbiddenCursor.index;
  while (
    idx < blockForbidden.length &&
    (blockForbidden[idx] as CharRange).end <= sliceStart
  ) {
    idx++;
  }
  forbiddenCursor.index = idx;

  let cursor = sliceStart;
  while (idx < blockForbidden.length) {
    const r = blockForbidden[idx] as CharRange;
    if (r.start >= sliceEnd) break;
    if (r.start > cursor) {
      scanInlineProtectedRanges(text, cursor, r.start, out);
    }
    cursor = Math.max(cursor, r.end);
    if (r.end <= sliceEnd) {
      idx++;
      forbiddenCursor.index = idx;
    }
    if (cursor >= sliceEnd) return;
  }
  if (cursor < sliceEnd) {
    scanInlineProtectedRanges(text, cursor, sliceEnd, out);
  }
}

/**
 * Splits a GFM table row line matching `markdown-it`'s exact `escapedSplit`
 * (`lib/rules_block/table.mjs`): a `|` is escaped whenever the immediately
 * preceding character is `\` (including `\\|`), keeping it inside the cell.
 */
function scanTableRowCells(
  text: string,
  lineStart: number,
  lineEnd: number,
  blockForbidden: readonly CharRange[],
  forbiddenCursor: { index: number },
  out: CharRange[],
): void {
  let cellStart = lineStart;
  let isEscaped = false;
  for (let i = lineStart; i < lineEnd; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 124 /* | */ && !isEscaped) {
      if (i > cellStart) {
        scanBlockExcludingForbidden(
          text,
          cellStart,
          i,
          blockForbidden,
          forbiddenCursor,
          out,
        );
      }
      cellStart = i + 1;
    }
    isEscaped = ch === 92 /* \ */;
  }
  if (lineEnd > cellStart) {
    scanBlockExcludingForbidden(
      text,
      cellStart,
      lineEnd,
      blockForbidden,
      forbiddenCursor,
      out,
    );
  }
}

interface MarkdownBlockMap {
  startIdx: number;
  endIdx: number;
  isTableRow: boolean;
}

type MarkdownToken = ReturnType<MarkdownIt["parse"]>[number];

function findMarkdownForbiddenRanges(
  markdown: string,
  lines: readonly MarkdownLine[],
): {
  blockForbidden: CharRange[];
  allForbidden: CharRange[];
  beforeTokens: MarkdownToken[];
  startLineIdx: number;
  bodyStartOffset: number;
} {
  const blockRanges: CharRange[] = [];
  let startLineIdx = 0;

  // 1. YAML frontmatter at very start of file (`---` ... `---` or `...`).
  if (lines.length >= 2) {
    const first = lines[0] as MarkdownLine;
    const firstText = first.text.startsWith("\uFEFF")
      ? first.text.slice(1)
      : first.text;
    if (/^---[ \t]*$/.test(firstText)) {
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i] as MarkdownLine;
        if (/^(?:---|\.\.\.)[ \t]*$/.test(line.text)) {
          blockRanges.push({ start: first.start, end: line.rawEnd });
          startLineIdx = i + 1;
          break;
        }
      }
    }
  }

  // 2. CommonMark/GFM block parse via `markdown-it`: catches ALL fenced code
  // blocks (top-level, blockquotes, bullet/numbered list items, nested
  // containers), indented code blocks, and raw HTML blocks with exact line maps.
  // The full token tree is reused as the pre-edit structural baseline so the
  // entire batch executes only 2 full-document parses (before + after).
  const bodyStartOffset =
    startLineIdx > 0 ? (lines[startLineIdx]?.start ?? markdown.length) : 0;
  const bodyForParser =
    startLineIdx > 0
      ? "\n".repeat(startLineIdx) + markdown.slice(bodyStartOffset)
      : markdown;
  const beforeTokens = mdParser.parse(bodyForParser, {});
  const inlineBlockMaps: MarkdownBlockMap[] = [];
  for (const token of beforeTokens) {
    if (
      (token.type === "fence" ||
        token.type === "code_block" ||
        token.type === "html_block") &&
      token.map
    ) {
      const startIdx = Math.max(0, token.map[0]);
      const endIdx = Math.min(lines.length, token.map[1]);
      if (endIdx > startIdx) {
        const firstLine = lines[startIdx] as MarkdownLine;
        const lastLine = lines[endIdx - 1] as MarkdownLine;
        blockRanges.push({ start: firstLine.start, end: lastLine.rawEnd });
      }
    } else if (
      (token.type === "inline" || token.type === "tr_open") &&
      token.map
    ) {
      const startIdx = Math.max(startLineIdx, token.map[0]);
      const endIdx = Math.min(lines.length, token.map[1]);
      if (endIdx > startIdx) {
        inlineBlockMaps.push({
          startIdx,
          endIdx,
          isTableRow: token.type === "tr_open",
        });
      }
    }
  }

  // 3. Raw <script> / <style> HTML blocks in Markdown (belt-and-suspenders).
  RAW_HTML_FORBIDDEN_RE.lastIndex = 0;
  for (
    let m = RAW_HTML_FORBIDDEN_RE.exec(markdown);
    m !== null;
    m = RAW_HTML_FORBIDDEN_RE.exec(markdown)
  ) {
    blockRanges.push({ start: m.index, end: m.index + m[0].length });
  }

  // 4. Reference link definitions (`[id]: url "title"`) and table delimiter rows.
  const preMergedBlocks = mergeSortedRanges(blockRanges);
  for (let i = startLineIdx; i < lines.length; i++) {
    const line = lines[i] as MarkdownLine;
    if (
      isCoveredBySorted(
        line.start,
        Math.max(line.start + 1, line.contentEnd),
        preMergedBlocks,
      )
    ) {
      continue;
    }
    if (TABLE_DELIMITER_RE.test(line.text)) {
      blockRanges.push({ start: line.start, end: line.rawEnd });
      continue;
    }
    const refMatch = REF_LINK_DEF_RE.exec(line.text);
    if (refMatch) {
      let endOffset = line.rawEnd;
      const rest = (refMatch[1] ?? "").trim();
      let nextIdx = i + 1;
      if (rest.length === 0 && nextIdx < lines.length) {
        const destLine = lines[nextIdx] as MarkdownLine;
        if (destLine.text.trim().length > 0) {
          endOffset = destLine.rawEnd;
          nextIdx++;
        }
      }
      if (nextIdx < lines.length) {
        const titleLine = lines[nextIdx] as MarkdownLine;
        if (REF_TITLE_ONLY_RE.test(titleLine.text)) {
          endOffset = titleLine.rawEnd;
          nextIdx++;
        }
      }
      blockRanges.push({ start: line.start, end: endOffset });
      i = nextIdx - 1;
    }
  }

  const blockForbidden = mergeSortedRanges(blockRanges);

  // 5. Inline protected spans (code spans, link destinations/brackets, images,
  // autolinks, raw HTML tags/comments) scanned strictly PER BLOCK (never across
  // block boundaries, so an unmatched backtick/bracket in a heading or list
  // item can never poison a subsequent paragraph) with a single monotonic
  // forbidden-range pointer across sorted blocks.
  inlineBlockMaps.sort(
    (a, b) => a.startIdx - b.startIdx || a.endIdx - b.endIdx,
  );
  const inlineRanges: CharRange[] = [];
  const scannedLines = new Uint8Array(lines.length);
  const blockCursor = { index: 0 };
  for (const block of inlineBlockMaps) {
    if (block.isTableRow) {
      for (let li = block.startIdx; li < block.endIdx; li++) {
        scannedLines[li] = 1;
        const line = lines[li] as MarkdownLine;
        scanTableRowCells(
          markdown,
          line.start,
          line.contentEnd,
          blockForbidden,
          blockCursor,
          inlineRanges,
        );
      }
    } else {
      for (let li = block.startIdx; li < block.endIdx; li++) {
        scannedLines[li] = 1;
      }
      const firstLine = lines[block.startIdx] as MarkdownLine;
      const lastLine = lines[block.endIdx - 1] as MarkdownLine;
      scanBlockExcludingForbidden(
        markdown,
        firstLine.start,
        lastLine.contentEnd,
        blockForbidden,
        blockCursor,
        inlineRanges,
      );
    }
  }
  // Safety net: scan any uncovered non-forbidden line individually so no inline
  // syntax outside standard `inline`/`tr_open` maps is ever missed.
  const safetyCursor = { index: 0 };
  for (let li = startLineIdx; li < lines.length; li++) {
    if (scannedLines[li] === 1) continue;
    const line = lines[li] as MarkdownLine;
    if (line.contentEnd <= line.start) continue;
    scanBlockExcludingForbidden(
      markdown,
      line.start,
      line.contentEnd,
      blockForbidden,
      safetyCursor,
      inlineRanges,
    );
  }

  const allForbidden = mergeSortedRanges([...blockForbidden, ...inlineRanges]);
  return {
    blockForbidden,
    allForbidden,
    beforeTokens,
    startLineIdx,
    bodyStartOffset,
  };
}

function tokenAttrsEqual(
  a: ReadonlyArray<readonly [string, string]> | null | undefined,
  b: ReadonlyArray<readonly [string, string]> | null | undefined,
): boolean {
  const aList = a ?? [];
  const bList = b ?? [];
  if (aList.length !== bList.length) return false;
  for (let i = 0; i < aList.length; i++) {
    const pairA = aList[i];
    const pairB = bList[i];
    if (!pairA || !pairB || pairA[0] !== pairB[0] || pairA[1] !== pairB[1]) {
      return false;
    }
  }
  return true;
}

function tokenMapsEqual(
  a: readonly number[] | null | undefined,
  b: readonly number[] | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isOnlyPlainTextTokens(
  tokens: readonly MarkdownToken[] | null | undefined,
): boolean {
  if (!tokens || tokens.length === 0) return false;
  for (let i = 0; i < tokens.length; i++) {
    if ((tokens[i] as MarkdownToken).type !== "text") return false;
  }
  return true;
}

function isPlainSingleLineParagraphAt(
  tokens: readonly MarkdownToken[],
  idx: number,
  allowedLines: ReadonlySet<number>,
): boolean {
  if (idx + 2 >= tokens.length) return false;
  const open = tokens[idx] as MarkdownToken;
  const inline = tokens[idx + 1] as MarkdownToken;
  const close = tokens[idx + 2] as MarkdownToken;
  if (
    open.type !== "paragraph_open" ||
    inline.type !== "inline" ||
    close.type !== "paragraph_close"
  ) {
    return false;
  }
  if (
    open.map?.length !== 2 ||
    open.map[1] !== open.map[0] + 1 ||
    !allowedLines.has(open.map[0] as number)
  ) {
    return false;
  }
  return isOnlyPlainTextTokens(inline.children);
}

/**
 * Verifies two full-document `markdown-it` token trees have identical block and
 * inline structure (types, tags, nesting, level, line maps, attrs/hrefs, info,
 * markup, and code/HTML contents), differing ONLY in plain `text` `.content`
 * (and, on lines in `emptyTransitionLines`, a single-line plain-text leaf
 * transitioning cleanly between empty and non-empty plain text).
 */
function hasIdenticalMarkdownTokenTree(
  before: readonly MarkdownToken[],
  after: readonly MarkdownToken[],
  emptyTransitionLines: ReadonlySet<number> = new Set(),
): boolean {
  let ia = 0;
  let ib = 0;
  let currentRowLine: number | undefined;
  const allowEmpty = emptyTransitionLines.size > 0;

  while (ia < before.length || ib < after.length) {
    if (allowEmpty) {
      if (
        ia < before.length &&
        isPlainSingleLineParagraphAt(before, ia, emptyTransitionLines) &&
        (ib >= after.length ||
          (after[ib] as MarkdownToken).type !== "paragraph_open" ||
          !tokenMapsEqual(
            (before[ia] as MarkdownToken).map,
            (after[ib] as MarkdownToken).map,
          ))
      ) {
        ia += 3;
        continue;
      }
      if (
        ib < after.length &&
        isPlainSingleLineParagraphAt(after, ib, emptyTransitionLines) &&
        (ia >= before.length ||
          (before[ia] as MarkdownToken).type !== "paragraph_open" ||
          !tokenMapsEqual(
            (before[ia] as MarkdownToken).map,
            (after[ib] as MarkdownToken).map,
          ))
      ) {
        ib += 3;
        continue;
      }
    }

    if (ia >= before.length || ib >= after.length) return false;
    const a = before[ia] as MarkdownToken;
    const b = after[ib] as MarkdownToken;

    const blockquoteMapOk =
      allowEmpty &&
      a.type === "blockquote_open" &&
      b.type === "blockquote_open" &&
      a.map &&
      b.map &&
      a.map.length === 2 &&
      b.map.length === 2 &&
      a.map[0] === b.map[0] &&
      emptyTransitionLines.has(a.map[0] as number) &&
      Math.abs((a.map[1] as number) - (b.map[1] as number)) <= 1;

    const { level: aNestDepth } = a;
    const { level: bNestDepth } = b;
    if (
      a.type !== b.type ||
      a.tag !== b.tag ||
      a.nesting !== b.nesting ||
      aNestDepth !== bNestDepth ||
      a.block !== b.block ||
      a.hidden !== b.hidden ||
      a.info !== b.info ||
      !tokenAttrsEqual(a.attrs, b.attrs) ||
      (!blockquoteMapOk && !tokenMapsEqual(a.map, b.map))
    ) {
      return false;
    }

    if (a.type === "tr_open" && a.map && a.map.length === 2) {
      currentRowLine = a.map[0];
    } else if (a.type === "tr_close") {
      currentRowLine = undefined;
    }

    if (a.type === "text") {
      // Plain text token `.content` is the only field allowed to differ.
      ia++;
      ib++;
      continue;
    }
    if (a.markup !== b.markup) return false;
    if (a.type !== "inline" && a.content !== b.content) {
      return false;
    }
    const aChildren = a.children ?? [];
    const bChildren = b.children ?? [];
    if (aChildren.length > 0 || bChildren.length > 0) {
      const inlineLine =
        a.type === "inline" ? (a.map?.[0] ?? currentRowLine) : undefined;
      const isAllowedEmptyInlineTransition =
        allowEmpty &&
        inlineLine !== undefined &&
        emptyTransitionLines.has(inlineLine) &&
        ((aChildren.length === 0 && isOnlyPlainTextTokens(bChildren)) ||
          (bChildren.length === 0 && isOnlyPlainTextTokens(aChildren)));
      if (
        !isAllowedEmptyInlineTransition &&
        !hasIdenticalMarkdownTokenTree(
          aChildren,
          bChildren,
          emptyTransitionLines,
        )
      ) {
        return false;
      }
    }
    ia++;
    ib++;
  }
  return true;
}

function lowerBoundRangeByEnd(
  ranges: readonly CharRange[],
  pos: number,
): number {
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((ranges[mid] as CharRange).end <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function validateMarkdownAfterText(
  afterText: string,
  targetLine: MarkdownLine,
  chosenStart: number,
  chosenEnd: number,
  patchIndex: number,
): InlineEditPatchFailure | null {
  if (UNSAFE_MARKDOWN_AFTER_RE.test(afterText)) {
    return {
      ok: false,
      code: "rejected",
      reason: "unsafe_markup",
      patchIndex,
      message: `Patch ${patchIndex}: afterText contains forbidden Markdown structural syntax or HTML characters.`,
    };
  }
  if (targetLine.text.includes("|") && afterText.includes("|")) {
    return {
      ok: false,
      code: "rejected",
      reason: "unsafe_markup",
      patchIndex,
      message: `Patch ${patchIndex}: afterText cannot contain "|" inside a Markdown table row.`,
    };
  }

  const relStart = chosenStart - targetLine.start;
  const relEnd = chosenEnd - targetLine.start;
  if (relStart < 0 || relEnd > targetLine.text.length) {
    return {
      ok: false,
      code: "rejected",
      reason: "unsafe_markup",
      patchIndex,
      message: `Patch ${patchIndex}: Markdown inline edits cannot span across line boundaries.`,
    };
  }
  return null;
}

function lineMatchesBlockKind(
  text: string,
  kind: InlineEditMarkdownBlockKind,
): boolean {
  const trimmed = text.trimStart();
  switch (kind) {
    case "heading":
      return /^#{1,6}(?:[ \t]|$)/.test(trimmed);
    case "list_item":
      return /^(?:[-*+]|[0-9]{1,9}[.)])[ \t]+/.test(trimmed);
    case "blockquote":
      return /^>/.test(trimmed);
    case "table_cell":
      return trimmed.includes("|");
    case "paragraph":
      return (
        trimmed.length > 0 &&
        !/^#{1,6}(?:[ \t]|$)/.test(trimmed) &&
        !/^(?:[-*+]|[0-9]{1,9}[.)])[ \t]+/.test(trimmed) &&
        !/^>/.test(trimmed)
      );
  }
}

function findLineForOffset(
  lines: readonly MarkdownLine[],
  offset: number,
): MarkdownLine | undefined {
  let lo = 0;
  let hi = lines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const line = lines[mid] as MarkdownLine;
    if (offset < line.start) hi = mid - 1;
    else if (offset >= line.rawEnd && mid < lines.length - 1) lo = mid + 1;
    else return line;
  }
  return lines[lines.length - 1];
}

function findOccurrencesInRange(
  haystack: string,
  needle: string,
  rangeStart: number,
  rangeEnd: number,
): number[] {
  const out: number[] = [];
  const maxStart = rangeEnd - needle.length;
  let from = rangeStart;
  while (from <= maxStart) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1 || idx > maxStart) break;
    out.push(idx);
    from = idx + 1;
  }
  return out;
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  return findOccurrencesInRange(haystack, needle, 0, haystack.length);
}

interface PendingMarkdownEdit {
  start: number;
  end: number;
  currentText: string;
  replacement: string;
  patchIndex: number;
}

function findEmptyTableCellSlots(
  markdown: string,
  line: MarkdownLine,
  allForbidden: readonly CharRange[],
  pending?: ReadonlyMap<string, PendingMarkdownEdit>,
): Array<{ start: number; end: number }> {
  const segments: Array<{ start: number; end: number }> = [];
  let cellStart = line.start;
  let isEscaped = false;
  for (let i = line.start; i < line.contentEnd; i++) {
    const ch = markdown.charCodeAt(i);
    if (ch === 124 /* | */ && !isEscaped) {
      segments.push({ start: cellStart, end: i });
      cellStart = i + 1;
    }
    isEscaped = ch === 92 /* \ */;
  }
  segments.push({ start: cellStart, end: line.contentEnd });

  let from = 0;
  let to = segments.length;
  if (
    to > 1 &&
    markdown
      .slice((segments[0] as CharRange).start, (segments[0] as CharRange).end)
      .trim().length === 0
  ) {
    from = 1;
  }
  if (
    to - from > 1 &&
    markdown
      .slice(
        (segments[to - 1] as CharRange).start,
        (segments[to - 1] as CharRange).end,
      )
      .trim().length === 0
  ) {
    to -= 1;
  }

  const lineEdits: PendingMarkdownEdit[] = [];
  if (pending && pending.size > 0) {
    for (const edit of pending.values()) {
      if (edit.start >= line.start && edit.end <= line.contentEnd) {
        lineEdits.push(edit);
      }
    }
  }

  const slots: Array<{ start: number; end: number }> = [];
  for (let s = from; s < to; s++) {
    const seg = segments[s] as CharRange;
    if (
      seg.end > seg.start &&
      overlapsAnySorted(seg.start, seg.end, allForbidden)
    ) {
      continue;
    }
    const segEdits = lineEdits.filter(
      (e) => e.start >= seg.start && e.end <= seg.end,
    );
    const originallyEmpty =
      markdown.slice(seg.start, seg.end).trim().length === 0;
    if (originallyEmpty) {
      // If an earlier patch in this batch already filled this empty cell,
      // exclude it so subsequent patches resolve sequentially against the
      // remaining empty cells.
      if (segEdits.some((e) => e.replacement.trim().length > 0)) {
        continue;
      }
      const insertAt = seg.end - seg.start >= 2 ? seg.start + 1 : seg.end;
      slots.push({ start: insertAt, end: insertAt });
    } else if (segEdits.length > 0) {
      // Check whether earlier patches in this batch cleared this cell to empty.
      const sorted = [...segEdits].sort((a, b) => a.start - b.start);
      let cursor = seg.start;
      let effective = "";
      for (const e of sorted) {
        effective += markdown.slice(cursor, e.start) + e.replacement;
        cursor = e.end;
      }
      effective += markdown.slice(cursor, seg.end);
      if (effective.trim().length === 0) {
        const first = sorted[0] as PendingMarkdownEdit;
        slots.push({ start: first.start, end: first.end });
      }
    }
  }
  return slots;
}

function resolveEmptyMarkdownLineSlot(
  markdown: string,
  targetLine: MarkdownLine,
  locator: InlineEditMarkdownBlockLocator,
  allForbidden: readonly CharRange[],
  patchIndex: number,
  pending?: ReadonlyMap<string, PendingMarkdownEdit>,
): { ok: true; start: number; end: number } | InlineEditPatchFailure {
  const text = targetLine.text;
  const kind = locator.blockKind;

  if (kind === "heading") {
    if (!/^[ \t]{0,3}#{1,6}[ \t]+$/.test(text)) {
      return {
        ok: false,
        code: "conflict",
        reason: "before_text_mismatch",
        patchIndex,
        actualText: text,
        message: `Patch ${patchIndex}: line ${targetLine.lineNumber} is not an empty heading.`,
      };
    }
    return {
      ok: true,
      start: targetLine.contentEnd,
      end: targetLine.contentEnd,
    };
  }

  if (kind === "list_item") {
    if (!/^[ \t]*(?:[-*+]|[0-9]{1,9}[.)])[ \t]+$/.test(text)) {
      return {
        ok: false,
        code: "conflict",
        reason: "before_text_mismatch",
        patchIndex,
        actualText: text,
        message: `Patch ${patchIndex}: line ${targetLine.lineNumber} is not an empty list item.`,
      };
    }
    return {
      ok: true,
      start: targetLine.contentEnd,
      end: targetLine.contentEnd,
    };
  }

  if (kind === "blockquote") {
    if (!/^[ \t]*(?:>[ \t]?)+$/.test(text)) {
      return {
        ok: false,
        code: "conflict",
        reason: "before_text_mismatch",
        patchIndex,
        actualText: text,
        message: `Patch ${patchIndex}: line ${targetLine.lineNumber} is not an empty blockquote.`,
      };
    }
    return {
      ok: true,
      start: targetLine.contentEnd,
      end: targetLine.contentEnd,
    };
  }

  if (kind === "table_cell") {
    if (!lineMatchesBlockKind(text, "table_cell")) {
      return {
        ok: false,
        code: "conflict",
        reason: "locator_not_found",
        patchIndex,
        message: `Patch ${patchIndex}: line ${targetLine.lineNumber} does not match blockKind "table_cell".`,
      };
    }
    const emptyCells = findEmptyTableCellSlots(
      markdown,
      targetLine,
      allForbidden,
      pending,
    );
    if (emptyCells.length === 0) {
      return {
        ok: false,
        code: "conflict",
        reason: "before_text_mismatch",
        patchIndex,
        actualText: text,
        message: `Patch ${patchIndex}: no empty table cell found on line ${targetLine.lineNumber}.`,
      };
    }
    if (locator.occurrence !== undefined) {
      const picked = emptyCells[locator.occurrence];
      if (!picked) {
        return {
          ok: false,
          code: "conflict",
          reason: "locator_not_found",
          patchIndex,
          matchCount: emptyCells.length,
          message: `Patch ${patchIndex}: occurrence ${locator.occurrence} out of range on line ${targetLine.lineNumber} (${emptyCells.length} empty cells).`,
        };
      }
      return { ok: true, start: picked.start, end: picked.end };
    }
    if (emptyCells.length > 1) {
      return {
        ok: false,
        code: "conflict",
        reason: "ambiguous_locator",
        patchIndex,
        matchCount: emptyCells.length,
        message: `Patch ${patchIndex}: ${emptyCells.length} empty table cells found on line ${targetLine.lineNumber}; specify occurrence.`,
      };
    }
    const only = emptyCells[0] as { start: number; end: number };
    return { ok: true, start: only.start, end: only.end };
  }

  if (kind === "paragraph") {
    if (!/^[ \t]*$/.test(text)) {
      return {
        ok: false,
        code: "conflict",
        reason: "before_text_mismatch",
        patchIndex,
        actualText: text,
        message: `Patch ${patchIndex}: line ${targetLine.lineNumber} is not an empty paragraph line.`,
      };
    }
    return { ok: true, start: targetLine.start, end: targetLine.contentEnd };
  }

  // No explicit blockKind hint: match any empty single-line Markdown leaf.
  if (
    /^[ \t]{0,3}#{1,6}[ \t]+$/.test(text) ||
    /^[ \t]*(?:[-*+]|[0-9]{1,9}[.)])[ \t]+$/.test(text) ||
    /^[ \t]*(?:>[ \t]?)+$/.test(text)
  ) {
    return {
      ok: true,
      start: targetLine.contentEnd,
      end: targetLine.contentEnd,
    };
  }
  if (/^[ \t]*$/.test(text)) {
    return { ok: true, start: targetLine.start, end: targetLine.contentEnd };
  }
  return {
    ok: false,
    code: "conflict",
    reason: "before_text_mismatch",
    patchIndex,
    actualText: text,
    message: `Patch ${patchIndex}: line ${targetLine.lineNumber} is not empty.`,
  };
}

/**
 * Surgically patches editable plain-text spans in raw Markdown source while
 * preserving YAML frontmatter, fenced/indented code blocks, raw HTML,
 * reference definitions, inline code, autolinks, and link destinations 100%
 * byte-for-byte verbatim, and rejecting any Markdown structure injection.
 */
export function applyMarkdownInlinePatches(
  markdown: string,
  patches: readonly InlineEditPatch[],
): InlineEditPatchOutcome {
  if (patches.length === 0) {
    return { ok: true, content: markdown, appliedPatches: 0 };
  }

  const lines = indexMarkdownLines(markdown);
  const {
    blockForbidden,
    allForbidden,
    beforeTokens,
    startLineIdx,
    bodyStartOffset,
  } = findMarkdownForbiddenRanges(markdown, lines);

  const pending = new Map<string, PendingMarkdownEdit>();
  const emptyTransitionLines = new Set<number>();

  for (let i = 0; i < patches.length; i++) {
    const patch = patches[i] as InlineEditPatch;
    if (patch.locator.kind !== "markdown_block") {
      return {
        ok: false,
        code: "rejected",
        reason: "invalid_locator_for_format",
        patchIndex: i,
        message: `Patch ${i} uses ${patch.locator.kind} locator on a Markdown artifact.`,
      };
    }

    const locator: InlineEditMarkdownBlockLocator = patch.locator;

    if (patch.beforeText.length === 0 && locator.line === undefined) {
      return {
        ok: false,
        code: "rejected",
        reason: "empty_before_text",
        patchIndex: i,
        message: `Patch ${i}: Markdown inline edit with empty beforeText requires an explicit line locator.`,
      };
    }

    // Fail fast on obvious structural characters in afterText before scanning.
    if (UNSAFE_MARKDOWN_AFTER_RE.test(patch.afterText)) {
      return {
        ok: false,
        code: "rejected",
        reason: "unsafe_markup",
        patchIndex: i,
        message: `Patch ${i}: afterText contains forbidden Markdown structural syntax or HTML characters.`,
      };
    }

    let chosenStart: number | undefined;
    let chosenEnd: number | undefined;
    let resolvedLine: MarkdownLine | undefined;

    if (locator.line !== undefined) {
      let targetLine = lines[locator.line - 1];
      if (
        !targetLine &&
        patch.beforeText.length === 0 &&
        locator.line === lines.length + 1 &&
        markdown.length > 0 &&
        (markdown.endsWith("\n") || markdown.endsWith("\r"))
      ) {
        targetLine = {
          lineNumber: locator.line,
          start: markdown.length,
          contentEnd: markdown.length,
          rawEnd: markdown.length,
          text: "",
        };
      }
      if (!targetLine) {
        return {
          ok: false,
          code: "conflict",
          reason: "locator_not_found",
          patchIndex: i,
          message: `Patch ${i}: line ${locator.line} is out of range (1..${lines.length}).`,
        };
      }
      if (
        overlapsAnySorted(
          targetLine.start,
          Math.max(targetLine.start + 1, targetLine.contentEnd),
          blockForbidden,
        )
      ) {
        return {
          ok: false,
          code: "rejected",
          reason: "forbidden_region",
          patchIndex: i,
          message: `Patch ${i}: line ${locator.line} is inside YAML frontmatter, a code block, raw HTML, or a protected block.`,
        };
      }

      if (patch.beforeText.length === 0) {
        const slot = resolveEmptyMarkdownLineSlot(
          markdown,
          targetLine,
          locator,
          allForbidden,
          i,
          pending,
        );
        if (!slot.ok) return slot;
        chosenStart = slot.start;
        chosenEnd = slot.end;
        resolvedLine = targetLine;
      } else {
        if (
          locator.blockKind &&
          !lineMatchesBlockKind(targetLine.text, locator.blockKind)
        ) {
          return {
            ok: false,
            code: "conflict",
            reason: "locator_not_found",
            patchIndex: i,
            message: `Patch ${i}: line ${locator.line} does not match blockKind "${locator.blockKind}".`,
          };
        }

        const lineMatches = findOccurrencesInRange(
          markdown,
          patch.beforeText,
          targetLine.start,
          targetLine.contentEnd,
        );
        const editableMatches: number[] = [];
        let hitForbidden = false;
        let rIdx = lowerBoundRangeByEnd(allForbidden, targetLine.start);
        for (const pos of lineMatches) {
          const end = pos + patch.beforeText.length;
          while (
            rIdx < allForbidden.length &&
            (allForbidden[rIdx] as CharRange).end <= pos
          ) {
            rIdx++;
          }
          const range = allForbidden[rIdx];
          if (range && range.start < end && range.end > pos) {
            hitForbidden = true;
          } else {
            editableMatches.push(pos);
          }
        }

        if (editableMatches.length === 0) {
          if (hitForbidden) {
            return {
              ok: false,
              code: "rejected",
              reason: "forbidden_region",
              patchIndex: i,
              message: `Patch ${i}: matched text on line ${locator.line} overlaps a protected Markdown span.`,
            };
          }
          return {
            ok: false,
            code: "conflict",
            reason: "before_text_mismatch",
            patchIndex: i,
            actualText: targetLine.text,
            message: `Patch ${i}: beforeText not found on line ${locator.line}.`,
          };
        }

        if (locator.occurrence !== undefined) {
          const picked = editableMatches[locator.occurrence];
          if (picked === undefined) {
            return {
              ok: false,
              code: "conflict",
              reason: "locator_not_found",
              patchIndex: i,
              matchCount: editableMatches.length,
              message: `Patch ${i}: occurrence ${locator.occurrence} out of range on line ${locator.line} (${editableMatches.length} matches).`,
            };
          }
          chosenStart = picked;
          chosenEnd = picked + patch.beforeText.length;
        } else if (editableMatches.length > 1) {
          return {
            ok: false,
            code: "conflict",
            reason: "ambiguous_locator",
            patchIndex: i,
            matchCount: editableMatches.length,
            message: `Patch ${i}: beforeText matched ${editableMatches.length} times on line ${locator.line}; specify occurrence.`,
          };
        } else {
          chosenStart = editableMatches[0] as number;
          chosenEnd = chosenStart + patch.beforeText.length;
        }
        resolvedLine = targetLine;
      }
    } else {
      const allMatches = findAllOccurrences(markdown, patch.beforeText);
      const editableMatches: number[] = [];
      let forbiddenMatches = 0;

      // Two-pointer monotonic cursor: O(N + R) total over sorted matches & disjoint ranges.
      let rIdx = 0;
      for (const pos of allMatches) {
        const end = pos + patch.beforeText.length;
        while (
          rIdx < allForbidden.length &&
          (allForbidden[rIdx] as CharRange).end <= pos
        ) {
          rIdx++;
        }
        const range = allForbidden[rIdx];
        if (range && range.start < end && range.end > pos) {
          forbiddenMatches++;
          continue;
        }
        if (locator.blockKind) {
          const line = findLineForOffset(lines, pos);
          if (!line || !lineMatchesBlockKind(line.text, locator.blockKind)) {
            continue;
          }
        }
        editableMatches.push(pos);
      }

      if (editableMatches.length === 0) {
        if (forbiddenMatches > 0) {
          return {
            ok: false,
            code: "rejected",
            reason: "forbidden_region",
            patchIndex: i,
            message: `Patch ${i}: beforeText only appears inside a protected Markdown region.`,
          };
        }
        return {
          ok: false,
          code: "conflict",
          reason: "before_text_mismatch",
          patchIndex: i,
          message: `Patch ${i}: beforeText not found in editable Markdown content.`,
        };
      }

      if (locator.occurrence !== undefined) {
        const picked = editableMatches[locator.occurrence];
        if (picked === undefined) {
          return {
            ok: false,
            code: "conflict",
            reason: "locator_not_found",
            patchIndex: i,
            matchCount: editableMatches.length,
            message: `Patch ${i}: occurrence ${locator.occurrence} out of range (${editableMatches.length} editable matches).`,
          };
        }
        chosenStart = picked;
        chosenEnd = picked + patch.beforeText.length;
      } else if (editableMatches.length > 1) {
        return {
          ok: false,
          code: "conflict",
          reason: "ambiguous_locator",
          patchIndex: i,
          matchCount: editableMatches.length,
          message: `Patch ${i}: beforeText matched ${editableMatches.length} editable locations; specify line or occurrence.`,
        };
      } else {
        chosenStart = editableMatches[0] as number;
        chosenEnd = chosenStart + patch.beforeText.length;
      }
      resolvedLine = findLineForOffset(lines, chosenStart);
    }

    if (resolvedLine) {
      const syntaxError = validateMarkdownAfterText(
        patch.afterText,
        resolvedLine,
        chosenStart,
        chosenEnd,
        i,
      );
      if (syntaxError) return syntaxError;
      if (
        (patch.beforeText.length > 0 && patch.afterText.length === 0) ||
        (patch.beforeText.length === 0 && patch.afterText.length > 0)
      ) {
        emptyTransitionLines.add(resolvedLine.lineNumber - 1);
      }
    }

    const key = `${chosenStart}:${chosenEnd}`;
    if (pending.has(key)) {
      return {
        ok: false,
        code: "conflict",
        reason: "overlapping_patch",
        patchIndex: i,
        message: `Patch ${i}: duplicate or overlapping Markdown edit span [${chosenStart}, ${chosenEnd}].`,
      };
    }

    pending.set(key, {
      start: chosenStart,
      end: chosenEnd,
      currentText: patch.afterText,
      replacement: patch.afterText,
      patchIndex: i,
    });
  }

  const edits = [...pending.values()].sort((a, b) => b.start - a.start);
  for (let i = 0; i + 1 < edits.length; i++) {
    const right = edits[i] as (typeof edits)[number];
    const left = edits[i + 1] as (typeof edits)[number];
    if (left.end > right.start) {
      return {
        ok: false,
        code: "conflict",
        reason: "overlapping_patch",
        patchIndex: i,
        message: `Overlapping Markdown edit spans detected at offsets [${left.start}, ${left.end}] and [${right.start}, ${right.end}].`,
      };
    }
  }

  // Assemble the patched document in a single O(N) forward pass.
  const chunks: string[] = [];
  let cursor = 0;
  for (let i = edits.length - 1; i >= 0; i--) {
    const edit = edits[i] as (typeof edits)[number];
    chunks.push(markdown.slice(cursor, edit.start), edit.replacement);
    cursor = edit.end;
  }
  chunks.push(markdown.slice(cursor));
  const out = chunks.join("");

  // Parse the FULL post-edit document ONCE and verify its token tree matches
  // `beforeTokens` identically (differing ONLY in plain `text` `.content`).
  // This gives O(1) = 2 total parses for any batch size while preserving full
  // document context (tab-indented list continuations, reference-link defs,
  // cross-line/multi-patch emphasis, Setext underlines, etc.).
  const afterBodyForParser =
    startLineIdx > 0
      ? "\n".repeat(startLineIdx) + out.slice(bodyStartOffset)
      : out;
  const afterTokens = mdParser.parse(afterBodyForParser, {});
  if (
    !hasIdenticalMarkdownTokenTree(
      beforeTokens,
      afterTokens,
      emptyTransitionLines,
    )
  ) {
    return {
      ok: false,
      code: "rejected",
      reason: "unsafe_markup",
      patchIndex: 0,
      message:
        "Patch 0: replacement text would alter Markdown document block or inline structure.",
    };
  }

  return { ok: true, content: out, appliedPatches: patches.length };
}

/**
 * Unified entry point for surgical inline patching (HTML & Markdown).
 * Reusable by REST route, DO room (Slice 3), and unit tests.
 */
export function applyInlineEditPatches(
  source: string,
  format: "html" | "markdown",
  patches: readonly InlineEditPatch[],
): InlineEditPatchOutcome {
  if (format === "html") return applyHtmlInlinePatches(source, patches);
  return applyMarkdownInlinePatches(source, patches);
}
