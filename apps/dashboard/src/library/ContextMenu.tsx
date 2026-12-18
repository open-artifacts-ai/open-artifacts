import {
  type ArtifactSummary,
  type Folder,
  type FolderCan,
  viewerPath,
} from "@oa/shared";
import { FormatIcon } from "@oa/ui";
import {
  Archive,
  Copy,
  ExternalLink,
  Folder as FolderIcon,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Link2,
  Pencil,
  Trash2,
  UserPlus,
} from "lucide-react";
import {
  createContext,
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { ArtifactCan } from "../api/contract";
import { useFlag } from "../api/useFlag";
import type { Hosted } from "../auth/permissions";
import { useShortcutsEnabled } from "../layout/shortcuts";
import { toast } from "../layout/toast";
import { isMacPlatform } from "../palette/shortcut";
import "./dndContextMenu.css";

export type ContextMenuItemDef = {
  id: string;
  label: string;
  icon: ReactNode;
  detail?: ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
};

export type ContextMenuGroup = ContextMenuItemDef[];

export type ContextMenuSpec = {
  /** Unique identifier of the target item (e.g. `artifact:<id>`, `folder:<id>`, `rail-folder:<id>`). */
  targetId: string;
  /** Header left title (item name or "N pages selected"). */
  title: string;
  /** Header right metadata badge (e.g. "Artifact", "Folder", "Bulk actions", "Read-only"). */
  metaLabel: string;
  /** Mobile bottom sheet subtitle (e.g. "Only me · Updated 6m ago"). */
  subtitle?: string;
  /** Mobile bottom sheet icon. */
  headerIcon?: ReactNode;
  /** Action groups separated by dividers; empty groups collapse automatically. */
  groups: ContextMenuGroup[];
  /** Anchor coordinates in viewport space (used on desktop). */
  anchor: { x: number; y: number };
  /** Force mobile bottom action sheet or desktop popover; defaults to responsive (<=600px -> sheet). */
  mode?: "menu" | "sheet";
  /** Element to restore focus to when closed via Escape. */
  returnFocusTo?: HTMLElement | null;
};

type ContextMenuController = {
  /** True when `library.dnd_context_menu` flag is ON. */
  enabled: boolean;
  shortcutsEnabled: boolean;
  /** Target id whose menu is currently open (for keeping the active accent ring). */
  openTargetId: string | null;
  /** Open (or replace) the active context menu / bottom action sheet. */
  openMenu: (spec: ContextMenuSpec) => void;
  /** Close the active menu, optionally restoring focus to the opener. */
  closeMenu: (opts?: { restoreFocus?: boolean }) => void;
};

const NOOP_MENU: ContextMenuController = {
  enabled: false,
  shortcutsEnabled: true,
  openTargetId: null,
  openMenu: () => {},
  closeMenu: () => {},
};

const LibraryContextMenuCtx = createContext<ContextMenuController>(NOOP_MENU);

export const useLibraryContextMenu = () => useContext(LibraryContextMenuCtx);

/**
 * Returns true when a right-click should pass through to the browser's native
 * context menu: Shift+Right-click, inputs/editors, or an active text selection.
 */
export function shouldAllowNativeContextMenu(
  e: MouseEvent | ReactMouseEvent,
): boolean {
  if (e.shiftKey) return true;
  const target = e.target;
  if (
    target instanceof Element &&
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""]',
    )
  ) {
    return true;
  }
  if (typeof window !== "undefined") {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when focus is inside an editable field or an open modal/menu
 * so card/chip keyboard shortcuts never hijack typing or dialog controls.
 */
export function isEditableOrModalFocus(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""]',
    )
  ) {
    return true;
  }
  if (
    target.closest(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [data-ctx-menu], [data-bottom-sheet]',
    )
  ) {
    return true;
  }
  return false;
}

export function isPhoneViewport(): boolean {
  return typeof window !== "undefined" && window.innerWidth <= 600;
}

/** Filters empty groups so leading, trailing, or duplicate separators never render. */
export function normalizeMenuGroups(
  groups: readonly ContextMenuGroup[],
): ContextMenuGroup[] {
  return groups.filter((g) => g.length > 0);
}

