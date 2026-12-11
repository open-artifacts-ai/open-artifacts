import {
  type AccessChangePreview,
  AccessChangePreviewSchema,
  type ArtifactSummary,
  ArtifactSummarySchema,
  type Folder,
  type FolderChildren,
  type Format,
  type Page,
  R,
} from "@oa/shared";
import { FormatIcon } from "@oa/ui";
import { Button } from "@oa/ui/shadcn";
import {
  type InfiniteData,
  type QueryClient,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  createContext,
  type DragEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { z } from "zod";
import { ApiClientError, api } from "../api/client";
import {
  fk,
  isAccessChangePreview,
  useRestoreFolder,
  useTrashFolder,
} from "../api/folders";
import { qk } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useHosted } from "../auth/permissions";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import "../library/dndContextMenu.css";
import { ConfirmDialog } from "../settings/ConfirmDialog";
import { sharedSpaceName } from "../spaces/label";
import { isExternalFileDrag, OA_ARTIFACTS_MIME } from "../upload/fileDrag";
import {
  folderPreviewError,
  hasAccessChanges,
  MultiAccessPreviewBox,
} from "./accessSummary";
import { FolderMergeDialog } from "./FolderMergeDialog";
import { FolderMoveDialog } from "./FolderMoveDialog";
import { FolderNameDialog } from "./FolderNameDialog";
import { FolderShareDialog } from "./FolderShareDialog";

const MoveArtifactFolderResponseSchema = z.union([
  AccessChangePreviewSchema,
  ArtifactSummarySchema,
]);

export type DraggedArtifact = {
  id: string;
  title: string;
  format: Format;
  spaceId: string | null;
  currentFolderId: string | null;
  currentFolderName?: string | null;
  artifact: ArtifactSummary;
};

export type DragPayload = {
  items: DraggedArtifact[];
  sourceFolderId: string | null;
  onMoved?: (movedIds: string[]) => void;
};

export type DropTargetInfo = {
  /** Destination folder id, or null for the space / Library root. */
  folderId: string | null;
  name: string;
  /** Destination space id (personalSpaceId for personal folders/root, or shared spaceId). Null if unknown / direct share. */
  spaceId: string | null;
  sealed?: boolean;
  readOnly?: boolean;
  /** When true, reason shows "Cross-space" rather than "Same space only". */
  isRail?: boolean;
};

export type DropValidation = { valid: true } | { valid: false; reason: string };

/** Pure validation matching Section 1 & Section 4 of the Design of Record. */
export function validateDropTarget(
  dragging: DragPayload | null,
  target: DropTargetInfo,
): DropValidation {
  if (!dragging || dragging.items.length === 0) {
    return { valid: false, reason: "Nothing dragged" };
  }
  if (target.sealed) {
    return { valid: false, reason: "Read-only" };
  }
  if (target.readOnly) {
    return { valid: false, reason: "Read-only" };
  }
  if (target.spaceId === null) {
    return { valid: false, reason: "Read-only" };
  }
  const hasCrossSpace = dragging.items.some(
    (item) => item.spaceId !== null && item.spaceId !== target.spaceId,
  );
  if (hasCrossSpace) {
    return {
      valid: false,
      reason: target.isRail ? "Cross-space" : "Same space only",
    };
  }
  const allAlreadyHere = dragging.items.every(
    (item) => (item.currentFolderId ?? null) === target.folderId,
  );
  if (allAlreadyHere) {
    return { valid: false, reason: "Already here" };
  }
  return { valid: true };
}

type OptimisticMoveSpec = {
  artifact: ArtifactSummary;
  fromFolderId: string | null;
  toFolderId: string | null;
  toFolderName: string;
};

type RemovedFolderItem = {
  queryKey: readonly unknown[];
  pageIndex: number;
  itemIndex: number;
  followingIds: readonly string[];
  precedingIds: readonly string[];
  item: ArtifactSummary;
};

type SavedFolderMeta = {
  folder: ArtifactSummary["folder"];
  folderBreadcrumb: ArtifactSummary["folderBreadcrumb"];
};

/**
 * Optimistically updates cached FolderView children and Library artifact lists,
 * returning an item-scoped rollback callback that reverts ONLY the specified
 * failed artifact IDs against the latest cache without restoring stale whole-query
 * snapshots (preserving concurrent edits/moves to unrelated items).
 */
