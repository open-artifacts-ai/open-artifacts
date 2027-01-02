import { DOCS_UNIFY_MARKDOWN_FLAG } from "@oa/shared";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import { useCallback, useEffect, useRef, useState } from "react";
import { useFlag } from "../api/useFlag";
import { filesFromDrop, filterIgnored } from "./collect";
import { isExternalFileDrag } from "./fileDrag";
import { convertHeicPhotos } from "./heic";
import { KINDS_LINE, KINDS_LINE_UNIFIED } from "./openable";
import { UploadDialog } from "./UploadDialog";
import "./upload.css";
import { toast } from "../layout/toast";

/**
 * #4332: how long dragover may go quiet before the overlay is taken as stale.
 * Browsers may space dragovers up to ~550ms while the pointer holds still
 * (HTML spec: 350ms ± 200ms), so this sits well clear of that; a dragover
 * after it fires brings the overlay straight back.
 */
export const DRAG_SILENCE_MS = 1500;

const ASSISTANT_PANEL_SELECTOR =
  '[data-library-assistant-drop]:not([data-state="closed"]):not([hidden]), .oa-lib-panel:not([data-state="closed"]):not([hidden])';

const overPopover = (e: DragEvent) =>
  e.target instanceof Element && !!e.target.closest("[data-upload-popover]");

const overAssistant = (e: DragEvent) =>
  e.target instanceof Element && !!e.target.closest(ASSISTANT_PANEL_SELECTOR);

const hasOpenAssistant = () =>
  document.querySelector(ASSISTANT_PANEL_SELECTOR) !== null;

const UploadIcon = () => (
  <svg
    viewBox="0 0 16 16"
    width="22"
    height="22"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M8 11V2.5M4.5 6 8 2.5 11.5 6M2.5 10v3.5h11V10" />
  </svg>
);

const CompactUploadIcon = ({ size }: { size: number }) => (
  <svg
    viewBox="0 0 16 16"
    width={size}
    height={size}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M8 10.8V2.5M4.6 5.8 8 2.5l3.4 3.3M2.5 10.5v2.8h11v-2.8" />
  </svg>
);

const FOLDER_READ_ERROR =
  "Could not read that folder. Try Choose folder instead.";

/**
 * Window-level drop target plus a picker button; uploads create a new artifact. New
 * versions come only from agents. Takes `allowed` rather than calling useMe: a second
 * observer on a failed /me query would refetch it.
 */
