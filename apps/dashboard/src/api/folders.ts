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
  type MoveArtifactFolderInput,
  type MoveFolderInput,
  PageSchema,
  R,
  type Share,
  ShareSchema,
} from "@oa/shared";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { z } from "zod";
import { api } from "./client";
import { qk } from "./queries";
import { shouldRetry } from "./queryClient";
import { useFlag } from "./useFlag";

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

export type FolderShareResponse = AccessChangePreview | Share;
export type MoveFolderResponse = AccessChangePreview | Folder;
export type MoveArtifactFolderResponse = AccessChangePreview | ArtifactSummary;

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
 * Cancels in-flight and retry-scheduled folder queries whenever `folders.enabled`
 * flips off (or `enabled` flips false), and guards `retry` + `queryFn` so zero
 * `/api/v1/folders` or inherited-share fetches happen after disablement.
 */
function useFolderQueryGate(enabled: boolean, queryKey: readonly unknown[]) {
  const qc = useQueryClient();
  const foldersEnabled = useFlag("folders.enabled");
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const keyRef = useRef(queryKey);
  keyRef.current = queryKey;

  useEffect(() => {
    if (!foldersEnabled) {
      void qc.cancelQueries({ queryKey: fk.all });
      void qc.cancelQueries({ queryKey: fk.artifactInheritedSharesAll });
    } else if (!enabled) {
      void qc.cancelQueries({ queryKey: keyRef.current });
    }
  }, [enabled, foldersEnabled, qc]);

  const retry = (failureCount: number, error: Error): boolean => {
    if (!enabledRef.current) return false;
    const def = qc.getDefaultOptions().queries?.retry;
    if (def === false) return false;
    if (def === true) return true;
    if (typeof def === "number") return failureCount < def;
    if (typeof def === "function") return Boolean(def(failureCount, error));
    return shouldRetry(failureCount, error);
  };

  const guard = <T>(fn: () => Promise<T>): Promise<T> => {
    if (!enabledRef.current) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    return fn();
  };

  return { retry, guard };
}

/** Top-level folders in a space (default: caller's personal My Artifacts). Strictly gated by folders.enabled. */
export function useTopFolders(
  spaceId?: string,
  opts: { enabled?: boolean; limit?: number } = {},
) {
  const enabled = useFlag("folders.enabled") && (opts.enabled ?? true);
  const queryKey = fk.top(spaceId);
  const { retry, guard } = useFolderQueryGate(enabled, queryKey);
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
  const enabled =
    useFlag("folders.enabled") && Boolean(id) && (opts.enabled ?? true);
  const queryKey = fk.detail(id ?? "");
  const { retry, guard } = useFolderQueryGate(enabled, queryKey);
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
  const enabled =
    useFlag("folders.enabled") && Boolean(id) && (opts.enabled ?? true);
  const queryKey = fk.children(id ?? "");
  const { retry, guard } = useFolderQueryGate(enabled, queryKey);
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
  const enabled =
    useFlag("folders.enabled") && Boolean(id) && (opts.enabled ?? true);
  const queryKey = fk.shares(id ?? "");
  const { retry, guard } = useFolderQueryGate(enabled, queryKey);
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
  const enabled =
    useFlag("folders.enabled") && Boolean(id) && (opts.enabled ?? true);
  const queryKey = fk.inheritedShares(id ?? "");
  const { retry, guard } = useFolderQueryGate(enabled, queryKey);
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
  const on = useFlag("folders.enabled") && enabled;
  const queryKey = fk.artifactInheritedShares(artifactId);
  const { retry, guard } = useFolderQueryGate(on, queryKey);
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

/** Move a page into or out of a folder within its space (preview without confirmToken, commit with confirmToken). */
export function useMoveArtifactFolder(artifactId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: MoveArtifactFolderInput) =>
      api.send(
        "POST",
        R.moveArtifactFolder(artifactId),
        input,
        MoveArtifactFolderResponseSchema,
      ),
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
