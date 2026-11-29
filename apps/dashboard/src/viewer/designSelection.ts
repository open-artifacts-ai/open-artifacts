import type { DesignSource } from "@oa/shared";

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
  elements?: NonNullable<DesignSource["native"]>["elements"],
): DesignSelection {
  if (!elements) return selection;
  const ids =
    selection.selectedIds ?? (selection.element ? [selection.element] : []);
  if (!ids.some((id) => elements[id]?.value === null)) return selection;
  const selectedIds = ids.filter((id) => elements[id]?.value !== null);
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
