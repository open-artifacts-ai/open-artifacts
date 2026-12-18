// @vitest-environment happy-dom
import { expect, it } from "vitest";
import {
  designBoardMeasurement,
  initialDesign,
  renderDesign,
} from "../src/design";

const run = (expression: string) =>
  new Function(`return ${expression}`)() as unknown;
const viewport = { width: 320, height: 200 };

it("measures an HTML board file with no board marker by its body", () => {
  document.body.innerHTML = "<h1>Hi</h1>";
  expect(run(designBoardMeasurement(viewport))).toBeNull();
  expect(
    run(designBoardMeasurement({ ...viewport, html: true })),
  ).not.toBeNull();
  expect(document.body.style.width).toBe("320px");
});

it("still prefers a board marker for an HTML board file", () => {
  document.body.innerHTML =
    '<section data-artboard data-name="a"><p>x</p></section>';
  run(designBoardMeasurement({ ...viewport, html: true }));
  expect(document.querySelector("section")?.getAttribute("style")).toContain(
    "320px",
  );
});

it("the Preview links an HTML board instead of nesting a frame", () => {
  const source = initialDesign("blank");
  const native = source.native;
  if (!native) throw new Error("no native");
  const id = "11111111-1111-4111-8111-111111111111";
  native.layout.value = [
    {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Page 1",
      boards: [
        {
          id,
          name: "Hero",
          device: "desktop",
          kind: "html",
          src: "artboards/hero.html",
          size: { width: 320, height: 200 },
          elements: [],
        },
      ],
    },
  ];
  native.html = { value: { "artboards/hero.html": "<p>x</p>" }, revision: "r" };
  const files = renderDesign(source);
  const index = files["design/index.html"] ?? "";
  expect(index).not.toContain("<iframe");
  expect(index).toContain('<a href="artboards/hero.html"');
});

it("re-emits only legacy inline HTML files and links a referenced file by its content path (#4422)", () => {
  const source = initialDesign("blank");
  const native = source.native;
  if (!native) throw new Error("no native");
  const board = (n: string) => ({
    id: crypto.randomUUID(),
    name: n,
    device: "desktop" as const,
    kind: "html" as const,
    src: `artboards/${n}.html`,
    size: { width: 320, height: 200 },
    elements: [],
  });
  native.layout.value = [
    {
      id: crypto.randomUUID(),
      name: "Page 1",
      boards: [board("legacy"), board("fresh")],
    },
  ];
  const file = `design/artboards/${"c".repeat(64)}.html`;
  native.html = {
    value: {
      "artboards/legacy.html": "<p>inline</p>",
      "artboards/fresh.html": { file, bytes: 5 },
    },
    revision: "r",
  };
  const files = renderDesign(source);
  expect(files["design/artboards/legacy.html"]).toBe("<p>inline</p>");
  expect(files[file]).toBeUndefined();
  expect(
    Object.keys(files).filter((path) => path.startsWith("design/artboards/")),
  ).toEqual(["design/artboards/legacy.html"]);
  const index = files["design/index.html"] ?? "";
  expect(index).toContain('<a href="artboards/legacy.html"');
  expect(index).toContain(`<a href="artboards/${"c".repeat(64)}.html"`);
});
