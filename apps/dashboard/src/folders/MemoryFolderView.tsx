import {
  type ArtifactSummary,
  type Folder,
  type FolderDetail,
  MEMORY_LIMITS,
  MemoryAlwaysOnToggleOutputSchema,
  R,
} from "@oa/shared";
import { Skeleton } from "@oa/ui/shadcn";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ChevronRight,
  FileText,
  Folder as FolderIcon,
  GripVertical,
  Lock,
  Trash2,
} from "lucide-react";
import {
  type DragEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { ApiClientError, api } from "../api/client";
import { fk, moveArtifactFolderRequest } from "../api/folders";
import { LoadError } from "../layout/LoadError";
import { StickyTopBar } from "../layout/stickyTopBar";
import { AppLink } from "../library/AppLink";
import { relativeTime } from "../library/time";
import { PAGE } from "../library/ui";
import { useMemorySetup } from "../settings/useMemorySetup";
import { Tip } from "../viewer/comments/threadAgents";
import "../library/dndContextMenu.css";
import "./memoryUi.css";
import { MemoryProposalBanner } from "../memory-import/MemoryProposalBanner";
import { DragGhostPill } from "./DragGhostPill";
import { getTransparentDragImage } from "./FolderDndContext";
import { MemoryConnect } from "./MemoryConnect";
import { MEMORY_DRAG_TYPE, setMemoryGlobalDrag } from "./memoryDragStore";

export const ALWAYS_ON_TIP =
  "Loaded automatically into every agent session's instructions (counts toward your Always-on character budget).";
export const PROJECT_ALWAYS_ON_TIP =
  "Loaded automatically into the instructions of agent sessions for this project only (counts toward your Always-on character budget).";
export const ON_DEMAND_TIP =
  "Stored privately and fetched only when an agent searches or reads your Memory (does not use your Always-on budget).";

function formatKb(bytes: number): string {
  const kb = bytes / 1024;
  return kb === Math.floor(kb) ? String(kb) : kb.toFixed(1);
}

function formatCompactChars(n: number): string {
  if (n >= 1000) {
    const k = n / 1000;
    return `${k === Math.floor(k) ? String(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(n);
}

function fillTone(pct: number): "" | " warn" | " danger" {
  if (pct >= 95) return " danger";
  if (pct >= 80) return " warn";
  return "";
}

function memoryActionError(
  error: unknown,
  action: "move" | "delete" | "alwaysOn",
  title?: string,
): string {
  const target = title ? `"${title}"` : "this memory";
  const fallback =
    action === "move"
      ? `Couldn't move ${target}. Check your connection and try again.`
      : action === "delete"
        ? `Couldn't delete ${target}. Check your connection and try again.`
        : `Couldn't update Always-on for ${target}. Check your connection and try again.`;
  if (error instanceof ApiClientError && error.status === 0) return fallback;
  if (!(error instanceof Error) || !error.message.trim()) return fallback;
  const msg = error.message.trim();
  if (
    /^Unexpected response\b|\bHTTP\s*5\d\d\b|failed to fetch|load failed|fetch failed|network/i.test(
      msg,
    )
  ) {
    return fallback;
  }
  return msg;
}

type MemoryItemProps = {
  p: ArtifactSummary;
  scope: "global" | "project";
  itemMeta:
    | {
        alwaysOn?: boolean;
        chars?: number;
        alwaysOnPending?: boolean;
        pendingAskArtifactId?: string;
        pendingAskThreadId?: string;
      }
    | undefined;
  isOwner: boolean;
  parentFolderId: string | null;
  subfolders: readonly Folder[];
  onMoved: (
    seq: number,
    item: ArtifactSummary,
    destFolderId: string,
    destName: string,
  ) => void;
  onDeleted: (item: ArtifactSummary) => void;
  /** #4478: begin a tracked action (clears stale notices and returns its sequence). */
  onBeginAction: () => number;
  /** #4478: a short notice under the list, applied only if `seq` is still the latest action. */
  onActionNotice: (
    seq: number,
    notice: { text: string; error?: boolean } | null,
  ) => void;
  /** The project folder's name, shown as `Project: <name>` on rows inside a project. */
  projectName?: string;
  /** #4441: id of the memory being dragged, to dim its source row. */
  draggingId?: string | null;
  onItemDragStart?: (
    item: ArtifactSummary,
    pos: { x: number; y: number },
  ) => void;
  onItemDragEnd?: () => void;
};

function MemoryItemRow({
  p,
  scope,
  itemMeta,
  isOwner,
  parentFolderId,
  projectName,
  subfolders,
  onMoved,
  onDeleted,
  onBeginAction,
  onActionNotice,
  draggingId,
  onItemDragStart,
  onItemDragEnd,
}: MemoryItemProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  const closeMenu = useCallback((restoreFocus = false) => {
    restoreFocusRef.current = restoreFocus;
    setMenuOpen(false);
  }, []);

  useEffect(() => {
    if (!menuOpen) {
      if (restoreFocusRef.current) {
        restoreFocusRef.current = false;
        moreBtnRef.current?.focus();
      }
      return;
    }
    const items = menuRef.current?.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])',
    );
    items?.[0]?.focus();
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        menuRef.current?.contains(target) ||
        moreBtnRef.current?.contains(target)
      )
        return;
      closeMenu(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
        return;
      }
      if (!menuRef.current?.contains(document.activeElement)) return;
      const menuItems = Array.from(
        menuRef.current.querySelectorAll<HTMLElement>(
          '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])',
        ),
      );
      if (menuItems.length === 0) return;
      const currentIdx = menuItems.indexOf(
        document.activeElement as HTMLElement,
      );
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const nextIdx =
          currentIdx < 0 ? 0 : (currentIdx + 1) % menuItems.length;
        menuItems[nextIdx]?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const prevIdx = currentIdx <= 0 ? menuItems.length - 1 : currentIdx - 1;
        menuItems[prevIdx]?.focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        menuItems[0]?.focus();
      } else if (e.key === "End") {
        e.preventDefault();
        menuItems[menuItems.length - 1]?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen, closeMenu]);
  // #4446: Always-on is a property of the memory in either scope.
  const isAlwaysOn = Boolean(p.alwaysOn ?? itemMeta?.alwaysOn);
  const isPending = Boolean(p.alwaysOnPending ?? itemMeta?.alwaysOnPending);
  const chars = p.chars ?? itemMeta?.chars;
  const askArtifactId = itemMeta?.pendingAskArtifactId;
  const askThreadId = itemMeta?.pendingAskThreadId;

  const reviewHref =
    askArtifactId && askThreadId
      ? `/a/${encodeURIComponent(askArtifactId)}?thread=${encodeURIComponent(askThreadId)}`
      : askArtifactId
        ? `/a/${encodeURIComponent(askArtifactId)}`
        : undefined;

  const qc = useQueryClient();
  const moveMut = useMutation({
    mutationFn: (destFolderId: string) =>
      moveArtifactFolderRequest(p.id, { folderId: destFolderId }),
    onMutate: () => ({ seq: onBeginAction() }),
    onSuccess: (_data, _vars, ctx) => {
      if (ctx) onActionNotice(ctx.seq, null);
      void qc.invalidateQueries({ queryKey: fk.all });
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
    },
    onError: (error, _vars, ctx) => {
      if (ctx)
        onActionNotice(ctx.seq, {
          text: memoryActionError(error, "move", p.title),
          error: true,
        });
    },
  });

  // #4478: Make Always-on opens the same Ask card agents' proposals use (the
  // owner approves there); Remove from Always-on demotes at once.
  const navigate = useNavigate();
  const alwaysOnMut = useMutation({
    mutationFn: (alwaysOn: boolean) =>
      api.send(
        "POST",
        R.memoryAlwaysOn(p.id),
        { alwaysOn },
        MemoryAlwaysOnToggleOutputSchema,
      ),
    onMutate: () => ({ seq: onBeginAction() }),
    onSuccess: (res, _vars, ctx) => {
      void qc.invalidateQueries({ queryKey: fk.all });
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      if (res.proposal)
        void navigate({
          to: `/a/${encodeURIComponent(res.proposal.artifactId)}?thread=${encodeURIComponent(res.proposal.threadId)}`,
        } as never);
      else if (ctx && !res.alwaysOn)
        onActionNotice(ctx.seq, {
          text: `Removed ${p.title} from Always-on.`,
        });
      else if (ctx) onActionNotice(ctx.seq, null);
    },
    // The server's own words (memory_full, too_large) or friendly retry copy.
    onError: (error, _vars, ctx) => {
      if (ctx)
        onActionNotice(ctx.seq, {
          text: memoryActionError(error, "alwaysOn", p.title),
          error: true,
        });
    },
  });

  const deleteMut = useMutation({
    mutationFn: () => api.send("DELETE", R.artifact(p.id), undefined),
    onMutate: () => ({ seq: onBeginAction() }),
    onSuccess: (_data, _vars, ctx) => {
      if (ctx) onActionNotice(ctx.seq, null);
      void qc.invalidateQueries({ queryKey: fk.all });
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      onDeleted(p);
    },
    onError: (error, _vars, ctx) => {
      if (ctx)
        onActionNotice(ctx.seq, {
          text: memoryActionError(error, "delete", p.title),
          error: true,
        });
    },
  });

  const handleDragStart = useCallback(
    (e: DragEvent) => {
      e.dataTransfer.setData("text/plain", p.id);
      e.dataTransfer.setData("application/x-memory-item", p.id);
      e.dataTransfer.effectAllowed = "move";
      // #4441: hide the native ghost of the grip; the floating pill replaces it.
      const blank = getTransparentDragImage();
      if (blank && typeof e.dataTransfer.setDragImage === "function") {
        e.dataTransfer.setDragImage(blank, 0, 0);
      }
      const rect = e.currentTarget.getBoundingClientRect();
      onItemDragStart?.(
        p,
        e.clientX > 0 || e.clientY > 0
          ? { x: e.clientX, y: e.clientY }
          : { x: rect.left + 16, y: rect.top + 16 },
      );
    },
    [p, onItemDragStart],
  );

  return (
    <li
      className={`oa-mem-item-row-grid${isPending ? " oa-mem-row-pending" : ""}${draggingId === p.id ? " oa-mem-row-dragging" : ""}`}
      data-memory-dragging={draggingId === p.id ? "true" : undefined}
      data-memory-item={p.id}
      data-memory-always-on={isAlwaysOn ? "true" : undefined}
      data-memory-pending={isPending ? "true" : undefined}
    >
      {isOwner ? (
        <button
          type="button"
          className="oa-mem-drag-grip"
          title={
            scope === "global"
              ? "Drag to move to a project"
              : "Drag onto Memory in the left rail for Global"
          }
          draggable
          onDragStart={handleDragStart}
          onDragEnd={onItemDragEnd}
          tabIndex={0}
        >
          <GripVertical size={13} aria-hidden="true" />
        </button>
      ) : (
        <span />
      )}

      <span className="oa-mem-doc-icon">
        <FileText size={15} aria-hidden="true" />
      </span>

      <div style={{ minWidth: 0 }}>
        <AppLink
          href={`/a/${encodeURIComponent(p.id)}`}
          className="oa-mem-item-title-line"
          style={{ textDecoration: "none", color: "inherit" }}
        >
          <span className="oa-mem-item-title">{p.title}</span>
          {isPending && (
            <span className="oa-mem-badge-pending" data-memory-pending-badge="">
              Pending approval
            </span>
          )}
          {!isPending && isAlwaysOn && (
            <Tip
              text={scope === "project" ? PROJECT_ALWAYS_ON_TIP : ALWAYS_ON_TIP}
            >
              <span
                className="oa-mem-badge oa-mem-badge-memory"
                data-memory-always-on-badge=""
                // biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip trigger must take keyboard focus (#4448)
                tabIndex={0}
              >
                Always-on
              </span>
            </Tip>
          )}
          {!isPending && !isAlwaysOn && (
            <Tip text={ON_DEMAND_TIP}>
              <span
                className="oa-mem-badge-ondemand"
                data-memory-ondemand-badge=""
                // biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip trigger must take keyboard focus (#4448)
                tabIndex={0}
              >
                On-demand
              </span>
            </Tip>
          )}
        </AppLink>
        <span className="oa-mem-item-sub" style={{ marginTop: 3 }}>
          {scope === "project" && projectName
            ? `Project: ${projectName} · `
            : ""}
          {isAlwaysOn && typeof chars === "number"
            ? `${chars.toLocaleString("en-US")} chars · `
            : ""}
          {p.description ? `${p.description} · ` : ""}
          {isPending && (
            <span className="oa-mem-pending-note">
              Not loaded at session start yet · Always-on proposal waiting on
              you ·{" "}
            </span>
          )}
          v{p.currentVersion} · Updated {relativeTime(p.updatedAt)}
        </span>
        {isPending && reviewHref && (
          <AppLink
            href={reviewHref}
            className="oa-mem-review-btn oa-mem-review-btn-mobile"
            style={{ textDecoration: "none" }}
            data-memory-review-mobile=""
          >
            Review proposal →
          </AppLink>
        )}
      </div>

      <div className="oa-mem-row-actions">
        {isPending && reviewHref && (
          <AppLink
            href={reviewHref}
            className="oa-mem-review-btn oa-mem-review-btn-desktop"
            style={{ textDecoration: "none" }}
            data-memory-review-btn=""
          >
            Review →
          </AppLink>
        )}
        {isOwner && (
          <button
            ref={moreBtnRef}
            type="button"
            className={`oa-mem-more-btn${menuOpen ? " is-open" : ""}`}
            aria-label={`Actions for ${p.title}`}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            data-memory-more-btn=""
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen((prev) => !prev);
            }}
          >
            •••
          </button>
        )}
      </div>

      {menuOpen && isOwner && (
        <div
          ref={menuRef}
          className="oa-mem-row-menu"
          role="menu"
          aria-label="Memory actions"
          data-memory-row-menu=""
        >
          {isPending && reviewHref && (
            <>
              <AppLink
                href={reviewHref}
                className="oa-mem-rm-item oa-mem-rm-item-amber"
                role="menuitem"
                style={{ textDecoration: "none" }}
                data-memory-menu-review=""
              >
                <span>Review Always-on proposal</span>
                <span>→</span>
              </AppLink>
              <div className="oa-mem-rm-sep" />
            </>
          )}
          {scope === "global" &&
            subfolders.map((sub) => (
              <button
                key={sub.id}
                type="button"
                className="oa-mem-rm-item"
                role="menuitem"
                data-memory-menu-move={sub.id}
                onClick={() => {
                  closeMenu(true);
                  moveMut.mutate(sub.id, {
                    onSuccess: (_data, _vars, ctx) => {
                      if (ctx) onMoved(ctx.seq, p, sub.id, sub.name);
                    },
                  });
                }}
              >
                <span>Move to {sub.name}</span>
                <span className="oa-mem-rm-sub">Project</span>
              </button>
            ))}
          {scope === "project" && parentFolderId && (
            <button
              type="button"
              className="oa-mem-rm-item"
              role="menuitem"
              data-memory-menu-move-global=""
              onClick={() => {
                closeMenu(true);
                moveMut.mutate(parentFolderId, {
                  onSuccess: (_data, _vars, ctx) => {
                    if (ctx)
                      onMoved(ctx.seq, p, parentFolderId, "Global memories");
                  },
                });
              }}
            >
              <span>Move to Global memories</span>
              <span className="oa-mem-rm-sub">Global</span>
            </button>
          )}
          {!isPending && (
            <button
              type="button"
              className="oa-mem-rm-item"
              role="menuitem"
              data-memory-menu-always-on={isAlwaysOn ? "off" : "on"}
              disabled={alwaysOnMut.isPending}
              onClick={() => {
                closeMenu(true);
                alwaysOnMut.mutate(!isAlwaysOn);
              }}
            >
              <span>
                {isAlwaysOn ? "Remove from Always-on" : "Make Always-on"}
              </span>
            </button>
          )}
          <div className="oa-mem-rm-sep" />
          <button
            type="button"
            className="oa-mem-rm-item oa-mem-rm-item-danger"
            role="menuitem"
            data-memory-menu-delete=""
            onClick={() => {
              closeMenu(true);
              deleteMut.mutate();
            }}
          >
            <span>Delete memory</span>
            <Trash2 size={13} aria-hidden="true" />
          </button>
        </div>
      )}
    </li>
  );
}