/**
 * Computes space-level FolderCan permissions when folder detail (`folder.can`)
 * has not been fetched (Library top-level folders & left-rail FolderTree).
 * Fails closed for sealed folders, guests, or direct-shared folders without spaceId.
 */
export function folderCanForSpace(
  folder: Pick<Folder, "kind" | "spaceId">,
  hosted: Hosted,
  meId: string | undefined,
  guest: boolean,
): FolderCan {
  const none: FolderCan = {
    rename: false,
    move: false,
    share: false,
    trash: false,
    createFolder: false,
    createPage: false,
  };
  if (guest || folder.kind === "sealed" || !folder.spaceId) return none;
  const isPersonal =
    folder.spaceId === hosted.personalSpaceId ||
    (Boolean(meId) && folder.spaceId === meId);
  if (isPersonal) {
    const ownerOrPlan = hosted.cap === null || hosted.cap === "plan";
    return {
      rename: ownerOrPlan,
      move: ownerOrPlan,
      share: ownerOrPlan,
      trash: ownerOrPlan,
      createFolder: ownerOrPlan,
      createPage: hosted.cap === null,
    };
  }
  const sp = hosted.spaces.find((s) => s.id === folder.spaceId);
  if (!sp) return none;
  const canPublish =
    hosted.cap === null && (sp.myRole === "editor" || sp.myRole === "manager");
  const canManage = hosted.cap === null && sp.myRole === "manager";
  const canShare =
    (hosted.cap === null || hosted.cap === "plan") && sp.myRole === "manager";
  return {
    rename: canPublish,
    move: canManage,
    share: canShare,
    trash: canManage,
    createFolder: canPublish,
    createPage: canPublish,
  };
}

/** Copies an absolute app link to clipboard with toast feedback. */
export function copyAppLink(path: string): void {
  const url =
    typeof window !== "undefined" ? `${window.location.origin}${path}` : path;
  if (!navigator.clipboard?.writeText) {
    toast({
      title: "Couldn't copy link",
      tone: "danger",
    });
    return;
  }
  void navigator.clipboard.writeText(url).then(
    () => toast({ title: "Link copied", tone: "success" }),
    () => toast({ title: "Couldn't copy link", tone: "danger" }),
  );
}

/**
 * Shared action builder for single Artifact menus (right-click, `•••`, and
 * mobile bottom sheet), strictly gated on server `can.*` permissions.
 * When `sheet` is true (390px Bottom Action Sheet), renders the exact 7-row
 * touch sheet layout from the Design of Record (omitting Open in new tab,
 * Edit, and Duplicate).
 */
