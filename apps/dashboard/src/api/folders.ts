import {
  type AccessChangePreview,
  AccessChangePreviewSchema,
  type ArtifactSummary,
  ArtifactSummarySchema,
  type Folder,
  FolderChildrenSchema,
  FolderDetailSchema,
  FolderSchema,
  type FolderShareInput,
  InheritedSharesSchema,
  type MakeFolderInput,
  type MergeFolderInput,
  type MergeFolderResult,
  MergeFolderResultSchema,
  type MoveArtifactFolderInput,
  type MoveFolderInput,
  PageSchema,
  R,
  type Share,
  ShareSchema,
  type SuggestFolderInput,
  SuggestFolderResultSchema,
  type UndoMergeFolderInput,
  UndoMergeFolderResultSchema,
} from "@oa/shared";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { z } from "zod";
import { hasAccessChanges } from "../folders/accessSummary";
import { api } from "./client";
import { qk } from "./queries";
import { shouldRetry } from "./queryClient";
import { useFlagState } from "./useFlag";

const FolderPageSchema = PageSchema(FolderSchema);
const TrashFolderResultSchema = z.object({ pages: z.number().int() });
const FolderShareResponseSchema = z.union([
  AccessChangePreviewSchema,
  ShareSchema,
]);
const MoveFolderResponseSchema = z.union([
  AccessChangePreviewSchema,
  FolderSchema,
]);
const MoveArtifactFolderResponseSchema = z.union([
  AccessChangePreviewSchema,
  ArtifactSummarySchema,
]);
const MergeFolderResponseSchema = z.union([
  AccessChangePreviewSchema,
  MergeFolderResultSchema,
]);

export type FolderShareResponse = AccessChangePreview | Share;
export type MoveFolderResponse = AccessChangePreview | Folder;
export type MoveArtifactFolderResponse = AccessChangePreview | ArtifactSummary;
export type MergeFolderResponse = AccessChangePreview | MergeFolderResult;

export const isAccessChangePreview = (v: unknown): v is AccessChangePreview =>
  typeof v === "object" && v !== null && "preview" in v && v.preview === true;

export const fk = {
  all: ["folders"] as const,
  top: (spaceId?: string) => ["folders", "top", spaceId ?? ""] as const,
  detail: (id: string) => ["folders", "detail", id] as const,
  childrenAll: ["folders", "children"] as const,
  children: (id: string) => ["folders", "children", id] as const,
  shares: (id: string) => ["folders", "shares", id] as const,
  inheritedShares: (id: string) =>
    ["folders", "shares", id, "inherited"] as const,
  artifactInheritedSharesAll: ["artifact-inherited-shares"] as const,
  artifactInheritedShares: (id: string) =>
    ["artifact-inherited-shares", id] as const,
  suggest: (spaceId: string | undefined, title: string | undefined) =>
    ["folders", "suggest", spaceId ?? "", title ?? ""] as const,
};

const withQuery = (
  path: string,
  q: Record<string, string | number | undefined>,
) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q))
    if (v !== undefined) p.set(k, String(v));
  const s = p.toString();
  return s ? `${path}?${s}` : path;
};

/**
 * Cancels in-flight and retry-scheduled folder queries when the global
 * `folders.enabled` feature flag transitions `true -> false`, and guards
 * `retry` + `queryFn` strictly on `foldersEnabled` so per-component disablement
 * (e.g. collapsing a sidebar folder) never cancels or breaks an active observer
 * sharing the same query key (such as an open `FolderView`).
 */
