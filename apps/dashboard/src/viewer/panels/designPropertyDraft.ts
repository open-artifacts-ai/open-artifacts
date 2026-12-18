import {
  DESIGN_FIELDS,
  type DesignAppearance,
  DesignAppearanceSchema,
  type DesignField,
  type DesignFieldApply,
  DesignLabelSchema,
  type DesignLayerPlacement,
  DesignLayerPlacementSchema,
  DesignLayoutSchema,
  type DesignSnapshotSchema,
  DesignStylesSchema,
  designAppearanceField,
  type designElementField,
  designFreeSizingIssue,
  resolveDesignAppearance,
} from "@oa/shared";
import type { z } from "zod";
import type { DesignIntent, DesignTarget } from "../useDesignCommit";
import type { ImageSelection } from "./DesignImageInput";
import {
  type ArtboardField,
  applyArtboardDraft,
  artboardFieldValue,
  isArtboardField,
  partsOf,
} from "./designArtboardFields";

export type Snapshot = z.infer<typeof DesignSnapshotSchema>;
const sizingModes = [
  ["fixed", "Fixed"],
  ["fill", "Fill available space"],
  ["hug", "Hug contents"],
] as const;
export const appearanceControls = {
  widthMode: { label: "Width sizing", options: sizingModes },
  heightMode: { label: "Height sizing", options: sizingModes },
  width: { label: "Width (px)", range: [1, 4096] },
  height: { label: "Height (px)", range: [1, 4096] },
  gap: { label: "Gap (px)", range: [0, 256] },
  padding: { label: "Padding (px)", range: [0, 256] },
  radius: { label: "Corner radius (px)", range: [0, 256] },
  fontSize: { label: "Text size (px)", range: [8, 160] },
  fill: { label: "Fill (hex)" },
  color: { label: "Text color (hex)" },
  direction: {
    label: "Layout direction",
    options: [
      ["column", "Vertical"],
      ["row", "Horizontal"],
    ],
  },
  style: { label: "Shared style" },
  wrap: {
    label: "Wrap layers",
    options: [
      ["true", "Wrap"],
      ["false", "Keep in one line"],
    ],
  },
  image: { label: "Upload image", file: true },
  align: {
    label: "Cross-axis alignment",
    options: [
      ["start", "Start"],
      ["center", "Center"],
      ["end", "End"],
      ["stretch", "Stretch"],
    ],
  },
  justify: {
    label: "Main-axis alignment",
    options: [
      ["start", "Start"],
      ["center", "Center"],
      ["end", "End"],
      ["space-between", "Space between"],
    ],
  },
  asset: {
    label: "Image asset",
    options: [
      ["sun", "Sun"],
      ["moon", "Moon"],
    ],
  },
} as const;
export type AppearanceKey = keyof typeof appearanceControls;
type AppearanceInput = `appearance.${string}.${AppearanceKey}`;
export const isAppearance = (field: string): field is AppearanceInput =>
  field.startsWith("appearance.");
export const appearanceParts = (field: AppearanceInput) => {
  const [, id, key] = field.split(".");
  return { id, key: key as AppearanceKey };
};
export const appearanceInput = (
  id: string,
  key: AppearanceKey,
): AppearanceInput => `appearance.${id}.${key}`;
export const styleKeys = [
  "fill",
  "color",
  "fontSize",
  "radius",
  "widthMode",
  "width",
  "heightMode",
  "height",
  "direction",
  "wrap",
  "align",
  "justify",
  "gap",
  "padding",
] as const;
type StyleKey = (typeof styleKeys)[number];
type StyleField = `styles.${string}.${StyleKey}`;
export const styleField = (name: string, key: StyleKey): StyleField =>
  `styles.${name}.${key}`;
export const isStyleField = (field: string): field is StyleField =>
  field.startsWith("styles.");
export const styleParts = (field: StyleField) => {
  const [, name, key] = field.split(".");
  return { name, key: key as StyleKey };
};
const appearanceValue = (key: AppearanceKey, text: string) =>
  key === "wrap"
    ? text === "true"
    : "range" in appearanceControls[key]
      ? Number(text)
      : text;
type PrototypeField = `prototype.${string}`;
export const prototypeField = (id: string): PrototypeField => `prototype.${id}`;
export const isPrototypeField = (field: string): field is PrototypeField =>
  field.startsWith("prototype.");
export const prototypeLayerId = (field: PrototypeField) =>
  field.slice("prototype.".length);
