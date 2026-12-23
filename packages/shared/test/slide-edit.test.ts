import { expect, it } from "vitest";
import {
  parseArtifactMessage,
  SlideEditDeclSchema,
  slideInsertStyle,
} from "../src/index.js";

const change = (over: object) =>
  parseArtifactMessage({
    oa: 1,
    type: "slideEdit.change",
    requestId: "r1",
    slideIndex: 0,
    target: {
      path: "section:nth-of-type(1) > h1:nth-of-type(1)",
      tag: "h1",
      elId: null,
      text: "Title",
    },
    decls: [{ prop: "translate", value: "10px -4.5px" }],
    ...over,
  });

it("lets a frame propose only the few plain styles an object change needs (#5257)", () => {
  expect(change({})).not.toBeNull();
  for (const [prop, value] of [
    ["translate", "calc(1px)"],
    ["color", "red"],
    ["color", "#12345"],
    ["background-color", "url(https://evil.example)"],
    ["background-image", "none"],
    ["position", "fixed"],
    ["width", "10px; background: red"],
    ["font-family", "Arial; color: red"],
    ["font-family", "url(https://evil.example/f)"],
    ["font-family", 'Arial, "x\\", serif'],
    ["font-family", "Arial, 'Times'"],
    ["font-family", "Arial,"],
    ["font-family", "var(--x)"],
    ["font-family", ""],
    ["constructor", "x"],
    ["__proto__", "x"],
  ])
    expect(SlideEditDeclSchema.safeParse({ prop, value }).success, prop).toBe(
      false,
    );
  for (const value of [
    "Arial, sans-serif",
    '-apple-system, "Segoe UI", Noto Sans, ui-sans-serif, sans-serif',
    '"Source Han Sans 源ノ角ゴシック", serif',
  ])
    expect(
      SlideEditDeclSchema.safeParse({ prop: "font-family", value }).success,
      value,
    ).toBe(true);
  expect(change({ decls: [{ prop: "color", value: "red" }] })).toBeNull();
  // An unknown top-level key is dropped, one inside the target refuses it all.
  expect(change({ extra: 1 })).not.toHaveProperty("extra");
});

it("takes an element path only as plain steps, and a picture only as image data", () => {
  const at = (path: string) =>
    change({ target: { path, tag: "h1", elId: null, text: "" } });
  expect(at("h1:nth-of-type(2)")).not.toBeNull();
  for (const path of ["h1", "*", "h1:nth-of-type(1), body", "h1:has(a)", ""])
    expect(at(path), path).toBeNull();
  const thumb = (dataUrl: unknown) =>
    parseArtifactMessage({
      oa: 1,
      type: "slideEdit.thumb",
      requestId: "t",
      dataUrl,
    });
  expect(thumb("data:image/webp;base64,AAAA")).not.toBeNull();
  expect(thumb(null)).not.toBeNull();
  for (const url of [
    "https://evil.example/x.png",
    "data:image/svg+xml;base64,AAAA",
    "data:text/html;base64,AAAA",
    `data:image/webp;base64,${"A".repeat(400_000)}`,
  ])
    expect(thumb(url)).toBeNull();
});

it("places a new object where the design does, on a deck of any size", () => {
  const at = (w: number, h: number) =>
    Object.fromEntries(slideInsertStyle("ellipse", { w, h }));
  expect(at(960, 540)).toMatchObject({
    left: "370px",
    top: "160px",
    width: "220px",
    height: "220px",
    "border-radius": "50%",
  });
  expect(at(1920, 1080)).toMatchObject({ left: "740px", width: "440px" });
  // A frame that measured nothing yet still gets a place on the slide.
  expect(at(0, 0)).toEqual(at(960, 540));
  expect(at(Number.NaN, 540)).toEqual(at(960, 540));
});
