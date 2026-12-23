import {
  type ShellToArtifact,
  SLIDE_EDIT_BASIS,
  SLIDE_EDIT_MIN,
  SLIDE_EDIT_PROPS,
  SLIDE_EDIT_TEXT_PROBE,
  SLIDE_ELEMENT_ID_RE,
  SLIDE_FONT_RE,
  SLIDE_FONTS_MAX,
  SLIDE_INSERT_TEXT,
  type SlideBox,
  type SlideEditDecl,
  type SlideEditObject,
  type SlideEditTarget,
  type SlideInsertKind,
  slideInsertStyle,
} from "@oa/shared";
import type { Bridge } from "./bridge.js";
import {
  computeElementPath,
  findSlideStage,
  getActiveSlidePage,
  getSlidePages,
  isSlideChrome,
  type SlideStage,
} from "./slide-dom.js";

const EL_ID = "data-oa-el-id";
const GRAPHIC_TAGS: ReadonlySet<string> = new Set([
  "svg",
  "canvas",
  "video",
  "audio",
  "iframe",
  "object",
  "embed",
  "picture",
  "math",
]);
/** Covers this much of the slide both ways: the slide's own background, not an object. */
const BACKDROP = 0.98;
const EPS = 0.75;

type Preview = Extract<
  ShellToArtifact,
  { type: "slideEdit.preview" }
>["change"];
type Size = Extract<Preview, { op: "size" }>;
type Point = { x: number; y: number };

/** What object editing needs from in-place text editing (#4143) on the same slide. */
export interface SlideTextEditing {
  /** The editable text element at or inside `el`, if any. */
  leaf(el: Element, at?: Point): HTMLElement | null;
  focused(): HTMLElement | null;
  /** Change the page's elements without the change counting as made by a script. */
  mutate(fn: () => void): void;
  onFocus(cb: () => void): () => void;
}

export interface SlideEditRuntime {
  dispose(): void;
}

const css = (el: Element) => getComputedStyle(el);
const n = (v: string) => Number.parseFloat(v) || 0;
const px = (v: number) => `${Math.round(v * 100) / 100 || 0}px`;