export function DropZone({
  allowed,
  button = false,
  compact = false,
  spaceId,
  folderId,
  folderName,
  filePickerRef,
}: {
  /** Whether this user may publish here (signed in, not a guest, not capped). */
  allowed: boolean;
  button?: boolean;
  /** #4163: single `↑` icon button opening a dropzone popover. */
  compact?: boolean;
  /** Hosted: the space the upload dialog starts on. */
  spaceId?: string;
  /** #1499: file uploaded artifacts directly into this folder. */
  folderId?: string;
  /** #1499: display name of the target folder for the upload badge. */
  folderName?: string;
  /** Optional ref to trigger the hidden file picker externally (e.g. folder New menu). */
  filePickerRef?: React.RefObject<HTMLInputElement | null>;
}) {
  const enabled = allowed;
  const unifyMarkdown = useFlag(DOCS_UNIFY_MARKDOWN_FLAG);
  const kindsLine = unifyMarkdown ? KINDS_LINE_UNIFIED : KINDS_LINE;
  const [dragging, setDragging] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [popoverDragOver, setPopoverDragOver] = useState(false);
  const [dropReading, setDropReading] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);
  const popoverOpenRef = useRef(false);
  popoverOpenRef.current = popoverOpen;
  const setPopover = useCallback((next: boolean) => {
    popoverOpenRef.current = next;
    setPopoverOpen(next);
    if (!next) {
      setPopoverDragOver(false);
      setDropError(null);
    }
  }, []);
  const [batch, setBatch] = useState<{ n: number; files: File[] } | null>(null);
  const busy = useRef(false);
  busy.current = batch !== null || dropReading;
  const nextBatch = useRef(0);
  const start = useCallback(
    (picked: File[]) => {
      setPopover(false);
      if (picked.length === 0) return toast({ title: "No files to upload" });
      // #779: an iPhone photo is converted before the dialog sees it, so its
      // name, entry and title all read as the JPEG it becomes.
      void convertHeicPhotos(picked)
        .then(({ files: next, converted }) => {
          if (converted.length > 0)
            toast({
              title: `${converted.length} HEIC photo${converted.length === 1 ? "" : "s"} converted to JPEG`,
            });
          setBatch({ n: nextBatch.current++, files: next });
        })
        .catch(() => {
          toast({
            title: "Could not prepare files for upload",
            tone: "danger",
          });
        });
    },
    [setPopover],
  );
  const internalFilePicker = useRef<HTMLInputElement>(null);
  const filePicker = filePickerRef ?? internalFilePicker;
  const folderPicker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!enabled) return;
    let depth = 0; // dragenter/leave fire per child element, so count them
    const root = document.documentElement;
    let stuck: ReturnType<typeof setTimeout> | undefined;
    const reset = () => {
      clearTimeout(stuck);
      depth = 0;
      setDragging(false);
      root.classList.remove("oa-file-drag");
    };
    // dragover fires continuously during a drag; silence means the drag ended unseen.
    const arm = () => {
      clearTimeout(stuck);
      stuck = setTimeout(reset, DRAG_SILENCE_MS);
    };
    const show = () => {
      arm();
      setDragging(true);
      root.classList.add("oa-file-drag");
    };
    // #4332: the open popover is its own drop target, so no overlay over it;
    // the event is still cancelled first, or Chrome may take the drop.
    const onPopover = (e: DragEvent) =>
      popoverOpenRef.current && overPopover(e);
    // #6221: an open modal Library Assistant panel owns file drags; never cover
    // it with `.up-drop` or steal drops intended for the Assistant composer.
    const onAssistant = (e: DragEvent) =>
      overAssistant(e) || hasOpenAssistant();
    // Capture-phase guard: if `.up-drop` was already showing and a file drag
    // moves onto the Assistant panel (which stops propagation), clear `.up-drop`
    // before the panel handles it.
    const yieldToAssistant = (e: DragEvent) => {
      if (!isExternalFileDrag(e)) return;
      if (onAssistant(e) && depth > 0) reset();
    };
    const enter = (e: DragEvent) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
      if (onAssistant(e)) {
        if (depth > 0) reset();
        return;
      }
      if (onPopover(e)) return;
      depth++;
      show();
    };
    const leave = (e: DragEvent) => {
      if (!isExternalFileDrag(e)) return;
      if (onAssistant(e)) {
        if (depth > 0) reset();
        return;
      }
      if (--depth <= 0) reset();
    };
    const over = (e: DragEvent) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
      if (onAssistant(e)) {
        if (depth > 0) reset();
        return;
      }
      if (depth > 0) arm();
      else if (!onPopover(e)) {
        // The drag is still over the page after a silence reset or a
        // miscounted leave: bring the overlay back rather than drop blind.
        depth = 1;
        show();
      }
    };
    // Pointer events never fire mid-drag, so one means the overlay is stale.
    const stale = () => depth > 0 && reset();
    const drop = (e: DragEvent) => {
      if (!isExternalFileDrag(e) || !e.dataTransfer) return;
      e.preventDefault();
      reset();
      if (onAssistant(e)) return;
      if (busy.current)
        return toast({ title: "Finish the current upload first" });
      void filesFromDrop(e.dataTransfer).then(start, () => {
        toast({ title: FOLDER_READ_ERROR, tone: "danger" });
      });
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && reset();
    window.addEventListener("dragenter", yieldToAssistant, true);
    window.addEventListener("dragover", yieldToAssistant, true);
    window.addEventListener("drop", yieldToAssistant, true);
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", stale);
    window.addEventListener("mousemove", stale);
    return () => {
      window.removeEventListener("dragenter", yieldToAssistant, true);
      window.removeEventListener("dragover", yieldToAssistant, true);
      window.removeEventListener("drop", yieldToAssistant, true);
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
      window.removeEventListener("keydown", key);
      window.removeEventListener("pointerdown", stale);
      window.removeEventListener("mousemove", stale);
      reset();
    };
  }, [enabled, start]);

  if (!enabled) return null;
  const picked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = filterIgnored([...(e.target.files ?? [])]);
    e.target.value = "";
    start(f);
  };
  const onPopoverDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setPopoverDragOver(false);
    setDragging(false);
    document.documentElement.classList.remove("oa-file-drag");
    if (busy.current) {
      toast({ title: "Finish the current upload first" });
      return;
    }
    if (!e.dataTransfer) return;
    setDropError(null);
    setDropReading(true);
    try {
      const files = await filesFromDrop(e.dataTransfer);
      start(files);
    } catch {
      if (popoverOpenRef.current) {
        setDropError(FOLDER_READ_ERROR);
      } else {
        setDropError(null);
        toast({ title: FOLDER_READ_ERROR, tone: "danger" });
      }
    } finally {
      setDropReading(false);
    }
  };
  return (
    <>
      {button && compact && (
        <span className="up-buttons">
          <Popover open={popoverOpen} onOpenChange={setPopover}>
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      className="libv2-btn libv2-btn-icon libv2-btn-mob-icon"
                      aria-label="Upload files or folder"
                      aria-expanded={popoverOpen}
                      title="Upload files or folder"
                      data-upload-trigger-v2=""
                    >
                      <CompactUploadIcon size={15} />
                    </button>
                  </PopoverTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom" collisionPadding={8}>
                  Upload files or folder
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
            <PopoverContent
              align="end"
              sideOffset={6}
              collisionPadding={12}
              className="libv2-popover-host w-auto border-0 bg-transparent p-0 shadow-none"
              aria-label="Upload files or folder"
              data-upload-popover=""
            >
              <div className="libv2-popover libv2-upload-pop">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-[13px] font-semibold">
                    Upload to {folderName ?? "Library"}
                  </strong>
                  <button
                    type="button"
                    className="libv2-btn libv2-btn-ghost libv2-btn-xs"
                    aria-label="Close upload dialog"
                    onClick={() => setPopover(false)}
                  >
                    ×
                  </button>
                </div>
                {dropError && (
                  <div
                    className="libv2-drop-err"
                    role="alert"
                    data-upload-drop-error=""
                  >
                    {dropError}
                  </div>
                )}
                {/* biome-ignore lint/a11y/useSemanticElements: dropzone accepts drag-and-drop plus click/keyboard fallback */}
                <div
                  role="button"
                  tabIndex={0}
                  className="libv2-drop-target"
                  data-upload-dropzone=""
                  data-drag-over={popoverDragOver ? "true" : undefined}
                  aria-busy={dropReading || undefined}
                  onClick={() => {
                    setDropError(null);
                    filePicker.current?.click();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setDropError(null);
                      filePicker.current?.click();
                    }
                  }}
                  onDragEnter={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setPopoverDragOver(true);
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setPopoverDragOver(true);
                  }}
                  onDragLeave={(e) => {
                    e.stopPropagation();
                    if (
                      !e.currentTarget.contains(e.relatedTarget as Node | null)
                    )
                      setPopoverDragOver(false);
                  }}
                  onDrop={(e) => void onPopoverDrop(e)}
                >
                  <div className="libv2-drop-ic">
                    <CompactUploadIcon size={17} />
                  </div>
                  <strong className="text-[13px] font-semibold">
                    {dropReading
                      ? "Reading dropped files…"
                      : "Drop files or a folder here"}
                  </strong>
                  <span className="text-[11.5px] text-[var(--oa-text-2)]">
                    One file makes one artifact; drop a folder for a multi-file
                    page.
                  </span>
                  <span className="text-[11px] text-[var(--oa-text-muted)]">
                    Up to 25 MB/file · starts Private
                  </span>
                </div>
                <div className="libv2-drop-links">
                  <button
                    type="button"
                    onClick={() => {
                      setDropError(null);
                      filePicker.current?.click();
                    }}
                  >
                    Choose files
                  </button>
                  <span
                    aria-hidden="true"
                    className="text-[var(--oa-border-strong)]"
                  >
                    ·
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setDropError(null);
                      folderPicker.current?.click();
                    }}
                  >
                    Choose folder
                  </button>
                </div>
              </div>
            </PopoverContent>
          </Popover>
          <input
            ref={filePicker}
            type="file"
            multiple
            hidden
            data-testid="upload-files"
            onChange={picked}
          />
          <input
            ref={folderPicker}
            type="file"
            hidden
            data-testid="upload-folder"
            // @ts-expect-error non-standard attribute, supported by all current browsers
            webkitdirectory=""
            onChange={picked}
          />
        </span>
      )}
      {button && !compact && (
        <span className="up-buttons">
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="outline"
                  onClick={() => filePicker.current?.click()}
                >
                  Upload files
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" collisionPadding={8}>
                {kindsLine}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <Button variant="ghost" onClick={() => folderPicker.current?.click()}>
            Upload folder
          </Button>
          <input
            ref={filePicker}
            type="file"
            multiple
            hidden
            data-testid="upload-files"
            onChange={picked}
          />
          <input
            ref={folderPicker}
            type="file"
            hidden
            data-testid="upload-folder"
            // @ts-expect-error non-standard attribute, supported by all current browsers
            webkitdirectory=""
            onChange={picked}
          />
        </span>
      )}
      {/* #4332: always mounted, only hidden. Chrome sends `drop` to the node
          hovered at the last drag update; unmounting this mid-drag (a pause,
          a reset) would aim the drop at a detached node no listener hears,
          and Chrome would open the file in the tab. */}
      <div className="up-drop" role="presentation" hidden={!dragging}>
        <div className="up-zone">
          <div className="up-icon">
            <UploadIcon />
          </div>
          <h2>Drop files to create an artifact</h2>
          <p>
            One file makes one artifact; several files dropped together make one
            multi-file artifact.
          </p>
          <p className="up-kinds">{kindsLine}</p>
          <div className="up-foot">
            Up to 25 MB per file and 100 MB per drop · Visibility starts as
            Private
          </div>
        </div>
      </div>
      {!button && enabled && (
        <input
          ref={filePicker}
          type="file"
          multiple
          hidden
          data-testid="upload-files"
          onChange={picked}
        />
      )}
      {batch && (
        <UploadDialog
          key={batch.n}
          files={batch.files}
          onClose={() => setBatch(null)}
          spaceId={spaceId}
          folderId={folderId}
          folderName={folderName}
        />
      )}
    </>
  );
}
