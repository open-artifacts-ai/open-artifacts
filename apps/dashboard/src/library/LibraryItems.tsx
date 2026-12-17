import {
  type ArtifactSummary,
  MAX_PINS_PER_FOLDER,
  viewerPath,
} from "@oa/shared";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import {
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useFlag } from "../api/useFlag";
import {
  artifactPermissions,
  type Hosted,
  useHosted,
} from "../auth/permissions";
import { useMe } from "../auth/useMe";
import {
  type DraggedArtifact,
  useFolderDnd,
} from "../folders/FolderDndContext";
import { FolderMoveDialog } from "../folders/FolderMoveDialog";
import { sharedSpaceName } from "../spaces/label";
import { CopyDialog } from "../viewer/CopyDialog";
import { ArtifactCard } from "./ArtifactCard";
import { ArtifactRenameDialog } from "./ArtifactRenameDialog";
import { ArtifactRow, LibraryListHeader } from "./ArtifactRow";
import {
  anchorFromElement,
  artifactSheetIcon,
  buildArtifactMenuGroups,
  buildMultiArtifactMenuGroups,
  copyArtifactLink,
  isEditableOrModalFocus,
  isPhoneViewport,
  openInNewTab,
  shouldAllowNativeContextMenu,
  useLibraryContextMenu,
  useLongPress,
} from "./ContextMenu";
import { LibraryDeleteDialog } from "./LibraryDeleteDialog";
import "./libraryHeaderV2.css";
import { useCanCreate } from "./NewDoc";
import { PinButton, PinHeading, PinMenuItem, pinMenuAction } from "./Pins";
import { relativeTime } from "./time";
import { GRID, GRID_MOBILE_SINGLE, LIST } from "./ui";
import { useArchive } from "./useArchive";
import type { LibraryPins } from "./useLibraryPins";

/**
 * Exact POST /api/v1/artifacts/:id/folder authority (apps/server/src/page-reads/folder-move.ts):
 * personal owner (including plan-capped) or shared-space Manager (uncapped), never on a sealed page,
 * and never a row-only Editor.
 */
export function canMoveArtifactToFolder(
  a: ArtifactSummary,
  hosted: Hosted,
  meId?: string,
  folderSealed = false,
): boolean {
  if (folderSealed || a.folderSealed) return false;
  // Sealed pages (and pages the caller cannot manage/share) have `can.share === false`
  // from server `artifactCan` / `sharingFree`.
  if (a.can && !a.can.share) return false;
  if (a.space?.kind === "shared") {
    return a.access === "manager" && hosted.cap === null;
  }
  if (hosted.cap === null) return a.access === "owner";
  if (hosted.cap === "plan") {
    // Under a plan lock, decide() lowers the personal owner's `access` to "viewer",
    // while folder-move still allows the personal owner to file their own non-sealed
    // pages in My Artifacts (and sharingFree keeps `can.share = true`).
    return (
      a.access === "owner" ||
      a.space?.kind === "personal" ||
      (Boolean(meId) && a.owner.id === meId)
    );
  }
  return false;
}