function applyOptimisticMove(
  qc: QueryClient,
  moves: readonly OptimisticMoveSpec[],
): (failedIds: readonly string[]) => void {
  const byId = new Map(moves.map((m) => [m.artifact.id, m]));
  const removedFromFolders = new Map<string, RemovedFolderItem[]>();
  const addedToFolders = new Map<string, Array<readonly unknown[]>>();
  const touchedArtifactListKeys: Array<readonly unknown[]> = [];
  const prevListMeta = new Map<string, Map<string, SavedFolderMeta>>();
  const prevDetailMeta = new Map<string, SavedFolderMeta>();

  const pushRemoved = (id: string, entry: RemovedFolderItem) => {
    const list = removedFromFolders.get(id);
    if (list) list.push(entry);
    else removedFromFolders.set(id, [entry]);
  };
  const pushAdded = (id: string, queryKey: readonly unknown[]) => {
    const list = addedToFolders.get(id);
    if (list) list.push(queryKey);
    else addedToFolders.set(id, [queryKey]);
  };

  // 1. Remove moved artifacts from source folder children caches & add to destination folder children cache.
  const folderChildrenEntries = qc.getQueriesData<InfiniteData<FolderChildren>>(
    {
      queryKey: fk.childrenAll,
    },
  );
  for (const [key, data] of folderChildrenEntries) {
    if (!data) continue;
    const folderId = typeof key[2] === "string" ? key[2] : null;
    if (!folderId) continue;

    const leavingIds = new Set(
      moves
        .filter((m) => m.fromFolderId === folderId && m.toFolderId !== folderId)
        .map((m) => m.artifact.id),
    );
    const arriving = moves.filter(
      (m) => m.toFolderId === folderId && m.fromFolderId !== folderId,
    );
    if (leavingIds.size === 0 && arriving.length === 0) continue;

    qc.setQueryData<InfiniteData<FolderChildren>>(key, (old) => {
      if (!old) return old;
      const pages = old.pages.map((p, pageIndex) => {
        let items = p.items;
        if (leavingIds.size > 0) {
          const kept: ArtifactSummary[] = [];
          const pageIds = p.items.map((it) => it.id);
          p.items.forEach((it, itemIndex) => {
            if (leavingIds.has(it.id)) {
              pushRemoved(it.id, {
                queryKey: key,
                pageIndex,
                itemIndex,
                followingIds: pageIds.slice(itemIndex + 1),
                precedingIds: pageIds.slice(0, itemIndex),
                item: it,
              });
            } else {
              kept.push(it);
            }
          });
          if (kept.length !== p.items.length) items = kept;
        }
        if (pageIndex === 0 && arriving.length > 0) {
          const existing = new Set(items.map((it) => it.id));
          const toAdd = arriving
            .filter((m) => !existing.has(m.artifact.id))
            .map((m) => {
              pushAdded(m.artifact.id, key);
              return {
                ...m.artifact,
                folder: {
                  id: folderId,
                  name: m.toFolderName,
                  parentId: null,
                },
              };
            });
          if (toAdd.length > 0) items = [...toAdd, ...items];
        }
        return items === p.items ? p : { ...p, items };
      });
      return { ...old, pages };
    });
  }

  // 2. Update folder summary on cached Library infinite lists.
  const artifactLists = qc.getQueriesData<InfiniteData<Page<ArtifactSummary>>>({
    queryKey: ["artifacts"],
  });
  for (const [key, data] of artifactLists) {
    if (!data || !Array.isArray(data.pages)) continue;
    const keyMeta = new Map<string, SavedFolderMeta>();
    let touched = false;
    qc.setQueryData<InfiniteData<Page<ArtifactSummary>>>(key, (old) => {
      if (!old || !Array.isArray(old.pages)) return old;
      const nextPages = old.pages.map((p) => {
        if (!Array.isArray(p.items)) return p;
        let pageTouched = false;
        const items = p.items.map((it) => {
          const mv = byId.get(it.id);
          if (!mv) return it;
          pageTouched = true;
          touched = true;
          if (!keyMeta.has(it.id)) {
            keyMeta.set(it.id, {
              folder: it.folder,
              folderBreadcrumb: it.folderBreadcrumb,
            });
          }
          if (mv.toFolderId === null) {
            const { folder: _f, folderBreadcrumb: _b, ...rest } = it;
            return rest;
          }
          return {
            ...it,
            folder: {
              id: mv.toFolderId,
              name: mv.toFolderName,
              parentId: null,
            },
          };
        });
        return pageTouched ? { ...p, items } : p;
      });
      return touched ? { ...old, pages: nextPages } : old;
    });
    if (touched) {
      touchedArtifactListKeys.push(key);
      prevListMeta.set(JSON.stringify(key), keyMeta);
    }
  }

  // 3. Update cached single-artifact detail queries.
  for (const mv of moves) {
    const key = qk.artifact(mv.artifact.id);
    const cur = qc.getQueryData<ArtifactSummary>(key);
    if (!cur) continue;
    prevDetailMeta.set(mv.artifact.id, {
      folder: cur.folder,
      folderBreadcrumb: cur.folderBreadcrumb,
    });
    qc.setQueryData<ArtifactSummary>(key, (old) => {
      if (!old) return old;
      if (mv.toFolderId === null) {
        const { folder: _f, folderBreadcrumb: _b, ...rest } = old;
        return rest;
      }
      return {
        ...old,
        folder: {
          id: mv.toFolderId,
          name: mv.toFolderName,
          parentId: null,
        },
      };
    });
  }

  const restoreMeta = (
    it: ArtifactSummary,
    prior: SavedFolderMeta,
  ): ArtifactSummary => {
    const { folder: _f, folderBreadcrumb: _b, ...rest } = it;
    return {
      ...rest,
      ...(prior.folder !== undefined ? { folder: prior.folder } : {}),
      ...(prior.folderBreadcrumb !== undefined
        ? { folderBreadcrumb: prior.folderBreadcrumb }
        : {}),
    };
  };

  return (failedIds: readonly string[]) => {
    if (failedIds.length === 0) return;
    const failedSet = new Set(failedIds);

    // 1a. Remove failed items from destination folder caches where we optimistically added them.
    const removeByFolderKey = new Map<
      string,
      { queryKey: readonly unknown[]; ids: Set<string> }
    >();
    for (const id of failedSet) {
      for (const queryKey of addedToFolders.get(id) ?? []) {
        const k = JSON.stringify(queryKey);
        const bucket = removeByFolderKey.get(k);
        if (bucket) bucket.ids.add(id);
        else removeByFolderKey.set(k, { queryKey, ids: new Set([id]) });
      }
    }
    for (const { queryKey, ids } of removeByFolderKey.values()) {
      qc.setQueryData<InfiniteData<FolderChildren>>(queryKey, (old) => {
        if (!old) return old;
        const pages = old.pages.map((p) => {
          const items = p.items.filter((it) => !ids.has(it.id));
          return items.length === p.items.length ? p : { ...p, items };
        });
        return { ...old, pages };
      });
    }

    // 1b. Re-insert failed items into source folder caches where we optimistically removed them.
    const restoreByFolderKey = new Map<
      string,
      { queryKey: readonly unknown[]; entries: RemovedFolderItem[] }
    >();
    for (const id of failedSet) {
      for (const entry of removedFromFolders.get(id) ?? []) {
        const k = JSON.stringify(entry.queryKey);
        const bucket = restoreByFolderKey.get(k);
        if (bucket) bucket.entries.push(entry);
        else
          restoreByFolderKey.set(k, {
            queryKey: entry.queryKey,
            entries: [entry],
          });
      }
    }
    for (const { queryKey, entries } of restoreByFolderKey.values()) {
      qc.setQueryData<InfiniteData<FolderChildren>>(queryKey, (old) => {
        if (!old || old.pages.length === 0) return old;
        const existingIds = new Set(
          old.pages.flatMap((p) => p.items.map((it) => it.id)),
        );
        const toRestore = entries
          .filter((e) => !existingIds.has(e.item.id))
          .sort(
            (a, b) => a.pageIndex - b.pageIndex || a.itemIndex - b.itemIndex,
          );
        if (toRestore.length === 0) return old;
        const pages = old.pages.map((p) => ({ ...p, items: [...p.items] }));
        for (const entry of toRestore) {
          const targetPage = pages[entry.pageIndex] ?? pages[0];
          if (!targetPage) continue;
          const indexById = new Map(
            targetPage.items.map((it, i) => [it.id, i]),
          );
          let insertIdx: number | undefined;
          for (const nextId of entry.followingIds) {
            const foundIdx = indexById.get(nextId);
            if (foundIdx !== undefined) {
              insertIdx = foundIdx;
              break;
            }
          }
          if (insertIdx === undefined) {
            for (let i = entry.precedingIds.length - 1; i >= 0; i--) {
              const prevId = entry.precedingIds[i];
              const foundIdx =
                prevId !== undefined ? indexById.get(prevId) : undefined;
              if (foundIdx !== undefined) {
                insertIdx = foundIdx + 1;
                break;
              }
            }
          }
          const idx =
            insertIdx ?? Math.min(entry.itemIndex, targetPage.items.length);
          targetPage.items.splice(idx, 0, entry.item);
        }
        return { ...old, pages };
      });
    }

    // 2. Revert ONLY failed item IDs in cached Library infinite lists.
    for (const key of touchedArtifactListKeys) {
      const keyMeta = prevListMeta.get(JSON.stringify(key));
      if (!keyMeta) continue;
      qc.setQueryData<InfiniteData<Page<ArtifactSummary>>>(key, (old) => {
        if (!old || !Array.isArray(old.pages)) return old;
        let touched = false;
        const nextPages = old.pages.map((p) => {
          if (!Array.isArray(p.items)) return p;
          let pageTouched = false;
          const items = p.items.map((it) => {
            if (!failedSet.has(it.id)) return it;
            const prior = keyMeta.get(it.id);
            if (!prior) return it;
            pageTouched = true;
            touched = true;
            return restoreMeta(it, prior);
          });
          return pageTouched ? { ...p, items } : p;
        });
        return touched ? { ...old, pages: nextPages } : old;
      });
    }

    // 3. Revert ONLY failed single-artifact detail queries.
    for (const id of failedSet) {
      const prior = prevDetailMeta.get(id);
      if (!prior) continue;
      qc.setQueryData<ArtifactSummary>(qk.artifact(id), (old) =>
        old ? restoreMeta(old, prior) : old,
      );
    }
  };
}