export function buildArtifactMenuGroups(opts: {
  artifact: ArtifactSummary;
  can: ArtifactCan;
  canMoveFolder: boolean;
  canDuplicate: boolean;
  sheet?: boolean;
  archivePending?: boolean;
  onOpen: () => void;
  onOpenNewTab: () => void;
  onEdit: () => void;
  onRename: () => void;
  onMove: () => void;
  onShare: () => void;
  onCopyLink: () => void;
  onDuplicate?: () => void;
  onArchive: () => void;
  onDelete: () => void;
}): { groups: ContextMenuGroup[]; readOnly: boolean } {
  const {
    can,
    canMoveFolder,
    canDuplicate,
    sheet = false,
    archivePending,
    onOpen,
    onOpenNewTab,
    onEdit,
    onRename,
    onMove,
    onShare,
    onCopyLink,
    onDuplicate,
    onArchive,
    onDelete,
  } = opts;
  const allowDuplicate = !sheet && canDuplicate && Boolean(onDuplicate);
  const canShareOrVis = can.share || can.setVisibility;
  const readOnly =
    !can.edit &&
    !canMoveFolder &&
    !canShareOrVis &&
    !allowDuplicate &&
    !can.delete;

  if (readOnly) {
    // Minimal read-only guest menu: single clean group, zero dividers (Section 2 DoR).
    return {
      readOnly: true,
      groups: [
        [
          {
            id: "open",
            label: "Open",
            icon: (
              <ExternalLink className="oa-ctx-item-ic" aria-hidden="true" />
            ),
            shortcut: "Enter",
            onSelect: onOpen,
          },
          ...(!sheet
            ? [
                {
                  id: "open-new-tab",
                  label: "Open in new tab",
                  icon: (
                    <ExternalLink
                      className="oa-ctx-item-ic"
                      aria-hidden="true"
                    />
                  ),
                  onSelect: onOpenNewTab,
                },
              ]
            : []),
          {
            id: "copy-link",
            label: "Copy link",
            icon: <Link2 className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "C",
            onSelect: onCopyLink,
          },
        ],
      ],
    };
  }

  if (sheet) {
    // Exact 7-row mobile 390px Bottom Action Sheet (Section 3 DoR):
    // Group 1: Open, Rename…, Move to folder…, Share…, Copy link
    // Group 2 (after 1 divider): Archive, Delete
    const primaryGroup: ContextMenuGroup = [
      {
        id: "open",
        label: "Open",
        icon: <ExternalLink className="oa-ctx-item-ic" aria-hidden="true" />,
        onSelect: onOpen,
      },
      ...(can.edit
        ? [
            {
              id: "rename",
              label: "Rename…",
              icon: <Pencil className="oa-ctx-item-ic" aria-hidden="true" />,
              onSelect: onRename,
            },
          ]
        : []),
      ...(canMoveFolder
        ? [
            {
              id: "move",
              label: "Move to folder…",
              icon: (
                <FolderInput className="oa-ctx-item-ic" aria-hidden="true" />
              ),
              onSelect: onMove,
            },
          ]
        : []),
      ...(canShareOrVis
        ? [
            {
              id: "share",
              label: "Share…",
              icon: <UserPlus className="oa-ctx-item-ic" aria-hidden="true" />,
              onSelect: onShare,
            },
          ]
        : []),
      {
        id: "copy-link",
        label: "Copy link",
        icon: <Link2 className="oa-ctx-item-ic" aria-hidden="true" />,
        onSelect: onCopyLink,
      },
    ];

    const destructiveGroup: ContextMenuGroup = can.delete
      ? [
          {
            id: "archive",
            label: "Archive",
            icon: <Archive className="oa-ctx-item-ic" aria-hidden="true" />,
            disabled: archivePending,
            onSelect: onArchive,
          },
          {
            id: "delete",
            label: "Delete",
            icon: <Trash2 className="oa-ctx-item-ic" aria-hidden="true" />,
            danger: true,
            onSelect: onDelete,
          },
        ]
      : [];

    return {
      readOnly: false,
      groups: normalizeMenuGroups([primaryGroup, destructiveGroup]),
    };
  }

  const group1: ContextMenuGroup = [
    {
      id: "open",
      label: "Open",
      icon: <ExternalLink className="oa-ctx-item-ic" aria-hidden="true" />,
      shortcut: "Enter",
      onSelect: onOpen,
    },
    {
      id: "open-new-tab",
      label: "Open in new tab",
      icon: <ExternalLink className="oa-ctx-item-ic" aria-hidden="true" />,
      shortcut: isMacPlatform() ? "⌘Click" : "Ctrl+Click",
      onSelect: onOpenNewTab,
    },
    ...(can.edit
      ? [
          {
            id: "edit",
            label: "Edit",
            icon: <Pencil className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "E",
            onSelect: onEdit,
          },
          {
            id: "rename",
            label: "Rename…",
            icon: <Pencil className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "F2",
            onSelect: onRename,
          },
        ]
      : []),
  ];

  const group2: ContextMenuGroup = [
    ...(canMoveFolder
      ? [
          {
            id: "move",
            label: "Move to folder…",
            icon: <FolderInput className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "M",
            onSelect: onMove,
          },
        ]
      : []),
    ...(canShareOrVis
      ? [
          {
            id: "share",
            label: "Share…",
            icon: <UserPlus className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "S",
            onSelect: onShare,
          },
        ]
      : []),
    {
      id: "copy-link",
      label: "Copy link",
      icon: <Link2 className="oa-ctx-item-ic" aria-hidden="true" />,
      shortcut: "C",
      onSelect: onCopyLink,
    },
    ...(allowDuplicate && onDuplicate
      ? [
          {
            id: "duplicate",
            label: "Duplicate",
            icon: <Copy className="oa-ctx-item-ic" aria-hidden="true" />,
            onSelect: onDuplicate,
          },
        ]
      : []),
  ];

  const group3: ContextMenuGroup = can.delete
    ? [
        {
          id: "archive",
          label: "Archive",
          icon: <Archive className="oa-ctx-item-ic" aria-hidden="true" />,
          shortcut: "A",
          disabled: archivePending,
          onSelect: onArchive,
        },
        {
          id: "delete",
          label: "Delete",
          icon: <Trash2 className="oa-ctx-item-ic" aria-hidden="true" />,
          shortcut: "⌫",
          danger: true,
          onSelect: onDelete,
        },
      ]
    : [];

  return {
    readOnly: false,
    groups: normalizeMenuGroups([group1, group2, group3]),
  };
}

