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

interface IndexedElement {
  node: ElementNode;
  tag: string;
  namespace: string;
  id: string | null;
  oaId: string | null;
  nthOfType: number;
  parent: IndexedElement | null;
  hasForbiddenAncestor: boolean;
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

      if (child.childNodes.length > 0) {
        walkChildren(child.childNodes, entry, nextForbidden);
      }
      if (isTemplate(child) && child.content.childNodes.length > 0) {
        walkChildren(child.content.childNodes, entry, true);
      }
    }
  };

  walkChildren(doc.childNodes, null, false);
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

  if (
    hasAttr(el.node, "data-oa-ask") ||
    attrOf(el.node, "contenteditable")?.toLowerCase() === "false" ||
    attrOf(el.node, "data-oa-editable")?.toLowerCase() === "false"
  ) {
    return {
      ok: false,
      code: "rejected",
      reason: "non_editable_element",
      patchIndex,
      message: `Patch ${patchIndex}: element <${el.tag}> is marked non-editable.`,
    };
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

  const decodedText = el.node.childNodes
    .map((n) => (n as TextNode).value)
    .join("");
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
  while (pos <= markdown.length) {
    const nl = markdown.indexOf("\n", pos);
    if (nl === -1) {
      const text = markdown.slice(pos);
      const hasCr = text.endsWith("\r");
      const contentEnd = hasCr ? markdown.length - 1 : markdown.length;
      lines.push({
        lineNumber,
        start: pos,
        contentEnd,
        rawEnd: markdown.length,
        text: hasCr ? text.slice(0, -1) : text,
      });
      break;
    }
    const hasCr = nl > pos && markdown.charCodeAt(nl - 1) === 13;
    const contentEnd = hasCr ? nl - 1 : nl;
    lines.push({
      lineNumber,
      start: pos,
      contentEnd,
      rawEnd: nl + 1,
      text: markdown.slice(pos, contentEnd),
    });
    pos = nl + 1;
    lineNumber++;
    if (pos === markdown.length) {
      // Trailing newline: no extra empty content line needed for matching.
      break;
    }
  }
  return lines;
}

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const BLOCKQUOTE_PREFIX_RE = /^(?:[ ]{0,3}> ?)+/;
const RAW_HTML_FORBIDDEN_RE =
  /<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;

function findMarkdownForbiddenRanges(
  markdown: string,
  lines: readonly MarkdownLine[],
): CharRange[] {
  const ranges: CharRange[] = [];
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
          ranges.push({ start: first.start, end: line.rawEnd });
          startLineIdx = i + 1;
          break;
        }
      }
    }
  }

  // 2. Fenced code blocks (CommonMark ``` or ~~~, including inside blockquotes).
  let openFence: {
    char: "`" | "~";
    length: number;
    startOffset: number;
  } | null = null;

  for (let i = startLineIdx; i < lines.length; i++) {
    const line = lines[i] as MarkdownLine;
    const stripped = line.text.replace(BLOCKQUOTE_PREFIX_RE, "");

    if (openFence) {
      const closeRe =
        openFence.char === "`"
          ? new RegExp(`^[ ]{0,3}\`{${openFence.length},}[ \\t]*$`)
          : new RegExp(`^[ ]{0,3}~{${openFence.length},}[ \\t]*$`);
      if (closeRe.test(stripped)) {
        ranges.push({ start: openFence.startOffset, end: line.rawEnd });
        openFence = null;
      }
      continue;
    }

    const match = FENCE_OPEN_RE.exec(stripped);
    if (match) {
      const marker = match[1] as string;
      const info = match[2] as string;
      const char = marker[0] as "`" | "~";
      // CommonMark §4.5: backtick fence info string cannot contain backticks.
      if (char === "`" && info.includes("`")) continue;
      openFence = {
        char,
        length: marker.length,
        startOffset: line.start,
      };
    }
  }

  if (openFence) {
    ranges.push({ start: openFence.startOffset, end: markdown.length });
  }

  // 3. Raw <script> / <style> HTML blocks in Markdown.
  RAW_HTML_FORBIDDEN_RE.lastIndex = 0;
  for (
    let m = RAW_HTML_FORBIDDEN_RE.exec(markdown);
    m !== null;
    m = RAW_HTML_FORBIDDEN_RE.exec(markdown)
  ) {
    ranges.push({ start: m.index, end: m.index + m[0].length });
  }

  return ranges;
}

function overlapsAny(
  start: number,
  end: number,
  ranges: readonly CharRange[],
): boolean {
  for (const r of ranges) {
    if (start < r.end && end > r.start) return true;
  }
  return false;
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

function findAllOccurrences(haystack: string, needle: string): number[] {
  const out: number[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    out.push(idx);
    from = idx + 1;
  }
  return out;
}

/**
 * Surgically patches editable text spans in raw Markdown source while
 * preserving YAML frontmatter and fenced code blocks 100% byte-for-byte
 * verbatim (rejecting any patch targeting frontmatter or fenced code blocks).
 */
export function applyMarkdownInlinePatches(
  markdown: string,
  patches: readonly InlineEditPatch[],
): InlineEditPatchOutcome {
  if (patches.length === 0) {
    return { ok: true, content: markdown, appliedPatches: 0 };
  }

  const lines = indexMarkdownLines(markdown);
  const forbidden = findMarkdownForbiddenRanges(markdown, lines);

  const pending = new Map<
    string,
    { start: number; end: number; currentText: string; replacement: string }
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

    const locator: InlineEditMarkdownBlockLocator = patch.locator;
    let chosenStart: number | undefined;
    let chosenEnd: number | undefined;

    // Check if an earlier patch in the same batch already targeted a span whose
    // currentText equals this patch's beforeText on the same line.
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
        overlapsAny(
          targetLine.start,
          Math.max(targetLine.start + 1, targetLine.contentEnd),
          forbidden,
        )
      ) {
        return {
          ok: false,
          code: "rejected",
          reason: "forbidden_region",
          patchIndex: i,
          message: `Patch ${i}: line ${locator.line} is inside YAML frontmatter or a fenced code block.`,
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

      const lineMatches = findAllOccurrences(markdown, patch.beforeText).filter(
        (pos) => pos >= targetLine.start && pos < targetLine.rawEnd,
      );
      const editableMatches: number[] = [];
      let hitForbidden = false;
      for (const pos of lineMatches) {
        if (overlapsAny(pos, pos + patch.beforeText.length, forbidden)) {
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
            message: `Patch ${i}: matched text on line ${locator.line} overlaps frontmatter or a fenced code block.`,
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
    } else {
      const allMatches = findAllOccurrences(markdown, patch.beforeText);
      const editableMatches: number[] = [];
      let forbiddenMatches = 0;

      for (const pos of allMatches) {
        const end = pos + patch.beforeText.length;
        if (overlapsAny(pos, end, forbidden)) {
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
            message: `Patch ${i}: beforeText only appears inside YAML frontmatter or a fenced code block.`,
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
