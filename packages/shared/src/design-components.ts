import type {
  DesignAppearance,
  DesignElementKind,
  DesignLayout,
} from "./design.js";
import {
  DESIGN_ELEMENT_HISTORY_LIMIT,
  DesignAppearanceSchema,
  DesignElementKindSchema,
  DesignLabelSchema,
  resolveDesignAppearance,
} from "./design.js";

// TODO(GEO): Bind this structural boundary and the Free sizing check to the
// shared placement type and effective geometry validator on the integrated base.
type Placement = { mode: "free"; x: number; y: number };
type Axis = "width" | "height";
type SizeAxis = { mode: "fixed"; px: number } | { mode: "hug" | "fill" };

type OrdinaryLayer =
  DesignLayout[number]["boards"][number]["elements"][number] & {
    placement?: Placement;
  };
type InstanceMarker = {
  id: string;
  kind: "instance";
  parentId?: string;
  placement?: Placement;
};
type RawLayer = OrdinaryLayer | InstanceMarker;
type DefinitionNode = OrdinaryLayer & {
  label: string;
  appearance?: DesignAppearance;
};
type InstanceAppearance = Pick<
  DesignAppearance,
  "fill" | "color" | "radius" | "fontSize"
>;
type Instance = {
  definitionId: string;
  layerIds: Readonly<Record<string, string>>;
  overrides: Readonly<
    Record<
      string,
      {
        label?: string;
        appearance?: InstanceAppearance;
      }
    >
  >;
  rootSize?: Partial<Record<Axis, SizeAxis>>;
};

type Field<T> = { readonly value: T };

export type DesignComponentSource = {
  layout: Field<
    readonly {
      id: string;
      boards: readonly { id: string; elements: readonly RawLayer[] }[];
    }[]
  >;
  elements: Readonly<Record<string, Field<string | null>>>;
  appearance?: Readonly<Record<string, Field<DesignAppearance | null>>>;
  styles?: Field<Parameters<typeof resolveDesignAppearance>[1]>;
  components?: Field<{
    schemaVersion: 1;
    definitions: Readonly<
      Record<string, { name: string; nodes: readonly DefinitionNode[] }>
    >;
    instances: Readonly<Record<string, Instance>>;
  } | null>;
};

type Lineage = {
  definitionId: string;
  instanceId: string;
  definitionNodeId: string;
};

export type EffectiveDesignNode = {
  boardId: string;
  layer: OrdinaryLayer;
  label: string;
  appearance?: Omit<DesignAppearance, "style">;
  lineage?: Lineage;
};

type Reason =
  | "design_component_invalid"
  | "design_component_expansion_limit"
  | "design_element_history_full"
  | "design_free_fill"
  | "design_free_fixed_size";

export class DesignComponentError extends Error {
  constructor(
    readonly reason: Reason,
    readonly target: string,
    message: string,
    readonly counts?: { used: number; limit: number; remaining: number },
    readonly axis?: Axis,
  ) {
    super(message);
    this.name = "DesignComponentError";
  }
}

function requireComponent(
  condition: unknown,
  target: string,
  message: string,
): asserts condition {
  if (!condition)
    throw new DesignComponentError("design_component_invalid", target, message);
}

function checkLimit(
  used: number,
  limit: number,
  target: string,
  reason: Reason,
) {
  if (used > limit) {
    throw new DesignComponentError(
      reason,
      target,
      `Use up to ${limit} ${target}.`,
      {
        used,
        limit,
        remaining: Math.max(0, limit - used),
      },
    );
  }
}

const axes = ["width", "height"] as const;
const overrideAppearanceSchema = DesignAppearanceSchema.pick({
  fill: true,
  color: true,
  radius: true,
  fontSize: true,
});

function validateTree(nodes: readonly RawLayer[], treeId: string) {
  const containers = new Set<string>();
  for (const node of nodes) {
    requireComponent(
      node.parentId === undefined || containers.has(node.parentId),
      node.id,
      `Parent must be an earlier container in ${treeId}.`,
    );
    if (node.kind === "container") containers.add(node.id);
  }
}

