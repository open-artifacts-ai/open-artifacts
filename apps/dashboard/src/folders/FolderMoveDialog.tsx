import {
  type AccessChangePreview,
  AccessChangePreviewSchema,
  ArtifactSummarySchema,
  type Folder,
  R,
} from "@oa/shared";
import { Button, Input, Skeleton } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  Folder as FolderIcon,
  FolderPlus,
  Sparkles,
} from "lucide-react";
import { useState } from "react";
import { z } from "zod";
import { ApiClientError, api } from "../api/client";
import {
  fk,
  isAccessChangePreview,
  useCreateFolder,
  useFolderChildren,
  useMoveArtifactFolder,
  useMoveFolder,
  useSuggestFolder,
  useTopFolders,
} from "../api/folders";
import { qk } from "../api/queries";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import {
  AccessPreviewBox,
  folderPreviewError,
  MultiAccessPreviewBox,
  type PageAccessPreviewEntry,
} from "./accessSummary";

const MoveArtifactFolderResponseSchema = z.union([
  AccessChangePreviewSchema,
  ArtifactSummarySchema,
]);

type Target =
  | {
      kind: "folder";
      id: string;
      name: string;
      spaceId?: string;
      spaceLabel: string;
      currentParentId: string | null;
    }
  | {
      kind: "artifact";
      id: string;
      name: string;
      spaceId?: string;
      spaceLabel: string;
      currentFolderId?: string | null;
    }
  | {
      kind: "artifacts";
      items: Array<{
        id: string;
        name: string;
        currentFolderId?: string | null;
      }>;
      spaceId?: string;
      spaceLabel: string;
    };

type Crumb = { id: string | null; name: string; sealed?: boolean };

/**
 * Drive-style one-level-at-a-time Move dialog (Gap 2: `levels`).
 * Same-space only in Slice 1: navigates top-level folders -> subfolders one level at a time,
 * runs access-change preview (confirmToken omitted), then confirms with confirmToken.
 */
