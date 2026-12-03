import { ANCHOR_LIMITS, type ElementAnchor } from "@oa/shared";

function elementPath(target: Element): string | undefined {
  const segments: string[] = [];
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (
      /^[A-Za-z_][A-Za-z0-9_-]*$/.test(el.id) &&
      document.querySelectorAll(`#${el.id}`).length === 1
    ) {
      segments.unshift(`#${el.id}`);
      break;
    }
    const tag = el.localName;
    if (!/^[a-z][a-z0-9-]*$/.test(tag)) return;
    let index = 1;
    for (
      let sib = el.previousElementSibling;
      sib;
      sib = sib.previousElementSibling
    ) {
      if (sib.localName === tag) index++;
    }
    segments.unshift(el.parentElement ? `${tag}:nth-of-type(${index})` : tag);
  }
  const path = segments.join(" > ");
  if (path.length <= ANCHOR_LIMITS.path) return path;
  // Deep component trees can exceed the wire limit. A unique suffix still
  // identifies the same element without depending on every outer wrapper.
  let suffix = "";
  for (const segment of segments.reverse()) {
    suffix = suffix ? `${segment} > ${suffix}` : segment;
    if (suffix.length > ANCHOR_LIMITS.path) break;
    if (document.querySelectorAll(suffix).length === 1) return suffix;
  }
  return undefined;
}

export function visibleBox(el: Element | null) {
  if (
    !el ||
    el.closest("[hidden]") ||
    el.checkVisibility?.({ checkVisibilityCSS: true, checkOpacity: true }) ===
      false
  )
    return null;
  const box = el.getBoundingClientRect();
  return box.width && box.height ? box : null;
}

export function elementPin(
  el: Element,
  x: number,
  y: number,
): Omit<ElementAnchor, "version"> | undefined {
  const path = elementPath(el);
  if (!path) return;
  const text =
    el.getAttribute("aria-label") ||
    el.getAttribute("alt") ||
    (el instanceof HTMLElement ? el.innerText : el.textContent) ||
    "";
  const heading = /^h[1-6]$/.test(el.localName);
  const clean = (s: string) =>
    s
      .replace(/[<>\p{Cc}\p{Cf}\s]+/gu, " ")
      .trim()
      .slice(0, ANCHOR_LIMITS.elementLabel)
      .replace(/[\uD800-\uDBFF]$/u, "")
      .trimEnd();
  return {
    kind: "element",
    path,
    label: clean(`${heading ? "heading" : el.localName}: ${text}`),
    ...(heading && clean(text) ? { heading: clean(text) } : {}),
    x,
    y,
  };
}
