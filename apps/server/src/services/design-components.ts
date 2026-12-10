import {
  applyMeasuredSize,
  type DesignAppearance,
  type DesignComponentOp,
  type DesignComponents,
  type DesignInstance,
  type DesignLayout,
  DesignLayoutSchema,
  type DesignRawLayer,
  type DesignSource,
  designAppearanceField,
  designElementField,
  editMeasuredTree,
  projectDesignComponents,
  resolveDesignAppearance,
} from "@oa/shared";
import { ApiError } from "../http/errors.js";

type Native = NonNullable<DesignSource["native"]>;
type Field =
  | "layout"
  | "styles"
  | "components"
  | ReturnType<typeof designElementField>
  | ReturnType<typeof designAppearanceField>;
type Value = DesignLayout | DesignComponents | DesignAppearance | string | null;

function requireTarget(
  condition: unknown,
  target: string,
  message: string,
): asserts condition {
  if (!condition) throw new ApiError("bad_request", message, { target });
}

function descendants(
  layers: readonly DesignRawLayer[],
  roots: ReadonlySet<string>,
) {
  const ids = new Set(roots);
  for (const layer of layers) {
    if (layer.parentId && ids.has(layer.parentId)) ids.add(layer.id);
  }
  return ids;
}

function exactKeys(
  map: Record<string, unknown>,
  ids: readonly string[],
  target: string,
) {
  requireTarget(
    Object.keys(map).length === ids.length &&
      ids.every((id) => Object.hasOwn(map, id)),
    target,
    "Supply a mapping for exactly the required IDs.",
  );
}

export function componentDependencies(
  native: Native,
  op: DesignComponentOp,
): Field[] {
  if (op.kind === "editMeasuredGeometry") {
    const board = native.layout.value
      .flatMap(({ boards }) => boards)
      .find(({ id }) => id === op.boardId);
    if (!board) return [];
    const fields: Field[] = board.elements
      .filter(({ kind }) => kind !== "instance")
      .flatMap(({ id }) => [designElementField(id), designAppearanceField(id)]);
    const components = native.components?.value;
    const usesStyle = board.elements.some(({ id, kind }) =>
      kind === "instance"
        ? components?.definitions[
            components.instances[id]?.definitionId
          ]?.nodes.some(({ appearance }) => appearance?.style)
        : native.appearance?.[id]?.value?.style,
    );
    if (usesStyle) fields.push("styles");
    return fields;
  }
  if (op.kind === "updateDefinition" && op.measured) {
    const linked = native.components?.value;
    const layers = new Set(
      Object.entries(linked?.instances ?? {})
        .filter(([, instance]) => instance.definitionId === op.definitionId)
        .map(([id]) => id),
    );
    const fields = new Set<Field>(["layout"]);
    if (
      linked?.definitions[op.definitionId]?.nodes.some(
        ({ appearance }) => appearance?.style,
      )
    )
      fields.add("styles");
    for (const board of native.layout.value.flatMap(({ boards }) => boards)) {
      if (!board.elements.some(({ id }) => layers.has(id))) continue;
      for (const field of componentDependencies(native, {
        kind: "editMeasuredGeometry",
        boardId: board.id,
        componentsRevision: op.componentsRevision,
        layoutRevision: op.measured.layoutRevision,
        edit: op.measured.edit,
      }))
        fields.add(field);
    }
    return [...fields];
  }
  if (op.kind === "detachInstances") {
    const components = native.components?.value;
    const usesStyle = op.instanceIds.some((id) => {
      const instance = components?.instances[id];
      return (
        instance &&
        components?.definitions[instance.definitionId]?.nodes.some(
          ({ appearance }) => appearance?.style,
        )
      );
    });
    return usesStyle ? ["styles"] : [];
  }
  const fields = (ids: string[]) =>
    ids.flatMap((id) => [designElementField(id), designAppearanceField(id)]);
  if (op.kind === "removeInstances" && op.enclosure) {
    const { layerIds, boardIds, pageIds } = op.enclosure;
    const roots = new Set(layerIds);
    return fields(
      native.layout.value.flatMap((page) =>
        page.boards.flatMap((board) => {
          const enclosed = descendants(board.elements, roots);
          const whole =
            pageIds?.includes(page.id) || boardIds?.includes(board.id);
          return board.elements
            .filter(
              (layer) =>
                layer.kind !== "instance" && (whole || enclosed.has(layer.id)),
            )
            .map(({ id }) => id);
        }),
      ),
    );
  }
  if (op.kind !== "createFromSelection") return [];
  const board = native.layout.value
    .flatMap(({ boards }) => boards)
    .find(({ id }) => id === op.boardId);
  const layers = board?.elements ?? [];
  const subtree = descendants(layers, new Set([op.rootLayerId]));
  return fields(layers.filter(({ id }) => subtree.has(id)).map(({ id }) => id));
}

