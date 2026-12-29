import {
  type ArtifactSummary,
  MAX_PINS_PER_FOLDER,
  PINNED_ROOT,
} from "@oa/shared";
import { type PinLocation, usePinActions, usePinnedPages } from "../api/pins";
import { useFlag } from "../api/useFlag";

type Folder = { id: string; name: string };

/** Search and Library filters keep their own ordering. A folder count is
 * exact only after the last page, even if a particular folder looks full. */
export function usePinIndex(userId?: string, folder?: Folder, unfiled = false) {
  const enabled = useFlag("library.pins") && !!userId;
  const local = usePinnedPages(userId, folder?.id ?? PINNED_ROOT);
  // Only cross-folder results need the global index for per-folder limits.
  const global = usePinnedPages(folder || unfiled ? undefined : userId);
  const action = usePinActions(userId);
  const rootIds = new Set(local.items?.map((row) => row.id));
  const folderCounts = new Map<string, number>();
  const byPage = new Map<string, Folder>();
  for (const row of global.items ?? []) {
    if (row.folder) {
      byPage.set(row.id, row.folder);
      folderCounts.set(
        row.folder.id,
        (folderCounts.get(row.folder.id) ?? 0) + 1,
      );
    }
  }
  const capacity = { count: local.count, atLimit: local.atLimit };
  function location(row: ArtifactSummary): PinLocation {
    if (folder) return { id: folder.id, name: folder.name, ...capacity };
    const f = row.folder ?? byPage.get(row.id);
    if ((!f && unfiled) || rootIds.has(row.id))
      return { id: PINNED_ROOT, name: "Library", ...capacity };
    const known = f ? (folderCounts.get(f.id) ?? 0) : 0;
    return {
      id: f?.id,
      name: f?.name ?? "Folder",
      count: f && global.count !== undefined ? known : undefined,
      atLimit: known >= MAX_PINS_PER_FOLDER,
    };
  }
  return {
    enabled,
    local,
    action: (row: ArtifactSummary) => action(row, location(row)),
    status: {
      error: local.error || global.error,
      offline: local.offline || global.offline,
      hint: local.hint ?? global.hint,
      retry: () => {
        if (local.error) local.retry();
        if (global.error) global.retry();
      },
    },
  };
}

export function useLibraryPins({
  userId,
  folder,
  lift,
  unfiled = false,
  rows,
}: {
  userId?: string;
  folder?: Folder;
  lift: boolean;
  /** Only unfiled queries prove that a page with no folder ref is at root. */
  unfiled?: boolean;
  rows: ArtifactSummary[];
}) {
  const { enabled, local, action, status } = usePinIndex(
    userId,
    folder,
    unfiled,
  );
  // A failed first read leaves the ordinary results usable. A failed
  // refresh retains the last good page(s) and offers a retry.
  const loading = lift && local.loading;
  const pinned = lift ? (local.items ?? []) : [];
  const pinnedIds = new Set(pinned.map((row) => row.id));
  const items = loading
    ? []
    : pinned.length
      ? [...pinned, ...rows.filter((row) => !pinnedIds.has(row.id))]
      : rows;
  return {
    items,
    loading,
    list: enabled
      ? { pinnedCount: pinned.length, count: local.count, action }
      : undefined,
    status,
    more: lift && local.more,
    loadingMore: local.loadingMore,
    loadMore: local.loadMore,
  };
}

export type LibraryPins = ReturnType<typeof useLibraryPins>;