function validateOverrides(
  instance: Instance,
  members: ReadonlySet<string>,
  nodes: readonly DefinitionNode[],
) {
  for (const id of Object.keys(instance.overrides)) {
    requireComponent(
      members.has(id),
      id,
      "Override must target a live definition node.",
    );
  }
  for (const { id, kind } of nodes) {
    const override = Object.hasOwn(instance.overrides, id)
      ? instance.overrides[id]
      : undefined;
    if (!override) continue;
    requireComponent(
      Object.keys(override).every(
        (key) => key === "label" || key === "appearance",
      ) &&
        (override.label === undefined ||
          DesignLabelSchema.safeParse(override.label).success) &&
        (override.appearance === undefined ||
          overrideAppearanceSchema.safeParse(override.appearance).success),
      id,
      "Use a valid label and supported appearance override keys.",
    );
    const supportsText =
      kind === "heading" ||
      kind === "text" ||
      kind === "input" ||
      kind === "button";
    requireComponent(
      supportsText ||
        (override.appearance?.fontSize === undefined &&
          override.appearance?.color === undefined),
      id,
      "Font size and color require a text-bearing layer.",
    );
  }
  for (const axis of axes) {
    const size = instance.rootSize?.[axis];
    if (size?.mode === "fixed") {
      requireComponent(
        DesignAppearanceSchema.shape[axis].safeParse(size.px).success &&
          size.px !== undefined,
        instance.layerIds[nodes[0].id],
        `Fixed ${axis} requires a pixel size.`,
      );
    }
  }
}

function effectiveAppearance(
  appearance: DesignAppearance | null | undefined,
  styles: Parameters<typeof resolveDesignAppearance>[1],
  target: string,
  overrides?: InstanceAppearance,
  rootSize?: Instance["rootSize"],
): EffectiveDesignNode["appearance"] {
  requireComponent(
    !appearance?.style || (styles && Object.hasOwn(styles, appearance.style)),
    target,
    "Named style must exist in this Design.",
  );
  const resolved = resolveDesignAppearance(appearance, styles);
  if (!resolved && !overrides && !rootSize) return undefined;
  const effective = { ...resolved, ...overrides };
  delete effective.style;
  for (const axis of axes) {
    const size = rootSize?.[axis];
    if (!size) continue;
    effective[`${axis}Mode`] = size.mode;
    if (size.mode === "fixed") effective[axis] = size.px;
    else delete effective[axis];
  }
  return effective;
}

function validateFreeSizing(
  layer: OrdinaryLayer,
  appearance?: DesignAppearance,
) {
  if (!layer.placement) return;
  for (const axis of axes) {
    const mode = appearance?.[`${axis}Mode`];
    if (mode === "fill") {
      throw new DesignComponentError(
        "design_free_fill",
        layer.id,
        `Free ${axis} cannot use Fill.`,
        undefined,
        axis,
      );
    }
    if (mode === "fixed" && appearance?.[axis] === undefined) {
      throw new DesignComponentError(
        "design_free_fixed_size",
        layer.id,
        `Fixed ${axis} requires a pixel size.`,
        undefined,
        axis,
      );
    }
  }
}

type Identity =
  | { role: "page" | "board" | "definition" }
  | { role: "ordinary"; kind: DesignElementKind }
  | {
      role: "definitionNode" | "realized";
      kind: DesignElementKind;
      owner: string;
      member?: string;
    };

