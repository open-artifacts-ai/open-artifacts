import type { DesignComponents, DesignDefinitionNode } from "@oa/shared";

type Definition = DesignComponents["definitions"][string];

export function sameMainValue(left: unknown, right: unknown): boolean {
  const ordered = (value: unknown) =>
    JSON.stringify(value, (_, item: unknown) =>
      item && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(
            Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
          )
        : item,
    );
  return ordered(left) === ordered(right);
}

export function rebaseDesignMain(
  base: Definition,
  draft: Definition,
  current: Definition,
): { value: Definition } | { conflicts: string[] } {
  const conflicts = new Set<string>();
  const merge = <T>(before: T, local: T, remote: T, field: string): T => {
    if (sameMainValue(local, before)) return remote;
    if (!sameMainValue(remote, before) && !sameMainValue(remote, local))
      conflicts.add(field);
    return local;
  };
  const topology = ({ nodes }: Definition) =>
    nodes.map(({ id, kind, parentId }) => ({ id, kind, parentId }));
  const ordered = merge(
    topology(base),
    topology(draft),
    topology(current),
    "layer structure or order",
  );
  const baseById = new Map(base.nodes.map((node) => [node.id, node]));
  const draftById = new Map(draft.nodes.map((node) => [node.id, node]));
  const currentById = new Map(current.nodes.map((node) => [node.id, node]));
  for (const { id, label } of base.nodes) {
    const before = baseById.get(id);
    const local = draftById.get(id);
    const remote = currentById.get(id);
    if (
      (!local || !remote) &&
      (local || remote) &&
      !sameMainValue(local ?? remote, before)
    )
      conflicts.add(`${label} removal`);
  }
  const nodes = ordered.map((structure): DesignDefinitionNode => {
    const { id } = structure;
    const before = baseById.get(id);
    const local = draftById.get(id);
    const remote = currentById.get(id);
    if (!before || !local || !remote) {
      if (local && remote && !sameMainValue(local, remote))
        conflicts.add(`${remote.label} addition`);
      const node = local ?? remote;
      if (!node) throw new Error("The ordered Main layer has no source.");
      return node;
    }
    const fields = new Set([
      ...Object.keys(before.appearance ?? {}),
      ...Object.keys(local.appearance ?? {}),
      ...Object.keys(remote.appearance ?? {}),
    ] as (keyof NonNullable<DesignDefinitionNode["appearance"]>)[]);
    const appearance = Object.fromEntries(
      Array.from(fields, (field) => [
        field,
        merge(
          before.appearance?.[field],
          local.appearance?.[field],
          remote.appearance?.[field],
          `${remote.label} · ${field}`,
        ),
      ]).filter(([, value]) => value !== undefined),
    );
    const placement = merge(
      before.placement,
      local.placement,
      remote.placement,
      `${remote.label} · position`,
    );
    const targetBoardId = merge(
      before.targetBoardId,
      local.targetBoardId,
      remote.targetBoardId,
      `${remote.label} · prototype target`,
    );
    return {
      ...structure,
      label: merge(
        before.label,
        local.label,
        remote.label,
        `${remote.label} · label`,
      ),
      ...(placement && { placement }),
      ...(targetBoardId && { targetBoardId }),
      ...(Object.keys(appearance).length > 0 && { appearance }),
    };
  });
  const name = merge(base.name, draft.name, current.name, "component name");
  return conflicts.size
    ? { conflicts: [...conflicts] }
    : { value: { name, nodes } };
}
