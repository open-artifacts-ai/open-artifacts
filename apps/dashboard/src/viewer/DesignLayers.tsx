import type { DesignSource } from "@oa/shared";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@oa/ui/shadcn";
import { Layers } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { type Artboard, orderLayers } from "./designGeometry";

type Layer = Artboard["elements"][number];

export function DesignLayers({
  board,
  labels,
  selected,
  selectedIds,
  select,
  changeParent,
  move,
  remove,
  duplicate,
  confirm,
  restoreKeyboardFocus,
  setConfirm,
}: {
  board: Artboard;
  labels: NonNullable<DesignSource["native"]>["elements"];
  selected?: Layer;
  selectedIds: readonly string[];
  select: (id: string, extend?: boolean) => void;
  changeParent?: (parentId?: string) => void;
  move?: (direction: -1 | 1) => void;
  remove?: () => Promise<boolean>;
  duplicate?: () => void;
  confirm: boolean;
  restoreKeyboardFocus: () => boolean;
  setConfirm: (open: boolean) => void;
}) {
  const confirmationTitle = useRef<HTMLHeadingElement>(null);
  const [layersOpen, setLayersOpen] = useState(false);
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
        {children.map((layer) => (
          <li key={layer.id}>
            <Button
              type="button"
              size="sm"
              variant={selectedIds.includes(layer.id) ? "secondary" : "ghost"}
              aria-pressed={selectedIds.includes(layer.id)}
              className="w-full min-w-0 justify-between"
              onClick={(event) => select(layer.id, event.shiftKey)}
            >
              <span className="truncate">
                {labels[layer.id]?.value ?? layer.kind}
              </span>
              <span className="shrink-0 capitalize text-muted-foreground">
                {layer.kind}
              </span>
            </Button>
            {drawList(layer.id)}
          </li>
        ))}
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
    (layer) => layer.parentId === selected?.parentId,
  );
  const order = siblings.findIndex((layer) => layer.id === selected?.id);
  return (
    <>
      <Popover open={layersOpen} onOpenChange={setLayersOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            aria-label="Layers"
            title="Layers"
            className="max-sm:w-9 max-sm:p-0"
          >
            <Layers />
            <span className="hidden sm:inline">Layers</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent
          onCloseAutoFocus={(event) => {
            if (confirm) event.preventDefault();
          }}
          align="start"
          className="w-72 max-w-[calc(100vw-2rem)] p-2"
        >
          <section
            className="max-h-64 overflow-auto"
            aria-label={`${board.name} layers`}
          >
            {drawList() ?? (
              <p className="p-2 text-sm text-muted-foreground">
                No layers on this Artboard.
              </p>
            )}
          </section>
          {selected && changeParent && (
            <div className="mt-2 grid gap-2 border-t border-border pt-2">
              <label className="grid gap-1 text-sm">
                Parent layer
                <select
                  name="parent-layer"
                  aria-label="Parent layer"
                  className="h-9 min-w-0 rounded-md border border-input bg-background px-2"
                  value={selected.parentId ?? ""}
                  onChange={(event) =>
                    changeParent(event.currentTarget.value || undefined)
                  }
                >
                  <option value="">Artboard</option>
                  {board.elements
                    .filter(
                      ({ id, kind }) =>
                        kind === "container" && !excludedParents.has(id),
                    )
                    .map(({ id }) => (
                      <option key={id} value={id}>
                        {labels[id]?.value ?? "Container"}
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
                  Move up
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={order >= siblings.length - 1}
                  onClick={() => move?.(1)}
                >
                  Move down
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!remove}
                  onClick={() => {
                    setLayersOpen(false);
                    setConfirm(true);
                  }}
                >
                  Remove
                </Button>
              </div>
            </div>
          )}
        </PopoverContent>
      </Popover>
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
              if (restoreKeyboardFocus()) event.preventDefault();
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
              Remove {labels[selected.id]?.value ?? selected.kind}?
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
