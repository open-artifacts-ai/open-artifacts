import type { DesignLayout } from "@oa/shared";
import { expect, it } from "vitest";
import {
  fitArtboards,
  layerDelta,
  liveHtmlArtboards,
} from "../src/viewer/designGeometry";
import {
  applyArtboardDraft,
  artboardField,
} from "../src/viewer/panels/designArtboardFields";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const layout: DesignLayout = [
  {
    id: id(1),
    name: "Page",
    boards: [
      {
        id: id(2),
        name: "Board",
        device: "mobile",
        position: { x: 40, y: 50 },
        size: { width: 390, height: 600 },
        elements: [{ id: id(3), kind: "text" }],
      },
    ],
  },
];

it("keeps ordinary layer resize axes available to snap guides without a component revision", () => {
  expect(
    layerDelta(
      {
        id: id(3),
        target: {},
        base: { version: 1, layout: { value: layout, revision: id(4) } },
        placement: { mode: "free", x: 10, y: 20 },
        appearance: {},
        measured: {
          x: 10,
          y: 20,
          width: 100,
          height: 30,
          minWidth: 1,
          minHeight: 1,
        },
      },
      { x: 20, y: 10 },
    ),
  ).toMatchObject({
    id: id(3),
    resizedAxes: ["width", "height"],
    look: { width: 120, height: 40 },
  });
});

it("rejects cleared numeric artboard fields while allowing an explicit zero coordinate", () => {
  const original = structuredClone(layout);
  for (const property of ["x", "y", "width", "height"] as const) {
    for (const value of ["", "  "]) {
      expect(() =>
        applyArtboardDraft(layout, [[artboardField(id(2), property), value]]),
      ).toThrow("Enter a number");
    }
  }
  expect(layout).toEqual(original);
  expect(
    applyArtboardDraft(layout, [[artboardField(id(2), "x"), "0"]])[0].boards[0]
      .position,
  ).toEqual({ x: 0, y: 50 });
});

it("keeps at most 12 HTML Artboards live, always the active one, never far off-screen ones", () => {
  const boards = Array.from({ length: 20 }, (_, n) => ({
    id: `b${n}`,
    rect: { x: n * 300, y: 0, width: 280, height: 200 },
  }));
  const view = { x: 0, y: 0, scale: 1, width: 1000, height: 800 };
  const live = liveHtmlArtboards(boards, view);
  expect(live.size).toBeLessThanOrEqual(12);
  expect(live.has("b0")).toBe(true);
  expect(live.has("b19")).toBe(false);
  expect(liveHtmlArtboards(boards, view, "b19").has("b19")).toBe(true);
  expect(liveHtmlArtboards(boards, view, "b19").size).toBeLessThanOrEqual(12);
  expect(liveHtmlArtboards(boards, { ...view, x: -5000 }).has("b0")).toBe(
    false,
  );
});

it("fitting the camera to a far virtualized board brings it into the live set", () => {
  const boards = Array.from({ length: 20 }, (_, n) => ({
    id: `b${n}`,
    rect: { x: n * 300, y: 0, width: 280, height: 200 },
  }));
  const view = { x: 0, y: 0, scale: 1, width: 1000, height: 800 };
  expect(liveHtmlArtboards(boards, view).has("b19")).toBe(false);
  const node = { clientWidth: 1000, clientHeight: 800 } as HTMLElement;
  const camera = fitArtboards(node, [boards[19].rect]);
  const live = liveHtmlArtboards(boards, {
    ...camera,
    width: 1000,
    height: 800,
  });
  expect(live.has("b19")).toBe(true);
  expect([...live][0]).toBe("b19");
});
