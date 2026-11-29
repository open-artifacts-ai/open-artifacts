import {
  DESIGN_ARTBOARD_MAX_SIZE,
  DESIGN_ARTBOARD_MIN_SIZE,
  DESIGN_FIELDS,
  DESIGN_POSITION_LIMIT,
  type DesignAppearance,
  DesignAppearanceSchema,
  type DesignApplySchema,
  DesignCommitSchema,
  type DesignField,
  DesignLabelSchema,
  DesignLayoutSchema,
  DesignSnapshotSchema,
  DesignStylesSchema,
  designAppearanceField,
  designElementField,
  designPath,
} from "@oa/shared";
import { Button, Input, Skeleton } from "@oa/ui/shadcn";
import {
  type Dispatch,
  type SetStateAction,
  useId,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { ApiClientError, api } from "../../api/client";
import { AppLink } from "../../library/AppLink";
import { useDesignSnapshot } from "../DesignCanvas";
import { DesignImageInput, type ImageSelection } from "./DesignImageInput";
import {
  ARTBOARD_FIELDS,
  type ArtboardField,
  type ArtboardProperty,
  applyArtboardDraft,
  artboardField,
  artboardFieldValue,
  isArtboardField,
  partsOf,
} from "./designArtboardFields";

type Snapshot = z.infer<typeof DesignSnapshotSchema>;
const sizingModes = [
  ["fixed", "Fixed"],
  ["fill", "Fill available space"],
  ["hug", "Hug contents"],
] as const;
const appearanceControls = {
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
type AppearanceKey = keyof typeof appearanceControls;
type AppearanceInput = `appearance.${string}.${AppearanceKey}`;
const isAppearance = (field: string): field is AppearanceInput =>
  field.startsWith("appearance.");
const appearanceParts = (field: AppearanceInput) => {
  const [, id, key] = field.split(".");
  return { id, key: key as AppearanceKey };
};
const appearanceInput = (id: string, key: AppearanceKey): AppearanceInput =>
  `appearance.${id}.${key}`;
const styleKeys = [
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
const styleField = (name: string, key: StyleKey): StyleField =>
  `styles.${name}.${key}`;
const isStyleField = (field: string): field is StyleField =>
  field.startsWith("styles.");
const styleParts = (field: StyleField) => {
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
const prototypeField = (id: string): PrototypeField => `prototype.${id}`;
const isPrototypeField = (field: string): field is PrototypeField =>
  field.startsWith("prototype.");
const prototypeLayerId = (field: PrototypeField) =>
  field.slice("prototype.".length);
type EditableField =
  | DesignField
  | ReturnType<typeof designElementField>
  | ArtboardField
  | AppearanceInput
  | StyleField
  | PrototypeField;
type Draft = Partial<Record<EditableField, string>>;
export type DesignEditorState = {
  base?: Snapshot;
  draft: Draft;
  uploads?: Record<string, string>;
  imageSelections?: Partial<Record<EditableField, ImageSelection>>;
  imageError?: { field: EditableField; message: string; retryable?: boolean };
  request?: { key: string; id: string };
  busy?: boolean;
  error?: string;
  conflict?: boolean;
  saved?: { version: number; url: string; undoable: boolean };
};
const fieldGroups = [
  [
    "Welcome board",
    [
      ["welcome.heading.title", "Title"],
      ["welcome.action.label", "Button label"],
    ],
  ],
  [
    "Review board",
    [
      ["review.heading.title", "Title"],
      ["review.action.label", "Button label"],
    ],
  ],
  [
    "Shared properties",
    [
      ["component.button.corner", "Button corner radius (px)"],
      ["token.spacing", "Spacing token (px)"],
      ["asset.mark", "Board mark"],
    ],
  ],
] as const;

const elementPrefix = "element.";
const elementIdOf = (field: EditableField) => field.slice(elementPrefix.length);
const isElement = (
  field: EditableField,
): field is ReturnType<typeof designElementField> =>
  field.startsWith(elementPrefix);
const fieldOf = (snapshot: Snapshot, field: EditableField) => {
  if (isPrototypeField(field)) {
    const layout = snapshot.native?.layout;
    const button = layout?.value
      .flatMap(({ boards }) => boards)
      .flatMap(({ elements }) => elements)
      .find(
        ({ id, kind }) => id === prototypeLayerId(field) && kind === "button",
      );
    return button && layout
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

const conflictDetails = z.object({
  currentVersion: z.number(),
  fields: z.array(
    z.object({
      field: z.string(),
      value: z.unknown(),
    }),
  ),
});

function conflictFieldSummary(field: string, value: unknown) {
  if (field === "layout") return "Canvas layout changed";
  if (field.startsWith("appearance.")) return "Element appearance changed";
  if (field.startsWith(elementPrefix))
    return value === null ? "Layer removed" : `Element text is now “${value}”`;
  return `${field} = ${value}`;
}

export function DesignProperties({
  id,
  version,
  editable,
  fixedVersion,
  state,
  setState,
  onCommit,
  selectedElement,
  replaceImage,
  selectedArtboard,
}: {
  id: string;
  version: number;
  editable: boolean;
  fixedVersion: boolean;
  state: DesignEditorState;
  setState: Dispatch<SetStateAction<DesignEditorState>>;
  onCommit: () => void;
  selectedElement?: string;
  replaceImage?: string;
  selectedArtboard?: string;
}) {
  const path = designPath(id);
  const inspected = editable
    ? Math.max(version, state.saved?.version ?? 0)
    : version;
  const query = useDesignSnapshot(id, inspected, true, editable);
  const inputId = useId();
  const [styleName, setStyleName] = useState("");
  const [newStyleName, setNewStyleName] = useState("");
  const lock = useRef(false);
  const uploading = Object.values(state.imageSelections ?? {}).some(
    (selection) => selection?.busy,
  );
  const snapshot = query.data;
  const base = editable ? (state.base ?? snapshot) : snapshot;
  if (query.isPending) return <Skeleton className="h-28 w-full" />;
  if (!base || !snapshot)
    return (
      <p role="alert">
        Couldn't load design properties.{" "}
        <Button variant="outline" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </p>
    );
  const dirty = Object.keys(state.draft).length > 0;
  const awaitingBase = query.isPlaceholderData && !state.base;
  const updateDraft = (
    previous: DesignEditorState,
    field: EditableField,
    value: string,
    uploadId?: string,
  ) => {
    const draft: Draft = { ...previous.draft, [field]: value };
    const draftBase = previous.base ?? base;
    if (value === String(fieldOf(draftBase, field)?.value)) delete draft[field];
    const hasDraft = Object.keys(draft).length > 0;
    return {
      ...previous,
      ...(!hasDraft ? { error: undefined, conflict: false } : {}),
      base: hasDraft ? draftBase : undefined,
      uploads: uploadId
        ? { ...previous.uploads, [value]: uploadId }
        : previous.uploads,
      draft,
      request: undefined,
    };
  };
  const update = (field: EditableField, value: string) =>
    setState((previous) => updateDraft(previous, field, value));
  const run = async (undo: boolean) => {
    if (lock.current || state.busy || uploading || !editable) return;
    const changes: z.infer<typeof DesignApplySchema>["changes"] = [];
    if (!undo) {
      const artboardChanges: [ArtboardField, string][] = [];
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
          typeof original.value === "number" && text !== ""
            ? Number(text)
            : text;
        changes.push({
          field,
          revision: original.revision,
          value: (isElement(field)
            ? DesignLabelSchema
            : DESIGN_FIELDS[field]
          ).parse(value),
        });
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
      if ((artboardChanges.length || prototypeChanges.size) && base.native) {
        const layout = base.native.layout;
        const boards = applyArtboardDraft(layout.value, artboardChanges);
        const next = prototypeChanges.size
          ? boards.map((page) => ({
              ...page,
              boards: page.boards.map((board) => ({
                ...board,
                elements: board.elements.map((element) => {
                  const target = prototypeChanges.get(element.id);
                  return target === undefined
                    ? element
                    : { ...element, targetBoardId: target || undefined };
                }),
              })),
            }))
          : boards;
        changes.push({
          field: "layout",
          revision: layout.revision,
          value: DesignLayoutSchema.parse(next),
        });
      }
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
    const command =
      undo && state.saved
        ? { version: state.saved.version }
        : {
            baseVersion: base.version,
            changes,
            ...(Object.keys(uploads).length ? { uploads } : {}),
          };
    const key = JSON.stringify(command);
    const request =
      state.request?.key === key
        ? state.request
        : { key, id: crypto.randomUUID() };
    lock.current = true;
    setState((s) => ({
      ...s,
      busy: true,
      request,
      error: undefined,
      imageError: undefined,
      conflict: false,
    }));
    try {
      const saved = await api.send(
        "POST",
        undo ? `${path}/undo` : path,
        { ...command, requestId: request.id },
        DesignCommitSchema,
      );
      setState({ draft: {}, saved: { ...saved, undoable: !undo } });
      onCommit();
    } catch (e) {
      const rejected =
        e instanceof ApiClientError
          ? z
              .object({
                path: z.string(),
                reason: z.enum([
                  "design_image_invalid",
                  "design_image_dimensions",
                  "design_image_validation_unavailable",
                ]),
              })
              .safeParse(e.details)
          : undefined;
      if (e instanceof ApiClientError && rejected?.success) {
        const field = (Object.keys(state.draft) as EditableField[]).find(
          (field) =>
            isAppearance(field) &&
            appearanceParts(field).key === "image" &&
            state.draft[field] === rejected.data.path,
        );
        if (field) {
          if (rejected.data.reason === "design_image_validation_unavailable") {
            setState((s) => ({
              ...s,
              busy: false,
              imageError: { field, message: e.message, retryable: true },
            }));
            return;
          }
          setState((s) => {
            const draft = { ...s.draft };
            delete draft[field];
            return {
              ...s,
              draft,
              busy: false,
              request: undefined,
              base: Object.keys(draft).length ? s.base : undefined,
              imageError: { field, message: e.message },
            };
          });
          return;
        }
      }
      const conflict =
        e instanceof ApiClientError && e.code === "version_conflict";
      const details = conflict ? conflictDetails.safeParse(e.details) : null;
      const current =
        details?.success && details.data.fields.length
          ? ` Current values in v${details.data.currentVersion}: ${details.data.fields.map(({ field, value }) => conflictFieldSummary(field, value)).join(", ")}.`
          : "";
      setState((s) => ({
        ...s,
        busy: false,
        conflict,
        error: conflict
          ? `${undo ? "This change can no longer be undone" : "Another edit changed a field in your draft"}.${current}`
          : e instanceof Error
            ? e.message
            : "Couldn't save Design changes.",
      }));
    } finally {
      lock.current = false;
    }
  };
  const rebase = async () => {
    if (lock.current) return;
    lock.current = true;
    setState((s) => ({ ...s, busy: true }));
    try {
      const latest = await api.get(path, DesignSnapshotSchema);
      if (
        Object.keys(state.draft).some(
          (field) => fieldOf(latest, field as EditableField)?.value == null,
        )
      ) {
        setState((s) => ({
          ...s,
          busy: false,
          error:
            "A drafted item was removed. Discard the draft to continue editing.",
        }));
        return;
      }
      setState((s) => ({
        ...s,
        base: latest,
        busy: false,
        error: undefined,
        conflict: false,
        request: undefined,
      }));
    } catch (e) {
      setState((s) => ({
        ...s,
        busy: false,
        error:
          e instanceof Error ? e.message : "Couldn't load the current version.",
      }));
    } finally {
      lock.current = false;
    }
  };
  type Field = readonly [EditableField, string];
  const selectedField = selectedElement
    ? designElementField(selectedElement)
    : undefined;
  const boardName = (id: string) =>
    fieldOf(base, artboardField(id, "name"))?.value;
  const selectedBoard = selectedArtboard && boardName(selectedArtboard);
  const kind = snapshot.native?.layout.value
    .flatMap(({ boards }) => boards)
    .flatMap(({ elements }) => elements)
    .find(({ id }) => id === selectedElement)?.kind;
  const keys: AppearanceKey[] = [
    "style",
    "widthMode",
    "width",
    "heightMode",
    "height",
    "radius",
    "fill",
  ];
  if (kind === "container")
    keys.push("direction", "wrap", "align", "justify", "gap", "padding");
  if (
    kind === "heading" ||
    kind === "text" ||
    kind === "button" ||
    kind === "input"
  )
    keys.push("fontSize", "color");
  if (kind === "image") keys.push("image", "asset");
  const selected: readonly Field[] =
    selectedField && fieldOf(base, selectedField)?.value != null
      ? [
          [
            selectedField,
            kind === "image"
              ? "Image description"
              : kind === "container" ||
                  kind === "ellipse" ||
                  kind === "rectangle"
                ? "Layer name"
                : "Element text",
          ],
          ...(selectedElement && kind === "button"
            ? [[prototypeField(selectedElement), "Prototype link"] as const]
            : []),
          ...(selectedElement
            ? keys.map(
                (key) =>
                  [
                    appearanceInput(selectedElement, key),
                    appearanceControls[key].label,
                  ] as const,
              )
            : []),
        ]
      : selectedArtboard && selectedBoard
        ? (Object.entries(ARTBOARD_FIELDS) as [ArtboardProperty, string][]).map(
            ([property, label]) => [
              artboardField(selectedArtboard, property),
              label,
            ],
          )
        : [];
  const draftFields = editable
    ? (Object.keys(state.draft) as EditableField[])
    : [];
  const styleNames = Array.from(
    new Set([
      ...Object.keys(base.native?.styles?.value ?? {}),
      ...draftFields
        .filter(isStyleField)
        .map((field) => styleParts(field).name),
    ]),
  ).sort();
  const currentStyle = styleNames.includes(styleName)
    ? styleName
    : styleNames[0];
  const candidateStyleName = newStyleName.trim();
  const canAddStyle =
    /^[a-z][a-z0-9-]{0,39}$/.test(candidateStyleName) &&
    !styleNames.includes(candidateStyleName) &&
    styleNames.length < 32;
  const otherDrafts = new Map<string, [string, Field[]]>();
  for (const field of draftFields) {
    if (selected.some(([current]) => current === field)) continue;
    if (isArtboardField(field)) {
      const { id, property } = partsOf(field);
      const name = boardName(id);
      if (name == null) continue;
      const group = otherDrafts.get(id) ?? [`Draft for ${name}`, []];
      group[1].push([field, ARTBOARD_FIELDS[property]]);
      otherDrafts.set(id, group);
    } else if (isPrototypeField(field)) {
      const id = prototypeLayerId(field);
      const group = otherDrafts.get(id) ?? [
        `Draft for ${base.native?.elements[id]?.value ?? "removed element"}`,
        [],
      ];
      group[1].push([field, "Prototype link"]);
      otherDrafts.set(id, group);
    } else if (isAppearance(field)) {
      const { id, key } = appearanceParts(field);
      const name = base.native?.elements[id]?.value ?? "removed element";
      const group = otherDrafts.get(id) ?? [`Draft for ${name}`, []];
      group[1].push([field, appearanceControls[key].label]);
      otherDrafts.set(id, group);
    } else if (isElement(field)) {
      const value = fieldOf(base, field)?.value;
      if (value != null)
        otherDrafts.set(field, [
          `Draft for ${value}`,
          [[field, "Element text"]],
        ]);
    }
  }
  const designGroups = snapshot.native
    ? [
        [
          "Design properties",
          fieldGroups[2][1].filter(([field]) => field !== "asset.mark"),
        ] as const,
      ]
    : fieldGroups;
  const groups: ReadonlyArray<readonly [string, readonly Field[]]> = [
    ...(selected.length
      ? [[selectedField ? "Element" : "Artboard", selected] as const]
      : []),
    ...otherDrafts.values(),
    ...designGroups,
  ];

  return (
    <form
      className="flex flex-col gap-4 py-2"
      data-oa-composing={editable && (dirty || state.busy) ? "" : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        void run(false).catch(() =>
          setState((s) => ({ ...s, error: "Check the values in your draft." })),
        );
      }}
    >
      {snapshot.native && selected.length === 0 && (
        <p className="text-sm text-muted-foreground">
          Select an Artboard or element on the Canvas.
        </p>
      )}
      {snapshot.native && (
        <details className="rounded-md border border-border p-3">
          <summary className="cursor-pointer text-sm font-medium">
            Shared styles
          </summary>
          <fieldset
            disabled={!editable || state.busy || awaitingBase}
            className="mt-3 grid gap-3"
          >
            {styleNames.length > 0 && (
              <label className="grid gap-1 text-sm">
                Edit shared style
                <select
                  className="h-9 rounded-md border border-input bg-background px-2"
                  value={currentStyle}
                  onChange={(event) => setStyleName(event.target.value)}
                >
                  {styleNames.map((name) => (
                    <option key={name}>{name}</option>
                  ))}
                </select>
              </label>
            )}
            {currentStyle && (
              <div className="grid grid-cols-2 gap-2">
                {styleKeys.map((key) => {
                  const field = styleField(currentStyle, key);
                  const config = appearanceControls[key];
                  const value =
                    state.draft[field] ??
                    String(fieldOf(base, field)?.value ?? "");
                  return (
                    <label
                      key={field}
                      htmlFor={`${inputId}-${field}`}
                      className="grid min-w-0 gap-1 text-sm"
                    >
                      {config.label}
                      {"options" in config ? (
                        <select
                          id={`${inputId}-${field}`}
                          className="h-9 min-w-0 rounded-md border border-input bg-background px-2"
                          value={value}
                          onChange={(event) =>
                            update(field, event.target.value)
                          }
                        >
                          <option value="">Default</option>
                          {config.options.map(([option, label]) => (
                            <option key={option} value={option}>
                              {label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <Input
                          id={`${inputId}-${field}`}
                          value={value}
                          placeholder="Default"
                          type={"range" in config ? "number" : "text"}
                          min={"range" in config ? config.range[0] : undefined}
                          max={"range" in config ? config.range[1] : undefined}
                          pattern={
                            "range" in config ? undefined : "#[0-9a-fA-F]{6}"
                          }
                          onChange={(event) =>
                            update(field, event.target.value)
                          }
                        />
                      )}
                    </label>
                  );
                })}
              </div>
            )}
            {editable && (
              <div className="grid gap-1">
                <label
                  htmlFor={`${inputId}-new-style`}
                  className="grid gap-1 text-sm"
                >
                  New style name
                  <Input
                    id={`${inputId}-new-style`}
                    value={newStyleName}
                    maxLength={40}
                    placeholder="service-card"
                    onChange={(event) => setNewStyleName(event.target.value)}
                  />
                </label>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!canAddStyle}
                  onClick={() => {
                    update(styleField(candidateStyleName, "fill"), "#15181c");
                    setStyleName(candidateStyleName);
                    setNewStyleName("");
                  }}
                >
                  Add style
                </Button>
              </div>
            )}
          </fieldset>
        </details>
      )}
      {groups.map(([group, fields]) => (
        <fieldset
          key={fields[0]?.[0] ?? group}
          disabled={!editable || state.busy || awaitingBase}
          className="m-0 grid min-w-0 grid-cols-2 gap-2 border-0 p-0"
        >
          <legend className="mb-2 max-w-full break-words text-sm font-semibold">
            {group}
          </legend>
          {fields.map(([field, label]) => {
            const value =
              (editable ? state.draft[field] : undefined) ??
              String(fieldOf(base, field)?.value ?? "");
            const artboardProperty = isArtboardField(field)
              ? partsOf(field).property
              : undefined;
            const config = isAppearance(field)
              ? appearanceControls[appearanceParts(field).key]
              : undefined;
            let inherited: string | undefined;
            if (isAppearance(field)) {
              const { id, key } = appearanceParts(field);
              const style =
                state.draft[appearanceInput(id, "style")] ??
                base.native?.appearance?.[id]?.value?.style;
              if (
                style &&
                key !== "style" &&
                key !== "asset" &&
                key !== "image"
              ) {
                const shared =
                  state.draft[styleField(style, key)] ??
                  base.native?.styles?.value?.[style]?.[key];
                if (shared !== undefined && shared !== "")
                  inherited = String(shared);
              }
            }
            const bounds =
              config && "range" in config
                ? config.range
                : artboardProperty === "x" || artboardProperty === "y"
                  ? [-DESIGN_POSITION_LIMIT, DESIGN_POSITION_LIMIT]
                  : artboardProperty === "width" ||
                      artboardProperty === "height"
                    ? [DESIGN_ARTBOARD_MIN_SIZE, DESIGN_ARTBOARD_MAX_SIZE]
                    : field === "token.spacing"
                      ? [4, 48]
                      : [0, 32];
            if (config && "file" in config)
              return (
                <div key={field} className="col-span-2 text-sm">
                  <DesignImageInput
                    artifactId={id}
                    id={`${inputId}-${field}`}
                    name={field}
                    value={value}
                    editable={editable && !state.busy}
                    focusRequest={
                      isAppearance(field) &&
                      appearanceParts(field).id === selectedElement
                        ? replaceImage
                        : undefined
                    }
                    selection={state.imageSelections?.[field]}
                    onStart={(generation) =>
                      setState((previous) => ({
                        ...previous,
                        imageSelections: {
                          ...previous.imageSelections,
                          [field]: { generation, busy: true },
                        },
                        imageError:
                          previous.imageError?.field === field
                            ? undefined
                            : previous.imageError,
                      }))
                    }
                    onFinish={(generation, result) =>
                      setState((previous) => {
                        const selection = previous.imageSelections?.[field];
                        if (selection?.generation !== generation)
                          return previous;
                        const next =
                          "path" in result
                            ? updateDraft(
                                previous,
                                field,
                                result.path,
                                result.uploadId,
                              )
                            : previous;
                        return {
                          ...next,
                          imageSelections: {
                            ...next.imageSelections,
                            [field]:
                              "path" in result
                                ? { generation, filename: result.filename }
                                : {
                                    generation,
                                    error: result.error,
                                    retry: result.retry,
                                  },
                          },
                        };
                      })
                    }
                    onClear={() =>
                      setState((previous) => ({
                        ...updateDraft(previous, field, ""),
                        imageSelections: {
                          ...previous.imageSelections,
                          [field]: undefined,
                        },
                        imageError:
                          previous.imageError?.field === field
                            ? undefined
                            : previous.imageError,
                      }))
                    }
                    retryableSave={
                      state.imageError?.field === field &&
                      state.imageError.retryable
                    }
                    saveError={
                      state.imageError?.field === field
                        ? state.imageError.message
                        : undefined
                    }
                  />
                </div>
              );
            return (
              <label
                key={field}
                htmlFor={`${inputId}-${field}`}
                className={`flex min-w-0 flex-col gap-1 text-sm ${(group === "Artboard" && artboardProperty !== "name" && artboardProperty !== "background") || (config && "range" in config) ? "" : "col-span-2"}`}
              >
                {label}
                {isPrototypeField(field) ? (
                  <select
                    id={`${inputId}-${field}`}
                    aria-label={label}
                    className="h-9 min-w-0 rounded-md border border-input bg-background px-2"
                    value={value}
                    onChange={(event) => update(field, event.target.value)}
                  >
                    <option value="">No link</option>
                    {base.native?.layout.value.map((page) => (
                      <optgroup key={page.id} label={page.name}>
                        {page.boards.map((board) => (
                          <option key={board.id} value={board.id}>
                            {board.name}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                ) : isAppearance(field) &&
                  appearanceParts(field).key === "style" ? (
                  <select
                    id={`${inputId}-${field}`}
                    className="h-9 rounded-md border border-input bg-background px-2"
                    value={value}
                    onChange={(event) => update(field, event.target.value)}
                  >
                    <option value="">None</option>
                    {styleNames.map((name) => (
                      <option key={name}>{name}</option>
                    ))}
                  </select>
                ) : config && "options" in config ? (
                  <select
                    name={field}
                    id={`${inputId}-${field}`}
                    aria-label={label}
                    className="h-9 rounded-md border border-input bg-background px-2"
                    value={value}
                    onChange={(event) => update(field, event.target.value)}
                  >
                    <option value="">
                      {inherited === undefined
                        ? "Default"
                        : `From style · ${config.options.find(([option]) => option === inherited)?.[1] ?? inherited}`}
                    </option>
                    {config.options.map(([option, label]) => (
                      <option key={option} value={option}>
                        {label}
                      </option>
                    ))}
                  </select>
                ) : field === "asset.mark" ? (
                  <select
                    id={`${inputId}-${field}`}
                    className="h-9 rounded-md border border-input bg-background px-2"
                    value={value}
                    onChange={(e) => update(field, e.target.value)}
                  >
                    <option value="sun">Sun</option>
                    <option value="moon">Moon</option>
                  </select>
                ) : (
                  <Input
                    id={`${inputId}-${field}`}
                    name={field}
                    required={
                      !config &&
                      (artboardProperty !== "background" ||
                        field in state.draft)
                    }
                    type={
                      (config && "range" in config) ||
                      typeof fieldOf(base, field)?.value === "number"
                        ? "number"
                        : "text"
                    }
                    min={bounds[0]}
                    max={bounds[1]}
                    pattern={
                      artboardProperty === "background"
                        ? "transparent|#[0-9a-fA-F]{6}"
                        : config && !("range" in config)
                          ? "#[0-9a-fA-F]{6}"
                          : undefined
                    }
                    placeholder={
                      artboardProperty === "background"
                        ? "Legacy surface"
                        : config
                          ? (inherited ?? "Default")
                          : undefined
                    }
                    maxLength={
                      isElement(field) ||
                      isArtboardField(field) ||
                      field.endsWith(".title")
                        ? 160
                        : 80
                    }
                    value={value}
                    onChange={(e) => update(field, e.target.value)}
                  />
                )}
              </label>
            );
          })}
        </fieldset>
      ))}
      <p className="border-t border-border pt-3 text-sm text-muted-foreground">
        {fixedVersion
          ? `Fixed version v${base.version} · read only`
          : editable
            ? `Editing from v${base.version}${dirty ? ` · ${draftFields.length} unsaved ${draftFields.length === 1 ? "field" : "fields"}` : ""}`
            : `Viewing v${base.version} · read only`}
      </p>
      {editable && (
        <div className="flex flex-col gap-2">
          {state.error && (
            <p role="alert" className="text-sm text-destructive">
              {state.error}
            </p>
          )}
          {state.conflict && dirty && (
            <Button
              variant="outline"
              type="button"
              disabled={state.busy || uploading}
              onClick={() => void rebase()}
            >
              Use current version as base
            </Button>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              disabled={!dirty || uploading || state.busy || state.conflict}
            >
              Save properties
            </Button>
            {dirty && (
              <Button
                variant="ghost"
                type="button"
                disabled={state.busy || uploading}
                onClick={() => setState((s) => ({ saved: s.saved, draft: {} }))}
              >
                Discard draft
              </Button>
            )}
          </div>
          {state.saved && (
            <div
              className="flex flex-wrap items-center gap-2 text-sm"
              role="status"
            >
              <AppLink href={new URL(state.saved.url).pathname}>
                Saved v{state.saved.version}
              </AppLink>
              {state.saved.undoable && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={dirty || uploading || state.busy || state.conflict}
                  onClick={() => void run(true)}
                >
                  Undo v{state.saved.version}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </form>
  );
}
