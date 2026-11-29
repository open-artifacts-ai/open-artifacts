import { type DesignElementKind, DesignElementKindSchema } from "@oa/shared";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@oa/ui/shadcn";
import {
  ChevronDown,
  Copy,
  Hand,
  LayoutGrid,
  Maximize,
  Minus,
  MoreHorizontal,
  MousePointer2,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Artboard } from "./designGeometry";

export function DesignCanvasToolbar({
  artboards,
  selectedArtboard,
  onFocusArtboard,
  addArtboard,
  addDisabled,
  duplicateArtboard,
  duplicateDisabled,
  deleteArtboard,
  artboardPreview,
  addElement,
  addElementDisabled,
  layers,
  hand,
  setHand,
  scale,
  zoom,
  onFit,
}: {
  artboards: Artboard[];
  selectedArtboard?: string;
  onFocusArtboard: (id: string) => void;
  addArtboard?: (device: Artboard["device"]) => Promise<void>;
  addDisabled: boolean;
  duplicateArtboard?: () => Promise<void>;
  duplicateDisabled: boolean;
  deleteArtboard?: {
    name: string;
    remove: () => Promise<boolean>;
    disabled: boolean;
  };
  artboardPreview?: { title: string; url: string; sandbox: string };
  addElement?: (kind: DesignElementKind) => Promise<void>;
  addElementDisabled: boolean;
  layers?: ReactNode;
  hand: boolean;
  setHand: (value: boolean) => void;
  scale: number;
  zoom: (factor: number) => void;
  onFit: () => void;
}) {
  const insertTrigger = useRef<HTMLButtonElement>(null);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const previewTitle = useRef<HTMLHeadingElement>(null);
  const [listOpen, setListOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState(false);
  const [restoreInsertFocus, setRestoreInsertFocus] = useState(false);
  useEffect(() => {
    // Deleting the final board unmounts its dialog while saving still disables
    // Insert. Restore focus only after the persistent trigger is available.
    if (!restoreInsertFocus || addDisabled || deleting) return;
    insertTrigger.current?.focus();
    setRestoreInsertFocus(false);
  }, [restoreInsertFocus, addDisabled, deleting]);
  return (
    <fieldset
      className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-0 p-0"
      aria-label="Canvas controls"
    >
      <fieldset
        aria-label="Canvas tools"
        className="flex min-w-0 max-w-full items-center gap-1 border-0 p-0"
      >
        {(addArtboard || addElement) && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="default"
                ref={insertTrigger}
                disabled={addDisabled && addElementDisabled}
              >
                <Plus aria-hidden="true" /> Insert <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="data-[state=open]:animate-none!"
            >
              {addArtboard && (
                <>
                  <DropdownMenuItem
                    disabled={addDisabled}
                    onSelect={() => {
                      setHand(false);
                      void addArtboard("desktop");
                    }}
                  >
                    Desktop Artboard
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={addDisabled}
                    onSelect={() => {
                      setHand(false);
                      void addArtboard("mobile");
                    }}
                  >
                    Mobile Artboard
                  </DropdownMenuItem>
                </>
              )}
              {addElement &&
                DesignElementKindSchema.options.map((kind) => (
                  <DropdownMenuItem
                    key={kind}
                    disabled={addElementDisabled}
                    onSelect={() => {
                      setHand(false);
                      void addElement(kind);
                    }}
                  >
                    {kind[0].toUpperCase() + kind.slice(1)}
                  </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <Button
          size="icon"
          variant={hand ? "ghost" : "secondary"}
          aria-label="Select"
          title="Select"
          aria-pressed={!hand}
          onClick={() => setHand(false)}
        >
          <MousePointer2 />
        </Button>
        <Button
          size="icon"
          variant={hand ? "secondary" : "ghost"}
          aria-label="Pan Canvas"
          aria-pressed={hand}
          title="Pan Canvas"
          onClick={() => setHand(true)}
        >
          <Hand />
        </Button>
      </fieldset>
      {selectedArtboard && (duplicateArtboard || deleteArtboard) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              ref={actionsTrigger}
              aria-label="Artboard actions"
              title="Artboard actions"
              disabled={
                (!duplicateArtboard || duplicateDisabled) &&
                (!deleteArtboard || deleteArtboard.disabled)
              }
            >
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="data-[state=open]:animate-none!"
            onCloseAutoFocus={(event) => {
              if (deleteOpen) event.preventDefault();
            }}
          >
            {duplicateArtboard && (
              <DropdownMenuItem
                disabled={duplicateDisabled}
                onSelect={() => {
                  setHand(false);
                  void duplicateArtboard();
                }}
              >
                <Copy /> Duplicate Artboard
              </DropdownMenuItem>
            )}
            {deleteArtboard && (
              <DropdownMenuItem
                disabled={deleteArtboard.disabled}
                onSelect={() => {
                  setDeleteError(false);
                  setDeleteOpen(true);
                }}
              >
                <Trash2 /> Delete Artboard
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {selectedArtboard && artboards.length > 0 && (
        <Dialog>
          <DialogTrigger asChild>
            <Button
              variant="outline"
              disabled={!artboardPreview}
              title="Preview Artboard"
              className="max-sm:w-9 max-sm:p-0"
            >
              <Play aria-hidden="true" className="sm:hidden" />
              <span className="sr-only sm:not-sr-only">Preview Artboard</span>
            </Button>
          </DialogTrigger>
          {artboardPreview && (
            <DialogContent
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                previewTitle.current?.focus();
              }}
              className="inset-0 m-auto flex h-[85dvh] max-w-[calc(100vw-2rem)] translate-x-0 translate-y-0 flex-col gap-3 data-[state=open]:animate-none sm:max-w-5xl"
            >
              <DialogTitle ref={previewTitle} tabIndex={-1}>
                {artboardPreview.title}
              </DialogTitle>
              <iframe
                className="min-h-0 w-full flex-1 rounded-md border bg-background"
                title={`Preview of ${artboardPreview.title}`}
                sandbox={artboardPreview.sandbox}
                src={artboardPreview.url}
              />
            </DialogContent>
          )}
        </Dialog>
      )}
      {deleteArtboard && (
        <Dialog
          open={deleteOpen}
          onOpenChange={(open) => {
            if (deleting) return;
            setDeleteOpen(open);
            setDeleteError(false);
          }}
        >
          <DialogContent
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              (actionsTrigger.current ?? insertTrigger.current)?.focus();
            }}
          >
            <DialogTitle>Delete {deleteArtboard.name}?</DialogTitle>
            <DialogDescription>
              This removes its layers and incoming prototype links. You can undo
              this in Properties.
            </DialogDescription>
            {deleteError && (
              <p role="alert" className="text-sm text-destructive">
                Couldn't delete the Artboard. Try again.
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <DialogClose asChild>
                <Button variant="outline" disabled={deleting}>
                  Cancel
                </Button>
              </DialogClose>
              <Button
                variant="destructive"
                disabled={deleting}
                onClick={async () => {
                  setDeleting(true);
                  const saved = await deleteArtboard.remove();
                  setDeleting(false);
                  if (saved) {
                    setDeleteOpen(false);
                    setRestoreInsertFocus(true);
                  } else setDeleteError(true);
                }}
              >
                {deleting ? "Deleting…" : "Delete Artboard"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
      {layers}
      {artboards.length > 0 && (
        <Popover open={listOpen} onOpenChange={setListOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              aria-label="Artboards"
              title="Artboards"
              className="max-sm:w-9 max-sm:p-0"
            >
              <LayoutGrid className="sm:hidden" />
              <span className="hidden sm:inline">Artboards</span>
              <ChevronDown className="hidden sm:inline" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-64 max-w-[calc(100vw-2rem)] p-1 data-[state=closed]:animate-none"
          >
            <ul
              aria-label="Artboards"
              className="m-0 max-h-64 list-none overflow-auto p-0"
            >
              {artboards.map(({ id, name, device }) => (
                <li key={id}>
                  <Button
                    size="sm"
                    variant={id === selectedArtboard ? "secondary" : "ghost"}
                    className="w-full justify-between"
                    aria-pressed={id === selectedArtboard}
                    onClick={() => {
                      setHand(false);
                      onFocusArtboard(id);
                      setListOpen(false);
                    }}
                  >
                    <span className="truncate">{name}</span>
                    <span className="capitalize text-muted-foreground">
                      {device}
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          </PopoverContent>
        </Popover>
      )}
      <fieldset
        aria-label="Canvas view"
        className="flex min-w-0 shrink-0 items-center gap-1 border-0 border-l border-border py-0 pr-0 pl-2"
      >
        <Button
          size="icon"
          variant="ghost"
          aria-label="Zoom out"
          title="Zoom out"
          onClick={() => zoom(1 / 1.25)}
        >
          <Minus />
        </Button>
        <output className="min-w-10 text-center text-xs tabular-nums">
          {Math.max(1, Math.round(scale * 100))}%
        </output>
        <Button
          size="icon"
          variant="ghost"
          aria-label="Zoom in"
          title="Zoom in"
          onClick={() => zoom(1.25)}
        >
          <Plus />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          aria-label="Fit all Artboards"
          title="Fit all Artboards"
          onClick={onFit}
        >
          <Maximize />
        </Button>
      </fieldset>
    </fieldset>
  );
}
