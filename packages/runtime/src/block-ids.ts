import { ANCHOR_LIMITS, BLOCK_ID_RE } from "@oa/shared";

// Deterministic block-level anchor IDs (`data-oa-id`) for v1 -> v2 fallback (#3999).
// Stamped at render/runtime only (never mutates stored R2 artifact bytes).
// Preserves valid author-supplied `data-oa-id` and `id` attributes verbatim,
// rejects unsafe values, and scopes generated IDs to the preceding heading so
// editing a paragraph in one section preserves IDs in other sections and across
// rewording of the paragraph itself.

const BLOCK_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "blockquote",
  "pre",
  "table",
  "section",
  "article",
  "tr",
  "figure",
]);

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

const SKIPPED_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "textarea",
  "svg",
]);

const MAX_SLUG = 32;

/** Tracks elements whose `data-oa-id` was stamped at runtime rather than authored in source HTML (#4143). */
const runtimeStampedBlockIds = new WeakSet<Element>();

/** Whether `el`'s `data-oa-id` was stamped at runtime by `stampBlockIds` (not present in stored HTML). */
export function isRuntimeStampedBlockId(el: Element): boolean {
  return runtimeStampedBlockIds.has(el);
}

/** Whether `id` is a safe `data-oa-id` value matching `BLOCK_ID_RE`. */
export function isValidBlockId(id: string | null | undefined): id is string {
  return typeof id === "string" && BLOCK_ID_RE.test(id);
}

/** Normalize heading text into a short ASCII slug for deterministic block scoping. */
function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG)
    .replace(/-+$/g, "");
}

const getAttr = (el: Element, name: string): string | null =>
  Element.prototype.getAttribute.call(el, name);
const setAttr = (el: Element, name: string, value: string): void =>
  Element.prototype.setAttribute.call(el, name, value);
const removeAttr = (el: Element, name: string): void =>
  Element.prototype.removeAttribute.call(el, name);

const getParentElement =
  typeof Node !== "undefined"
    ? Object.getOwnPropertyDescriptor(Node.prototype, "parentElement")?.get
    : undefined;
const getOwnerDocument =
  typeof Node !== "undefined"
    ? Object.getOwnPropertyDescriptor(Node.prototype, "ownerDocument")?.get
    : undefined;
const getNodeType =
  typeof Node !== "undefined"
    ? Object.getOwnPropertyDescriptor(Node.prototype, "nodeType")?.get
    : undefined;

const parentOf = (node: Node): Element | null =>
  getParentElement
    ? (getParentElement.call(node) as Element | null)
    : node.parentElement;
const ownerDocOf = (node: Node): Document | null =>
  getOwnerDocument
    ? (getOwnerDocument.call(node) as Document | null)
    : node.ownerDocument;
const nodeTypeOf = (node: Node): number =>
  getNodeType ? (getNodeType.call(node) as number) : node.nodeType;