export type RailFolderDialogState =
  | { kind: "new"; parentId: string; spaceId?: string }
  | { kind: "rename"; folder: Pick<Folder, "id" | "name"> }
  | {
      kind: "move";
      folder: Pick<Folder, "id" | "name" | "parentId" | "spaceId">;
      spaceLabel: string;
    }
  | {
      kind: "merge";
      folder: Pick<Folder, "id" | "name" | "spaceId">;
      spaceLabel: string;
    }
  | { kind: "share"; folder: Pick<Folder, "id" | "name"> }
  | { kind: "trash"; folder: Pick<Folder, "id" | "name" | "parentId"> };

type PendingAccessEntry = {
  item: DraggedArtifact;
  fromFolderId: string | null;
  fromFolderName: string;
  toFolderId: string | null;
  toFolderName: string;
  preview: AccessChangePreview;
};

type FailedMoveEntry = {
  item: DraggedArtifact;
  error: unknown;
};

class BatchMoveError extends Error {
  readonly failedCount: number;
  readonly isUndo: boolean;
  readonly firstError: unknown;
  readonly stale: boolean;

  constructor(failed: readonly FailedMoveEntry[], isUndo: boolean) {
    const firstError = failed[0]?.error;
    const reason = folderPreviewError(firstError).message;
    const title = isUndo
      ? `Could not undo ${failed.length} pages`
      : `Could not move ${failed.length} pages`;
    super(`${title}. ${reason}`);
    this.name = "BatchMoveError";
    this.failedCount = failed.length;
    this.isUndo = isUndo;
    this.firstError = firstError;
    this.stale = failed.some((f) => folderPreviewError(f.error).stale);
  }
}

type PendingAccessMove = {
  /** Shared destination folder name, or null when an Undo spans multiple original locations. */
  destName: string | null;
  entries: PendingAccessEntry[];
  onMoved?: (movedIds: string[]) => void;
  isUndo?: boolean;
  priorSucceeded?: CommitMoveEntry[];
  priorFailed?: FailedMoveEntry[];
};

type CommitMoveEntry = {
  item: DraggedArtifact;
  fromFolderId: string | null;
  fromFolderName: string;
  toFolderId: string | null;
  toFolderName: string;
  confirmToken: string;
};

type FolderDndContextValue = {
  /** True only when BOTH `library.dnd_context_menu` and `folders.enabled` are ON. */
  enabled: boolean;
  /** Currently active drag payload, if any. */
  dragging: DragPayload | null;
  /** Synchronous check whether a drag is currently in flight (safe even on the same tick as dragstart). */
  isDragging: () => boolean;
  /**
   * #4332: whether a drop target should claim this drag event: an artifact
   * drag is in flight and the event is not an external file drag. A file from
   * the OS is never claimed, even if a lost dragend left `dragging` set, so it
   * reaches the upload DropZone instead of moving stale artifacts.
   */
  ownsDrag: (e: { dataTransfer?: DataTransfer | null }) => boolean;
  /** Target folder id (or "__root__") that just received a drop (for brief success highlight). */
  lastSuccessTargetKey: string | null;
  /** Begin dragging one or more artifacts. */
  startDrag: (e: DragEvent, payload: DragPayload) => void;
  /** End current drag cleanly. */
  endDrag: () => void;
  /** Validate whether the active drag can drop onto `target`. */
  validateDrop: (target: DropTargetInfo) => DropValidation;
  /** Execute a drop onto `target` (preview -> AccessPreviewBox modal or optimistic commit + Undo toast). */
  dropOnTarget: (target: DropTargetInfo) => Promise<void>;
  /** Open a folder management dialog from anywhere (e.g. left-rail FolderTree context menu). */
  openRailFolderDialog: (dlg: RailFolderDialogState) => void;
};

