import {
  type AudienceFilter,
  type Folder,
  type Format,
  LIBRARY_HEADER_V2_FLAG,
  PublishResultSchema,
  R,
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
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  ChevronRight,
  FilePlus2,
  Folder as FolderIcon,
  FolderPlus,
  MoreHorizontal,
  Palette,
  Plus,
  Upload,
} from "lucide-react";
import { type DragEvent, useEffect, useMemo, useRef, useState } from "react";
import { ApiClientError, api } from "../api/client";
import {
  useFolder,
  useFolderChildren,
  useRestoreFolder,
  useTrashFolder,
} from "../api/folders";
import { useProjectLinks } from "../api/projectLinks";
import { useBusAgents, useBusRoles } from "../api/queries";
import { useMyTeammates } from "../api/teammates";
import { useFlag } from "../api/useFlag";
import { artifactPermissions, useHosted } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { canUseBus } from "../bus/access";
import { LoadError } from "../layout/LoadError";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import {
  buildUnifiedAgentCatalog,
  isMultiMemberWorkspace,
  type LibrarySort,
} from "../library/agentCatalog";
import {
  CreateArtifactMenu,
  DesignBetaPill,
  useCreateDesign,
} from "../library/CreateArtifactMenu";
import { LibraryCreationCluster } from "../library/LibraryCreationCluster";
import { LibraryToolbarV2 } from "../library/LibraryHeaderV2";
import { LibraryItems } from "../library/LibraryItems";
import {
  type AsksParam,
  NeedsMyAnswerEmpty,
  needsCount,
  readAsksParam,
} from "../library/NeedsMyAnswer";
import { useDocsCreationAllowed } from "../library/NewDoc";
import { MorePins, PinFilters, PinStatus } from "../library/Pins";
import { Empty, GRID, GRID_MOBILE_SINGLE, H1, LIST, PAGE } from "../library/ui";
import { uniqueItems } from "../library/useInfinite";
import { useLibraryPins } from "../library/useLibraryPins";
import { ViewToggle } from "../library/ViewToggle";
import {
  type LibraryView,
  resolveLibraryView,
  writeStoredLibraryView,
} from "../library/viewPreference";
import { ConfirmDialog } from "../settings/ConfirmDialog";
import { DropZone } from "../upload/DropZone";
import { markFresh, NEW_DOC_TOAST } from "../viewer/doc/fresh";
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

