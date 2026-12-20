import {
  DESIGN_ARTBOARD_MAX_SIZE,
  DESIGN_ARTBOARD_MIN_SIZE,
  DESIGN_POSITION_LIMIT,
  DesignSnapshotResponseSchema,
  designElementField,
  designElementStyles,
  designFreeSizingIssue,
  designPath,
  resolveDesignAppearance,
} from "@oa/shared";
import { Button, Input, Skeleton } from "@oa/ui/shadcn";
import { Plus } from "lucide-react";
import {
  type Dispatch,
  type SetStateAction,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { ApiClientError, api } from "../../api/client";
import { AppLink } from "../../library/AppLink";
import { useDesignSnapshot } from "../DesignCanvas";
import { clampLayerSize, measureLayer } from "../designGeometry";
import { type DesignSelection, liveDesignSelection } from "../designSelection";
import {
  type DesignCommitController,
  designIntent,
  retryableDesignError,
} from "../useDesignCommit";
import { DesignImageInput } from "./DesignImageInput";
import {
  ARTBOARD_FIELDS,
  type ArtboardProperty,
  artboardField,
  isArtboardField,
  partsOf,
} from "./designArtboardFields";

import {
  type AppearanceKey,
  appearanceControls,
  appearanceInput,
  appearanceParts,
  type BatchAppearanceKey,
  batchAppearanceKeys,
  buildPropertyCommand,
  type DesignEditorState,
  type Draft,
  draftTarget,
  type EditableField,
  elementPrefix,
  fieldOf,
  isAppearance,
  isElement,
  isPosition,
  isPrototypeField,
  isStyleField,
  positionInput,
  positionLayerId,
  propertyDraftBase,
  prototypeField,
  prototypeLayerId,
  readBatchAppearance,
  type Snapshot,
  styleField,
  styleKeys,
  styleParts,
  updateBatchAppearance,
  updatePropertyDraft,
} from "./designPropertyDraft";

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

const conflictDetails = z.object({
  currentVersion: z.number(),
  fields: z.array(
    z.object({
      field: z.string(),
      value: z.unknown(),
    }),
  ),
});

export function conflictFieldSummary(field: string, value: unknown) {
  if (field === "layout") return "Canvas layout changed";
  if (field.startsWith("appearance.")) return "Element appearance changed";
  if (field.startsWith("html."))
    return `artboards/${field.slice("html.".length)}.html changed`;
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
  commit,
  selection,
  replaceImage,
  selectedArtboard,
  creatingLayer = false,
  localSnapshot,
  workbenchRoot,
  prototypePages,
  shapeSize,
}: {
  id: string;
  version: number;
  editable: boolean;
  fixedVersion: boolean;
  state: DesignEditorState;
  setState: Dispatch<SetStateAction<DesignEditorState>>;
  commit: DesignCommitController;
  selection: DesignSelection;
  replaceImage?: string;
  selectedArtboard?: string;
  creatingLayer?: boolean;
  shapeSize?: { id: string; width: number; height: number };
  localSnapshot?: Snapshot;
  workbenchRoot?: string;
  prototypePages?: NonNullable<Snapshot["native"]>["layout"]["value"];
}) {
  const path = designPath(id);
  const inspected = editable
    ? Math.max(version, commit.minimumSourceVersion ?? 0)
    : version;
  const query = useDesignSnapshot(id, inspected, !localSnapshot, editable);
  const inputId = useId();
  const [positionError, setPositionError] = useState<{
    id: string;
    message: string;
  }>();
  const [styleName, setStyleName] = useState("");
  const [newStyleName, setNewStyleName] = useState("");
  const lock = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const lastEditedField = useRef("");
  const restoreCancelFocus = useRef(false);
  // The draft groups and Cancel button can disappear in the same commit.
  useLayoutEffect(() => {
    if (!restoreCancelFocus.current || Object.keys(state.draft).length) return;
    restoreCancelFocus.current = false;
    const form = formRef.current;
    if (!form) return;
    const visibleFields = [
      ...form.querySelectorAll<HTMLElement>(
        "input:not([type=hidden]):not([type=file]), select, textarea",
      ),
    ].filter(
      (field) =>
        field.tabIndex >= 0 &&
        !field.matches(":disabled, [readonly]") &&
        !field.closest("[hidden], [inert], details:not([open])") &&
        field.getClientRects().length > 0 &&
        getComputedStyle(field).visibility === "visible",
    );
    const target =
      visibleFields.find((field) => field.id === lastEditedField.current) ??
      visibleFields[0] ??
      form;
    target.focus();
  }, [state.draft]);
  const uploading = Object.values(state.imageSelections ?? {}).some(
    (selection) => selection?.busy,
  );
  const snapshot = localSnapshot ?? query.data;
  const activeSelection = liveDesignSelection(selection, snapshot?.native);
  const selectedElement = activeSelection.element;
  const creation =
    commit.saved?.target.operation === "add-layer" &&
    commit.saved.target.ids?.includes(selectedElement ?? "")
      ? commit.saved.version
      : undefined;
  const base =
    editable && snapshot
      ? propertyDraftBase(snapshot, state, creation)
      : snapshot;
  if (
    creatingLayer ||
    (!localSnapshot && query.isPending) ||
    (snapshot?.native &&
      activeSelection.element &&
      !snapshot.native.elements[activeSelection.element])
  )
    return (
      <div aria-busy="true">
        <span className="sr-only">Loading properties…</span>
        <Skeleton className="h-28 w-full" />
      </div>
    );
  if (!base || !snapshot)
    return (
      <p
        role="alert"
        className="flex flex-wrap items-center gap-2 text-sm text-destructive"
      >
        Couldn't load design properties.{" "}
        <Button
          variant="outline"
          size="sm"
          onClick={() => void query.refetch()}
        >
          Retry
        </Button>
      </p>
    );
  const canvasDraft = commit.intent?.source === "canvas" && !!commit.error;
  const blocked =
    !commit.canSubmit ||
    canvasDraft ||
    (!localSnapshot && query.isPlaceholderData);
  const dirty = Object.keys(state.draft).length > 0;
  const targetUnavailable =
    !!selectedElement && base.native?.elements[selectedElement]?.value == null;
  const awaitingBase =
    (!localSnapshot && query.isPlaceholderData) || targetUnavailable;
  const withCurrentBase = (previous: DesignEditorState) => {
    const draftBase = propertyDraftBase(snapshot, previous, creation);
    return previous.base && previous.base !== draftBase
      ? { ...previous, base: draftBase }
      : previous;
  };
  const update = (field: EditableField, value: string) =>
    setState((previous) =>
      updatePropertyDraft(base, withCurrentBase(previous), field, value),
    );
  const run = async (undo: boolean) => {
    if (
      lock.current ||
      state.busy ||
      uploading ||
      (!undo && blocked) ||
      !editable ||
      (!undo && state.conflict)
    )
      return;
    if (undo ? !!commit.undoDisabledReason : !dirty) return;
    let command: ReturnType<typeof buildPropertyCommand> | undefined;
    try {
      command = undo
        ? undefined
        : buildPropertyCommand(base, state, !!localSnapshot);
    } catch (error) {
      setState((previous) => ({
        ...previous,
        error:
          error instanceof Error ? error.message : "Enter valid properties.",
      }));
      return;
    }
    if (command?.changes.length === 0) {
      commit.clearError("properties");
      setState({ draft: {} });
      return;
    }
    const key = JSON.stringify(command);
    const request = !command
      ? undefined
      : state.request?.key === key
        ? state.request
        : {
            key,
            intent: designIntent(
              command,
              "properties",
              draftTarget(base, state.draft),
            ),
          };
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
      if (undo) await commit.undo();
      const result =
        !undo && request ? await commit.submit(request.intent) : undefined;
      setState({
        draft: {},
        ...(result &&
          command &&
          Object.keys(state.draft).some(isPosition) && {
            acceptedGeometry: { version: result.version, command },
          }),
      });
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
        ...(!retryableDesignError(e) && { request: undefined }),
        error: conflict
          ? `${undo && e instanceof ApiClientError ? e.message : "Another edit changed a field in your draft."}${current}`
          : e instanceof Error
            ? e.message
            : "Couldn't save Design changes.",
      }));
    } finally {
      lock.current = false;
    }
  };
  const rebase = async () => {
    // Rebase explicitly fetches the latest source, including while the normal
    // version query is still showing a placeholder after a conflict.
    if (
      lock.current ||
      commit.mode !== "current" ||
      commit.status === "saving" ||
      canvasDraft ||
      !editable
    )
      return;
    lock.current = true;
    setState((s) => ({ ...s, busy: true }));
    try {
      const latest = await api.get(path, DesignSnapshotResponseSchema);
      if (
        Object.keys(state.draft).some(
          (field) => fieldOf(latest, field as EditableField)?.value == null,
        )
      ) {
        setState((s) => ({
          ...s,
          busy: false,
          removedTarget: true,
          error:
            "A drafted item was removed. Discard the draft to continue editing.",
        }));
        return;
      }
      const draft: Draft = { ...state.draft };
      for (const field of Object.keys(draft) as EditableField[]) {
        if (draft[field] === String(fieldOf(latest, field)?.value))
          delete draft[field];
      }
      commit.clearError("properties");
      setState((s) => ({
        ...s,
        draft,
        base: Object.keys(draft).length ? latest : undefined,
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
  const selectedLayer = snapshot.native?.layout.value
    .flatMap(({ boards }) => boards)
    .flatMap(({ elements }) => elements)
    .find(({ id }) => id === selectedElement);
  const kind = selectedLayer?.kind;
  const shape = kind === "rectangle" || kind === "ellipse";
  const isShapeControl = ([field]: Field) =>
    isAppearance(field) &&
    ["width", "height", "fill", "radius"].includes(appearanceParts(field).key);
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
  const selectedIds = (
    activeSelection.selectedIds ?? (selectedElement ? [selectedElement] : [])
  ).filter((id) => snapshot.native?.elements[id]?.value != null);
  const batch = selectedIds.length > 1;
  const readPosition = (key: "mode" | "x" | "y") => {
    if (!selectedLayer) return "";
    const field = positionInput(selectedLayer.id, key);
    return (
      (editable ? state.draft[field] : undefined) ??
      String(fieldOf(base, field)?.value ?? "")
    );
  };
  const switchPosition = (mode: string, workspace: Element | null) => {
    if (!selectedLayer || awaitingBase) return;
    const { id, parentId } = selectedLayer;
    setPositionError(undefined);
    if (mode === "flow") {
      setState((previous) => {
        const draft = { ...previous.draft };
        delete draft[positionInput(id, "x")];
        delete draft[positionInput(id, "y")];
        return updatePropertyDraft(
          base,
          { ...withCurrentBase(previous), draft },
          positionInput(id, "mode"),
          mode,
        );
      });
      return;
    }
    const shell = workspace?.querySelector(
      `[data-design-element="${CSS.escape(id)}"]`,
    );
    const host = shell?.closest("[data-artboard-content]");
    const measured = host && measureLayer(host, id, parentId);
    if (
      !measured ||
      Math.abs(measured.x) > DESIGN_POSITION_LIMIT ||
      Math.abs(measured.y) > DESIGN_POSITION_LIMIT
    ) {
      setPositionError({
        id,
        message: "Locate this layer on the Canvas before switching to Free.",
      });
      return;
    }
    const fields: [EditableField, string][] = [
      [positionInput(id, "mode"), mode],
      [positionInput(id, "x"), String(measured.x)],
      [positionInput(id, "y"), String(measured.y)],
    ];
    const local = { ...base.native?.appearance?.[id]?.value };
    for (const axis of ["width", "height"] as const) {
      const mode = `${axis}Mode` as const;
      for (const key of [axis, mode, "style"] as const) {
        const value = state.draft[appearanceInput(id, key)];
        if (value === "") delete local[key];
        else if (value !== undefined)
          Object.assign(local, { [key]: key === axis ? Number(value) : value });
      }
    }
    const styles = { ...base.native?.styles?.value };
    if (local.style) {
      const style = { ...styles[local.style] };
      for (const key of [
        "width",
        "height",
        "widthMode",
        "heightMode",
      ] as const) {
        const value = state.draft[styleField(local.style, key)];
        if (value === "") delete style[key];
        else if (value !== undefined)
          Object.assign(style, {
            [key]: key.endsWith("Mode") ? value : Number(value),
          });
      }
      styles[local.style] = style;
    }
    const effective = resolveDesignAppearance(local, styles);
    for (const axis of ["width", "height"] as const) {
      const mode = `${axis}Mode` as const;
      if (
        designFreeSizingIssue({
          [mode]: effective?.[mode],
          [axis]: effective?.[axis],
        })
      ) {
        fields.push(
          [appearanceInput(id, mode), "fixed"],
          [appearanceInput(id, axis), String(clampLayerSize(measured[axis]))],
        );
      }
    }
    setState((previous) =>
      fields.reduce(
        (next, [field, value]) => updatePropertyDraft(base, next, field, value),
        withCurrentBase(previous),
      ),
    );
  };
  const free = readPosition("mode") === "free";
  const updateBatch = (key: BatchAppearanceKey, value: string) =>
    setState((previous) =>
      updateBatchAppearance(
        base,
        withCurrentBase(previous),
        selectedIds,
        key,
        value,
      ),
    );
  const selected: readonly Field[] = batch
    ? []
    : selectedField && fieldOf(base, selectedField)?.value != null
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
  const positionDraftTargets = [
    ...new Set(draftFields.filter(isPosition).map(positionLayerId)),
  ].filter((id) => id !== selectedElement || batch);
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
    if (isPosition(field)) continue;
    if (selected.some(([current]) => current === field)) continue;
    if (
      batch &&
      batchAppearanceKeys.some((key) =>
        selectedIds.some((id) => field === appearanceInput(id, key)),
      )
    )
      continue;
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
  const designGroups = workbenchRoot
    ? []
    : snapshot.native
      ? [
          [
            "Design properties",
            fieldGroups[2][1].filter(([field]) => field !== "asset.mark"),
          ] as const,
        ]
      : fieldGroups;
  const groups: ReadonlyArray<readonly [string, readonly Field[]]> = [
    ...(selected.length
      ? shape
        ? [
            ["Shape", selected.filter(isShapeControl)] as const,
            [
              "Layer settings",
              selected.filter((field) => !isShapeControl(field)),
            ] as const,
          ]
        : [[selectedField ? "Element" : "Artboard", selected] as const]
      : []),
    ...otherDrafts.values(),
    ...designGroups,
  ];

  const cancelDraft = (restoreFocus: boolean) => {
    restoreCancelFocus.current = restoreFocus;
    commit.clearError("properties");
    setPositionError(undefined);
    setState({ draft: {} });
  };

  return (
    <form
      ref={formRef}
      onChangeCapture={(event) => {
        const { target } = event;
        if (
          target instanceof HTMLElement &&
          event.currentTarget.contains(target) &&
          target.matches("input, select, textarea")
        ) {
          lastEditedField.current = target.id;
        }
      }}
      className="flex flex-col gap-4 py-2"
      tabIndex={-1}
      aria-label="Design properties"
      data-design-properties-target={selectedElement ?? selectedArtboard}
      data-oa-composing={editable && (dirty || state.busy) ? "" : undefined}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          !editable ||
          !dirty ||
          state.busy ||
          uploading ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          !(event.target instanceof Node) ||
          !event.currentTarget.contains(event.target)
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        cancelDraft(event.target instanceof HTMLButtonElement);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void run(false).catch((error: unknown) =>
          setState((s) => ({
            ...s,
            error:
              error instanceof Error
                ? error.message
                : "Check the values in your draft.",
          })),
        );
      }}
    >
      {targetUnavailable && (
        <p role="status" className="text-sm text-muted-foreground">
          Save or cancel the existing draft to edit this layer.
        </p>
      )}
      {snapshot.native &&
        !targetUnavailable &&
        selected.length === 0 &&
        !batch && (
          <p className="text-sm text-muted-foreground">
            Select an Artboard or element on the Canvas.
          </p>
        )}
      {snapshot.native && !workbenchRoot && (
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
                  <Plus aria-hidden="true" strokeWidth={1.75} /> Add style
                </Button>
              </div>
            )}
          </fieldset>
        </details>
      )}
      {batch && (
        <fieldset
          disabled={!editable || state.busy || awaitingBase}
          className="grid gap-2"
        >
          <legend className="mb-2 text-sm font-semibold">
            {selectedIds.length} layers
          </legend>
          {batchAppearanceKeys.map((key) => {
            const { mixed, value } = readBatchAppearance(
              base,
              editable ? state.draft : {},
              selectedIds,
              key,
            );
            const fieldId = `${inputId}-batch-${key}`;
            return (
              <label key={key} htmlFor={fieldId} className="grid gap-1 text-sm">
                {appearanceControls[key].label}
                <Input
                  id={fieldId}
                  type={key === "radius" ? "number" : "text"}
                  min={key === "radius" ? 0 : undefined}
                  max={key === "radius" ? 256 : undefined}
                  pattern={key === "fill" ? "#[0-9a-fA-F]{6}" : undefined}
                  placeholder={mixed ? "Mixed" : "Default"}
                  value={mixed ? "" : value}
                  onChange={(event) => updateBatch(key, event.target.value)}
                />
              </label>
            );
          })}
        </fieldset>
      )}
      {positionDraftTargets.map((target) => (
        <p key={target} className="text-sm text-muted-foreground">
          Unsaved position for{" "}
          {base.native?.elements[target]?.value ?? "removed layer"}
        </p>
      ))}
      {selectedLayer && selectedLayer.id !== workbenchRoot && !batch && (
        <fieldset
          disabled={!editable || state.busy || awaitingBase}
          className="grid grid-cols-2 gap-2"
        >
          <legend className="mb-2 text-sm font-semibold">Position</legend>
          <label className="col-span-2 grid gap-1 text-sm">
            Mode
            <select
              className="h-[30px] rounded-md border border-[var(--oa-border-strong)] bg-[var(--oa-surface)] px-2 text-[length:var(--oa-text-sm)] focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--oa-focus)] max-[767px]:min-h-11 [@media(pointer:coarse)]:min-h-11"
              aria-label="Mode"
              value={readPosition("mode")}
              onChange={(event) =>
                switchPosition(
                  event.currentTarget.value,
                  event.currentTarget.closest("[data-design-workspace]"),
                )
              }
            >
              <option value="flow">Flow</option>
              <option value="free">Free</option>
            </select>
          </label>
          {free &&
            (["x", "y"] as const).map((axis) => (
              <label
                key={axis}
                htmlFor={`${inputId}-position-${axis}`}
                className="grid gap-1 text-sm"
              >
                {axis.toUpperCase()} (px)
                <Input
                  id={`${inputId}-position-${axis}`}
                  inputMode="text"
                  value={readPosition(axis)}
                  onChange={(event) =>
                    update(
                      positionInput(selectedLayer.id, axis),
                      event.currentTarget.value,
                    )
                  }
                />
              </label>
            ))}
          {positionError?.id === selectedLayer.id && (
            <p role="alert" className="col-span-2 text-sm text-destructive">
              {positionError.message}
            </p>
          )}
        </fieldset>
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
            const appearance = isAppearance(field)
              ? appearanceParts(field)
              : undefined;
            const shapeField =
              shape && appearance?.id === selectedElement
                ? appearance
                : undefined;
            const axis =
              shapeField?.key === "width" || shapeField?.key === "height"
                ? shapeField.key
                : undefined;
            let automaticSize: string | undefined;
            if (axis && selectedElement) {
              const modeField = appearanceInput(selectedElement, `${axis}Mode`);
              const style =
                state.draft[appearanceInput(selectedElement, "style")] ??
                base.native?.appearance?.[selectedElement]?.value?.style;
              const mode =
                (state.draft[modeField] ??
                  String(fieldOf(base, modeField)?.value ?? "")) ||
                (style
                  ? (state.draft[styleField(style, `${axis}Mode`)] ??
                    base.native?.styles?.value?.[style]?.[`${axis}Mode`])
                  : undefined);
              if (mode === "hug" || mode === "fill" || (!value && !inherited)) {
                const measured =
                  shapeSize?.id === selectedElement
                    ? shapeSize[axis]
                    : undefined;
                const name =
                  mode === "hug" ? "Hug" : mode === "fill" ? "Fill" : "Auto";
                automaticSize =
                  measured === undefined ? name : `${name} · ${measured} px`;
              }
            }
            if (
              shapeField?.key === "fill" &&
              (kind === "rectangle" || kind === "ellipse")
            ) {
              const fieldId = `${inputId}-${field}`;
              const saved = resolveDesignAppearance(
                snapshot.native?.appearance?.[shapeField.id]?.value,
                snapshot.native?.styles?.value,
              );
              const swatch = /^#[0-9a-f]{6}$/i.test(value)
                ? value
                : designElementStyles(kind, value ? saved : { fill: inherited })
                    .backgroundColor;
              return (
                <div
                  key={field}
                  className="col-span-2 grid min-w-0 gap-1 text-sm"
                >
                  <label htmlFor={fieldId}>{label}</label>
                  <div className="flex min-w-0 items-center gap-2">
                    <Input
                      id={`${fieldId}-picker`}
                      aria-label="Pick fill color"
                      type="color"
                      className="w-10 shrink-0 cursor-pointer p-1"
                      value={swatch}
                      onChange={(event) => update(field, event.target.value)}
                    />
                    <Input
                      id={fieldId}
                      name={field}
                      className="min-w-0"
                      pattern="#[0-9a-fA-F]{6}"
                      placeholder={inherited ?? swatch}
                      value={value}
                      onChange={(event) => update(field, event.target.value)}
                    />
                  </div>
                </div>
              );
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
                            ? updatePropertyDraft(
                                base,
                                withCurrentBase(previous),
                                field,
                                result.path,
                                result.uploadId,
                              )
                            : previous;
                        return {
                          ...next,
                          ...(workbenchRoot &&
                            "path" in result && {
                              imageFiles: {
                                ...next.imageFiles,
                                [result.path]: result.file,
                              },
                            }),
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
                        ...updatePropertyDraft(
                          base,
                          withCurrentBase(previous),
                          field,
                          "",
                        ),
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
                    {(prototypePages ?? base.native?.layout.value)?.map(
                      (page) => (
                        <optgroup key={page.id} label={page.name}>
                          {page.boards.map((board) => (
                            <option key={board.id} value={board.id}>
                              {board.name}
                            </option>
                          ))}
                        </optgroup>
                      ),
                    )}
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
                          ? (automaticSize ?? inherited ?? "Default")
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
                {value && automaticSize && (
                  <span className="text-xs text-muted-foreground">
                    {automaticSize}
                  </span>
                )}
              </label>
            );
          })}
        </fieldset>
      ))}
      <p
        role="status"
        className="empty:hidden border-t border-border pt-3 text-sm text-muted-foreground"
      >
        {fixedVersion
          ? snapshot.native
            ? "Fixed version · read only"
            : `Fixed version v${base.version} · read only`
          : editable
            ? `${state.busy ? "Saving properties…" : dirty ? `${draftFields.length} unsaved ${draftFields.length === 1 ? "field" : "fields"}` : ""}`
            : `Read only`}
      </p>
      {editable && (
        <div
          className={
            snapshot.native
              ? "sticky bottom-0 z-10 -mx-4 flex flex-col gap-2 border-t border-border bg-card px-4 py-2"
              : "flex flex-col gap-2"
          }
        >
          {(state.error ||
            (commit.intent?.source === "properties" &&
              !state.imageError &&
              commit.error)) && (
            <p role="alert" className="text-sm text-destructive">
              {state.error || commit.error}
            </p>
          )}
          {state.conflict && dirty && !state.removedTarget && (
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
              disabled={
                !dirty || uploading || state.busy || state.conflict || blocked
              }
            >
              Save properties
            </Button>
            {dirty && (
              <Button
                variant="ghost"
                type="button"
                disabled={state.busy || uploading}
                onClick={() => cancelDraft(true)}
              >
                Cancel
              </Button>
            )}
          </div>
          {commit.saved && (
            <div
              className="flex flex-wrap items-center gap-2 text-sm"
              role="status"
            >
              {!snapshot.native && (
                <AppLink href={new URL(commit.saved.url).pathname}>
                  Saved v{commit.saved.version}
                </AppLink>
              )}
              {commit.saved.undoable && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={
                    uploading || state.busy || !!commit.undoDisabledReason
                  }
                  onClick={() => void run(true)}
                >
                  Undo v{commit.saved.version}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </form>
  );
}
