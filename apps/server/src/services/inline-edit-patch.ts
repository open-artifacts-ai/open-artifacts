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

function findMarkdownForbiddenRanges(
  markdown: string,
  lines: readonly MarkdownLine[],
): {
  blockForbidden: CharRange[];
  allForbidden: CharRange[];
  enclosingBlocks: MarkdownBlockMap[];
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
  const bodyForParser =
    startLineIdx > 0
      ? "\n".repeat(startLineIdx) +
        markdown.slice(lines[startLineIdx]?.start ?? markdown.length)
      : markdown;
  const tokens = mdParser.parse(bodyForParser, {});
  const inlineBlockMaps: MarkdownBlockMap[] = [];
  for (const token of tokens) {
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
  return { blockForbidden, allForbidden, enclosingBlocks: inlineBlockMaps };
}

interface MarkdownTokenLike {
  type: string;
  tag?: string;
  children?: readonly MarkdownTokenLike[] | null;
}

function collectInlineTokenTypes(
  children: readonly MarkdownTokenLike[] | null | undefined,
  out: string[],
): void {
  if (!children) return;
  for (const child of children) {
    if (child.type !== "text") {
      out.push(child.tag ? `${child.type}:${child.tag}` : child.type);
    }
    if (child.children && child.children.length > 0) {
      out.push("(");
      collectInlineTokenTypes(child.children, out);
      out.push(")");
    }
  }
}

function markdownStructure(text: string): {
  block: string;
  inline: string;
  allCodeBlock: boolean;
} {
  const tokens = mdParser.parse(text, {});
  const blockParts: string[] = [];
  const inlineParts: string[] = [];
  let allCodeBlock = tokens.length > 0;
  for (const t of tokens) {
    if (t.type !== "code_block") allCodeBlock = false;
    if (t.type === "inline") {
      blockParts.push("inline");
      collectInlineTokenTypes(t.children, inlineParts);
      inlineParts.push("|");
    } else {
      blockParts.push(t.tag ? `${t.type}:${t.tag}` : t.type);
    }
  }
  return {
    block: blockParts.join(","),
    inline: inlineParts.join(","),
    allCodeBlock,
  };
}

function stripCommonLeadingSpaces(
  beforeBlock: string,
  afterBlock: string,
): [string, string] {
  const beforeLines = beforeBlock.split(/\r\n?|\n/);
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of beforeLines) {
    if (line.trim().length === 0) continue;
    let spaces = 0;
    while (spaces < line.length && line.charCodeAt(spaces) === 32) spaces++;
    if (spaces < minIndent) minIndent = spaces;
  }
  if (!Number.isFinite(minIndent) || minIndent < 4) {
    return [beforeBlock, afterBlock];
  }
  const dedent = (s: string) =>
    s
      .split(/\r\n?|\n/)
      .map((line) => {
        let i = 0;
        while (i < minIndent && i < line.length && line.charCodeAt(i) === 32) {
          i++;
        }
        return line.slice(i);
      })
      .join("\n");
  return [dedent(beforeBlock), dedent(afterBlock)];
}

function hasIdenticalMarkdownStructure(
  beforeText: string,
  afterText: string,
): boolean {
  const beforeStruct = markdownStructure(beforeText);
  const afterStruct = markdownStructure(afterText);
  if (
    afterStruct.block !== beforeStruct.block ||
    afterStruct.inline !== beforeStruct.inline
  ) {
    return false;
  }
  // If an isolated block slice from a deeply nested list had >= 4 leading
  // spaces, standalone `mdParser.parse` parses it as a `code_block` and skips
  // inline parsing. Dedent common leading spaces and re-compare so cross-line
  // emphasis inside nested lists is also caught.
  if (beforeStruct.allCodeBlock) {
    const [dedentedBefore, dedentedAfter] = stripCommonLeadingSpaces(
      beforeText,
      afterText,
    );
    if (dedentedBefore !== beforeText || dedentedAfter !== afterText) {
      const dBefore = markdownStructure(dedentedBefore);
      const dAfter = markdownStructure(dedentedAfter);
      if (dAfter.block !== dBefore.block || dAfter.inline !== dBefore.inline) {
        return false;
      }
    }
  }
  return true;
}

