import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@oa/ui/shadcn";
import { GripVertical } from "lucide-react";
import { type ComponentProps, type ReactNode, useRef, useState } from "react";
import { type Artboard, orderLayers } from "./designGeometry";

type Layer = Artboard["elements"][number];

export function DesignLayers({
  board,
  labelOf,
  validParentIds,
  requireParent,
  structureBlocked,
  selected,
  selectedIds,
  select,
  changeParent,
  parentDisabled,
  move,
  reorderHandle,
  remove,
  duplicate,
  duplicateReason,
  confirm,
  restoreKeyboardFocus,
  setConfirm,
}: {
  board: Artboard;
  labelOf: (id: string) => string | null | undefined;
  validParentIds?: ReadonlySet<string>;
  requireParent?: boolean;
  structureBlocked?: string;
  selected?: Layer;
  selectedIds: readonly string[];
  select: (id: string, extend?: boolean) => void;
  changeParent?: (parentId?: string) => void;
  parentDisabled?: boolean;
  reorderHandle?: (id: string) => ComponentProps<"button"> | undefined;
  move?: (direction: -1 | 1) => void;
  remove?: () => Promise<boolean>;
  duplicate?: () => void;
  duplicateReason?: string;
  confirm: boolean;
  restoreKeyboardFocus: () => boolean;
  setConfirm: (open: boolean) => void;
}) {
  const removeTrigger = useRef<HTMLButtonElement>(null);
  const confirmationTitle = useRef<HTMLHeadingElement>(null);
  const [removing, setRemoving] = useState(false);
  const drawList = (parentId?: string): ReactNode => {
    const children = board.elements.filter(
      (layer) => layer.parentId === parentId,
    );
    if (!children.length) return null;
    return (
      <ul
        className={`m-0 list-none ${parentId ? "ml-2 border-l border-border pl-2" : "p-0"}`}
      >
        {children.map((layer) => {
          const handle = reorderHandle?.(layer.id);
          return (
            <li key={layer.id}>
              <div className="flex items-center">
                <Button
                  type="button"
                  size="sm"
                  variant={
                    selectedIds.includes(layer.id) ? "secondary" : "ghost"
                  }
                  data-design-layer-row={layer.id}
                  aria-pressed={selectedIds.includes(layer.id)}
                  className="w-full min-w-0 justify-between aria-pressed:bg-[var(--oa-accent-soft)] aria-pressed:text-[var(--oa-accent-fg)]"
                  onClick={(event) => select(layer.id, event.shiftKey)}
                >
                  <span className="truncate">
                    {labelOf(layer.id) ?? layer.kind}
                  </span>
                  <span className="shrink-0 capitalize text-muted-foreground">
                    {layer.placement ? "Free" : layer.kind}
                  </span>
                </Button>
                {handle && (
                  <Button
                    {...handle}
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-10 shrink-0 touch-none cursor-grab"
                    aria-label={`Reorder ${labelOf(layer.id) ?? layer.kind}`}
                  >
                    <GripVertical size={22} strokeWidth={1.75} aria-hidden />
                  </Button>
                )}
              </div>
              {drawList(layer.id)}
            </li>
          );
        })}
      </ul>
    );
  };
  const excludedParents = selected
    ? new Set([
        selected.id,
        ...orderLayers(board.elements, selected.id).map(({ id }) => id),
      ])
    : new Set<string>();
  const siblings = board.elements.filter(
    (layer) =>
      layer.parentId === selected?.parentId &&
      !!selected?.placement === !!layer.placement,
  );
  const order = siblings.findIndex((layer) => layer.id === selected?.id);
  return (
    <>
      <section className="pl-3" aria-label={`${board.name} layers`}>
        {drawList()}
      </section>
      {selected && structureBlocked && (
        <p className="mt-2 text-xs text-muted-foreground">{structureBlocked}</p>
      )}
      {selected && changeParent && (
        <div className="mt-2 grid gap-2 border-t border-border pt-2">
          <label className="grid gap-1 text-sm">
            Parent layer
            <select
              name="parent-layer"
              aria-label="Parent layer"
              disabled={parentDisabled}
              className="h-9 min-w-0 rounded-md border border-input bg-background px-2"
              value={selected.parentId ?? ""}
              onChange={(event) =>
                changeParent(event.currentTarget.value || undefined)
              }
            >
              {!requireParent && <option value="">Artboard</option>}
              {board.elements
                .filter(
                  ({ id, kind }) =>
                    kind === "container" &&
                    !excludedParents.has(id) &&
                    (!validParentIds || validParentIds.has(id)),
                )
                .map(({ id }) => (
                  <option key={id} value={id}>
                    {labelOf(id) ?? "Container"}
                  </option>
                ))}
            </select>
          </label>
          <div className="flex flex-wrap gap-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!duplicate}
              title={duplicateReason}
              onClick={duplicate}
            >
              Duplicate layer
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={order < 1}
              onClick={() => move?.(-1)}
            >
              {selected.placement ? "Send backward" : "Move up"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={order >= siblings.length - 1}
              onClick={() => move?.(1)}
            >
              {selected.placement ? "Bring forward" : "Move down"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              ref={removeTrigger}
              disabled={!remove}
              onClick={() => {
                setConfirm(true);
              }}
            >
              Remove
            </Button>
          </div>
        </div>
      )}
      {selected && (
        <Dialog
          open={confirm}
          onOpenChange={(open) => {
            if (removing) return;
            setConfirm(open);
            if (!open) select(selected.id);
          }}
        >
          <DialogContent
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (!restoreKeyboardFocus()) removeTrigger.current?.focus();
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || removing) return;
              event.preventDefault();
              event.stopPropagation();
              setConfirm(false);
              select(selected.id);
            }}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              confirmationTitle.current?.focus();
            }}
          >
            <DialogTitle ref={confirmationTitle} tabIndex={-1}>
              Remove {labelOf(selected.id) ?? selected.kind}?
            </DialogTitle>
            <DialogDescription>
              This removes the selected layer and{" "}
              {orderLayers(board.elements, selected.id).length} child layers.
              You can restore them with Undo in Properties.
            </DialogDescription>
            <Button
              variant="destructive"
              disabled={removing}
              onClick={async () => {
                setRemoving(true);
                try {
                  await remove?.();
                  setConfirm(false);
                } finally {
                  setRemoving(false);
                }
              }}
            >
              {removing ? "Removing…" : "Remove layers"}
            </Button>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
