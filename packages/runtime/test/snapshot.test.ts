import { toCanvas } from "html-to-image";
import { afterEach, expect, it, vi } from "vitest";
import { HEIGHT, snapshot } from "../src/snapshot.js";

vi.mock("html-to-image", () => ({ toCanvas: vi.fn() }));
const thumbnail = "data:image/webp;base64,AAAA";

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(toCanvas).mockReset();
  document.body.replaceChildren();
});

it("keeps the normal capture path for a small page", async () => {
  const canvas = document.createElement("canvas");
  vi.spyOn(canvas, "toDataURL").mockReturnValue(thumbnail);
  vi.mocked(toCanvas).mockResolvedValue(canvas);
  await expect(snapshot()).resolves.toBe(thumbnail);
  expect(vi.mocked(toCanvas).mock.calls[0][1]?.filter).toBeUndefined();
});

it("waits for the body and clips large captures to the top of the document (#5013)", async () => {
  const state = vi
    .spyOn(document, "readyState", "get")
    .mockReturnValue("loading");
  const canvas = document.createElement("canvas");
  vi.spyOn(canvas, "toDataURL").mockReturnValue(thumbnail);
  vi.mocked(toCanvas).mockResolvedValue(canvas);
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
  row.style.position = "fixed";
  expect(filter?.(row)).toBe(true);
  expect(filter?.(document.head)).toBe(false);
  expect(filter?.(document.createElement("script"))).toBe(false);
  box.mockReturnValue(new DOMRect());
  vi.spyOn(row, "getClientRects").mockReturnValue([] as unknown as DOMRectList);
  row.style.display = "none";
  expect(filter?.(row)).toBe(false);
  row.style.display = "contents";
  expect(filter?.(row)).toBe(true);
});

it("keeps nested text in a fixed header after scrolling past the crop (#5013)", async () => {
  document.body.innerHTML =
    '<header style="position:fixed"><strong>Quarterly report</strong><span><b>2026</b></span></header>' +
    "<p>Report entry</p>".repeat(1070);
  vi.spyOn(window, "scrollY", "get").mockReturnValue(940);
  // The header and a scrolled-into-view paragraph share viewport coordinates.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 320, 68),
  );
  const canvas = document.createElement("canvas");
  vi.spyOn(canvas, "toDataURL").mockReturnValue(thumbnail);
  vi.mocked(toCanvas).mockResolvedValue(canvas);
  await snapshot();
  const filter = vi.mocked(toCanvas).mock.calls[0][1]?.filter;
  const nodes = document.querySelectorAll<HTMLElement>(
    "header, header *, p:first-of-type",
  );
  expect(
    Array.from(nodes)
      .filter((node) => filter?.(node))
      .map((node) => node.localName),
  ).toEqual(["header", "strong", "span", "b"]);
});

it("bounds the clone even when thousands of elements fit above the fold (#5013)", async () => {
  document.body.innerHTML = "<span>Stacked</span>".repeat(2000);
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
});
