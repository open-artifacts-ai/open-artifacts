/** Slide deck structure shared by the in-frame text (#4143) and object (#5257) editors. */
export interface SlideStage {
  stage: HTMLElement;
  selector: string;
  isOsFrame: boolean;
}

export const getSlidePages = (info: SlideStage): HTMLElement[] =>
  Array.from(info.stage.querySelectorAll<HTMLElement>(info.selector));

const SLIDE_CHROME_IDS: ReadonlySet<string> = new Set([
  "os-hud",
  "os-cur",
  "os-total",
]);

export function isSlideChrome(el: Element): boolean {
  return SLIDE_CHROME_IDS.has(el.id) || el.classList.contains("os-counter");
}

export function findSlideStage(): SlideStage | null {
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

export function getActiveSlidePage(info: SlideStage): HTMLElement | null {
  const pages = getSlidePages(info);
  const visible = pages.filter((page) => !page.hidden);
  return visible.length === 1 ? (visible[0] as HTMLElement) : null;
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