function InteractiveArtifactItem({
  view,
  artifact,
  showSpace,
  controls,
  pinFolder,
  pinRank,
  controlsSlot,
  meId,
  selecting,
  selected,
  showSelectedCue,
  onToggleSelect,
  draggable,
  dragging,
  contextMenuOpen,
  onDragStart,
  onDragEnd,
  onContextMenu,
  onKeyDown,
  onLongPress,
}: {
  view: "grid" | "list";
  artifact: ArtifactSummary;
  showSpace: boolean;
  controls: ReactNode;
  pinFolder?: string;
  pinRank?: number;
  controlsSlot: "pins" | "icon";
  meId?: string;
  selecting?: boolean;
  selected?: boolean;
  showSelectedCue?: boolean;
  onToggleSelect?: (range: boolean) => void;
  draggable: boolean;
  dragging: boolean;
  contextMenuOpen: boolean;
  onDragStart: (e: DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
  onContextMenu: (e: MouseEvent<HTMLElement>) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  onLongPress: (el: HTMLElement, pt: { x: number; y: number }) => void;
}) {
  const longPress = useLongPress({
    enabled: true,
    onLongPress,
  });
  const props = {
    artifact,
    showSpace,
    controls,
    pinFolder,
    meId,
    selecting,
    selected,
    onToggleSelect,
    draggable,
    dragging,
    contextMenuOpen,
    onDragStart,
    onDragEnd,
    onContextMenu,
    onKeyDown,
    ...longPress,
  };
  return view === "grid" ? (
    <ArtifactCard
      {...props}
      pinRank={pinRank}
      showSelectedCue={showSelectedCue}
    />
  ) : (
    <ArtifactRow showSync {...props} controlsSlot={controlsSlot} />
  );
}

export function LibraryItems({
  items,
  pins,
  hasMore,
  meId,
  view,
  showSpace,
  currentFolderId,
  currentFolderName,
  folderSealed = false,
  mobileSingleColumn = false,
  selecting,
  onSelectingChange,
  selectionVariant = "folder",
  heading,
}: {
  items: ArtifactSummary[];
  pins?: LibraryPins["list"];
  hasMore?: boolean;
  meId?: string;
  view: "grid" | "list";
  showSpace: boolean;
  currentFolderId?: string | null;
  currentFolderName?: string | null;
  folderSealed?: boolean;
  /** Legacy (library.header_v2 off) FolderView only: one full-width column on phones. */
  mobileSingleColumn?: boolean;
  /** When provided, selection mode is controlled externally (e.g. LibraryToolbarV2 or FolderView header Select/Done) with zero standalone Select row at rest. */
  selecting?: boolean;
  onSelectingChange?: (next: boolean) => void;
  /** Selection action bar styling/actions when `selecting` is controlled: "folder" (FolderView) or "library" (Root Library DoR v7). */
  selectionVariant?: "folder" | "library";
  /** Optional heading rendered below the desktop selection bar and above the items list/grid (FolderView "Pages"). */
  heading?: ReactNode;
}) {
  const me = useMe();
  const hosted = useHosted();
  const canCreate = useCanCreate();
  const foldersEnabled = useFlag("folders.enabled");
  const dndMenuEnabled = useFlag("library.dnd_context_menu");
  const dnd = useFolderDnd();
  const ctx = useLibraryContextMenu();
  const archive = useArchive(true);
  const navigate = useNavigate();
  const controlled = selecting !== undefined;
  const [internalSelected, setInternalSelected] = useState<Map<
    string,
    ArtifactSummary
  > | null>(null);
  const [prevSelecting, setPrevSelecting] = useState(selecting);
  if (controlled && selecting !== prevSelecting) {
    setPrevSelecting(selecting);
    setInternalSelected(selecting ? new Map() : null);
  }
  const anchor = useRef<string | null>(null);
  useEffect(() => {
    if (controlled && !selecting) {
      anchor.current = null;
    }
  }, [controlled, selecting]);
  const selected = controlled
    ? selecting
      ? (internalSelected ?? new Map<string, ArtifactSummary>())
      : null
    : internalSelected;
  const setSelection = (next: Map<string, ArtifactSummary> | null) => {
    setInternalSelected(next);
    if (controlled && next === null) {
      onSelectingChange?.(false);
    }
  };
  const [targets, setTargets] = useState<ArtifactSummary[]>([]);
  const [moving, setMoving] = useState<ArtifactSummary | null>(null);
  const [movingMany, setMovingMany] = useState<ArtifactSummary[] | null>(null);
  const [renaming, setRenaming] = useState<ArtifactSummary | null>(null);
  const [copying, setCopying] = useState<ArtifactSummary | null>(null);
  const manageable = items.filter((a) => artifactPermissions(a, hosted).delete);
  const manageableKey = manageable.map((a) => a.id).join("\0");
  const manageableIds = useMemo(
    () => new Set(manageableKey ? manageableKey.split("\0") : []),
    [manageableKey],
  );
  useEffect(() => {
    if (anchor.current && !manageableIds.has(anchor.current)) {
      anchor.current = null;
    }
    setInternalSelected((prev) => {
      if (!prev || prev.size === 0) return prev;
      let stale = false;
      for (const id of prev.keys()) {
        if (!manageableIds.has(id)) {
          stale = true;
          break;
        }
      }
      if (!stale) return prev;
      const next = new Map<string, ArtifactSummary>();
      for (const [id, item] of prev) {
        if (manageableIds.has(id)) next.set(id, item);
      }
      return next;
    });
  }, [manageableIds]);
  const picked = selected ? manageable.filter((a) => selected.has(a.id)) : [];
  const authed = me.status === "authed";
  const draggedIds = useMemo(
    () => new Set(dnd.dragging?.items.map((i) => i.id) ?? []),
    [dnd.dragging],
  );

  const toDraggedArtifact = (a: ArtifactSummary): DraggedArtifact => ({
    id: a.id,
    title: a.title,
    format: a.format,
    spaceId: a.space?.id ?? hosted.personalSpaceId ?? meId ?? null,
    currentFolderId: a.folder?.id ?? currentFolderId ?? null,
    currentFolderName: a.folder?.name ?? currentFolderName ?? null,
    artifact: a,
  });

  const canMoveBatch = (list: ArtifactSummary[]): boolean => {
    if (!foldersEnabled || list.length === 0) return false;
    const allMovable = list.every((it) =>
      canMoveArtifactToFolder(it, hosted, meId, folderSealed),
    );
    if (!allMovable) return false;
    const firstSpace = list[0]?.space?.id ?? hosted.personalSpaceId ?? meId;
    return list.every(
      (it) => (it.space?.id ?? hosted.personalSpaceId ?? meId) === firstSpace,
    );
  };

  const openArtifactContextMenu = (
    a: ArtifactSummary,
    isSelected: boolean,
    anchorPt: { x: number; y: number },
    openerEl: HTMLElement | null,
    mode?: "menu" | "sheet",
  ) => {
    const targetId = `artifact:${a.id}`;
    if (isSelected && picked.length > 1) {
      const movableBatch = canMoveBatch(picked);
      ctx.openMenu({
        targetId,
        title: `${picked.length} pages selected`,
        metaLabel: "Bulk actions",
        subtitle: "Bulk actions",
        headerIcon: artifactSheetIcon(a.format),
        groups: buildMultiArtifactMenuGroups({
          count: picked.length,
          canMoveAll: movableBatch,
          archivePending: archive.isPending,
          onMoveAll: () => setMovingMany(picked),
          onArchiveAll: () =>
            archive.mutate(picked, {
              onSuccess: (failed) =>
                setSelection(
                  failed.length ? new Map(failed.map((x) => [x.id, x])) : null,
                ),
            }),
          onDeleteAll: () => setTargets(picked),
        }),
        anchor: anchorPt,
        mode,
        returnFocusTo: openerEl,
      });
      return;
    }

    const isSheet = mode === "sheet" || (mode !== "menu" && isPhoneViewport());
    const can = artifactPermissions(a, hosted);
    const canMoveFolder =
      foldersEnabled && canMoveArtifactToFolder(a, hosted, meId, folderSealed);
    const canDuplicate = authed && canCreate;
    const built = buildArtifactMenuGroups({
      artifact: a,
      can,
      canMoveFolder,
      canDuplicate,
      sheet: isSheet,
      archivePending: archive.isPending,
      onOpen: () => void navigate({ to: viewerPath(a.id) as string }),
      onOpenNewTab: () => openInNewTab(viewerPath(a.id)),
      onEdit: () => void navigate({ to: viewerPath(a.id) as string }),
      onRename: () => setRenaming(a),
      onMove: () => setMoving(a),
      onShare: () =>
        void navigate({
          to: viewerPath(a.id),
          search: { panel: "open", tab: "share" },
        } as never),
      onCopyLink: () => copyArtifactLink(a.id),
      onDuplicate: canDuplicate ? () => setCopying(a) : undefined,
      onArchive: () =>
        archive.mutate([a], {
          onSuccess: (failed) => {
            if (!selected || failed.some((f) => f.id === a.id)) return;
            setInternalSelected((prev) => {
              if (!prev?.has(a.id)) return prev;
              const next = new Map(prev);
              next.delete(a.id);
              return next;
            });
          },
        }),
      onDelete: () => setTargets([a]),
    });
    const pin = !selected && pins?.action(a);
    const visLabel =
      a.visibility === "public"
        ? "Public"
        : a.visibility === "team"
          ? "Team"
          : "Only me";
    ctx.openMenu({
      targetId,
      title: a.title,
      metaLabel: built.readOnly ? "Read-only" : "Artifact",
      subtitle: `${visLabel} · Updated ${relativeTime(a.updatedAt)}`,
      headerIcon: artifactSheetIcon(a.format),
      groups: pin ? [[pinMenuAction(pin)], ...built.groups] : built.groups,
      anchor: anchorPt,
      mode,
      returnFocusTo: openerEl,
    });
  };
  function toggle(id: string, range: boolean) {
    const next = new Map<string, ArtifactSummary>();
    if (selected) {
      for (const [key, val] of selected) {
        if (manageableIds.has(key)) next.set(key, val);
      }
    }
    const start = manageable.findIndex((a) => a.id === anchor.current);
    const end = manageable.findIndex((a) => a.id === id);
    const rows =
      range && start >= 0
        ? manageable.slice(Math.min(start, end), Math.max(start, end) + 1)
        : manageable.slice(end, end + 1);
    const checked = !next.has(id);
    for (const row of rows) {
      if (checked) next.set(row.id, row);
      else next.delete(row.id);
    }
    anchor.current = id;
    setSelection(next);
  }
  const controlsSlot = pins && !selected ? "pins" : "icon";
  const renderItems = (
    group: ArtifactSummary[],
    header = true,
    compact = false,
  ) => (
    <div
      className={
        (compact
          ? "pin-cap-grid"
          : view === "grid"
            ? mobileSingleColumn
              ? GRID_MOBILE_SINGLE
              : GRID
            : LIST) +
        (selected
          ? controlled
            ? " libv2-folder-sel-pad"
            : " max-[600px]:pb-20"
          : "")
      }
    >
      {header && view === "list" && (
        <LibraryListHeader showSpace={showSpace} controlsSlot={controlsSlot} />
      )}
      {group.map((a, index) => {
        const can = artifactPermissions(a, hosted);
        const canMoveFolder =
          foldersEnabled &&
          canMoveArtifactToFolder(a, hosted, meId, folderSealed);
        const isSelected = Boolean(
          selected && can.delete && selected.has(a.id),
        );
        const pin = !selected && pins?.action(a);
        const pinFolder = pins?.globalView ? pins.location(a).name : undefined;
        const pinRank = compact ? index + 1 : undefined;
        const menu = selected ? (
          <input
            key={a.id}
            type="checkbox"
            className={
              controlled
                ? "libv2-sel-chk"
                : "relative z-[1] size-5 accent-primary"
            }
            aria-label={`Select ${a.title}`}
            disabled={!can.delete}
            checked={isSelected}
            onChange={(e) =>
              toggle(
                a.id,
                "shiftKey" in e.nativeEvent && e.nativeEvent.shiftKey === true,
              )
            }
            onKeyDown={
              controlled
                ? (e) => {
                    if (e.key === "Enter" && !e.repeat) {
                      e.preventDefault();
                      e.stopPropagation();
                      if (can.delete) toggle(a.id, e.shiftKey);
                    }
                  }
                : undefined
            }
          />
        ) : dndMenuEnabled ? (
          <Button
            key={a.id}
            type="button"
            variant="outline"
            size="icon"
            className="size-8"
            aria-label={`Actions for ${a.title}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              openArtifactContextMenu(
                a,
                isSelected,
                anchorFromElement(e.currentTarget),
                e.currentTarget,
                isPhoneViewport() ? "sheet" : "menu",
              );
            }}
          >
            •••
          </Button>
        ) : (
          (pin ||
            can.share ||
            can.setVisibility ||
            can.delete ||
            canMoveFolder) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="icon"
                  className="size-8"
                  aria-label={`Actions for ${a.title}`}
                >
                  •••
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {pin && <PinMenuItem pin={pin} />}
                {(can.share || can.setVisibility) && (
                  <DropdownMenuItem
                    onSelect={() =>
                      void navigate({
                        to: viewerPath(a.id),
                        search: { panel: "open", tab: "share" },
                      } as never)
                    }
                  >
                    Share…
                  </DropdownMenuItem>
                )}
                {canMoveFolder && (
                  <DropdownMenuItem onSelect={() => setMoving(a)}>
                    Move to folder…
                  </DropdownMenuItem>
                )}
                {can.delete && (
                  <DropdownMenuItem
                    disabled={archive.isPending}
                    onSelect={() =>
                      archive.mutate([a], {
                        onSuccess: (failed) => {
                          if (!selected || failed.some((f) => f.id === a.id))
                            return;
                          setInternalSelected((prev) => {
                            if (!prev?.has(a.id)) return prev;
                            const next = new Map(prev);
                            next.delete(a.id);
                            return next;
                          });
                        },
                      })
                    }
                  >
                    Archive
                  </DropdownMenuItem>
                )}
                {can.delete && (
                  <DropdownMenuItem onSelect={() => setTargets([a])}>
                    Delete
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )
        );
        const controls = pin ? (
          <div key={a.id} className="pin-controls">
            <PinButton pin={pin} />
            {!compact && menu}
          </div>
        ) : (
          menu
        );
        if (dndMenuEnabled) {
          const canDrag = dnd.enabled && canMoveFolder && !isPhoneViewport();
          const isCtxOpen = ctx.openTargetId === `artifact:${a.id}`;
          const isDraggingThis = draggedIds.has(a.id);
          return (
            <InteractiveArtifactItem
              key={a.id}
              view={view}
              artifact={a}
              showSpace={showSpace}
              controls={controls}
              controlsSlot={controlsSlot}
              pinFolder={pinFolder}
              pinRank={pinRank}
              meId={meId}
              selecting={controlled ? Boolean(selected) : undefined}
              selected={controlled ? isSelected : undefined}
              showSelectedCue={
                controlled ? selectionVariant === "library" : undefined
              }
              onToggleSelect={
                controlled && can.delete
                  ? (range: boolean) => toggle(a.id, range)
                  : undefined
              }
              draggable={canDrag}
              dragging={isDraggingThis}
              contextMenuOpen={isCtxOpen}
              onDragStart={(e) => {
                if (!canDrag) return;
                const multiSource =
                  isSelected && picked.length > 1
                    ? picked.filter((it) =>
                        canMoveArtifactToFolder(it, hosted, meId, folderSealed),
                      )
                    : [a];
                const dragItems = (
                  multiSource.length > 0 ? multiSource : [a]
                ).map(toDraggedArtifact);
                dnd.startDrag(e, {
                  items: dragItems,
                  sourceFolderId: currentFolderId ?? null,
                  onMoved: (movedIds) => {
                    if (!selected) return;
                    const next = new Map<string, ArtifactSummary>();
                    for (const [id, item] of selected) {
                      if (manageableIds.has(id) && !movedIds.includes(id)) {
                        next.set(id, item);
                      }
                    }
                    setSelection(next.size ? next : null);
                  },
                });
              }}
              onDragEnd={() => dnd.endDrag()}
              onContextMenu={(e) => {
                if (shouldAllowNativeContextMenu(e)) return;
                e.preventDefault();
                e.stopPropagation();
                openArtifactContextMenu(
                  a,
                  isSelected,
                  { x: e.clientX, y: e.clientY },
                  e.currentTarget,
                  isPhoneViewport() ? "sheet" : "menu",
                );
              }}
              onKeyDown={(e) => {
                if (isEditableOrModalFocus(e.target)) return;
                if (
                  (e.shiftKey && e.key === "F10") ||
                  e.key === "ContextMenu"
                ) {
                  e.preventDefault();
                  e.stopPropagation();
                  openArtifactContextMenu(
                    a,
                    isSelected,
                    anchorFromElement(e.currentTarget),
                    e.currentTarget,
                  );
                  return;
                }
                if (!ctx.shortcutsEnabled || e.metaKey || e.ctrlKey || e.altKey)
                  return;
                if (e.key === "m" || e.key === "M") {
                  if (isSelected && picked.length > 1 && canMoveBatch(picked)) {
                    e.preventDefault();
                    setMovingMany(picked);
                  } else if (canMoveFolder) {
                    e.preventDefault();
                    setMoving(a);
                  }
                } else if (e.key === "F2" && can.edit) {
                  e.preventDefault();
                  setRenaming(a);
                } else if (
                  (e.key === "s" || e.key === "S") &&
                  (can.share || can.setVisibility)
                ) {
                  e.preventDefault();
                  void navigate({
                    to: viewerPath(a.id),
                    search: { panel: "open", tab: "share" },
                  } as never);
                } else if (e.key === "c" || e.key === "C") {
                  e.preventDefault();
                  copyArtifactLink(a.id);
                }
              }}
              onLongPress={(el, pt) =>
                openArtifactContextMenu(a, isSelected, pt, el, "sheet")
              }
            />
          );
        }
        const props = {
          artifact: a,
          showSpace,
          controls,
          pinFolder,
          meId,
          ...(controlled
            ? {
                selecting: Boolean(selected),
                selected: isSelected,
                onToggleSelect: can.delete
                  ? (range: boolean) => toggle(a.id, range)
                  : undefined,
              }
            : {}),
        };
        return view === "grid" ? (
          <ArtifactCard
            key={a.id}
            {...props}
            pinRank={pinRank}
            showSelectedCue={
              controlled ? selectionVariant === "library" : undefined
            }
          />
        ) : (
          <ArtifactRow
            showSync
            key={a.id}
            {...props}
            controlsSlot={controlsSlot}
          />
        );
      })}
    </div>
  );

  // Both sections use the same selection range, drag state and bulk actions.
  const n = pins?.pinnedCount ?? 0;
  const full = !pins?.globalView && n >= MAX_PINS_PER_FOLDER;
  const itemsList =
    pins && n ? (
      <div className="min-w-0">
        <PinHeading count={pins.count} global={pins.globalView} full={full} />
        {renderItems(
          items.slice(0, n),
          true,
          full && view === "grid" && !selected,
        )}
        {items.length > n && (
          <>
            <div className="pin-divider" />
            <PinHeading
              regular
              count={hasMore ? undefined : items.length - n}
              full={full}
            />
            {renderItems(items.slice(n), false)}
          </>
        )}
      </div>
    ) : (
      renderItems(items)
    );

  return (
    <>
      {(controlled ? Boolean(selected) : manageable.length > 0) &&
        (selected ? (
          controlled ? (
            selectionVariant === "library" ? (
              <fieldset
                aria-label="Selection actions"
                className="libv2-lib-sel-bar"
                data-library-selection-bar=""
              >
                <span
                  aria-live="polite"
                  className="font-semibold whitespace-nowrap text-foreground"
                >
                  {picked.length} selected
                </span>
                <div className="libv2-lib-sel-actions">
                  {foldersEnabled && (
                    <button
                      type="button"
                      className="libv2-btn libv2-btn-xs"
                      disabled={!canMoveBatch(picked) || archive.isPending}
                      onClick={() => setMovingMany(picked)}
                    >
                      Move
                    </button>
                  )}
                  <button
                    type="button"
                    className="libv2-btn libv2-btn-xs"
                    disabled={!picked.length || archive.isPending}
                    onClick={() =>
                      archive.mutate(picked, {
                        onSuccess: (failed) =>
                          setSelection(
                            failed.length
                              ? new Map(failed.map((a) => [a.id, a]))
                              : null,
                          ),
                      })
                    }
                  >
                    Archive
                  </button>
                  <button
                    type="button"
                    className="libv2-btn libv2-btn-xs libv2-btn-danger-outline"
                    disabled={!picked.length || archive.isPending}
                    onClick={() => setTargets(picked)}
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    className="libv2-btn libv2-btn-ghost libv2-btn-xs libv2-mob-hide"
                    onClick={() => setSelection(null)}
                  >
                    Cancel
                  </button>
                </div>
              </fieldset>
            ) : (
              <fieldset
                aria-label="Selection actions"
                className="libv2-folder-sel-bar"
              >
                <span
                  aria-live="polite"
                  className="font-semibold text-foreground"
                >
                  {picked.length} selected
                </span>
                <button
                  type="button"
                  className="libv2-btn libv2-btn-xs"
                  disabled={!picked.length || archive.isPending}
                  onClick={() =>
                    archive.mutate(picked, {
                      onSuccess: (failed) =>
                        setSelection(
                          failed.length
                            ? new Map(failed.map((a) => [a.id, a]))
                            : null,
                        ),
                    })
                  }
                >
                  Archive
                </button>
                <button
                  type="button"
                  className="libv2-btn libv2-btn-xs libv2-btn-danger-outline"
                  disabled={!picked.length || archive.isPending}
                  onClick={() => setTargets(picked)}
                >
                  Delete
                </button>
                <button
                  type="button"
                  className="libv2-btn libv2-btn-ghost libv2-btn-xs ml-auto"
                  onClick={() => setSelection(null)}
                >
                  Cancel
                </button>
              </fieldset>
            )
          ) : (
            <fieldset
              aria-label="Selection actions"
              className="z-10 flex items-center gap-2 rounded-md border bg-card p-2 max-[600px]:fixed max-[600px]:inset-x-2 max-[600px]:bottom-[max(.5rem,env(safe-area-inset-bottom))]"
            >
              <span aria-live="polite">{picked.length} selected</span>
              <Button
                size="sm"
                variant="outline"
                disabled={!picked.length || archive.isPending}
                onClick={() =>
                  archive.mutate(picked, {
                    onSuccess: (failed) =>
                      setSelection(
                        failed.length
                          ? new Map(failed.map((a) => [a.id, a]))
                          : null,
                      ),
                  })
                }
              >
                Archive
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={!picked.length || archive.isPending}
                onClick={() => setTargets(picked)}
              >
                Delete
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setSelection(null)}
              >
                Cancel
              </Button>
            </fieldset>
          )
        ) : !controlled ? (
          <Button
            className="self-end"
            variant="outline"
            size="sm"
            onClick={() => {
              anchor.current = null;
              setSelection(new Map());
            }}
          >
            Select
          </Button>
        ) : null)}
      {items.length > 0 &&
        (heading && !n ? (
          <div className="flex flex-col gap-[var(--oa-space-2)]">
            {heading}
            {itemsList}
          </div>
        ) : (
          itemsList
        ))}
      {targets.length > 0 && (
        <LibraryDeleteDialog
          artifacts={targets}
          onClose={() => setTargets([])}
          onDeleted={(ids) => {
            if (!selected) return;
            const next = new Map<string, ArtifactSummary>();
            for (const [id, item] of selected) {
              if (manageableIds.has(id) && !ids.includes(id)) {
                next.set(id, item);
              }
            }
            setSelection(next.size ? next : null);
          }}
        />
      )}
      {foldersEnabled && moving && (
        <FolderMoveDialog
          target={{
            kind: "artifact",
            id: moving.id,
            name: moving.title,
            spaceId: moving.space?.id,
            spaceLabel:
              moving.space?.kind === "shared"
                ? sharedSpaceName(moving.space.name)
                : "My Artifacts",
            currentFolderId: moving.folder?.id ?? currentFolderId,
          }}
          onClose={() => setMoving(null)}
        />
      )}
      {foldersEnabled && movingMany && movingMany.length > 0 && (
        <FolderMoveDialog
          target={{
            kind: "artifacts",
            items: movingMany.map((it) => ({
              id: it.id,
              name: it.title,
              currentFolderId: it.folder?.id ?? currentFolderId,
            })),
            spaceId: movingMany[0]?.space?.id,
            spaceLabel:
              movingMany[0]?.space?.kind === "shared"
                ? sharedSpaceName(movingMany[0].space.name)
                : "My Artifacts",
          }}
          onMoved={(_destFolderId, movedIds) => {
            if (!selected) return;
            if (!movedIds) {
              setSelection(null);
              return;
            }
            const next = new Map<string, ArtifactSummary>();
            for (const [id, item] of selected) {
              if (manageableIds.has(id) && !movedIds.includes(id)) {
                next.set(id, item);
              }
            }
            setSelection(next.size ? next : null);
          }}
          onClose={() => setMovingMany(null)}
        />
      )}
      {dndMenuEnabled && renaming && (
        <ArtifactRenameDialog
          artifact={renaming}
          onClose={() => setRenaming(null)}
        />
      )}
      {dndMenuEnabled && copying && (
        <CopyDialog
          open
          artifact={copying}
          version={copying.currentVersion}
          onClose={() => setCopying(null)}
        />
      )}
    </>
  );
}
