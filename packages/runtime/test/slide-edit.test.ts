import {
  type ArtifactToShell,
  parseArtifactMessage,
  type SlideEditDecl,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "../src/bridge.js";
import {
  createSlideEdit,
  type SlideTextEditing,
  toHex,
} from "../src/slide-edit.js";

const APP = "https://app.example.com";
type Handler = Parameters<Bridge["on"]>[0];

let handler: Handler;
let sent: ArtifactToShell[];
let ctl: AbortController;
let point: Element[];

const num = (v: string) => Number.parseFloat(v) || 0;
/** jsdom has no layout: boxes come from the inline style, as an absolute box would. */
function layout(this: Element): DOMRect {
  const el = this as HTMLElement;
  const [tx, ty] = (el.style?.getPropertyValue("translate") ?? "").split(" ");
  return new DOMRect(
    num(el.style?.left ?? "") + num(tx ?? ""),
    num(el.style?.top ?? "") + num(ty ?? ""),
    num(el.style?.width ?? ""),
    num(el.style?.height ?? ""),
  );
}

const box = (x: number, y: number, w: number, h: number, more = "") =>
  `position:absolute;box-sizing:border-box;left:${x}px;top:${y}px;width:${w}px;height:${h}px;${more}`;

const text: SlideTextEditing = {
  leaf: (el) => el as HTMLElement,
  focused: () => null,
  mutate: (fn) => fn(),
  onFocus: () => () => {},
};

function boot(loadThumb?: Parameters<typeof createSlideEdit>[2]) {
  document.body.innerHTML = `<div class="os-frame" id="os-frame" data-osd-canvas>
    <div class="os-page" data-idx="0" style="${box(0, 0, 960, 540)}"><h1 style="${box(40, 60, 400, 100, "color:rgb(23, 36, 32)")}">Tidal <b>forms</b></h1><div id="card" style="${box(500, 60, 200, 100, "background-color:rgb(1, 2, 3)")}"></div></div>
    <div class="os-page" data-idx="1" hidden style="${box(0, 0, 960, 540)}"><h2>Drift</h2></div></div>`;
  return createSlideEdit(
    {
      appOrigin: APP,
      send: (m) => sent.push(m),
      on: (h: Handler) => {
        handler = h;
        return () => {};
      },
    } as Pick<Bridge, "on" | "send" | "appOrigin">,
    text,
    loadThumb,
    ctl.signal,
  );
}
const tell = (m: object, origin = APP) =>
  handler({ oa: 1, ...m } as Parameters<Handler>[0], origin);
const lastOf = <T extends ArtifactToShell["type"]>(type: T) =>
  sent.filter((m) => m.type === type).at(-1) as
    | Extract<ArtifactToShell, { type: T }>
    | undefined;
const selectTitle = () => {
  point = [document.querySelector("b") as Element];
  tell({ type: "slideEdit.select", requestId: "s", at: { x: 50, y: 70 } });
};

beforeEach(() => {
  sent = [];
  point = [];
  ctl = new AbortController();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    layout,
  );
  document.elementsFromPoint = () => point;
});
afterEach(() => {
  ctl.abort();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("slide object editing in the frame (#5257)", () => {
  it("does nothing until the app turns it on, and listens to the app alone", () => {
    boot();
    expect(sent).toEqual([{ oa: 1, type: "slideEdit.ready" }]);
    selectTitle();
    expect(sent).toHaveLength(1);
    tell({ type: "slideEdit.mode", active: true }, "https://evil.example");
    expect(sent).toHaveLength(1);
    tell({ type: "slideEdit.mode", active: true });
    expect(lastOf("slideEdit.state")).toMatchObject({
      slideIndex: 0,
      empty: false,
      selected: null,
    });
  });

  it("says nothing on a page that is not a deck", () => {
    document.body.innerHTML = "<p>Hello</p>";
    createSlideEdit(
      { appOrigin: APP, send: (m) => sent.push(m), on: () => () => {} },
      text,
    );
    expect(sent).toEqual([]);
  });

  it("selects the whole line of text, and every message passes the shared schema", () => {
    boot();
    tell({ type: "slideEdit.mode", active: true });
    selectTitle();
    expect(lastOf("slideEdit.state")).toMatchObject({
      requestId: "s",
      selected: {
        tag: "h1",
        path: "h1:nth-of-type(1)",
        text: "Tidal forms",
        kind: "text",
        color: "#172420",
        deck: { x: 40, y: 60, w: 400, h: 100 },
      },
    });
    for (const m of sent) expect(parseArtifactMessage(m)).not.toBeNull();
  });

  it("previews a move, puts it back on cancel, and proposes it once on commit", () => {
    boot();
    tell({ type: "slideEdit.mode", active: true });
    selectTitle();
    const h1 = document.querySelector("h1") as HTMLElement;
    const before = h1.getAttribute("style");
    tell({ type: "slideEdit.preview", change: { op: "move", x: 55, y: 50 } });
    expect(lastOf("slideEdit.state")?.selected?.deck).toMatchObject({
      x: 55,
      y: 50,
    });
    tell({ type: "slideEdit.cancel" });
    expect(h1.style.getPropertyValue("translate")).toBe("");
    expect(h1.getBoundingClientRect().x).toBe(40);

    // Off the slide is held at its edge.
    tell({ type: "slideEdit.preview", change: { op: "move", x: 900, y: 50 } });
    tell({ type: "slideEdit.commit", requestId: "c", elId: "object-1" });
    expect(lastOf("slideEdit.change")).toMatchObject({
      requestId: "c",
      target: { tag: "h1", elId: null },
      decls: [{ prop: "translate", value: "520px -10px" }],
    });
    expect(h1.getAttribute("data-oa-el-id")).toBe("object-1");
    expect(h1.style.transition).toBe("");
    // Nothing new to save.
    tell({ type: "slideEdit.commit", requestId: "d", elId: "object-2" });
    expect(lastOf("slideEdit.change")).toMatchObject({
      requestId: "d",
      target: null,
      decls: [],
    });
    expect(before).toContain("left:40px");
  });

  it("resizes from a corner no smaller than the least size, and colors by kind", () => {
    boot();
    tell({ type: "slideEdit.mode", active: true });
    point = [document.querySelector("#card") as Element];
    tell({ type: "slideEdit.select", requestId: "s", at: { x: 1, y: 1 } });
    tell({
      type: "slideEdit.preview",
      change: { op: "size", corner: "nw", w: 5, h: 50 },
    });
    // The opposite corner stays where it was.
    expect(lastOf("slideEdit.state")?.selected?.deck).toEqual({
      x: 672,
      y: 110,
      w: 28,
      h: 50,
    });
    tell({
      type: "slideEdit.preview",
      change: { op: "color", color: "#FFC94B" },
    });
    tell({ type: "slideEdit.commit", requestId: "c", elId: "object-1" });
    const decls = lastOf("slideEdit.change")?.decls as SlideEditDecl[];
    expect(Object.fromEntries(decls.map((d) => [d.prop, d.value]))).toEqual({
      width: "28px",
      height: "50px",
      translate: "172px 50px",
      "background-color": "#ffc94b",
    });
  });

  it("inserts and removes on the slide that is showing", () => {
    boot();
    tell({ type: "slideEdit.mode", active: true });
    tell({
      type: "slideEdit.insert",
      requestId: "i",
      object: { elId: "text-1", kind: "text" },
    });
    const made = document.querySelector('[data-oa-el-id="text-1"]');
    expect(made?.parentElement?.dataset.idx).toBe("0");
    // New words take the color of the slide's own.
    expect(lastOf("slideEdit.change")).toMatchObject({
      target: { elId: "text-1" },
      decls: [
        { prop: "color", value: "#172420" },
        { prop: "font-family", value: expect.stringMatching(/sans-serif$/) },
      ],
    });
    tell({ type: "slideEdit.remove", requestId: "r" });
    expect(document.querySelector('[data-oa-el-id="text-1"]')).toBeNull();
    expect(lastOf("slideEdit.change")).toMatchObject({
      requestId: "r",
      target: { elId: "text-1" },
      decls: [],
    });
  });

  it.each([
    ["Arial, sans-serif", "Arial, sans-serif"],
    ["'Fraunces', Georgia, serif", '"Fraunces", Georgia, serif'],
    // No general family of its own: words still show in something plain.
    ["Inter", "Inter, sans-serif"],
    ['"Bad;name", Arial', "Arial, sans-serif"],
    [
      Array.from({ length: 40 }, (_, i) => `Face${i}`).join(", "),
      "Face0, Face1, Face2, Face3, Face4, Face5, Face6, Face7, Face8, sans-serif",
    ],
  ])("gives new words the slide's own typeface: %s", (family, want) => {
    boot();
    const h1 = document.querySelector("h1") as HTMLElement;
    // jsdom rewrites quotes; a browser reports the family as given here.
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
      const style = real(el);
      if (el !== h1) return style;
      return new Proxy(style, {
        get: (s, k) => (k === "fontFamily" ? family : Reflect.get(s, k, s)),
      });
    });
    tell({ type: "slideEdit.mode", active: true });
    tell({
      type: "slideEdit.insert",
      requestId: "i",
      object: { elId: "text-1", kind: "text" },
    });
    const change = lastOf("slideEdit.change");
    expect(change?.decls.find((d) => d.prop === "font-family")?.value).toBe(
      want,
    );
    // What is shown is what is saved, and the app accepts it.
    const made = document.querySelector<HTMLElement>(
      '[data-oa-el-id="text-1"]',
    );
    expect(made?.style.fontFamily.replaceAll('"', "")).toBe(
      want.replaceAll('"', ""),
    );
    expect(parseArtifactMessage(change)).not.toBeNull();
  });

  it("draws one slide at a time and answers null when it cannot", async () => {
    let open = 0;
    const slideThumb = vi.fn(async (page: HTMLElement) => {
      expect(++open).toBe(1);
      await Promise.resolve();
      open--;
      if (page.dataset.idx === "1") throw new Error("too complex");
      return "data:image/webp;base64,AAAA";
    });
    boot(async () => ({ slideThumb }));
    // Pictures need no editing rights: a commenter's filmstrip shows them too.
    for (const index of [0, 1, 7])
      tell({ type: "slideEdit.thumb", requestId: `t${index}`, index });
    await vi.waitFor(() =>
      expect(
        sent
          .filter((m) => m.type === "slideEdit.thumb")
          .map((m) => [m.requestId, m.dataUrl]),
      ).toEqual([
        ["t0", "data:image/webp;base64,AAAA"],
        ["t1", null],
        ["t7", null],
      ]),
    );
    expect(slideThumb).toHaveBeenCalledTimes(2);
  });
});

it.each([
  ["rgb(23, 36, 32)", "#172420"],
  ["rgba(255, 255, 255, 0.5)", "#ffffff"],
  ["rgba(0, 0, 0, 0)", null],
  ["rgb(1 2 3 / 0%)", null],
  ["oklch(0.7 0.1 200)", null],
  ["#ABCDEF", "#abcdef"],
])("reads %s as %s", (color, hex) => {
  expect(toHex(color)).toBe(hex);
});