/**
 * #3846 Sealed Library > Memory folder view (DoR K1HXhLzgqsb4pV48).
 * #4383 Pending approval badge, scope subtitles, owner move controls.
 * Rendered inside FolderView when `folder.kind === "sealed"`.
 */
export function MemoryFolderView({
  folder,
  spaceLabel,
  spaceRootHref,
  subfolders,
  pages,
  childrenPending,
  childrenError,
  childrenErrorObj,
  onRetryChildren,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
  isOwner,
}: {
  folder: FolderDetail;
  spaceLabel: string;
  spaceRootHref: string;
  subfolders: readonly Folder[];
  pages: readonly ArtifactSummary[];
  childrenPending: boolean;
  childrenError: boolean;
  childrenErrorObj: unknown;
  onRetryChildren: () => void;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
  isOwner: boolean;
}) {
  const meta = folder.memory;
  const canSetUp = useMemorySetup();
  const scope =
    meta?.scope ?? (folder.parentId === null ? "global" : "project");
  const alwaysOnCount = meta?.alwaysOnCount ?? 0;
  const alwaysOnChars = meta?.alwaysOnChars ?? 0;
  const alwaysOnOtherChars = meta?.alwaysOnOtherChars ?? 0;
  const alwaysOnLimit = meta?.alwaysOnLimit ?? MEMORY_LIMITS.alwaysOnChars;
  const itemCount = meta?.itemCount ?? pages.length;
  const itemLimit = meta?.itemLimit ?? MEMORY_LIMITS.scopeItems;
  const bytes = meta?.bytes ?? 0;
  const bytesLimit =
    meta?.bytesLimit ??
    (scope === "global"
      ? MEMORY_LIMITS.globalBytes
      : MEMORY_LIMITS.projectBytes);
  const projectKey = meta?.projectKey;
  const subStatsMap = meta?.subfolders;

  const alwaysPct = Math.min(
    100,
    Math.round((alwaysOnChars / Math.max(1, alwaysOnLimit)) * 100),
  );
  const scopePct = Math.min(
    100,
    Math.round(
      Math.max(
        itemCount / Math.max(1, itemLimit),
        bytes / Math.max(1, bytesLimit),
      ) * 100,
    ),
  );
  const scopeFull = itemCount >= itemLimit || bytes >= bytesLimit;
  const isEmpty =
    !childrenPending &&
    !childrenError &&
    subfolders.length === 0 &&
    pages.length === 0;

  const [toast, setToast] = useState<{
    title: string;
    dest: string;
  } | null>(null);
  const [notice, setNotice] = useState<{
    text: string;
    error?: boolean;
  } | null>(null);
  // Monotonic sequence so older overlapping mutations cannot overwrite or leave
  // simultaneous notices alongside a newer action's result.
  const noticeSeqRef = useRef(0);
  const beginAction = useCallback(() => {
    const seq = ++noticeSeqRef.current;
    setNotice(null);
    setToast(null);
    return seq;
  }, []);
  const setActionNotice = useCallback(
    (seq: number, next: { text: string; error?: boolean } | null) => {
      if (seq !== noticeSeqRef.current) return;
      setNotice(next);
      if (next) setToast(null);
    },
    [],
  );
  const setActionToast = useCallback(
    (seq: number, next: { title: string; dest: string } | null) => {
      if (seq !== noticeSeqRef.current) return;
      setNotice(null);
      setToast(next);
    },
    [],
  );
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  // #4441: the memory being dragged and the cursor, for the floating pill.
  const [memDrag, setMemDrag] = useState<ArtifactSummary | null>(null);
  const [ghostPos, setGhostPos] = useState<{ x: number; y: number } | null>(
    null,
  );
  const handleItemDragStart = useCallback(
    (item: ArtifactSummary, pos: { x: number; y: number }) => {
      setMemDrag(item);
      setGhostPos(pos);
    },
    [],
  );
  const handleItemDragEnd = useCallback(() => {
    setMemDrag(null);
    setGhostPos(null);
    setDropTargetId(null);
  }, []);
  // The banner and the Global zone change the layout around the source row.
  // Chrome and Safari cancel a drag whose DOM shifts during dragstart, so they
  // mount on the next frame, after the drag has started.
  const [dragUiReady, setDragUiReady] = useState(false);
  const dragActive = memDrag !== null;
  useEffect(() => {
    if (!dragActive) {
      setDragUiReady(false);
      return;
    }
    const id = requestAnimationFrame(() => setDragUiReady(true));
    return () => cancelAnimationFrame(id);
  }, [dragActive]);
  useEffect(() => {
    if (!memDrag) return;
    const onOver = (e: globalThis.DragEvent) => {
      if (e.clientX > 0 || e.clientY > 0)
        setGhostPos({ x: e.clientX, y: e.clientY });
    };
    const onEnd = () => {
      setMemDrag(null);
      setGhostPos(null);
      setDropTargetId(null);
    };
    document.addEventListener("dragover", onOver, true);
    document.addEventListener("dragend", onEnd, true);
    return () => {
      document.removeEventListener("dragover", onOver, true);
      document.removeEventListener("dragend", onEnd, true);
    };
  }, [memDrag]);

  const handleMoved = useCallback(
    (
      seq: number,
      item: ArtifactSummary,
      _destFolderId: string,
      destName: string,
    ) => {
      setActionToast(seq, { title: item.title, dest: destName });
    },
    [setActionToast],
  );
  const handleDeleted = useCallback((_item: ArtifactSummary) => {}, []);

  const handleDragOver = useCallback((e: DragEvent, folderId: string) => {
    if (!e.dataTransfer.types.includes("application/x-memory-item")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDropTargetId(folderId);
  }, []);

  const handleDragLeave = useCallback(() => {
    setDropTargetId(null);
  }, []);

  const qc = useQueryClient();
  const dropMut = useMutation({
    mutationFn: ({
      artifactId,
      folderId,
    }: {
      artifactId: string;
      folderId: string;
    }) => moveArtifactFolderRequest(artifactId, { folderId }),
    onMutate: () => ({ seq: beginAction() }),
    onSuccess: (_data, _vars, ctx) => {
      if (ctx) setActionNotice(ctx.seq, null);
      void qc.invalidateQueries({ queryKey: fk.all });
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
    },
    onError: (error, vars, ctx) => {
      if (!ctx) return;
      const item = pages.find((p) => p.id === vars.artifactId);
      setActionNotice(ctx.seq, {
        text: memoryActionError(error, "move", item?.title),
        error: true,
      });
    },
  });

  // Clear the drag here (after the drop is dispatched), never from a document
  // drop listener: that would unmount the targets before React sees the drop.
  const moveDropped = useCallback(
    (artifactId: string, folderId: string, folderName: string) => {
      setDropTargetId(null);
      setMemDrag(null);
      setGhostPos(null);
      if (!artifactId) return;
      const item = pages.find((p) => p.id === artifactId);
      dropMut.mutate(
        { artifactId, folderId },
        {
          onSuccess: (_data, _vars, ctx) => {
            if (item && ctx) {
              setActionToast(ctx.seq, { title: item.title, dest: folderName });
            }
          },
        },
      );
    },
    [pages, dropMut, setActionToast],
  );

  const handleDrop = useCallback(
    (e: DragEvent, folderId: string, folderName: string) => {
      e.preventDefault();
      moveDropped(
        e.dataTransfer.getData(MEMORY_DRAG_TYPE),
        folderId,
        folderName,
      );
    },
    [moveDropped],
  );

  // #4441: while a project memory is dragged, the left-rail Memory item is the
  // Global drop target (DoR gpKtJnQuMzsioG8k). Same move as the ••• menu.
  const globalFolderId = folder.parentId;
  const railGlobalTarget = isOwner && scope === "project" && globalFolderId;
  useEffect(() => {
    if (!memDrag || !railGlobalTarget) return;
    setMemoryGlobalDrag({
      drop: (artifactId) =>
        moveDropped(artifactId, railGlobalTarget, "Global memories"),
    });
    return () => setMemoryGlobalDrag(null);
  }, [memDrag, railGlobalTarget, moveDropped]);

  const sortedPages = [...pages].sort((a, b) => {
    const aPending = Boolean(
      a.alwaysOnPending ?? meta?.items?.[a.id]?.alwaysOnPending,
    );
    const bPending = Boolean(
      b.alwaysOnPending ?? meta?.items?.[b.id]?.alwaysOnPending,
    );
    if (aPending && !bPending) return -1;
    if (!aPending && bPending) return 1;
    return 0;
  });

  return (
    <section
      className={PAGE}
      data-folder-view={folder.id}
      data-memory-folder={scope}
    >
      <div className="oa-mem-folder-card">
        {/* Breadcrumb trail */}
        <nav
          aria-label="Breadcrumb"
          className="flex flex-wrap items-center gap-1 text-[12.5px] text-[var(--oa-text-muted)]"
        >
          <AppLink
            href={spaceRootHref}
            className="oa-mem-crumb rounded-[4px] px-[5px] py-[2px] text-[var(--oa-text-muted)] no-underline hover:bg-[var(--oa-surface-2)] hover:text-[var(--oa-text)]"
          >
            {spaceLabel}
          </AppLink>
          {folder.breadcrumb.map((crumb, idx) => {
            const isLast = idx === folder.breadcrumb.length - 1;
            return (
              <span
                key={crumb.id}
                className="inline-flex min-w-0 items-center gap-1"
              >
                <ChevronRight
                  className="size-3.5 flex-none"
                  aria-hidden="true"
                />
                {isLast ? (
                  <span
                    aria-current="page"
                    className="truncate px-1 py-[2px] font-medium text-[var(--oa-text)]"
                  >
                    {crumb.name}
                  </span>
                ) : (
                  <AppLink
                    href={`/f/${encodeURIComponent(crumb.id)}`}
                    className="oa-mem-crumb truncate rounded-[4px] px-[5px] py-[2px] text-[var(--oa-text-muted)] no-underline hover:bg-[var(--oa-surface-2)] hover:text-[var(--oa-text)]"
                  >
                    {crumb.name}
                  </AppLink>
                )}
              </span>
            );
          })}
        </nav>

        {/* Sealed Memory header bar */}
        <div className="oa-mem-folder-bar" data-folder-header="">
          <div className="oa-mem-folder-title-wrap">
            <FolderIcon
              className="size-5 flex-none text-[var(--oa-text-muted)]"
              aria-hidden="true"
            />
            <h1>{folder.name}</h1>
            <span
              className="oa-mem-badge oa-mem-badge-sealed"
              data-memory-sealed-badge=""
            >
              <Lock aria-hidden="true" />
              {scope === "project"
                ? "Project memory · Private"
                : "Private to you, never shared"}
            </span>
          </div>
          <MemoryConnect />
        </div>

        {/* #5643 Slice 3B: private proposals / import entry (renders nothing when flag is off). */}
        {scope === "global" && isOwner && <MemoryProposalBanner showEntry />}

        {/* Capacity / Always-on meter */}
        {scope === "global" ? (
          <div className="oa-mem-meter-box" data-memory-always-on-meter="">
            <div className="oa-mem-meter-top">
              <b>Always-on rules</b>
              <span
                className={`oa-mem-meter-nums${alwaysPct >= 95 ? " danger" : ""}`}
              >
                {alwaysOnChars.toLocaleString("en-US")} /{" "}
                {alwaysOnLimit.toLocaleString("en-US")} chars
              </span>
            </div>
            <div
              className="oa-mem-meter-track"
              role="progressbar"
              aria-label="Always-on memory characters"
              aria-valuenow={alwaysOnChars}
              aria-valuemin={0}
              aria-valuemax={alwaysOnLimit}
            >
              <div
                className={`oa-mem-meter-fill${fillTone(alwaysPct)}`}
                style={{ width: `${alwaysPct}%` }}
              />
            </div>
            <div className="oa-mem-meter-foot">
              <span>
                {alwaysOnChars >= alwaysOnLimit
                  ? `Always-on limit reached (${alwaysOnLimit.toLocaleString("en-US")} chars). Save as regular memory or trim an existing rule first.`
                  : `${alwaysOnCount} ${alwaysOnCount === 1 ? "rule" : "rules"} loaded at every session start${alwaysOnOtherChars > 0 ? `, plus your largest project's (${alwaysOnOtherChars.toLocaleString("en-US")} chars)` : ""}`}
              </span>
              <span className="font-mono" data-memory-scope-count="">
                {itemCount} / {itemLimit} items · {formatKb(bytes)} /{" "}
                {formatKb(bytesLimit)} KB
              </span>
            </div>
          </div>
        ) : (
          <div className="oa-mem-meter-box" data-memory-project-meter="">
            <div className="oa-mem-meter-top">
              <b>Project scope capacity</b>
              <span
                className={`oa-mem-meter-nums${scopePct >= 95 ? " danger" : ""}`}
              >
                {itemCount} / {itemLimit} items · {formatKb(bytes)} /{" "}
                {formatKb(bytesLimit)} KB
              </span>
            </div>
            <div
              className="oa-mem-meter-track"
              role="progressbar"
              aria-label="Project memory capacity"
              aria-valuenow={scopePct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={`oa-mem-meter-fill${fillTone(scopePct)}`}
                style={{ width: `${scopePct}%` }}
              />
            </div>
            <div className="oa-mem-meter-foot">
              <span className="font-mono">{projectKey ?? folder.name}</span>
              <span data-memory-project-always-on="">
                {alwaysOnCount > 0
                  ? `${alwaysOnCount} Always-on ${alwaysOnCount === 1 ? "rule" : "rules"} loaded only in this project's sessions (${alwaysOnChars.toLocaleString("en-US")} / ${alwaysOnLimit.toLocaleString("en-US")} chars with Global's)`
                  : "Project rules win on conflict with global rules"}
              </span>
            </div>
          </div>
        )}

        {/* Scope full refusal banner */}
        {scopeFull && (
          <div
            className="oa-mem-warn-strip"
            role="status"
            data-memory-scope-full=""
          >
            <b>
              Scope full: {itemCount} / {itemLimit} items ({formatKb(bytes)} /{" "}
              {formatKb(bytesLimit)} KB)
            </b>
            <span>
              Forget older memories in <code>{folder.name}</code> before saving
              new ones.
            </span>
          </div>
        )}

        {/* #4441 State 2: drag banner (DoR gpKtJnQuMzsioG8k). */}
        {scope === "global" && isOwner && memDrag && dragUiReady && (
          <div
            className="oa-mem-drag-banner"
            role="status"
            data-memory-drag-banner=""
          >
            <b>Dragging: {memDrag.title}</b>{" "}
            <span>
              {scope === "global"
                ? "→ drop on a project below to narrow its scope"
                : "→ drop on Memory in the left rail to widen its scope to Global"}
            </span>
          </div>
        )}

        {/* Error / loading / empty states */}
        {childrenError && (
          <LoadError
            title="Couldn't load memory contents."
            error={childrenErrorObj}
            onRetry={onRetryChildren}
          />
        )}

        {childrenPending && !childrenError && (
          <div
            className="grid gap-2"
            role="status"
            aria-busy="true"
            aria-label="Loading memory contents"
          >
            <Skeleton className="h-11" />
            <Skeleton className="h-11" />
            <Skeleton className="h-11" />
          </div>
        )}

        {isEmpty && (
          <div className="oa-mem-empty-box" data-memory-empty="">
            <b>No memories yet</b>
            <p>
              {canSetUp && (
                <>
                  Connect an agent to <code>/memory/mcp</code> and ask it to
                  remember a rule or project decision.{" "}
                </>
              )}
              Everything saved here stays private to you.
            </p>
          </div>
        )}

        {/* Project subfolders (global scope only) */}
        {scope === "global" && subfolders.length > 0 && (
          <>
            <div className="oa-mem-sub-label" data-memory-projects-label="">
              Projects ({subfolders.length})
            </div>
            <p className="oa-mem-sec-sub" data-memory-projects-subtitle="">
              Loaded only when an agent works in that repository or project.
            </p>
            <ul
              className="oa-mem-item-list"
              aria-label="Project memory folders"
              data-memory-projects=""
            >
              {subfolders.map((sub) => {
                const st = subStatsMap?.[sub.id];
                return (
                  <li
                    key={sub.id}
                    className={`oa-mem-item-row oa-mem-item-row-link${dropTargetId === sub.id ? " oa-mem-drop-target" : ""}`}
                    data-folder-row={sub.id}
                    onDragOver={(e) =>
                      handleDragOver(e as unknown as DragEvent, sub.id)
                    }
                    onDragLeave={handleDragLeave}
                    onDrop={(e) =>
                      handleDrop(e as unknown as DragEvent, sub.id, sub.name)
                    }
                  >
                    <AppLink
                      href={`/f/${encodeURIComponent(sub.id)}`}
                      className="oa-mem-item-link"
                    >
                      <div className="oa-mem-item-left">
                        <FolderIcon aria-hidden="true" />
                        <div className="oa-mem-item-text">
                          <div className="oa-mem-item-title-line">
                            <span className="oa-mem-item-title">
                              {sub.name}
                            </span>
                            <span className="oa-mem-badge oa-mem-badge-sealed">
                              <Lock aria-hidden="true" />
                              Sealed
                            </span>
                          </div>
                          {st?.projectKey && (
                            <span className="oa-mem-item-sub font-mono">
                              {st.projectKey}
                            </span>
                          )}
                        </div>
                      </div>
                      {dropTargetId === sub.id ? (
                        <span className="oa-mem-drop-pill">
                          Drop to move to {sub.name}
                        </span>
                      ) : (
                        st && (
                          <span className="oa-mem-item-right">
                            {st.itemCount}{" "}
                            {st.itemCount === 1 ? "item" : "items"} ·{" "}
                            {formatKb(st.bytes)} KB
                          </span>
                        )
                      )}
                    </AppLink>
                  </li>
                );
              })}
            </ul>
          </>
        )}

        {/* Project scope subtitle */}
        {scope === "project" && projectKey && (
          <p className="oa-mem-sec-sub" data-memory-project-subtitle="">
            Loaded only when an agent works in <code>{projectKey}</code>. Use{" "}
            <code>•••</code> to move a memory back to Global or toggle
            Always-on.
          </p>
        )}

        {/* Memory items list */}
        {sortedPages.length > 0 && (
          <>
            <div className="oa-mem-sub-label">
              {scope === "global"
                ? `Global memories (${itemCount > pages.length ? `${pages.length} shown of ${itemCount}` : pages.length})`
                : `Project memories (${itemCount > pages.length ? `${pages.length} shown of ${itemCount}` : pages.length})`}
            </div>
            {scope === "global" && (
              <p className="oa-mem-sec-sub" data-memory-global-subtitle="">
                Available across every agent session and repository you work in.
                {isOwner
                  ? " Drag a memory onto a project above (or use •••) to narrow its scope."
                  : ""}
              </p>
            )}
            <ul
              className="oa-mem-item-list"
              aria-label={
                scope === "global" ? "Global memories" : "Project memories"
              }
              data-memory-items=""
            >
              {sortedPages.map((p) => {
                const itemMeta = meta?.items?.[p.id];
                return (
                  <MemoryItemRow
                    key={p.id}
                    p={p}
                    scope={scope}
                    itemMeta={itemMeta}
                    isOwner={isOwner}
                    parentFolderId={folder.parentId}
                    projectName={scope === "project" ? folder.name : undefined}
                    subfolders={subfolders}
                    onMoved={handleMoved}
                    onDeleted={handleDeleted}
                    onBeginAction={beginAction}
                    onActionNotice={setActionNotice}
                    draggingId={memDrag?.id ?? null}
                    onItemDragStart={handleItemDragStart}
                    onItemDragEnd={handleItemDragEnd}
                  />
                );
              })}
            </ul>
          </>
        )}

        {memDrag && ghostPos && (
          <DragGhostPill
            pos={ghostPos}
            format={memDrag.format}
            icon={<FileText size={14} aria-hidden="true" />}
            title={memDrag.title}
          />
        )}

        {/* Toast after move */}
        {toast && (
          <div className="oa-mem-toast" role="status" data-memory-toast="">
            <span>
              Moved <b>{toast.title}</b> to <b>{toast.dest}</b>.
            </span>
            <button
              type="button"
              className="oa-mem-btn oa-mem-btn-sm"
              onClick={() => setToast(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        {notice && (
          <div
            className="oa-mem-toast"
            role={notice.error ? "alert" : "status"}
            data-memory-notice={notice.error ? "error" : "info"}
          >
            <span>{notice.text}</span>
            <button
              type="button"
              className="oa-mem-btn oa-mem-btn-sm"
              onClick={() => setNotice(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        {hasNextPage && (
          <button
            type="button"
            className="oa-mem-btn justify-self-start"
            disabled={isFetchingNextPage}
            onClick={onLoadMore}
          >
            {isFetchingNextPage ? "Loading…" : "Load more"}
          </button>
        )}
      </div>
      <StickyTopBar
        title={(compact) => (
          <span className="oa-sticky-title-group">
            <Lock className="oa-sticky-lock" aria-hidden="true" />
            <span className="oa-sticky-title" title={folder.name}>
              {folder.name}
            </span>
            {!compact && (
              <span className="oa-status-pill" data-sticky-memory-sealed="">
                Sealed
              </span>
            )}
          </span>
        )}
        beforeSearch={(compact) => (
          <div
            className="oa-bar-budget"
            data-sticky-memory-budget=""
            title={`Always-on character budget: ${alwaysOnChars.toLocaleString("en-US")} / ${alwaysOnLimit.toLocaleString("en-US")} chars (${alwaysPct}%)`}
          >
            <div className="oa-bar-budget-track" aria-hidden="true">
              <div
                className={`oa-bar-budget-fill${fillTone(alwaysPct)}`}
                style={{ width: `${alwaysPct}%` }}
              />
            </div>
            <span>
              {compact
                ? `${alwaysPct}%`
                : `${formatCompactChars(alwaysOnChars)} / ${formatCompactChars(alwaysOnLimit)}`}
            </span>
          </div>
        )}
      />
    </section>
  );
}