type PositionKey = "mode" | "x" | "y";
type PositionField = `position.${string}.${PositionKey}`;
export const positionInput = (id: string, key: PositionKey): PositionField =>
  `position.${id}.${key}`;
export const positionLayerId = (field: PositionField) => field.split(".")[1];
export const isPosition = (field: string): field is PositionField =>
  field.startsWith("position.");
const positionParts = (field: PositionField) => {
  const [, id, key] = field.split(".");
  return { id, key: key as PositionKey };
};

export type EditableField =
  | DesignField
  | ReturnType<typeof designElementField>
  | ArtboardField
  | AppearanceInput
  | StyleField
  | PrototypeField
  | PositionField;
export type Draft = Partial<Record<EditableField, string>>;
export type DesignEditorState = {
  base?: Snapshot;
  draft: Draft;
  uploads?: Record<string, string>;
  imageFiles?: Readonly<Record<string, File>>;
  imageSelections?: Partial<Record<EditableField, ImageSelection>>;
  imageError?: { field: EditableField; message: string; retryable?: boolean };
  request?: { key: string; intent: DesignIntent };
  busy?: boolean;
  error?: string;
  conflict?: boolean;
  removedTarget?: boolean;
  acceptedGeometry?: {
    version: number;
    command: ReturnType<typeof buildPropertyCommand>;
  };
};
export const elementPrefix = "element.";
const elementIdOf = (field: EditableField) => field.slice(elementPrefix.length);
export const isElement = (
  field: EditableField,
): field is ReturnType<typeof designElementField> =>
  field.startsWith(elementPrefix);
export const fieldOf = (snapshot: Snapshot, field: EditableField) => {
  if (isPosition(field)) {
    const { id, key } = positionParts(field);
    const layout = snapshot.native?.layout;
    const layer = layout?.value
      .flatMap(({ boards }) => boards)
      .flatMap(({ elements }) => elements)
      .find((layer) => layer.id === id);
    if (layout && layer)
      return {
        value:
          key === "mode"
            ? (layer.placement?.mode ?? "flow")
            : (layer.placement?.[key] ?? ""),
        revision: layout.revision,
      };
    return;
  }
  if (isPrototypeField(field)) {
    const layout = snapshot.native?.layout;
    const button = layout?.value
      .flatMap(({ boards }) => boards)
      .flatMap(({ elements }) => elements)
      .find(
        ({ id, kind }) => id === prototypeLayerId(field) && kind === "button",
      );
    return button?.kind === "button" && layout
      ? { value: button.targetBoardId ?? "", revision: layout.revision }
      : undefined;
  }
  if (isStyleField(field)) {
    const { name, key } = styleParts(field);
    const styles = snapshot.native?.styles;
    return {
      value: String(styles?.value?.[name]?.[key] ?? ""),
      revision: styles?.revision ?? null,
    };
  }
  if (isArtboardField(field)) {
    const layout = snapshot.native?.layout;
    if (layout)
      return {
        value: artboardFieldValue(layout.value, field),
        revision: layout.revision,
      };
  } else if (isAppearance(field)) {
    const { id, key } = appearanceParts(field);
    if (snapshot.native?.elements[id]?.value == null) return;
    const appearance = snapshot.native?.appearance?.[id];
    return {
      value:
        key === "wrap"
          ? String(appearance?.value?.wrap ?? "")
          : (appearance?.value?.[key] ?? ""),
      revision: appearance?.revision ?? null,
    };
  } else if (isElement(field)) {
    return snapshot.native?.elements[elementIdOf(field)];
  } else {
    return snapshot.fields[field];
  }
};

export function draftTarget(base: Snapshot, draft: Draft): DesignTarget {
  const ids = new Set<string>();
  const boards = new Set<string>();
  for (const field of Object.keys(draft) as EditableField[]) {
    if (isPosition(field)) ids.add(positionParts(field).id);
    if (isAppearance(field)) ids.add(appearanceParts(field).id);
    if (isElement(field)) ids.add(elementIdOf(field));
    if (isPrototypeField(field)) ids.add(prototypeLayerId(field));
    if (isArtboardField(field)) boards.add(partsOf(field).id);
  }
  const pages = new Set<string>();
  for (const page of base.native?.layout.value ?? []) {
    for (const board of page.boards) {
      if (
        boards.has(board.id) ||
        board.elements.some(({ id }) => ids.has(id))
      ) {
        pages.add(page.id);
        boards.add(board.id);
      }
    }
  }
  return {
    page: pages.size === 1 ? pages.values().next().value : undefined,
    artboard: boards.size === 1 ? boards.values().next().value : undefined,
    ids: [...ids],
  };
}

