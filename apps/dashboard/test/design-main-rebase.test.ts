import type { DesignComponents } from "@oa/shared";
import { expect, test } from "vitest";
import { rebaseDesignMain } from "../src/viewer/designMainRebase";

type Definition = DesignComponents["definitions"][string];

const base: Definition = {
  name: "Portal card",
  nodes: [
    {
      id: "root",
      kind: "container",
      label: "Card",
      appearance: { padding: 14 },
    },
    { id: "copy", kind: "text", parentId: "root", label: "Description" },
    { id: "cta", kind: "button", parentId: "root", label: "Continue" },
  ],
};

test("rebases the draft's field edits onto the current stable node order", () => {
  const draft = structuredClone(base);
  draft.nodes[0].appearance = { padding: 0 };
  const current = structuredClone(base);
  current.nodes[0].appearance = { padding: 14, fill: "#edf0ff" };
  current.nodes[2].label = "Open catalog";
  [current.nodes[1], current.nodes[2]] = [current.nodes[2], current.nodes[1]];

  const result = rebaseDesignMain(base, draft, current);
  expect(result).toEqual({
    value: {
      ...current,
      nodes: [
        { ...current.nodes[0], appearance: { padding: 0, fill: "#edf0ff" } },
        ...current.nodes.slice(1),
      ],
    },
  });
});

test("keeps competing structure edits for review", () => {
  const draft = structuredClone(base);
  draft.nodes.splice(1, 1);
  const current = structuredClone(base);
  [current.nodes[1], current.nodes[2]] = [current.nodes[2], current.nodes[1]];

  expect(rebaseDesignMain(base, draft, current)).toEqual({
    conflicts: ["layer structure or order"],
  });
});

test("reports both a removed edited layer and a conflicting appearance field", () => {
  const draft = structuredClone(base);
  draft.nodes[0].appearance = { padding: 31 };
  draft.nodes[1].label = "Local description";
  const current = structuredClone(base);
  current.nodes[0].appearance = { padding: 37 };
  current.nodes.splice(1, 1);

  expect(rebaseDesignMain(base, draft, current)).toEqual({
    conflicts: ["Description removal", "Card · padding"],
  });
});
