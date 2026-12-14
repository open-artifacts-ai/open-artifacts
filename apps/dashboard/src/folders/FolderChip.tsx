import type { Folder, FolderCan } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { Folder as FolderIcon, Lock, MoreHorizontal } from "lucide-react";
import {
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  useState,
} from "react";
import { AppLink } from "../library/AppLink";
import {
  anchorFromElement,
  buildFolderMenuGroups,
  copyAppLink,
  folderSheetIcon,
  isEditableOrModalFocus,
  isPhoneViewport,
  openInNewTab,
  shouldAllowNativeContextMenu,
  useLibraryContextMenu,
  useLongPress,
} from "../library/ContextMenu";
import "../library/dndContextMenu.css";
import { type DropTargetInfo, useFolderDnd } from "./FolderDndContext";

export type FolderChipActions = {
  onNewSubfolder?: () => void;
  onRename?: () => void;
  onMove?: () => void;
  onMerge?: () => void;
  onShare?: () => void;
  onTrash?: () => void;
};

/**
 * Compact 38px folder chip with Drag-and-Drop drop target, right-click context menu,
 * 1:1 `•••` trigger, keyboard shortcuts, and 500ms touch long-press (Design of Record v1).
 * Rendered only when `library.dnd_context_menu` is ON.
 */
