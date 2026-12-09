import { type ArtifactSummary, viewerPath } from "@oa/shared";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useFlag } from "../api/useFlag";
import {
  artifactPermissions,
  type Hosted,
  useHosted,
} from "../auth/permissions";
import { FolderMoveDialog } from "../folders/FolderMoveDialog";
import { sharedSpaceName } from "../spaces/label";
import { ArtifactCard } from "./ArtifactCard";
import { ArtifactRow, LibraryListHeader } from "./ArtifactRow";
import { LibraryDeleteDialog } from "./LibraryDeleteDialog";
import { GRID, GRID_MOBILE_SINGLE, LIST } from "./ui";

import { useArchive } from "./useArchive";

/**
 * Exact POST /api/v1/artifacts/:id/folder authority (apps/server/src/page-reads/folder-move.ts):
 * personal owner (including plan-capped) or shared-space Manager (uncapped), never on a sealed page,
 * and never a row-only Editor.
 */
export function canMoveArtifactToFolder(
  a: ArtifactSummary,
  hosted: Hosted,
  meId?: string,
  folderSealed = false,
): boolean {
  if (folderSealed) return false;
  // Sealed pages (and pages the caller cannot manage/share) have `can.share === false`
  // from server `artifactCan` / `sharingFree`.
  if (a.can && !a.can.share) return false;
  if (a.space?.kind === "shared") {
    return a.access === "manager" && hosted.cap === null;
  }
  if (hosted.cap === null) return a.access === "owner";
  if (hosted.cap === "plan") {
    // Under a plan lock, decide() lowers the personal owner's `access` to "viewer",
    // while folder-move still allows the personal owner to file their own non-sealed
    // pages in My Artifacts (and sharingFree keeps `can.share = true`).
    return (
      a.access === "owner" ||
      a.space?.kind === "personal" ||
      (Boolean(meId) && a.owner.id === meId)
    );
  }
  return false;
}