const NOOP_CTX: FolderDndContextValue = {
  enabled: false,
  dragging: null,
  isDragging: () => false,
  ownsDrag: () => false,
  lastSuccessTargetKey: null,
  startDrag: () => {},
  endDrag: () => {},
  validateDrop: () => ({ valid: false, reason: "Disabled" }),
  dropOnTarget: async () => {},
  openRailFolderDialog: () => {},
};

const FolderDndCtx = createContext<FolderDndContextValue>(NOOP_CTX);

export const useFolderDnd = () => useContext(FolderDndCtx);

/** 1x1 transparent GIF. CSP `img-src` allows `data:` (apps/server/src/http/middleware.ts). */
export const TRANSPARENT_DRAG_IMAGE_SRC =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

function createTransparentDragImage(): HTMLImageElement | null {
  if (typeof Image === "undefined") return null;
  const img = new Image(1, 1);
  img.alt = "";
  img.src = TRANSPARENT_DRAG_IMAGE_SRC;
  return img;
}

/**
 * #4328: `setDragImage` only honors a detached element when it is a loaded
 * `HTMLImageElement`; Chrome and Safari ignore a detached `<canvas>` and draw
 * the native drag snapshot over the `.oa-dnd-ghost` pill. Created on module
 * load so the image has decoded (`complete`) before the first `dragstart`.
 */
let transparentDragImg: HTMLImageElement | null = createTransparentDragImage();

export function getTransparentDragImage(): HTMLImageElement | null {
  if (!transparentDragImg) transparentDragImg = createTransparentDragImage();
  return transparentDragImg;
}

