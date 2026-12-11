import {
  type DesignComponentOp,
  DesignDefinitionNodeSchema,
  type DesignSource,
} from "@oa/shared";
import type { MeasuredPreview } from "./designMeasuredPreview";
import { designIntent } from "./useDesignCommit";

type MainBase = {
  native: NonNullable<DesignSource["native"]>;
  version: number;
};

export function designMainMeasuredIntent(
  base: MainBase,
  definitionId: string,
  preview: MeasuredPreview,
) {
  const definition = base.native.components?.value?.definitions[definitionId];
  if (!definition) throw new Error("This component has been removed.");
  const nodes = preview.board.elements.map((layer) =>
    DesignDefinitionNodeSchema.parse({
      ...layer,
      label: preview.native.elements[layer.id]?.value,
      appearance: preview.native.appearance?.[layer.id]?.value ?? undefined,
    }),
  );
  const previous = new Set(definition.nodes.map(({ id }) => id));
  const additions = nodes.filter(({ id }) => !previous.has(id));
  const addedLayerIdsByInstance = additions.length
    ? Object.fromEntries(
        Object.entries(base.native.components?.value?.instances ?? {})
          .filter(([, instance]) => instance.definitionId === definitionId)
          .map(([id]) => [
            id,
            Object.fromEntries(
              additions.map(({ id }) => [id, crypto.randomUUID()]),
            ),
          ]),
      )
    : {};
  const componentOp: DesignComponentOp = {
    kind: "updateDefinition",
    name: definition.name,
    definitionId,
    nodes,
    addedLayerIdsByInstance,
    componentsRevision: base.native.components?.revision ?? null,
    measured: {
      layoutRevision: base.native.layout.revision,
      edit: preview.edit,
    },
  };
  return designIntent({ baseVersion: base.version, componentOp }, "canvas", {
    operation: "measured-edit",
  });
}