export function FolderMoveDialog({
  target,
  onClose,
  onMoved,
}: {
  target: Target;
  onClose: () => void;
  onMoved?: (destFolderId: string | null, movedIds?: string[]) => void;
}) {
  const qc = useQueryClient();
  const [trail, setTrail] = useState<Crumb[]>([
    { id: null, name: target.spaceLabel },
  ]);
  const current = trail[trail.length - 1] ?? {
    id: null,
    name: target.spaceLabel,
  };
  const [preview, setPreview] = useState<{
    destId: string | null;
    destName: string;
    data?: AccessChangePreview;
    batchEntries?: PageAccessPreviewEntry[];
    alreadyMovedIds?: string[];
  } | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [error, setError] = useState<{
    stale: boolean;
    message: string;
  } | null>(null);
  const [creatingNew, setCreatingNew] = useState(false);
  const [newName, setNewName] = useState("");

  const topQ = useTopFolders(target.spaceId, { enabled: current.id === null });
  const kidsQ = useFolderChildren(current.id ?? undefined, {
    enabled: current.id !== null,
  });
  const suggestTitle =
    target.kind === "artifact"
      ? target.name
      : target.kind === "artifacts"
        ? target.items[0]?.name
        : undefined;
  const suggestQ = useSuggestFolder(
    { title: suggestTitle, spaceId: target.spaceId, limit: 3 },
    { enabled: target.kind === "artifact" },
  );
  const createFolder = useCreateFolder();
  const currentArtifactFolderId =
    target.kind === "artifact" ? target.currentFolderId : undefined;
  const suggestions = (suggestQ.data?.suggestions ?? []).filter(
    (s) => s.folder.id !== currentArtifactFolderId,
  );
  const suggestedNewName = suggestQ.data?.suggestedNewName ?? null;

  const moveFolder = useMoveFolder(target.kind === "folder" ? target.id : "");
  const moveArtifact = useMoveArtifactFolder(
    target.kind === "artifact" ? target.id : "",
  );
  const busy =
    batchBusy ||
    moveFolder.isPending ||
    moveArtifact.isPending ||
    createFolder.isPending;

  const startCreateNew = () => {
    setError(null);
    setNewName(suggestedNewName ?? "");
    setCreatingNew(true);
  };

  const submitCreateNew = async () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    setError(null);
    try {
      const created = await createFolder.mutateAsync({
        name: trimmed,
        ...(current.id ? { parentId: current.id } : {}),
        ...(current.id === null && target.spaceId
          ? { spaceId: target.spaceId }
          : {}),
      });
      setCreatingNew(false);
      setNewName("");
      setTrail((t) => [
        ...t,
        { id: created.id, name: created.name, sealed: false },
      ]);
    } catch (err) {
      const info = folderPreviewError(err);
      setError({ stale: false, message: info.message });
    }
  };

  const loading = current.id === null ? topQ.isPending : kidsQ.isPending;
  const listError = current.id === null ? topQ.isError : kidsQ.isError;
  const hasMore = current.id === null ? topQ.hasNextPage : kidsQ.hasNextPage;
  const fetchingMore =
    current.id === null ? topQ.isFetchingNextPage : kidsQ.isFetchingNextPage;
  const fetchMore = () =>
    void (current.id === null ? topQ.fetchNextPage() : kidsQ.fetchNextPage());
  const rawFolders: Folder[] =
    current.id === null
      ? (topQ.data?.pages.flatMap((p) => p.items) ?? [])
      : (kidsQ.data?.pages.flatMap((p) => p.folders) ?? []);
  // Never offer moving a folder into itself.
  const folders =
    target.kind === "folder"
      ? rawFolders.filter((f) => f.id !== target.id)
      : rawFolders;

  const sameAsCurrent =
    target.kind === "folder"
      ? current.id === target.currentParentId
      : target.kind === "artifacts"
        ? target.items.every(
            (it) =>
              it.currentFolderId !== undefined &&
              current.id === it.currentFolderId,
          )
        : target.currentFolderId !== undefined &&
          current.id === target.currentFolderId;

  const targetDisplayName =
    target.kind === "artifacts"
      ? `${target.items.length} ${target.items.length === 1 ? "page" : "pages"}`
      : target.name;

  const openSubfolder = (f: Folder) => {
    if (f.kind === "sealed") return;
    setPreview(null);
    setError(null);
    setTrail((t) => [...t, { id: f.id, name: f.name, sealed: false }]);
  };

  const goToCrumb = (index: number) => {
    setPreview(null);
    setError(null);
    setTrail((t) => t.slice(0, index + 1));
  };

  const runPreview = async (destId: string | null, destName: string) => {
    setError(null);
    try {
      if (target.kind === "artifacts") {
        setBatchBusy(true);
        const batchEntries: PageAccessPreviewEntry[] = [];
        const alreadyMovedIds: string[] = [];
        for (const it of target.items) {
          const res = await api.send(
            "POST",
            R.moveArtifactFolder(it.id),
            { folderId: destId },
            MoveArtifactFolderResponseSchema,
          );
          if (isAccessChangePreview(res)) {
            batchEntries.push({ id: it.id, title: it.name, preview: res });
          } else {
            alreadyMovedIds.push(it.id);
          }
        }
        if (batchEntries.length > 0) {
          setPreview({
            destId,
            destName,
            batchEntries,
            alreadyMovedIds,
          });
        } else {
          for (const id of alreadyMovedIds) {
            void qc.invalidateQueries({ queryKey: qk.artifact(id) });
          }
          void qc.invalidateQueries({ queryKey: fk.all });
          void qc.invalidateQueries({ queryKey: ["artifacts"] });
          void qc.invalidateQueries({
            queryKey: fk.artifactInheritedSharesAll,
          });
          toast({ title: `Moved to ${destName}.`, tone: "success" });
          onMoved?.(destId, alreadyMovedIds);
          onClose();
        }
        return;
      }
      const res =
        target.kind === "folder"
          ? await moveFolder.mutateAsync({ parentId: destId })
          : await moveArtifact.mutateAsync({ folderId: destId });
      if (isAccessChangePreview(res)) {
        setPreview({ destId, destName, data: res });
      } else {
        toast({ title: `Moved to ${destName}.`, tone: "success" });
        onMoved?.(destId, [target.id]);
        onClose();
      }
    } catch (err) {
      const info = folderPreviewError(err);
      setError({ stale: info.stale, message: info.message });
    } finally {
      setBatchBusy(false);
    }
  };

  const runConfirm = async () => {
    if (!preview) return;
    setError(null);
    try {
      if (target.kind === "artifacts") {
        const batchEntries = preview.batchEntries ?? [];
        const alreadyMovedIds = preview.alreadyMovedIds ?? [];
        const committable: Array<{
          entry: PageAccessPreviewEntry;
          confirmToken: string;
        }> = [];
        const failed: Array<{ entry: PageAccessPreviewEntry; error: unknown }> =
          [];
        for (const entry of batchEntries) {
          if (entry.preview.confirmToken) {
            committable.push({
              entry,
              confirmToken: entry.preview.confirmToken,
            });
          } else {
            failed.push({
              entry,
              error: new ApiClientError(
                "preview_stale",
                "Access changed since this preview was generated. Refresh the preview to continue.",
                409,
              ),
            });
          }
        }
        if (committable.length === 0 && alreadyMovedIds.length === 0) {
          throw (
            failed[0]?.error ??
            new ApiClientError(
              "preview_stale",
              "Access changed since this preview was generated. Refresh the preview to continue.",
              409,
            )
          );
        }
        setBatchBusy(true);
        const settled = await Promise.allSettled(
          committable.map(async ({ entry, confirmToken }) => {
            const res = await api.send(
              "POST",
              R.moveArtifactFolder(entry.id),
              { folderId: preview.destId, confirmToken },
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
        const succeeded: PageAccessPreviewEntry[] = [];
        settled.forEach((outcome, idx) => {
          const item = committable[idx]?.entry;
          if (!item) return;
          if (outcome.status === "fulfilled") {
            succeeded.push(outcome.value);
          } else {
            failed.push({ entry: item, error: outcome.reason });
          }
        });
        for (const entry of batchEntries) {
          void qc.invalidateQueries({ queryKey: qk.artifact(entry.id) });
        }
        for (const id of alreadyMovedIds) {
          void qc.invalidateQueries({ queryKey: qk.artifact(id) });
        }
        void qc.invalidateQueries({ queryKey: fk.all });
        void qc.invalidateQueries({ queryKey: ["artifacts"] });
        void qc.invalidateQueries({ queryKey: fk.artifactInheritedSharesAll });
        const allMovedIds = [...alreadyMovedIds, ...succeeded.map((s) => s.id)];
        if (allMovedIds.length === 0) {
          throw failed[0]?.error ?? new Error("Couldn't move pages.");
        }
        const totalCount = alreadyMovedIds.length + batchEntries.length;
        if (failed.length > 0) {
          const reason = folderPreviewError(failed[0]?.error).message;
          toast({
            title: `Moved ${allMovedIds.length} of ${totalCount} pages; ${failed.length} failed.`,
            description: reason,
            tone: "warning",
          });
        } else {
          toast({
            title: `Moved ${targetDisplayName} to ${preview.destName}.`,
            tone: "success",
          });
        }
        onMoved?.(preview.destId, allMovedIds);
        onClose();
        return;
      }
      if (!preview.data?.confirmToken) return;
      const res =
        target.kind === "folder"
          ? await moveFolder.mutateAsync({
              parentId: preview.destId,
              confirmToken: preview.data.confirmToken,
            })
          : await moveArtifact.mutateAsync({
              folderId: preview.destId,
              confirmToken: preview.data.confirmToken,
            });
      if (isAccessChangePreview(res)) {
        setPreview({ ...preview, data: res });
        return;
      }
      toast({ title: `Moved to ${preview.destName}.`, tone: "success" });
      onMoved?.(preview.destId, [target.id]);
      onClose();
    } catch (err) {
      const info = folderPreviewError(err);
      setError({ stale: info.stale, message: info.message });
    } finally {
      setBatchBusy(false);
    }
  };

  return (
    <Modal
      onClose={onClose}
      title={
        target.kind === "artifacts"
          ? `Move ${targetDisplayName}`
          : `Move "${target.name}"`
      }
      description={`Choose a destination in ${target.spaceLabel}.`}
      sheetOnPhone
      stickyFooter
      footer={
        preview ? (
          <>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setPreview(null);
                setError(null);
              }}
            >
              Back
            </Button>
            {error?.stale ? (
              <Button
                type="button"
                disabled={busy}
                onClick={() =>
                  void runPreview(preview.destId, preview.destName)
                }
              >
                Refresh preview
              </Button>
            ) : (
              <Button
                type="button"
                disabled={
                  busy ||
                  (target.kind === "artifacts"
                    ? !(preview.batchEntries ?? []).some((e) =>
                        Boolean(e.preview.confirmToken),
                      )
                    : !preview.data?.confirmToken)
                }
                aria-busy={busy}
                onClick={() => void runConfirm()}
              >
                {busy ? "Moving…" : "Confirm move"}
              </Button>
            )}
          </>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="button"
              disabled={busy || sameAsCurrent || Boolean(current.sealed)}
              aria-busy={busy}
              onClick={() => void runPreview(current.id, current.name)}
            >
              {busy ? "Checking…" : "Move here"}
            </Button>
          </>
        )
      }
    >
      <div className="grid gap-[var(--oa-space-3)]">
        {preview ? (
          <>
            <p className="m-0 text-[length:var(--oa-text-sm)] text-[var(--oa-text-2)]">
              Moving <strong>{targetDisplayName}</strong> into{" "}
              <strong>{preview.destName}</strong>.
            </p>
            {preview.batchEntries ? (
              <MultiAccessPreviewBox entries={preview.batchEntries} />
            ) : (
              preview.data && <AccessPreviewBox preview={preview.data} />
            )}
          </>
        ) : (
          <>
            {target.kind === "artifact" && suggestions.length > 0 && (
              <div
                data-folder-suggestions=""
                className="grid gap-1.5 rounded-md border border-border bg-[var(--oa-surface-2)] p-2.5"
              >
                <div className="flex items-center gap-1.5 text-[length:var(--oa-text-xs)] font-medium text-muted-foreground">
                  <Sparkles className="size-3.5" aria-hidden="true" />
                  Suggested folders
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {suggestions.map((s) => (
                    <Button
                      key={s.folder.id}
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={busy}
                      title={s.reason}
                      onClick={() =>
                        void runPreview(s.folder.id, s.folder.name)
                      }
                    >
                      <FolderIcon className="size-3" aria-hidden="true" />
                      {s.path}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <nav
                aria-label="Destination path"
                className="flex min-w-0 flex-wrap items-center gap-1 text-[length:var(--oa-text-sm)]"
              >
                {trail.length > 1 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="mr-1 size-7"
                    aria-label="Go up one folder"
                    onClick={() => goToCrumb(trail.length - 2)}
                  >
                    <ChevronLeft className="size-4" aria-hidden="true" />
                  </Button>
                )}
                {trail.map((c, idx) => {
                  const last = idx === trail.length - 1;
                  return (
                    <span
                      key={c.id ?? "__root"}
                      className="inline-flex items-center gap-1"
                    >
                      {idx > 0 && (
                        <ChevronRight
                          className="size-3.5 text-muted-foreground"
                          aria-hidden="true"
                        />
                      )}
                      {last ? (
                        <span className="font-medium text-foreground">
                          {c.name}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="rounded-sm px-1 py-0.5 text-muted-foreground hover:bg-[var(--oa-surface-2)] hover:text-foreground"
                          onClick={() => goToCrumb(idx)}
                        >
                          {c.name}
                        </button>
                      )}
                    </span>
                  );
                })}
              </nav>
              {(target.kind === "artifact" || target.kind === "artifacts") &&
                !creatingNew && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={busy}
                    onClick={startCreateNew}
                  >
                    <FolderPlus className="size-3.5" aria-hidden="true" />
                    {suggestedNewName
                      ? `New "${suggestedNewName}"`
                      : "New folder"}
                  </Button>
                )}
            </div>

            {creatingNew && (
              <div className="flex items-center gap-2">
                <Input
                  aria-label="New folder name"
                  placeholder="Folder name"
                  value={newName}
                  autoFocus
                  disabled={busy}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void submitCreateNew();
                    } else if (e.key === "Escape") {
                      setCreatingNew(false);
                    }
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || !newName.trim()}
                  onClick={() => void submitCreateNew()}
                >
                  Create
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => setCreatingNew(false)}
                >
                  Cancel
                </Button>
              </div>
            )}

            <div className="min-h-[140px] rounded-md border border-border">
              {loading ? (
                <div className="grid gap-2 p-2">
                  <Skeleton className="h-8" />
                  <Skeleton className="h-8" />
                </div>
              ) : listError ? (
                <p className="p-3 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]">
                  Couldn't load folders here.
                </p>
              ) : folders.length === 0 ? (
                <p className="p-3 text-[length:var(--oa-text-sm)] text-muted-foreground">
                  No subfolders here.
                </p>
              ) : (
                <ul
                  aria-label={`Folders in ${current.name}`}
                  className="m-0 list-none divide-y divide-[var(--oa-divider)] p-0"
                >
                  {folders.map((f) => {
                    const isSealed = f.kind === "sealed";
                    return (
                      <li key={f.id}>
                        <button
                          type="button"
                          disabled={isSealed}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-[length:var(--oa-text-sm)] hover:bg-[var(--oa-surface-2)] disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent"
                          onClick={() => openSubfolder(f)}
                        >
                          <FolderIcon
                            className="size-4 flex-none text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 flex-1 truncate">
                            {f.name}
                          </span>
                          {isSealed ? (
                            <span className="flex-none text-[length:var(--oa-text-xs)] text-muted-foreground">
                              Sealed
                            </span>
                          ) : (
                            <ChevronRight
                              className="size-4 flex-none text-muted-foreground"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {hasMore && (
                <div className="border-t border-border p-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="w-full"
                    disabled={fetchingMore}
                    onClick={fetchMore}
                  >
                    {fetchingMore ? "Loading…" : "Load more folders"}
                  </Button>
                </div>
              )}
            </div>
          </>
        )}

        {error && (
          <p
            role="alert"
            className="m-0 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]"
          >
            {error.message}
          </p>
        )}
      </div>
    </Modal>
  );
}