/** A computed colour as #rrggbb, or null when it is see-through or not plain sRGB. */
export function toHex(color: string): string | null {
  const m =
    /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(
      color,
    );
  if (!m) return /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : null;
  if (m[4] !== undefined && n(m[4]) === 0) return null;
  return `#${[m[1], m[2], m[3]]
    .map((c) =>
      Math.max(0, Math.min(255, Math.round(Number(c))))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

const visible = (color: string) =>
  color !== "" &&
  color !== "transparent" &&
  !/^rgba\(.*[,/]\s*0(?:\.0+)?%?\s*\)$/.test(color);

const hasOwnText = (el: Element) =>
  Array.from(el.childNodes).some(
    (c) => c.nodeType === 3 && (c.textContent ?? "").trim() !== "",
  );

const textStart = (el: Element) =>
  (el.textContent ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, SLIDE_EDIT_TEXT_PROBE);

function hasPaint(el: Element): boolean {
  const s = css(el);
  if (visible(s.backgroundColor)) return true;
  if (s.backgroundImage && s.backgroundImage !== "none") return true;
  if (s.boxShadow && s.boxShadow !== "none") return true;
  for (const side of ["Top", "Right", "Bottom", "Left"] as const)
    if (
      n(s[`border${side}Width`]) > 0 &&
      s[`border${side}Style`] !== "none" &&
      visible(s[`border${side}Color`])
    )
      return true;
  for (const pseudo of ["::before", "::after"]) {
    const { content } = getComputedStyle(el, pseudo);
    if (content && content !== "none" && content !== "normal") return true;
  }
  return false;
}

function kindOf(el: Element): SlideEditObject["kind"] {
  const tag = el.localName.toLowerCase();
  if (tag === "img") return "image";
  if (GRAPHIC_TAGS.has(tag)) return "graphic";
  return hasOwnText(el) ? "text" : "shape";
}

interface Edit {
  el: HTMLElement | SVGElement;
  before: SlideBox;
  /** Own translate, in the element's own units, before the edit. */
  shift: [number, number, number];
  size: { w: number; h: number };
  /** Deck pixels per unit of own width and height. */
  scale: { x: number; y: number };
  /** Inverse of how a unit of translate moves the element in deck pixels. */
  inverse: [number, number, number, number] | null;
  probed: boolean;
  saved: Map<string, [value: string, priority: string]>;
  hadStyle: boolean;
  set: Map<string, SlideEditDecl>;
  /** Properties the page's own CSS holds with `!important`. */
  force: Set<string>;
}

/**
 * #5257: select and change objects on the live slide. Geometry is measured
 * here, on the real layout, so any CSS works. Nothing is written to the file:
 * the shell gets the few declarations that make the change and saves them.
 */
export function createSlideEdit(
  bridge: Pick<Bridge, "on" | "send" | "appOrigin">,
  text: SlideTextEditing,
  loadThumb?: () => Promise<{
    slideThumb?(page: HTMLElement, stage: HTMLElement): Promise<string | null>;
  }>,
  signal?: AbortSignal,
): SlideEditRuntime {
  let stage: SlideStage | null = null;
  let active = false;
  let page: HTMLElement | null = null;
  let selected: Element | null = null;
  let edit: Edit | null = null;
  let frame = 0;
  let last = "";
  let resizeObserver: ResizeObserver | undefined;
  let mutationObserver: MutationObserver | undefined;
  let thumbs: Promise<unknown> = Promise.resolve();

  const findStage = () => {
    if (!stage?.stage.isConnected) stage = findSlideStage();
    return stage;
  };
  const slideIndex = () =>
    page && stage ? Math.max(0, getSlidePages(stage).indexOf(page)) : 0;

  const deckSize = (p: HTMLElement) => {
    const r = p.getBoundingClientRect();
    return { w: p.offsetWidth || r.width, h: p.offsetHeight || r.height };
  };
  const pageScale = (p: HTMLElement) => {
    const r = p.getBoundingClientRect();
    const d = deckSize(p);
    return {
      r,
      x: d.w > 0 && r.width > 0 ? r.width / d.w : 1,
      y: d.h > 0 && r.height > 0 ? r.height / d.h : 1,
    };
  };
  const view = (r: DOMRect): SlideBox => ({
    x: r.left,
    y: r.top,
    w: r.width,
    h: r.height,
  });
  /** The element's box in deck pixels. */
  const deckBox = (el: Element, p: HTMLElement): SlideBox => {
    const s = pageScale(p);
    const r = el.getBoundingClientRect();
    return {
      x: (r.left - s.r.left) / s.x,
      y: (r.top - s.r.top) / s.y,
      w: r.width / s.x,
      h: r.height / s.y,
    };
  };

  const isObject = (el: Element, p: HTMLElement): boolean => {
    if (
      el === p ||
      !p.contains(el) ||
      isSlideChrome(el) ||
      el.closest("[data-oa-chrome],[data-oa-ask]")
    )
      return false;
    const r = el.getBoundingClientRect();
    const pr = p.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    if (r.width >= pr.width * BACKDROP && r.height >= pr.height * BACKDROP)
      return false;
    return el.hasAttribute(EL_ID) || kindOf(el) !== "shape" || hasPaint(el);
  };

  /** The object an element belongs to: whole graphics, and whole lines of text. */
  const objectFor = (start: Element, p: HTMLElement): Element | null => {
    let el = start;
    for (let up = el.parentElement; up && up !== p; up = up.parentElement)
      if (GRAPHIC_TAGS.has(up.localName.toLowerCase())) el = up;
    if (el.namespaceURI?.endsWith("/svg") && el.localName !== "svg")
      return null;
    while (el.parentElement && el.parentElement !== p) {
      const up: Element = el.parentElement;
      if (!hasOwnText(up)) break;
      el = up;
    }
    return isObject(el, p) ? el : null;
  };

  const hit = (at: Point): Element | null => {
    if (!page) return null;
    for (const el of document.elementsFromPoint(at.x, at.y)) {
      if (el === page || !page.contains(el)) continue;
      const found = objectFor(el, page);
      if (found) return found;
    }
    return null;
  };

  const target = (el: Element, p: HTMLElement): SlideEditTarget | null => {
    const prefix = `${computeElementPath(p)} > `;
    const full = computeElementPath(el);
    if (!full.startsWith(prefix)) return null;
    const id = el.getAttribute(EL_ID);
    return {
      path: full.slice(prefix.length),
      tag: el.localName.toLowerCase(),
      elId: id && SLIDE_ELEMENT_ID_RE.test(id) ? id : null,
      text: textStart(el),
    };
  };

  const colorProp = (el: Element) =>
    kindOf(el) === "text" ? "color" : "background-color";
  const colorOf = (el: Element): string | null => {
    const kind = kindOf(el);
    if (kind === "image" || kind === "graphic") return null;
    const s = css(el);
    const clip =
      s.getPropertyValue("background-clip") ||
      s.getPropertyValue("-webkit-background-clip");
    if (kind === "text") return clip === "text" ? null : toHex(s.color);
    if (s.backgroundImage && s.backgroundImage !== "none") return null;
    return toHex(s.backgroundColor);
  };
  /** Turned objects still move, but a box cannot describe their size. */
  const isTurned = (el: Element, p: HTMLElement) => {
    for (let c: Element | null = el; c && c !== p; c = c.parentElement) {
      const s = css(c);
      if (s.rotate && s.rotate !== "none") return true;
      const m = /^matrix(3d)?\(([^)]+)\)$/.exec(s.transform ?? "");
      if (!m) continue;
      const v = (m[2] ?? "").split(",").map(Number);
      const skew = m[1] ? [v[1], v[4]] : [v[1], v[2]];
      if (skew.some((x) => Math.abs(x ?? 0) > 0.001)) return true;
    }
    return false;
  };

  const describe = (el: Element, p: HTMLElement): SlideEditObject | null => {
    const t = target(el, p);
    if (!t) return null;
    const color = colorOf(el);
    const styled = el instanceof HTMLElement || el instanceof SVGElement;
    return {
      ...t,
      kind: kindOf(el),
      view: view(el.getBoundingClientRect()),
      deck: deckBox(el, p),
      color,
      can: {
        text: kindOf(el) === "text" && text.leaf(el) !== null,
        move: styled,
        size: styled && !isTurned(el, p),
        color: color !== null,
      },
    };
  };

  const report = (requestId?: string) => {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!active || !page) return;
    if (selected && !page.contains(selected)) selected = null;
    const m = {
      oa: 1,
      type: "slideEdit.state",
      slideIndex: slideIndex(),
      page: view(page.getBoundingClientRect()),
      deck: deckSize(page),
      empty: !Array.from(page.querySelectorAll("*")).some((el) =>
        isObject(el, page as HTMLElement),
      ),
      typing: text.focused() !== null,
      selected: selected ? describe(selected, page) : null,
    } as const;
    const key = JSON.stringify(m);
    if (!requestId && key === last) return;
    last = key;
    bridge.send(requestId ? { ...m, requestId } : m);
  };
  const schedule = () => {
    if (active && !frame) frame = requestAnimationFrame(() => report());
  };

  // ------------------------------------------------------------- one edit

  const put = (e: Edit, prop: string, value: string, keep = true) => {
    const { style } = e.el;
    if (!e.saved.has(prop))
      e.saved.set(prop, [
        style.getPropertyValue(prop),
        style.getPropertyPriority(prop),
      ]);
    const important = !keep || e.force.has(prop);
    style.setProperty(prop, value, important ? "important" : "");
    if (keep)
      e.set.set(prop, { prop, value, ...(important ? { important } : {}) });
  };
  /** The page's own `!important` rule wins over a plain inline value: match it. */
  const insist = (e: Edit, prop: string) => {
    const d = e.set.get(prop);
    if (!d || e.force.has(prop)) return;
    e.force.add(prop);
    put(e, prop, d.value);
  };

  const ownShift = (el: Element, w: number, h: number) => {
    const raw = css(el).translate;
    if (!raw || raw === "none") return [0, 0, 0] as [number, number, number];
    const v = raw.split(" ");
    const part = (s: string | undefined, of: number) =>
      s?.endsWith("%") ? (n(s) / 100) * of : n(s ?? "0");
    return [part(v[0], w), part(v[1], h), n(v[2] ?? "0")] as [
      number,
      number,
      number,
    ];
  };
  const shiftTo = (e: Edit, x: number, y: number) =>
    put(
      e,
      "translate",
      e.shift[2] ? `${px(x)} ${px(y)} ${px(e.shift[2])}` : `${px(x)} ${px(y)}`,
    );

  /** Learn how translate moves this element by trying it, so any parent transform works. */
  const probe = (e: Edit, p: HTMLElement) => {
    const at = () => deckBox(e.el, p);
    const [sx, sy] = e.shift;
    const zero = at();
    shiftTo(e, sx + 100, sy);
    const right = at();
    shiftTo(e, sx, sy + 100);
    const down = at();
    shiftTo(e, sx, sy);
    const a = (right.x - zero.x) / 100;
    const b = (right.y - zero.y) / 100;
    const c = (down.x - zero.x) / 100;
    const d = (down.y - zero.y) / 100;
    const det = a * d - b * c;
    e.inverse =
      Math.abs(det) < 1e-6 ? null : [d / det, -b / det, -c / det, a / det];
  };

  const begin = (): Edit | null => {
    if (edit) return edit;
    const el = selected;
    if (
      !page ||
      !el ||
      !(el instanceof HTMLElement || el instanceof SVGElement)
    )
      return null;
    const s = css(el);
    const before = deckBox(el, page);
    const border = s.boxSizing === "border-box";
    const extraW =
      n(s.paddingLeft) +
      n(s.paddingRight) +
      n(s.borderLeftWidth) +
      n(s.borderRightWidth);
    const extraH =
      n(s.paddingTop) +
      n(s.paddingBottom) +
      n(s.borderTopWidth) +
      n(s.borderBottomWidth);
    const w = n(s.width) || Math.max(0, before.w - (border ? 0 : extraW));
    const h = n(s.height) || Math.max(0, before.h - (border ? 0 : extraH));
    const outerW = border ? w : w + extraW;
    const outerH = border ? h : h + extraH;
    const e: Edit = {
      el,
      before,
      shift: ownShift(el, outerW, outerH),
      size: { w, h },
      scale: {
        x: outerW > 0 && before.w > 0 ? before.w / outerW : 1,
        y: outerH > 0 && before.h > 0 ? before.h / outerH : 1,
      },
      inverse: null,
      probed: false,
      saved: new Map(),
      hadStyle: el.hasAttribute("style"),
      set: new Map(),
      force: new Set(),
    };
    edit = e;
    // A page transition would make every measurement below lag behind.
    put(e, "transition", "none", false);
    return e;
  };

  /** Ready the element to be moved: inline text needs a box, and translate is learned once. */
  const loosen = (e: Edit, p: HTMLElement) => {
    if (e.probed) return;
    e.probed = true;
    if (
      css(e.el).display === "inline" &&
      kindOf(e.el) !== "image" &&
      e.el instanceof HTMLElement
    )
      put(e, "display", "inline-block");
    probe(e, p);
    if (!e.inverse) {
      insist(e, "translate");
      probe(e, p);
    }
    e.set.delete("translate");
    restore(e, ["translate"]);
  };

  const restore = (e: Edit, props: Iterable<string>) => {
    for (const prop of props) {
      const saved = e.saved.get(prop);
      if (!saved) continue;
      if (saved[0]) e.el.style.setProperty(prop, saved[0], saved[1]);
      else e.el.style.removeProperty(prop);
    }
    if (!e.hadStyle && e.el.style.length === 0) e.el.removeAttribute("style");
  };
  const cancel = () => {
    if (!edit) return;
    restore(edit, edit.saved.keys());
    edit = null;
  };

  /** Bring the object's top left to a deck position, correcting once by measuring. */
  const place = (e: Edit, p: HTMLElement, x: number, y: number) => {
    const m = e.inverse;
    if (!m) return;
    let [sx, sy] = e.shift;
    const now = e.set.get("translate")?.value.split(" ");
    if (now) [sx, sy] = [n(now[0] ?? "0"), n(now[1] ?? "0")];
    for (let pass = 0; pass < 2; pass++) {
      const at = deckBox(e.el, p);
      const dx = x - at.x;
      const dy = y - at.y;
      if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) break;
      sx += dx * m[0] + dy * m[2];
      sy += dx * m[1] + dy * m[3];
      shiftTo(e, sx, sy);
    }
  };

  /** Keep the object on the slide, but never jump one that already hangs over the edge. */
  const clamp = (v: number, start: number, room: number) =>
    Math.max(Math.min(0, start), Math.min(v, Math.max(room, start)));

  const resize = (e: Edit, p: HTMLElement, c: Size) => {
    const d = deckSize(p);
    const k = d.w / SLIDE_EDIT_BASIS.w || 1;
    const b = e.before;
    const fromRight = c.corner.endsWith("e");
    const fromBottom = c.corner.startsWith("s");
    const maxW = Math.max(b.w, fromRight ? d.w - b.x : b.x + b.w);
    const maxH = Math.max(b.h, fromBottom ? d.h - b.y : b.y + b.h);
    const minW = Math.min(b.w, SLIDE_EDIT_MIN.w * k);
    const minH = Math.min(b.h, SLIDE_EDIT_MIN.h * k);
    let w = Math.max(minW, Math.min(c.w, maxW));
    let h = Math.max(minH, Math.min(c.h, maxH));
    const kind = kindOf(e.el);
    if ((kind === "image" || kind === "graphic") && b.w > 0 && b.h > 0) {
      // Pictures keep their shape: follow whichever side was moved more.
      const rw = w / b.w;
      const rh = h / b.h;
      const want = Math.abs(rw - 1) >= Math.abs(rh - 1) ? rw : rh;
      const ratio = Math.max(
        Math.max(minW / b.w, minH / b.h),
        Math.min(want, maxW / b.w, maxH / b.h),
      );
      w = b.w * ratio;
      h = b.h * ratio;
    }
    const setSize = (dw = 0, dh = 0) => {
      const ow = e.size.w + (w + dw - b.w) / e.scale.x;
      const oh = e.size.h + (h + dh - b.h) / e.scale.y;
      put(e, "width", px(Math.max(0, ow)));
      put(e, "height", px(Math.max(0, oh)));
    };
    setSize();
    let got = deckBox(e.el, p);
    const off = () =>
      Math.abs(got.w - w) > EPS * k || Math.abs(got.h - h) > EPS * k;
    if (off()) {
      const parent = e.el.parentElement;
      if (parent && /flex/.test(css(parent).display))
        put(e, "flex", "0 0 auto");
      const s = css(e.el);
      if (s.maxWidth !== "none") put(e, "max-width", "none");
      if (s.maxHeight !== "none") put(e, "max-height", "none");
      if (n(s.minWidth) > 0) put(e, "min-width", "0px");
      if (n(s.minHeight) > 0) put(e, "min-height", "0px");
      got = deckBox(e.el, p);
      if (off()) {
        for (const prop of [...e.set.keys()]) insist(e, prop);
        got = deckBox(e.el, p);
      }
    }
    place(
      e,
      p,
      fromRight ? b.x : b.x + b.w - got.w,
      fromBottom ? b.y : b.y + b.h - got.h,
    );
  };

  const preview = (c: Preview) => {
    if (!page || !selected || text.focused()) return;
    const e = begin();
    if (!e) return;
    if (c.op !== "color") loosen(e, page);
    if (c.op === "move") {
      const d = deckSize(page);
      place(
        e,
        page,
        clamp(c.x, e.before.x, d.w - e.before.w),
        clamp(c.y, e.before.y, d.h - e.before.h),
      );
    } else if (c.op === "size") {
      if (!isTurned(e.el, page)) resize(e, page, c);
    } else if (colorOf(e.el) !== null) {
      const prop = colorProp(e.el);
      put(e, prop, c.color.toLowerCase());
      if (colorOf(e.el) !== c.color.toLowerCase()) insist(e, prop);
    }
    report();
  };

  const answer = (
    requestId: string,
    t: SlideEditTarget | null,
    decls: SlideEditDecl[],
  ) => {
    bridge.send({
      oa: 1,
      type: "slideEdit.change",
      requestId,
      slideIndex: slideIndex(),
      target: t,
      decls,
    });
    report();
  };

  const commit = (requestId: string, elId: string) => {
    const e = edit;
    if (!e || !page) return answer(requestId, null, []);
    // Described before the id goes on: the saved file does not have it yet.
    const t = target(e.el, page);
    const decls = [...e.set.values()].filter((d) =>
      SLIDE_EDIT_PROPS[d.prop]?.test(d.value),
    );
    const changed =
      decls.some((d) => d.prop !== "display") &&
      decls.some((d) => {
        const [was] = e.saved.get(d.prop) ?? [""];
        return was !== d.value;
      });
    if (!t || !changed) {
      cancel();
      return answer(requestId, null, []);
    }
    restore(e, ["transition"]);
    edit = null;
    if (!t.elId) e.el.setAttribute(EL_ID, elId);
    answer(requestId, t, decls);
  };

  // ------------------------------------------------------ insert and delete

  const textsOn = (p: HTMLElement) =>
    Array.from(p.querySelectorAll("*")).filter(
      (el) => kindOf(el) === "text" && isObject(el, p),
    );
  /**
   * The slide's own typeface. New text sits beside the styled content, so it
   * does not inherit it. An empty slide's comes from its content element.
   */
  const fontFor = (p: HTMLElement): string => {
    const texts = textsOn(p);
    const from =
      texts.find((el) => /^h[1-3]$/i.test(el.localName)) ??
      texts[0] ??
      p.firstElementChild ??
      p;
    const names: string[] = [];
    let room = SLIDE_FONTS_MAX - ", sans-serif".length;
    for (const raw of css(from).fontFamily.split(",").slice(0, 9)) {
      const name = raw.trim().replace(/^'(.*)'$/, '"$1"');
      room -= name.length + 2;
      if (room < 0) break;
      if (SLIDE_FONT_RE.test(name)) names.push(name);
    }
    if (
      !/^(?:sans-serif|serif|monospace|cursive|fantasy|system-ui|ui-.+)$/.test(
        names.at(-1) ?? "",
      )
    )
      names.push("sans-serif");
    return names.join(", ");
  };
  const inkFor = (p: HTMLElement): string => {
    for (const el of textsOn(p)) {
      const c = colorOf(el);
      if (c) return c;
    }
    // An empty slide: dark or light ink, whichever reads on its background.
    let bg: string | null = null;
    for (let el: Element | null = p; el && !bg; el = el.parentElement)
      bg = toHex(css(el).backgroundColor);
    const v = Number.parseInt((bg ?? "#ffffff").slice(1), 16);
    const luma =
      0.299 * (v >> 16) + 0.587 * ((v >> 8) & 255) + 0.114 * (v & 255);
    return luma > 140 ? "#172420" : "#f6f2e7";
  };

  const insert = (requestId: string, elId: string, kind: SlideInsertKind) => {
    if (!page) return answer(requestId, null, []);
    cancel();
    const p = page;
    const d = deckSize(p);
    const el = document.createElement("div");
    el.setAttribute(EL_ID, elId);
    for (const [prop, value] of slideInsertStyle(kind, d))
      el.style.setProperty(prop, value);
    const extra: SlideEditDecl[] = [];
    if (kind === "text") {
      el.textContent = SLIDE_INSERT_TEXT;
      extra.push(
        { prop: "color", value: inkFor(p) },
        { prop: "font-family", value: fontFor(p) },
      );
    }
    let top = 0;
    for (const child of Array.from(p.children)) {
      const z = Number.parseInt(css(child).zIndex, 10);
      if (z > top) top = z;
    }
    if (top > 0)
      extra.push({ prop: "z-index", value: String(Math.min(top + 1, 999999)) });
    for (const x of extra) el.style.setProperty(x.prop, x.value);
    const want = {
      x: n(el.style.getPropertyValue("left")),
      y: n(el.style.getPropertyValue("top")),
    };
    text.mutate(() => p.append(el));
    selected = el;
    watchSelected();
    // A page that is not the positioning parent puts the object elsewhere: nudge it back.
    const got = deckBox(el, p);
    if (Math.abs(got.x - want.x) > EPS || Math.abs(got.y - want.y) > EPS) {
      const e = begin();
      if (e) {
        loosen(e, p);
        place(e, p, want.x, want.y);
        const moved = e.set.get("translate");
        if (moved) extra.push(moved);
        restore(e, ["transition"]);
        edit = null;
      }
    }
    answer(requestId, target(el, p), extra);
  };

  const remove = (requestId: string) => {
    const el = selected;
    if (!page || !el) return answer(requestId, null, []);
    cancel();
    const t = target(el, page);
    if (t) {
      selected = null;
      text.mutate(() => el.remove());
    }
    answer(requestId, t, []);
  };

  const typeIn = (on: boolean, at?: Point) => {
    if (!on) {
      text.focused()?.blur();
      return report();
    }
    if (!selected) return;
    cancel();
    const leaf = text.leaf(selected, at);
    if (!leaf) return;
    leaf.focus({ preventScroll: true });
    const sel = getSelection();
    if (!sel) return;
    const doc = document as Document & {
      caretRangeFromPoint?(x: number, y: number): Range | null;
    };
    let range = at ? doc.caretRangeFromPoint?.(at.x, at.y) : null;
    if (!range || !leaf.contains(range.startContainer)) {
      range = document.createRange();
      range.selectNodeContents(leaf);
      if (leaf.textContent !== SLIDE_INSERT_TEXT) range.collapse(false);
    }
    sel.removeAllRanges();
    sel.addRange(range);
    report();
  };

  // ----------------------------------------------------------- lifecycle

  const watchSelected = () => {
    resizeObserver?.disconnect();
    if (page) resizeObserver?.observe(page);
    if (selected) resizeObserver?.observe(selected);
  };
  const setPage = () => {
    const next = stage ? getActiveSlidePage(stage) : null;
    if (next === page) return;
    cancel();
    page = next;
    selected = null;
    watchSelected();
  };
  const onLayout = () => {
    setPage();
    schedule();
  };
  const events = ["resize", "transitionend", "animationend"] as const;

  const activate = () => {
    if (active || !findStage() || !stage) return;
    active = true;
    last = "";
    if (typeof ResizeObserver !== "undefined")
      resizeObserver = new ResizeObserver(schedule);
    mutationObserver = new MutationObserver(onLayout);
    mutationObserver.observe(stage.stage, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "style", "class", "data-osd-step"],
    });
    for (const e of events) addEventListener(e, schedule, { passive: true });
    addEventListener("scroll", schedule, { passive: true, capture: true });
    document.addEventListener("load", schedule, true);
    document.fonts?.addEventListener?.("loadingdone", schedule);
    setPage();
    report();
  };
  const deactivate = () => {
    if (!active) return;
    cancel();
    active = false;
    page = null;
    selected = null;
    cancelAnimationFrame(frame);
    frame = 0;
    resizeObserver?.disconnect();
    mutationObserver?.disconnect();
    for (const e of events) removeEventListener(e, schedule);
    removeEventListener("scroll", schedule, true);
    document.removeEventListener("load", schedule, true);
    document.fonts?.removeEventListener?.("loadingdone", schedule);
  };

  /** One at a time: each capture briefly lays out a slide that is not on screen. */
  const thumb = (requestId: string, index: number) => {
    thumbs = thumbs.then(async () => {
      if (signal?.aborted) return;
      let dataUrl: string | null = null;
      try {
        const s = findStage();
        const p = s ? getSlidePages(s)[index] : undefined;
        if (s && p)
          dataUrl =
            (await (await loadThumb?.())?.slideThumb?.(p, s.stage)) ?? null;
      } catch {
        // The shell shows the slide's title instead.
      }
      bridge.send({ oa: 1, type: "slideEdit.thumb", requestId, dataUrl });
    });
  };

  const off = bridge.on((m, origin) => {
    if (!m.type.startsWith("slideEdit.")) return;
    if (!bridge.appOrigin || origin !== bridge.appOrigin) return;
    if (m.type === "slideEdit.mode") {
      if (m.active) activate();
      else deactivate();
      return;
    }
    if (m.type === "slideEdit.thumb") return thumb(m.requestId, m.index);
    if (!active) return;
    setPage();
    switch (m.type) {
      case "slideEdit.select": {
        cancel();
        const byId = m.elId
          ? page?.querySelector(`[${EL_ID}="${m.elId}"]`)
          : null;
        selected = m.at ? hit(m.at) : (byId ?? null);
        watchSelected();
        return report(m.requestId);
      }
      case "slideEdit.preview":
        return preview(m.change);
      case "slideEdit.cancel":
        cancel();
        return report();
      case "slideEdit.commit":
        return commit(m.requestId, m.elId);
      case "slideEdit.insert":
        return insert(m.requestId, m.object.elId, m.object.kind);
      case "slideEdit.remove":
        return remove(m.requestId);
      case "slideEdit.text":
        return typeIn(m.active, m.at);
    }
  });
  const offFocus = text.onFocus(() => report());

  const announce = () => {
    if (!signal?.aborted && findStage())
      bridge.send({ oa: 1, type: "slideEdit.ready" });
  };
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", announce, { once: true });
  else announce();

  const dispose = () => {
    document.removeEventListener("DOMContentLoaded", announce);
    deactivate();
    off();
    offFocus();
  };
  signal?.addEventListener("abort", dispose, { once: true });
  return { dispose };
}
