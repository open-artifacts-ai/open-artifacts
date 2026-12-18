import {
  type ArtifactSummary,
  MAX_PINS_PER_FOLDER,
  PINNED_ROOT,
} from "@oa/shared";
import { useLocation, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { type PinLocation, usePinActions, usePinnedPages } from "../api/pins";
import { useFlag } from "../api/useFlag";
import type { LibraryView } from "./viewPreference";

type Origin = { index: number; href: string; top: number; y: number };
const origins = new WeakMap<object, Origin>();

// Keep the originating filters in their own history entry. The dashboard
// scrolls #oa-main on desktop and the window on phones.
function usePinFilter(
  enabled: boolean,
  folderId: string | undefined,
  view: LibraryView,
) {
  const router = useRouter();
  const loc = useLocation();
  const active =
    enabled && new URLSearchParams(loc.searchStr).get("pinned") === "true";
  useEffect(() => {
    const origin = origins.get(router);
    if (
      !origin ||
      active ||
      loc.href !== origin.href ||
      loc.state.__TSR_index !== origin.index
    )
      return;
    const frame = requestAnimationFrame(() => {
      const main = document.getElementById("oa-main");
      if (main) main.scrollTop = origin.top;
      if (origin.y) window.scrollTo(0, origin.y);
      origins.delete(router);
    });
    return () => cancelAnimationFrame(frame);
  }, [router, active, loc]);

  const toggle = () => {
    const origin = origins.get(router);
    if (active && origin && loc.state.__TSR_index === origin.index + 1) {
      router.history.back();
      return;
    }
    if (!active) {
      origins.set(router, {
        index: loc.state.__TSR_index,
        href: loc.href,
        top: document.getElementById("oa-main")?.scrollTop ?? 0,
        y: window.scrollY,
      });
    }
    const path = folderId ? `/f/${encodeURIComponent(folderId)}` : "/";
    void router.navigate({
      href: `${path}?${active ? "" : "pinned=true&"}view=${view}`,
    });
  };
  return { active, toggle };
}

type Folder = { id: string; name: string };

/** Search and Library filters keep their own ordering. A folder count is
 * exact only after the last page, even if a particular folder looks full. */
export function usePinIndex(userId?: string, folder?: Folder) {
  const enabled = useFlag("library.pins") && !!userId;
  const local = usePinnedPages(userId, folder?.id ?? PINNED_ROOT);
  const global = usePinnedPages(folder ? undefined : userId);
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
  function location(row: ArtifactSummary, atRoot = false): PinLocation {
    if (folder) return { id: folder.id, name: folder.name, ...capacity };
    const f = row.folder ?? byPage.get(row.id);
    if ((!f && atRoot) || rootIds.has(row.id))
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
    global,
    location,
    action: (row: ArtifactSummary, atRoot = false) =>
      action(row, location(row, atRoot)),
    status: {
      error: local.error || global.error,
      offline: local.offline || global.offline,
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
  view,
}: {
  userId?: string;
  folder?: Folder;
  lift: boolean;
  /** Only unfiled queries prove that a page with no folder ref is at root. */
  unfiled?: boolean;
  rows: ArtifactSummary[];
  view: LibraryView;
}) {
  const { enabled, local, global, action, location, status } = usePinIndex(
    userId,
    folder,
  );
  const filter = usePinFilter(enabled, folder?.id, view);
  const pill = folder ? local : global;
  // A failed first read leaves the ordinary results usable. A failed
  // refresh retains the last good page(s) and offers a retry.
  const only = filter.active && (pill.items !== undefined || !pill.error);
  const source = only ? pill : local;
  const loading = (only || lift) && source.loading;
  const pinned = only ? (pill.items ?? []) : lift ? (local.items ?? []) : [];
  const pinnedIds = new Set(pinned.map((row) => row.id));
  const items =
    only || loading
      ? pinned
      : pinned.length
        ? [...pinned, ...rows.filter((row) => !pinnedIds.has(row.id))]
        : rows;
  const globalView = only && !folder;
  return {
    items,
    only,
    loading,
    toolbar: enabled ? { ...filter, count: pill.count } : undefined,
    list: enabled
      ? {
          globalView,
          pinnedCount: pinned.length,
          count: source.count,
          location,
          action: (row: ArtifactSummary) => action(row, unfiled && !only),
        }
      : undefined,
    ...status,
    more: (only || lift) && source.more,
    loadingMore: source.loadingMore,
    loadMore: source.loadMore,
  };
}

export type LibraryPins = ReturnType<typeof useLibraryPins>;