// Advance only across our own immediately following layer creation. Skipping
// any intervening version could bypass the server's full-restore guard.
export function propertyDraftBase(
  snapshot: Snapshot,
  state: DesignEditorState,
  createdVersion?: number,
) {
  const { base, draft, request } = state;
  if (!base) return snapshot;
  if (
    request ||
    createdVersion !== snapshot.version ||
    snapshot.version !== base.version + 1
  )
    return base;
  return (Object.keys(draft) as EditableField[]).every((field) => {
    const original = fieldOf(base, field);
    const next = fieldOf(snapshot, field);
    return (
      original?.value != null &&
      next?.value != null &&
      original.revision === next.revision
    );
  })
    ? snapshot
    : base;
}

export function updatePropertyDraft(
  base: Snapshot,
  previous: DesignEditorState,
  field: EditableField,
  value: string,
  uploadId?: string,
  retainUnchanged = false,
) {
  const draft: Draft = { ...previous.draft, [field]: value };
  const draftBase = previous.base ?? base;
  if (!retainUnchanged && value === String(fieldOf(draftBase, field)?.value))
    delete draft[field];
  const hasDraft = Object.keys(draft).length > 0;
  return {
    ...previous,
    ...(!hasDraft ? { error: undefined, conflict: false } : {}),
    base: hasDraft ? draftBase : undefined,
    uploads: uploadId
      ? { ...previous.uploads, [value]: uploadId }
      : previous.uploads,
    draft,
    request:
      previous.draft[field] === draft[field] ? previous.request : undefined,
  };
}

export const batchAppearanceKeys = ["fill", "radius"] as const;
export type BatchAppearanceKey = (typeof batchAppearanceKeys)[number];

export function readBatchAppearance(
  base: Snapshot,
  draft: Draft,
  ids: readonly string[],
  key: BatchAppearanceKey,
) {
  const values = ids.map((id) => {
    const appearance = base.native?.appearance?.[id]?.value;
    return (
      draft[appearanceInput(id, key)] ??
      String(
        resolveDesignAppearance(appearance, base.native?.styles?.value)?.[
          key
        ] ?? "",
      )
    );
  });
  const value = values[0] ?? "";
  return { mixed: values.some((item) => item !== value), value };
}

export function updateBatchAppearance(
  base: Snapshot,
  previous: DesignEditorState,
  ids: readonly string[],
  key: BatchAppearanceKey,
  value: string,
) {
  const original = previous.base ?? base;
  const fields = ids.map((id) => appearanceInput(id, key));
  const changed = fields.some(
    (field) => value !== String(fieldOf(original, field)?.value ?? ""),
  );
  // Include matching layers in the same guarded write when any layer changes.
  return fields.reduce(
    (next, field) =>
      updatePropertyDraft(base, next, field, value, undefined, changed),
    previous,
  );
}

