import type { Folder } from "@oa/shared";
import {
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import {
  ChevronDown,
  ChevronRight,
  Folder as FolderIcon,
  FolderOpen,
  Lock,
} from "lucide-react";
import {
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useFolder, useFolderChildren, useTopFolders } from "../api/folders";
import { useFlag } from "../api/useFlag";
import { useHosted } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import {
  anchorFromElement,
  buildFolderMenuGroups,
  copyAppLink,
  folderCanForSpace,
  folderSheetIcon,
  isEditableOrModalFocus,
  isPhoneViewport,
  openInNewTab,
  shouldAllowNativeContextMenu,
  useLibraryContextMenu,
} from "../library/ContextMenu";
import { sharedSpaceName } from "../spaces/label";
import { type DropTargetInfo, useFolderDnd } from "./FolderDndContext";

const FOLDER_ROUTE_RE = /^\/f\/([^/]+)\/?$/;

/** Extracts the active folder id from the current pathname, if on `/f/:id`. */
export function folderIdFromPath(path: string): string | undefined {
  return FOLDER_ROUTE_RE.exec(path)?.[1];
}

/**
 * Returns the active folder id, its spaceId, and the set of ancestor folder ids
 * that should be auto-expanded in the sidebar rail (Gap 19).
 * Fires zero queries when `folders.enabled` is false or when not on `/f/:id`.
 */
export function useActiveFolderPath(path: string) {
  const activeFolderId = folderIdFromPath(path);
  const q = useFolder(activeFolderId);
  const activeFolder = q.isError ? undefined : q.data;
  const ancestorIds = useMemo(() => {
    const set = new Set<string>();
    if (!activeFolder) return set;
    for (const c of activeFolder.breadcrumb) {
      if (c.id !== activeFolder.id) set.add(c.id);
    }
    return set;
  }, [activeFolder]);
  return {
    activeFolderId,
    activeFolder,
    activeSpaceId: activeFolder?.spaceId,
    ancestorIds,
  };
}

function FolderBranch({
  folder,
  activeFolderId,
  ancestorIds,
  depth,
}: {
  folder: Folder;
  activeFolderId?: string;
  ancestorIds: ReadonlySet<string>;
  depth: number;
}) {
  const navigate = useNavigate();
  const { setOpenMobile } = useSidebar();
  const memoryEnabled = useFlag("memory.enabled");
  const dnd = useFolderDnd();
  const ctx = useLibraryContextMenu();
  const hosted = useHosted();
  const me = useMe();
  const meId = me.status === "authed" ? me.me.user.id : undefined;
  const guest = me.status === "authed" && me.me.user.role === "guest";
  const inActivePath = ancestorIds.has(folder.id);
  const [toggled, setToggled] = useState<boolean | null>(null);
  const expanded = toggled ?? inActivePath;
  const active = activeFolderId === folder.id;

  const [dropState, setDropState] = useState<{
    kind: "valid" | "invalid";
    reason?: string;
  } | null>(null);
  const [springArmed, setSpringArmed] = useState(false);
  const springTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSpring = useCallback(() => {
    if (springTimerRef.current !== null) {
      clearTimeout(springTimerRef.current);
      springTimerRef.current = null;
    }
    setSpringArmed(false);
  }, []);

  useEffect(() => clearSpring, [clearSpring]);
  useEffect(() => {
    if (!dnd.dragging) {
      clearSpring();
      setDropState(null);
    }
  }, [dnd.dragging, clearSpring]);

  const kidsQ = useFolderChildren(folder.id, {
    enabled: expanded && (memoryEnabled || folder.kind !== "sealed"),
  });
  const subfolders = (kidsQ.data?.pages.flatMap((p) => p.folders) ?? []).filter(
    (f) => memoryEnabled || f.kind !== "sealed",
  );
  if (!memoryEnabled && folder.kind === "sealed") return null;

  const href = `/f/${encodeURIComponent(folder.id)}`;
  const go = (e: MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    setOpenMobile(false);
    void navigate({ to: href as string });
  };

  const toggle = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setToggled(!expanded);
  };

  const can = folderCanForSpace(folder, hosted, meId, guest);
  const spaceLabel = (() => {
    if (
      !folder.spaceId ||
      folder.spaceId === hosted.personalSpaceId ||
      folder.spaceId === meId
    ) {
      return "My Artifacts";
    }
    const sp = hosted.spaces.find((s) => s.id === folder.spaceId);
    return sp ? sharedSpaceName(sp.name) : "Space";
  })();

  const dropInfo: DropTargetInfo = {
    folderId: folder.id,
    name: folder.name,
    spaceId: folder.spaceId ?? null,
    sealed: folder.kind === "sealed",
    readOnly: !can.move && folder.kind === "normal",
    isRail: true,
  };

  const targetId = `rail-folder:${folder.id}`;
  const isCtxOpen = ctx.enabled && ctx.openTargetId === targetId;
  const activeDrop = dnd.enabled && dnd.dragging ? dropState : null;

  const openFolderMenu = (
    anchor: { x: number; y: number },
    openerEl: HTMLElement | null,
    mode?: "menu" | "sheet",
  ) => {
    const built = buildFolderMenuGroups({
      folder,
      can,
      onOpen: () => {
        setOpenMobile(false);
        void navigate({ to: href as string });
      },
      onOpenNewTab: () => openInNewTab(href),
      onNewSubfolder: () =>
        dnd.openRailFolderDialog({
          kind: "new",
          parentId: folder.id,
          spaceId: folder.spaceId,
        }),
      onRename: () => dnd.openRailFolderDialog({ kind: "rename", folder }),
      onMove: () =>
        dnd.openRailFolderDialog({ kind: "move", folder, spaceLabel }),
      onMerge: () =>
        dnd.openRailFolderDialog({ kind: "merge", folder, spaceLabel }),
      onShare: () => dnd.openRailFolderDialog({ kind: "share", folder }),
      onCopyLink: () => copyAppLink(href),
      onTrash: () => dnd.openRailFolderDialog({ kind: "trash", folder }),
    });
    ctx.openMenu({
      targetId,
      title: folder.name,
      metaLabel: built.readOnly ? "Read-only" : "Folder",
      subtitle: folder.kind === "sealed" ? "Sealed folder" : "Folder",
      headerIcon: folderSheetIcon(),
      groups: built.groups,
      anchor,
      mode,
      returnFocusTo: openerEl,
    });
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!dnd.enabled || !dnd.isDragging()) return;
    e.preventDefault();
    e.stopPropagation();
    const res = dnd.validateDrop(dropInfo);
    const curDragging = dnd.dragging;
    const sameSpace =
      folder.spaceId !== undefined &&
      (!curDragging ||
        curDragging.items.every(
          (it) => it.spaceId === null || it.spaceId === folder.spaceId,
        ));
    if (res.valid) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      if (dropState?.kind !== "valid") setDropState({ kind: "valid" });
    } else {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      if (dropState?.kind !== "invalid" || dropState.reason !== res.reason) {
        setDropState({ kind: "invalid", reason: res.reason });
      }
    }
    // Spring-expand collapsed folders after 600ms hover (even if "Already here" so user can drop into a nested subfolder!).
    if (
      !expanded &&
      folder.kind !== "sealed" &&
      sameSpace &&
      (res.valid || res.reason === "Already here") &&
      springTimerRef.current === null
    ) {
      setSpringArmed(true);
      springTimerRef.current = setTimeout(() => {
        springTimerRef.current = null;
        setSpringArmed(false);
        setToggled(true);
      }, 600);
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDropState(null);
    clearSpring();
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!dnd.enabled || !dnd.isDragging()) return;
    e.preventDefault();
    e.stopPropagation();
    setDropState(null);
    clearSpring();
    void dnd.dropOnTarget(dropInfo);
  };

  const handleContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    if (!ctx.enabled || shouldAllowNativeContextMenu(e)) return;
    e.preventDefault();
    e.stopPropagation();
    openFolderMenu(
      { x: e.clientX, y: e.clientY },
      e.currentTarget,
      isPhoneViewport() ? "sheet" : "menu",
    );
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!ctx.enabled || isEditableOrModalFocus(e.target)) return;
    if ((e.shiftKey && e.key === "F10") || e.key === "ContextMenu") {
      e.preventDefault();
      e.stopPropagation();
      openFolderMenu(anchorFromElement(e.currentTarget), e.currentTarget);
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "F2" && can.rename) {
      e.preventDefault();
      dnd.openRailFolderDialog({ kind: "rename", folder });
    } else if ((e.key === "m" || e.key === "M") && can.move) {
      e.preventDefault();
      dnd.openRailFolderDialog({ kind: "move", folder, spaceLabel });
    } else if ((e.key === "s" || e.key === "S") && can.share) {
      e.preventDefault();
      dnd.openRailFolderDialog({ kind: "share", folder });
    } else if (e.key === "c" || e.key === "C") {
      e.preventDefault();
      copyAppLink(href);
    }
  };

  const rowClass =
    dnd.enabled || ctx.enabled
      ? `flex w-full min-w-0 items-center gap-0.5 oa-dnd-tree-row${
          activeDrop?.kind === "valid"
            ? " oa-dnd-tree-over"
            : activeDrop?.kind === "invalid"
              ? " oa-dnd-tree-invalid"
              : isCtxOpen
                ? " oa-ctx-tree-target"
                : ""
        }`
      : "flex w-full min-w-0 items-center gap-0.5";

  const content = (
    // biome-ignore lint/a11y/noStaticElementInteractions: drop zone and context-menu delegation wrapper around interactive folder link and chevron button
    <div
      className={rowClass}
      data-drop-target={dnd.enabled ? folder.id : undefined}
      data-drop-state={activeDrop?.kind}
      data-ctx-open={isCtxOpen ? "true" : undefined}
      onDragOver={dnd.enabled ? handleDragOver : undefined}
      onDragLeave={dnd.enabled ? handleDragLeave : undefined}
      onDrop={dnd.enabled ? handleDrop : undefined}
      onContextMenu={ctx.enabled ? handleContextMenu : undefined}
      onKeyDown={ctx.enabled ? handleKeyDown : undefined}
    >
      <button
        type="button"
        aria-label={
          expanded ? `Collapse ${folder.name}` : `Expand ${folder.name}`
        }
        aria-expanded={expanded}
        onClick={toggle}
        className="grid size-5 flex-none place-items-center rounded-sm text-muted-foreground hover:bg-[var(--oa-surface-2)] hover:text-foreground"
      >
        {expanded ? (
          <ChevronDown className="size-3.5" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5" aria-hidden="true" />
        )}
      </button>
      {depth === 0 ? (
        <SidebarMenuButton asChild isActive={active} className="min-w-0 flex-1">
          <a
            href={href}
            draggable={false}
            aria-current={active ? "page" : undefined}
            onClick={go}
          >
            {expanded || active ? (
              <FolderOpen className="size-4 flex-none" aria-hidden="true" />
            ) : (
              <FolderIcon className="size-4 flex-none" aria-hidden="true" />
            )}
            <span className="truncate">{folder.name}</span>
            {memoryEnabled && folder.kind === "sealed" && (
              <Lock
                className="ml-auto size-3 flex-none text-muted-foreground"
                aria-label="Private memory folder"
                data-memory-rail-lock=""
              />
            )}
          </a>
        </SidebarMenuButton>
      ) : (
        <SidebarMenuSubButton
          asChild
          isActive={active}
          className="min-w-0 flex-1"
        >
          <a
            href={href}
            draggable={false}
            aria-current={active ? "page" : undefined}
            onClick={go}
          >
            {expanded || active ? (
              <FolderOpen className="size-3.5 flex-none" aria-hidden="true" />
            ) : (
              <FolderIcon className="size-3.5 flex-none" aria-hidden="true" />
            )}
            <span className="truncate">{folder.name}</span>
            {memoryEnabled && folder.kind === "sealed" && (
              <Lock
                className="ml-auto size-3 flex-none text-muted-foreground"
                aria-label="Private memory folder"
                data-memory-rail-lock=""
              />
            )}
          </a>
        </SidebarMenuSubButton>
      )}
      {springArmed && !expanded && (
        <span className="oa-dnd-rail-hint mr-1" data-spring-hint="">
          Spring 600ms
        </span>
      )}
      {!springArmed && activeDrop?.kind === "invalid" && activeDrop.reason && (
        <span
          className="oa-dnd-rail-hint oa-dnd-rail-hint-bad mr-1"
          data-drop-tag="invalid"
        >
          {activeDrop.reason}
        </span>
      )}
    </div>
  );

  const children = expanded && (subfolders.length > 0 || kidsQ.hasNextPage) && (
    <SidebarMenuSub className="mr-0 pr-0">
      {subfolders.map((child) => (
        <FolderBranch
          key={child.id}
          folder={child}
          activeFolderId={activeFolderId}
          ancestorIds={ancestorIds}
          depth={depth + 1}
        />
      ))}
      {kidsQ.hasNextPage && (
        <SidebarMenuSubItem>
          <SidebarMenuSubButton asChild className="text-muted-foreground">
            <button
              type="button"
              disabled={kidsQ.isFetchingNextPage}
              onClick={() => void kidsQ.fetchNextPage()}
            >
              {kidsQ.isFetchingNextPage ? "Loading…" : "Load more…"}
            </button>
          </SidebarMenuSubButton>
        </SidebarMenuSubItem>
      )}
    </SidebarMenuSub>
  );

  if (depth === 0) {
    return (
      <SidebarMenuItem data-folder-rail-item={folder.id}>
        {content}
        {children}
      </SidebarMenuItem>
    );
  }
  return (
    <SidebarMenuSubItem data-folder-rail-item={folder.id}>
      {content}
      {children}
    </SidebarMenuSubItem>
  );
}

