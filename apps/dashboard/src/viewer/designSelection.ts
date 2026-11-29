import { type DesignSource, projectDesignComponents } from "@oa/shared";

export type DesignSelection = {
  page?: string;
  artboard?: string;
  /** Primary layer ID. Single-layer callers can set this without selectedIds. */
  element?: string;
  selectedIds?: readonly string[];
  focus?: boolean;
  replaceImage?: string;
};

export function liveDesignSelection(
  selection: DesignSelection,
  native?: DesignSource["native"],
): DesignSelection {
  if (!native) return selection;
  const ids =
    selection.selectedIds ?? (selection.element ? [selection.element] : []);
  if (!ids.some((id) => native.elements[id]?.value === null)) return selection;
  const projection = projectDesignComponents(native);
  const selectedIds = ids.filter(
    (id) =>
      native.elements[id]?.value !== null || projection.layer(id) !== undefined,
  );
  if (selectedIds.length === ids.length) return selection;
  const element =
    selection.element && selectedIds.includes(selection.element)
      ? selection.element
      : selectedIds.at(-1);
  return {
    ...selection,
    element,
    selectedIds,
    focus: false,
    replaceImage: undefined,
  };
}
