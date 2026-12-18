import {
  DesignArtboardBackgroundSchema,
  DesignLabelSchema,
  type DesignLayout,
} from "@oa/shared";
import { artboardRects } from "../designGeometry";

export const ARTBOARD_FIELDS = {
  name: "Name",
  x: "X",
  y: "Y",
  width: "Width",
  height: "Height",
  background: "Background (transparent or hex)",
} as const;
export type ArtboardProperty = keyof typeof ARTBOARD_FIELDS;
export type ArtboardField = `artboard.${string}.${ArtboardProperty}`;

export const artboardField = (
  id: string,
  property: ArtboardProperty,
): ArtboardField => `artboard.${id}.${property}`;

export const isArtboardField = (field: string): field is ArtboardField =>
  field.startsWith("artboard.");

const numberField = (value: string | undefined, fallback: number): number => {
  if (value === undefined) return fallback;
  if (!value.trim() || !Number.isFinite(Number(value)))
    throw new Error("Enter a number for the Artboard field.");
  return Number(value);
};

export const partsOf = (field: ArtboardField) => {
  const [, id, property] = field.split(".");
  return { id, property: property as ArtboardProperty };
};

export function artboardFieldValue(layout: DesignLayout, field: ArtboardField) {
  const { id, property } = partsOf(field);
  for (const { boards } of layout) {
    const index = boards.findIndex((artboard) => artboard.id === id);
    if (index < 0) continue;
    if (property === "name") return boards[index].name;
    if (property === "background") return boards[index].background ?? "";
    return artboardRects(boards)[index][property];
  }
}

export function applyArtboardDraft(
  layout: DesignLayout,
  fields: [ArtboardField, string][],
): DesignLayout {
  const patches = new Map<string, Partial<Record<ArtboardProperty, string>>>();
  for (const [field, value] of fields) {
    const { id, property } = partsOf(field);
    patches.set(id, { ...patches.get(id), [property]: value });
  }
  return layout.map((page) => {
    const rects = artboardRects(page.boards);
    return {
      ...page,
      boards: page.boards.map((artboard, index) => {
        const patch = patches.get(artboard.id);
        if (!patch) return artboard;
        const rect = rects[index];
        return {
          ...artboard,
          name:
            patch.name === undefined
              ? artboard.name
              : DesignLabelSchema.parse(patch.name),
          ...(patch.background !== undefined && {
            background: DesignArtboardBackgroundSchema.parse(
              patch.background.trim(),
            ),
          }),
          ...(patch.x !== undefined || patch.y !== undefined
            ? {
                position: {
                  x: numberField(patch.x, rect.x),
                  y: numberField(patch.y, rect.y),
                },
              }
            : {}),
          ...(patch.width !== undefined || patch.height !== undefined
            ? {
                size: {
                  width: numberField(patch.width, rect.width),
                  height: numberField(patch.height, rect.height),
                },
              }
            : {}),
        };
      }),
    };
  });
}