export function FolderDndProvider({ children }: { children: ReactNode }) {
  const dndMenuEnabled = useFlag("library.dnd_context_menu");
  const foldersEnabled = useFlag("folders.enabled");
  const enabled = dndMenuEnabled && foldersEnabled;

  const qc = useQueryClient();
  const navigate = useNavigate();
  const { spaces, personalSpaceId } = useHosted();
  const trashFolder = useTrashFolder();
  const restoreFolder = useRestoreFolder();

  const [dragging, setDragging] = useState<DragPayload | null>(null);
  const draggingRef = useRef<DragPayload | null>(null);
  draggingRef.current = dragging;

  const [ghostPos, setGhostPos] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [lastSuccessTargetKey, setLastSuccessTargetKey] = useState<
    string | null
  >(null);
  const successTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [pendingAccess, setPendingAccess] = useState<PendingAccessMove | null>(
    null,
  );
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<{
    stale: boolean;
    message: string;
  } | null>(null);

  const [railDialog, setRailDialog] = useState<RailFolderDialogState | null>(
    null,
  );

  useEffect(() => {
    return () => {
      if (successTimerRef.current) clearTimeout(successTimerRef.current);
    };
  }, []);

  // Track cursor coordinates while dragging so the floating Studio ghost pill follows smoothly.
  useEffect(() => {
    if (!dragging) return;
    const onDocDragOver = (e: globalThis.DragEvent) => {
      if (e.clientX > 0 || e.clientY > 0) {
        setGhostPos({ x: e.clientX, y: e.clientY });
      }
    };
    const onDocDragEnd = () => {
      setDragging(null);
      setGhostPos(null);
    };
    // #4332: an OS file drag means any artifact drag is over, even if its
    // dragend went to a source node that was replaced mid-drag.
    const onDocDragEnter = (e: globalThis.DragEvent) => {
      if (isExternalFileDrag(e)) onDocDragEnd();
    };
    document.addEventListener("dragover", onDocDragOver, true);
    document.addEventListener("dragend", onDocDragEnd, true);
    document.addEventListener("dragenter", onDocDragEnter, true);
    return () => {
      document.removeEventListener("dragover", onDocDragOver, true);
      document.removeEventListener("dragend", onDocDragEnd, true);
      document.removeEventListener("dragenter", onDocDragEnter, true);
    };
  }, [dragging]);

  const flashTargetSuccess = useCallback((folderId: string | null) => {
    const key = folderId ?? "__root__";
    setLastSuccessTargetKey(key);
    if (successTimerRef.current) clearTimeout(successTimerRef.current);
    successTimerRef.current = setTimeout(() => {
      setLastSuccessTargetKey((cur) => (cur === key ? null : cur));
    }, 1200);
  }, []);

  const invalidateMoveQueries = useCallback(
    (artifactIds: readonly string[]) => {
      void qc.invalidateQueries({ queryKey: fk.all });
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: fk.artifactInheritedSharesAll });
      for (const id of artifactIds) {
        void qc.invalidateQueries({ queryKey: qk.artifact(id) });
      }
    },
    [qc],
  );

  const runUndoRef = useRef<(moved: CommitMoveEntry[]) => Promise<void>>(
    async () => {},
  );

  const commitMoves = useCallback(
    async (
      entries: CommitMoveEntry[],
      opts: {
        onMoved?: (movedIds: string[]) => void;
        isUndo?: boolean;
        priorSucceeded?: CommitMoveEntry[];
        priorFailed?: FailedMoveEntry[];
      } = {},
    ) => {
      const {
        onMoved,
        isUndo = false,
        priorSucceeded = [],
        priorFailed = [],
      } = opts;
      const toSpec = (entry: CommitMoveEntry): OptimisticMoveSpec => ({
        artifact: entry.item.artifact,
        fromFolderId: entry.fromFolderId,
        toFolderId: entry.toFolderId,
        toFolderName: entry.toFolderName,
      });

      const revertFailed = applyOptimisticMove(qc, entries.map(toSpec));

      const settled = await Promise.allSettled(
        entries.map(async (entry) => {
          const res = await api.send(
            "POST",
            R.moveArtifactFolder(entry.item.id),
            { folderId: entry.toFolderId, confirmToken: entry.confirmToken },
            MoveArtifactFolderResponseSchema,
          );
          if (isAccessChangePreview(res)) {
            throw new ApiClientError(
              "preview_stale",
              "Access changed since this preview was generated. Refresh the preview to continue.",
              409,
            );
          }
          return entry;
        }),
      );

      const succeeded: CommitMoveEntry[] = [];
      const failed: FailedMoveEntry[] = [];
      settled.forEach((outcome, idx) => {
        const entry = entries[idx];
        if (!entry) return;
        if (outcome.status === "fulfilled") {
          succeeded.push(outcome.value);
        } else {
          failed.push({ item: entry.item, error: outcome.reason });
        }
      });

      if (failed.length > 0) {
        revertFailed(failed.map((f) => f.item.id));
      }

      // ALWAYS invalidate affected folder/artifact queries — even when every commit in the
      // batch rejected — so a lost network response or unknown server outcome reconciles cleanly.
      const allAffectedIds = [
        ...entries.map((e) => e.item.id),
        ...priorSucceeded.map((e) => e.item.id),
      ];
      invalidateMoveQueries(allAffectedIds);

      const totalSucceeded = [...priorSucceeded, ...succeeded];
      const totalFailed = [...priorFailed, ...failed];
      const totalCount = totalSucceeded.length + totalFailed.length;

      if (totalSucceeded.length === 0) {
        if (totalFailed.length > 1) {
          throw new BatchMoveError(totalFailed, isUndo);
        }
        throw totalFailed[0]?.error ?? new Error("Couldn't move pages.");
      }

      const succeededIds = totalSucceeded.map((e) => e.item.id);
      onMoved?.(succeededIds);

      const firstDest = totalSucceeded[0]?.toFolderId ?? null;
      const singleDest = totalSucceeded.every(
        (e) => e.toFolderId === firstDest,
      );
      if (singleDest) {
        flashTargetSuccess(firstDest);
      }

      if (totalFailed.length > 0) {
        const firstFailed = totalFailed[0];
        const reason = folderPreviewError(firstFailed?.error).message;
        toast({
          title: isUndo
            ? `Undid move for ${totalSucceeded.length} of ${totalCount} pages; ${totalFailed.length} failed.`
            : `Moved ${totalSucceeded.length} of ${totalCount} pages; ${totalFailed.length} failed.`,
          description:
            totalFailed.length === 1 && firstFailed
              ? `Couldn't move "${firstFailed.item.title}": ${reason}`
              : `${totalFailed.length} pages couldn't be moved. ${reason}`,
          tone: "warning",
          ...(isUndo
            ? {}
            : {
                action: {
                  label: "Undo",
                  onClick: () => {
                    void runUndoRef.current(totalSucceeded);
                  },
                },
              }),
        });
        return { succeeded: totalSucceeded, failed: totalFailed };
      }

      if (isUndo) {
        toast({
          title:
            totalSucceeded.length === 1 && totalSucceeded[0]
              ? `Undid move for "${totalSucceeded[0].item.title}".`
              : `Undid move for ${totalSucceeded.length} pages.`,
          tone: "success",
        });
        return { succeeded: totalSucceeded, failed: [] };
      }

      const destName = totalSucceeded[0]?.toFolderName ?? "folder";
      const movedLabel =
        totalSucceeded.length === 1 && totalSucceeded[0]
          ? `Moved "${totalSucceeded[0].item.title}" to ${destName}`
          : `Moved ${totalSucceeded.length} pages to ${destName}`;

      toast({
        title: movedLabel,
        tone: "success",
        action: {
          label: "Undo",
          onClick: () => {
            void runUndoRef.current(totalSucceeded);
          },
        },
      });
      return { succeeded: totalSucceeded, failed: [] };
    },
    [qc, invalidateMoveQueries, flashTargetSuccess],
  );

  const runUndo = useCallback(
    async (movedEntries: CommitMoveEntry[]) => {
      if (movedEntries.length === 0) return;

      const settled = await Promise.allSettled(
        movedEntries.map(async (entry) => {
          const res = await api.send(
            "POST",
            R.moveArtifactFolder(entry.item.id),
            { folderId: entry.fromFolderId },
            MoveArtifactFolderResponseSchema,
          );
          return { entry, res };
        }),
      );

      const previewEntries: PendingAccessEntry[] = [];
      const alreadyMoved: CommitMoveEntry[] = [];
      const previewFailed: FailedMoveEntry[] = [];

      settled.forEach((outcome, idx) => {
        const entry = movedEntries[idx];
        if (!entry) return;
        if (outcome.status === "rejected") {
          previewFailed.push({ item: entry.item, error: outcome.reason });
          return;
        }
        const { res } = outcome.value;
        if (isAccessChangePreview(res)) {
          if (!res.confirmToken) {
            previewFailed.push({
              item: entry.item,
              error: new Error("Couldn't confirm undo for this page."),
            });
            return;
          }
          previewEntries.push({
            item: entry.item,
            fromFolderId: entry.toFolderId,
            fromFolderName: entry.toFolderName,
            toFolderId: entry.fromFolderId,
            toFolderName: entry.fromFolderName,
            preview: res,
          });
        } else {
          alreadyMoved.push({
            ...entry,
            fromFolderId: entry.toFolderId,
            fromFolderName: entry.toFolderName,
            toFolderId: entry.fromFolderId,
            toFolderName: entry.fromFolderName,
          });
        }
      });

      if (alreadyMoved.length > 0) {
        invalidateMoveQueries(alreadyMoved.map((e) => e.item.id));
      }

      if (previewEntries.length === 0) {
        if (previewFailed.length > 0) {
          const firstFailed = previewFailed[0];
          const reason = folderPreviewError(firstFailed?.error).message;
          toast({
            title:
              alreadyMoved.length > 0
                ? `Undid move for ${alreadyMoved.length} of ${movedEntries.length} pages; ${previewFailed.length} failed.`
                : previewFailed.length > 1
                  ? `Could not undo ${previewFailed.length} pages`
                  : reason,
            description:
              alreadyMoved.length > 0
                ? previewFailed.length === 1 && firstFailed
                  ? `Couldn't move "${firstFailed.item.title}": ${reason}`
                  : `${previewFailed.length} pages couldn't be moved. ${reason}`
                : previewFailed.length > 1
                  ? reason
                  : undefined,
            tone: alreadyMoved.length > 0 ? "warning" : "danger",
          });
        } else if (alreadyMoved.length > 0) {
          toast({
            title:
              alreadyMoved.length === 1 && alreadyMoved[0]
                ? `Undid move for "${alreadyMoved[0].item.title}".`
                : `Undid move for ${alreadyMoved.length} pages.`,
            tone: "success",
          });
        }
        return;
      }

      // NEVER auto-submit a confirmation token when Undo would change access
      // (gains, losses, role changes, trashedOpens, publicLinksLost, guestReactivated).
      const requiresConfirm = previewEntries.some((e) =>
        hasAccessChanges(e.preview),
      );
      if (requiresConfirm) {
        const firstDestId = previewEntries[0]?.toFolderId ?? null;
        const allSameDest = previewEntries.every(
          (e) => e.toFolderId === firstDestId,
        );
        setConfirmError(
          previewFailed.length > 0
            ? {
                stale: false,
                message: folderPreviewError(previewFailed[0]?.error).message,
              }
            : null,
        );
        setPendingAccess({
          destName: allSameDest
            ? (previewEntries[0]?.toFolderName ?? "previous location")
            : null,
          entries: previewEntries,
          isUndo: true,
          priorSucceeded: alreadyMoved,
          priorFailed: previewFailed,
        });
        return;
      }

      const committable: CommitMoveEntry[] = [];
      const allPreviewFailed: FailedMoveEntry[] = [...previewFailed];
      for (const entry of previewEntries) {
        if (entry.preview.confirmToken) {
          committable.push({
            item: entry.item,
            fromFolderId: entry.fromFolderId,
            fromFolderName: entry.fromFolderName,
            toFolderId: entry.toFolderId,
            toFolderName: entry.toFolderName,
            confirmToken: entry.preview.confirmToken,
          });
        } else {
          allPreviewFailed.push({
            item: entry.item,
            error: new Error("Couldn't confirm undo for this page."),
          });
        }
      }

      if (committable.length === 0) {
        const firstFailed = allPreviewFailed[0];
        const reason = folderPreviewError(firstFailed?.error).message;
        toast({
          title:
            alreadyMoved.length > 0
              ? `Undid move for ${alreadyMoved.length} of ${movedEntries.length} pages; ${allPreviewFailed.length} failed.`
              : allPreviewFailed.length > 1
                ? `Could not undo ${allPreviewFailed.length} pages`
                : reason,
          description:
            alreadyMoved.length > 0
              ? allPreviewFailed.length === 1 && firstFailed
                ? `Couldn't move "${firstFailed.item.title}": ${reason}`
                : `${allPreviewFailed.length} pages couldn't be moved. ${reason}`
              : allPreviewFailed.length > 1
                ? reason
                : undefined,
          tone: alreadyMoved.length > 0 ? "warning" : "danger",
        });
        return;
      }

      try {
        await commitMoves(committable, {
          isUndo: true,
          priorSucceeded: alreadyMoved,
          priorFailed: allPreviewFailed,
        });
      } catch (err) {
        if (err instanceof BatchMoveError) {
          toast({
            title: `Could not undo ${err.failedCount} pages`,
            description: folderPreviewError(err.firstError).message,
            tone: "danger",
          });
        } else {
          toast({
            title:
              err instanceof ApiClientError
                ? err.message
                : "Couldn't undo the move.",
            tone: "danger",
          });
        }
      }
    },
    [commitMoves, invalidateMoveQueries],
  );
  runUndoRef.current = runUndo;

  const previewAndExecuteDrop = useCallback(
    async (
      items: DraggedArtifact[],
      target: DropTargetInfo,
      onMoved?: (movedIds: string[]) => void,
    ) => {
      const movable = items.filter(
        (item) => (item.currentFolderId ?? null) !== target.folderId,
      );
      if (movable.length === 0) return;

      try {
        const previewEntries: PendingAccessEntry[] = [];
        const alreadyMovedIds: string[] = [];

        for (const item of movable) {
          const res = await api.send(
            "POST",
            R.moveArtifactFolder(item.id),
            { folderId: target.folderId },
            MoveArtifactFolderResponseSchema,
          );
          if (isAccessChangePreview(res)) {
            previewEntries.push({
              item,
              fromFolderId: item.currentFolderId ?? null,
              fromFolderName: item.currentFolderName ?? "My Artifacts",
              toFolderId: target.folderId,
              toFolderName: target.name,
              preview: res,
            });
          } else {
            alreadyMovedIds.push(item.id);
          }
        }

        if (previewEntries.length === 0) {
          if (alreadyMovedIds.length > 0) {
            invalidateMoveQueries(alreadyMovedIds);
            onMoved?.(alreadyMovedIds);
          }
          return;
        }

        const requiresConfirm = previewEntries.some((entry) =>
          hasAccessChanges(entry.preview),
        );
        if (requiresConfirm) {
          setConfirmError(null);
          setPendingAccess({
            destName: target.name,
            entries: previewEntries,
            onMoved,
          });
          return;
        }

        // No access change: optimistic move + commit + Undo toast.
        const committable: CommitMoveEntry[] = [];
        const tokenlessFailed: FailedMoveEntry[] = [];
        for (const entry of previewEntries) {
          if (entry.preview.confirmToken) {
            committable.push({
              item: entry.item,
              fromFolderId: entry.fromFolderId,
              fromFolderName: entry.fromFolderName,
              toFolderId: entry.toFolderId,
              toFolderName: entry.toFolderName,
              confirmToken: entry.preview.confirmToken,
            });
          } else {
            tokenlessFailed.push({
              item: entry.item,
              error: new Error("Couldn't confirm move for this page."),
            });
          }
        }
        if (committable.length === 0) {
          if (tokenlessFailed.length > 1) {
            throw new BatchMoveError(tokenlessFailed, false);
          }
          throw (
            tokenlessFailed[0]?.error ??
            new Error("Couldn't confirm move for these pages.")
          );
        }
        await commitMoves(committable, {
          onMoved,
          priorFailed: tokenlessFailed,
        });
      } catch (err) {
        if (err instanceof BatchMoveError) {
          toast({
            title: `Could not move ${err.failedCount} pages`,
            description: folderPreviewError(err.firstError).message,
            tone: "danger",
          });
        } else {
          const info = folderPreviewError(err);
          toast({
            title: info.message,
            tone: "danger",
          });
        }
      }
    },
    [commitMoves, invalidateMoveQueries],
  );

  const startDrag = useCallback(
    (e: DragEvent, payload: DragPayload) => {
      if (!enabled || payload.items.length === 0) return;
      setDragging(payload);
      draggingRef.current = payload;
      if (e.clientX > 0 || e.clientY > 0) {
        setGhostPos({ x: e.clientX, y: e.clientY });
      } else {
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        setGhostPos({ x: rect.left + 16, y: rect.top + 16 });
      }
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        const ids = payload.items.map((i) => i.id);
        e.dataTransfer.setData(OA_ARTIFACTS_MIME, JSON.stringify(ids));
        e.dataTransfer.setData("text/plain", ids.join(","));
        const blank = getTransparentDragImage();
        if (blank && typeof e.dataTransfer.setDragImage === "function") {
          e.dataTransfer.setDragImage(blank, 0, 0);
        }
      }
    },
    [enabled],
  );

  const endDrag = useCallback(() => {
    setDragging(null);
    draggingRef.current = null;
    setGhostPos(null);
  }, []);

  const validateDrop = useCallback(
    (target: DropTargetInfo): DropValidation => {
      if (!enabled) return { valid: false, reason: "Disabled" };
      return validateDropTarget(draggingRef.current, target);
    },
    [enabled],
  );

  const dropOnTarget = useCallback(
    async (target: DropTargetInfo) => {
      const payload = draggingRef.current;
      setDragging(null);
      draggingRef.current = null;
      setGhostPos(null);
      if (!enabled || !payload) return;
      const check = validateDropTarget(payload, target);
      if (!check.valid) return;
      await previewAndExecuteDrop(payload.items, target, payload.onMoved);
    },
    [enabled, previewAndExecuteDrop],
  );

  const handleConfirmAccessMove = async () => {
    if (!pendingAccess || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const committable: CommitMoveEntry[] = [];
      const tokenlessFailed: FailedMoveEntry[] = [];
      for (const entry of pendingAccess.entries) {
        if (entry.preview.confirmToken) {
          committable.push({
            item: entry.item,
            fromFolderId: entry.fromFolderId,
            fromFolderName: entry.fromFolderName,
            toFolderId: entry.toFolderId,
            toFolderName: entry.toFolderName,
            confirmToken: entry.preview.confirmToken,
          });
        } else {
          tokenlessFailed.push({
            item: entry.item,
            error: new Error("Couldn't confirm move for this page."),
          });
        }
      }
      if (committable.length === 0) {
        setConfirmError({
          stale: true,
          message:
            "Access preview could not be confirmed. Refresh the preview to continue.",
        });
        return;
      }
      await commitMoves(committable, {
        onMoved: pendingAccess.onMoved,
        isUndo: pendingAccess.isUndo,
        priorSucceeded: pendingAccess.priorSucceeded,
        priorFailed: [...(pendingAccess.priorFailed ?? []), ...tokenlessFailed],
      });
      setPendingAccess(null);
    } catch (err) {
      if (err instanceof BatchMoveError) {
        setConfirmError({ stale: err.stale, message: err.message });
      } else {
        const info = folderPreviewError(err);
        setConfirmError({ stale: info.stale, message: info.message });
      }
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleRefreshPreview = async () => {
    if (!pendingAccess || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const refreshed: PendingAccessEntry[] = [];
      for (const entry of pendingAccess.entries) {
        const res = await api.send(
          "POST",
          R.moveArtifactFolder(entry.item.id),
          { folderId: entry.toFolderId },
          MoveArtifactFolderResponseSchema,
        );
        if (isAccessChangePreview(res)) {
          refreshed.push({ ...entry, preview: res });
        }
      }
      if (refreshed.length === 0) {
        setPendingAccess(null);
        return;
      }
      setPendingAccess({ ...pendingAccess, entries: refreshed });
    } catch (err) {
      if (err instanceof BatchMoveError) {
        setConfirmError({ stale: err.stale, message: err.message });
      } else {
        const info = folderPreviewError(err);
        setConfirmError({ stale: info.stale, message: info.message });
      }
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleRailTrashConfirm = async (
    target: Pick<Folder, "id" | "name" | "parentId">,
  ) => {
    try {
      await trashFolder.mutateAsync(target.id);
      toast({
        title: `Moved "${target.name}" to Trash.`,
        tone: "success",
        duration: 10_000,
        action: {
          label: "Undo",
          onClick: () => {
            void restoreFolder
              .mutateAsync(target.id)
              .then(() =>
                toast({ title: `Restored "${target.name}".`, tone: "success" }),
              )
              .catch((err) =>
                toast({
                  title:
                    err instanceof ApiClientError
                      ? err.message
                      : `Couldn't restore "${target.name}".`,
                  tone: "danger",
                }),
              );
          },
        },
      });
      setRailDialog(null);
      if (
        typeof window !== "undefined" &&
        window.location.pathname === `/f/${encodeURIComponent(target.id)}`
      ) {
        void navigate({
          to: (target.parentId ? `/f/${target.parentId}` : "/") as string,
        });
      }
    } catch (err) {
      toast({
        title:
          err instanceof ApiClientError
            ? err.message
            : `Couldn't move "${target.name}" to Trash.`,
        tone: "danger",
      });
    }
  };

  const isDragging = useCallback(() => draggingRef.current !== null, []);
  const ownsDrag = useCallback(
    (e: { dataTransfer?: DataTransfer | null }) =>
      draggingRef.current !== null && !isExternalFileDrag(e),
    [],
  );

  const value = useMemo<FolderDndContextValue>(
    () => ({
      enabled,
      dragging,
      isDragging,
      ownsDrag,
      lastSuccessTargetKey,
      startDrag,
      endDrag,
      validateDrop,
      dropOnTarget,
      openRailFolderDialog: setRailDialog,
    }),
    [
      enabled,
      dragging,
      isDragging,
      ownsDrag,
      lastSuccessTargetKey,
      startDrag,
      endDrag,
      validateDrop,
      dropOnTarget,
    ],
  );

  const resolveSpaceLabel = (spaceId?: string) => {
    if (!spaceId || spaceId === personalSpaceId) return "My Artifacts";
    const sp = spaces.find((s) => s.id === spaceId);
    return sp ? sharedSpaceName(sp.name) : "Space";
  };

  const ghostPortal =
    enabled &&
    dragging &&
    ghostPos &&
    typeof document !== "undefined" &&
    createPortal(
      <div
        className="oa-dnd-ghost"
        data-drag-ghost=""
        aria-hidden="true"
        style={{
          left: Math.min(ghostPos.x + 14, Math.max(8, window.innerWidth - 270)),
          top: Math.min(ghostPos.y + 14, Math.max(8, window.innerHeight - 48)),
        }}
      >
        <FormatIcon
          format={dragging.items[0]?.format ?? "html"}
          size={14}
          decorative
        />
        <span className="oa-dnd-ghost-txt">
          {dragging.items.length > 1
            ? `Move ${dragging.items.length} pages`
            : dragging.items[0]?.title}
        </span>
        {dragging.items.length > 1 && (
          <span className="oa-dnd-ghost-cnt" data-drag-ghost-count="">
            {dragging.items.length}
          </span>
        )}
      </div>,
      document.body,
    );

  return (
    <FolderDndCtx.Provider value={value}>
      {children}
      {ghostPortal}

      {/* Shared Folder Access-Change Confirmation Modal (Exact AccessPreviewBox parity) */}
      {pendingAccess && pendingAccess.entries.length > 0 && (
        <Modal
          onClose={() => {
            if (!confirmBusy) {
              setPendingAccess(null);
              setConfirmError(null);
            }
          }}
          title={
            pendingAccess.isUndo
              ? pendingAccess.entries.length === 1 && pendingAccess.entries[0]
                ? `Move "${pendingAccess.entries[0].item.title}" back to ${pendingAccess.entries[0].toFolderName}?`
                : pendingAccess.destName
                  ? `Move ${pendingAccess.entries.length} pages back to ${pendingAccess.destName}?`
                  : `Move ${pendingAccess.entries.length} pages back to their previous locations?`
              : pendingAccess.entries.length === 1 && pendingAccess.entries[0]
                ? `Move "${pendingAccess.entries[0].item.title}" into ${pendingAccess.destName ?? pendingAccess.entries[0].toFolderName}?`
                : `Move ${pendingAccess.entries.length} pages into ${pendingAccess.destName ?? "folder"}?`
          }
          description={
            pendingAccess.isUndo
              ? pendingAccess.entries.length === 1
                ? "Moving this page back changes who can open it. Confirm before the move is applied."
                : "Moving these pages back changes who can open them. Confirm before the move is applied."
              : pendingAccess.entries.length === 1
                ? "Moving this page into a shared folder changes who can open it. Confirm before the move is applied."
                : "Moving these pages into a shared folder changes who can open them. Confirm before the move is applied."
          }
          sheetOnPhone
          footer={
            <>
              <Button
                type="button"
                variant="outline"
                disabled={confirmBusy}
                onClick={() => {
                  setPendingAccess(null);
                  setConfirmError(null);
                }}
              >
                Cancel
              </Button>
              {confirmError?.stale ? (
                <Button
                  type="button"
                  disabled={confirmBusy}
                  aria-busy={confirmBusy}
                  onClick={() => void handleRefreshPreview()}
                >
                  {confirmBusy ? "Refreshing…" : "Refresh preview"}
                </Button>
              ) : (
                <Button
                  type="button"
                  disabled={confirmBusy}
                  aria-busy={confirmBusy}
                  onClick={() => void handleConfirmAccessMove()}
                >
                  {confirmBusy ? "Moving…" : "Move & update access"}
                </Button>
              )}
            </>
          }
        >
          <div className="oa-dnd-access-wrap grid gap-[var(--oa-space-3)]">
            <MultiAccessPreviewBox
              entries={pendingAccess.entries.map((entry) => ({
                id: entry.item.id,
                title: entry.item.title,
                preview: entry.preview,
              }))}
            />
            {confirmError && (
              <p
                role="alert"
                className="m-0 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]"
              >
                {confirmError.message}
              </p>
            )}
          </div>
        </Modal>
      )}

      {/* Rail / Library folder action dialogs */}
      {foldersEnabled && railDialog?.kind === "new" && (
        <FolderNameDialog
          mode="create"
          parentId={railDialog.parentId}
          spaceId={railDialog.spaceId}
          onClose={() => setRailDialog(null)}
        />
      )}
      {foldersEnabled && railDialog?.kind === "rename" && (
        <FolderNameDialog
          mode="rename"
          folder={railDialog.folder}
          onClose={() => setRailDialog(null)}
        />
      )}
      {foldersEnabled && railDialog?.kind === "move" && (
        <FolderMoveDialog
          target={{
            kind: "folder",
            id: railDialog.folder.id,
            name: railDialog.folder.name,
            spaceId: railDialog.folder.spaceId,
            spaceLabel:
              railDialog.spaceLabel ||
              resolveSpaceLabel(railDialog.folder.spaceId),
            currentParentId: railDialog.folder.parentId,
          }}
          onClose={() => setRailDialog(null)}
        />
      )}
      {foldersEnabled && railDialog?.kind === "merge" && (
        <FolderMergeDialog
          source={{
            id: railDialog.folder.id,
            name: railDialog.folder.name,
            spaceId: railDialog.folder.spaceId,
          }}
          spaceLabel={
            railDialog.spaceLabel ||
            resolveSpaceLabel(railDialog.folder.spaceId)
          }
          onClose={() => setRailDialog(null)}
        />
      )}
      {foldersEnabled && railDialog?.kind === "share" && (
        <FolderShareDialog
          folder={railDialog.folder}
          onClose={() => setRailDialog(null)}
        />
      )}
      {foldersEnabled && railDialog?.kind === "trash" && (
        <ConfirmDialog
          open
          onClose={() => setRailDialog(null)}
          title={`Move "${railDialog.folder.name}" to Trash?`}
          body="This folder and everything inside it will be moved to Trash. You can restore them together for 30 days."
          confirm="Move to trash"
          pending="Moving…"
          danger
          busy={trashFolder.isPending}
          onConfirm={() => void handleRailTrashConfirm(railDialog.folder)}
        />
      )}
    </FolderDndCtx.Provider>
  );
}
