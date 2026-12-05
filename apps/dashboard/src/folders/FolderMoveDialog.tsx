import type { AccessChangePreview, Folder } from "@oa/shared";
import { Button, Skeleton } from "@oa/ui/shadcn";
import { ChevronLeft, ChevronRight, Folder as FolderIcon } from "lucide-react";
import { useState } from "react";
import {
  isAccessChangePreview,
  useFolderChildren,
  useMoveArtifactFolder,
  useMoveFolder,
  useTopFolders,
} from "../api/folders";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import { AccessPreviewBox, folderPreviewError } from "./accessSummary";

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
  onMoved?: (destFolderId: string | null) => void;
}) {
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
    data: AccessChangePreview;
  } | null>(null);
  const [error, setError] = useState<{
    stale: boolean;
    message: string;
  } | null>(null);

  const topQ = useTopFolders(target.spaceId, { enabled: current.id === null });
  const kidsQ = useFolderChildren(current.id ?? undefined, {
    enabled: current.id !== null,
  });

  const moveFolder = useMoveFolder(target.kind === "folder" ? target.id : "");
  const moveArtifact = useMoveArtifactFolder(
    target.kind === "artifact" ? target.id : "",
  );
  const busy = moveFolder.isPending || moveArtifact.isPending;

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
      : target.currentFolderId !== undefined &&
        current.id === target.currentFolderId;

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
      const res =
        target.kind === "folder"
          ? await moveFolder.mutateAsync({ parentId: destId })
          : await moveArtifact.mutateAsync({ folderId: destId });
      if (isAccessChangePreview(res)) {
        setPreview({ destId, destName, data: res });
      } else {
        toast({ title: `Moved to ${destName}.`, tone: "success" });
        onMoved?.(destId);
        onClose();
      }
    } catch (err) {
      const info = folderPreviewError(err);
      setError({ stale: info.stale, message: info.message });
    }
  };

  const runConfirm = async () => {
    if (!preview?.data.confirmToken) return;
    setError(null);
    try {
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
      onMoved?.(preview.destId);
      onClose();
    } catch (err) {
      const info = folderPreviewError(err);
      setError({ stale: info.stale, message: info.message });
    }
  };

  return (
    <Modal
      onClose={onClose}
      title={`Move "${target.name}"`}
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
                disabled={busy || !preview.data.confirmToken}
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
              Moving <strong>{target.name}</strong> into{" "}
              <strong>{preview.destName}</strong>.
            </p>
            <AccessPreviewBox preview={preview.data} />
          </>
        ) : (
          <>
            <nav
              aria-label="Destination path"
              className="flex flex-wrap items-center gap-1 text-[length:var(--oa-text-sm)]"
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
