import type { DesignElementKind } from "@oa/shared";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@oa/ui/shadcn";
import {
  Circle,
  Code2,
  Copy,
  Frame,
  Hand,
  MapPin,
  MoreHorizontal,
  MousePointer2,
  Play,
  Shapes,
  Square,
  Trash2,
  Type,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { DesignToolHint, designIcon } from "./DesignWorkspaceControls";
import type { Artboard } from "./designGeometry";

export function DesignCanvasToolbar({
  selectedArtboard,
  addArtboard,
  addDisabled,
  duplicateArtboard,
  duplicateDisabled,
  duplicateDisabledReason,
  deleteArtboard,
  addElement,
  addElementDisabled,
  hand,
  setHand,
  chrome,
}: {
  selectedArtboard?: string;
  addArtboard?: (device: Artboard["device"]) => Promise<void>;
  addDisabled: boolean;
  duplicateArtboard?: () => Promise<void>;
  duplicateDisabled: boolean;
  duplicateDisabledReason?: string;
  deleteArtboard?: {
    name: string;
    remove: () => Promise<boolean>;
    disabled: boolean;
    open: boolean;
    restoreKeyboardFocus: (restore?: boolean) => boolean;
    setOpen: (open: boolean) => void;
  };
  addElement?: (kind: DesignElementKind) => Promise<void>;
  addElementDisabled: boolean;
  hand: boolean;
  setHand: (value: boolean) => void;
  /** HTML artboard chrome: labelled pill buttons plus the zoom, Present and Ask slots. */
  chrome?: {
    zoom: ReactNode;
    onPresent?: () => void;
    /** Edit source for the selected HTML Artboard (#4539). */
    editSource?: {
      onToggle: () => void;
      active: boolean;
      disabled: boolean;
      title?: string;
    };
    ask?: ReactNode;
    /** #4540: the Pin tool, for a viewer who may comment. */
    pin?: { on: boolean; set: (on: boolean) => void };
  };
}) {
  const insertTrigger = useRef<HTMLButtonElement>(null);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const [deleting, setDeleting] = useState(false);
  const [restoreInsertFocus, setRestoreInsertFocus] = useState(false);
  const [deleteDialogClosed, setDeleteDialogClosed] = useState(false);
  const confirmingDelete = useRef(false);
  const frameTools = addArtboard
    ? "Artboard and container"
    : "Insert container";
  useEffect(() => {
    // The dialog can unmount as soon as the final board disappears. Wait for
    // its focus scope to close as well as for the saved source to be editable.
    const trigger = insertTrigger.current;
    if (!restoreInsertFocus || !deleteDialogClosed || addDisabled || !trigger)
      return;
    trigger.focus();
    confirmingDelete.current = false;
    setRestoreInsertFocus(false);
  }, [restoreInsertFocus, deleteDialogClosed, addDisabled]);
  return (
    <fieldset
      className="flex min-w-0 items-center gap-1 border-0 p-0"
      aria-label="Canvas controls"
    >
      <fieldset
        aria-label="Canvas tools"
        className={`flex items-center gap-1 border-0 p-0${chrome ? " shrink-0" : " min-w-0 max-w-full"}`}
      >
        {chrome ? (
          <button
            type="button"
            className="oa-fb-btn"
            data-design-tool="select"
            title="Select (V)"
            aria-keyshortcuts="V"
            aria-pressed={!hand && !chrome.pin?.on}
            onClick={() => {
              chrome.pin?.set(false);
              setHand(false);
            }}
          >
            <MousePointer2 {...designIcon} aria-hidden="true" />
            <span className="oa-fb-label">Select</span>
          </button>
        ) : (
          <Button
            size="icon"
            variant={hand ? "ghost" : "secondary"}
            className="group/tool relative size-10 aria-pressed:bg-[var(--oa-accent-soft)] aria-pressed:text-[var(--oa-accent-fg)]"
            aria-label="Select"
            title="Select (V)"
            aria-keyshortcuts="V"
            aria-pressed={!hand}
            onClick={() => setHand(false)}
          >
            <MousePointer2 {...designIcon} />
            <DesignToolHint>Select (V)</DesignToolHint>
          </Button>
        )}
        {(addArtboard || addElement) && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                ref={insertTrigger}
                className="group/tool relative size-10"
                aria-label={frameTools}
                title={
                  addDisabled && addElementDisabled
                    ? "Resolve the current change before inserting"
                    : frameTools
                }
              >
                <Frame {...designIcon} />
                <DesignToolHint>
                  {addDisabled && addElementDisabled
                    ? "Resolve the current change before inserting"
                    : frameTools}
                </DesignToolHint>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side="top"
              align="start"
              className="data-[state=open]:animate-none!"
            >
              {addArtboard &&
                (["desktop", "mobile"] as const).map((device) => (
                  <DropdownMenuItem
                    key={device}
                    disabled={addDisabled}
                    onSelect={() => {
                      setHand(false);
                      void addArtboard(device);
                    }}
                  >
                    {device === "desktop" ? "Desktop" : "Mobile"} Artboard
                  </DropdownMenuItem>
                ))}
              <DropdownMenuItem
                disabled={addElementDisabled}
                onSelect={() => {
                  setHand(false);
                  void addElement?.("container");
                }}
              >
                Container
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {addElement &&
          (
            [
              {
                name: "Text",
                icon: Type,
                groups: [{ label: "Text", kinds: ["heading", "text"] }],
              },
              {
                name: "Shapes and controls",
                icon: Shapes,
                groups: [
                  { label: "Shapes", kinds: ["rectangle", "ellipse"] },
                  {
                    label: "Controls and media",
                    kinds: ["button", "input", "image"],
                  },
                ],
              },
            ] as const
          ).map(({ name, icon: Icon, groups }) => (
            <DropdownMenu key={name}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="group/tool relative size-10"
                  aria-label={name}
                  title={
                    addElementDisabled
                      ? "Add or select an Artboard and resolve any unsaved Canvas change"
                      : name
                  }
                >
                  <Icon {...designIcon} />
                  <DesignToolHint>
                    {addElementDisabled
                      ? "Select an Artboard or resolve the Canvas change"
                      : name}
                  </DesignToolHint>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                side="top"
                align="start"
                className="data-[state=open]:animate-none!"
              >
                {groups.map(({ label, kinds }, index) => (
                  <DropdownMenuGroup key={label} aria-label={label}>
                    {index > 0 && <DropdownMenuSeparator />}
                    {groups.length > 1 && (
                      <DropdownMenuLabel>{label}</DropdownMenuLabel>
                    )}
                    {kinds.map((kind) => (
                      <DropdownMenuItem
                        key={kind}
                        disabled={addElementDisabled}
                        onSelect={() => {
                          setHand(false);
                          void addElement(kind);
                        }}
                      >
                        {kind === "rectangle" && <Square {...designIcon} />}
                        {kind === "ellipse" && <Circle {...designIcon} />}
                        {kind[0].toUpperCase() + kind.slice(1)}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuGroup>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ))}
        {chrome ? (
          <button
            type="button"
            className="oa-fb-btn"
            data-design-tool="hand"
            title="Pan Canvas (H, Escape to exit)"
            aria-label="Pan Canvas"
            aria-keyshortcuts="H"
            aria-pressed={hand}
            onClick={() => setHand(true)}
          >
            <Hand {...designIcon} aria-hidden="true" />
            <span className="oa-fb-label">Hand</span>
          </button>
        ) : (
          <Button
            size="icon"
            variant={hand ? "secondary" : "ghost"}
            className="group/tool relative size-10 aria-pressed:bg-[var(--oa-accent-soft)] aria-pressed:text-[var(--oa-accent-fg)]"
            aria-label="Pan Canvas"
            aria-pressed={hand}
            title="Pan Canvas (H, Escape to exit)"
            aria-keyshortcuts="H"
            onClick={() => setHand(true)}
          >
            <Hand {...designIcon} />
            <DesignToolHint>Pan Canvas (H)</DesignToolHint>
          </Button>
        )}
        {chrome?.pin && (
          <button
            type="button"
            className="oa-fb-btn"
            data-design-tool="pin"
            title="Pin a comment (Escape to exit)"
            aria-label="Pin"
            aria-pressed={chrome.pin.on}
            onClick={() => {
              setHand(false);
              chrome.pin?.set(true);
            }}
          >
            <MapPin {...designIcon} aria-hidden="true" />
            <span className="oa-fb-label">Pin</span>
          </button>
        )}
      </fieldset>
      {chrome && (
        <>
          <span className="oa-fb-sep" aria-hidden="true" />
          {chrome.zoom}
          {chrome.onPresent && (
            <button
              type="button"
              className="oa-fb-btn"
              data-design-tool="present"
              onClick={chrome.onPresent}
            >
              <Play {...designIcon} aria-hidden="true" />
              <span className="oa-fb-label">Present</span>
            </button>
          )}
          {chrome.editSource && (
            <button
              type="button"
              className="oa-fb-btn"
              data-design-tool="edit-source"
              aria-pressed={chrome.editSource.active}
              disabled={chrome.editSource.disabled}
              aria-label="Edit source"
              title={chrome.editSource.title ?? "Edit source"}
              onClick={chrome.editSource.onToggle}
            >
              <Code2 {...designIcon} aria-hidden="true" />
              <span className="oa-fb-label">Edit source</span>
            </button>
          )}
          {chrome.ask && (
            <>
              <span className="oa-fb-sep" aria-hidden="true" />
              {chrome.ask}
            </>
          )}
        </>
      )}
      {selectedArtboard && (duplicateArtboard || deleteArtboard) && (
        <div className="flex items-center gap-1">
          <span className="mx-0.5 h-5 w-px bg-border" aria-hidden="true" />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="group/tool relative size-10"
                ref={actionsTrigger}
                aria-label="Artboard actions"
                title="Artboard actions"
                disabled={
                  (!duplicateArtboard || duplicateDisabled) &&
                  (!deleteArtboard || deleteArtboard.disabled)
                }
              >
                <MoreHorizontal {...designIcon} />
                <DesignToolHint>Artboard actions</DesignToolHint>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side="top"
              align="end"
              className="data-[state=open]:animate-none!"
              onCloseAutoFocus={(event) => {
                if (deleteArtboard?.open) event.preventDefault();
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
                  {duplicateDisabledReason && (
                    <span className="text-xs text-muted-foreground">
                      {duplicateDisabledReason}
                    </span>
                  )}
                </DropdownMenuItem>
              )}
              {deleteArtboard && (
                <DropdownMenuItem
                  disabled={deleteArtboard.disabled}
                  onSelect={() => {
                    deleteArtboard.setOpen(true);
                  }}
                >
                  <Trash2 /> Delete Artboard
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      {deleteArtboard && (
        <Dialog
          open={deleteArtboard.open}
          onOpenChange={(open) => {
            if (deleting) return;
            deleteArtboard.setOpen(open);
          }}
        >
          <DialogContent
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (confirmingDelete.current) {
                deleteArtboard.restoreKeyboardFocus(false);
                setDeleteDialogClosed(true);
                return;
              }
              if (!deleteArtboard.restoreKeyboardFocus())
                (actionsTrigger.current ?? insertTrigger.current)?.focus();
            }}
          >
            <DialogTitle>Delete {deleteArtboard.name}?</DialogTitle>
            <DialogDescription>
              This removes its layers and incoming prototype links. You can undo
              this in Properties.
            </DialogDescription>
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
                  confirmingDelete.current = true;
                  setDeleteDialogClosed(false);
                  setDeleting(true);
                  const saved = await deleteArtboard.remove();
                  if (!saved) confirmingDelete.current = false;
                  setDeleting(false);
                  deleteArtboard.setOpen(false);
                  if (saved) setRestoreInsertFocus(true);
                }}
              >
                {deleting ? "Deleting…" : "Delete Artboard"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </fieldset>
  );
}
