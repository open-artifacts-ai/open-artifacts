/**
 * #4332: what counts as an external file drag, and the app-wide guard that
 * keeps Chrome from opening a dropped file in the tab.
 *
 * Chrome (Blink's DragController) navigates the main frame to a dropped file
 * when the page did not handle the drag on the last update before release, or
 * handled it but left the `drop` un-prevented. Two Blink details make that
 * intermittent rather than all-or-nothing:
 *  - On an update where the hovered element changes, only `dragenter` fires
 *    and its result alone decides; `dragover` decides the other updates. A
 *    `dragenter` left un-cancelled loses the drop if the user releases on that
 *    very update.
 *  - `drop` goes to the element hovered at the last update. If that node was
 *    removed since (an overlay unmounted mid-drag), the event reaches no
 *    window or document listener at all.
 */

/** Set on every Library artifact drag by FolderDndContext's startDrag. */
export const OA_ARTIFACTS_MIME = "application/x-oa-artifacts";

/** "Files" everywhere; old Gecko also lists its own type. */
const FILE_TYPES = ["Files", "application/x-moz-file"];

type TypeList = ArrayLike<string> & { contains?: (type: string) => boolean };

type HasTransfer = { dataTransfer?: DataTransfer | null };

/**
 * Whether `dt.types` lists `type`. `types` is a frozen array in current
 * browsers and a DOMStringList (no `includes`) in older ones, and is missing
 * on synthetic events, so this reads it by index and never throws.
 */
export function dragHasType(
  dt: DataTransfer | null | undefined,
  type: string,
): boolean {
  try {
    const types = dt?.types as TypeList | null | undefined;
    if (!types) return false;
    if (typeof types.contains === "function") return types.contains(type);
    for (let i = 0; i < types.length; i++) if (types[i] === type) return true;
  } catch {
    // A hostile or half-built DataTransfer: treat as not listing it.
  }
  return false;
}

/**
 * Whether a drag carries files: by `types` (readable throughout a drag), by
 * `items` of kind "file" (macOS screenshot thumbnails and file promises can
 * show up here first), or by `files` (filled in only on drop).
 */
export function dragHasFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  if (FILE_TYPES.some((t) => dragHasType(dt, t))) return true;
  try {
    const items = dt.items;
    if (items)
      for (let i = 0; i < items.length; i++)
        if (items[i]?.kind === "file") return true;
    return (dt.files?.length ?? 0) > 0;
  } catch {
    return false;
  }
}

/**
 * A file drag from outside the page: carries files and is not a Library
 * artifact move. (Chrome adds "Files" to a drag that starts on an <img>, so a
 * card dragged by its thumbnail carries both; the artifact type wins.)
 */
export const isExternalFileDrag = (e: HasTransfer): boolean =>
  dragHasFiles(e.dataTransfer) &&
  !dragHasType(e.dataTransfer, OA_ARTIFACTS_MIME);

/** A visible native file input takes a dropped file itself. */
const isFileInput = (t: EventTarget | null) =>
  t instanceof HTMLInputElement && t.type === "file";

/** Editors (ProseMirror, text fields) run their own drop and may skip a pre-prevented one. */
const isEditable = (t: EventTarget | null) =>
  t instanceof Element &&
  !!t.closest(
    "input, textarea, [contenteditable]:not([contenteditable='false'])",
  );

const INSTALLED = Symbol.for("oa.fileDropGuard");

/**
 * Installs the guard on `win` and returns its uninstall. Capture phase, so a
 * child that stops propagation, or a moment when no drop target is mounted
 * (during /me hydration, between routes, on a page without a DropZone), can
 * never hand an external file drop back to Chrome:
 *  - `dragenter` / `dragover`: cancelled, so every update tells Blink the page
 *    takes the drop and the `drop` event is always dispatched to the page.
 *  - `drop`: prevented before any handler runs, except inside an editor,
 *    which gets it first; a bubble-phase fallback then prevents it if the
 *    editor did not.
 * The guard never stops propagation and never reads files, so DropZone, the
 * upload popover, comment composers and folder DnD all still see every event.
 */
export function installFileDropGuard(win: Window = window): () => void {
  const host = win as Window & { [INSTALLED]?: () => void };
  const existing = host[INSTALLED];
  if (existing) return existing;
  const capture = (e: DragEvent) => {
    if (!isExternalFileDrag(e) || isFileInput(e.target)) return;
    if (e.type === "drop" && isEditable(e.target)) return;
    e.preventDefault();
  };
  const fallback = (e: DragEvent) => {
    if (e.defaultPrevented || !isExternalFileDrag(e) || isFileInput(e.target))
      return;
    e.preventDefault();
  };
  win.addEventListener("dragenter", capture, true);
  win.addEventListener("dragover", capture, true);
  win.addEventListener("drop", capture, true);
  win.addEventListener("drop", fallback);
  const uninstall = () => {
    win.removeEventListener("dragenter", capture, true);
    win.removeEventListener("dragover", capture, true);
    win.removeEventListener("drop", capture, true);
    win.removeEventListener("drop", fallback);
    delete host[INSTALLED];
  };
  host[INSTALLED] = uninstall;
  return uninstall;
}