function indexDesignComponents(source: DesignComponentSource) {
  const components = source.components?.value;
  const definitions = new Map(Object.entries(components?.definitions ?? {}));
  const instances = new Map(Object.entries(components?.instances ?? {}));
  const boards = source.layout.value.flatMap((page) => page.boards);
  const identities = new Map<string, Identity>();
  const byBoard = new Map<string, EffectiveDesignNode[]>();
  const byId = new Map<string, EffectiveDesignNode>();

  function reserve(id: string, identity: Identity) {
    requireComponent(
      !identities.has(id),
      id,
      "Active Design ID is already in use.",
    );
    const entry = Object.hasOwn(source.elements, id)
      ? source.elements[id]
      : undefined;
    if (identity.role === "board" || identity.role === "page") {
      requireComponent(
        !entry,
        id,
        "Page or board ID conflicts with the element ledger.",
      );
    } else {
      requireComponent(
        entry &&
          (identity.role === "ordinary"
            ? typeof entry.value === "string"
            : entry.value === null),
        id,
        "Active ID requires the corresponding label state in the element ledger.",
      );
    }
    identities.set(id, identity);
  }

  function validateTarget(layer: OrdinaryLayer) {
    requireComponent(
      layer.targetBoardId === undefined ||
        (layer.kind === "button" &&
          identities.get(layer.targetBoardId)?.role === "board"),
      layer.id,
      "Only a button may link to an existing board.",
    );
  }

  function add(node: EffectiveDesignNode, output: EffectiveDesignNode[]) {
    validateFreeSizing(node.layer, node.appearance);
    output.push(node);
    byId.set(node.layer.id, node);
  }

  checkLimit(
    Object.keys(source.elements).length,
    DESIGN_ELEMENT_HISTORY_LIMIT,
    "historical IDs",
    "design_element_history_full",
  );
  checkLimit(
    source.layout.value.length,
    12,
    "pages",
    "design_component_expansion_limit",
  );
  checkLimit(boards.length, 12, "boards", "design_component_expansion_limit");
  const authoredCount = [...definitions.values()].reduce(
    (count, { nodes }) => count + nodes.length,
    definitions.size,
  );
  checkLimit(
    authoredCount,
    96,
    "definitions and definition nodes",
    "design_component_expansion_limit",
  );

  for (const page of source.layout.value) reserve(page.id, { role: "page" });
  for (const board of boards) reserve(board.id, { role: "board" });

  const definitionMembers = new Map<string, Set<string>>();
  for (const [id, { nodes }] of definitions) {
    reserve(id, { role: "definition" });
    requireComponent(
      nodes[0]?.kind === "container" &&
        nodes[0].parentId === undefined &&
        nodes[0].placement === undefined,
      id,
      "A definition requires one unplaced container root.",
    );
    const members = new Set<string>();
    for (const [index, node] of nodes.entries()) {
      requireComponent(
        DesignElementKindSchema.safeParse(node.kind).success,
        node.id,
        "Definitions contain only ordinary layers.",
      );
      requireComponent(
        index === 0 || node.parentId !== undefined,
        node.id,
        "Every definition child needs a local parent.",
      );
      reserve(node.id, { role: "definitionNode", owner: id, kind: node.kind });
      validateTarget(node);
      // Unused definitions must also be valid in Edit Main.
      validateFreeSizing(
        node,
        effectiveAppearance(node.appearance, source.styles?.value, node.id),
      );
      members.add(node.id);
    }
    validateTree(nodes, id);
    definitionMembers.set(id, members);
  }

  let realizedCount = 0;
  const markers = new Set<string>();
  for (const board of boards) {
    validateTree(board.elements, board.id);
    for (const layer of board.elements) {
      if (layer.kind !== "instance") {
        realizedCount++;
        reserve(layer.id, { role: "ordinary", kind: layer.kind });
        validateTarget(layer);
        continue;
      }
      const instance = instances.get(layer.id);
      requireComponent(
        !markers.has(layer.id) && instance,
        layer.id,
        "Each marker requires one distinct instance record.",
      );
      const definition = definitions.get(instance.definitionId);
      requireComponent(
        definition,
        layer.id,
        "Instance must reference a definition in this Design.",
      );
      realizedCount += definition.nodes.length;
      markers.add(layer.id);
    }
  }
  checkLimit(
    realizedCount,
    96,
    "realized board layers",
    "design_component_expansion_limit",
  );
  for (const id of instances.keys()) {
    requireComponent(
      markers.has(id),
      id,
      "Instance record has no board marker.",
    );
  }

  for (const board of boards) {
    const output: EffectiveDesignNode[] = [];
    byBoard.set(board.id, output);
    for (const raw of board.elements) {
      if (raw.kind !== "instance") {
        const label = source.elements[raw.id].value;
        requireComponent(
          label !== null,
          raw.id,
          "An ordinary layer requires a label.",
        );
        add(
          {
            boardId: board.id,
            layer: {
              ...raw,
              ...(raw.placement && { placement: { ...raw.placement } }),
            },
            label,
            appearance: effectiveAppearance(
              source.appearance?.[raw.id]?.value,
              source.styles?.value,
              raw.id,
            ),
          },
          output,
        );
        continue;
      }

      const instance = instances.get(raw.id);
      requireComponent(instance, raw.id, "Marker requires an instance record.");
      const definition = definitions.get(instance.definitionId);
      const members = definitionMembers.get(instance.definitionId);
      requireComponent(
        definition && members,
        raw.id,
        "Instance requires a validated definition.",
      );
      const { nodes } = definition;
      requireComponent(
        Object.keys(instance.layerIds).length === nodes.length &&
          nodes.every(
            ({ id }) =>
              Object.hasOwn(instance.layerIds, id) &&
              typeof instance.layerIds[id] === "string",
          ) &&
          instance.layerIds[nodes[0].id] === raw.id,
        raw.id,
        "Mapping must cover the live definition nodes exactly, with the root using the marker ID.",
      );
      validateOverrides(instance, members, nodes);
      for (const [index, node] of nodes.entries()) {
        const id = instance.layerIds[node.id];
        reserve(id, {
          role: "realized",
          owner: raw.id,
          member: node.id,
          kind: node.kind,
        });
        const root = index === 0;
        const parentId =
          node.parentId === undefined
            ? raw.parentId
            : instance.layerIds[node.parentId];
        const placement = root ? raw.placement : node.placement;
        const override = Object.hasOwn(instance.overrides, node.id)
          ? instance.overrides[node.id]
          : undefined;
        add(
          {
            boardId: board.id,
            layer: {
              id,
              kind: node.kind,
              ...(parentId !== undefined && { parentId }),
              ...(placement !== undefined && { placement: { ...placement } }),
              ...(node.targetBoardId !== undefined && {
                targetBoardId: node.targetBoardId,
              }),
            },
            label: override?.label ?? node.label,
            appearance: effectiveAppearance(
              node.appearance,
              source.styles?.value,
              node.id,
              override?.appearance,
              root ? instance.rootSize : undefined,
            ),
            lineage: {
              definitionId: instance.definitionId,
              instanceId: raw.id,
              definitionNodeId: node.id,
            },
          },
          output,
        );
      }
    }
  }

  for (const [id, { value }] of Object.entries(source.elements)) {
    requireComponent(
      value === null || identities.get(id)?.role === "ordinary",
      id,
      "Only an authored ordinary layer may own a non-null label state.",
    );
  }
  for (const [id, { value }] of Object.entries(source.appearance ?? {})) {
    requireComponent(
      Object.hasOwn(source.elements, id) &&
        (value === null || identities.get(id)?.role === "ordinary"),
      id,
      "Appearance requires a reserved ID and only ordinary layers may own non-null appearance.",
    );
  }

  return { byBoard, byId, identities };
}

