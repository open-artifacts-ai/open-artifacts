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

const headings = "h1,h2,h3,h4,h5,h6";

function clean(s: string) {
  return s
    .replace(/[<>\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim()
    .slice(0, ANCHOR_LIMITS.elementLabel)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();
}

function elementText(el: Element) {
  return (
    el.getAttribute("aria-label") ||
    el.getAttribute("alt") ||
    (el instanceof HTMLElement ? el.innerText : el.textContent) ||
    ""
  );
}

function labelOf(el: Element) {
  return clean(
    `${el.matches(headings) ? "heading" : el.localName}: ${elementText(el)}`,
  );
}

function nearestHeading(el: Element) {
  const parent = el.parentElement?.closest(headings);
  if (parent) return parent;
  let previous: Element | undefined;
  for (const h of Array.from(document.querySelectorAll(headings))) {
    if (
      h === el ||
      !(h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
    )
      break;
    previous = h;
  }
  return previous ?? (el.matches(headings) ? el : undefined);
}

export function elementPin(
  el: Element,
  x: number,
  y: number,
): Omit<ElementAnchor, "version"> | undefined {
  const path = elementPath(el);
  if (!path) return;
  const h = nearestHeading(el);
  const heading = h && clean(elementText(h));
  return {
    kind: "element",
    path,
    label: labelOf(el),
    ...(heading ? { heading } : {}),
    x,
    y,
  };
}

export function resolveEarlierElement(
  anchor: ElementAnchor,
): { target: Element; fallback: boolean } | undefined {
  const atPath = document.querySelector(anchor.path);
  // An ID follows the element through both layout and copy changes. An
  // indexed path can now identify a different sibling in its old place.
  if (
    atPath &&
    (/^#[^ >]+$/.test(anchor.path) || labelOf(atPath) === anchor.label)
  )
    return { target: atPath, fallback: false };
  const tag = anchor.label.split(":")[0];
  const selector =
    tag === "heading"
      ? headings
      : /^[a-z][a-z0-9-]*$/.test(tag ?? "")
        ? tag
        : undefined;
  if (selector) {
    const matches = Array.from(document.querySelectorAll(selector)).filter(
      (el) => labelOf(el) === anchor.label,
    );
    if (matches.length === 1 && matches[0])
      return { target: matches[0], fallback: false };
    if (matches.length > 1 && anchor.heading) {
      const inSection = matches.filter((el) => {
        const h = nearestHeading(el);
        return h && clean(elementText(h)) === anchor.heading;
      });
      if (inSection.length === 1 && inSection[0])
        return { target: inSection[0], fallback: false };
    }
  }
  const allHeadings = Array.from(document.querySelectorAll(headings));
  const named = allHeadings.filter(
    (h) => anchor.heading && clean(elementText(h)) === anchor.heading,
  );
  if (named.length === 1 && named[0])
    return { target: named[0], fallback: true };

  // Step 2 click anchors on non-headings carried no heading text. A saved
  // ancestor ID still identifies their section when its element is removed.
  const ancestorId = anchor.path.match(/^(#[^ >]+)\s*>/)?.[1];
  const ancestor = ancestorId && document.querySelector(ancestorId);
  if (!ancestor) return;
  const local = (anchor.heading ? named : allHeadings).filter((h) =>
    ancestor.contains(h),
  );
  if (local.length === 1 && local[0])
    return { target: local[0], fallback: true };
}
