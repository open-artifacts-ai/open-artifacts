import { LIMITS } from "@oa/shared";
import { getFontEmbedCSS, toCanvas } from "html-to-image";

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

/** Wide enough for the 124 to 158 px filmstrip on a sharp screen. */
const SLIDE_THUMB_WIDTH = 320;
const SLIDE_THUMB_MAX = 400_000;
const LAID_OUT = "data-oa-thumb";
let fonts: Promise<string> | undefined;

/** What the deck's stylesheet can say about the inside of a drawing. */
const SVG_PAINT =
  "fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit color opacity display visibility stop-color stop-opacity transform transform-origin transform-box clip-path mask filter mix-blend-mode paint-order vector-effect font-family font-size font-weight font-style letter-spacing text-anchor dominant-baseline".split(
    " ",
  );

/**
 * html-to-image copies an `<svg>` whole, without the styles its shapes get from
 * the deck's CSS, so they turn black. Its one call to `cloneNode` gets a copy
 * that carries them; the live drawing is not touched.
 */
function keepSvgPaint(svg: Element) {
  // The deck's own script may have replaced it: leave that one alone.
  if (Object.hasOwn(svg, "cloneNode")) return false;
  svg.cloneNode = (deep) => {
    Reflect.deleteProperty(svg, "cloneNode");
    const copy = svg.cloneNode(deep) as Element;
    const from = svg.getElementsByTagName("*");
    const to = copy.getElementsByTagName("*");
    for (let i = 0; i < to.length; i++) {
      const target = to[i] as SVGElement;
      if (!from[i] || !target.style) continue;
      const style = getComputedStyle(from[i]);
      for (const name of SVG_PAINT) {
        const value = style.getPropertyValue(name);
        if (value) target.style.setProperty(name, value);
      }
    }
    return copy;
  };
  return true;
}

/**
 * #5257: one slide as a small still picture. A slide that is not showing is
 * laid out for the capture without being seen: it keeps its `hidden` mark, so
 * the player stays on the slide it was on.
 */
export async function slideThumb(
  page: HTMLElement,
  stage: HTMLElement,
): Promise<string | null> {
  await document.fonts?.ready;
  const sheet = document.createElement("style");
  sheet.setAttribute("data-oa-chrome", "");
  const off = page.hidden;
  if (off) {
    // Read how the slide lays out when shown; put back before anything can paint.
    const mark = page.getAttribute("hidden") ?? "";
    page.removeAttribute("hidden");
    const { display, position } = getComputedStyle(page);
    page.setAttribute("hidden", mark);
    const shown = Array.from(page.parentElement?.children ?? []).find(
      (el): el is HTMLElement =>
        el instanceof HTMLElement &&
        el !== page &&
        !el.hidden &&
        el.className === page.className,
    );
    // A slide in normal flow would push the one on screen: lift it out.
    const lift =
      position === "absolute" || position === "fixed"
        ? ""
        : `position:absolute!important;${shown ? `width:${shown.offsetWidth}px!important;height:${shown.offsetHeight}px!important;` : ""}`;
    // The page's own rule for hidden slides is `!important`, often inside a
    // layer (Tailwind's reset). The first layer on the page outranks them all.
    sheet.textContent = `@layer oa-thumb{[${LAID_OUT}]{display:${display === "none" ? "block" : display}!important;${lift}opacity:0!important;pointer-events:none!important}}`;
  }
  const paused: Animation[] = [];
  const patched: Element[] = [];
  try {
    if (off) {
      document.head.prepend(sheet);
      page.setAttribute(LAID_OUT, "");
      // Show where entrance animations end, not the empty frame they start on.
      for (const a of page.getAnimations?.({ subtree: true }) ?? []) {
        const end = a.effect?.getComputedTiming().endTime;
        if (typeof end === "number" && Number.isFinite(end)) a.finish();
        else {
          a.pause();
          paused.push(a);
        }
      }
    }
    const width = page.offsetWidth;
    const height = page.offsetHeight;
    if (!width || !height) return null;
    if (page.getElementsByTagName("*").length > MAX_ELEMENTS * 2) return null;
    fonts ??= getFontEmbedCSS(page).catch(() => "");
    const back = [page, stage, document.body, document.documentElement]
      .map((el) => getComputedStyle(el).backgroundColor)
      .find(
        (c) => c && c !== "transparent" && !/[,/]\s*0(?:\.0+)?%?\s*\)$/.test(c),
      );
    const canvas = await toCanvas(page, {
      width,
      height,
      canvasWidth: SLIDE_THUMB_WIDTH,
      canvasHeight: Math.round((SLIDE_THUMB_WIDTH * height) / width),
      pixelRatio: 1,
      fontEmbedCSS: await fonts,
      backgroundColor: back ?? "#ffffff",
      filter: (node) => {
        if (node.localName === "svg" && keepSvgPaint(node)) patched.push(node);
        return node.localName !== "script";
      },
      style: {
        opacity: off ? "1" : getComputedStyle(page).opacity,
        // The clone is alone in its picture: its place on the stage must not shift it.
        position: "relative",
        inset: "auto",
        margin: "0",
        transform: "none",
      },
    });
    for (const [type, q] of [
      ["image/webp", 0.85],
      ["image/jpeg", 0.8],
      ["image/jpeg", 0.5],
    ] as const) {
      const url = canvas.toDataURL(type, q);
      if (
        url.startsWith(`data:${type};base64,`) &&
        url.length <= SLIDE_THUMB_MAX
      )
        return url;
    }
    return null;
  } finally {
    page.removeAttribute(LAID_OUT);
    sheet.remove();
    for (const a of paused) a.play();
    // One the capture never got to must not stay changed on the live slide.
    for (const svg of patched) Reflect.deleteProperty(svg, "cloneNode");
  }
}