function useFolderQueryGate() {
  const qc = useQueryClient();
  // No folder request until /me says on, and none on 401/error: the flag's
  // compiled default is on (GA), so useFlag's pre-/me fallback would fire
  // folder calls on a kill-switched install before /me lands.
  const foldersEnabled = useFlagState("folders.enabled") === true;
  const foldersEnabledRef = useRef(foldersEnabled);
  foldersEnabledRef.current = foldersEnabled;
  const prevFoldersEnabledRef = useRef(foldersEnabled);

  useEffect(() => {
    const wasEnabled = prevFoldersEnabledRef.current;
    prevFoldersEnabledRef.current = foldersEnabled;
    if (wasEnabled && !foldersEnabled) {
      void qc.cancelQueries({ queryKey: fk.all });
      void qc.cancelQueries({ queryKey: fk.artifactInheritedSharesAll });
    }
  }, [foldersEnabled, qc]);

  const retry = (failureCount: number, error: Error): boolean => {
    if (!foldersEnabledRef.current) return false;
    const def = qc.getDefaultOptions().queries?.retry;
    if (def === false) return false;
    if (def === true) return true;
    if (typeof def === "number") return failureCount < def;
    if (typeof def === "function") return Boolean(def(failureCount, error));
    return shouldRetry(failureCount, error);
  };

  const guard = <T>(fn: () => Promise<T>): Promise<T> => {
    if (!foldersEnabledRef.current) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    return fn();
  };

  return { foldersEnabled, retry, guard };
}

/** Top-level folders in a space (default: caller's personal My Artifacts). Strictly gated by folders.enabled. */
export function useTopFolders(
  spaceId?: string,
  opts: { enabled?: boolean; limit?: number } = {},
) {
  const { foldersEnabled, retry, guard } = useFolderQueryGate();
  const enabled = foldersEnabled && (opts.enabled ?? true);
  const queryKey = fk.top(spaceId);
  return useInfiniteQuery({
    enabled,
    retry,
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      guard(() =>
        api.get(
          withQuery(R.folders, {
            spaceId,
            cursor: pageParam,
            limit: opts.limit ?? 100,
          }),
          FolderPageSchema,
          signal,
        ),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Single folder detail including caller access level and visible breadcrumb. */
export function useFolder(
  id: string | undefined,
  opts: { enabled?: boolean } = {},
) {
  const { foldersEnabled, retry, guard } = useFolderQueryGate();
  const enabled = foldersEnabled && Boolean(id) && (opts.enabled ?? true);
  const queryKey = fk.detail(id ?? "");
  return useQuery({
    enabled,
    retry,
    queryKey,
    queryFn: ({ signal }) =>
      guard(() => api.get(R.folder(id as string), FolderDetailSchema, signal)),
  });
}

/** Direct children of a folder (subfolders then pages). */
export function useFolderChildren(
  id: string | undefined,
  opts: { enabled?: boolean; limit?: number } = {},
) {
  const { foldersEnabled, retry, guard } = useFolderQueryGate();
  const enabled = foldersEnabled && Boolean(id) && (opts.enabled ?? true);
  const queryKey = fk.children(id ?? "");
  return useInfiniteQuery({
    enabled,
    retry,
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      guard(() =>
        api.get(
          withQuery(R.folderChildren(id as string), {
            cursor: pageParam,
            limit: opts.limit ?? 100,
          }),
          FolderChildrenSchema,
          signal,
        ),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Direct shares on a folder. */
export function useFolderShares(
  id: string | undefined,
  opts: { enabled?: boolean } = {},
) {
  const { foldersEnabled, retry, guard } = useFolderQueryGate();
  const enabled = foldersEnabled && Boolean(id) && (opts.enabled ?? true);
  const queryKey = fk.shares(id ?? "");
  return useQuery({
    enabled,
    retry,
    queryKey,
    queryFn: ({ signal }) =>
      guard(() =>
        api.get(R.folderShares(id as string), z.array(ShareSchema), signal),
      ),
  });
}

/** Inherited shares on a folder (?inherited=1), cursor-paginated. */
export function useFolderInheritedShares(
  id: string | undefined,
  opts: { enabled?: boolean } = {},
) {
  const { foldersEnabled, retry, guard } = useFolderQueryGate();
  const enabled = foldersEnabled && Boolean(id) && (opts.enabled ?? true);
  const queryKey = fk.inheritedShares(id ?? "");
  return useInfiniteQuery({
    enabled,
    retry,
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      guard(() =>
        api.get(
          withQuery(R.folderShares(id as string), {
            inherited: 1,
            cursor: pageParam,
          }),
          InheritedSharesSchema,
          signal,
        ),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Inherited shares on a page (?inherited=1), cursor-paginated. Only fetches when folders.enabled is on. */
export function useArtifactInheritedShares(artifactId: string, enabled = true) {
  const { foldersEnabled, retry, guard } = useFolderQueryGate();
  const on = foldersEnabled && enabled;
  const queryKey = fk.artifactInheritedShares(artifactId);
  return useInfiniteQuery({
    enabled: on,
    retry,
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      guard(() =>
        api.get(
          withQuery(R.shares(artifactId), {
            inherited: 1,
            cursor: pageParam,
          }),
          InheritedSharesSchema,
          signal,
        ),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Create a folder (top-level or nested). */
export function useCreateFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: MakeFolderInput) =>
      api.send("POST", R.folders, input, FolderSchema),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: fk.all });
    },
  });
}

/** Rename a folder. */
export function useRenameFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      api.send("PATCH", R.folder(id), { name }, FolderSchema),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: fk.all });
    },
  });
}

/** Move a folder (and its live contents) to trash. */
export function useTrashFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.send("POST", R.trashFolder(id), undefined, TrashFolderResultSchema),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: fk.all });
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: ["trash"] });
    },
  });
}

