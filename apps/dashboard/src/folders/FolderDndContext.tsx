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
  type ShareRole,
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
import {
  AccessPreviewBox,
  folderPreviewError,
  hasAccessChanges,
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

/** Merges multiple single-page AccessChangePreviews into one summary for AccessPreviewBox. */
export function mergeAccessPreviews(
  previews: readonly AccessChangePreview[],
): AccessChangePreview {
  if (previews.length === 1 && previews[0]) return previews[0];
  const gainByRole = new Map<
    ShareRole,
    { people: number; pages: number; folders: number }
  >();
  const roleChangesByKey = new Map<
    string,
    {
      from: ShareRole;
      to: ShareRole;
      people: number;
      pages: number;
      folders: number;
    }
  >();
  let lossPeople = 0;
  let lossPages = 0;
  let lossFolders = 0;
  let trashedPeople = 0;
  let trashedPages = 0;
  let trashedFolders = 0;
  let publicLost = false;
  let publicLostPages = 0;
  let guestReactivated = false;

  for (const p of previews) {
    for (const g of p.gains) {
      const prev = gainByRole.get(g.role);
      if (prev) {
        prev.people = Math.max(prev.people, g.people);
        prev.pages += g.pages;
        prev.folders += g.folders;
      } else {
        gainByRole.set(g.role, {
          people: g.people,
          pages: g.pages,
          folders: g.folders,
        });
      }
    }
    for (const rc of p.roleChanges) {
      const key = `${rc.from}->${rc.to}`;
      const prev = roleChangesByKey.get(key);
      if (prev) {
        prev.people = Math.max(prev.people, rc.people);
        prev.pages += rc.pages;
        prev.folders += rc.folders;
      } else {
        roleChangesByKey.set(key, { ...rc });
      }
    }
    if (p.losses.people > 0) {
      lossPeople = Math.max(lossPeople, p.losses.people);
      lossPages += p.losses.pages;
      lossFolders += p.losses.folders;
    }
    if (p.trashedOpens.people > 0) {
      trashedPeople = Math.max(trashedPeople, p.trashedOpens.people);
      trashedPages += p.trashedOpens.pages;
      trashedFolders += p.trashedOpens.folders;
    }
    if (p.publicLinksLost.lost) {
      publicLost = true;
      publicLostPages += p.publicLinksLost.pages;
    }
    if (p.guestReactivated) guestReactivated = true;
  }

  return {
    preview: true,
    confirmToken: previews[0]?.confirmToken ?? "",
    expiresAt: previews[0]?.expiresAt ?? new Date().toISOString(),
    gains: [...gainByRole.entries()].map(([role, v]) => ({ role, ...v })),
    losses: { people: lossPeople, pages: lossPages, folders: lossFolders },
    roleChanges: [...roleChangesByKey.values()],
    trashedOpens: {
      people: trashedPeople,
      pages: trashedPages,
      folders: trashedFolders,
    },
    publicLinksLost: { lost: publicLost, pages: publicLostPages },
    ...(guestReactivated ? { guestReactivated: true } : {}),
  };
}

type OptimisticMoveSpec = {
  artifact: ArtifactSummary;
  fromFolderId: string | null;
  toFolderId: string | null;
  toFolderName: string;
};

/**
 * Optimistically updates cached FolderView children and Library artifact lists,
 * returning a rollback callback that restores every touched query cache on error.
 */
function applyOptimisticMove(
  qc: QueryClient,
  moves: readonly OptimisticMoveSpec[],
): () => void {
  const snapshots: Array<{ queryKey: readonly unknown[]; data: unknown }> = [];
  const seenKeys = new Set<string>();
  const snapshot = (queryKey: readonly unknown[]) => {
    const k = JSON.stringify(queryKey);
    if (seenKeys.has(k)) return;
    seenKeys.add(k);
    snapshots.push({ queryKey, data: qc.getQueryData(queryKey) });
  };

  const byId = new Map(moves.map((m) => [m.artifact.id, m]));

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

    snapshot(key);
    qc.setQueryData<InfiniteData<FolderChildren>>(key, (old) => {
      if (!old) return old;
      const pages = old.pages.map((p, idx) => {
        let items =
          leavingIds.size > 0
            ? p.items.filter((it) => !leavingIds.has(it.id))
            : p.items;
        if (idx === 0 && arriving.length > 0) {
          const existing = new Set(items.map((it) => it.id));
          const toAdd = arriving
            .filter((m) => !existing.has(m.artifact.id))
            .map((m) => ({
              ...m.artifact,
              folder: {
                id: folderId,
                name: m.toFolderName,
                parentId: null,
              },
            }));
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
    let touched = false;
    const nextPages = data.pages.map((p) => {
      if (!Array.isArray(p.items)) return p;
      let pageTouched = false;
      const items = p.items.map((it) => {
        const mv = byId.get(it.id);
        if (!mv) return it;
        pageTouched = true;
        touched = true;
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
    if (touched) {
      snapshot(key);
      qc.setQueryData(key, { ...data, pages: nextPages });
    }
  }

  // 3. Update cached single-artifact detail queries.
  for (const mv of moves) {
    const key = qk.artifact(mv.artifact.id);
    const cur = qc.getQueryData<ArtifactSummary>(key);
    if (!cur) continue;
    snapshot(key);
    if (mv.toFolderId === null) {
      const { folder: _f, folderBreadcrumb: _b, ...rest } = cur;
      qc.setQueryData(key, rest);
    } else {
      qc.setQueryData(key, {
        ...cur,
        folder: {
          id: mv.toFolderId,
          name: mv.toFolderName,
          parentId: null,
        },
      });
    }
  }

  return () => {
    for (const { queryKey, data } of snapshots) {
      qc.setQueryData(queryKey, data);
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

type PendingAccessMove = {
  target: DropTargetInfo;
  entries: Array<{
    item: DraggedArtifact;
    preview: AccessChangePreview;
  }>;
  onMoved?: (movedIds: string[]) => void;
};

type FolderDndContextValue = {
  /** True only when BOTH `library.dnd_context_menu` and `folders.enabled` are ON. */
  enabled: boolean;
  /** Currently active drag payload, if any. */
  dragging: DragPayload | null;
  /** Synchronous check whether a drag is currently in flight (safe even on the same tick as dragstart). */
  isDragging: () => boolean;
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
  lastSuccessTargetKey: null,
  startDrag: () => {},
  endDrag: () => {},
  validateDrop: () => ({ valid: false, reason: "Disabled" }),
  dropOnTarget: async () => {},
  openRailFolderDialog: () => {},
};

const FolderDndCtx = createContext<FolderDndContextValue>(NOOP_CTX);

export const useFolderDnd = () => useContext(FolderDndCtx);

let transparentDragImg: HTMLCanvasElement | null = null;
function getTransparentDragImage(): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  if (!transparentDragImg) {
    const c = document.createElement("canvas");
    c.width = 1;
    c.height = 1;
    transparentDragImg = c;
  }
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
    document.addEventListener("dragover", onDocDragOver, true);
    document.addEventListener("dragend", onDocDragEnd, true);
    return () => {
      document.removeEventListener("dragover", onDocDragOver, true);
      document.removeEventListener("dragend", onDocDragEnd, true);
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

  const commitMoves = useCallback(
    async (
      entries: Array<{ item: DraggedArtifact; confirmToken: string }>,
      target: DropTargetInfo,
      onMoved?: (movedIds: string[]) => void,
      isUndo = false,
    ) => {
      const specs: OptimisticMoveSpec[] = entries.map(({ item }) => ({
        artifact: item.artifact,
        fromFolderId: item.currentFolderId ?? null,
        toFolderId: target.folderId,
        toFolderName: target.name,
      }));
      const rollback = applyOptimisticMove(qc, specs);

      try {
        await Promise.all(
          entries.map(({ item, confirmToken }) =>
            api.send(
              "POST",
              R.moveArtifactFolder(item.id),
              { folderId: target.folderId, confirmToken },
              MoveArtifactFolderResponseSchema,
            ),
          ),
        );
      } catch (err) {
        rollback();
        throw err;
      }

      const movedIds = entries.map((e) => e.item.id);
      invalidateMoveQueries(movedIds);
      onMoved?.(movedIds);
      flashTargetSuccess(target.folderId);

      if (isUndo) {
        toast({
          title:
            entries.length === 1 && entries[0]
              ? `Restored "${entries[0].item.title}" to ${target.name}.`
              : `Restored ${entries.length} pages.`,
          tone: "success",
        });
        return;
      }

      const movedLabel =
        entries.length === 1 && entries[0]
          ? `Moved "${entries[0].item.title}" to ${target.name}`
          : `Moved ${entries.length} pages to ${target.name}`;

      toast({
        title: movedLabel,
        tone: "success",
        action: {
          label: "Undo",
          onClick: () => {
            void (async () => {
              const undoSpecs: OptimisticMoveSpec[] = entries.map(
                ({ item }) => ({
                  artifact: item.artifact,
                  fromFolderId: target.folderId,
                  toFolderId: item.currentFolderId ?? null,
                  toFolderName: item.currentFolderName ?? "previous location",
                }),
              );
              const undoRollback = applyOptimisticMove(qc, undoSpecs);
              try {
                for (const { item } of entries) {
                  const prevFolderId = item.currentFolderId ?? null;
                  const prevRes = await api.send(
                    "POST",
                    R.moveArtifactFolder(item.id),
                    { folderId: prevFolderId },
                    MoveArtifactFolderResponseSchema,
                  );
                  if (isAccessChangePreview(prevRes) && prevRes.confirmToken) {
                    await api.send(
                      "POST",
                      R.moveArtifactFolder(item.id),
                      {
                        folderId: prevFolderId,
                        confirmToken: prevRes.confirmToken,
                      },
                      MoveArtifactFolderResponseSchema,
                    );
                  }
                }
                invalidateMoveQueries(movedIds);
                toast({
                  title:
                    entries.length === 1 && entries[0]
                      ? `Undid move for "${entries[0].item.title}".`
                      : `Undid move for ${entries.length} pages.`,
                  tone: "success",
                });
              } catch (err) {
                undoRollback();
                toast({
                  title:
                    err instanceof ApiClientError
                      ? err.message
                      : "Couldn't undo the move.",
                  tone: "danger",
                });
              }
            })();
          },
        },
      });
    },
    [qc, invalidateMoveQueries, flashTargetSuccess],
  );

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
        const previewEntries: Array<{
          item: DraggedArtifact;
          preview: AccessChangePreview;
        }> = [];
        let alreadyMovedCount = 0;

        for (const item of movable) {
          const res = await api.send(
            "POST",
            R.moveArtifactFolder(item.id),
            { folderId: target.folderId },
            MoveArtifactFolderResponseSchema,
          );
          if (isAccessChangePreview(res)) {
            previewEntries.push({ item, preview: res });
          } else {
            alreadyMovedCount++;
          }
        }

        if (previewEntries.length === 0) {
          if (alreadyMovedCount > 0) {
            invalidateMoveQueries(movable.map((m) => m.id));
            onMoved?.(movable.map((m) => m.id));
          }
          return;
        }

        const requiresConfirm = previewEntries.some((entry) =>
          hasAccessChanges(entry.preview),
        );
        if (requiresConfirm) {
          setConfirmError(null);
          setPendingAccess({
            target,
            entries: previewEntries,
            onMoved,
          });
          return;
        }

        // No access change: optimistic move + commit + Undo toast.
        const committable = previewEntries.flatMap(({ item, preview }) =>
          preview.confirmToken
            ? [{ item, confirmToken: preview.confirmToken }]
            : [],
        );
        if (committable.length === 0) return;
        await commitMoves(committable, target, onMoved);
      } catch (err) {
        const info = folderPreviewError(err);
        toast({
          title: info.message,
          tone: "danger",
        });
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
        e.dataTransfer.setData(
          "application/x-oa-artifacts",
          JSON.stringify(ids),
        );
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
      const committable = pendingAccess.entries.flatMap(({ item, preview }) =>
        preview.confirmToken
          ? [{ item, confirmToken: preview.confirmToken }]
          : [],
      );
      if (committable.length === 0) {
        setConfirmError({
          stale: true,
          message:
            "Access preview could not be confirmed. Refresh the preview to continue.",
        });
        return;
      }
      await commitMoves(
        committable,
        pendingAccess.target,
        pendingAccess.onMoved,
      );
      setPendingAccess(null);
    } catch (err) {
      const info = folderPreviewError(err);
      setConfirmError({ stale: info.stale, message: info.message });
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleRefreshPreview = async () => {
    if (!pendingAccess || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const refreshed: Array<{
        item: DraggedArtifact;
        preview: AccessChangePreview;
      }> = [];
      for (const { item } of pendingAccess.entries) {
        const res = await api.send(
          "POST",
          R.moveArtifactFolder(item.id),
          { folderId: pendingAccess.target.folderId },
          MoveArtifactFolderResponseSchema,
        );
        if (isAccessChangePreview(res)) {
          refreshed.push({ item, preview: res });
        }
      }
      if (refreshed.length === 0) {
        setPendingAccess(null);
        return;
      }
      setPendingAccess({ ...pendingAccess, entries: refreshed });
    } catch (err) {
      const info = folderPreviewError(err);
      setConfirmError({ stale: info.stale, message: info.message });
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

  const value = useMemo<FolderDndContextValue>(
    () => ({
      enabled,
      dragging,
      isDragging,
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
      lastSuccessTargetKey,
      startDrag,
      endDrag,
      validateDrop,
      dropOnTarget,
    ],
  );

  const combinedPreview = useMemo(
    () =>
      pendingAccess
        ? mergeAccessPreviews(pendingAccess.entries.map((e) => e.preview))
        : null,
    [pendingAccess],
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
      {pendingAccess && combinedPreview && (
        <Modal
          onClose={() => {
            if (!confirmBusy) {
              setPendingAccess(null);
              setConfirmError(null);
            }
          }}
          title={
            pendingAccess.entries.length === 1 && pendingAccess.entries[0]
              ? `Move "${pendingAccess.entries[0].item.title}" into ${pendingAccess.target.name}?`
              : `Move ${pendingAccess.entries.length} pages into ${pendingAccess.target.name}?`
          }
          description={
            pendingAccess.entries.length === 1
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
            <AccessPreviewBox preview={combinedPreview} />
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