function escapeCssAttrValue(id: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(id);
  }
  return id.replace(/([.:\\"])/g, "\\$1");
}

/** Allocate a unique ID <= ANCHOR_LIMITS.blockId, avoiding any entry in `used`. */
function allocate(base: string, used: Set<string>): string {
  const max = ANCHOR_LIMITS.blockId;
  const trimmed = base.slice(0, max);
  if (!used.has(trimmed)) {
    used.add(trimmed);
    return trimmed;
  }
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, max - suffix.length)}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

/**
 * Deterministically stamp `data-oa-id` onto content blocks under `root`.
 *
 * - Valid author-supplied `data-oa-id` attributes are preserved verbatim (even
 *   on non-block elements like `<div>`).
 * - Unsafe/invalid `data-oa-id` values are removed (and replaced on block
 *   elements with a safe deterministic ID).
 * - Valid `id` attributes on block elements without `data-oa-id` are adopted.
 * - Remaining block elements get heading-scoped IDs (`oa-b-<scope>-<tag>-<n>`).
 * - Idempotent across repeated calls on the same DOM.
 */
export function stampBlockIds(root: Element): Map<string, Element> {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 1 /* NodeFilter.SHOW_ELEMENT */, {
    acceptNode(node) {
      return SKIPPED_TAGS.has((node as Element).localName)
        ? 2 /* NodeFilter.FILTER_REJECT */
        : 1 /* NodeFilter.FILTER_ACCEPT */;
    },
  });
  const blocks: Element[] = [];
  const used = new Set<string>();
  const byId = new Map<string, Element>();

  // First pass: collect block elements and claim all valid existing `data-oa-id`
  // attributes so generated IDs can never collide with later author-supplied IDs.
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n as Element;
    const existing = getAttr(el, "data-oa-id");
    if (existing !== null) {
      if (isValidBlockId(existing) && !used.has(existing)) {
        used.add(existing);
        byId.set(existing, el);
      } else {
        // Reject unsafe or duplicate `data-oa-id`.
        removeAttr(el, "data-oa-id");
      }
    }
    if (BLOCK_TAGS.has(el.localName)) {
      blocks.push(el);
    }
  }

  // Second pass: assign heading-scoped deterministic IDs to unstamped blocks.
  let scope = "doc";
  const headingCounts = new Map<string, number>();
  const blockCounts = new Map<string, number>();

  for (const el of blocks) {
    const tag = el.localName;
    const existing = getAttr(el, "data-oa-id");

    if (HEADING_TAGS.has(tag)) {
      const textSlug = slugify(el.textContent ?? "") || tag;
      const hCount = (headingCounts.get(textSlug) ?? 0) + 1;
      headingCounts.set(textSlug, hCount);
      const uniqueSlug = hCount === 1 ? textSlug : `${textSlug}-${hCount}`;

      if (existing && isValidBlockId(existing)) {
        scope = existing.startsWith(`oa-b-${tag}-`)
          ? uniqueSlug
          : slugify(existing) || uniqueSlug;
        continue;
      }

      const htmlId = getAttr(el, "id");
      if (isValidBlockId(htmlId) && !used.has(htmlId)) {
        setAttr(el, "data-oa-id", htmlId);
        runtimeStampedBlockIds.add(el);
        used.add(htmlId);
        byId.set(htmlId, el);
        scope = slugify(htmlId) || uniqueSlug;
        continue;
      }

      const id = allocate(`oa-b-${tag}-${uniqueSlug}`, used);
      setAttr(el, "data-oa-id", id);
      runtimeStampedBlockIds.add(el);
      byId.set(id, el);
      scope = uniqueSlug;
      continue;
    }

    const key = `${scope}:${tag}`;
    const count = (blockCounts.get(key) ?? 0) + 1;
    blockCounts.set(key, count);

    if (existing && isValidBlockId(existing)) {
      continue;
    }

    const htmlId = getAttr(el, "id");
    if (isValidBlockId(htmlId) && !used.has(htmlId)) {
      setAttr(el, "data-oa-id", htmlId);
      runtimeStampedBlockIds.add(el);
      used.add(htmlId);
      byId.set(htmlId, el);
      continue;
    }

    const id = allocate(`oa-b-${scope}-${tag}-${count}`, used);
    setAttr(el, "data-oa-id", id);
    runtimeStampedBlockIds.add(el);
    byId.set(id, el);
  }

  return byId;
}

/** Find the nearest descendant-of-body ancestor `[data-oa-id]` for a DOM node, validated against `BLOCK_ID_RE`. */
export function closestBlockId(node: Node | null): string | undefined {
  if (!node) return undefined;
  const doc = ownerDocOf(node);
  const body = doc?.body ?? null;
  const docEl = doc?.documentElement ?? null;
  let cur: Element | null =
    nodeTypeOf(node) === 1 ? (node as Element) : parentOf(node);
  while (cur && cur !== body && cur !== docEl) {
    const id = getAttr(cur, "data-oa-id");
    if (isValidBlockId(id)) return id;
    cur = parentOf(cur);
  }
  return undefined;
}

/** Safely locate `[data-oa-id="<blockId>"]` under `root`. Rejects invalid IDs. */
export function findBlockById(root: Element, blockId: string): Element | null {
  if (!isValidBlockId(blockId)) return null;
  try {
    return root.querySelector(`[data-oa-id="${escapeCssAttrValue(blockId)}"]`);
  } catch {
    return null;
  }
}