/** Restore a trashed folder (and what its trashing took). */
export function useRestoreFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.send("POST", R.restoreFolder(id), undefined, FolderSchema),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: fk.all });
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: ["trash"] });
    },
  });
}

/** Add or update a direct folder share (returns AccessChangePreview on widening without confirmToken, or Share). */
export function usePutFolderShare(folderId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: FolderShareInput) =>
      api.send(
        "PUT",
        R.folderShares(folderId),
        input,
        FolderShareResponseSchema,
      ),
    onSuccess: (res) => {
      if (!isAccessChangePreview(res)) {
        void qc.invalidateQueries({ queryKey: fk.shares(folderId) });
        void qc.invalidateQueries({ queryKey: fk.all });
        void qc.invalidateQueries({ queryKey: ["artifacts"] });
        void qc.invalidateQueries({ queryKey: fk.artifactInheritedSharesAll });
      }
    },
  });
}

/** Remove a direct folder share. */
export function useDeleteFolderShare(folderId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (email: string) =>
      api.send("DELETE", R.folderShare(folderId, email), undefined),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: fk.shares(folderId) });
      void qc.invalidateQueries({ queryKey: fk.all });
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: fk.artifactInheritedSharesAll });
    },
  });
}

/** Move a folder within its space (preview without confirmToken, commit with confirmToken). */
export function useMoveFolder(folderId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: MoveFolderInput) =>
      api.send("POST", R.moveFolder(folderId), input, MoveFolderResponseSchema),
    onSuccess: (res) => {
      if (!isAccessChangePreview(res)) {
        void qc.invalidateQueries({ queryKey: fk.all });
        void qc.invalidateQueries({ queryKey: ["artifacts"] });
        void qc.invalidateQueries({ queryKey: fk.artifactInheritedSharesAll });
      }
    },
  });
}

/** Send a single move-artifact-folder request (preview without confirmToken, commit with confirmToken). */
export function moveArtifactFolderRequest(
  artifactId: string,
  input: MoveArtifactFolderInput,
): Promise<MoveArtifactFolderResponse> {
  return api.send(
    "POST",
    R.moveArtifactFolder(artifactId),
    input,
    MoveArtifactFolderResponseSchema,
  );
}

/** Whether an access-change preview requires explicit user confirmation before committing. */
export const requiresAccessChangeConfirm = (p: AccessChangePreview): boolean =>
  hasAccessChanges(p) || Boolean(p.overBound);

export type FileCreatedArtifactResult =
  | { status: "filed"; artifact: ArtifactSummary }
  | { status: "needs_confirm"; preview: AccessChangePreview };

