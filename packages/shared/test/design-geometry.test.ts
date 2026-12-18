import { describe, expect, it } from "vitest";
import {
  DesignLayerPlacementSchema,
  DesignLayoutSchema,
  designElementStyles,
  designFreeSizingIssue,
  resolveDesignAppearance,
} from "../src/design.js";

const position = { mode: "free", x: -100_000, y: 100_000 } as const;

describe("layer placement", () => {
  it("accepts bounded signed integers and rejects noncanonical shapes", () => {
    expect(DesignLayerPlacementSchema.parse(position)).toEqual(position);
    for (const x of [-100_001, 100_001, -0.5, "0", undefined, NaN, Infinity])
      expect(
        DesignLayerPlacementSchema.safeParse({ ...position, x }).success,
      ).toBe(false);
    expect(
      DesignLayerPlacementSchema.safeParse({ ...position, mode: "flow" })
        .success,
    ).toBe(false);
    expect(
      DesignLayerPlacementSchema.safeParse({ ...position, width: 24 }).success,
    ).toBe(false);
  });

  it("preserves Flow omission and validates topology for Free children", () => {
    const id = () => crypto.randomUUID();
    const container = { id: id(), kind: "container" };
    const badge = {
      id: id(),
      kind: "text",
      parentId: container.id,
      placement: position,
    };
    const board = {
      id: id(),
      name: "Board",
      device: "mobile",
      elements: [container, badge],
    };
    const page = { id: id(), name: "Page", boards: [board] };
    expect(DesignLayoutSchema.parse([page])).toEqual([page]);
    expect(
      DesignLayoutSchema.safeParse([
        { ...page, boards: [{ ...board, elements: [badge, container] }] },
      ]).success,
    ).toBe(false);
    expect(
      DesignLayoutSchema.safeParse([
        {
          ...page,
          boards: [
            {
              ...board,
              elements: [container, { ...badge, parentId: badge.id }],
            },
          ],
        },
      ]).success,
    ).toBe(false);
  });

  it("resolves local sizing over styles and positions the model shell without flex growth", () => {
    const styles = {
      badge: { widthMode: "fill" as const, heightMode: "fixed" as const },
    };
    expect(
      designFreeSizingIssue(
        resolveDesignAppearance({ style: "badge" }, styles),
      ),
    ).toEqual({ axis: "width", reason: "design_free_fill" });
    expect(
      designFreeSizingIssue(
        resolveDesignAppearance({ style: "badge", widthMode: "hug" }, styles),
      ),
    ).toEqual({ axis: "height", reason: "design_free_fixed_size" });
    const look = {
      widthMode: "hug" as const,
      heightMode: "fixed" as const,
      height: 24,
    };
    expect(designFreeSizingIssue(look)).toBeUndefined();
    const css = designElementStyles("container", look, "row", position);
    expect(css).toMatchObject({
      position: "absolute",
      left: "-100000px",
      top: "100000px",
      width: "max-content",
      height: "24px",
      minHeight: "0px",
    });
    expect(css).not.toHaveProperty("flexGrow");
    expect(designElementStyles("container", look, "row")).not.toHaveProperty(
      "position",
    );
  });
});
