import {
  type DesignComponentOp,
  DesignComponentOpSchema,
  type DesignInstance,
  type DesignSource,
  designFreeSizingIssue,
  type EffectiveDesignNode,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useRef, useState } from "react";
import { clampLayerSize, type measureLayer } from "./designGeometry";
import {
  type InstanceContentKey as ContentKey,
  type InstanceContentDraft,
  instanceContentOverride,
} from "./designInstanceContent";
import {
  type DesignCommitController,
  type DesignIntent,
  designIntent,
} from "./useDesignCommit";

const inputClass =
  "h-9 min-w-0 rounded-md border border-input bg-background px-2 text-sm";
const axes = ["width", "height"] as const;
type Axis = (typeof axes)[number];
type AxisMode = "inherit" | "fixed" | "fill" | "hug";
type AxisDraft = { mode: AxisMode; px: string };
type Geometry = Extract<DesignComponentOp, { kind: "setInstanceGeometry" }>;
type Reset = Extract<DesignComponentOp, { kind: "resetOverrides" }>;
type Changes =
  | { kind: "content"; values: InstanceContentDraft }
  | { kind: "reset"; scope: Reset["scope"] }
  | {
      kind: "geometry";
      placement?: null | { x: string; y: string };
      sizes: Partial<Record<Axis, AxisDraft>>;
    };
type Draft = Changes & {
  baseVersion: number;
  componentsRevision: string | null;
  layoutRevision: string;
};
type Native = NonNullable<DesignSource["native"]>;

