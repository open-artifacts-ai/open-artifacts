import {
  type AccessChangePreview,
  AccessChangePreviewSchema,
  type ArtifactSummary,
  ArtifactSummarySchema,
  type AudienceFilter,
  type Folder,
  type FolderChildren,
  FolderChildrenSchema,
  type FolderDetail,
  FolderDetailSchema,
  FolderSchema,
  type FolderShareInput,
  type Format,
  InheritedSharesSchema,
  type ListSort,
  type MakeFolderInput,
  type MergeFolderInput,
  type MergeFolderResult,
  MergeFolderResultSchema,
  type MoveArtifactFolderInput,
  type MoveFolderInput,
  type Page,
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
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { z } from "zod";
import { hasAccessChanges } from "../folders/accessSummary";
import { api } from "./client";
import { mapMatching, mapPages, useOptimisticMutation } from "./optimistic";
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
  /** #4329: all subfolders of a folder (every page), for the upload Folder picker. */
  pickerChildren: (id: string) => ["folders", "picker", id] as const,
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

/** #4382: folder children filter/sort params matching Library operator parity. */
export type FolderChildrenOpts = {
  enabled?: boolean;
  limit?: number;
  format?: Format;
  audience?: AudienceFilter;
  agent?: string;
  sort?: ListSort;
  asks?: "for_me";
};

/** Direct children of a folder (subfolders then pages). */
export function useFolderChildren(
  id: string | undefined,
  opts: FolderChildrenOpts = {},
) {
  const { foldersEnabled, retry, guard } = useFolderQueryGate();
  const enabled = foldersEnabled && Boolean(id) && (opts.enabled ?? true);
  // #4382: filters, sort and asks each partition the cache under the children prefix.
  const hasFilter = Boolean(
    opts.format || opts.audience || opts.agent || opts.sort || opts.asks,
  );
  const filterKey = [
    opts.format ?? "",
    opts.audience ?? "",
    opts.agent ?? "",
    opts.sort ?? "",
    opts.asks ?? "",
  ].join("|");
  const queryKey = hasFilter
    ? [...fk.children(id ?? ""), filterKey]
    : fk.children(id ?? "");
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
            format: opts.format,
            audience: opts.audience,
            agent: opts.agent,
            sort: opts.sort,
            asks: opts.asks,
          }),
          FolderChildrenSchema,
          signal,
        ),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** One row of the upload dialog's Folder picker (#4329). */
export type FolderPickerOption = {
  id: string;
  name: string;
  /** 0 for a top-level folder. */
  indent: number;
  /** "Parent / Child" names from the top, for the row's tooltip. */
  path: string;
};

/** Folders the picker expands; past this, deeper folders are not listed. */
export const FOLDER_PICKER_MAX = 200;

/** Children per request when listing a folder's subfolders. */
const PICKER_CHILDREN_PAGE = 100;

/**
 * #4329: every non-sealed folder of a space, depth first (each folder followed
 * by its subfolders, by name), for the upload dialog's Folder picker. Built
 * from the top-level list and each folder's children, as they arrive; a sealed
 * Memory folder takes no uploads, so it and what is under it are left out.
 * `pending` is the top-level list's state: children fill in after it.
 */