/**
 * Collapsible folder tree for a single space (or personal My Artifacts when spaceId is omitted).
 * Strictly gated by `folders.enabled`: returns null and fires zero requests when off.
 */
export function FolderTree({
  spaceId,
  activeFolderId,
  ancestorIds,
  nested = false,
}: {
  spaceId?: string;
  activeFolderId?: string;
  ancestorIds: ReadonlySet<string>;
  /** True when rendered inside a Space entry as a nested sub-list. */
  nested?: boolean;
}) {
  const enabled = useFlag("folders.enabled");
  const memoryEnabled = useFlag("memory.enabled");
  const topQ = useTopFolders(spaceId, { enabled });
  if (!enabled) return null;
  const folders = (topQ.data?.pages.flatMap((p) => p.items) ?? []).filter(
    (f) => memoryEnabled || f.kind !== "sealed",
  );
  if (folders.length === 0) return null;

  if (nested) {
    return (
      <SidebarMenuSub
        className="mr-0 pr-0"
        data-folder-tree={spaceId ?? "personal"}
      >
        {folders.map((f) => (
          <FolderBranch
            key={f.id}
            folder={f}
            activeFolderId={activeFolderId}
            ancestorIds={ancestorIds}
            depth={1}
          />
        ))}
        {topQ.hasNextPage && (
          <SidebarMenuSubItem>
            <SidebarMenuSubButton asChild className="text-muted-foreground">
              <button
                type="button"
                disabled={topQ.isFetchingNextPage}
                onClick={() => void topQ.fetchNextPage()}
              >
                {topQ.isFetchingNextPage ? "Loading…" : "Load more…"}
              </button>
            </SidebarMenuSubButton>
          </SidebarMenuSubItem>
        )}
      </SidebarMenuSub>
    );
  }

  return (
    <>
      {folders.map((f) => (
        <FolderBranch
          key={f.id}
          folder={f}
          activeFolderId={activeFolderId}
          ancestorIds={ancestorIds}
          depth={0}
        />
      ))}
      {topQ.hasNextPage && (
        <SidebarMenuItem>
          <SidebarMenuButton asChild className="text-muted-foreground">
            <button
              type="button"
              disabled={topQ.isFetchingNextPage}
              onClick={() => void topQ.fetchNextPage()}
            >
              {topQ.isFetchingNextPage ? "Loading…" : "Load more…"}
            </button>
          </SidebarMenuButton>
        </SidebarMenuItem>
      )}
    </>
  );
}