function findEnclosingBlockForLine(
  blocks: readonly MarkdownBlockMap[],
  lineIdx: number,
): MarkdownBlockMap | undefined {
  let lo = 0;
  let hi = blocks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const block = blocks[mid] as MarkdownBlockMap;
    if (lineIdx < block.startIdx) hi = mid - 1;
    else if (lineIdx >= block.endIdx) lo = mid + 1;
    else return block;
  }
  return undefined;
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
  markdown: string,
  lines: readonly MarkdownLine[],
  enclosingBlock: MarkdownBlockMap | undefined,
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

  // Reject any Markdown inline formatting or structural syntax in `afterText`
  // (emphasis `*x*`, `_x_`, strong `**x**`, strikethrough, code, links, HTML,
  // hardbreaks, etc.): only plain `text` inline tokens are allowed.
  if (afterText.length > 0) {
    const inlineTokens = mdParser.parseInline(afterText, {});
    for (const tok of inlineTokens) {
      for (const child of tok.children ?? []) {
        if (child.type !== "text") {
          return {
            ok: false,
            code: "rejected",
            reason: "unsafe_markup",
            patchIndex,
            message: `Patch ${patchIndex}: afterText contains Markdown formatting or structural syntax (${child.type}).`,
          };
        }
      }
    }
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

  const beforeLine = targetLine.text;
  const afterLine =
    beforeLine.slice(0, relStart) + afterText + beforeLine.slice(relEnd);
  if (
    afterLine.trim().length > 0 &&
    !hasIdenticalMarkdownStructure(beforeLine, afterLine)
  ) {
    return {
      ok: false,
      code: "rejected",
      reason: "unsafe_markup",
      patchIndex,
      message: `Patch ${patchIndex}: replacement text would alter Markdown block or inline structure.`,
    };
  }

  // Compare the FULL enclosing Markdown block's parsed token tree (including
  // all inline children recursively) so edits cannot close or open cross-line
  // emphasis (`Hello *first\nsecond` -> `second*`) or alter multi-line block
  // structure (e.g., Setext heading underlines or splitting paragraphs).
  if (enclosingBlock) {
    const blockFirst = lines[enclosingBlock.startIdx] as MarkdownLine;
    const blockLast = lines[enclosingBlock.endIdx - 1] as MarkdownLine;
    const blockStart = blockFirst.start;
    const blockEnd = blockLast.contentEnd;
    if (chosenStart >= blockStart && chosenEnd <= blockEnd) {
      const beforeBlock = markdown.slice(blockStart, blockEnd);
      const relBlockStart = chosenStart - blockStart;
      const relBlockEnd = chosenEnd - blockStart;
      const afterBlock =
        beforeBlock.slice(0, relBlockStart) +
        afterText +
        beforeBlock.slice(relBlockEnd);
      if (
        afterBlock.trim().length > 0 &&
        !hasIdenticalMarkdownStructure(beforeBlock, afterBlock)
      ) {
        return {
          ok: false,
          code: "rejected",
          reason: "unsafe_markup",
          patchIndex,
          message: `Patch ${patchIndex}: replacement text would alter enclosing Markdown block or inline structure.`,
        };
      }
    }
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
  const { blockForbidden, allForbidden, enclosingBlocks } =
    findMarkdownForbiddenRanges(markdown, lines);

  const pending = new Map<
    string,
    {
      start: number;
      end: number;
      currentText: string;
      replacement: string;
      patchIndex: number;
      enclosingBlock?: MarkdownBlockMap;
    }
  >();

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

    if (patch.beforeText.length === 0) {
      return {
        ok: false,
        code: "rejected",
        reason: "empty_before_text",
        patchIndex: i,
        message: `Patch ${i}: Markdown inline edit requires non-empty beforeText.`,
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

    const locator: InlineEditMarkdownBlockLocator = patch.locator;
    let chosenStart: number | undefined;
    let chosenEnd: number | undefined;
    let resolvedLine: MarkdownLine | undefined;

    if (locator.line !== undefined) {
      const targetLine = lines[locator.line - 1];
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

    const enclosingBlock = resolvedLine
      ? findEnclosingBlockForLine(enclosingBlocks, resolvedLine.lineNumber - 1)
      : undefined;
    if (resolvedLine) {
      const syntaxError = validateMarkdownAfterText(
        markdown,
        lines,
        enclosingBlock,
        patch.afterText,
        resolvedLine,
        chosenStart,
        chosenEnd,
        i,
      );
      if (syntaxError) return syntaxError;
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
      ...(enclosingBlock ? { enclosingBlock } : {}),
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

  // Re-verify any enclosing Markdown block that received multiple edits so
  // separate patches in the same block cannot cooperatively open & close
  // emphasis or alter block structure across lines.
  const editsByBlock = new Map<
    string,
    { block: MarkdownBlockMap; group: Array<(typeof edits)[number]> }
  >();
  for (const edit of edits) {
    if (!edit.enclosingBlock) continue;
    const bKey = `${edit.enclosingBlock.startIdx}:${edit.enclosingBlock.endIdx}`;
    const entry = editsByBlock.get(bKey);
    if (entry) entry.group.push(edit);
    else editsByBlock.set(bKey, { block: edit.enclosingBlock, group: [edit] });
  }
  for (const { block, group } of editsByBlock.values()) {
    if (group.length <= 1) continue;
    const blockFirst = lines[block.startIdx] as MarkdownLine;
    const blockLast = lines[block.endIdx - 1] as MarkdownLine;
    const blockStart = blockFirst.start;
    const blockEnd = blockLast.contentEnd;
    const beforeBlock = markdown.slice(blockStart, blockEnd);
    let afterBlock = beforeBlock;
    // `group` inherits descending `start` order from `edits`.
    for (const edit of group) {
      if (edit.start < blockStart || edit.end > blockEnd) continue;
      afterBlock =
        afterBlock.slice(0, edit.start - blockStart) +
        edit.replacement +
        afterBlock.slice(edit.end - blockStart);
    }
    if (
      afterBlock.trim().length > 0 &&
      !hasIdenticalMarkdownStructure(beforeBlock, afterBlock)
    ) {
      const firstPatchIndex = Math.min(...group.map((e) => e.patchIndex));
      return {
        ok: false,
        code: "rejected",
        reason: "unsafe_markup",
        patchIndex: firstPatchIndex,
        message: `Patch ${firstPatchIndex}: combined replacements would alter enclosing Markdown block or inline structure.`,
      };
    }
  }

  let out = markdown;
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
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
