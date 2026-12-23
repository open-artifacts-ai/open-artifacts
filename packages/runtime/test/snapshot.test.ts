import { getFontEmbedCSS, toCanvas } from "html-to-image";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HEIGHT, slideThumb, snapshot } from "../src/snapshot.js";

vi.mock("html-to-image", () => ({
  toCanvas: vi.fn(),
  getFontEmbedCSS: vi.fn(),
}));
const thumbnail = "data:image/webp;base64,AAAA";

beforeEach(() => {
  const canvas = document.createElement("canvas");
  vi.spyOn(canvas, "toDataURL").mockReturnValue(thumbnail);
  vi.mocked(toCanvas).mockResolvedValue(canvas);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(toCanvas).mockReset();
  document.body.replaceChildren();
});

it("keeps the normal capture path for a small page", async () => {
  await expect(snapshot()).resolves.toBe(thumbnail);
  expect(vi.mocked(toCanvas).mock.calls[0][1]?.filter).toBeUndefined();
});

it("waits for the body and clips large captures to the top of the document (#5013)", async () => {
  const state = vi
    .spyOn(document, "readyState", "get")
    .mockReturnValue("loading");
  const pending = snapshot();
  expect(toCanvas).not.toHaveBeenCalled();
  document.body.innerHTML = "<p>Visible</p>".repeat(6500);
  state.mockReturnValue("interactive");
  vi.spyOn(window, "scrollY", "get").mockReturnValue(200);
  document.dispatchEvent(new Event("DOMContentLoaded"));
  await expect(pending).resolves.toBe(thumbnail);
  const filter = vi.mocked(toCanvas).mock.calls[0][1]?.filter;
  expect(filter).toBeDefined();
  const row = document.querySelector("p") as HTMLElement;
  const box = vi.spyOn(row, "getBoundingClientRect");
  box.mockReturnValue(new DOMRect(0, HEIGHT - 201, 80, 20));
  expect(filter?.(row)).toBe(true);
  box.mockReturnValue(new DOMRect(0, HEIGHT - 200, 80, 20));
  expect(filter?.(row)).toBe(false);
  expect(filter?.(document.head)).toBe(false);
  expect(filter?.(document.createElement("script"))).toBe(false);
  box.mockReturnValue(new DOMRect());
  vi.spyOn(row, "getClientRects").mockReturnValue([] as unknown as DOMRectList);
  row.style.display = "none";
  expect(filter?.(row)).toBe(false);
  row.style.display = "contents";
  expect(filter?.(row)).toBe(true);
});

it.each(["fixed", "sticky"])(
  "keeps the whole %s header and its ancestors after scrolling past the crop (#5013)",
  async (position) => {
    document.body.innerHTML =
      `<section><div><header style="position:${position}"><strong>Quarterly report</strong><span><b>2026</b></span></header><aside>Unrelated</aside></div></section>` +
      "<p>Report entry</p>".repeat(1070);
    vi.spyOn(window, "scrollY", "get").mockReturnValue(940);
    // The wrapper starts below the crop. A normal paragraph and the header
    // share viewport coordinates, but only the header belongs in the clone.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 320, 68),
    );
    vi.spyOn(
      document.querySelector("section") as HTMLElement,
      "getBoundingClientRect",
    ).mockReturnValue(new DOMRect(0, HEIGHT + 1, 320, 68));
    await snapshot();
    const filter = vi.mocked(toCanvas).mock.calls[0][1]?.filter;
    const nodes = document.querySelectorAll<HTMLElement>(
      "section, section *, p:first-of-type",
    );
    expect(
      Array.from(nodes)
        .filter((node) => filter?.(node))
        .map((node) => node.localName),
    ).toEqual(["section", "div", "header", "strong", "span", "b"]);
  },
);

it.each(["static", "fixed", "sticky"])(
  "bounds the clone even with thousands of children in a %s container (#5013)",
  async (position) => {
    document.body.innerHTML = `<div style="position:${position}">${"<span>Stacked</span>".repeat(2000)}</div>`;
    vi.spyOn(window, "scrollY", "get").mockReturnValue(
      position === "static" ? 0 : 940,
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 1, 1),
    );
    vi.mocked(toCanvas).mockImplementation(async (_, options) => {
      for (const child of Array.from(document.querySelectorAll("span"))) {
        options?.filter?.(child);
      }
      return document.createElement("canvas");
    });
    await expect(snapshot()).rejects.toThrow("Thumbnail too complex");
  },
);

it("keeps a fixed header in an off-crop shadow host and its slotted text (#5013)", async () => {
  const host = document.createElement("aside");
  host.innerHTML = "<strong>Quarterly report</strong>";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML =
    '<header style="position:fixed"><slot></slot><span>2026</span></header>';
  document.body.innerHTML = "<p>Report entry</p>".repeat(1070);
  document.body.append(host);
  vi.spyOn(window, "scrollY", "get").mockReturnValue(940);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 320, 68),
  );
  await snapshot();
  const filter = vi.mocked(toCanvas).mock.calls[0][1]?.filter;
  for (const node of [
    host,
    ...Array.from(root.querySelectorAll<HTMLElement>("*")),
    ...Array.from(host.querySelectorAll<HTMLElement>("*")),
  ]) {
    expect(filter?.(node), node.localName).toBe(true);
  }
});

it("leaves every drawing on the live slide as it was, even when a picture fails (#5257)", async () => {
  vi.mocked(getFontEmbedCSS).mockResolvedValue("");
  document.body.innerHTML =
    '<main style="background-color:rgb(0 0 0 / 0%)"><section><svg id="a"></svg><svg id="b"></svg><svg id="own"></svg></section></main>';
  const stage = document.querySelector("main") as HTMLElement;
  const page = document.querySelector("section") as HTMLElement;
  vi.spyOn(page, "offsetWidth", "get").mockReturnValue(960);
  vi.spyOn(page, "offsetHeight", "get").mockReturnValue(540);
  const [a, b, own] = Array.from(document.querySelectorAll("svg"));
  const theirs = () => document.createElement("svg");
  if (own) own.cloneNode = theirs;
  vi.mocked(toCanvas).mockImplementation(async (_node, options) => {
    for (const svg of [a, b, own])
      options?.filter?.(svg as unknown as HTMLElement);
    expect(Object.hasOwn(a as Element, "cloneNode")).toBe(true);
    // Copying one gives its own back; the capture stops before the other.
    a?.cloneNode(true);
    throw new Error("too complex");
  });
  await expect(slideThumb(page, stage)).rejects.toThrow("too complex");
  expect(Object.hasOwn(a as Element, "cloneNode")).toBe(false);
  expect(Object.hasOwn(b as Element, "cloneNode")).toBe(false);
  expect(own?.cloneNode).toBe(theirs);
  // A see-through stage is not the slide's background, however it is written.
  expect(vi.mocked(toCanvas).mock.calls[0]?.[1]?.backgroundColor).toBe(
    "#ffffff",
  );
});
