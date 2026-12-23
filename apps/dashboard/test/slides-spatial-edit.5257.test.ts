// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import type { SlidesManifest } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { FIELD_NOTES_HTML, FIELD_NOTES_MANIFEST } from "../e2e/fieldNotesDeck";
import { parseSlideCanvas } from "../src/viewer/slides/slideCanvasHtml";
import {
  applySlideObjectChange,
  mergeInlineStyle,
} from "../src/viewer/slides/slideObjects";
import { slideThumbKeys } from "../src/viewer/slides/useSlideThumbs";

const deck = FIELD_NOTES_MANIFEST as unknown as SlidesManifest;
const notes = { tidal: "Start with the tide table." };
const TITLE = {
  path: "section:nth-of-type(1) > h1:nth-of-type(1)",
  tag: "h1",
  elId: null,
  text: "Tidal forms",
};
const move = [{ prop: "translate", value: "10px 4px" }] as const;

describe("which decks keep the real frame (#5257)", () => {
  it("never flattens a styled deck, even one with a very large utility stylesheet", () => {
    const dir = "e2e/real/fixtures/slides-demo/";
    const html = readFileSync(`${dir}public-fixture.html`, "utf8");
    const manifest = JSON.parse(readFileSync(`${dir}slides.json`, "utf8"));
    expect(parseSlideCanvas(manifest, html, 0)).toBeNull();
    expect(parseSlideCanvas(deck, FIELD_NOTES_HTML, 0)).toBeNull();
  });

  it("reads past an escaped quote in a class name, and never guesses about a broken stylesheet", () => {
    const plain = (css: string) =>
      `<!doctype html><html><head><style>${css}</style></head><body><div class="os-frame" id="os-frame" data-osd-canvas><div class="os-page" data-idx="0"><main data-slide-id="tidal"><h1>Tidal forms</h1><div class="cards"><p>One</p></div></main></div></div></body></html>`;
    const one = { ...deck, slides: deck.slides.slice(0, 1) };
    expect(parseSlideCanvas(one, plain("h1 { margin: 0 }"), 0)).not.toBeNull();
    expect(
      parseSlideCanvas(
        one,
        plain(".a\\:b-\\[\\'x\\] { margin: 0 } .cards { display: grid }"),
        0,
      ),
    ).toBeNull();
    expect(
      parseSlideCanvas(one, plain("h1 { margin: 0 } .cards { gap: 4px"), 0),
    ).toBeNull();
  });
});

