import type { DesignLayout } from "@oa/shared";
import { expect, it } from "vitest";
import { layerDelta } from "../src/viewer/designGeometry";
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
