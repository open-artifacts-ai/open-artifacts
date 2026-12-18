import { LIMITS } from "@oa/shared";
import { toCanvas } from "html-to-image";

export const WIDTH = 1200;
export const HEIGHT = 750;
const PREFIX = "data:image/webp;base64,";
const QUALITIES = [0.8, 0.6, 0.45, 0.3, 0.15];

// html-to-image copies computed styles and serializes the whole clone to
// SVG before cropping. On #5013, 6k elements became 70M characters in WebKit.
// Bound that work independently of the final WebP byte limit.
const MAX_ELEMENTS = 1024;

// html-to-image visits parents first. An off-crop wrapper can contain a
// visible fixed or sticky child. Protect those paths and their content,
// without keeping the wrappers' unrelated children.
function pinnedContent() {
  const keep = new WeakSet<Element>();
  function visit(node: Element, pinned: boolean): boolean {
    if (!pinned) {
      const { position } = getComputedStyle(node);
      pinned = position === "fixed" || position === "sticky";
    }
    // Follow the same children as html-to-image, including slotted content.
    const children =
      node instanceof HTMLSlotElement
        ? node.assignedElements()
        : (node.shadowRoot ?? node).children;
    let needed = pinned;
    for (let i = 0; i < children.length; i++) {
      if (visit(children[i], pinned)) needed = true;
    }
    if (needed) keep.add(node);
    return needed;
  }
  visit(document.documentElement, false);
  return keep;
}

function largePageFilter() {
  if (!document.getElementsByTagName("*").item(MAX_ELEMENTS)) return;
  const y = window.scrollY;
  const pinned = y > 0 ? pinnedContent() : undefined;
  let remaining = MAX_ELEMENTS;
  return (node: HTMLElement) => {
    // The library calls its filter for text nodes too.
    if (node.nodeType !== 1) return true;
    if (node.localName === "head" || node.localName === "script") return false;
    if (!pinned?.has(node)) {
      const rect = node.getBoundingClientRect();
      if (rect.top >= HEIGHT || rect.top + y >= HEIGHT) return false;
      if (
        !rect.width &&
        !rect.height &&
        !node.getClientRects().length &&
        getComputedStyle(node).display !== "contents"
      )
        return false;
    }
    // Even the first screen can be very dense. Abort optional capture
    // before serializing an unbounded tree or uploading half a page.
    if (--remaining < 0) throw new RangeError("Thumbnail too complex");
    return true;
  };
}

/** Decoded size of a base64 data URL's payload. */
export function base64Bytes(dataUrl: string): number {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return (b64.length / 4) * 3 - pad;
}

/**
 * The page (document.documentElement) at 1200×750 as a webp data URL no larger
 * than LIMITS.thumbnailBytes, lowering quality until it fits; null otherwise.
 */
export async function snapshot(): Promise<string | null> {
  if (document.readyState === "loading")
    await new Promise<void>((resolve) =>
      document.addEventListener("DOMContentLoaded", () => resolve(), {
        once: true,
      }),
    );
  const bg = getComputedStyle(
    document.body ?? document.documentElement,
  ).backgroundColor;
  const canvas = await toCanvas(document.documentElement, {
    filter: largePageFilter(),
    width: WIDTH,
    height: HEIGHT,
    canvasWidth: WIDTH,
    canvasHeight: HEIGHT,
    pixelRatio: 1,
    backgroundColor:
      bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent" ? bg : "#ffffff",
  });
  for (const q of QUALITIES) {
    const url = canvas.toDataURL("image/webp", q);
    if (!url.startsWith(PREFIX)) return null; // no webp encoder
    if (base64Bytes(url) <= LIMITS.thumbnailBytes) return url;
  }
  return null;
}