export function DesignInstanceProperties({
  selected,
  instance,
  native,
  version,
  commit,
  editable,
  disabled,
  measure,
  onDirty,
  onContentChange,
  labelDraft,
  onSaved,
  editMain,
  detach,
}: {
  selected: EffectiveDesignNode & {
    lineage: NonNullable<EffectiveDesignNode["lineage"]>;
  };
  instance: DesignInstance;
  native: Native;
  version: number;
  commit: DesignCommitController;
  editable: boolean;
  disabled: boolean;
  measure: () => ReturnType<typeof measureLayer>;
  onDirty: (value: boolean) => void;
  onContentChange?: (field: ContentKey, value: string) => void;
  labelDraft?: {
    values: InstanceContentDraft;
    owner: "canvas" | "properties";
    error?: string;
    conflict?: boolean;
    save: () => Promise<void>;
    cancel: () => void;
    rebase: () => void;
  };
  onSaved: (version: number) => void;
  editMain: (trigger: HTMLButtonElement) => void;
  detach: () => void;
}) {
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState("");
  const retry = useRef<DesignIntent>(undefined);
  const { label, layer, appearance, lineage } = selected;
  const { instanceId, definitionId, definitionNodeId: nodeId } = lineage;
  const override = instance.overrides[nodeId];
  const isRoot = layer.id === instanceId;
  const definition = native.components?.value?.definitions[definitionId];
  const unavailable = disabled || commit.status === "saving" || !editable;
  const canChange = (kind: Changes["kind"]) =>
    !unavailable && !labelDraft && (!draft || draft.kind === kind);
  const revisions = {
    baseVersion: version,
    layoutRevision: native.layout.revision,
    componentsRevision: native.components?.revision ?? null,
  };
  const stage = (changes?: Changes) => {
    setError("");
    retry.current = undefined;
    commit.clearError("properties");
    setDraft(
      changes && {
        ...changes,
        baseVersion: draft?.baseVersion ?? revisions.baseVersion,
        layoutRevision: draft?.layoutRevision ?? revisions.layoutRevision,
        componentsRevision: draft
          ? draft.componentsRevision
          : revisions.componentsRevision,
      },
    );
    onDirty(Boolean(changes));
  };
  const stagedGeometry = draft?.kind === "geometry" ? draft : undefined;
  const placement =
    stagedGeometry?.placement === undefined
      ? layer.placement
      : stagedGeometry.placement;
  function axisDraft(axis: Axis): AxisDraft {
    const local = instance.rootSize?.[axis];
    return (
      stagedGeometry?.sizes[axis] ?? {
        mode: local?.mode ?? "inherit",
        px: String(
          local?.mode === "fixed" ? local.px : (appearance?.[axis] ?? ""),
        ),
      }
    );
  }
  function changeAxis(axis: Axis, mode: AxisMode, px?: string) {
    stage({
      kind: "geometry",
      placement: stagedGeometry?.placement,
      sizes: {
        ...stagedGeometry?.sizes,
        [axis]: {
          mode,
          px:
            px ??
            (axisDraft(axis).px ||
              String(clampLayerSize(measure()?.[axis] ?? 1))),
        },
      },
    });
  }
  function changePlacement(free: boolean) {
    const sizes = { ...stagedGeometry?.sizes };
    if (!free) {
      stage({ kind: "geometry", placement: null, sizes });
      return;
    }
    const measured = measure();
    if (!measured) {
      setError("Locate the instance on the Canvas before switching to Free.");
      return;
    }
    const look = { ...appearance };
    for (const axis of axes) {
      const size = sizes[axis];
      const modeKey = `${axis}Mode` as const;
      if (size?.mode === "inherit") {
        const root = definition?.nodes[0]?.appearance;
        const style = root?.style
          ? native.styles?.value?.[root.style]
          : undefined;
        look[modeKey] = root?.[modeKey] ?? style?.[modeKey];
        look[axis] = root?.[axis] ?? style?.[axis];
      } else if (size) {
        look[modeKey] = size.mode;
        look[axis] = size.mode === "fixed" ? Number(size.px) : undefined;
      }
      if (
        designFreeSizingIssue({ [modeKey]: look[modeKey], [axis]: look[axis] })
      )
        sizes[axis] = {
          mode: "fixed",
          px: String(clampLayerSize(measured[axis])),
        };
    }
    stage({
      kind: "geometry",
      placement: { x: String(measured.x), y: String(measured.y) },
      sizes,
    });
  }
  const values: InstanceContentDraft =
    draft?.kind === "content" ? draft.values : {};
  const attributes = [
    ["fill", "Fill"],
    ["radius", "Corner radius"],
    ...(["heading", "text", "button", "input"].includes(layer.kind)
      ? [
          ["color", "Text color"],
          ["fontSize", "Font size"],
        ]
      : []),
  ] as [Exclude<ContentKey, "label">, string][];
  const contentFields = [["label", "Label"], ...attributes] as [
    ContentKey,
    string,
  ][];
  function buildOp(current: Draft): DesignComponentOp | undefined {
    const baseline = {
      instanceId,
      componentsRevision: current.componentsRevision,
    };
    if (current.kind === "reset")
      return { ...baseline, kind: "resetOverrides", scope: current.scope };
    if (current.kind === "content") {
      const content = instanceContentOverride(
        current.values,
        label,
        appearance,
      );
      return content
        ? { ...baseline, kind: "setOverride", nodeId, values: content }
        : undefined;
    }
    const rootSize: NonNullable<Geometry["rootSize"]> = {};
    for (const axis of axes) {
      const next = current.sizes[axis];
      if (!next) continue;
      const existing = instance.rootSize?.[axis];
      const value =
        next.mode === "inherit"
          ? null
          : next.mode === "fixed"
            ? { mode: "fixed" as const, px: Number(next.px) }
            : { mode: next.mode };
      if (JSON.stringify(existing ?? null) !== JSON.stringify(value))
        rootSize[axis] = value;
    }
    const geometryPlacement = current.placement
      ? {
          mode: "free" as const,
          x:
            current.placement.x === ""
              ? Number.NaN
              : Number(current.placement.x),
          y:
            current.placement.y === ""
              ? Number.NaN
              : Number(current.placement.y),
        }
      : current.placement;
    const changedPlacement =
      geometryPlacement !== undefined &&
      JSON.stringify(geometryPlacement) !==
        JSON.stringify(layer.placement ?? null);
    if (!changedPlacement && !Object.keys(rootSize).length) return undefined;
    return {
      ...baseline,
      kind: "setInstanceGeometry",
      layoutRevision: current.layoutRevision,
      ...(Object.keys(rootSize).length > 0 && { rootSize }),
      ...(changedPlacement && { placement: geometryPlacement }),
    };
  }
  const save = async () => {
    if (labelDraft?.owner === "properties" && !unavailable)
      return labelDraft.save();
    if (!draft || unavailable) return;
    const operation = buildOp(draft);
    if (!operation) {
      stage();
      return;
    }
    const parsed = DesignComponentOpSchema.safeParse(operation);
    if (!parsed.success) {
      setError(
        parsed.error.issues[0]?.message ?? "Enter valid component properties.",
      );
      return;
    }
    const intent =
      retry.current ??
      designIntent(
        {
          baseVersion: draft.baseVersion,
          componentOp: parsed.data,
        },
        "properties",
        { artboard: selected.boardId, ids: [layer.id] },
      );
    try {
      const saved = await commit.submit(intent);
      retry.current = undefined;
      setDraft(undefined);
      onDirty(false);
      onSaved(saved.version);
    } catch {
      retry.current = intent;
    }
  };
  return (
    <form
      aria-label="Instance properties"
      className="grid gap-4 py-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 ||
          (!draft && labelDraft?.owner !== "properties") ||
          commit.status === "saving"
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        if (labelDraft?.owner === "properties") labelDraft.cancel();
        else stage();
      }}
    >
      <section aria-label="Component link" className="grid gap-2">
        <p className="text-sm font-medium">
          {definition?.name ?? "Linked component"}
        </p>
        {editable && (
          <div className="flex flex-wrap gap-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={unavailable || !!draft || !!labelDraft}
              onClick={(event) => editMain(event.currentTarget)}
            >
              Edit Main
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={unavailable || !!draft || !!labelDraft}
              onClick={detach}
            >
              Detach instance
            </Button>
          </div>
        )}
      </section>
      {isRoot && (
        <fieldset
          className="grid gap-2 border-t border-border pt-2"
          disabled={!canChange("geometry")}
        >
          <legend className="text-xs font-semibold">Instance geometry</legend>
          <label className="grid gap-1 text-sm">
            Position
            <select
              className={inputClass}
              value={placement ? "free" : "flow"}
              onChange={(event) =>
                changePlacement(event.currentTarget.value === "free")
              }
            >
              <option value="flow">Flow</option>
              <option value="free">Free</option>
            </select>
          </label>
          {placement && (
            <div className="grid grid-cols-2 gap-2">
              {(["x", "y"] as const).map((axis) => (
                <label key={axis} className="grid gap-1 text-sm">
                  {axis.toUpperCase()} (px)
                  <input
                    className={inputClass}
                    type="number"
                    min="-100000"
                    max="100000"
                    required
                    value={String(placement[axis])}
                    onChange={(event) =>
                      stage({
                        kind: "geometry",
                        sizes: stagedGeometry?.sizes ?? {},
                        placement: {
                          x: String(placement.x),
                          y: String(placement.y),
                          [axis]: event.currentTarget.value,
                        },
                      })
                    }
                  />
                </label>
              ))}
            </div>
          )}
          {axes.map((axis) => {
            const name = axis === "width" ? "Width" : "Height";
            const size = axisDraft(axis);
            return (
              <div key={axis} className="grid gap-1">
                <label className="grid gap-1 text-sm">
                  {name} sizing
                  <select
                    className={inputClass}
                    value={size.mode}
                    onChange={(event) =>
                      changeAxis(axis, event.currentTarget.value as AxisMode)
                    }
                  >
                    <option value="inherit">Inherit</option>
                    <option value="fixed">Fixed</option>
                    <option value="hug">Hug contents</option>
                    <option value="fill">Fill available space</option>
                  </select>
                </label>
                {size.mode === "fixed" && (
                  <label className="grid gap-1 text-sm">
                    {name} (px)
                    <input
                      className={inputClass}
                      type="number"
                      min="1"
                      max="4096"
                      required
                      value={size.px}
                      onChange={(event) =>
                        changeAxis(axis, "fixed", event.currentTarget.value)
                      }
                    />
                  </label>
                )}
              </div>
            );
          })}
        </fieldset>
      )}
      <fieldset
        className="grid gap-2 border-t border-border pt-2"
        disabled={unavailable || draft?.kind === "geometry"}
      >
        <legend className="text-xs font-semibold">Content overrides</legend>
        {contentFields.map(([key, name]) => {
          const own =
            key === "label" ? override?.label : override?.appearance?.[key];
          const resetting =
            draft?.kind === "reset" &&
            (draft.scope.kind === "instance" ||
              !draft.scope.keys ||
              draft.scope.keys.includes(key));
          return (
            <div
              key={key}
              className="grid grid-cols-[1fr_auto] items-end gap-1"
            >
              <label className="grid gap-1 text-sm">
                {name}
                <span className="text-xs text-muted-foreground">
                  {resetting
                    ? "Will inherit"
                    : own !== undefined
                      ? "Overridden"
                      : "Inherited"}
                </span>
                <input
                  className={inputClass}
                  type={
                    key === "radius" || key === "fontSize" ? "number" : "text"
                  }
                  min={
                    key === "radius" ? 0 : key === "fontSize" ? 8 : undefined
                  }
                  max={
                    key === "radius"
                      ? 256
                      : key === "fontSize"
                        ? 160
                        : undefined
                  }
                  maxLength={key === "label" ? 160 : undefined}
                  disabled={draft?.kind === "reset"}
                  value={
                    labelDraft?.values[key] ??
                    values[key] ??
                    String(key === "label" ? label : (appearance?.[key] ?? ""))
                  }
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    if (onContentChange && !draft) onContentChange(key, value);
                    else
                      stage({
                        kind: "content",
                        values: { ...values, [key]: value },
                      });
                  }}
                />
              </label>
              {editable && own !== undefined && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`Reset ${name.toLowerCase()} override`}
                  disabled={!!labelDraft || draft?.kind === "content"}
                  onClick={() =>
                    stage({
                      kind: "reset",
                      scope: {
                        kind: "member",
                        nodeId,
                        keys: [
                          ...new Set([
                            ...(draft?.kind === "reset" &&
                            draft.scope.kind === "member"
                              ? (draft.scope.keys ?? [])
                              : []),
                            key,
                          ]),
                        ],
                      },
                    })
                  }
                >
                  Reset
                </Button>
              )}
            </div>
          );
        })}
        {editable && (
          <div className="flex flex-wrap gap-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={!override || !!labelDraft || draft?.kind === "content"}
              onClick={() =>
                stage({ kind: "reset", scope: { kind: "member", nodeId } })
              }
            >
              Reset layer overrides
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={
                !Object.keys(instance.overrides).length ||
                !!labelDraft ||
                draft?.kind === "content"
              }
              onClick={() =>
                stage({ kind: "reset", scope: { kind: "instance" } })
              }
            >
              Reset all overrides
            </Button>
          </div>
        )}
      </fieldset>
      {(error ||
        (draft && commit.intent?.source === "properties" && commit.error)) && (
        <p role="alert" className="text-sm text-destructive">
          {error || commit.error}
        </p>
      )}
      {draft && commit.status === "conflict" && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            retry.current = undefined;
            setDraft({ ...draft, ...revisions });
            commit.clearError("properties");
          }}
        >
          Use current version as base
        </Button>
      )}
      {labelDraft?.owner === "properties" && labelDraft.error && (
        <p role="alert" className="text-sm text-destructive">
          {labelDraft.error}
        </p>
      )}
      {labelDraft?.owner === "properties" && labelDraft.conflict && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={labelDraft.rebase}
        >
          Use current version as base
        </Button>
      )}
      {(draft || labelDraft?.owner === "properties") && (
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={commit.status === "saving"}
            onClick={() => (labelDraft ? labelDraft.cancel() : stage())}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={
              unavailable ||
              (labelDraft
                ? !!labelDraft.conflict
                : commit.status === "conflict")
            }
          >
            Save
          </Button>
        </div>
      )}
      {!draft && !labelDraft && editable && commit.saved?.undoable && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={unavailable || !!commit.undoDisabledReason}
          title={commit.undoDisabledReason}
          onClick={() => {
            void commit
              .undo()
              ?.then(({ version }) => onSaved(version))
              .catch(() => undefined);
          }}
        >
          Undo v{commit.saved.version}
        </Button>
      )}
    </form>
  );
}
