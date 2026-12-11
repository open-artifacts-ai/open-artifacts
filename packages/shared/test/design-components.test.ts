import { describe, expect, it } from "vitest";
import type { DesignComponentSource } from "../src/design-components.js";
import {
  DesignComponentError,
  projectDesignComponents,
  validateDesignComponentTransition,
} from "../src/design-components.js";

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [
  desktopPage,
  mobilePage,
  desktop,
  mobile,
  column,
  before,
  after,
  card,
  root,
  details,
  title,
  action,
  desktopCard,
  desktopDetails,
  desktopTitle,
  desktopAction,
  mobileCard,
  mobileDetails,
  mobileTitle,
  mobileAction,
  freeCard,
  freeDetails,
  freeTitle,
  freeAction,
] = Array.from({ length: 24 }, (_, i) => uuid(i + 1));
const field = <T>(value: T) => ({ value, revision: uuid(9999) });

type Components = NonNullable<
  NonNullable<DesignComponentSource["components"]>["value"]
>;
type Node = Components["definitions"][string]["nodes"][number];
type Override = Components["instances"][string]["overrides"][string];

function portal() {
  const nodes: Node[] = [
    {
      id: root,
      kind: "container",
      label: "Service card",
      appearance: { style: "portal-card" },
    },
    { id: details, kind: "container", parentId: root, label: "Details" },
    { id: title, kind: "heading", parentId: details, label: "Service status" },
    {
      id: action,
      kind: "button",
      parentId: details,
      label: "Review",
      targetBoardId: mobile,
      placement: { mode: "free", x: -12, y: 42 },
      appearance: { width: 96, height: 32, radius: 6 },
    },
  ];
  const mapping = (ids: readonly string[]) =>
    Object.fromEntries(nodes.map(({ id }, index) => [id, ids[index]]));
  const realized = [
    [desktopCard, desktopDetails, desktopTitle, desktopAction],
    [mobileCard, mobileDetails, mobileTitle, mobileAction],
    [freeCard, freeDetails, freeTitle, freeAction],
  ];
  return {
    layout: field([
      {
        id: desktopPage,
        boards: [
          {
            id: desktop,
            elements: [
              { id: column, kind: "container" },
              { id: before, kind: "text", parentId: column },
              { id: desktopCard, kind: "instance", parentId: column },
              { id: after, kind: "text", parentId: column },
              {
                id: freeCard,
                kind: "instance",
                placement: { mode: "free", x: -20, y: 120 },
              },
            ],
          },
        ],
      },
      {
        id: mobilePage,
        boards: [
          { id: mobile, elements: [{ id: mobileCard, kind: "instance" }] },
        ],
      },
    ]),
    elements: {
      ...Object.fromEntries(
        [card, ...nodes.map(({ id }) => id), ...realized.flat()].map((id) => [
          id,
          field(null),
        ]),
      ),
      [column]: field("Services"),
      [before]: field("Before"),
      [after]: field("After"),
    },
    styles: field({
      "portal-card": {
        widthMode: "fill",
        width: 480,
        heightMode: "fixed",
        height: 180,
        radius: 16,
        fill: "#ffffff",
      },
    }),
    components: field({
      schemaVersion: 1,
      definitions: { [card]: { name: "Portal Card", nodes: [...nodes] } },
      instances: {
        [desktopCard]: {
          definitionId: card,
          layerIds: mapping(realized[0]),
          overrides: { [root]: { appearance: { radius: 0 } } } as Record<
            string,
            Override
          >,
        },
        [mobileCard]: {
          definitionId: card,
          layerIds: mapping(realized[1]),
          overrides: { [title]: { label: "Mobile status" } } as Record<
            string,
            Override
          >,
          rootSize: { width: { mode: "fixed", px: 280 } },
        },
        [freeCard]: {
          definitionId: card,
          layerIds: mapping(realized[2]),
          overrides: {} as Record<string, Override>,
          rootSize: {
            width: { mode: "fixed", px: 320 },
            height: { mode: "hug" },
          },
        },
      },
    }),
  } satisfies DesignComponentSource;
}