function BreadcrumbDropLink({
  href,
  label,
  dropInfo,
  className,
}: {
  href: string;
  label: string;
  dropInfo: DropTargetInfo;
  className: string;
}) {
  const dnd = useFolderDnd();
  const [dropState, setDropState] = useState<{
    kind: "valid" | "invalid";
    reason?: string;
  } | null>(null);
  if (!dnd.enabled) {
    return (
      <AppLink href={href} className={className}>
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
      <AppLink href={href} draggable={false} className={className}>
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
  const foldersEnabled = useFlag("folders.enabled");
  const docsEnabled = useDocsCreationAllowed();
  const headerV2 = useFlag(LIBRARY_HEADER_V2_FLAG);
  const memoryEnabled = useFlag("memory.enabled");
  const designEnabled = useFlag("design.enabled");
  const dndMenuEnabled = useFlag("library.dnd_context_menu");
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
      replace: pins.toolbar?.active && !!patch.view,
      search: (prev: Record<string, unknown>) => ({
        ...prev,
        ...(pins.toolbar?.active && !patch.view ? { pinned: undefined } : {}),
        ...patch,
      }),
    } as never);
  const setView = (next: LibraryView) => {
    writeStoredLibraryView(next);
    set({ view: next });
  };

  const qc = useQueryClient();
  const { isMobile } = useSidebar();
  const filePickerRef = useRef<HTMLInputElement>(null);

  const folderQ = useFolder(folderId);
  const folder = folderQ.data;
  const hiddenSealedFolder = Boolean(
    folder && folder.kind === "sealed" && !memoryEnabled,
  );

  // #4382: full filter/sort/asks for the folder children query.
  const canFilterAsks =
    headerV2 &&
    me.status === "authed" &&
    me.me.user.role !== "guest" &&
    folder?.kind !== "sealed";
  const asks: AsksParam | undefined = canFilterAsks
    ? readAsksParam({ asks: s.asks })
    : undefined;

  const childrenQ = useFolderChildren(folderId, {
    enabled: folderQ.isSuccess && !hiddenSealedFolder,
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
    view,
  });
  const pages = pins.items;
  const trashFolder = useTrashFolder();
  const restoreFolder = useRestoreFolder();

  const [dialog, setDialog] = useState<ActiveDialog | null>(null);
  const [mobileNewOpen, setMobileNewOpen] = useState(false);
  const [creatingDoc, setCreatingDoc] = useState(false);
  const [selecting, setSelecting] = useState(false);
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

  useDocumentTitle(hiddenSealedFolder ? "Folder" : (folder?.name ?? "Folder"));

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
  const canRename = foldersEnabled && Boolean(can?.rename);
  const canMove = foldersEnabled && Boolean(can?.move);
  const canShare = foldersEnabled && Boolean(can?.share);
  const canTrash = foldersEnabled && Boolean(can?.trash);
  const canCreateFolder = foldersEnabled && Boolean(can?.createFolder);
  const canCreatePage =
    foldersEnabled && !soloPaused && Boolean(can?.createPage);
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
  const canCreateDesign = designEnabled && canCreatePage;
  const {
    createDesign,
    busy: creatingDesign,
    folderConfirm: designFolderConfirm,
  } = useCreateDesign({
    spaceId: folder?.spaceId && !isPersonal ? folder.spaceId : undefined,
    folderId: folder?.id,
    folderName: folder?.name,
  });

  // #4382: agent catalog for the Filter popover, same as Library root.
  const needsTeammatesCheck =
    me.status === "authed" && !guest && authedMe !== undefined;
  const teammatesQ = useMyTeammates(needsTeammatesCheck);
  const multiMember = isMultiMemberWorkspace(
    authedMe,
    teammatesQ.data?.members.length,
  );
  const busEnabled = headerV2 && !guest && canUseBus(authedMe);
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
      headerV2
        ? buildUnifiedAgentCatalog({
            busAgents: busAgentsQ.isError ? undefined : busAgentsQ.data?.agents,
            busRoles: busRolesQ.isError ? undefined : busRolesQ.data?.roles,
            busAgentsError: busAgentsQ.isError,
            busRolesError: busRolesQ.isError,
            publishers: [],
            artifactCounts: new Map(),
            selectedAgent: agent,
          })
        : [],
    [
      headerV2,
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

  const createNewPage = async () => {
    if (!folder || creatingDoc) return;
    setMobileNewOpen(false);
    if (!docsEnabled || docs !== "on") {
      filePickerRef.current?.click();
      return;
    }
    setCreatingDoc(true);
    try {
      const made = await api.send(
        "POST",
        R.artifacts,
        {
          format: "doc",
          title: "Untitled",
          content: "",
          folderId: folder.id,
          ...(folder.spaceId && !isPersonal ? { spaceId: folder.spaceId } : {}),
        },
        PublishResultSchema,
      );
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: ["folders"] });
      markFresh(made.id);
      await navigate({ to: `/a/${made.id}` as string });
      toast({
        title: "Type a title, then press Enter to start writing.",
        tone: "neutral",
        id: NEW_DOC_TOAST,
      });
    } catch (e) {
      toast({
        title: "Couldn't create the page.",
        description: e instanceof Error ? e.message : undefined,
        tone: "danger",
      });
    } finally {
      setCreatingDoc(false);
    }
  };

  const triggerUpload = () => {
    setMobileNewOpen(false);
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
        <div
          className={
            view === "grid" ? (headerV2 ? GRID : GRID_MOBILE_SINGLE) : LIST
          }
        >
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

  if (folderQ.isError || !folder || hiddenSealedFolder) {
    const notFound =
      hiddenSealedFolder ||
      (folderQ.error instanceof ApiClientError && folderQ.error.status === 404);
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
    if (pins.only) return [];
    const seen = new Set<string>();
    const out: Folder[] = [];
    for (const p of childrenQ.data?.pages ?? []) {
      for (const f of p.folders) {
        if (!memoryEnabled && f.kind === "sealed") continue;
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        out.push(f);
      }
    }
    return out;
  })();
  const isEmpty =
    !pins.only &&
    !pins.loading &&
    childrenQ.isSuccess &&
    subfolders.length === 0 &&
    pages.length === 0;
  const effectiveSelecting = selecting && hasManageableChildren;
  const isSealed = folder.kind === "sealed";

  if (memoryEnabled && isSealed) {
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
        {/* headerV2: the Library's shared creation cluster (New folder, Upload, + New; #4507). Legacy: Select + ViewToggle + New. */}
        {headerV2 && hasNewMenu && (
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
            menu={
              <CreateArtifactMenu
                trigger="header"
                docs={canCreatePage ? docs : undefined}
                canCreateArtifacts={canCreatePage}
                spaceId={
                  folder.spaceId && !isPersonal ? folder.spaceId : undefined
                }
                folderId={folder.id}
                folderName={folder.name}
                canCreateFolder={canCreateFolder}
                onUploadFiles={canCreatePage ? triggerUpload : undefined}
                onNewFolder={
                  canCreateFolder ? () => setDialog({ kind: "new" }) : undefined
                }
              />
            }
          />
        )}
        {!headerV2 && (
          <div
            className="libv2-folder-actions ml-auto flex flex-none items-center gap-2"
            data-folder-actions=""
          >
            {!headerV2 && hasManageableChildren && (
              <button
                type="button"
                className={`libv2-btn libv2-btn-mob-xs${effectiveSelecting ? " libv2-btn-accent-soft" : ""}`}
                aria-pressed={effectiveSelecting}
                onClick={() => setSelecting((prev) => !prev)}
              >
                {effectiveSelecting ? "Done" : "Select"}
              </button>
            )}
            {!headerV2 && (
              <ViewToggle view={view} onView={setView} label="Folder layout" />
            )}
            {hasNewMenu && isMobile ? (
              <button
                type="button"
                className="libv2-btn libv2-btn-primary libv2-btn-mob-xs"
                onClick={() => setMobileNewOpen(true)}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                New
              </button>
            ) : hasNewMenu ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="libv2-btn libv2-btn-primary libv2-btn-mob-xs"
                    disabled={creatingDoc}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    New
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {canCreateFolder && (
                    <DropdownMenuItem
                      onSelect={() => setDialog({ kind: "new" })}
                    >
                      <FolderPlus className="mr-2 size-4" aria-hidden="true" />
                      New folder
                    </DropdownMenuItem>
                  )}
                  {canCreatePage && (
                    <>
                      <DropdownMenuItem onSelect={() => void createNewPage()}>
                        <FilePlus2 className="mr-2 size-4" aria-hidden="true" />
                        New page
                      </DropdownMenuItem>
                      {canCreateDesign && (
                        <DropdownMenuItem
                          disabled={creatingDesign}
                          onSelect={() => void createDesign()}
                        >
                          <Palette className="mr-2 size-4" aria-hidden="true" />
                          New design
                          <DesignBetaPill />
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem onSelect={triggerUpload}>
                        <Upload className="mr-2 size-4" aria-hidden="true" />
                        Upload a file
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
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
      {headerV2 && (
        <LibraryToolbarV2
          pins={pins.toolbar}
          authedMember={me.status === "authed" && !guest}
          inSpace={Boolean(spaceObj)}
          multiMember={multiMember}
          format={format}
          audience={audience}
          agent={agent}
          via={undefined}
          asks={asks}
          needsCount={
            childrenQ.isSuccess
              ? needsCount(rows, Boolean(childrenQ.hasNextPage))
              : undefined
          }
          sort={sort}
          view={view}
          agentCatalog={agentCatalog}
          busAgentsError={busAgentsError}
          onRetryBusAgents={retryBusAgents}
          onFormat={(f) => set({ format: f })}
          onAudience={(a) => set({ audience: a })}
          onAgent={(a) => set({ agent: a })}
          onAsks={setAsks}
          onClearAll={clearAllFilters}
          onSort={(next) =>
            set({ sort: next === "updated" ? undefined : next })
          }
          onView={setView}
          canSelect={!isSealed && hasManageableChildren}
          selecting={effectiveSelecting}
          onSelectingChange={setSelecting}
          filterPopoverLabel="Filter folder"
          leftElement={
            <span
              className="flex-1 text-[12px] text-muted-foreground"
              data-folder-count=""
            >
              {childrenQ.isSuccess ? countLabel : " "}
            </span>
          }
        />
      )}

      {/* Hidden DropZone wired to this folder so drag-and-drop and "Upload a file" file into this folder */}
      {canCreatePage && !headerV2 && (
        <DropZone
          allowed={canCreatePage}
          spaceId={folder.spaceId}
          folderId={folder.id}
          folderName={folder.name}
          filePickerRef={filePickerRef}
        />
      )}

      {/* Children loading / error / empty / lists */}
      {!headerV2 && pins.toolbar && <PinFilters pins={pins.toolbar} />}
      <PinStatus pins={pins} />
      {!pins.only && childrenQ.isError && (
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

      {(pins.loading || (!pins.only && childrenQ.isPending)) && (
        <div
          className={
            view === "grid" ? (headerV2 ? GRID : GRID_MOBILE_SINGLE) : LIST
          }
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
            {subfolders.map((sub) =>
              dndMenuEnabled ? (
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
              ) : (
                <li
                  key={sub.id}
                  data-folder-row={sub.id}
                  data-folder-chip={sub.id}
                  className="group flex h-[38px] min-w-0 items-center gap-[var(--oa-space-2)] rounded-md border border-border bg-card pr-[10px] pl-[var(--oa-space-3)] text-card-foreground shadow-[var(--oa-shadow-1)] hover:bg-[var(--oa-surface-2)] has-[a:focus-visible]:outline-2 has-[a:focus-visible]:outline-offset-2 has-[a:focus-visible]:outline-[var(--oa-focus)] has-[a:focus-visible]:outline-solid"
                >
                  <AppLink
                    href={`/f/${encodeURIComponent(sub.id)}`}
                    className="flex h-full min-w-0 flex-1 items-center gap-[var(--oa-space-2)] text-[length:var(--oa-text-sm)] font-medium text-foreground no-underline focus-visible:outline-none"
                  >
                    <FolderIcon
                      className="size-4 flex-none text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="truncate">{sub.name}</span>
                  </AppLink>
                  {sub.kind === "normal" && hasFolderMenu && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="-mr-1 size-6 flex-none opacity-75 group-focus-within:opacity-100 group-hover:opacity-100"
                          aria-label={`Actions for ${sub.name}`}
                        >
                          <MoreHorizontal
                            className="size-3.5"
                            aria-hidden="true"
                          />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {canRename && (
                          <DropdownMenuItem
                            onSelect={() =>
                              setDialog({ kind: "rename", folder: sub })
                            }
                          >
                            Rename
                          </DropdownMenuItem>
                        )}
                        {canMove && (
                          <DropdownMenuItem
                            onSelect={() =>
                              setDialog({ kind: "move", folder: sub })
                            }
                          >
                            Move…
                          </DropdownMenuItem>
                        )}
                        {canMove && canTrash && (
                          <DropdownMenuItem
                            onSelect={() =>
                              setDialog({ kind: "merge", folder: sub })
                            }
                          >
                            Merge into…
                          </DropdownMenuItem>
                        )}
                        {canShare && (
                          <DropdownMenuItem
                            onSelect={() =>
                              setDialog({ kind: "share", folder: sub })
                            }
                          >
                            Share…
                          </DropdownMenuItem>
                        )}
                        {canTrash && (
                          <>
                            {(canRename || canMove || canShare) && (
                              <DropdownMenuSeparator />
                            )}
                            <DropdownMenuItem
                              onSelect={() =>
                                setDialog({ kind: "trash", folder: sub })
                              }
                            >
                              Move to trash
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </li>
              ),
            )}
          </ul>
        </div>
      )}

      {pages.length > 0 && (
        <LibraryItems
          key={`${folder.id}:${pins.only}`}
          items={pages}
          pins={pins.list}
          hasMore={childrenQ.hasNextPage}
          view={view}
          meId={meId}
          showSpace={false}
          currentFolderId={folder.id}
          currentFolderName={folder.name}
          folderSealed={folder.kind === "sealed"}
          mobileSingleColumn={!headerV2}
          selecting={effectiveSelecting}
          onSelectingChange={setSelecting}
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
      {!pins.only && childrenQ.hasNextPage && (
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

      {/* Mobile bottom sheet for the New menu (legacy path when library.header_v2 is off) */}
      {!headerV2 && foldersEnabled && mobileNewOpen && hasNewMenu && (
        <Modal
          onClose={() => setMobileNewOpen(false)}
          title="New"
          sheetOnPhone
          footer={
            <Button
              type="button"
              variant="outline"
              onClick={() => setMobileNewOpen(false)}
            >
              Cancel
            </Button>
          }
        >
          <div className="grid gap-1">
            {canCreateFolder && (
              <Button
                type="button"
                variant="ghost"
                className="justify-start gap-2"
                onClick={() => {
                  setMobileNewOpen(false);
                  setDialog({ kind: "new" });
                }}
              >
                <FolderPlus className="size-4" aria-hidden="true" />
                New folder
              </Button>
            )}
            {canCreatePage && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  className="justify-start gap-2"
                  disabled={creatingDoc}
                  onClick={() => void createNewPage()}
                >
                  <FilePlus2 className="size-4" aria-hidden="true" />
                  New page
                </Button>
                {canCreateDesign && (
                  <Button
                    type="button"
                    variant="ghost"
                    className="justify-start gap-2"
                    disabled={creatingDesign}
                    onClick={() => {
                      setMobileNewOpen(false);
                      void createDesign();
                    }}
                  >
                    <Palette className="size-4" aria-hidden="true" />
                    New design
                    <DesignBetaPill />
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  className="justify-start gap-2"
                  onClick={triggerUpload}
                >
                  <Upload className="size-4" aria-hidden="true" />
                  Upload a file
                </Button>
              </>
            )}
          </div>
        </Modal>
      )}

      {designFolderConfirm}

      {/* Dialogs */}
      {foldersEnabled && dialog?.kind === "new" && (
        <FolderNameDialog
          mode="create"
          parentId={dialog.parentId ?? folder.id}
          spaceId={folder.spaceId}
          onClose={() => setDialog(null)}
        />
      )}
      {foldersEnabled && dialog?.kind === "rename" && (
        <FolderNameDialog
          mode="rename"
          folder={dialog.folder}
          onClose={() => setDialog(null)}
        />
      )}
      {foldersEnabled && dialog?.kind === "move" && (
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
      {foldersEnabled && dialog?.kind === "merge" && (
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
      {foldersEnabled && dialog?.kind === "share" && (
        <FolderShareDialog
          folder={dialog.folder}
          onClose={() => setDialog(null)}
        />
      )}
      {foldersEnabled && dialog?.kind === "trash" && (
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
    </section>
  );
}
