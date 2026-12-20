import type { Folder, MySpace } from "@oa/shared";
import { useSidebar } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import {
  ChevronDown,
  ChevronRight,
  Folder as FolderIcon,
  FolderOpen,
  Loader2,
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
import { SharedFolderRow } from "./SharedFolderRow";
import "./folderTree.css";

const FOLDER_ROUTE_RE = /^\/(?:f|folders)\/([^/]+)\/?$/i;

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

/**
 * Tapered left indentation: 16px per level for depths 0..4, then progressively
 * smaller steps (10px -> 6px -> 2px) through depth 20 so every adjacent depth
 * in both personal (0..19) and shared (1..20) trees stays visually distinct
 * without crowding the rail.
 */
export const padLeft = (depth: number): number => {
  if (depth <= 0) return 4;
  const d1 = Math.min(depth, 4);
  const d2 = Math.min(Math.max(depth - 4, 0), 2);
  const d3 = Math.min(Math.max(depth - 6, 0), 3);
  const d4 = Math.min(Math.max(depth - 9, 0), 11);
  return 4 + d1 * 16 + d2 * 10 + d3 * 6 + d4 * 2;
};

/**
 * Compact monotonic left indentation during active drag-over so deep rows
 * preserve a subtle depth cue (4px..24px across depths 0..20) while reserving
 * room for the folder link and complete drag feedback pill.
 */
export const dragPadLeft = (depth: number): number => {
  if (depth <= 0) return 4;
  return Math.min(padLeft(depth), 4 + Math.min(depth, 20));
};

/**
 * Compact label for invalid rail drop reasons so the pill renders completely
 * without internal ellipsis truncation on a 224px desktop rail.
 */
export const compactRailInvalidReason = (reason: string): string =>
  reason === "Different root folder" ? "Different root" : reason;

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
    enabled: expanded,
  });
  const subfolders = (kidsQ.data?.pages.flatMap((p) => p.folders) ?? []).filter(
    (f) => f.kind !== "sealed",
  );

  // #4374: once children are loaded and there are 0 subfolders, treat as leaf
  const isLeaf =
    kidsQ.isSuccess && subfolders.length === 0 && !kidsQ.hasNextPage;
  const isLoading = expanded && kidsQ.isPending;
  const isError = expanded && kidsQ.isError;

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
    return sp ? sharedSpaceName(sp.name) : "Shared folder";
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
    if (!dnd.enabled || !dnd.ownsDrag(e)) return;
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
    if (!dnd.enabled || !dnd.ownsDrag(e)) return;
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
    if (!ctx.shortcutsEnabled || e.metaKey || e.ctrlKey || e.altKey) return;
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

  // #4374: Determine whether to show the caret
  const showCaret = !isLeaf || isLoading;

  // Build unified row classes
  const dndClasses =
    activeDrop?.kind === "valid"
      ? " oa-dnd-tree-over"
      : activeDrop?.kind === "invalid"
        ? " oa-dnd-tree-invalid"
        : isCtxOpen
          ? " oa-ctx-tree-target"
          : "";

  return (
    <li data-folder-rail-item={folder.id}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: drop zone and context-menu delegation wrapper */}
      <div
        className={`oa-ft-row${active ? " oa-ft-active" : ""}${dnd.enabled || ctx.enabled ? ` oa-dnd-tree-row${dndClasses}` : ""}`}
        style={{
          paddingLeft: activeDrop ? dragPadLeft(depth) : padLeft(depth),
        }}
        data-folder-depth={depth}
        data-drop-target={dnd.enabled ? folder.id : undefined}
        data-drop-state={activeDrop?.kind}
        data-ctx-open={isCtxOpen ? "true" : undefined}
        onDragOver={dnd.enabled ? handleDragOver : undefined}
        onDragLeave={dnd.enabled ? handleDragLeave : undefined}
        onDrop={dnd.enabled ? handleDrop : undefined}
        onContextMenu={ctx.enabled ? handleContextMenu : undefined}
        onKeyDown={ctx.enabled ? handleKeyDown : undefined}
      >
        {showCaret ? (
          <button
            type="button"
            className="oa-ft-caret"
            aria-label={
              expanded ? `Collapse ${folder.name}` : `Expand ${folder.name}`
            }
            aria-expanded={expanded}
            aria-busy={isLoading || undefined}
            onClick={toggle}
          >
            {isLoading ? (
              <span
                className="inline-flex items-center justify-center"
                role="status"
                aria-label={`Loading ${folder.name}`}
              >
                <Loader2 className="oa-ft-spinner size-3" aria-hidden="true" />
              </span>
            ) : expanded ? (
              <ChevronDown className="size-3" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3" aria-hidden="true" />
            )}
          </button>
        ) : (
          <span className="oa-ft-caret-spacer" aria-hidden="true" />
        )}
        <a
          href={href}
          draggable={false}
          aria-current={active ? "page" : undefined}
          className="oa-ft-link"
          onClick={go}
        >
          {expanded || active ? (
            <FolderOpen className="oa-ft-folder-icon" aria-hidden="true" />
          ) : (
            <FolderIcon className="oa-ft-folder-icon" aria-hidden="true" />
          )}
          <span className="oa-ft-name" title={folder.name}>
            {folder.name}
          </span>
          {folder.kind === "sealed" && (
            <Lock
              className="oa-ft-lock"
              aria-label="Private memory folder"
              data-memory-rail-lock=""
            />
          )}
        </a>
        {springArmed && !expanded ? (
          <span
            className="oa-dnd-rail-hint oa-ft-drag-pill"
            data-spring-hint=""
          >
            Spring 600ms
          </span>
        ) : activeDrop?.kind === "valid" ? (
          <span className="oa-ft-drop-badge oa-ft-drag-pill">Drop</span>
        ) : activeDrop?.kind === "invalid" && activeDrop.reason ? (
          <span
            className="oa-dnd-rail-hint oa-dnd-rail-hint-bad oa-ft-drag-pill oa-ft-drag-pill-shrink"
            data-drop-tag="invalid"
            title={activeDrop.reason}
          >
            {compactRailInvalidReason(activeDrop.reason)}
          </span>
        ) : null}
      </div>

      {/* Loading shimmer rows */}
      {isLoading && (
        <ul className="oa-ft-list" aria-label="Loading subfolders">
          <li
            className="oa-ft-skel-row"
            style={{ paddingLeft: padLeft(depth + 1) + 18 + 2 }}
          >
            <span className="oa-ft-skel-ico" />
            <span className="oa-ft-skel-bar" style={{ width: "62%" }} />
          </li>
          <li
            className="oa-ft-skel-row"
            style={{ paddingLeft: padLeft(depth + 1) + 18 + 2 }}
          >
            <span className="oa-ft-skel-ico" />
            <span className="oa-ft-skel-bar" style={{ width: "44%" }} />
          </li>
        </ul>
      )}

      {/* Error state: "Couldn't load · Retry" */}
      {isError && !isLoading && (
        <div
          className="oa-ft-err-sub"
          style={{ paddingLeft: Math.min(padLeft(depth + 1) + 18 + 2, 96) }}
        >
          <span>Couldn't load</span>
          <button
            type="button"
            className="oa-ft-retry-link"
            onClick={() => void kidsQ.refetch()}
          >
            Retry
          </button>
        </div>
      )}

      {/* Expanded children: NO "No subfolders" row for leaf folders (Drive style) */}
      {expanded && subfolders.length > 0 && (
        <ul className="oa-ft-list">
          {subfolders.map((child) => (
            <FolderBranch
              key={child.id}
              folder={child}
              activeFolderId={activeFolderId}
              ancestorIds={ancestorIds}
              depth={depth + 1}
            />
          ))}
        </ul>
      )}
      {expanded && kidsQ.hasNextPage && (
        <div
          className="oa-ft-load-more"
          style={{ paddingLeft: padLeft(depth + 1) + 18 + 2 }}
        >
          <button
            type="button"
            disabled={kidsQ.isFetchingNextPage}
            onClick={() => void kidsQ.fetchNextPage()}
          >
            {kidsQ.isFetchingNextPage ? "Loading…" : "Load more…"}
          </button>
        </div>
      )}
    </li>
  );
}

