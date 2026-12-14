// @vitest-environment happy-dom
// #4263: Markdown may show a raster data: image, on image tokens only, only
// when the page asks (oa-data-images, set by the server while
// artifacts.react_runtime is on). Everything else stays dropped.
import { describe, expect, it } from "vitest";
import {
  RASTER_DATA_URL,
  renderMarkdown,
  resolveRelativeImages,
} from "../src/markdown";

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function dom(html: string): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML = html;
  return el;
}
const on = (md: string) => dom(renderMarkdown(md, { rasterDataImages: true }));
const imgs = (el: HTMLElement) =>
  [...el.querySelectorAll("img")].map((i) => i.getAttribute("src"));

describe("raster data: images on image tokens", () => {
  it("flag on: png, jpeg, gif and webp render", () => {
    for (const t of ["png", "jpeg", "gif", "webp"]) {
      const url = `data:image/${t};base64,AAAA`;
      expect(imgs(on(`![x](${url})`))).toEqual([url]);
    }
    expect(imgs(on(`![x](${PNG})`))).toEqual([PNG]);
    expect(imgs(on(`![x](${PNG} "title")`))).toEqual([PNG]);
  });

  it("flag off (the default): every data: image is dropped", () => {
    expect(imgs(dom(renderMarkdown(`![x](${PNG})`)))).toEqual([]);
    expect(
      imgs(dom(renderMarkdown(`![x](${PNG})`, { rasterDataImages: false }))),
    ).toEqual([]);
  });

  it("the allowance does not leak between renders", () => {
    renderMarkdown(`![x](${PNG})`, { rasterDataImages: true });
    expect(imgs(dom(renderMarkdown(`![x](${PNG})`)))).toEqual([]);
  });

  const rejected: [string, string][] = [
    ["svg+xml", "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="],
    ["svg", "data:image/svg;base64,AAAA"],
    ["text/html", "data:text/html;base64,PHNjcmlwdD4="],
    ["text/html plain", "data:text/html,<script>alert(1)</script>"],
    ["upper-case scheme", "DATA:image/png;base64,AAAA"],
    ["upper-case type", "data:IMAGE/PNG;base64,AAAA"],
    ["mixed-case base64", "data:image/png;BASE64,AAAA"],
    ["missing base64", "data:image/png,AAAA"],
    ["missing base64 with params", "data:image/png;charset=utf-8,AAAA"],
    ["extra parameter", "data:image/png;foo=bar;base64,AAAA"],
    ["bmp", "data:image/bmp;base64,AAAA"],
    ["avif", "data:image/avif;base64,AAAA"],
    ["empty payload", "data:image/png;base64,"],
    ["bad padding", "data:image/png;base64,AAA"],
    ["payload with a quote", 'data:image/png;base64,AA"AA'],
    ["payload with angle brackets", "data:image/png;base64,AA<AA"],
    ["payload with url-safe alphabet", "data:image/png;base64,AA-_"],
    ["payload then svg", "data:image/png;base64,AAAA;image/svg+xml"],
    ["payload with percent escape", "data:image/png;base64,AA%41A"],
    ["no data type", "data:;base64,AAAA"],
    ["javascript", "javascript:alert(1)"],
  ];
  it.each(rejected)("rejects %s", (_name, url) => {
    expect(RASTER_DATA_URL.test(url)).toBe(false);
    expect(imgs(on(`![x](${url})`))).toEqual([]);
  });

  it("rejects whitespace and control tricks in the scheme or payload", () => {
    for (const url of [
      " data:image/png;base64,AAAA",
      "data:image/png;base64,AA AA",
      "data:image/png;base64,AAAA ",
      "da\tta:image/png;base64,AAAA",
      "data:image/png;base64,AA\nAA",
      "data:image/png ;base64,AAAA",
      "data: image/png;base64,AAAA",
    ]) {
      expect(RASTER_DATA_URL.test(url), JSON.stringify(url)).toBe(false);
    }
    // In Markdown a space ends the destination: no image, never an SVG.
    for (const md of [
      "![x](data:image/png;base64,AA AA)",
      "![x]( data:image/svg+xml;base64,AAAA)",
      "![x](<data:image/svg+xml;base64,AAAA>)",
      "![x](<data:image/png;base64,AA AA>)",
    ])
      expect(
        imgs(on(md)).filter(
          (s) => s && !/^data:image\/png;base64,AAAA$/.test(s),
        ),
      ).toEqual([]);
  });

  it("never on a link href, an autolink or a reference definition", () => {
    const el = on(
      [
        `[a](${PNG})`,
        `<${PNG}>`,
        `[b][ref]`,
        `![c][ref]`,
        `[ref]: ${PNG}`,
        `[d](data:image/png;base64,AAAA "t")`,
        `![e](${PNG}) [f](${PNG})`,
      ].join("\n\n"),
    );
    expect(el.querySelectorAll("a")).toHaveLength(0);
    expect(el.innerHTML).not.toMatch(/href="data:/i);
    // Only the one real image token renders.
    expect(imgs(el)).toEqual([PNG]);
  });

  it("an svg data: image is dropped even next to a good one", () => {
    const svg = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    const el = on(`![a](${svg}) ![b](${PNG})`);
    expect(imgs(el)).toEqual([PNG]);
    expect(el.innerHTML).not.toMatch(/src="data:image\/svg/);
  });

  it("raw HTML img with a data: src stays escaped", () => {
    const el = on(`<img src="${PNG}">`);
    expect(el.querySelectorAll("img")).toHaveLength(0);
  });
});

describe("nested entry: relative images", () => {
  const entry = "https://c.test/c/tok/id/v1/docs/readme.md";
  const html =
    '<img src="img.png"><img src="./a/b.png"><img src="../up.png"><img src="/abs.png"><img src="https://x.test/i.png"><img src="//cdn.test/i.png"><img src="data:image/png;base64,AAAA"><img src="#f">';
  it("points relative srcs at the entry's directory and leaves the rest", () => {
    const el = dom(html);
    resolveRelativeImages(el, entry);
    expect(
      [...el.querySelectorAll("img")].map((i) => i.getAttribute("src")),
    ).toEqual([
      "https://c.test/c/tok/id/v1/docs/img.png",
      "https://c.test/c/tok/id/v1/docs/a/b.png",
      "https://c.test/c/tok/id/v1/up.png",
      "/abs.png",
      "https://x.test/i.png",
      "//cdn.test/i.png",
      "data:image/png;base64,AAAA",
      "#f",
    ]);
  });
});
