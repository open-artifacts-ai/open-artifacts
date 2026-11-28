import {
  DESIGN_ARTBOARD_MAX_SIZE,
  DESIGN_ARTBOARD_MIN_SIZE,
  DESIGN_FIELDS,
  DESIGN_POSITION_LIMIT,
  type DesignApplySchema,
  DesignCommitSchema,
  type DesignField,
  DesignLabelSchema,
  DesignLayoutSchema,
  DesignSnapshotSchema,
  designElementField,
  designPath,
} from "@oa/shared";
import { Button, Input, Skeleton } from "@oa/ui/shadcn";
import { type Dispatch, type SetStateAction, useId, useRef } from "react";
import { z } from "zod";
import { ApiClientError, api } from "../../api/client";
import { AppLink } from "../../library/AppLink";
import { useDesignSnapshot } from "../DesignCanvas";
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
type EditableField =
  | DesignField
  | ReturnType<typeof designElementField>
  | ArtboardField;
type Draft = Partial<Record<EditableField, string>>;
export type DesignEditorState = {
  base?: Snapshot;
  draft: Draft;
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
  if (isArtboardField(field)) {
    const layout = snapshot.native?.layout;
    if (layout)
      return {
        value: artboardFieldValue(layout.value, field),
        revision: layout.revision,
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

export function DesignProperties({
  id,
  version,
  editable,
  fixedVersion,
  state,
  setState,
  onCommit,
  selectedElement,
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
  selectedArtboard?: string;
}) {
  const path = designPath(id);
  const inspected = editable
    ? Math.max(version, state.saved?.version ?? 0)
    : version;
  const query = useDesignSnapshot(id, inspected, true, editable);
  const inputId = useId();
  const lock = useRef(false);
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
  const update = (field: EditableField, value: string) => {
    setState((previous) => {
      const draft: Draft = { ...previous.draft, [field]: value };
      if (value === String(fieldOf(base, field)?.value)) delete draft[field];
      const hasDraft = Object.keys(draft).length > 0;
      return {
        ...previous,
        ...(!hasDraft ? { error: undefined, conflict: false } : {}),
        base: hasDraft ? base : undefined,
        draft,
        request: undefined,
      };
    });
  };
  const run = async (undo: boolean) => {
    if (lock.current || !editable) return;
    const changes: z.infer<typeof DesignApplySchema>["changes"] = [];
    if (!undo) {
      const artboardChanges: [ArtboardField, string][] = [];
      for (const [name, text] of Object.entries(state.draft)) {
        if (text === undefined) continue;
        const field = name as EditableField;
        const original = fieldOf(base, field);
        if (original?.value == null)
          throw new Error("The selected item is missing");
        if (isArtboardField(field)) {
          artboardChanges.push([field, text]);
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
      if (artboardChanges.length && base.native) {
        const layout = base.native.layout;
        changes.push({
          field: "layout",
          revision: layout.revision,
          value: DesignLayoutSchema.parse(
            applyArtboardDraft(layout.value, artboardChanges),
          ),
        });
      }
    }
    const command =
      undo && state.saved
        ? { version: state.saved.version }
        : { baseVersion: base.version, changes };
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
      const conflict =
        e instanceof ApiClientError && e.code === "version_conflict";
      const details = conflict ? conflictDetails.safeParse(e.details) : null;
      const current =
        details?.success && details.data.fields.length
          ? ` Current values in v${details.data.currentVersion}: ${details.data.fields.map(({ field, value }) => (field === "layout" ? "Canvas layout changed" : `${field} = ${value}`)).join(", ")}.`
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
  const selected: readonly Field[] =
    selectedField && fieldOf(base, selectedField)?.value != null
      ? [[selectedField, "Element text"]]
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
      {groups.map(([group, fields]) => (
        <fieldset
          key={fields[0]?.[0] ?? group}
          disabled={!editable || state.busy}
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
            const bounds =
              artboardProperty === "x" || artboardProperty === "y"
                ? [-DESIGN_POSITION_LIMIT, DESIGN_POSITION_LIMIT]
                : artboardProperty === "width" || artboardProperty === "height"
                  ? [DESIGN_ARTBOARD_MIN_SIZE, DESIGN_ARTBOARD_MAX_SIZE]
                  : field === "token.spacing"
                    ? [4, 48]
                    : [0, 32];
            return (
              <label
                key={field}
                htmlFor={`${inputId}-${field}`}
                className={`flex min-w-0 flex-col gap-1 text-sm ${group === "Artboard" && artboardProperty !== "name" ? "" : "col-span-2"}`}
              >
                {label}
                {field === "asset.mark" ? (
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
                    required
                    type={
                      typeof fieldOf(base, field)?.value === "number"
                        ? "number"
                        : "text"
                    }
                    min={bounds[0]}
                    max={bounds[1]}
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
              disabled={state.busy}
              onClick={() => void rebase()}
            >
              Use current version as base
            </Button>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              disabled={!dirty || state.busy || state.conflict}
            >
              Save properties
            </Button>
            {dirty && (
              <Button
                variant="ghost"
                type="button"
                disabled={state.busy}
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
                  disabled={dirty || state.busy || state.conflict}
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
