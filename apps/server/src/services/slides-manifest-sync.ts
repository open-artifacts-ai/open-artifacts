import {
  INLINE_EDIT_FORBIDDEN_TAGS,
  type InlineEditPatch,
  SLIDES_LIMITS,
  type SlidesManifest,
} from "@oa/shared";
import { type DefaultTreeAdapterTypes, parse } from "parse5";

type DocumentNode = DefaultTreeAdapterTypes.Document;
type ElementNode = DefaultTreeAdapterTypes.Element;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type TextNode = DefaultTreeAdapterTypes.TextNode;

const FORBIDDEN_TAGS: ReadonlySet<string> = new Set(INLINE_EDIT_FORBIDDEN_TAGS);
const HEADING_TAGS: ReadonlySet<string> = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);
const BLOCK_TEXT_TAGS: ReadonlySet<string> = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "li",
  "td",
  "th",
  "dt",
  "dd",
  "blockquote",
  "figcaption",
  "span",
  "div",
]);
const SLIDE_CHROME_IDS: ReadonlySet<string> = new Set([
  "os-hud",
  "os-cur",
  "os-total",
]);
const CHROME_CONTAINER_TAGS: ReadonlySet<string> = new Set([
  "header",
  "nav",
  "footer",
]);
const PHRASING_TAGS: ReadonlySet<string> = new Set([
  "br",
  "em",
  "strong",
  "span",
  "b",
  "i",
  "u",
  "s",
  "small",
  "mark",
  "code",
  "sub",
  "sup",
  "a",
  "abbr",
  "cite",
  "q",
  "time",
  "kbd",
  "samp",
  "var",
  "wbr",
  "del",
  "ins",
]);
const CONTAINER_BLOCK_TAGS: ReadonlySet<string> = new Set([
  "p",
  "li",
  "td",
  "th",
  "dt",
  "dd",
  "blockquote",
  "figcaption",
]);
const utf8Encoder = new TextEncoder();
const SEGMENT_RE = /^([a-z][a-z0-9-]*)(?::nth-of-type\(([1-9][0-9]{0,5})\))?$/;
const ID_SEGMENT_RE = /^#([A-Za-z_][A-Za-z0-9_-]*)$/;

function isElement(node: ChildNode): node is ElementNode {
  return "tagName" in node;
}