type Fixture = ReturnType<typeof portal>;
const ids = (
  projection: ReturnType<typeof projectDesignComponents>,
  board: string,
) => projection.board(board).map(({ layer }) => layer.id);

describe("linked Design projection", () => {
  it("replaces a marker in its sibling slot with mapped content on every board", () => {
    const source = portal();
    const snapshot = structuredClone(source);
    const result = projectDesignComponents(source);
    expect(ids(result, desktop)).toEqual([
      column,
      before,
      desktopCard,
      desktopDetails,
      desktopTitle,
      desktopAction,
      after,
      freeCard,
      freeDetails,
      freeTitle,
      freeAction,
    ]);
    expect(ids(result, mobile)).toEqual([
      mobileCard,
      mobileDetails,
      mobileTitle,
      mobileAction,
    ]);
    expect(result.layer(desktopCard)).toMatchObject({
      layer: { id: desktopCard, kind: "container", parentId: column },
      appearance: {
        widthMode: "fill",
        height: 180,
        radius: 0,
        fill: "#ffffff",
      },
      lineage: {
        definitionId: card,
        instanceId: desktopCard,
        definitionNodeId: root,
      },
    });
    expect(result.layer(mobileCard)?.appearance).toMatchObject({
      widthMode: "fixed",
      width: 280,
      height: 180,
      radius: 16,
    });
    expect(result.layer(freeCard)?.appearance).toEqual({
      widthMode: "fixed",
      width: 320,
      heightMode: "hug",
      radius: 16,
      fill: "#ffffff",
    });
    expect(result.layer(freeCard)?.layer.placement).toEqual({
      mode: "free",
      x: -20,
      y: 120,
    });
    expect(result.layer(mobileTitle)?.label).toBe("Mobile status");
    expect(result.layer(desktopTitle)?.label).toBe("Service status");
    expect(result.layer(freeAction)).toMatchObject({
      layer: {
        parentId: freeDetails,
        targetBoardId: mobile,
        placement: { mode: "free", x: -12, y: 42 },
      },
      lineage: {
        definitionId: card,
        instanceId: freeCard,
        definitionNodeId: action,
      },
    });
    expect(result.layer(card)).toBeUndefined();
    expect(result.layer(title)).toBeUndefined();
    expect(source).toEqual(snapshot);
  });

  it("clears inherited pixels for Fill and resets content and geometry independently", () => {
    const source = portal();
    const instances = source.components.value.instances;
    const reset: DesignComponentSource = {
      ...source,
      components: field({
        ...source.components.value,
        instances: {
          ...instances,
          [desktopCard]: { ...instances[desktopCard], overrides: {} },
          [mobileCard]: {
            ...instances[mobileCard],
            rootSize: { height: { mode: "fill" } },
          },
          [freeCard]: {
            ...instances[freeCard],
            rootSize: { width: { mode: "fixed", px: 320 } },
          },
        },
      }),
    };
    const result = projectDesignComponents(reset);
    expect(result.layer(desktopCard)?.appearance?.radius).toBe(16);
    expect(result.layer(mobileCard)?.appearance).toEqual({
      widthMode: "fill",
      width: 480,
      heightMode: "fill",
      radius: 16,
      fill: "#ffffff",
    });
    expect(result.layer(mobileTitle)?.label).toBe("Mobile status");
    expect(result.layer(freeCard)?.appearance?.height).toBe(180);
    const broken: DesignComponentSource = {
      ...reset,
      components: field({
        ...source.components.value,
        instances: {
          ...instances,
          [freeCard]: { ...instances[freeCard], rootSize: {} },
        },
      }),
    };
    expect(() => projectDesignComponents(broken)).toThrow(
      expect.objectContaining({
        reason: "design_free_fill",
        target: freeCard,
      }),
    );
  });

  it("follows definition order and local edges while retaining realized IDs", () => {
    const prior = portal();
    const next = portal();
    const definition = next.components.value.definitions[card];
    const [main, group, heading, button] = definition.nodes;
    definition.nodes = [main, { ...button, parentId: root }, group, heading];
    for (const instance of Object.values(next.components.value.instances)) {
      instance.layerIds = Object.fromEntries(
        Object.entries(instance.layerIds).reverse(),
      );
    }
    validateDesignComponentTransition(prior, next);
    const result = projectDesignComponents(next);
    expect(ids(result, mobile)).toEqual([
      mobileCard,
      mobileAction,
      mobileDetails,
      mobileTitle,
    ]);
    expect(result.layer(mobileAction)?.layer.parentId).toBe(mobileCard);
    const permuted = projectDesignComponents({
      ...next,
      components: field({
        ...next.components.value,
        instances: Object.fromEntries(
          Object.entries(next.components.value.instances).reverse(),
        ),
      }),
    });
    expect(permuted.board(desktop)).toEqual(result.board(desktop));

    definition.nodes.pop();
    for (const instance of Object.values(next.components.value.instances)) {
      delete instance.layerIds[title];
      delete instance.overrides[title];
    }
    validateDesignComponentTransition(prior, next);
    expect(projectDesignComponents(next).layer(mobileTitle)).toBeUndefined();
    expect(next.elements[mobileTitle].value).toBeNull();
    expect(() => validateDesignComponentTransition(next, prior)).toThrow(
      "A retired ID cannot be reused",
    );
  });

  it.each([
    ["fill", "design_free_fill"],
    ["fixed", "design_free_fixed_size"],
  ] as const)(
    "validates a Free child after a named style changes to %s",
    (widthMode, reason) => {
      const source = portal();
      const definition = source.components.value.definitions[card];
      definition.nodes[3] = {
        ...definition.nodes[3],
        appearance: { style: "action-style" },
      };
      const candidate: DesignComponentSource = {
        ...source,
        styles: field({
          ...source.styles.value,
          "action-style": { widthMode },
        }),
      };
      expect(() => projectDesignComponents(candidate)).toThrow(
        expect.objectContaining({
          reason,
          axis: "width",
          target: action,
        }),
      );
    },
  );

  it("preserves projected content and edges through an explicit detach", () => {
    const source = portal();
    const projected = projectDesignComponents(source);
    const nodes = projected.board(mobile);
    const instances = { ...source.components.value.instances };
    delete instances[mobileCard];
    const detached: DesignComponentSource = {
      ...source,
      components: field({ ...source.components.value, instances }),
      layout: field([
        source.layout.value[0],
        {
          id: mobilePage,
          boards: [{ id: mobile, elements: nodes.map(({ layer }) => layer) }],
        },
      ]),
      elements: {
        ...source.elements,
        ...Object.fromEntries(
          nodes.map(({ layer, label }) => [layer.id, field(label)]),
        ),
      },
      appearance: Object.fromEntries(
        nodes.map(({ layer, appearance }) => [
          layer.id,
          field(appearance ?? null),
        ]),
      ),
    };
    expect(() => validateDesignComponentTransition(source, detached)).toThrow(
      "compiled promotion or detach",
    );
    validateDesignComponentTransition(
      source,
      detached,
      new Set(nodes.map(({ layer }) => layer.id)),
    );
    expect(projectDesignComponents(detached).board(mobile)).toEqual(
      nodes.map(({ lineage: _lineage, ...node }) => node),
    );
  });

  it("accepts a legacy empty snapshot with retained history and prevents later reuse", () => {
    const legacy: DesignComponentSource = {
      layout: field([]),
      elements: { [desktopTitle]: field(null) },
    };
    expect(projectDesignComponents(legacy).board(desktop)).toEqual([]);
    expect(() => validateDesignComponentTransition(legacy, portal())).toThrow(
      "A retired ID cannot be reused",
    );
    expect(() =>
      validateDesignComponentTransition(legacy, { ...legacy, elements: {} }),
    ).toThrow("Historical IDs must remain reserved");
  });

  const invalidCases: [string, (source: Fixture) => unknown, string][] = [
    [
      "cyclic local edges",
      (s) => {
        const nodes = s.components.value.definitions[card].nodes;
        nodes[1] = { ...nodes[1], parentId: title };
      },
      "earlier container",
    ],
    [
      "dangling local edges",
      (s) => {
        const nodes = s.components.value.definitions[card].nodes;
        nodes[1] = { ...nodes[1], parentId: uuid(900) };
      },
      "earlier container",
    ],
    [
      "second root",
      (s) => {
        const nodes = s.components.value.definitions[card].nodes;
        nodes[1] = { id: details, kind: "container", label: "Stray" };
      },
      "local parent",
    ],
    [
      "nested marker",
      (s) => {
        const nodes = s.components.value.definitions[card].nodes;
        Object.assign(nodes[1], { kind: "instance" });
      },
      "ordinary layers",
    ],
    [
      "authored child of marker",
      (s) =>
        Object.assign(s.layout.value[0].boards[0].elements[3], {
          parentId: desktopCard,
        }),
      "earlier container",
    ],
    [
      "orphan record",
      (s) => s.layout.value[1].boards[0].elements.pop(),
      "no board marker",
    ],
    [
      "missing definition",
      (s) =>
        (s.components.value.instances[mobileCard].definitionId = uuid(555)),
      "reference a definition",
    ],
    [
      "partial mapping",
      (s) => delete s.components.value.instances[mobileCard].layerIds[title],
      "cover the live definition",
    ],
    [
      "incorrect root mapping",
      (s) =>
        (s.components.value.instances[mobileCard].layerIds[root] =
          mobileDetails),
      "root using the marker ID",
    ],
    [
      "mapping alias",
      (s) =>
        (s.components.value.instances[mobileCard].layerIds[title] =
          mobileDetails),
      "already in use",
    ],
    [
      "ordinary collision",
      (s) =>
        (s.components.value.instances[mobileCard].layerIds[title] = column),
      "already in use",
    ],
    [
      "definition collision",
      (s) => (s.components.value.instances[mobileCard].layerIds[title] = card),
      "already in use",
    ],
    [
      "board collision",
      (s) =>
        (s.components.value.instances[mobileCard].layerIds[title] = desktop),
      "already in use",
    ],
    [
      "cross-instance collision",
      (s) =>
        (s.components.value.instances[mobileCard].layerIds[title] =
          desktopTitle),
      "already in use",
    ],
    [
      "page ledger collision with an active label",
      (s) => (s.elements[desktopPage] = field("Active label")),
      "conflicts with the element ledger",
    ],
    [
      "missing reservation",
      (s) => delete s.elements[mobileTitle],
      "corresponding label state",
    ],
    [
      "label on projected layer",
      (s) => (s.elements[mobileTitle] = field("Invalid")),
      "corresponding label state",
    ],
    [
      "unknown override member",
      (s) =>
        (s.components.value.instances[mobileCard].overrides[uuid(804)] = {
          label: "Unknown",
        }),
      "live definition node",
    ],
    [
      "text-only override on container",
      (s) =>
        Object.assign(
          s.components.value.instances[desktopCard].overrides[root]
            .appearance ?? {},
          { fontSize: 20 },
        ),
      "text-bearing",
    ],
    [
      "geometry override",
      (s) =>
        Object.assign(
          s.components.value.instances[desktopCard].overrides[root]
            .appearance ?? {},
          { width: 200 },
        ),
      "supported appearance",
    ],
    [
      "dangling button target",
      (s) =>
        Object.assign(s.components.value.definitions[card].nodes[3], {
          targetBoardId: uuid(801),
        }),
      "existing board",
    ],
  ];
  it.each(invalidCases)("rejects %s", (_name, mutate, error) => {
    const source = portal();
    mutate(source);
    expect(() => projectDesignComponents(source)).toThrow(error);
  });

  it("validates the named style of an unused definition", () => {
    const source = portal();
    expect(() =>
      projectDesignComponents({
        ...source,
        layout: field([]),
        styles: field(null),
        components: field({ ...source.components.value, instances: {} }),
        elements: Object.fromEntries(
          Object.entries(source.elements).filter(
            ([, entry]) => entry.value === null,
          ),
        ),
      }),
    ).toThrow("Named style must exist");
  });

  it("rejects a kind change and remapped live definition member", () => {
    const prior = portal();
    const next = portal();
    const nodes = next.components.value.definitions[card].nodes;
    nodes[2] = { ...nodes[2], kind: "container", label: "Changed" };
    expect(() => validateDesignComponentTransition(prior, next)).toThrow(
      "cannot change kind",
    );
    const remapped = portal();
    const newId = uuid(902);
    remapped.elements[newId] = field(null);
    remapped.components.value.instances[mobileCard].layerIds[title] = newId;
    expect(() => validateDesignComponentTransition(prior, remapped)).toThrow(
      "cannot change its realized ID",
    );
  });

  it("rejects the first layer beyond the realized expansion cap", () => {
    const source = portal();
    const top = source.layout.value[0].boards[0];
    const layers = Array.from({ length: 82 }, (_, i) => ({
      id: uuid(i + 400),
      kind: "text" as const,
    }));
    for (const { id } of layers) source.elements[id] = field("Ordinary");
    const candidate = (count: number): DesignComponentSource => ({
      ...source,
      layout: field([
        {
          ...source.layout.value[0],
          boards: [
            { ...top, elements: [...top.elements, ...layers.slice(0, count)] },
          ],
        },
        source.layout.value[1],
      ]),
      elements: Object.fromEntries(
        Object.entries(source.elements).filter(
          ([id]) => !layers.slice(count).some((layer) => layer.id === id),
        ),
      ),
    });
    expect(projectDesignComponents(candidate(81)).board(desktop)).toHaveLength(
      92,
    );
    expect(() => projectDesignComponents(candidate(82))).toThrow(
      expect.objectContaining({
        reason: "design_component_expansion_limit",
        target: "realized board layers",
        counts: { used: 97, limit: 96, remaining: 0 },
      }),
    );
  });

  it("enforces authored and history caps independently of realized layers", () => {
    const shell = { layout: field([]), elements: {} };
    const unusedDefinitions = Object.fromEntries(
      Array.from({ length: 49 }, (_, i) => [
        uuid(100 + i),
        {
          name: "Unused",
          nodes: [
            { id: uuid(200 + i), kind: "container" as const, label: "Root" },
          ],
        },
      ]),
    );
    expect(() =>
      projectDesignComponents({
        ...shell,
        components: field({
          schemaVersion: 1,
          instances: {},
          definitions: unusedDefinitions,
        }),
      }),
    ).toThrow(
      expect.objectContaining({ target: "definitions and definition nodes" }),
    );
    const keys = Array.from({ length: 257 }, (_, i) => uuid(i + 400));
    const ledger = (count: number) =>
      Object.fromEntries(keys.slice(0, count).map((id) => [id, field(null)]));
    expect(
      projectDesignComponents({ ...shell, elements: ledger(256) }).board(
        desktop,
      ),
    ).toEqual([]);
    expect(() =>
      projectDesignComponents({ ...shell, elements: ledger(257) }),
    ).toThrow(DesignComponentError);
    expect(() =>
      projectDesignComponents({ ...shell, elements: ledger(257) }),
    ).toThrow(
      expect.objectContaining({
        reason: "design_element_history_full",
        counts: { used: 257, limit: 256, remaining: 0 },
      }),
    );
  });
});