export function LibraryItems({
  items,
  meId,
  view,
  showSpace,
  currentFolderId,
  folderSealed = false,
  mobileSingleColumn = false,
  selecting,
  onSelectingChange,
}: {
  items: ArtifactSummary[];
  meId?: string;
  view: "grid" | "list";
  showSpace: boolean;
  currentFolderId?: string | null;
  folderSealed?: boolean;
  mobileSingleColumn?: boolean;
  /** When provided, selection mode is controlled externally (e.g. FolderView header Select/Done) with zero standalone Select row at rest. */
  selecting?: boolean;
  onSelectingChange?: (next: boolean) => void;
}) {
  const hosted = useHosted();
  const foldersEnabled = useFlag("folders.enabled");
  const archive = useArchive(true);
  const navigate = useNavigate();
  const controlled = selecting !== undefined;
  const [internalSelected, setInternalSelected] = useState<Set<string> | null>(
    null,
  );
  const [prevSelecting, setPrevSelecting] = useState(selecting);
  if (controlled && selecting !== prevSelecting) {
    setPrevSelecting(selecting);
    setInternalSelected(selecting ? new Set() : null);
  }
  const anchor = useRef<string | null>(null);
  useEffect(() => {
    if (controlled && !selecting) {
      anchor.current = null;
    }
  }, [controlled, selecting]);
  const selected = controlled
    ? selecting
      ? (internalSelected ?? new Set<string>())
      : null
    : internalSelected;
  const setSelection = (next: Set<string> | null) => {
    setInternalSelected(next);
    if (controlled && next === null) {
      onSelectingChange?.(false);
    }
  };
  const [targets, setTargets] = useState<ArtifactSummary[]>([]);
  const [moving, setMoving] = useState<ArtifactSummary | null>(null);
  const manageable = items.filter((a) => artifactPermissions(a, hosted).delete);
  const picked = manageable.filter((a) => selected?.has(a.id));
  function toggle(id: string, range: boolean) {
    const next = new Set(selected);
    const start = manageable.findIndex((a) => a.id === anchor.current);
    const end = manageable.findIndex((a) => a.id === id);
    const rows =
      range && start >= 0
        ? manageable.slice(Math.min(start, end), Math.max(start, end) + 1)
        : manageable.slice(end, end + 1);
    const checked = !next.has(id);
    for (const row of rows) {
      if (checked) next.add(row.id);
      else next.delete(row.id);
    }
    anchor.current = id;
    setSelection(next);
  }
  return (
    <>
      {manageable.length > 0 &&
        (selected ? (
          <fieldset
            aria-label="Selection actions"
            className="z-10 flex flex-wrap items-center gap-2 rounded-md border bg-card p-2 shadow-[var(--oa-shadow-1)] max-[600px]:fixed max-[600px]:inset-x-2 max-[600px]:bottom-[max(.5rem,env(safe-area-inset-bottom))] max-[600px]:z-20 max-[600px]:shadow-[var(--oa-shadow-2)]"
          >
            <span
              aria-live="polite"
              className="text-[length:var(--oa-text-sm)] font-medium"
            >
              {picked.length} selected
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={!picked.length || archive.isPending}
              onClick={() =>
                archive.mutate(picked, {
                  onSuccess: (failed) =>
                    setSelection(
                      failed.length ? new Set(failed.map((a) => a.id)) : null,
                    ),
                })
              }
            >
              Archive
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={!picked.length || archive.isPending}
              onClick={() => setTargets(picked)}
            >
              Delete
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto"
              onClick={() => setSelection(null)}
            >
              Cancel
            </Button>
          </fieldset>
        ) : !controlled ? (
          <Button
            className="self-end"
            variant="outline"
            size="sm"
            onClick={() => {
              anchor.current = null;
              setSelection(new Set());
            }}
          >
            Select
          </Button>
        ) : null)}
      <div
        className={
          (view === "grid"
            ? mobileSingleColumn
              ? GRID_MOBILE_SINGLE
              : GRID
            : LIST) + (selected ? " max-[600px]:pb-20" : "")
        }
      >
        {view === "list" && (
          <LibraryListHeader showSpace={showSpace} controlsSlot="icon" />
        )}
        {items.map((a) => {
          const can = artifactPermissions(a, hosted);
          const canMoveFolder =
            foldersEnabled &&
            canMoveArtifactToFolder(a, hosted, meId, folderSealed);
          const controls = selected ? (
            <input
              key={a.id}
              type="checkbox"
              className="relative z-[1] size-5 accent-primary"
              aria-label={`Select ${a.title}`}
              disabled={!can.delete}
              checked={can.delete && selected.has(a.id)}
              onChange={(e) =>
                toggle(
                  a.id,
                  "shiftKey" in e.nativeEvent &&
                    e.nativeEvent.shiftKey === true,
                )
              }
            />
          ) : (
            (can.share || can.setVisibility || can.delete || canMoveFolder) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon"
                    className="size-8"
                    aria-label={`Actions for ${a.title}`}
                  >
                    •••
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {(can.share || can.setVisibility) && (
                    <DropdownMenuItem
                      onSelect={() =>
                        void navigate({
                          to: viewerPath(a.id),
                          search: { panel: "open", tab: "share" },
                        } as never)
                      }
                    >
                      Share…
                    </DropdownMenuItem>
                  )}
                  {canMoveFolder && (
                    <DropdownMenuItem onSelect={() => setMoving(a)}>
                      Move to folder…
                    </DropdownMenuItem>
                  )}
                  {can.delete && (
                    <DropdownMenuItem
                      disabled={archive.isPending}
                      onSelect={() => archive.mutate([a])}
                    >
                      Archive
                    </DropdownMenuItem>
                  )}
                  {can.delete && (
                    <DropdownMenuItem onSelect={() => setTargets([a])}>
                      Delete
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )
          );
          const props = { artifact: a, showSpace, controls, meId };
          return view === "grid" ? (
            <ArtifactCard key={a.id} {...props} />
          ) : (
            <ArtifactRow key={a.id} {...props} />
          );
        })}
      </div>
      {targets.length > 0 && (
        <LibraryDeleteDialog
          artifacts={targets}
          onClose={() => setTargets([])}
          onDeleted={(ids) => {
            if (!selected) return;
            const next = new Set(selected);
            for (const id of ids) next.delete(id);
            setSelection(next.size ? next : null);
          }}
        />
      )}
      {foldersEnabled && moving && (
        <FolderMoveDialog
          target={{
            kind: "artifact",
            id: moving.id,
            name: moving.title,
            spaceId: moving.space?.id,
            spaceLabel:
              moving.space?.kind === "shared"
                ? sharedSpaceName(moving.space.name)
                : "My Artifacts",
            currentFolderId,
          }}
          onClose={() => setMoving(null)}
        />
      )}
    </>
  );
}