export function buildPropertyCommand(
  base: Snapshot,
  state: DesignEditorState,
  definitionDraft = false,
) {
  const changes: DesignFieldApply["changes"] = [];
  const artboardChanges: [ArtboardField, string][] = [];
  const positionIds = new Set<string>();
  const prototypeChanges = new Map<string, string>();
  const appearances = new Map<string, Partial<DesignAppearance>>();
  const styles = { ...base.native?.styles?.value };
  let stylesChanged = false;
  for (const [name, text] of Object.entries(state.draft)) {
    if (text === undefined) continue;
    const field = name as EditableField;
    const original = fieldOf(base, field);
    if (original?.value == null)
      throw new Error("The selected item is missing");
    if (isPosition(field)) {
      positionIds.add(positionParts(field).id);
      continue;
    }
    if (isPrototypeField(field)) {
      prototypeChanges.set(prototypeLayerId(field), text);
      continue;
    }
    if (isArtboardField(field)) {
      artboardChanges.push([field, text]);
      continue;
    }
    if (isStyleField(field)) {
      const { name, key } = styleParts(field);
      const style = {
        ...(Object.hasOwn(styles, name) ? styles[name] : undefined),
      };
      if (text === "") delete style[key];
      else Object.assign(style, { [key]: appearanceValue(key, text) });
      styles[name] = style;
      stylesChanged = true;
      continue;
    }
    if (isAppearance(field)) {
      const { id, key } = appearanceParts(field);
      const next = appearances.get(id) ?? {
        ...base.native?.appearance?.[id]?.value,
      };
      if (text === "") delete next[key];
      else
        Object.assign(next, {
          [key]: appearanceValue(key, text),
        });
      appearances.set(id, next);
      continue;
    }
    const value =
      typeof original.value === "number" && text !== "" ? Number(text) : text;
    changes.push({
      field,
      revision: original.revision,
      value: (isElement(field)
        ? DesignLabelSchema
        : DESIGN_FIELDS[field]
      ).parse(value),
    });
  }
  const placements = new Map<string, DesignLayerPlacement | undefined>();
  for (const id of positionIds) {
    const read = (key: PositionKey) => {
      const field = positionInput(id, key);
      return state.draft[field] ?? String(fieldOf(base, field)?.value ?? "");
    };
    if (read("mode") === "flow") {
      placements.set(id, undefined);
      continue;
    }
    const coordinate = (axis: "x" | "y") => {
      const value = read(axis);
      return /^[+-]?\d+$/.test(value) ? Number(value) : NaN;
    };
    const result = DesignLayerPlacementSchema.safeParse({
      mode: "free",
      x: coordinate("x"),
      y: coordinate("y"),
    });
    if (!result.success)
      throw new Error(
        "Enter whole numbers between −100,000 and 100,000 for X and Y.",
      );
    const x = fieldOf(base, positionInput(id, "x"))?.value;
    const y = fieldOf(base, positionInput(id, "y"))?.value;
    if (result.data.x !== x || result.data.y !== y)
      placements.set(id, result.data);
  }
  let guardLayout = false;
  for (const { boards } of base.native?.layout.value ?? []) {
    for (const { elements } of boards) {
      for (const layer of elements) {
        const { id } = layer;
        const placement = placements.has(id)
          ? placements.get(id)
          : layer.placement;
        if (!placement) continue;
        if (
          ["width", "widthMode", "height", "heightMode"].some(
            (key) => appearanceInput(id, key as AppearanceKey) in state.draft,
          )
        )
          guardLayout = true;
        const issue = designFreeSizingIssue(
          resolveDesignAppearance(
            appearances.get(id) ?? base.native?.appearance?.[id]?.value,
            styles,
          ),
        );
        if (issue)
          throw new Error(
            issue.reason === "design_free_fill"
              ? `Free layers cannot use Fill for ${issue.axis}.`
              : `Enter a ${issue.axis} for Fixed sizing on the Free layer.`,
          );
      }
    }
  }
  if (stylesChanged)
    changes.push({
      field: "styles",
      revision: base.native?.styles?.revision ?? null,
      value: DesignStylesSchema.parse(styles),
    });
  for (const [id, value] of appearances) {
    changes.push({
      field: designAppearanceField(id),
      revision: base.native?.appearance?.[id]?.revision ?? null,
      value: DesignAppearanceSchema.parse(value),
    });
  }
  if (
    (artboardChanges.length ||
      prototypeChanges.size ||
      placements.size ||
      guardLayout) &&
    base.native
  ) {
    const layout = base.native.layout;
    const boards = applyArtboardDraft(layout.value, artboardChanges);
    const next =
      prototypeChanges.size || placements.size
        ? boards.map((page) => ({
            ...page,
            boards: page.boards.map((board) => ({
              ...board,
              elements: board.elements.map((element) => {
                const target = prototypeChanges.get(element.id);
                return {
                  ...element,
                  ...(element.kind !== "instance" &&
                    target !== undefined && {
                      targetBoardId: target || undefined,
                    }),
                  ...(placements.has(element.id) && {
                    placement: placements.get(element.id),
                  }),
                };
              }),
            })),
          }))
        : boards;
    changes.push({
      field: "layout",
      revision: layout.revision,
      // The local definition editor validates prototype targets against the
      // document’s real boards, outside its single draft Artboard.
      value: definitionDraft ? next : DesignLayoutSchema.parse(next),
    });
  }
  const uploads: Record<string, string> = {};
  for (const { value } of changes) {
    if (
      !value ||
      typeof value !== "object" ||
      !("image" in value) ||
      typeof value.image !== "string"
    )
      continue;
    const uploadId = state.uploads?.[value.image];
    if (uploadId) uploads[value.image] = uploadId;
  }
  return {
    baseVersion: base.version,
    changes,
    ...(Object.keys(uploads).length ? { uploads } : {}),
  };
}
