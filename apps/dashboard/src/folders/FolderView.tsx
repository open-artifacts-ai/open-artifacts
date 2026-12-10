import { type Folder, PublishResultSchema, R } from "@oa/shared";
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
  Plus,
  Search as SearchIcon,
  Upload,
} from "lucide-react";
import { type DragEvent, useEffect, useRef, useState } from "react";
import { ApiClientError, api } from "../api/client";
import {
  useFolder,
  useFolderChildren,
  useRestoreFolder,
  useTrashFolder,
} from "../api/folders";
import { useFlag } from "../api/useFlag";
import { artifactPermissions, useHosted } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { LoadError } from "../layout/LoadError";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import { LibraryItems } from "../library/LibraryItems";
import { SEARCH_DEBOUNCE_MS } from "../library/SearchBox";
import { Empty, GRID_MOBILE_SINGLE, H1, LIST, PAGE } from "../library/ui";
import { uniqueItems } from "../library/useInfinite";
import { useLibraryQuery } from "../library/useLibraryQuery";
import { useSearchQuery } from "../library/useSearchQuery";
import { ViewToggle } from "../library/ViewToggle";
import {
  type LibraryView,
  resolveLibraryView,
  writeStoredLibraryView,
} from "../library/viewPreference";
import { ConfirmDialog } from "../settings/ConfirmDialog";
import { sharedSpaceName } from "../spaces/label";
import { DropZone } from "../upload/DropZone";
import { markFresh, NEW_DOC_TOAST } from "../viewer/doc/fresh";
import { FolderChip } from "./FolderChip";
import { type DropTargetInfo, useFolderDnd } from "./FolderDndContext";
import { FolderMergeDialog } from "./FolderMergeDialog";
import { FolderMoveDialog } from "./FolderMoveDialog";
import { FolderNameDialog } from "./FolderNameDialog";
import { FolderShareDialog } from "./FolderShareDialog";
import { MemoryFolderView } from "./MemoryFolderView";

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
    if (!dnd.isDragging()) return;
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
    if (!dnd.isDragging()) return;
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