export function FolderChip({
  folder,
  spaceId,
  can,
  readOnlyDrop = false,
  actions,
}: {
  folder: Folder;
  /** Effective space id for same-space drop validation; null for direct-shared folders. */
  spaceId: string | null;
  can: FolderCan;
  readOnlyDrop?: boolean;
  actions: FolderChipActions;
}) {
  const navigate = useNavigate();
  const dnd = useFolderDnd();
  const ctx = useLibraryContextMenu();
  const [dropState, setDropState] = useState<{
    kind: "valid" | "invalid";
    reason?: string;
  } | null>(null);

  const href = `/f/${encodeURIComponent(folder.id)}`;
  const targetId = `folder:${folder.id}`;
  const isCtxOpen = ctx.openTargetId === targetId;
  const isDropOk = dnd.lastSuccessTargetKey === folder.id;
  const isSealed = folder.kind === "sealed";

  const dropInfo: DropTargetInfo = {
    folderId: folder.id,
    name: folder.name,
    spaceId,
    sealed: isSealed,
    readOnly: readOnlyDrop,
  };

  const openMenuAt = (
    anchor: { x: number; y: number },
    openerEl: HTMLElement | null,
    mode?: "menu" | "sheet",
  ) => {
    const built = buildFolderMenuGroups({
      folder,
      can,
      onOpen: () => void navigate({ to: href as string }),
      onOpenNewTab: () => openInNewTab(href),
      onNewSubfolder: actions.onNewSubfolder,
      onRename: actions.onRename,
      onMove: actions.onMove,
      onMerge: actions.onMerge,
      onShare: actions.onShare,
      onCopyLink: () => copyAppLink(href),
      onTrash: actions.onTrash,
    });
    ctx.openMenu({
      targetId,
      title: folder.name,
      metaLabel: built.readOnly ? "Read-only" : "Folder",
      subtitle: isSealed ? "Sealed folder" : "Folder",
      headerIcon: folderSheetIcon(),
      groups: built.groups,
      anchor,
      mode,
      returnFocusTo: openerEl,
    });
  };

  const longPress = useLongPress({
    enabled: ctx.enabled,
    onLongPress: (el, pt) => openMenuAt(pt, el, "sheet"),
  });

  const handleContextMenu = (e: MouseEvent<HTMLLIElement>) => {
    if (!ctx.enabled || shouldAllowNativeContextMenu(e)) return;
    e.preventDefault();
    e.stopPropagation();
    openMenuAt(
      { x: e.clientX, y: e.clientY },
      e.currentTarget,
      isPhoneViewport() ? "sheet" : "menu",
    );
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLLIElement>) => {
    if (!ctx.enabled || isEditableOrModalFocus(e.target)) return;
    if ((e.shiftKey && e.key === "F10") || e.key === "ContextMenu") {
      e.preventDefault();
      e.stopPropagation();
      openMenuAt(anchorFromElement(e.currentTarget), e.currentTarget);
      return;
    }
    if (!ctx.shortcutsEnabled || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "F2" && !isSealed && can.rename && actions.onRename) {
      e.preventDefault();
      actions.onRename();
    } else if (
      (e.key === "m" || e.key === "M") &&
      !isSealed &&
      can.move &&
      actions.onMove
    ) {
      e.preventDefault();
      actions.onMove();
    } else if (
      (e.key === "s" || e.key === "S") &&
      !isSealed &&
      can.share &&
      actions.onShare
    ) {
      e.preventDefault();
      actions.onShare();
    } else if (e.key === "c" || e.key === "C") {
      e.preventDefault();
      copyAppLink(href);
    }
  };

  const handleDragOver = (e: DragEvent<HTMLLIElement>) => {
    if (!dnd.enabled || !dnd.ownsDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const res = dnd.validateDrop(dropInfo);
    if (res.valid) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      if (dropState?.kind !== "valid") setDropState({ kind: "valid" });
    } else {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      if (dropState?.kind !== "invalid" || dropState.reason !== res.reason) {
        setDropState({ kind: "invalid", reason: res.reason });
      }
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLLIElement>) => {
    if (!dropState) return;
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDropState(null);
  };

  const handleDrop = (e: DragEvent<HTMLLIElement>) => {
    if (!dnd.enabled || !dnd.ownsDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropState(null);
    void dnd.dropOnTarget(dropInfo);
  };

  const activeDrop = dnd.dragging ? dropState : null;
  const chipStateClass =
    activeDrop?.kind === "valid"
      ? " oa-dnd-chip-over"
      : activeDrop?.kind === "invalid"
        ? " oa-dnd-chip-invalid"
        : isDropOk
          ? " oa-dnd-chip-ok"
          : isCtxOpen
            ? " oa-ctx-target"
            : "";

  return (
    <li
      data-folder-row={folder.id}
      data-folder-chip={folder.id}
      data-drop-target={folder.id}
      data-drop-state={activeDrop?.kind}
      data-ctx-open={isCtxOpen ? "true" : undefined}
      onContextMenu={handleContextMenu}
      onKeyDown={handleKeyDown}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      {...longPress}
      className={`group flex h-[38px] min-w-0 items-center gap-[var(--oa-space-2)] rounded-md border-[1.5px] border-border bg-card pr-[8px] pl-[11px] text-card-foreground shadow-[var(--oa-shadow-1)] hover:bg-[var(--oa-surface-2)] has-[a:focus-visible]:outline-2 has-[a:focus-visible]:outline-offset-2 has-[a:focus-visible]:outline-[var(--oa-focus)] has-[a:focus-visible]:outline-solid${chipStateClass}`}
    >
      <AppLink
        href={href}
        draggable={false}
        className="flex h-full min-w-0 flex-1 items-center gap-[var(--oa-space-2)] text-[length:var(--oa-text-sm)] font-medium text-foreground no-underline focus-visible:outline-none"
      >
        {isSealed ? (
          <Lock
            className="size-[15px] flex-none text-muted-foreground"
            aria-hidden="true"
          />
        ) : (
          <FolderIcon
            className="size-[15px] flex-none text-muted-foreground"
            aria-hidden="true"
          />
        )}
        <span className="truncate">{folder.name}</span>
      </AppLink>
      {activeDrop?.kind === "valid" ? (
        <span className="oa-dnd-drop-tag" data-drop-tag="">
          Drop to move
        </span>
      ) : activeDrop?.kind === "invalid" ? (
        <span
          className="oa-dnd-drop-tag oa-dnd-drop-tag-bad"
          data-drop-tag="invalid"
        >
          {activeDrop.reason}
        </span>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="-mr-1 size-6 flex-none opacity-75 group-focus-within:opacity-100 group-hover:opacity-100"
          aria-label={`Actions for ${folder.name}`}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            openMenuAt(
              anchorFromElement(e.currentTarget),
              e.currentTarget,
              isPhoneViewport() ? "sheet" : "menu",
            );
          }}
        >
          <MoreHorizontal className="size-3.5" aria-hidden="true" />
        </Button>
      )}
    </li>
  );
}
