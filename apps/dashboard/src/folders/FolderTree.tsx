import type { Folder } from "@oa/shared";
import {
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import {
  ChevronDown,
  ChevronRight,
  Folder as FolderIcon,
  FolderOpen,
} from "lucide-react";
import { type MouseEvent, useMemo, useState } from "react";
import { useFolder, useFolderChildren, useTopFolders } from "../api/folders";
import { useFlag } from "../api/useFlag";

const FOLDER_ROUTE_RE = /^\/f\/([^/]+)\/?$/;

/** Extracts the active folder id from the current pathname, if on `/f/:id`. */
export function folderIdFromPath(path: string): string | undefined {
  return FOLDER_ROUTE_RE.exec(path)?.[1];
}

/**
 * Returns the active folder id, its spaceId, and the set of ancestor folder ids
 * that should be auto-expanded in the sidebar rail (Gap 19).
 * Fires zero queries when `folders.enabled` is false or when not on `/f/:id`.
 */
export function useActiveFolderPath(path: string) {
  const activeFolderId = folderIdFromPath(path);
  const q = useFolder(activeFolderId);
  const ancestorIds = useMemo(() => {
    const set = new Set<string>();
    if (!q.data) return set;
    for (const c of q.data.breadcrumb) {
      if (c.id !== q.data.id) set.add(c.id);
    }
    return set;
  }, [q.data]);
  return {
    activeFolderId,
    activeSpaceId: q.data?.spaceId,
    ancestorIds,
  };
}

function FolderBranch({
  folder,
  activeFolderId,
  ancestorIds,
  depth,
}: {
  folder: Folder;
  activeFolderId?: string;
  ancestorIds: ReadonlySet<string>;
  depth: number;
}) {
  const navigate = useNavigate();
  const { setOpenMobile } = useSidebar();
  const inActivePath = ancestorIds.has(folder.id);
  const [toggled, setToggled] = useState<boolean | null>(null);
  const expanded = toggled ?? inActivePath;
  const active = activeFolderId === folder.id;

  const kidsQ = useFolderChildren(folder.id, { enabled: expanded });
  const subfolders = kidsQ.data?.pages.flatMap((p) => p.folders) ?? [];

  const href = `/f/${encodeURIComponent(folder.id)}`;
  const go = (e: MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    setOpenMobile(false);
    void navigate({ to: href as string });
  };

  const toggle = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setToggled(!expanded);
  };

  const content = (
    <div className="flex w-full min-w-0 items-center gap-0.5">
      <button
        type="button"
        aria-label={
          expanded ? `Collapse ${folder.name}` : `Expand ${folder.name}`
        }
        aria-expanded={expanded}
        onClick={toggle}
        className="grid size-5 flex-none place-items-center rounded-sm text-muted-foreground hover:bg-[var(--oa-surface-2)] hover:text-foreground"
      >
        {expanded ? (
          <ChevronDown className="size-3.5" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5" aria-hidden="true" />
        )}
      </button>
      {depth === 0 ? (
        <SidebarMenuButton asChild isActive={active} className="min-w-0 flex-1">
          <a
            href={href}
            aria-current={active ? "page" : undefined}
            onClick={go}
          >
            {expanded || active ? (
              <FolderOpen className="size-4 flex-none" aria-hidden="true" />
            ) : (
              <FolderIcon className="size-4 flex-none" aria-hidden="true" />
            )}
            <span className="truncate">{folder.name}</span>
          </a>
        </SidebarMenuButton>
      ) : (
        <SidebarMenuSubButton
          asChild
          isActive={active}
          className="min-w-0 flex-1"
        >
          <a
            href={href}
            aria-current={active ? "page" : undefined}
            onClick={go}
          >
            {expanded || active ? (
              <FolderOpen className="size-3.5 flex-none" aria-hidden="true" />
            ) : (
              <FolderIcon className="size-3.5 flex-none" aria-hidden="true" />
            )}
            <span className="truncate">{folder.name}</span>
          </a>
        </SidebarMenuSubButton>
      )}
    </div>
  );

  const children = expanded && (subfolders.length > 0 || kidsQ.hasNextPage) && (
    <SidebarMenuSub className="mr-0 pr-0">
      {subfolders.map((child) => (
        <FolderBranch
          key={child.id}
          folder={child}
          activeFolderId={activeFolderId}
          ancestorIds={ancestorIds}
          depth={depth + 1}
        />
      ))}
      {kidsQ.hasNextPage && (
        <SidebarMenuSubItem>
          <SidebarMenuSubButton asChild className="text-muted-foreground">
            <button
              type="button"
              disabled={kidsQ.isFetchingNextPage}
              onClick={() => void kidsQ.fetchNextPage()}
            >
              {kidsQ.isFetchingNextPage ? "Loading…" : "Load more…"}
            </button>
          </SidebarMenuSubButton>
        </SidebarMenuSubItem>
      )}
    </SidebarMenuSub>
  );

  if (depth === 0) {
    return (
      <SidebarMenuItem data-folder-rail-item={folder.id}>
        {content}
        {children}
      </SidebarMenuItem>
    );
  }
  return (
    <SidebarMenuSubItem data-folder-rail-item={folder.id}>
      {content}
      {children}
    </SidebarMenuSubItem>
  );
}

/**
 * Collapsible folder tree for a single space (or personal My Artifacts when spaceId is omitted).
 * Strictly gated by `folders.enabled`: returns null and fires zero requests when off.
 */
export function FolderTree({
  spaceId,
  activeFolderId,
  ancestorIds,
  nested = false,
}: {
  spaceId?: string;
  activeFolderId?: string;
  ancestorIds: ReadonlySet<string>;
  /** True when rendered inside a Space entry as a nested sub-list. */
  nested?: boolean;
}) {
  const enabled = useFlag("folders.enabled");
  const topQ = useTopFolders(spaceId, { enabled });
  if (!enabled) return null;
  const folders = topQ.data?.pages.flatMap((p) => p.items) ?? [];
  if (folders.length === 0) return null;

  if (nested) {
    return (
      <SidebarMenuSub
        className="mr-0 pr-0"
        data-folder-tree={spaceId ?? "personal"}
      >
        {folders.map((f) => (
          <FolderBranch
            key={f.id}
            folder={f}
            activeFolderId={activeFolderId}
            ancestorIds={ancestorIds}
            depth={1}
          />
        ))}
        {topQ.hasNextPage && (
          <SidebarMenuSubItem>
            <SidebarMenuSubButton asChild className="text-muted-foreground">
              <button
                type="button"
                disabled={topQ.isFetchingNextPage}
                onClick={() => void topQ.fetchNextPage()}
              >
                {topQ.isFetchingNextPage ? "Loading…" : "Load more…"}
              </button>
            </SidebarMenuSubButton>
          </SidebarMenuSubItem>
        )}
      </SidebarMenuSub>
    );
  }

  return (
    <>
      {folders.map((f) => (
        <FolderBranch
          key={f.id}
          folder={f}
          activeFolderId={activeFolderId}
          ancestorIds={ancestorIds}
          depth={0}
        />
      ))}
      {topQ.hasNextPage && (
        <SidebarMenuItem>
          <SidebarMenuButton asChild className="text-muted-foreground">
            <button
              type="button"
              disabled={topQ.isFetchingNextPage}
              onClick={() => void topQ.fetchNextPage()}
            >
              {topQ.isFetchingNextPage ? "Loading…" : "Load more…"}
            </button>
          </SidebarMenuButton>
        </SidebarMenuItem>
      )}
    </>
  );
}
