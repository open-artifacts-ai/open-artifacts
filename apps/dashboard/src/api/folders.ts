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
import { z } from "zod";
import { api } from "./client";
import { qk } from "./queries";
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

/** Top-level folders in a space (default: caller's personal My Artifacts). Strictly gated by folders.enabled. */
export function useTopFolders(
  spaceId?: string,
  opts: { enabled?: boolean; limit?: number } = {},
) {
  const enabled = useFlag("folders.enabled") && (opts.enabled ?? true);
  return useInfiniteQuery({
    enabled,
    queryKey: fk.top(spaceId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        withQuery(R.folders, {
          spaceId,
          cursor: pageParam,
          limit: opts.limit ?? 100,
        }),
        FolderPageSchema,
        signal,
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
  return useQuery({
    enabled,
    queryKey: fk.detail(id ?? ""),
    queryFn: ({ signal }) =>
      api.get(R.folder(id as string), FolderDetailSchema, signal),
  });
}

/** Direct children of a folder (subfolders then pages). */
export function useFolderChildren(
  id: string | undefined,
  opts: { enabled?: boolean; limit?: number } = {},
) {
  const enabled =
    useFlag("folders.enabled") && Boolean(id) && (opts.enabled ?? true);
  return useInfiniteQuery({
    enabled,
    queryKey: fk.children(id ?? ""),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        withQuery(R.folderChildren(id as string), {
          cursor: pageParam,
          limit: opts.limit ?? 100,
        }),
        FolderChildrenSchema,
        signal,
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
  return useQuery({
    enabled,
    queryKey: fk.shares(id ?? ""),
    queryFn: ({ signal }) =>
      api.get(R.folderShares(id as string), z.array(ShareSchema), signal),
  });
}

/** Inherited shares on a folder (?inherited=1), cursor-paginated. */
export function useFolderInheritedShares(
  id: string | undefined,
  opts: { enabled?: boolean } = {},
) {
  const enabled =
    useFlag("folders.enabled") && Boolean(id) && (opts.enabled ?? true);
  return useInfiniteQuery({
    enabled,
    queryKey: fk.inheritedShares(id ?? ""),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        withQuery(R.folderShares(id as string), {
          inherited: 1,
          cursor: pageParam,
        }),
        InheritedSharesSchema,
        signal,
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Inherited shares on a page (?inherited=1), cursor-paginated. Only fetches when folders.enabled is on. */
export function useArtifactInheritedShares(artifactId: string, enabled = true) {
  const on = useFlag("folders.enabled") && enabled;
  return useInfiniteQuery({
    enabled: on,
    queryKey: fk.artifactInheritedShares(artifactId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        withQuery(R.shares(artifactId), {
          inherited: 1,
          cursor: pageParam,
        }),
        InheritedSharesSchema,
        signal,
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