/** Shared action builder for multi-selected Artifact context menus. */
export function buildMultiArtifactMenuGroups(opts: {
  count: number;
  canMoveAll: boolean;
  archivePending?: boolean;
  onMoveAll: () => void;
  onArchiveAll: () => void;
  onDeleteAll: () => void;
}): ContextMenuGroup[] {
  const {
    count,
    canMoveAll,
    archivePending,
    onMoveAll,
    onArchiveAll,
    onDeleteAll,
  } = opts;
  const pageWord = count === 1 ? "page" : "pages";
  return normalizeMenuGroups([
    canMoveAll
      ? [
          {
            id: "move-multi",
            label: `Move ${count} ${pageWord} to folder…`,
            icon: <FolderInput className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "M",
            onSelect: onMoveAll,
          },
        ]
      : [],
    [
      {
        id: "archive-multi",
        label: `Archive ${count} ${pageWord}`,
        icon: <Archive className="oa-ctx-item-ic" aria-hidden="true" />,
        shortcut: "A",
        disabled: archivePending,
        onSelect: onArchiveAll,
      },
      {
        id: "delete-multi",
        label: `Delete ${count} ${pageWord}`,
        icon: <Trash2 className="oa-ctx-item-ic" aria-hidden="true" />,
        shortcut: "⌫",
        danger: true,
        onSelect: onDeleteAll,
      },
    ],
  ]);
}

/**
 * Shared 1:1 action builder for Folder menus (Folder chips in Library & FolderView,
 * left-rail FolderTree rows, `•••` triggers, and mobile bottom sheet).
 */