export function compileDesignComponent(native: Native, op: DesignComponentOp) {
  const original = native.components?.value;
  const components: DesignComponents = original
    ? structuredClone(original)
    : {
        schemaVersion: 1,
        definitions: {},
        instances: {},
      };
  const layout = structuredClone(native.layout.value);
  const boards = layout.flatMap(({ boards }) => boards);
  const writes = new Map<Field, Value>();
  const representationChanges = new Set<string>();
  const guards = new Set<Field>();
  const reserved = new Set(Object.keys(native.elements));
  const structure = new Set([
    ...layout.map(({ id }) => id),
    ...boards.map(({ id }) => id),
    ...boards.flatMap(({ elements }) => elements.map(({ id }) => id)),
  ]);

  function reserve(id: string) {
    requireTarget(
      !reserved.has(id) && !structure.has(id),
      id,
      "Use a fresh Design ID.",
    );
    reserved.add(id);
    writes.set(designElementField(id), null);
  }

  function getDefinition(id: string) {
    const definition = components.definitions[id];
    requireTarget(definition, id, "Definition does not exist.");
    return definition;
  }

  function getInstance(id: string) {
    const instance = components.instances[id];
    requireTarget(instance, id, "Instance does not exist.");
    return instance;
  }

  function getBoard(id: string) {
    const board = boards.find((board) => board.id === id);
    requireTarget(board, id, "Artboard does not exist.");
    return board;
  }

  function getMarker(id: string) {
    for (const board of boards) {
      const marker = board.elements.find(
        (layer) => layer.id === id && layer.kind === "instance",
      );
      if (marker) return marker;
    }
    throw new ApiError("bad_request", "Instance marker does not exist.", {
      target: id,
    });
  }

  function insert(
    instance: DesignInstance,
    placement: DesignRawLayer["placement"],
  ) {
    if (op.kind !== "insertInstance" && op.kind !== "duplicateInstance") return;
    const definition = getDefinition(instance.definitionId);
    const rootId = definition.nodes[0].id;
    exactKeys(
      instance.layerIds,
      definition.nodes.map(({ id }) => id),
      instance.definitionId,
    );
    for (const id of Object.values(instance.layerIds)) reserve(id);
    const id = instance.layerIds[rootId];
    const board = getBoard(op.boardId);
    const parentIndex = op.parentId
      ? board.elements.findIndex(
          (layer) => layer.id === op.parentId && layer.kind === "container",
        )
      : -1;
    requireTarget(
      !op.parentId || parentIndex >= 0,
      id,
      "The destination parent must be an ordinary container.",
    );
    const slot = op.beforeId
      ? board.elements.findIndex(
          (layer) => layer.id === op.beforeId && layer.parentId === op.parentId,
        )
      : board.elements.length;
    requireTarget(
      slot > parentIndex,
      id,
      "The insertion slot must be a sibling in this parent.",
    );
    board.elements.splice(slot, 0, {
      id,
      kind: "instance",
      ...(op.parentId && { parentId: op.parentId }),
      ...(placement && { placement }),
    });
    components.instances[id] = instance;
  }

  switch (op.kind) {
    case "createFromSelection": {
      const board = getBoard(op.boardId);
      const root = board.elements.find(({ id }) => id === op.rootLayerId);
      requireTarget(
        root?.kind === "container",
        op.rootLayerId,
        "Select an ordinary container to create a component.",
      );
      const subtree = descendants(board.elements, new Set([root.id]));
      exactKeys(op.nodeIdsByLayerId, [...subtree], root.id);
      reserve(op.definitionId);
      const nodes = board.elements
        .filter(({ id }) => subtree.has(id))
        .map((layer) => {
          requireTarget(
            layer.kind !== "instance",
            layer.id,
            "Components cannot contain linked instances.",
          );
          const { id, parentId, placement, ...ordinary } = layer;
          const nodeId = op.nodeIdsByLayerId[id];
          reserve(nodeId);
          const label = native.elements[id]?.value;
          requireTarget(label, id, "An authored layer needs a label.");
          const appearance = native.appearance?.[id]?.value ?? undefined;
          writes.set(designElementField(id), null);
          if (appearance) writes.set(designAppearanceField(id), null);
          else guards.add(designAppearanceField(id));
          representationChanges.add(id);
          return {
            ...ordinary,
            id: nodeId,
            label,
            ...(appearance && { appearance }),
            ...(id !== root.id &&
              parentId && { parentId: op.nodeIdsByLayerId[parentId] }),
            ...(id !== root.id && placement && { placement }),
          };
        });
      components.definitions[op.definitionId] = { name: op.name, nodes };
      components.instances[root.id] = {
        definitionId: op.definitionId,
        layerIds: Object.fromEntries(
          [...subtree].map((id) => [op.nodeIdsByLayerId[id], id]),
        ),
        overrides: {},
      };
      board.elements = board.elements.flatMap((layer) => {
        if (layer.id === root.id)
          return [
            {
              id: root.id,
              kind: "instance" as const,
              ...(root.parentId && { parentId: root.parentId }),
              ...(root.placement && { placement: root.placement }),
            },
          ];
        return subtree.has(layer.id) ? [] : [layer];
      });
      break;
    }
    case "insertInstance":
      insert(
        {
          definitionId: op.definitionId,
          layerIds: op.layerIds,
          overrides: {},
          rootSize: op.rootSize,
        },
        op.placement,
      );
      break;
    case "duplicateInstance": {
      const prior = getInstance(op.instanceId);
      const marker = getMarker(op.instanceId);
      const source = boards.find(({ elements }) =>
        elements.some(({ id }) => id === marker.id),
      );
      requireTarget(
        !marker.placement ||
          op.placement !== undefined ||
          (source?.id === op.boardId && marker.parentId === op.parentId),
        marker.id,
        "Specify destination-local coordinates for a Free copy in another parent.",
      );
      insert(
        { ...structuredClone(prior), layerIds: op.layerIds },
        op.placement === undefined
          ? marker.placement
          : (op.placement ?? undefined),
      );
      break;
    }
    case "editMeasuredGeometry": {
      const board = getBoard(op.boardId);
      const { edit } = op;
      const measuredRoots = descendants(board.elements, new Set(edit.rootIds));
      for (const layer of board.elements) {
        if (!measuredRoots.has(layer.id)) continue;
        if (layer.kind === "instance") {
          guards.add("components");
          const instance = original?.instances[layer.id];
          if (
            instance &&
            original?.definitions[instance.definitionId]?.nodes.some(
              ({ appearance }) => appearance?.style,
            )
          )
            guards.add("styles");
          continue;
        }
        const local = native.appearance?.[layer.id]?.value;
        const look = resolveDesignAppearance(local, native.styles?.value);
        if (local?.style) guards.add("styles");
        if (
          ["heading", "text", "button", "input"].includes(layer.kind) &&
          (look?.width === undefined ||
            look?.height === undefined ||
            look?.widthMode === "hug" ||
            look?.heightMode === "hug")
        )
          guards.add(designElementField(layer.id));
        if (layer.placement || layer.kind === "container")
          guards.add(designAppearanceField(layer.id));
      }
      if (
        edit.kind === "ungroup" &&
        native.appearance?.[edit.wrapperId]?.value?.style
      )
        guards.add("styles");
      const layers = attemptMeasured(board.id, () =>
        editMeasuredTree(board.elements, edit, (wrapper, parentId) => ({
          id: wrapper.id,
          kind: "container",
          parentId,
          placement: wrapper.placement,
        })),
      );
      if (edit.kind === "group") {
        reserve(edit.wrapper.id);
        writes.set(designElementField(edit.wrapper.id), edit.wrapper.label);
        writes.set(
          designAppearanceField(edit.wrapper.id),
          edit.wrapper.appearance,
        );
      } else if (edit.kind === "ungroup") {
        writes.set(designElementField(edit.wrapperId), null);
        if (native.appearance?.[edit.wrapperId]?.value)
          writes.set(designAppearanceField(edit.wrapperId), null);
      }
      for (const layer of layers) {
        const patch = edit.patches[layer.id];
        if (!patch || (patch.width === undefined && patch.height === undefined))
          continue;
        if (layer.kind === "instance") {
          const instance = getInstance(layer.id);
          instance.rootSize = {
            ...instance.rootSize,
            ...(patch.width !== undefined && {
              width: { mode: "fixed", px: patch.width },
            }),
            ...(patch.height !== undefined && {
              height: { mode: "fixed", px: patch.height },
            }),
          };
        } else {
          const original = native.appearance?.[layer.id]?.value ?? undefined;
          const next = applyMeasuredSize(original, patch);
          if (canonicalDesignJson(next) !== canonicalDesignJson(original))
            writes.set(designAppearanceField(layer.id), next ?? null);
        }
      }
      board.elements = layers;
      break;
    }
    case "updateDefinition": {
      const definition = getDefinition(op.definitionId);
      if (op.measured) {
        if (definition.nodes.some(({ appearance }) => appearance?.style))
          guards.add("styles");
        const edit = op.measured.edit;
        const nodes = attemptMeasured(op.definitionId, () =>
          editMeasuredTree(
            definition.nodes,
            edit,
            (wrapper, parentId) => ({
              id: wrapper.id,
              kind: "container",
              parentId,
              placement: wrapper.placement,
              label: wrapper.label,
              appearance: wrapper.appearance,
            }),
            definition.nodes[0].id,
          ),
        ).map((node) => {
          const patch = edit.patches[node.id];
          return patch
            ? { ...node, appearance: applyMeasuredSize(node.appearance, patch) }
            : node;
        });
        requireTarget(
          canonicalDesignJson(nodes) === canonicalDesignJson(op.nodes) &&
            op.name === definition.name,
          op.definitionId,
          "Measured Edit Main may change only the declared geometry.",
        );
      }
      const previous = new Set(definition.nodes.map(({ id }) => id));
      const next = new Set(op.nodes.map(({ id }) => id));
      const added = [...next].filter((id) => !previous.has(id));
      const removed = [...previous].filter((id) => !next.has(id));
      requireTarget(
        op.nodes[0].id === definition.nodes[0].id,
        op.definitionId,
        "The definition root must stay in place.",
      );
      const linked = Object.entries(components.instances).filter(
        ([, instance]) => instance.definitionId === op.definitionId,
      );
      exactKeys(
        op.addedLayerIdsByInstance,
        added.length ? linked.map(([id]) => id) : [],
        op.definitionId,
      );
      for (const id of added) reserve(id);
      for (const [id, instance] of linked) {
        const additions = op.addedLayerIdsByInstance[id] ?? {};
        exactKeys(additions, added, id);
        for (const layerId of Object.values(additions)) reserve(layerId);
        Object.assign(instance.layerIds, additions);
        for (const node of removed) {
          delete instance.layerIds[node];
          delete instance.overrides[node];
        }
      }
      components.definitions[op.definitionId] = {
        name: op.name,
        nodes: op.nodes,
      };
      break;
    }
    case "duplicateDefinition": {
      const definition = getDefinition(op.definitionId);
      exactKeys(
        op.nodeIdsByNodeId,
        definition.nodes.map(({ id }) => id),
        op.definitionId,
      );
      reserve(op.newDefinitionId);
      components.definitions[op.newDefinitionId] = {
        name: op.name,
        nodes: definition.nodes.map(({ id, parentId, ...node }) => {
          const fresh = op.nodeIdsByNodeId[id];
          reserve(fresh);
          return {
            ...node,
            id: fresh,
            ...(parentId && { parentId: op.nodeIdsByNodeId[parentId] }),
          };
        }),
      };
      break;
    }
    case "setOverride": {
      const instance = getInstance(op.instanceId);
      requireTarget(
        Object.hasOwn(instance.layerIds, op.nodeId),
        op.nodeId,
        "The override target is not a current definition member.",
      );
      const previous = instance.overrides[op.nodeId];
      if (
        op.values.label === undefined &&
        !Object.keys(op.values.appearance ?? {}).length
      )
        break;
      instance.overrides[op.nodeId] = {
        ...previous,
        ...op.values,
        ...(op.values.appearance && {
          appearance: { ...previous?.appearance, ...op.values.appearance },
        }),
      };
      break;
    }
    case "resetOverrides": {
      const instance = getInstance(op.instanceId);
      if (op.scope.kind === "instance") {
        instance.overrides = {};
        break;
      }
      const { nodeId, keys } = op.scope;
      requireTarget(
        Object.hasOwn(instance.layerIds, nodeId),
        nodeId,
        "The override target is not a current definition member.",
      );
      const override = instance.overrides[nodeId];
      if (override && keys) {
        for (const key of keys) {
          if (key === "label") delete override.label;
          else if (override.appearance) delete override.appearance[key];
        }
        if (override.appearance && !Object.keys(override.appearance).length)
          delete override.appearance;
        if (Object.keys(override).length) break;
      }
      delete instance.overrides[nodeId];
      break;
    }
    case "setInstanceGeometry": {
      const instance = getInstance(op.instanceId);
      const marker = getMarker(op.instanceId);
      if (op.placement === null) delete marker.placement;
      else if (op.placement) marker.placement = op.placement;
      if (op.rootSize) {
        const size = { ...instance.rootSize };
        for (const axis of ["width", "height"] as const) {
          const patch = op.rootSize[axis];
          if (patch === null) delete size[axis];
          else if (patch) size[axis] = patch;
        }
        if (Object.keys(size).length) instance.rootSize = size;
        else delete instance.rootSize;
      }
      break;
    }
    case "detachInstances": {
      const instances = new Set(op.instanceIds);
      for (const id of instances) getInstance(id);
      const projected = projectDesignComponents(native);
      for (const board of boards) {
        const replacements = new Map<string, DesignRawLayer[]>();
        for (const node of projected.board(board.id)) {
          const id = node.lineage?.instanceId;
          if (!id || !instances.has(id)) continue;
          const nodes = replacements.get(id) ?? [];
          nodes.push(node.layer);
          replacements.set(id, nodes);
          writes.set(designElementField(node.layer.id), node.label);
          if (node.appearance)
            writes.set(designAppearanceField(node.layer.id), node.appearance);
          else guards.add(designAppearanceField(node.layer.id));
          representationChanges.add(node.layer.id);
        }
        board.elements = board.elements.flatMap(
          (layer) => replacements.get(layer.id) ?? [layer],
        );
      }
      for (const id of instances) delete components.instances[id];
      for (const dependency of componentDependencies(native, op))
        guards.add(dependency);
      break;
    }
    case "removeInstances": {
      const instances = new Set(op.instanceIds);
      for (const id of instances) getInstance(id);
      const removedPages = new Set(op.enclosure?.pageIds);
      const removedBoards = new Set(op.enclosure?.boardIds);
      const roots = new Set(op.enclosure?.layerIds);
      for (const id of removedPages) {
        const page = layout.find((page) => page.id === id);
        requireTarget(page, id, "Page does not exist.");
        for (const board of page.boards) removedBoards.add(board.id);
      }
      for (const id of removedBoards) getBoard(id);
      for (const id of roots) {
        requireTarget(
          boards.some(({ elements }) =>
            elements.some(
              (layer) => layer.id === id && layer.kind === "container",
            ),
          ),
          id,
          "An enclosure root must be an ordinary container.",
        );
      }
      for (const board of boards) {
        const enclosed = descendants(board.elements, roots);
        board.elements = board.elements.flatMap((layer) => {
          if (
            removedBoards.has(board.id) ||
            enclosed.has(layer.id) ||
            instances.has(layer.id)
          ) {
            if (layer.kind === "instance") {
              requireTarget(
                instances.has(layer.id),
                layer.id,
                "Include every enclosed instance ID when removing an enclosure.",
              );
            } else {
              writes.set(designElementField(layer.id), null);
              if (native.appearance?.[layer.id]?.value)
                writes.set(designAppearanceField(layer.id), null);
            }
            return [];
          }
          if (
            layer.kind === "button" &&
            layer.targetBoardId &&
            removedBoards.has(layer.targetBoardId)
          ) {
            const { targetBoardId: _, ...unlinked } = layer;
            return [unlinked];
          }
          return [layer];
        });
      }
      for (let i = layout.length - 1; i >= 0; i--) {
        if (removedPages.has(layout[i].id)) layout.splice(i, 1);
        else
          layout[i].boards = layout[i].boards.filter(
            ({ id }) => !removedBoards.has(id),
          );
      }
      for (const id of instances) delete components.instances[id];
      break;
    }
    case "deleteDefinition": {
      getDefinition(op.definitionId);
      const linked = layout.flatMap(({ id: pageId, boards }) =>
        boards.flatMap(({ id: boardId, elements }) =>
          elements.flatMap(({ id }) =>
            components.instances[id]?.definitionId === op.definitionId
              ? [{ id, boardId, pageId }]
              : [],
          ),
        ),
      );
      if (linked.length)
        throw new ApiError(
          "bad_request",
          "Detach or remove all linked instances before deleting the definition.",
          {
            definitionId: op.definitionId,
            instanceCount: linked.length,
            instances: linked,
          },
        );
      delete components.definitions[op.definitionId];
      break;
    }
  }

  const componentsChanged =
    canonicalDesignJson(components) !== canonicalDesignJson(original);
  const layoutChanged =
    canonicalDesignJson(layout) !== canonicalDesignJson(native.layout.value);
  if (componentsChanged) writes.set("components", components);
  if (layoutChanged && op.kind === "editMeasuredGeometry") {
    const active = boards.reduce(
      (count, board) => count + board.elements.length,
      0,
    );
    const parsed = DesignLayoutSchema.safeParse(layout);
    if (!parsed.success)
      throw new ApiError(
        "bad_request",
        active > 96
          ? "Grouping would exceed the 96 active layer limit."
          : (parsed.error.issues[0]?.message ?? "Invalid measured layout."),
        { target: op.boardId, active, limit: 96 },
      );
  }
  if (layoutChanged || (op.kind === "setInstanceGeometry" && componentsChanged))
    writes.set("layout", layout);
  return { writes, representationChanges, guards };
}

function attemptMeasured<T>(target: string, run: () => T) {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new ApiError("bad_request", error.message, { target });
  }
}

export function canonicalDesignJson(value: unknown) {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(
      Object.entries(item).sort(([first], [second]) =>
        first.localeCompare(second),
      ),
    );
  });
}