/**
 * Collapsible folder tree for a shared root or the personal My Artifacts group.
 * When folders are off only shared root links remain. No folder requests fire.
 * #4374: sealed Memory folders are filtered out of the tree (Memory moves to Primary nav).
 */
export function FolderTree({
  root,
  activeRoot = false,
  inActivePath = false,
  activeFolderId,
  ancestorIds,
}: {
  root?: MySpace;
  activeRoot?: boolean;
  inActivePath?: boolean;
  activeFolderId?: string;
  ancestorIds: ReadonlySet<string>;
}) {
  const enabled = useFlag("folders.enabled");
  const spaceId = root?.id;
  const topQ = useTopFolders(spaceId, { enabled });
  // #4374+#4384: filter sealed Memory folders from the tree — Memory is now in Primary nav.
  const folders = (topQ.data?.pages.flatMap((p) => p.items) ?? []).filter(
    (f) => f.kind !== "sealed",
  );
  const { hasNextPage, isFetching, isError, fetchNextPage } = topQ;
  // A page containing only sealed folders doesn't establish that this is a leaf.
  useEffect(() => {
    if (enabled && !folders.length && hasNextPage && !isFetching && !isError)
      void fetchNextPage();
  }, [
    enabled,
    folders.length,
    hasNextPage,
    isFetching,
    isError,
    fetchNextPage,
  ]);

  const tree =
    enabled && folders.length > 0 ? (
      <ul className="oa-ft-list" data-folder-tree={spaceId ?? "personal"}>
        {folders.map((f) => (
          <FolderBranch
            key={f.id}
            folder={f}
            activeFolderId={activeFolderId}
            ancestorIds={ancestorIds}
            depth={root ? 1 : 0}
          />
        ))}
        {topQ.hasNextPage && (
          <li
            className="oa-ft-load-more"
            style={{ paddingLeft: padLeft(root ? 1 : 0) }}
          >
            <button
              type="button"
              disabled={topQ.isFetchingNextPage}
              onClick={() => void topQ.fetchNextPage()}
            >
              {topQ.isFetchingNextPage ? "Loading…" : "Load more…"}
            </button>
          </li>
        )}
      </ul>
    ) : null;
  if (!root) return tree;
  return (
    <SharedFolderRow
      root={root}
      active={activeRoot}
      inActivePath={inActivePath}
      loading={enabled && (activeRoot || inActivePath) && !tree && isFetching}
      retry={
        enabled && isError
          ? () =>
              void (topQ.isFetchNextPageError
                ? fetchNextPage()
                : topQ.refetch())
          : undefined
      }
    >
      {tree}
    </SharedFolderRow>
  );
}