export function buildFolderMenuGroups(opts: {
  folder: Pick<Folder, "id" | "name" | "kind">;
  can: FolderCan;
  onOpen: () => void;
  onOpenNewTab: () => void;
  onNewSubfolder?: () => void;
  onRename?: () => void;
  onMove?: () => void;
  onMerge?: () => void;
  onShare?: () => void;
  onCopyLink: () => void;
  onTrash?: () => void;
}): { groups: ContextMenuGroup[]; readOnly: boolean } {
  const {
    folder,
    can,
    onOpen,
    onOpenNewTab,
    onNewSubfolder,
    onRename,
    onMove,
    onMerge,
    onShare,
    onCopyLink,
    onTrash,
  } = opts;
  const isNormal = folder.kind === "normal";
  const canSub = isNormal && can.createFolder && Boolean(onNewSubfolder);
  const canRen = isNormal && can.rename && Boolean(onRename);
  const canMov = isNormal && can.move && Boolean(onMove);
  const canMrg = isNormal && can.move && can.trash && Boolean(onMerge);
  const canShr = isNormal && can.share && Boolean(onShare);
  const canTrsh = isNormal && can.trash && Boolean(onTrash);
  const readOnly =
    !canSub && !canRen && !canMov && !canMrg && !canShr && !canTrsh;

  if (readOnly) {
    return {
      readOnly: true,
      groups: [
        [
          {
            id: "open",
            label: "Open",
            icon: <FolderOpen className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "Enter",
            onSelect: onOpen,
          },
          {
            id: "open-new-tab",
            label: "Open in new tab",
            icon: (
              <ExternalLink className="oa-ctx-item-ic" aria-hidden="true" />
            ),
            onSelect: onOpenNewTab,
          },
          {
            id: "copy-link",
            label: "Copy link",
            icon: <Link2 className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "C",
            onSelect: onCopyLink,
          },
        ],
      ],
    };
  }

  const group1: ContextMenuGroup = [
    {
      id: "open",
      label: "Open",
      icon: <FolderOpen className="oa-ctx-item-ic" aria-hidden="true" />,
      shortcut: "Enter",
      onSelect: onOpen,
    },
    {
      id: "open-new-tab",
      label: "Open in new tab",
      icon: <ExternalLink className="oa-ctx-item-ic" aria-hidden="true" />,
      onSelect: onOpenNewTab,
    },
    ...(canSub && onNewSubfolder
      ? [
          {
            id: "new-subfolder",
            label: "New subfolder…",
            icon: <FolderPlus className="oa-ctx-item-ic" aria-hidden="true" />,
            onSelect: onNewSubfolder,
          },
        ]
      : []),
    ...(canRen && onRename
      ? [
          {
            id: "rename",
            label: "Rename…",
            icon: <Pencil className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "F2",
            onSelect: onRename,
          },
        ]
      : []),
  ];

  const group2: ContextMenuGroup = [
    ...(canMov && onMove
      ? [
          {
            id: "move",
            label: "Move…",
            icon: <FolderInput className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "M",
            onSelect: onMove,
          },
        ]
      : []),
    ...(canMrg && onMerge
      ? [
          {
            id: "merge",
            label: "Merge into…",
            icon: <FolderIcon className="oa-ctx-item-ic" aria-hidden="true" />,
            onSelect: onMerge,
          },
        ]
      : []),
    ...(canShr && onShare
      ? [
          {
            id: "share",
            label: "Share…",
            icon: <UserPlus className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "S",
            onSelect: onShare,
          },
        ]
      : []),
    {
      id: "copy-link",
      label: "Copy link",
      icon: <Link2 className="oa-ctx-item-ic" aria-hidden="true" />,
      shortcut: "C",
      onSelect: onCopyLink,
    },
  ];

  const group3: ContextMenuGroup =
    canTrsh && onTrash
      ? [
          {
            id: "trash",
            label: "Move to trash",
            icon: <Trash2 className="oa-ctx-item-ic" aria-hidden="true" />,
            shortcut: "⌫",
            danger: true,
            onSelect: onTrash,
          },
        ]
      : [];

  return {
    readOnly: false,
    groups: normalizeMenuGroups([group1, group2, group3]),
  };
}

/**
 * 500ms touch long-press recognizer that cancels immediately if the finger moves
 * >8px (so normal vertical scrolling on 390px phones is never hijacked).
 */
export function useLongPress(opts: {
  enabled: boolean;
  delayMs?: number;
  moveThresholdPx?: number;
  onLongPress: (el: HTMLElement, pt: { x: number; y: number }) => void;
}) {
  const { enabled, delayMs = 500, moveThresholdPx = 8, onLongPress } = opts;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const firedRef = useRef(false);
  const cbRef = useRef(onLongPress);
  cbRef.current = onLongPress;

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startRef.current = null;
  }, []);

  useEffect(() => cancel, [cancel]);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (!enabled || e.pointerType !== "touch") return;
      if (
        e.target instanceof Element &&
        e.target.closest('button, input, [role="button"]')
      ) {
        return;
      }
      cancel();
      firedRef.current = false;
      const el = e.currentTarget;
      const pt = { x: e.clientX, y: e.clientY };
      startRef.current = pt;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        startRef.current = null;
        firedRef.current = true;
        cbRef.current(el, pt);
      }, delayMs);
    },
    [enabled, delayMs, cancel],
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (!startRef.current) return;
      const dx = e.clientX - startRef.current.x;
      const dy = e.clientY - startRef.current.y;
      if (Math.hypot(dx, dy) > moveThresholdPx) {
        cancel();
      }
    },
    [moveThresholdPx, cancel],
  );

  const onClickCapture = useCallback((e: ReactMouseEvent<HTMLElement>) => {
    if (!firedRef.current) return;
    firedRef.current = false;
    e.preventDefault();
    e.stopPropagation();
  }, []);

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onClickCapture,
  };
}