/**
 * File a newly created artifact into a folder via the 2-step folder-move
 * endpoint. Used for creation endpoints (such as POST /api/v1/design) that do
 * not accept `folderId` directly.
 *
 * Security invariant: NEVER auto-submit `confirmToken` when the preview reports
 * any access change (`hasAccessChanges` or `overBound`). Only zero-change
 * previews (whose `confirmToken` is atomically bound by the server to an empty
 * `confirm_effects` set and rejected with `409 preview_stale` on any concurrent
 * share) commit automatically; shared-folder access changes return
 * `needs_confirm` so the UI shows `AccessPreviewBox` and gets explicit user
 * confirmation.
 */
export async function fileCreatedArtifactInFolder(
  artifactId: string,
  folderId: string,
): Promise<FileCreatedArtifactResult> {
  const first = await moveArtifactFolderRequest(artifactId, { folderId });
  if (!isAccessChangePreview(first)) {
    return { status: "filed", artifact: first };
  }
  if (requiresAccessChangeConfirm(first)) {
    return { status: "needs_confirm", preview: first };
  }
  if (!first.confirmToken) {
    throw new Error("Couldn't confirm filing this artifact into the folder.");
  }
  const committed = await moveArtifactFolderRequest(artifactId, {
    folderId,
    confirmToken: first.confirmToken,
  });
  if (isAccessChangePreview(committed)) {
    if (requiresAccessChangeConfirm(committed)) {
      return { status: "needs_confirm", preview: committed };
    }
    throw new Error("Folder access changed while filing this artifact.");
  }
  return { status: "filed", artifact: committed };
}

/** Move a page into or out of a folder within its space (preview without confirmToken, commit with confirmToken). */
export function useMoveArtifactFolder(artifactId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: MoveArtifactFolderInput) =>
      moveArtifactFolderRequest(artifactId, input),
    onSuccess: (res) => {
      if (!isAccessChangePreview(res)) {
        void qc.invalidateQueries({ queryKey: fk.all });
        void qc.invalidateQueries({ queryKey: ["artifacts"] });
        void qc.invalidateQueries({ queryKey: qk.artifact(artifactId) });
        void qc.invalidateQueries({ queryKey: fk.artifactInheritedSharesAll });
      }
    },
  });
}

/** Smart non-sealed folder suggestions for filing an artifact. Strictly gated by folders.enabled. */
export function useSuggestFolder(
  input: SuggestFolderInput,
  opts: { enabled?: boolean } = {},
) {
  const { foldersEnabled, retry, guard } = useFolderQueryGate();
  const enabled = foldersEnabled && (opts.enabled ?? true);
  return useQuery({
    enabled,
    retry,
    queryKey: fk.suggest(input.spaceId, input.title),
    queryFn: ({ signal }) =>
      guard(() =>
        api.send(
          "POST",
          R.suggestFolder,
          input,
          SuggestFolderResultSchema,
          signal,
        ),
      ),
  });
}

/** Merge a normal folder into another normal folder in the same space (preview without confirmToken, commit with confirmToken). */
export function useMergeFolder(sourceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: MergeFolderInput) =>
      api.send(
        "POST",
        R.mergeFolder(sourceId),
        input,
        MergeFolderResponseSchema,
      ),
    onSuccess: (res) => {
      if (!isAccessChangePreview(res)) {
        void qc.invalidateQueries({ queryKey: fk.all });
        void qc.invalidateQueries({ queryKey: ["artifacts"] });
        void qc.invalidateQueries({ queryKey: ["trash"] });
        void qc.invalidateQueries({ queryKey: fk.artifactInheritedSharesAll });
      }
    },
  });
}

/** Undo a recent folder merge using its bounded signed undoToken. */
export function useUndoMergeFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UndoMergeFolderInput) =>
      api.send("POST", R.undoMergeFolder, input, UndoMergeFolderResultSchema),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: fk.all });
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: ["trash"] });
      void qc.invalidateQueries({ queryKey: fk.artifactInheritedSharesAll });
    },
  });
}
