import { expect, it } from "vitest";
import { anchorResponseSchema } from "../src/anchor.js";
import {
  DesignSnapshotResponseSchema,
  DesignSourceSchema,
} from "../src/design.js";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const field = <T>(value: T) => ({ value, revision: id(9) });
const source = () => ({
  renderer: "html-v1",
  fields: {
    "welcome.heading.title": field("Welcome"),
    "review.heading.title": field("Review"),
    "welcome.action.label": field("Open"),
    "review.action.label": field("Review"),
    "component.button.corner": field(8),
    "token.spacing": field(16),
    "asset.mark": field("sun"),
  },
  native: {
    layout: field([
      {
        id: id(1),
        name: "Page",
        boards: [
          {
            id: id(2),
            name: "Board",
            device: "mobile",
            elements: [{ id: id(3), kind: "text" }],
          },
        ],
      },
    ]),
    elements: { [id(3)]: field("Message") },
    appearance: { [id(3)]: field({ fill: "#123456" }) },
    styles: field(null),
    components: field(null),
  },
});

it("strips additive GET fields at every nested Design boundary, keeping strict source writes", () => {
  const original = source();
  const future = {
    ...original,
    futureTop: true,
    fields: {
      ...original.fields,
      "welcome.heading.title": {
        ...original.fields["welcome.heading.title"],
        futureRevision: true,
      },
    },
    native: {
      ...original.native,
      futureNative: true,
      layout: {
        ...original.native.layout,
        futureState: true,
        value: original.native.layout.value.map((page) => ({
          ...page,
          futurePage: true,
          boards: page.boards.map((board) => ({
            ...board,
            futureBoard: true,
            elements: board.elements.map((layer) => ({
              ...layer,
              futureLayer: true,
            })),
          })),
        })),
      },
      elements: {
        [id(3)]: { ...original.native.elements[id(3)], futureLabel: true },
      },
      appearance: {
        [id(3)]: {
          ...original.native.appearance[id(3)],
          value: {
            ...original.native.appearance[id(3)].value,
            futureAppearance: true,
          },
        },
      },
    },
  };
  expect(DesignSourceSchema.safeParse(future).success).toBe(false);
  expect(DesignSnapshotResponseSchema.parse({ ...future, version: 1 })).toEqual(
    {
      ...DesignSourceSchema.parse(original),
      version: 1,
    },
  );
});

it("still rejects invalid values and duplicate layout identities in GET responses", () => {
  const long = source();
  long.fields["welcome.heading.title"].value = "x".repeat(161);
  expect(
    DesignSnapshotResponseSchema.safeParse({ ...long, version: 1 }).success,
  ).toBe(false);
  const duplicate = source();
  duplicate.native.layout.value[0].boards[0].elements.push({
    id: id(3),
    kind: "text",
  });
  expect(
    DesignSnapshotResponseSchema.safeParse({ ...duplicate, version: 1 })
      .success,
  ).toBe(false);
});

it("preserves a Design text anchor's elementId while stripping future response fields", () => {
  const anchor = {
    kind: "text",
    version: 1,
    exact: "Message",
    prefix: "",
    suffix: "",
    elementId: id(3),
  };
  expect(anchorResponseSchema.parse({ ...anchor, futureAnchor: true })).toEqual(
    anchor,
  );
});