function isTextNode(node: ChildNode): node is TextNode {
  return node.nodeName === "#text";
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

function hasClass(node: ElementNode, cls: string): boolean {
  const raw = attrOf(node, "class");
  if (!raw) return false;
  return raw.split(/\s+/).includes(cls);
}

function isSlideChrome(node: ElementNode): boolean {
  const id = attrOf(node, "id");
  return (
    (id !== null && SLIDE_CHROME_IDS.has(id)) ||
    hasClass(node, "os-counter") ||
    hasAttr(node, "data-oa-chrome")
  );
}

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

interface IndexedEl {
  node: ElementNode;
  tag: string;
  id: string | null;
  oaId: string | null;
  nthOfType: number;
  parent: IndexedEl | null;
  children: IndexedEl[];
}

function indexTree(doc: DocumentNode): {
  all: IndexedEl[];
  byOaId: Map<string, IndexedEl[]>;
} {
  const all: IndexedEl[] = [];
  const byOaId = new Map<string, IndexedEl[]>();

  const walk = (children: readonly ChildNode[], parent: IndexedEl | null) => {
    const tagCounts = new Map<string, number>();
    for (const child of children) {
      if (!isElement(child)) continue;
      const tag = child.tagName.toLowerCase();
      const nthOfType = (tagCounts.get(tag) ?? 0) + 1;
      tagCounts.set(tag, nthOfType);
      const id = attrOf(child, "id");
      const oaId = attrOf(child, "data-oa-id");
      const entry: IndexedEl = {
        node: child,
        tag,
        id,
        oaId,
        nthOfType,
        parent,
        children: [],
      };
      parent?.children.push(entry);
      all.push(entry);
      if (oaId !== null) {
        const list = byOaId.get(oaId);
        if (list) list.push(entry);
        else byOaId.set(oaId, [entry]);
      }
      if (child.childNodes.length > 0) {
        walk(child.childNodes, entry);
      }
    }
  };

  walk(doc.childNodes, null);
  return { all, byOaId };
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
  el: IndexedEl,
  segments: readonly PathSegment[],
): boolean {
  let cur: IndexedEl | null = el;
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

function findSlideNodes(
  all: readonly IndexedEl[],
): { nodes: IndexedEl[]; isOsPage: boolean } | null {
  const osFrame =
    all.find(
      (el) =>
        el.id === "os-frame" &&
        hasClass(el.node, "os-frame") &&
        hasAttr(el.node, "data-osd-canvas"),
    ) ?? all.find((el) => el.id === "os-frame");
  if (osFrame) {
    const pages = osFrame.children.filter((c) => hasClass(c.node, "os-page"));
    if (pages.length > 0) return { nodes: pages, isOsPage: true };
  }

  const sameParent = (predicate: (el: IndexedEl) => boolean) => {
    const matched = all.filter(predicate);
    if (matched.length === 0) return null;
    const parent = matched[0]?.parent;
    if (!parent || !matched.every((el) => el.parent === parent)) return null;
    return { nodes: matched, isOsPage: false };
  };

  return (
    sameParent((el) => hasAttr(el.node, "data-slide-id")) ??
    sameParent((el) => hasAttr(el.node, "data-slide")) ??
    sameParent((el) => hasClass(el.node, "slide"))
  );
}

function extractNodeSlideId(
  el: IndexedEl,
  isOsPage: boolean,
): { id: string | null; ambiguous: boolean } {
  const direct = attrOf(el.node, "data-slide-id")?.trim();
  if (direct) return { id: direct, ambiguous: false };
  if (isOsPage) {
    const found: string[] = [];
    const stack: IndexedEl[] = [...el.children];
    while (stack.length > 0) {
      const cur = stack.pop() as IndexedEl;
      if (hasAttr(cur.node, "data-slide-id")) {
        const v = attrOf(cur.node, "data-slide-id")?.trim();
        if (!v) return { id: null, ambiguous: true };
        found.push(v);
        if (found.length > 1) return { id: null, ambiguous: true };
      }
      for (const child of cur.children) stack.push(child);
    }
    if (found.length === 1) return { id: found[0] as string, ambiguous: false };
  }
  const directId = el.id?.trim();
  if (directId) return { id: directId, ambiguous: false };
  return { id: null, ambiguous: false };
}

interface ExtractedBlock {
  el: ElementNode;
  tag: string;
  text: string;
  headingLevel: number;
  isChrome: boolean;
}

function extractTextFromElement(node: ElementNode): string {
  const parts: string[] = [];
  const walk = (children: readonly ChildNode[]) => {
    for (const child of children) {
      if (isTextNode(child)) {
        parts.push(child.value);
      } else if (isElement(child)) {
        const tag = child.tagName.toLowerCase();
        if (
          FORBIDDEN_TAGS.has(tag) ||
          isSlideChrome(child) ||
          hasAttr(child, "hidden") ||
          attrOf(child, "aria-hidden")?.toLowerCase() === "true"
        ) {
          continue;
        }
        if (tag === "br") {
          parts.push("\n");
          continue;
        }
        walk(child.childNodes);
      }
    }
  };
  walk(node.childNodes);
  return parts.join("");
}

function hasOnlyPhrasingDescendants(node: ElementNode): boolean {
  for (const child of node.childNodes) {
    if (!isElement(child)) continue;
    const tag = child.tagName.toLowerCase();
    if (
      FORBIDDEN_TAGS.has(tag) ||
      isSlideChrome(child) ||
      hasAttr(child, "hidden") ||
      attrOf(child, "aria-hidden")?.toLowerCase() === "true"
    ) {
      continue;
    }
    if (!PHRASING_TAGS.has(tag)) return false;
    if (!hasOnlyPhrasingDescendants(child)) return false;
  }
  return true;
}

function isElementAncestorOrSelf(
  ancestor: ElementNode,
  target: ElementNode,
): boolean {
  if (ancestor === target) return true;
  const stack: ChildNode[] = [...ancestor.childNodes];
  while (stack.length > 0) {
    const cur = stack.pop() as ChildNode;
    if (!isElement(cur)) continue;
    if (cur === target) return true;
    for (const child of cur.childNodes) stack.push(child);
  }
  return false;
}

function sliceCodePoints(input: string, max: number): string {
  if (max <= 0) return "";
  let count = 0;
  let end = 0;
  for (const ch of input) {
    if (count >= max) break;
    count++;
    end += ch.length;
  }
  return input.slice(0, end);
}

function codePointLength(input: string): number {
  let count = 0;
  for (const _ of input) count++;
  return count;
}

function collectSlideBlocks(root: ElementNode): ExtractedBlock[] {
  const blocks: ExtractedBlock[] = [];
  const walk = (node: ElementNode, inChrome: boolean) => {
    for (const child of node.childNodes) {
      if (!isElement(child)) continue;
      const tag = child.tagName.toLowerCase();
      if (
        FORBIDDEN_TAGS.has(tag) ||
        isSlideChrome(child) ||
        hasAttr(child, "hidden") ||
        attrOf(child, "aria-hidden")?.toLowerCase() === "true"
      ) {
        continue;
      }
      const nextChrome = inChrome || CHROME_CONTAINER_TAGS.has(tag);
      const isHeading = HEADING_TAGS.has(tag);
      const isPhrasingBlock =
        isHeading ||
        (CONTAINER_BLOCK_TAGS.has(tag) && hasOnlyPhrasingDescendants(child));
      const hasElementChildren = child.childNodes.some((c) => {
        if (!isElement(c)) return false;
        const cTag = c.tagName.toLowerCase();
        return cTag !== "br" && !FORBIDDEN_TAGS.has(cTag);
      });
      if (
        isPhrasingBlock ||
        (BLOCK_TEXT_TAGS.has(tag) && !hasElementChildren)
      ) {
        const text = normalizeText(extractTextFromElement(child));
        if (text.length > 0) {
          const headingLevel = isHeading ? Number(tag[1]) : 99;
          blocks.push({
            el: child,
            tag,
            text,
            headingLevel,
            isChrome: nextChrome,
          });
        }
        continue;
      }
      walk(child, nextChrome);
    }
  };
  walk(root, false);
  return blocks;
}

/**
 * Derives updated `slides.json` `title` and `text` for slides touched by
 * surgical inline-edit patches on the deck's HTML entry file (#5250 Phase 1).
 *
 * Returns `null` if the HTML structure cannot be matched 1:1 with `slides.json`
 * (fail safe: callers leave `slides.json` untouched rather than corrupting it).
 * Preserves all untouched slides, `id`, `alt`, `assets`, and `schemaVersion`.
 */
export function syncSlidesManifestFromHtml(
  manifest: SlidesManifest,
  patchedHtml: string,
  patches: readonly InlineEditPatch[],
): SlidesManifest | null {
  if (patches.length === 0) return manifest;
  const doc = parse(patchedHtml);
  const { all, byOaId } = indexTree(doc);
  const found = findSlideNodes(all);
  if (!found || found.nodes.length !== manifest.slides.length) return null;

  const extractedIds = found.nodes.map((n) =>
    extractNodeSlideId(n, found.isOsPage),
  );
  if (extractedIds.some((e) => e.ambiguous)) return null;

  const withIds = extractedIds.filter((e) => e.id !== null);
  const slideIndexByNode = new Map<IndexedEl, number>();
  if (withIds.length === 0) {
    found.nodes.forEach((n, idx) => {
      slideIndexByNode.set(n, idx);
    });
  } else {
    if (withIds.length !== found.nodes.length) return null;
    for (let i = 0; i < found.nodes.length; i++) {
      const info = extractedIds[i];
      const slide = manifest.slides[i];
      if (!info?.id || !slide || info.id !== slide.id) return null;
      slideIndexByNode.set(found.nodes[i] as IndexedEl, i);
    }
  }

  // Track which slide indices and patched elements were touched.
  const touchedSlides = new Map<
    number,
    Array<{ el: ElementNode; beforeText: string; afterText: string }>
  >();

  for (const patch of patches) {
    if (patch.locator.kind === "markdown_block") continue;
    let matches: IndexedEl[];
    if (patch.locator.kind === "oa_id") {
      matches = byOaId.get(patch.locator.oaId) ?? [];
    } else {
      const parsed = parseElementPath(patch.locator.path);
      if (!parsed) continue;
      matches = all.filter((el) => matchesElementPath(el, parsed));
    }
    const target =
      patch.locator.occurrence !== undefined
        ? matches[patch.locator.occurrence]
        : matches.length === 1
          ? matches[0]
          : undefined;
    if (!target) continue;

    let cur: IndexedEl | null = target;
    let slideIdx: number | undefined;
    while (cur) {
      const idx = slideIndexByNode.get(cur);
      if (idx !== undefined) {
        slideIdx = idx;
        break;
      }
      cur = cur.parent;
    }
    if (slideIdx === undefined) continue;
    const list = touchedSlides.get(slideIdx) ?? [];
    list.push({
      el: target.node,
      beforeText: patch.beforeText,
      afterText: patch.afterText,
    });
    touchedSlides.set(slideIdx, list);
  }

  if (touchedSlides.size === 0) return manifest;

  const nextSlides = manifest.slides.map((s) => ({ ...s }));
  let changed = false;

  for (const [slideIdx, slidePatches] of touchedSlides) {
    const existing = nextSlides[slideIdx];
    const slideNode = found.nodes[slideIdx];
    if (!existing || !slideNode) continue;

    const blocks = collectSlideBlocks(slideNode.node);
    const existingTitleNorm = normalizeText(existing.title);
    let titleBlock: ExtractedBlock | undefined;
    let nextTitle = existing.title;

    if (blocks.length === 0) {
      nextTitle = `Slide ${slideIdx + 1}`;
    } else {
      const nonChromeHeadings = blocks.filter(
        (b) => !b.isChrome && b.headingLevel <= 6,
      );
      if (nonChromeHeadings.length > 0) {
        let best = nonChromeHeadings[0] as ExtractedBlock;
        for (const candidate of nonChromeHeadings) {
          if (candidate.headingLevel < best.headingLevel) {
            best = candidate;
          }
        }
        titleBlock = best;
        nextTitle = best.text;
      } else {
        const editedTitlePatch = slidePatches.find(
          (p) => normalizeText(p.beforeText) === existingTitleNorm,
        );
        if (editedTitlePatch) {
          const matchedBlock = blocks.find((b) =>
            isElementAncestorOrSelf(b.el, editedTitlePatch.el),
          );
          if (matchedBlock) {
            titleBlock = matchedBlock;
            nextTitle = matchedBlock.text;
          } else {
            nextTitle =
              normalizeText(editedTitlePatch.afterText) ||
              `Slide ${slideIdx + 1}`;
          }
        } else {
          const existingMatch = blocks.find(
            (b) => normalizeText(b.text) === existingTitleNorm,
          );
          if (existingMatch) {
            titleBlock = existingMatch;
          }
        }
      }
    }

    const bodyParts = blocks
      .filter((b) => b !== titleBlock && !b.isChrome)
      .map((b) => b.text)
      .filter(Boolean);
    const rawBody = bodyParts.join("\n");

    // Enforce global SLIDES_LIMITS.textChars (code points) across all slides.
    let otherChars = 0;
    for (let i = 0; i < nextSlides.length; i++) {
      if (i === slideIdx) continue;
      const other = nextSlides[i];
      if (!other) continue;
      otherChars += codePointLength(other.title) + codePointLength(other.text);
      for (const alt of other.alt) otherChars += codePointLength(alt);
    }
    const altChars = existing.alt.reduce(
      (sum, a) => sum + codePointLength(a),
      0,
    );
    const remainingBudget = Math.max(
      0,
      SLIDES_LIMITS.textChars - otherChars - altChars,
    );
    const safeTitle = sliceCodePoints(nextTitle, remainingBudget);
    const safeText = sliceCodePoints(
      rawBody,
      Math.max(0, remainingBudget - codePointLength(safeTitle)),
    );

    if (safeTitle !== existing.title || safeText !== existing.text) {
      nextSlides[slideIdx] = {
        ...existing,
        title: safeTitle,
        text: safeText,
      };
      changed = true;
    }
  }

  return changed ? { ...manifest, slides: nextSlides } : manifest;
}

/**
 * Serializes a synced `SlidesManifest` within `SLIDES_LIMITS.manifestBytes`
 * (64 KiB UTF-8): prefers pretty-printed JSON, falls back to compact JSON, and
 * if compact JSON still exceeds 64 KiB on a heavily multibyte manifest, trims
 * only the edited slide(s)' derived `text` (then returns `null` if even that
 * cannot fit so callers fail safe instead of returning `413 too_large`).
 */
export function serializeSlidesManifestWithinLimit(
  synced: SlidesManifest,
  previous?: SlidesManifest,
): { manifest: SlidesManifest; json: string; bytes: Uint8Array } | null {
  const pretty = `${JSON.stringify(synced, null, 2)}\n`;
  const prettyBytes = utf8Encoder.encode(pretty);
  if (prettyBytes.byteLength <= SLIDES_LIMITS.manifestBytes) {
    return { manifest: synced, json: pretty, bytes: prettyBytes };
  }

  const compact = JSON.stringify(synced);
  const compactBytes = utf8Encoder.encode(compact);
  if (compactBytes.byteLength <= SLIDES_LIMITS.manifestBytes) {
    return { manifest: synced, json: compact, bytes: compactBytes };
  }

  // Trim only text fields that changed relative to `previous` (from the tail).
  const candidate: SlidesManifest = {
    ...synced,
    slides: synced.slides.map((s) => ({ ...s })),
  };
  const changedIndices = previous
    ? candidate.slides
        .map((s, idx) =>
          s.text !== previous.slides[idx]?.text ||
          s.title !== previous.slides[idx]?.title
            ? idx
            : -1,
        )
        .filter((i) => i >= 0)
    : candidate.slides.map((_, i) => i);

  for (const idx of changedIndices) {
    const slide = candidate.slides[idx];
    if (!slide?.text) continue;
    const orig = slide.text;
    let lo = 0;
    let hi = codePointLength(orig);
    let best = "";
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      slide.text = sliceCodePoints(orig, mid);
      const bytes = utf8Encoder.encode(JSON.stringify(candidate));
      if (bytes.byteLength <= SLIDES_LIMITS.manifestBytes) {
        best = slide.text;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    slide.text = best;
    const json = JSON.stringify(candidate);
    const bytes = utf8Encoder.encode(json);
    if (bytes.byteLength <= SLIDES_LIMITS.manifestBytes) {
      return { manifest: candidate, json, bytes };
    }
  }
  return null;
}