/** Project a parsed native snapshot. The field schemas own scalar and strict object validation. */
export function projectDesignComponents(source: DesignComponentSource) {
  const { byBoard, byId } = indexDesignComponents(source);
  return {
    board: (id: string): readonly EffectiveDesignNode[] =>
      byBoard.get(id) ?? [],
    layer: (id: string): EffectiveDesignNode | undefined => byId.get(id),
  };
}

/** Validate authored identity changes. Trusted Undo/restore validates its assembled
 * snapshot via projection after retaining historical ledger keys.
 */
export function validateDesignComponentTransition(
  previous: DesignComponentSource,
  candidate: DesignComponentSource,
  representationChanges: ReadonlySet<string> = new Set(),
) {
  const before = indexDesignComponents(previous).identities;
  const after = indexDesignComponents(candidate).identities;
  for (const id of Object.keys(previous.elements)) {
    requireComponent(
      Object.hasOwn(candidate.elements, id),
      id,
      "Historical IDs must remain reserved.",
    );
  }
  for (const [id, next] of after) {
    const prior = before.get(id);
    if (!prior) {
      requireComponent(
        !Object.hasOwn(previous.elements, id),
        id,
        "A retired ID cannot be reused.",
      );
      continue;
    }
    if (prior.role !== next.role) {
      requireComponent(
        representationChanges.has(id) &&
          ((prior.role === "ordinary" && next.role === "realized") ||
            (prior.role === "realized" && next.role === "ordinary")) &&
          prior.kind === next.kind,
        id,
        "Only a compiled promotion or detach may change layer representation.",
      );
      continue;
    }
    requireComponent(
      !("kind" in prior && "kind" in next) || prior.kind === next.kind,
      id,
      "A live identity cannot change kind.",
    );
    requireComponent(
      !("owner" in prior && "owner" in next) ||
        (prior.owner === next.owner && prior.member === next.member),
      id,
      "A live identity cannot change its component mapping.",
    );
  }
  const priorDefinitions = previous.components?.value?.definitions ?? {};
  for (const [id, definition] of Object.entries(
    candidate.components?.value?.definitions ?? {},
  )) {
    if (!Object.hasOwn(priorDefinitions, id)) continue;
    requireComponent(
      priorDefinitions[id].nodes[0].id === definition.nodes[0].id,
      id,
      "A definition cannot replace its root.",
    );
  }
  const priorInstances = previous.components?.value?.instances ?? {};
  for (const [id, instance] of Object.entries(
    candidate.components?.value?.instances ?? {},
  )) {
    if (!Object.hasOwn(priorInstances, id)) continue;
    const prior = priorInstances[id];
    requireComponent(
      instance.definitionId === prior.definitionId,
      id,
      "An instance cannot change its linked definition.",
    );
    for (const [member, layerId] of Object.entries(instance.layerIds)) {
      requireComponent(
        !Object.hasOwn(prior.layerIds, member) ||
          prior.layerIds[member] === layerId,
        layerId,
        "An existing definition member cannot change its realized ID.",
      );
    }
  }
}