/** Computes a viewport-clamped anchor position so the menu never clips off-screen. */
export function clampMenuPosition(
  anchor: { x: number; y: number },
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
): { left: number; top: number } {
  const w = menuSize.width > 0 ? menuSize.width : 248;
  const h = menuSize.height > 0 ? menuSize.height : 280;
  const maxLeft = Math.max(margin, viewport.width - w - margin);
  const maxTop = Math.max(margin, viewport.height - h - margin);
  return {
    left: Math.min(Math.max(margin, anchor.x), maxLeft),
    top: Math.min(Math.max(margin, anchor.y), maxTop),
  };
}

function ContextMenuPopover({
  spec,
  onClose,
}: {
  spec: ContextMenuSpec;
  onClose: (opts?: { restoreFocus?: boolean }) => void;
}) {
  const { shortcutsEnabled } = useLibraryContextMenu();
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const groups = useMemo(() => normalizeMenuGroups(spec.groups), [spec.groups]);
  const flatItems = useMemo(() => groups.flat(), [groups]);

  const [pos, setPos] = useState<{ left: number; top: number }>(() =>
    clampMenuPosition(
      spec.anchor,
      { width: 248, height: 280 },
      {
        width: typeof window !== "undefined" ? window.innerWidth : 1280,
        height: typeof window !== "undefined" ? window.innerHeight : 900,
      },
    ),
  );
  const [activeIndex, setActiveIndex] = useState<number>(() =>
    flatItems.findIndex((i) => !i.disabled),
  );

  useLayoutEffect(() => {
    const el = menuRef.current;
    const rect = el?.getBoundingClientRect();
    const measured = {
      width: rect?.width || 248,
      height: rect?.height || Math.min(340, flatItems.length * 32 + 44),
    };
    setPos(
      clampMenuPosition(spec.anchor, measured, {
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    );
  }, [spec.anchor, flatItems.length]);

  useEffect(() => {
    const firstEnabled = flatItems.findIndex((i) => !i.disabled);
    setActiveIndex(firstEnabled);
    if (firstEnabled >= 0) {
      itemRefs.current[firstEnabled]?.focus();
    } else {
      menuRef.current?.focus();
    }
  }, [flatItems]);

  const moveFocus = (delta: 1 | -1) => {
    if (flatItems.length === 0) return;
    let idx = activeIndex < 0 ? 0 : activeIndex;
    for (let step = 0; step < flatItems.length; step++) {
      idx = (idx + delta + flatItems.length) % flatItems.length;
      if (!flatItems[idx]?.disabled) {
        setActiveIndex(idx);
        itemRefs.current[idx]?.focus();
        return;
      }
    }
  };

  const focusEdge = (first: boolean) => {
    const idx = first
      ? flatItems.findIndex((i) => !i.disabled)
      : (() => {
          for (let i = flatItems.length - 1; i >= 0; i--) {
            if (!flatItems[i]?.disabled) return i;
          }
          return -1;
        })();
    if (idx >= 0) {
      setActiveIndex(idx);
      itemRefs.current[idx]?.focus();
    }
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      moveFocus(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      moveFocus(-1);
    } else if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      focusEdge(true);
    } else if (e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      focusEdge(false);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose({ restoreFocus: true });
    } else if (e.key === "Tab") {
      onClose({ restoreFocus: false });
    } else if (
      shortcutsEnabled &&
      !e.repeat &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      !e.nativeEvent?.isComposing &&
      e.key !== "Enter" &&
      e.key !== " " &&
      !(
        e.target instanceof HTMLElement &&
        (e.target.tagName === "INPUT" ||
          e.target.tagName === "TEXTAREA" ||
          e.target.isContentEditable)
      )
    ) {
      const matched = flatItems.find((item) => {
        if (!item.shortcut || item.disabled) return false;
        const sc = item.shortcut;
        if (sc === "⌫") return e.key === "Backspace" || e.key === "Delete";
        if (/^F\d{1,2}$/.test(sc)) return e.key === sc;
        if (sc.length === 1) return e.key.toLowerCase() === sc.toLowerCase();
        return false;
      });
      if (matched) {
        e.preventDefault();
        e.stopPropagation();
        onClose({ restoreFocus: false });
        matched.onSelect();
      }
    }
  };

  let runningIdx = 0;
  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      aria-label={`Actions for ${spec.title}`}
      data-ctx-menu=""
      data-ctx-target-id={spec.targetId}
      className="oa-ctx-menu"
      style={{ left: pos.left, top: pos.top }}
      onKeyDown={handleKeyDown}
      onContextMenu={(e) => {
        if (!e.shiftKey) e.preventDefault();
      }}
    >
      <div className="oa-ctx-hd">
        <span className="oa-ctx-hd-title">{spec.title}</span>
        <span className="oa-ctx-hd-meta">{spec.metaLabel}</span>
      </div>
      {groups.map((grp, gIdx) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static group ordering
        <Fragment key={gIdx}>
          {gIdx > 0 && <hr className="oa-ctx-sep" />}
          {grp.map((item) => {
            const idx = runningIdx++;
            return (
              <button
                key={item.id}
                ref={(node) => {
                  itemRefs.current[idx] = node;
                }}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                data-ctx-action={item.id}
                data-highlighted={activeIndex === idx ? "true" : undefined}
                className={`oa-ctx-item${item.danger ? " oa-ctx-item-danger" : ""}`}
                onMouseEnter={() => {
                  if (!item.disabled) setActiveIndex(idx);
                }}
                onClick={() => {
                  if (item.disabled) return;
                  onClose({ restoreFocus: false });
                  item.onSelect();
                }}
              >
                {item.icon}
                <span className="oa-ctx-item-txt">{item.label}</span>
                {item.detail}
                {item.shortcut &&
                  (shortcutsEnabled ||
                    item.shortcut === "Enter" ||
                    item.id === "open-new-tab") && (
                    <span className="oa-ctx-kbd" aria-hidden="true">
                      {item.shortcut}
                    </span>
                  )}
              </button>
            );
          })}
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}

function BottomActionSheet({
  spec,
  onClose,
}: {
  spec: ContextMenuSpec;
  onClose: (opts?: { restoreFocus?: boolean }) => void;
}) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const firstBtnRef = useRef<HTMLButtonElement | null>(null);
  const groups = useMemo(() => normalizeMenuGroups(spec.groups), [spec.groups]);

  useEffect(() => {
    void groups;
    firstBtnRef.current?.focus();
  }, [groups]);

  let assignedFirst = false;
  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop scrim closes modal bottom sheet on outside tap
    <div
      className="oa-sheet-scrim"
      data-bottom-sheet-scrim=""
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose({ restoreFocus: true });
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose({ restoreFocus: true });
        }
      }}
    >
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Actions for ${spec.title}`}
        data-bottom-sheet=""
        data-ctx-target-id={spec.targetId}
        className="oa-sheet"
      >
        <div className="oa-sheet-handle" aria-hidden="true" />
        <div className="oa-sheet-head">
          {spec.headerIcon}
          <div className="min-w-0 flex-1">
            <strong className="block truncate text-[13px] text-foreground">
              {spec.title}
            </strong>
            <span className="block truncate text-[11px] text-muted-foreground">
              {spec.subtitle ?? spec.metaLabel}
            </span>
          </div>
        </div>
        {groups.map((grp, gIdx) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static group ordering
          <Fragment key={gIdx}>
            {gIdx > 0 && <hr className="oa-ctx-sep" />}
            {grp.map((item) => {
              const attachFirst = !assignedFirst && !item.disabled;
              if (attachFirst) assignedFirst = true;
              return (
                <button
                  key={item.id}
                  ref={attachFirst ? firstBtnRef : undefined}
                  type="button"
                  disabled={item.disabled}
                  data-ctx-action={item.id}
                  className={`oa-sheet-row${item.danger ? " oa-sheet-row-danger" : ""}`}
                  onClick={() => {
                    if (item.disabled) return;
                    onClose({ restoreFocus: false });
                    item.onSelect();
                  }}
                >
                  {item.icon}
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {item.detail}
                </button>
              );
            })}
          </Fragment>
        ))}
      </div>
    </div>,
    document.body,
  );
}

export function LibraryContextMenuProvider({
  children,
}: {
  children: ReactNode;
}) {
  const enabled = useFlag("library.dnd_context_menu");
  const shortcutsEnabled = useShortcutsEnabled();
  const [menu, setMenu] = useState<ContextMenuSpec | null>(null);
  const menuRef = useRef<ContextMenuSpec | null>(null);
  menuRef.current = menu;

  const closeMenu = useCallback((opts?: { restoreFocus?: boolean }) => {
    const cur = menuRef.current;
    setMenu(null);
    menuRef.current = null;
    if (opts?.restoreFocus && cur?.returnFocusTo?.isConnected) {
      cur.returnFocusTo.focus();
    }
  }, []);

  const openMenu = useCallback(
    (spec: ContextMenuSpec) => {
      if (!enabled) return;
      const normalized = normalizeMenuGroups(spec.groups);
      if (normalized.length === 0) return;
      const next: ContextMenuSpec = { ...spec, groups: normalized };
      setMenu(next);
      menuRef.current = next;
    },
    [enabled],
  );

  // Close automatically when the flag flips off.
  useEffect(() => {
    if (!enabled && menu) {
      setMenu(null);
      menuRef.current = null;
    }
  }, [enabled, menu]);

  // Global dismissal on outside click, Escape, scroll, or resize.
  useEffect(() => {
    if (!menu) return;
    const onOutsideDown = (e: MouseEvent | PointerEvent) => {
      const target = e.target;
      if (
        target instanceof Element &&
        target.closest("[data-ctx-menu], [data-bottom-sheet]")
      ) {
        return;
      }
      // If right-clicking another context-menu target, let its contextmenu event replace us immediately.
      if (e.button === 2) return;
      closeMenu({ restoreFocus: false });
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMenu({ restoreFocus: true });
      }
    };
    const onScroll = (e: Event) => {
      const target = e.target;
      if (
        target instanceof Element &&
        target.closest("[data-ctx-menu], [data-bottom-sheet]")
      ) {
        return;
      }
      closeMenu({ restoreFocus: false });
    };
    const onResize = () => closeMenu({ restoreFocus: false });

    document.addEventListener("pointerdown", onOutsideDown, true);
    document.addEventListener("mousedown", onOutsideDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onOutsideDown, true);
      document.removeEventListener("mousedown", onOutsideDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [menu, closeMenu]);

  const value = useMemo<ContextMenuController>(
    () => ({
      enabled,
      shortcutsEnabled,
      openTargetId: menu?.targetId ?? null,
      openMenu,
      closeMenu,
    }),
    [enabled, shortcutsEnabled, menu?.targetId, openMenu, closeMenu],
  );

  const renderAsSheet =
    menu !== null &&
    (menu.mode === "sheet" || (menu.mode !== "menu" && isPhoneViewport()));

  return (
    <LibraryContextMenuCtx.Provider value={value}>
      {children}
      {enabled && menu && typeof document !== "undefined" ? (
        renderAsSheet ? (
          <BottomActionSheet spec={menu} onClose={closeMenu} />
        ) : (
          <ContextMenuPopover spec={menu} onClose={closeMenu} />
        )
      ) : null}
    </LibraryContextMenuCtx.Provider>
  );
}

/** Helper to anchor a menu cleanly to a trigger element (used for `•••` button and Shift+F10). */
export function anchorFromElement(el: HTMLElement): { x: number; y: number } {
  const rect = el.getBoundingClientRect();
  return { x: rect.left, y: rect.bottom + 4 };
}

/** Helper to open a path in a new tab safely. */
export function openInNewTab(path: string): void {
  window.open(path, "_blank", "noopener,noreferrer");
}

/** Helper for artifact mobile sheet header icon. */
export function artifactSheetIcon(
  format: ArtifactSummary["format"],
): ReactNode {
  return <FormatIcon format={format} size={15} decorative />;
}

/** Helper for folder mobile sheet header icon. */
export function folderSheetIcon(): ReactNode {
  return (
    <FolderIcon
      className="size-[15px] flex-none text-muted-foreground"
      aria-hidden="true"
    />
  );
}

/** Convenience builder for viewer path link copy. */
export function copyArtifactLink(artifactId: string): void {
  copyAppLink(viewerPath(artifactId));
}
