import { describe, expect, it } from "vitest";
import {
  DesignApplySchema,
  DesignApplyToolSchema,
  type DesignMeasuredEdit,
  type DesignRawLayer,
  editMeasuredTree,
} from "../src/index.js";

describe("measured edit", () => {
  it("keeps both transports exclusive and checks integer size patches", () => {
    const id = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    const command = {
      requestId,
      baseVersion: 2,
      componentOp: {
        kind: "editMeasuredGeometry",
        boardId: id,
        componentsRevision: null,
        layoutRevision: requestId,
        edit: {
          kind: "align",
          axis: "x",
          edge: "start",
          rootIds: [id],
          patches: { [id]: { width: 800 } },
        },
      },
    };
    expect(DesignApplySchema.safeParse(command).success).toBe(true);
    expect(DesignApplyToolSchema.safeParse({ ...command, id }).success).toBe(
      false,
    ); // artifact ID is not a layer UUID
    const changes = [{ field: "layout", revision: requestId, value: [] }];
    expect(DesignApplySchema.safeParse({ ...command, changes }).success).toBe(
      false,
    );
    expect(
      DesignApplyToolSchema.safeParse({
        ...command,
        id: "ah13X74dTQ3XDp9A",
        changes,
      }).success,
    ).toBe(false);
    command.componentOp.edit.patches[id].width = 1.25;
    expect(DesignApplySchema.safeParse(command).success).toBe(false);
  });

  it("preserves descendant IDs and requires explicit Free coordinates on reparent", () => {
    const layers: DesignRawLayer[] = [
      { id: "card", kind: "container" },
      { id: "child", kind: "text", parentId: "card" },
      {
        id: "linked",
        kind: "instance",
        placement: { mode: "free", x: 1, y: 2 },
      },
    ];
    const group: DesignMeasuredEdit = {
      kind: "group",
      rootIds: ["linked", "card"],
      wrapper: { id: "wrapper", label: "Group", appearance: {} },
      patches: { linked: {}, card: {} },
    };
    const make = () => ({ id: "wrapper", kind: "container" as const });
    expect(() => editMeasuredTree(layers, group, make)).toThrow(
      /destination-local/,
    );
    group.patches.linked.placement = { mode: "free", x: 0, y: 0 };
    expect(
      editMeasuredTree(layers, group, make).map(({ id, parentId }) => [
        id,
        parentId,
      ]),
    ).toEqual([
      ["wrapper", undefined],
      ["card", "wrapper"],
      ["child", "card"],
      ["linked", "wrapper"],
    ]);
  });
});