export function useFolderPickerOptions(
  spaceId: string | undefined,
  opts: { enabled?: boolean } = {},
) {
  const qc = useQueryClient();
  const { foldersEnabled, retry, guard } = useFolderQueryGate();
  const enabled = foldersEnabled && (opts.enabled ?? true);
  const topQ = useTopFolders(spaceId, { enabled });
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = topQ;
  useEffect(() => {
    if (enabled && hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [enabled, hasNextPage, isFetchingNextPage, fetchNextPage]);

  const live = (list: Folder[]) => list.filter((f) => f.kind !== "sealed");
  const top = live(topQ.data?.pages.flatMap((p) => p.items) ?? []);
  // Breadth first, so the cap cuts the deepest folders, not whole branches.
  // Each answer re-renders this hook, which then queues the next level.
  const kidsOf = new Map<string, Folder[]>();
  const expand: string[] = [];
  const queue = top.map((f) => f.id);
  // A folder reached twice (a duplicate across pages) is expanded once.
  const queued = new Set(queue);
  while (queue.length > 0 && expand.length < FOLDER_PICKER_MAX) {
    const id = queue.shift() as string;
    expand.push(id);
    const kids = qc.getQueryData<Folder[]>(fk.pickerChildren(id));
    if (!kids) continue;
    kidsOf.set(id, live(kids));
    for (const k of live(kids)) {
      if (queued.has(k.id)) continue;
      queued.add(k.id);
      queue.push(k.id);
    }
  }
  const branches = useQueries({
    queries: expand.map((id) => ({
      enabled,
      retry,
      queryKey: fk.pickerChildren(id),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        guard(async () => {
          // Children come folders first, then pages. A page that is not
          // all folders means the folders ran out: never page through the
          // artifacts that follow.
          const all: Folder[] = [];
          let cursor: string | undefined;
          for (;;) {
            const page = await api.get(
              withQuery(R.folderChildren(id), {
                cursor,
                limit: PICKER_CHILDREN_PAGE,
              }),
              FolderChildrenSchema,
              signal,
            );
            all.push(...page.folders);
            const moreFolders =
              page.folders.length === PICKER_CHILDREN_PAGE &&
              page.items.length === 0;
            cursor = page.nextCursor ?? undefined;
            if (!cursor || !moreFolders) return all;
          }
        }),
    })),
  });

  const options: FolderPickerOption[] = [];
  const seen = new Set<string>();
  const walk = (list: Folder[], indent: number, parent: string) => {
    for (const f of list) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      const path = parent ? `${parent} / ${f.name}` : f.name;
      options.push({ id: f.id, name: f.name, indent, path });
      walk(kidsOf.get(f.id) ?? [], indent + 1, path);
    }
  };
  walk(top, 0, "");

  return {
    options,
    pending: enabled && topQ.isPending,
    isError: topQ.isError,
    // Preserve the existing picker contract. Project links need to distinguish
    // a failed branch from a successfully loaded empty collection.
    incomplete: branches.some((q) => !q.data && q.isError),
    retryMissing: () => {
      if (topQ.isError) void topQ.refetch();
      for (const q of branches) if (!q.data && q.isError) void q.refetch();
    },
  };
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
  return useOptimisticMutation({
    scope: "folder-names",
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      api.send("PATCH", R.folder(id), { name }, FolderSchema),
    edit: (edit, { id, name }) => {
      const matches = (item: { id: string }) => item.id === id;
      const rename = (rows: Folder[], result?: Folder) =>
        mapMatching(rows, matches, (row) => ({
          ...row,
          ...(result ?? { name }),
        }));
      edit<FolderDetail>(
        ["folders", "detail"],
        (folder, result) => {
          const breadcrumb = mapMatching(folder.breadcrumb, matches, (row) => ({
            ...row,
            name: result?.name ?? name,
          }));
          if (!matches(folder) && breadcrumb === folder.breadcrumb)
            return folder;
          return {
            ...folder,
            ...(matches(folder) && (result ?? { name })),
            breadcrumb,
          };
        },
        true,
      );
      edit<{ pages: Page<Folder>[] } | Page<Folder>>(
        ["folders", "top"],
        (data, result) =>
          mapPages<Page<Folder>>(data, (page) => {
            const items = rename(page.items, result);
            return items === page.items ? page : { ...page, items };
          }),
        true,
      );
      edit<{ pages: FolderChildren[] } | FolderChildren>(
        fk.childrenAll,
        (data, result) =>
          mapPages<FolderChildren>(data, (page) => {
            const folders = rename(page.folders, result);
            return folders === page.folders ? page : { ...page, folders };
          }),
        true,
      );
      edit<Folder[]>(["folders", "picker"], rename, true);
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
  return useOptimisticMutation({
    scope: `folder-shares:${folderId}`,
    mutationFn: (email: string) =>
      api.send("DELETE", R.folderShare(folderId, email), undefined),
    edit: (edit, email) =>
      edit<Share[]>(fk.shares(folderId), (rows) =>
        rows.filter((s) => s.email !== email),
      ),
    onSuccess: () => {
      // Only direct shares are known locally. The server computes inherited access.
      void qc.invalidateQueries({
        queryKey: fk.all,
        predicate: (q) =>
          q.queryKey[1] !== "shares" || q.queryKey[3] === "inherited",
      });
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
