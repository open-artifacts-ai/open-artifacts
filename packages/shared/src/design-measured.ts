import type {
  DesignAppearance,
  DesignMeasuredEdit,
  DesignMeasuredPatch,
  DesignRawLayer,
} from "./design.js";

export function applyMeasuredSize(
  appearance: DesignAppearance | undefined,
  patch: DesignMeasuredPatch,
): DesignAppearance | undefined {
  if (patch.width === undefined && patch.height === undefined)
    return appearance;
  return {
    ...appearance,
    ...(patch.width !== undefined && {
      width: patch.width,
      widthMode: "fixed",
    }),
    ...(patch.height !== undefined && {
      height: patch.height,
      heightMode: "fixed",
    }),
  };
}

type Group = Extract<DesignMeasuredEdit, { kind: "group" }>;

function siblingPaintOrder<T extends DesignRawLayer>(siblings: readonly T[]) {
  return [
    ...siblings.filter((layer) => !layer.placement),
    ...siblings.filter((layer) => layer.placement),
  ];
}

export function editMeasuredTree<T extends DesignRawLayer>(
  layers: readonly T[],
  edit: DesignMeasuredEdit,
  makeWrapper: (wrapper: Group["wrapper"], parentId: string | undefined) => T,
  scopeRoot?: string,
): T[] {
  const byId = new Map(layers.map((layer) => [layer.id, layer]));
  const roots = new Set(edit.rootIds);
  if (
    roots.size !== edit.rootIds.length ||
    Object.keys(edit.patches).length !== roots.size ||
    [...roots].some(
      (id) =>
        !byId.has(id) || !Object.hasOwn(edit.patches, id) || id === scopeRoot,
    )
  )
    throw new Error("Specify exactly one patch per distinct editable root.");

  const ancestry = (id: string) => {
    const path: string[] = [];
    let current = byId.get(id)?.parentId;
    while (current) {
      path.push(current);
      current = byId.get(current)?.parentId;
    }
    return path;
  };
  if ([...roots].some((id) => ancestry(id).some((parent) => roots.has(parent))))
    throw new Error("Select independent roots.");

  const patch = (layer: T, parentId: string | undefined) => {
    const placement = edit.patches[layer.id].placement;
    if (
      parentId !== layer.parentId &&
      layer.placement &&
      placement === undefined
    )
      throw new Error("Free layers require destination-local placement.");
    return {
      ...layer,
      parentId,
      placement:
        placement === undefined ? layer.placement : (placement ?? undefined),
    };
  };

  if (edit.kind === "align")
    return layers.map((layer) =>
      roots.has(layer.id) ? patch(layer, layer.parentId) : layer,
    );

  const children = new Map<string | undefined, T[]>();
  for (const layer of layers) {
    const siblings = children.get(layer.parentId) ?? [];
    siblings.push(layer);
    children.set(layer.parentId, siblings);
  }
  if (edit.kind === "ungroup") {
    const wrapper = byId.get(edit.wrapperId);
    if (wrapper?.kind !== "container" || wrapper.id === scopeRoot)
      throw new Error("Select an ordinary container to ungroup.");
    const members = children.get(wrapper.id) ?? [];
    if (
      members.length !== roots.size ||
      members.some(({ id }) => !roots.has(id))
    )
      throw new Error(
        "Ungroup requires exactly the container's direct children.",
      );
    const siblings = children.get(wrapper.parentId) ?? [];
    const expanded = members.map((member) => patch(member, wrapper.parentId));
    const expandedById = new Map(expanded.map((member) => [member.id, member]));
    const previousPaintOrder = siblingPaintOrder(members).map(
      ({ id }) => expandedById.get(id) as T,
    );
    const finalPaintOrder = siblingPaintOrder(previousPaintOrder);
    if (
      finalPaintOrder.some(
        (layer, index) => layer !== previousPaintOrder[index],
      )
    )
      throw new Error(
        "Ungroup cannot preserve the member paint order with these placement modes.",
      );
    const flow = previousPaintOrder.filter((layer) => !layer.placement);
    const free = previousPaintOrder.filter((layer) => layer.placement);
    const ordered = expanded.map(
      (member) => (member.placement ? free : flow).shift() as T,
    );
    children.set(
      wrapper.parentId,
      siblings.flatMap((layer) =>
        layer.id === wrapper.id ? ordered : [layer],
      ),
    );
  } else {
    const first = edit.rootIds[0];
    const parentId = ancestry(first).find((id) =>
      edit.rootIds.every((root) => ancestry(root).includes(id)),
    );
    const paths = edit.rootIds.map((id) => [id, ...ancestry(id)]);
    const branches = new Set(
      paths.map(
        (path) => path[parentId ? path.indexOf(parentId) - 1 : path.length - 1],
      ),
    );
    const wrapper = makeWrapper(edit.wrapper, parentId);
    if (byId.has(wrapper.id)) throw new Error("Use a fresh wrapper ID.");
    const siblings = children.get(parentId) ?? [];
    const firstBranch = siblings.find(({ id }) => branches.has(id))?.id;
    for (const [key, entries] of children)
      children.set(
        key,
        entries.filter(({ id }) => !roots.has(id)),
      );
    children.set(
      parentId,
      siblings.flatMap((layer) => [
        ...(layer.id === firstBranch ? [wrapper] : []),
        ...(roots.has(layer.id) ? [] : [layer]),
      ]),
    );
    const paintOrder = (parent?: string): T[] =>
      siblingPaintOrder(
        layers.filter((layer) => layer.parentId === parent),
      ).flatMap((layer) => [layer, ...paintOrder(layer.id)]);
    children.set(
      wrapper.id,
      paintOrder()
        .filter(({ id }) => roots.has(id))
        .map((layer) => patch(layer, wrapper.id)),
    );
  }

  const flatten = (parent?: string): T[] =>
    (children.get(parent) ?? []).flatMap((layer) => [
      layer,
      ...flatten(layer.id),
    ]);
  return flatten();
}