describe("writing one object's change into the deck (#5257)", () => {
  it("changes only that element's own style and keeps every other byte", () => {
    const out = applySlideObjectChange(deck, FIELD_NOTES_HTML, notes, 0, {
      op: "style",
      target: TITLE,
      decls: move,
      elId: "object-1",
    });
    expect(out?.selectedElementId).toBe("object-1");
    expect(out?.deck).toBe(deck);
    expect(out?.notes).toEqual(notes);
    const added = ' data-oa-el-id="object-1" style="translate: 10px 4px;"';
    expect(out?.html).toContain(`<h1 class="big"${added}>Tidal forms</h1>`);
    const again = applySlideObjectChange(deck, out?.html ?? "", notes, 0, {
      op: "style",
      target: { ...TITLE, elId: "object-1" },
      decls: [{ prop: "color", value: "#1743b3" }],
      elId: "object-2",
    });
    expect(again?.html).toContain(
      'data-oa-el-id="object-1" style="translate: 10px 4px; color: #1743b3;"',
    );
    // Undoing the text of the change by hand gives back the deck as it was.
    const round = (h: string) =>
      new DOMParser().parseFromString(h, "text/html").documentElement.outerHTML;
    expect(round((out?.html ?? "").replace(added, ""))).toBe(
      round(FIELD_NOTES_HTML),
    );
  });

  it("refuses when the saved deck is not what the frame showed, or a value is not plain", () => {
    const style = (over: object, decls: readonly object[] = move) =>
      applySlideObjectChange(deck, FIELD_NOTES_HTML, notes, 0, {
        op: "style",
        target: { ...TITLE, ...over },
        decls: decls as never,
        elId: "object-1",
      });
    expect(style({ text: "Something else" })).toBeNull();
    expect(style({ tag: "h2" })).toBeNull();
    expect(style({ elId: "gone" })).toBeNull();
    expect(style({ path: "section > ((" })).toBeNull();
    expect(
      style({}, [{ prop: "color", value: "red; background: url(//x)" }]),
    ).toBeNull();
    expect(
      style({}, [{ prop: "background-image", value: "url(//x)" }]),
    ).toBeNull();
    expect(style({}, [])).toBeNull();
  });

  it("keeps the author's inline style, including a data URL with semicolons", () => {
    expect(
      mergeInlineStyle(
        "background: url('data:image/png;base64,AA=='); COLOR: red; --x: a;b",
        [{ prop: "color", value: "#112233", important: true }],
      ),
    ).toBe(
      "background: url('data:image/png;base64,AA=='); --x: a; b; color: #112233 !important;",
    );
  });

  it("adds and deletes objects with the slide's words, title and pictures in step", () => {
    const added = applySlideObjectChange(deck, FIELD_NOTES_HTML, notes, 0, {
      op: "insert",
      kind: "text",
      elId: "text-1",
      deckSize: { w: 1920, h: 1080 },
      decls: [{ prop: "color", value: "#172420" }],
    });
    // Sizes follow the deck: this one is twice the design's 960.
    expect(added?.html).toMatch(
      /data-oa-el-id="text-1" style="[^"]*left: 480px[^"]*color: #172420;">Your text</,
    );
    expect(added?.deck.slides[0]).toMatchObject({
      id: "tidal",
      title: "Tidal forms",
    });
    expect(added?.deck.slides[0]?.text).toContain("Your text");
    expect(
      applySlideObjectChange(deck, added?.html ?? "", notes, 0, {
        op: "insert",
        kind: "ellipse",
        elId: "text-1",
        deckSize: { w: 960, h: 540 },
        decls: [],
      }),
    ).toBeNull();

    const gone = applySlideObjectChange(deck, FIELD_NOTES_HTML, notes, 0, {
      op: "delete",
      target: TITLE,
    });
    expect(gone?.html).not.toContain(">Tidal forms</h1>");
    expect(gone?.deck.slides[0]?.id).toBe("tidal");
    expect(gone?.deck.slides[0]?.title).not.toBe("Tidal forms");
    expect(gone?.deck.slides.slice(1)).toEqual(deck.slides.slice(1));
    expect(gone?.notes).toEqual(notes);
  });
});

describe("which filmstrip pictures are drawn again (#5257)", () => {
  it("only the changed slide's, and none for a move in the deck", () => {
    const before = slideThumbKeys(deck, FIELD_NOTES_HTML);
    expect(before.size).toBe(4);
    const out = applySlideObjectChange(deck, FIELD_NOTES_HTML, notes, 0, {
      op: "style",
      target: TITLE,
      decls: move,
      elId: "object-1",
    });
    const after = slideThumbKeys(deck, out?.html ?? "");
    expect(after.get("tidal")).not.toBe(before.get("tidal"));
    expect(after.get("drift")).toBe(before.get("drift"));
    // A different slide on screen is not a change.
    const shown = slideThumbKeys(
      deck,
      FIELD_NOTES_HTML.replace('data-idx="1" hidden', 'data-idx="1"'),
    );
    expect(shown).toEqual(before);
    // The shared stylesheet is part of every picture.
    const restyled = slideThumbKeys(
      deck,
      FIELD_NOTES_HTML.replace("#f6f2e7", "#ffffff"),
    );
    for (const [id, key] of before) expect(restyled.get(id)).not.toBe(key);
    expect(slideThumbKeys(deck, "<p>not a deck</p>").size).toBe(0);
  });
});