export function FolderView({ folderId }: { folderId: string }) {
  const me = useMe();
  const hosted = useHosted();
  const { spaces, personalSpaceId, soloPaused } = hosted;
  const foldersEnabled = useFlag("folders.enabled");
  const memoryEnabled = useFlag("memory.enabled");
  const dndMenuEnabled = useFlag("library.dnd_context_menu");
  const navigate = useNavigate();
  const s = useSearch({ strict: false }) as { view?: LibraryView };
  const view: LibraryView = resolveLibraryView(s.view);
  const setView = (next: LibraryView) => {
    writeStoredLibraryView(next);
    void navigate({
      to: "/f/$folderId",
      params: { folderId },
      search: (prev: Record<string, unknown>) => ({ ...prev, view: next }),
    } as never);
  };
  const qc = useQueryClient();
  const { isMobile } = useSidebar();
  const filePickerRef = useRef<HTMLInputElement>(null);

  const folderQ = useFolder(folderId);
  const folder = folderQ.data;
  const hiddenSealedFolder = Boolean(
    folder && folder.kind === "sealed" && !memoryEnabled,
  );
  const childrenQ = useFolderChildren(folderId, {
    enabled: folderQ.isSuccess && !hiddenSealedFolder,
  });
  const trashFolder = useTrashFolder();
  const restoreFolder = useRestoreFolder();

  const [dialog, setDialog] = useState<ActiveDialog | null>(null);
  const [mobileNewOpen, setMobileNewOpen] = useState(false);
  const [creatingDoc, setCreatingDoc] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [folderScoped, setFolderScoped] = useState(true);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [prevFolderId, setPrevFolderId] = useState(folderId);
  if (folderId !== prevFolderId) {
    setPrevFolderId(folderId);
    if (selecting) setSelecting(false);
    if (searchInput) setSearchInput("");
    if (debouncedQuery) setDebouncedQuery("");
    if (!folderScoped) setFolderScoped(true);
  }

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    const id = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [searchInput]);

  const isSearching = debouncedQuery.length > 0;
  const isBrowsingAllLibrary = foldersEnabled && !folderScoped && !isSearching;
  const searchQ = useSearchQuery(
    {
      q: debouncedQuery,
      folderId: folderScoped ? folderId : undefined,
    },
    {
      enabled:
        foldersEnabled &&
        folderQ.isSuccess &&
        !hiddenSealedFolder &&
        isSearching,
    },
  );
  const allLibraryQ = useLibraryQuery(
    { scope: "all" },
    {
      enabled: folderQ.isSuccess && !hiddenSealedFolder && isBrowsingAllLibrary,
    },
  );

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
        ? sharedSpaceName(spaceObj.name)
        : "Space";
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
  const hasFolderMenu = canRename || canMove || canShare || canTrash;
  const hasNewMenu = canCreateFolder || canCreatePage;

  const createNewPage = async () => {
    if (!folder || creatingDoc) return;
    setMobileNewOpen(false);
    if (docs !== "on") {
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
        <div className={view === "grid" ? GRID_MOBILE_SINGLE : LIST}>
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
  const pages = (() => {
    const seen = new Set<string>();
    const out = [];
    for (const p of childrenQ.data?.pages ?? []) {
      for (const a of p.items) {
        if (seen.has(a.id)) continue;
        seen.add(a.id);
        out.push(a);
      }
    }
    return out;
  })();
  const isEmpty =
    childrenQ.isSuccess && subfolders.length === 0 && pages.length === 0;
  const searchItems = uniqueItems(searchQ.data?.pages);
  const allLibraryItems = uniqueItems(allLibraryQ.data?.pages);
  const visibleSubfolders = !folderScoped
    ? []
    : isSearching
      ? subfolders.filter((s) =>
          s.name.toLowerCase().includes(debouncedQuery.toLowerCase()),
        )
      : subfolders;
  const displayedPages = isSearching
    ? searchItems
    : isBrowsingAllLibrary
      ? allLibraryItems
      : pages;
  const hasManageablePages = displayedPages.some(
    (a) => artifactPermissions(a, hosted).delete,
  );
  const showSelectToggle = selecting || hasManageablePages;

  if (memoryEnabled && folder.kind === "sealed") {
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
      />
    );
  }

  return (
    <section className={PAGE} data-folder-view={folder.id}>
      {/* Breadcrumb trail */}
      <nav
        aria-label="Breadcrumb"
        className="flex flex-wrap items-center gap-1 text-[length:var(--oa-text-sm)] text-muted-foreground"
      >
        <BreadcrumbDropLink
          href={spaceRootHref}
          label={spaceLabel}
          dropInfo={{
            folderId: null,
            name: spaceLabel,
            spaceId: folder.spaceId ?? null,
            readOnly: isDirectShare || !canMove,
          }}
          className="rounded-sm px-1 py-0.5 hover:bg-[var(--oa-surface-2)] hover:text-foreground"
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

      {/* Header bar: Folder name + overflow menu (Gap 1) + inline Select/Done + Grid/List picker + New menu (DoR v5 Section 5) */}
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
              <DropdownMenuContent align="start">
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
                {canTrash && (
                  <>
                    {(canRename || canMove || canShare) && (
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
        <div
          className="libv2-folder-actions ml-auto flex flex-none items-center gap-2"
          data-folder-actions=""
        >
          {showSelectToggle && (
            <button
              type="button"
              className={`libv2-btn libv2-btn-mob-xs${selecting ? " libv2-btn-accent-soft" : ""}`}
              aria-pressed={selecting}
              onClick={() => setSelecting((prev) => !prev)}
            >
              {selecting ? "Done" : "Select"}
            </button>
          )}
          <ViewToggle
            view={view}
            onView={setView}
            label="Folder layout"
            showLabels
            size="sm"
          />
          {hasNewMenu &&
            (isMobile ? (
              <button
                type="button"
                className="libv2-btn libv2-btn-primary libv2-btn-mob-xs"
                onClick={() => setMobileNewOpen(true)}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                New
              </button>
            ) : (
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
                      <DropdownMenuItem onSelect={triggerUpload}>
                        <Upload className="mr-2 size-4" aria-hidden="true" />
                        Upload a file
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            ))}
        </div>
      </div>

      {/* Folder-scoped search bar (DoR v5 Section 5 #s-folder; gated under folders.enabled) */}
      {foldersEnabled && (
        <search className="libv2-folder-search-bar" data-folder-search-bar="">
          <SearchIcon className="libv2-folder-search-icon" aria-hidden="true" />
          {folderScoped && (
            <span
              className="libv2-active-chip libv2-folder-scope-chip"
              data-folder-scope-chip=""
            >
              <FolderIcon
                className="libv2-folder-scope-chip-ic"
                aria-hidden="true"
              />
              <span className="libv2-active-chip-lbl">in: {folder.name}</span>
              <button
                type="button"
                className="libv2-active-chip-rm"
                aria-label="Remove folder scope to search all of Library"
                onClick={() => {
                  setFolderScoped(false);
                  searchInputRef.current?.focus();
                }}
              >
                ×
              </button>
            </span>
          )}
          <input
            ref={searchInputRef}
            type="text"
            className="libv2-folder-search-input text-[12.5px]"
            data-folder-search-input=""
            value={searchInput}
            placeholder={
              folderScoped
                ? isMobile
                  ? "Search..."
                  : `Search inside ${folder.name}...`
                : "Searching all of Library..."
            }
            aria-label={
              folderScoped
                ? `Search inside ${folder.name}`
                : "Search all of Library"
            }
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Backspace" && searchInput === "" && folderScoped) {
                e.preventDefault();
                setFolderScoped(false);
              } else if (e.key === "Enter") {
                e.preventDefault();
                setDebouncedQuery(searchInput.trim());
              } else if (e.key === "Escape" && searchInput) {
                e.preventDefault();
                setSearchInput("");
                setDebouncedQuery("");
              }
            }}
          />
          {searchInput && (
            <button
              type="button"
              className="libv2-btn libv2-btn-ghost libv2-btn-xs libv2-folder-clear-search"
              aria-label="Clear search"
              onClick={() => {
                setSearchInput("");
                setDebouncedQuery("");
                searchInputRef.current?.focus();
              }}
            >
              ×
            </button>
          )}
          {!folderScoped && (
            <button
              type="button"
              className="libv2-btn libv2-btn-ghost libv2-btn-xs libv2-folder-restore-scope"
              data-folder-restore-scope=""
              onClick={() => {
                setFolderScoped(true);
                searchInputRef.current?.focus();
              }}
            >
              Scope to folder
            </button>
          )}
        </search>
      )}

      {/* Hidden DropZone wired to this folder so drag-and-drop and "Upload a file" file into this folder */}
      {canCreatePage && (
        <DropZone
          allowed={canCreatePage}
          spaceId={folder.spaceId}
          folderId={folder.id}
          folderName={folder.name}
          filePickerRef={filePickerRef}
        />
      )}

      {/* Children loading / error / empty / lists (or live inline search / all-Library results) */}
      {folderScoped && !isSearching && childrenQ.isError && (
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

      {folderScoped && !isSearching && childrenQ.isPending && (
        <div
          className={view === "grid" ? GRID_MOBILE_SINGLE : LIST}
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

      {folderScoped && !isSearching && isEmpty && (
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

      {visibleSubfolders.length > 0 && (
        <div className="grid gap-[var(--oa-space-2)]" data-nested-folders="">
          <h2 className="m-0 text-[length:var(--oa-text-xs)] font-medium tracking-wide text-muted-foreground uppercase">
            Folders
          </h2>
          <ul
            aria-label="Subfolders"
            className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-[var(--oa-space-2)] p-0 max-[860px]:grid-cols-[repeat(auto-fill,minmax(150px,1fr))]"
          >
            {visibleSubfolders.map((sub) =>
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

      {isBrowsingAllLibrary && allLibraryQ.isError && (
        <LoadError
          title="Couldn't load Library pages."
          error={allLibraryQ.error}
          onRetry={() =>
            void (allLibraryQ.isFetchNextPageError
              ? allLibraryQ.fetchNextPage()
              : allLibraryQ.refetch())
          }
        />
      )}

      {isBrowsingAllLibrary &&
        allLibraryQ.isPending &&
        !allLibraryQ.isError && (
          <div
            className={view === "grid" ? GRID_MOBILE_SINGLE : LIST}
            role="status"
            aria-busy="true"
            aria-label="Loading Library pages"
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

      {isBrowsingAllLibrary &&
        allLibraryQ.isSuccess &&
        allLibraryItems.length === 0 && (
          <div className="libv2-state-card" data-folder-search-empty="">
            <h2>No pages in Library</h2>
            <p>
              Scope back to {folder.name} or create a new page to get started.
            </p>
            <div className="flex flex-wrap justify-center gap-2">
              <button
                type="button"
                className="libv2-btn libv2-btn-xs"
                onClick={() => {
                  setFolderScoped(true);
                  searchInputRef.current?.focus();
                }}
              >
                Scope to folder
              </button>
            </div>
          </div>
        )}

      {isSearching && searchQ.isError && (
        <LoadError
          title="Couldn't search pages."
          error={searchQ.error}
          onRetry={() =>
            void (searchQ.isFetchNextPageError
              ? searchQ.fetchNextPage()
              : searchQ.refetch())
          }
        />
      )}

      {isSearching && searchQ.isPending && !searchQ.isError && (
        <div
          className={view === "grid" ? GRID_MOBILE_SINGLE : LIST}
          role="status"
          aria-busy="true"
          aria-label="Searching pages"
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

      {isSearching &&
        searchQ.isSuccess &&
        searchItems.length === 0 &&
        visibleSubfolders.length === 0 && (
          <div className="libv2-state-card" data-folder-search-empty="">
            <h2>
              {folderScoped
                ? `No matching pages in ${folder.name}`
                : "No matching pages in Library"}
            </h2>
            <p>
              {folderScoped
                ? "Try a different search term, or remove the folder chip to search all of Library."
                : "Try a different search term or clear your search."}
            </p>
            <div className="flex flex-wrap justify-center gap-2">
              {folderScoped && (
                <button
                  type="button"
                  className="libv2-btn libv2-btn-xs"
                  onClick={() => {
                    setFolderScoped(false);
                    searchInputRef.current?.focus();
                  }}
                >
                  Search all of Library
                </button>
              )}
              <button
                type="button"
                className="libv2-btn libv2-btn-ghost libv2-btn-xs"
                onClick={() => {
                  setSearchInput("");
                  setDebouncedQuery("");
                  searchInputRef.current?.focus();
                }}
              >
                Clear search
              </button>
            </div>
          </div>
        )}

      {(displayedPages.length > 0 || selecting) && (
        <LibraryItems
          key={folder.id}
          items={displayedPages}
          view={view}
          meId={meId}
          showSpace={!folderScoped}
          currentFolderId={folderScoped && !isSearching ? folder.id : undefined}
          currentFolderName={
            folderScoped && !isSearching ? folder.name : undefined
          }
          folderSealed={
            folderScoped && !isSearching && folder.kind === "sealed"
          }
          mobileSingleColumn
          selecting={selecting}
          onSelectingChange={setSelecting}
          heading={
            !folderScoped ? (
              <h2 className="m-0 text-[length:var(--oa-text-xs)] font-medium tracking-wide text-muted-foreground uppercase">
                Pages across all of Library
              </h2>
            ) : isSearching ? (
              <h2 className="m-0 text-[length:var(--oa-text-xs)] font-medium tracking-wide text-muted-foreground uppercase">
                {`Pages in ${folder.name}`}
              </h2>
            ) : subfolders.length > 0 ? (
              <h2 className="m-0 text-[length:var(--oa-text-xs)] font-medium tracking-wide text-muted-foreground uppercase">
                Pages
              </h2>
            ) : undefined
          }
        />
      )}

      {folderScoped && !isSearching && childrenQ.hasNextPage && (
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

      {isBrowsingAllLibrary && allLibraryQ.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="justify-self-start"
          disabled={allLibraryQ.isFetchingNextPage}
          onClick={() => void allLibraryQ.fetchNextPage()}
        >
          {allLibraryQ.isFetchingNextPage ? "Loading…" : "Load more"}
        </Button>
      )}

      {isSearching && searchQ.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="justify-self-start"
          disabled={searchQ.isFetchingNextPage}
          onClick={() => void searchQ.fetchNextPage()}
        >
          {searchQ.isFetchingNextPage ? "Loading…" : "Load more"}
        </Button>
      )}

      {/* Mobile bottom sheet for the New menu (Gap 1) */}
      {foldersEnabled && mobileNewOpen && hasNewMenu && (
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
