import {
  type AudienceFilter,
  type Folder,
  type Format,
  viewerPath,
} from "@oa/shared";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Skeleton,
  useSidebar,
} from "@oa/ui/shadcn";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  ChevronRight,
  Folder as FolderIcon,
  FolderPlus,
  MoreHorizontal,
  Upload,
} from "lucide-react";
import { type DragEvent, useEffect, useMemo, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import {
  useFolder,
  useFolderChildren,
  useRestoreFolder,
  useTrashFolder,
} from "../api/folders";
import { useLibraryAvailability } from "../api/libraryAssistant";
import { usePrefetchLibraryThread } from "../api/libraryThread";
import { useProjectLinks } from "../api/projectLinks";
import { useBusAgents, useBusRoles } from "../api/queries";
import { useMyTeammates } from "../api/teammates";
import { artifactPermissions, useHosted } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { canUseBus } from "../bus/access";
import { LoadError } from "../layout/LoadError";
import { StickyTopBar } from "../layout/stickyTopBar";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import {
  buildUnifiedAgentCatalog,
  isMultiMemberWorkspace,
  type LibrarySort,
} from "../library/agentCatalog";
import { LibraryAssistant } from "../library/assistant/LibraryAssistantSwitch";
import { CreateArtifactMenu } from "../library/CreateArtifactMenu";
import { LibraryCreationCluster } from "../library/LibraryCreationCluster";
import {
  getActiveLibraryChips,
  LibraryToolbarV2,
  type LibraryToolbarV2Props,
  StickyFilterChips,
  useStickyChipFocus,
} from "../library/LibraryHeaderV2";
import { LibraryItems } from "../library/LibraryItems";
import {
  type AsksParam,
  NeedsMyAnswerEmpty,
  needsCount,
  readAsksParam,
} from "../library/NeedsMyAnswer";
import { MorePins, PinReadError } from "../library/Pins";
import { Empty, GRID, H1, LIST, PAGE } from "../library/ui";
import { uniqueItems } from "../library/useInfinite";
import { useLibraryPins } from "../library/useLibraryPins";
import {
  type LibraryView,
  resolveLibraryView,
  writeStoredLibraryView,
} from "../library/viewPreference";
import { ConfirmDialog } from "../settings/ConfirmDialog";
import { DropZone } from "../upload/DropZone";
import { FolderChip } from "./FolderChip";
import { type DropTargetInfo, useFolderDnd } from "./FolderDndContext";
import { FolderMergeDialog } from "./FolderMergeDialog";
import { FolderMoveDialog } from "./FolderMoveDialog";
import { FolderNameDialog } from "./FolderNameDialog";
import { FolderShareDialog } from "./FolderShareDialog";
import { MemoryFolderView } from "./MemoryFolderView";
import { Loading } from "./ProjectLinkStates";
import { LinkedProjects, LinkProjects, ProjectMenuItem } from "./ProjectLinks";
import { folderCountLabel, SharedBreadcrumb } from "./SharedBreadcrumb";
import { StickyFolderPath } from "./StickyFolderPath";

function BreadcrumbDropLink({
  href,
  label,
  dropInfo,
  className,
  name,
}: {
  href: string;
  label: string;
  dropInfo: DropTargetInfo;
  className: string;
  /** The full name, when `label` is cut to "…". */
  name?: string;
}) {
  const dnd = useFolderDnd();
  const [dropState, setDropState] = useState<{
    kind: "valid" | "invalid";
    reason?: string;
  } | null>(null);
  if (!dnd.enabled) {
    return (
      <AppLink href={href} className={className} aria-label={name} title={name}>
        {label}
      </AppLink>
    );
  }
  const activeDrop = dnd.dragging ? dropState : null;
  const handleDragOver = (e: DragEvent<HTMLSpanElement>) => {
    if (!dnd.ownsDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const res = dnd.validateDrop(dropInfo);
    if (res.valid) {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      if (dropState?.kind !== "valid") setDropState({ kind: "valid" });
    } else {
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      if (dropState?.kind !== "invalid" || dropState.reason !== res.reason) {
        setDropState({ kind: "invalid", reason: res.reason });
      }
    }
  };
  const handleDragLeave = (e: DragEvent<HTMLSpanElement>) => {
    if (!dropState) return;
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDropState(null);
  };
  const handleDrop = (e: DragEvent<HTMLSpanElement>) => {
    if (!dnd.ownsDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropState(null);
    void dnd.dropOnTarget(dropInfo);
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: drag-and-drop drop target wrapper around breadcrumb link
    <span
      data-drop-target={dropInfo.folderId ?? "root"}
      data-drop-state={activeDrop?.kind}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`oa-dnd-crumb inline-flex min-w-0 items-center${
        activeDrop?.kind === "valid"
          ? " oa-dnd-crumb-over"
          : activeDrop?.kind === "invalid"
            ? " oa-dnd-crumb-invalid"
            : ""
      }`}
    >
      <AppLink
        href={href}
        draggable={false}
        className={className}
        aria-label={name}
        title={name}
      >
        {label}
      </AppLink>
    </span>
  );
}

type ActiveDialog =
  | { kind: "new"; parentId?: string }
  | { kind: "rename"; folder: Pick<Folder, "id" | "name"> }
  | {
      kind: "move";
      folder: Pick<Folder, "id" | "name" | "parentId" | "spaceId">;
    }
  | {
      kind: "merge";
      folder: Pick<Folder, "id" | "name" | "spaceId">;
    }
  | { kind: "share"; folder: Pick<Folder, "id" | "name"> }
  | { kind: "trash"; folder: Pick<Folder, "id" | "name" | "parentId"> };

/** #4382: URL search params matching Library operator parity. */
type FolderSearch = {
  view?: LibraryView;
  asks?: string;
  format?: string;
  audience?: string;
  agent?: string;
  sort?: string;
};

export function FolderView({ folderId }: { folderId: string }) {
  const me = useMe();
  const hosted = useHosted();
  const { spaces, personalSpaceId, soloPaused } = hosted;
  const navigate = useNavigate();
  const s = useSearch({ strict: false }) as FolderSearch;
  const view: LibraryView = resolveLibraryView(s.view);
  const authedMe = me.status === "authed" ? me.me : undefined;
  const guest = authedMe?.user.role === "guest";

  // #4382: URL-persisted filter/sort state matching Library's exact params.
  const format = (s.format as Format) || undefined;
  const audience = (s.audience as AudienceFilter) || undefined;
  const agent = s.agent || undefined;
  const sort: LibrarySort = (s.sort as LibrarySort) || "updated";

  const set = (patch: Partial<FolderSearch>) =>
    void navigate({
      to: "/f/$folderId",
      params: { folderId },
      search: (prev: Record<string, unknown>) => ({ ...prev, ...patch }),
    } as never);
  const setView = (next: LibraryView) => {
    writeStoredLibraryView(next);
    set({ view: next });
  };

  const assistant = useLibraryAvailability();
  usePrefetchLibraryThread();
  const [assistantOpen, setAssistantOpen] = useState(false);
  const { isMobile } = useSidebar();
  const filePickerRef = useRef<HTMLInputElement>(null);

  const folderQ = useFolder(folderId);
  const folder = folderQ.data;

  // #4382: full filter/sort/asks for the folder children query.
  const canFilterAsks =
    me.status === "authed" &&
    me.me.user.role !== "guest" &&
    folder?.kind !== "sealed";
  const asks: AsksParam | undefined = canFilterAsks
    ? readAsksParam({ asks: s.asks })
    : undefined;
  const focusChipsKey = [
    format ? "format" : "",
    audience ? "audience" : "",
    agent ? "agent" : "",
    asks ? "asks" : "",
  ]
    .filter(Boolean)
    .join(",");
  const scheduleChipFocus = useStickyChipFocus(focusChipsKey);

  const childrenQ = useFolderChildren(folderId, {
    enabled: folderQ.isSuccess,
    format,
    audience,
    agent,
    sort: sort !== "updated" ? sort : undefined,
    asks,
  });
  const filtered = Boolean(format || agent || asks || audience);
  const rows = uniqueItems(childrenQ.data?.pages);
  const pins = useLibraryPins({
    userId: folder && folder.kind !== "sealed" ? authedMe?.user.id : undefined,
    folder,
    lift: !filtered,
    rows,
  });
  const pages = pins.items;
  const trashFolder = useTrashFolder();
  const restoreFolder = useRestoreFolder();

  const [dialog, setDialog] = useState<ActiveDialog | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selectedPages, setSelectedPages] = useState<
    { id: string; title: string }[]
  >([]);
  const [prevFolderId, setPrevFolderId] = useState(folderId);
  if (folderId !== prevFolderId) {
    setPrevFolderId(folderId);
    if (selecting) setSelecting(false);
  }
  const hasManageableChildren = pages.some(
    (a) => artifactPermissions(a, hosted).delete,
  );
  useEffect(() => {
    if (selecting && childrenQ.isSuccess && !hasManageableChildren) {
      setSelecting(false);
    }
  }, [selecting, childrenQ.isSuccess, hasManageableChildren]);

  useDocumentTitle(folder?.name ?? "Folder");

  const meId = me.status === "authed" ? me.me.user.id : undefined;
  const docs = me.status === "authed" ? me.me.instance.docs : undefined;

  const isDirectShare = Boolean(folder) && !folder?.spaceId;
  const isPersonal =
    Boolean(folder?.spaceId) &&
    (folder?.spaceId === personalSpaceId || folder?.spaceId === meId);
  const spaceObj = folder?.spaceId
    ? spaces.find((s) => s.id === folder.spaceId)
    : undefined;
  const spaceLabel = isDirectShare
    ? "Shared with me"
    : isPersonal
      ? "My Artifacts"
      : spaceObj
        ? spaceObj.name
        : "Shared folder";
  const spaceRootHref = isDirectShare
    ? "/shared"
    : folder?.spaceId && !isPersonal
      ? `/?space=${encodeURIComponent(folder.spaceId)}`
      : "/";

  // Strictly gate every folder action on server-computed `folder.can.*` (fail closed when absent).
  const can = folder?.can;
  const canRename = Boolean(can?.rename);
  const canMove = Boolean(can?.move);
  const canShare = Boolean(can?.share);
  const canTrash = Boolean(can?.trash);
  const canCreateFolder = Boolean(can?.createFolder);
  const canCreatePage = !soloPaused && Boolean(can?.createPage);
  const projects = useProjectLinks(
    canCreatePage &&
      isPersonal &&
      folder?.kind === "normal" &&
      !guest &&
      canUseBus(authedMe),
  );
  const [linking, setLinking] = useState(false);
  const linked =
    projects?.data?.items
      .filter((l) => l.folderId === folder?.id && !l.folderTrashed)
      .map((l) => l.namespace) ?? [];
  const hasFolderMenu =
    canRename || canMove || canShare || canTrash || Boolean(projects);
  const hasNewMenu = canCreateFolder || canCreatePage;

  // #4382: agent catalog for the Filter popover, same as Library root.
  const needsTeammatesCheck =
    me.status === "authed" && !guest && authedMe !== undefined;
  const teammatesQ = useMyTeammates(needsTeammatesCheck);
  const multiMember = isMultiMemberWorkspace(
    authedMe,
    teammatesQ.data?.members.length,
  );
  const busEnabled = !guest && canUseBus(authedMe);
  const busAgentsQ = useBusAgents(busEnabled);
  const busRolesQ = useBusRoles(busEnabled);
  const busAgentsError =
    busEnabled && (busAgentsQ.isError || busRolesQ.isError);
  const retryBusAgents = () => {
    if (busAgentsQ.isError) void busAgentsQ.refetch();
    if (busRolesQ.isError) void busRolesQ.refetch();
  };
  const agentCatalog = useMemo(
    () =>
      buildUnifiedAgentCatalog({
        busAgents: busAgentsQ.isError ? undefined : busAgentsQ.data?.agents,
        busRoles: busRolesQ.isError ? undefined : busRolesQ.data?.roles,
        busAgentsError: busAgentsQ.isError,
        busRolesError: busRolesQ.isError,
        publishers: [],
        artifactCounts: new Map(),
        selectedAgent: agent,
      }),
    [
      busAgentsQ.isError,
      busAgentsQ.data?.agents,
      busRolesQ.isError,
      busRolesQ.data?.roles,
      agent,
    ],
  );
  const clearAllFilters = () =>
    set({
      format: undefined,
      agent: undefined,
      audience: undefined,
      asks: undefined,
    });
  const setAsks = (next: AsksParam | undefined) => set({ asks: next });

  const triggerUpload = () => {
    filePickerRef.current?.click();
  };

  const confirmTrash = async (
    target: Pick<Folder, "id" | "name" | "parentId">,
  ) => {
    try {
      await trashFolder.mutateAsync(target.id);
      toast({
        title: `Moved "${target.name}" to Trash.`,
        tone: "success",
        duration: 10_000,
        action: {
          label: "Undo",
          onClick: () => {
            void restoreFolder
              .mutateAsync(target.id)
              .then(() => {
                toast({
                  title: `Restored "${target.name}".`,
                  tone: "success",
                });
              })
              .catch((err) => {
                toast({
                  title:
                    err instanceof ApiClientError
                      ? err.message
                      : `Couldn't restore "${target.name}".`,
                  tone: "danger",
                });
              });
          },
        },
      });
      setDialog(null);
      if (target.id === folderId) {
        if (target.parentId) {
          void navigate({ to: `/f/${target.parentId}` as string });
        } else {
          void navigate({ to: spaceRootHref as string });
        }
      }
    } catch (err) {
      toast({
        title:
          err instanceof ApiClientError
            ? err.message
            : `Couldn't move "${target.name}" to Trash.`,
        tone: "danger",
      });
    }
  };

  if (folderQ.isPending) {
    return (
      <section className={PAGE} aria-busy="true" aria-label="Loading folder">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-9 w-64" />
        <div className={view === "grid" ? GRID : LIST}>
          {Array.from({ length: view === "grid" ? 6 : 3 }, (_, i) => (
            <Skeleton
              // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
              key={i}
              className={view === "grid" ? "h-[180px]" : "h-12"}
            />
          ))}
        </div>
      </section>
    );
  }

  if (folderQ.isError || !folder) {
    const notFound =
      folderQ.error instanceof ApiClientError && folderQ.error.status === 404;
    return (
      <section className={PAGE}>
        {notFound ? (
          <Empty
            icon={<FolderIcon className="size-6" aria-hidden="true" />}
            title="Folder not found"
            description="This folder may have been moved to Trash, or you may not have access to it."
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={() => void navigate({ to: "/" as string })}
              >
                Back to Library
              </Button>
            }
          />
        ) : (
          <LoadError
            title="Couldn't load this folder."
            error={folderQ.error}
            onRetry={() => void folderQ.refetch()}
          />
        )}
      </section>
    );
  }

  const subfolders = (() => {
    const seen = new Set<string>();
    const out: Folder[] = [];
    for (const p of childrenQ.data?.pages ?? []) {
      for (const f of p.folders) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        out.push(f);
      }
    }
    return out;
  })();
  const isEmpty =
    !pins.loading &&
    childrenQ.isSuccess &&
    subfolders.length === 0 &&
    pages.length === 0;
  const effectiveSelecting = selecting && hasManageableChildren;
  const isSealed = folder.kind === "sealed";

  if (isSealed) {
    return (
      <MemoryFolderView
        folder={folder}
        spaceLabel={spaceLabel}
        spaceRootHref={spaceRootHref}
        subfolders={subfolders}
        pages={pages}
        childrenPending={childrenQ.isPending}
        childrenError={childrenQ.isError}
        childrenErrorObj={childrenQ.error}
        onRetryChildren={() =>
          void (childrenQ.isFetchNextPageError
            ? childrenQ.fetchNextPage()
            : childrenQ.refetch())
        }
        hasNextPage={Boolean(childrenQ.hasNextPage)}
        isFetchingNextPage={childrenQ.isFetchingNextPage}
        onLoadMore={() => void childrenQ.fetchNextPage()}
        isOwner={isPersonal && folder.spaceId === meId}
      />
    );
  }

  const countLabel = folderCountLabel(subfolders.length, pages.length);
  const toolbar: LibraryToolbarV2Props = {
    authedMember: me.status === "authed" && !guest,
    inSpace: Boolean(spaceObj),
    multiMember: multiMember,
    format: format,
    audience: audience,
    agent: agent,
    via: undefined,
    asks: asks,
    needsCount: childrenQ.isSuccess
      ? needsCount(rows, Boolean(childrenQ.hasNextPage))
      : undefined,
    sort: sort,
    view: view,
    agentCatalog: agentCatalog,
    busAgentsError: busAgentsError,
    onRetryBusAgents: retryBusAgents,
    onFormat: (f) => set({ format: f }),
    onAudience: (a) => set({ audience: a }),
    onAgent: (a) => set({ agent: a }),
    onAsks: setAsks,
    onClearAll: clearAllFilters,
    onSort: (next) => set({ sort: next === "updated" ? undefined : next }),
    onView: setView,
    canSelect: !isSealed && hasManageableChildren,
    selecting: effectiveSelecting,
    onSelectingChange: setSelecting,
    filterPopoverLabel: "Filter folder",
    leftElement: (
      <span
        className="flex-1 text-[12px] text-muted-foreground"
        data-folder-count=""
      >
        {childrenQ.isSuccess ? countLabel : " "}
      </span>
    ),
  };
  const newMenu = (
    <CreateArtifactMenu
      trigger="header"
      docs={canCreatePage ? docs : undefined}
      canCreateArtifacts={canCreatePage}
      spaceId={folder.spaceId && !isPersonal ? folder.spaceId : undefined}
      folderId={folder.id}
      folderName={folder.name}
      canCreateFolder={canCreateFolder}
      onUploadFiles={canCreatePage ? triggerUpload : undefined}
      onNewFolder={
        canCreateFolder ? () => setDialog({ kind: "new" }) : undefined
      }
    />
  );
  // #4812: the root and every ancestor.
  const path = [
    { id: null, name: spaceLabel, href: spaceRootHref },
    ...folder.breadcrumb.map((c) => ({
      id: c.id,
      name: c.name,
      href: `/f/${encodeURIComponent(c.id)}`,
    })),
  ];
  const activeFilterChips = getActiveLibraryChips(toolbar);
  const chipsKey = activeFilterChips.map((c) => c.key).join(",");
  const barTitle = (compact: boolean) =>
    compact ? (
      <span className="oa-sticky-title" title={folder.name}>
        {folder.name}
      </span>
    ) : (
      <StickyFolderPath
        path={path}
        layoutKey={chipsKey}
        link={(c, label, name) => (
          <BreadcrumbDropLink
            href={c.href}
            label={label}
            name={name}
            dropInfo={{
              folderId: c.id,
              name: c.name,
              spaceId: folder.spaceId ?? null,
              readOnly: isDirectShare || !canMove,
            }}
            className="rounded-sm px-1 py-0.5 hover:bg-[var(--oa-surface-2)] hover:text-foreground"
          />
        )}
      />
    );
  return (
    <section className={PAGE} data-folder-view={folder.id}>
      {/* Breadcrumb trail */}
      <nav
        aria-label="Breadcrumb"
        className="flex flex-wrap items-center gap-1 text-[length:var(--oa-text-sm)] text-muted-foreground"
      >
        {spaceObj && !isPersonal && <SharedBreadcrumb />}
        <BreadcrumbDropLink
          href={spaceRootHref}
          label={spaceLabel}
          dropInfo={{
            folderId: null,
            name: spaceLabel,
            spaceId: folder.spaceId ?? null,
            readOnly: isDirectShare || !canMove,
          }}
          className="max-w-full truncate rounded-sm px-1 py-0.5 hover:bg-[var(--oa-surface-2)] hover:text-foreground"
        />
        {folder.breadcrumb.map((crumb, idx) => {
          const isLast = idx === folder.breadcrumb.length - 1;
          return (
            <span
              key={crumb.id}
              className="inline-flex min-w-0 items-center gap-1"
            >
              <ChevronRight className="size-3.5 flex-none" aria-hidden="true" />
              {isLast ? (
                <span
                  aria-current="page"
                  className="truncate font-medium text-foreground"
                >
                  {crumb.name}
                </span>
              ) : (
                <BreadcrumbDropLink
                  href={`/f/${encodeURIComponent(crumb.id)}`}
                  label={crumb.name}
                  dropInfo={{
                    folderId: crumb.id,
                    name: crumb.name,
                    spaceId: folder.spaceId ?? null,
                    readOnly: isDirectShare || !canMove,
                  }}
                  className="truncate rounded-sm px-1 py-0.5 hover:bg-[var(--oa-surface-2)] hover:text-foreground"
                />
              )}
            </span>
          );
        })}
      </nav>

      {/* ROW 1: Folder name + ••• + Creation actions (#4382 DoR Row 1) */}
      <div
        className="libv2-folder-header flex flex-wrap items-center gap-2"
        data-folder-header=""
      >
        <div className="libv2-folder-title-wrap flex min-w-0 flex-1 items-center gap-2">
          <FolderIcon
            className="libv2-folder-icon size-[18px] flex-none text-muted-foreground"
            aria-hidden="true"
          />
          <h1 className={`${H1} libv2-folder-h1 truncate`}>{folder.name}</h1>
          {hasFolderMenu && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="libv2-folder-menu-btn size-7 flex-none"
                  aria-label="Folder menu"
                >
                  <MoreHorizontal className="size-4" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align={projects && isMobile ? "end" : "start"}
                className={projects ? "project-menu" : undefined}
              >
                {canRename && (
                  <DropdownMenuItem
                    onSelect={() => setDialog({ kind: "rename", folder })}
                  >
                    Rename
                  </DropdownMenuItem>
                )}
                {canMove && (
                  <DropdownMenuItem
                    onSelect={() => setDialog({ kind: "move", folder })}
                  >
                    Move…
                  </DropdownMenuItem>
                )}
                {canMove && canTrash && (
                  <DropdownMenuItem
                    onSelect={() => setDialog({ kind: "merge", folder })}
                  >
                    Merge into…
                  </DropdownMenuItem>
                )}
                {canShare && (
                  <DropdownMenuItem
                    onSelect={() => setDialog({ kind: "share", folder })}
                  >
                    Share…
                  </DropdownMenuItem>
                )}
                {projects && (
                  <ProjectMenuItem
                    disabled={!projects.data}
                    count={linked.length}
                    open={() => setLinking(true)}
                  />
                )}
                {canTrash && (
                  <>
                    {(canRename || canMove || canShare || projects) && (
                      <DropdownMenuSeparator />
                    )}
                    <DropdownMenuItem
                      onSelect={() => setDialog({ kind: "trash", folder })}
                    >
                      Move to trash
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
        {/* Shared creation cluster (New folder, Upload, + New; #4507). */}
        {hasNewMenu && (
          <LibraryCreationCluster
            data-folder-actions=""
            canCreateFolder={canCreateFolder}
            onNewFolder={() => setDialog({ kind: "new" })}
            upload={
              canCreatePage && (
                <DropZone
                  button
                  compact
                  allowed={canCreatePage}
                  spaceId={folder.spaceId}
                  folderId={folder.id}
                  folderName={folder.name}
                  filePickerRef={filePickerRef}
                />
              )
            }
            menu={newMenu}
          />
        )}
      </div>

      {projects && !projects.data && (
        <Loading
          target="folder links"
          retry={projects.isError ? () => void projects.refetch() : undefined}
        />
      )}
      {projects?.data && (
        <LinkedProjects names={linked} open={() => setLinking(true)} />
      )}
      {projects?.data && linking && (
        <LinkProjects
          key={`link-projects-${folder.id}`}
          folder={folder}
          data={projects.data}
          onClose={() => setLinking(false)}
        />
      )}
      {/* ROW 2: Full Library operator strip (#4382 DoR Row 2) */}
      <LibraryToolbarV2 {...toolbar} />

      {/* Children loading / error / empty / lists */}
      <PinReadError {...pins.status} />
      {childrenQ.isError && (
        <LoadError
          title="Couldn't load folder contents."
          error={childrenQ.error}
          onRetry={() =>
            void (childrenQ.isFetchNextPageError
              ? childrenQ.fetchNextPage()
              : childrenQ.refetch())
          }
        />
      )}

      {(pins.loading || childrenQ.isPending) && (
        <div
          className={view === "grid" ? GRID : LIST}
          role="status"
          aria-busy="true"
          aria-label="Loading folder contents"
        >
          {Array.from({ length: view === "grid" ? 6 : 3 }, (_, i) => (
            <Skeleton
              // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders
              key={i}
              className={view === "grid" ? "h-[180px]" : "h-11"}
            />
          ))}
        </div>
      )}

      {isEmpty && asks && (
        <NeedsMyAnswerEmpty
          where={folder.name}
          onClear={() => setAsks(undefined)}
        />
      )}

      {isEmpty && !asks && !filtered && (
        <Empty
          icon={<FolderIcon className="size-6" aria-hidden="true" />}
          title="This folder is empty"
          description={
            hasNewMenu
              ? "Create a subfolder, start a new page, or upload a file here."
              : "Pages and subfolders added here will appear in this folder."
          }
          action={
            hasNewMenu ? (
              <div className="flex flex-wrap justify-center gap-2">
                {canCreateFolder && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setDialog({ kind: "new" })}
                  >
                    <FolderPlus className="size-4" aria-hidden="true" />
                    New folder
                  </Button>
                )}
                {canCreatePage && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={triggerUpload}
                  >
                    <Upload className="size-4" aria-hidden="true" />
                    Upload a file
                  </Button>
                )}
              </div>
            ) : undefined
          }
        />
      )}

      {isEmpty && !asks && filtered && (
        <Empty
          icon={<FolderIcon className="size-6" aria-hidden="true" />}
          title="No matching artifacts"
          description="Try removing a filter or clearing all filters."
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={clearAllFilters}
            >
              Clear filters
            </Button>
          }
        />
      )}

      {subfolders.length > 0 && (
        <div className="grid gap-[var(--oa-space-2)]" data-nested-folders="">
          <h2 className="m-0 text-[length:var(--oa-text-xs)] font-medium tracking-wide text-muted-foreground uppercase">
            Folders
          </h2>
          <ul
            aria-label="Subfolders"
            className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-[var(--oa-space-2)] p-0 max-[860px]:grid-cols-[repeat(auto-fill,minmax(150px,1fr))]"
          >
            {subfolders.map((sub) => (
              <FolderChip
                key={sub.id}
                folder={sub}
                spaceId={sub.spaceId ?? folder.spaceId ?? null}
                can={{
                  rename: canRename && sub.kind === "normal",
                  move: canMove && sub.kind === "normal",
                  share: canShare && sub.kind === "normal",
                  trash: canTrash && sub.kind === "normal",
                  createFolder: canCreateFolder && sub.kind === "normal",
                  createPage: canCreatePage && sub.kind === "normal",
                }}
                readOnlyDrop={isDirectShare || !canMove}
                actions={{
                  onNewSubfolder: () =>
                    setDialog({ kind: "new", parentId: sub.id }),
                  onRename: () => setDialog({ kind: "rename", folder: sub }),
                  onMove: () => setDialog({ kind: "move", folder: sub }),
                  onMerge: () => setDialog({ kind: "merge", folder: sub }),
                  onShare: () => setDialog({ kind: "share", folder: sub }),
                  onTrash: () => setDialog({ kind: "trash", folder: sub }),
                }}
              />
            ))}
          </ul>
        </div>
      )}

      {pages.length > 0 && (
        <LibraryItems
          key={folder.id}
          items={pages}
          pins={pins.list}
          hasMore={childrenQ.hasNextPage}
          view={view}
          meId={meId}
          showSpace={false}
          currentFolderId={folder.id}
          currentFolderName={folder.name}
          folderSealed={folder.kind === "sealed"}
          selecting={effectiveSelecting}
          onSelectingChange={setSelecting}
          onSelectedChange={setSelectedPages}
          heading={
            subfolders.length > 0 ? (
              <h2 className="m-0 text-[length:var(--oa-text-xs)] font-medium tracking-wide text-muted-foreground uppercase">
                Pages
              </h2>
            ) : undefined
          }
        />
      )}

      <MorePins pins={pins} />
      {childrenQ.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="justify-self-start"
          disabled={childrenQ.isFetchingNextPage}
          onClick={() => void childrenQ.fetchNextPage()}
        >
          {childrenQ.isFetchingNextPage ? "Loading…" : "Load more"}
        </Button>
      )}

      <StickyTopBar
        title={barTitle}
        inline={(compact) =>
          !compact ? (
            <StickyFilterChips
              chips={activeFilterChips}
              onFocusRestore={scheduleChipFocus}
            />
          ) : null
        }
        subbar={(compact) =>
          compact ? (
            <StickyFilterChips
              chips={activeFilterChips}
              strip
              onClearAll={clearAllFilters}
              onFocusRestore={scheduleChipFocus}
            />
          ) : null
        }
        controls={(compact) => (
          <>
            <LibraryToolbarV2 {...toolbar} bar={compact ? "compact" : "full"} />
            {hasNewMenu && newMenu}
          </>
        )}
      />
      {/* Dialogs */}
      {dialog?.kind === "new" && (
        <FolderNameDialog
          mode="create"
          parentId={dialog.parentId ?? folder.id}
          spaceId={folder.spaceId}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "rename" && (
        <FolderNameDialog
          mode="rename"
          folder={dialog.folder}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "move" && (
        <FolderMoveDialog
          target={{
            kind: "folder",
            id: dialog.folder.id,
            name: dialog.folder.name,
            spaceId: dialog.folder.spaceId ?? folder.spaceId,
            spaceLabel,
            currentParentId: dialog.folder.parentId,
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "merge" && (
        <FolderMergeDialog
          source={{
            id: dialog.folder.id,
            name: dialog.folder.name,
            spaceId: dialog.folder.spaceId ?? folder.spaceId,
          }}
          spaceLabel={spaceLabel}
          onClose={() => setDialog(null)}
          onMerged={(targetId) => {
            if (dialog.folder.id === folderId) {
              void navigate({
                to: `/f/${encodeURIComponent(targetId)}` as string,
              });
            }
          }}
        />
      )}
      {dialog?.kind === "share" && (
        <FolderShareDialog
          folder={dialog.folder}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "trash" && (
        <ConfirmDialog
          open
          onClose={() => setDialog(null)}
          title={`Move "${dialog.folder.name}" to Trash?`}
          body="This folder and everything inside it will be moved to Trash. You can restore them together for 30 days."
          confirm="Move to trash"
          pending="Moving…"
          danger
          busy={trashFolder.isPending}
          onConfirm={() => void confirmTrash(dialog.folder)}
        />
      )}
      {assistant && !isSealed && (
        <LibraryAssistant
          docs={assistant.docs}
          slides={assistant.slides}
          open={assistantOpen}
          onOpenChange={setAssistantOpen}
          hidden={effectiveSelecting}
          selectedPages={effectiveSelecting ? selectedPages : undefined}
          onCreated={(id) => void navigate({ to: viewerPath(id) })}
          destination={{
            label: folder.name,
            folderId: folder.id,
            ...(folder.spaceId && !isPersonal
              ? { spaceId: folder.spaceId }
              : {}),
            readOnly: !canCreatePage,
          }}
        />
      )}
    </section>
  );
}
