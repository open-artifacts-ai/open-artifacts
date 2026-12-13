import {
  type ArtifactSummary,
  AUTH,
  PdfExportResultSchema,
  R,
  viewerPath,
} from "@oa/shared";
import { FormatIcon } from "@oa/ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Button as ShButton,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  ArrowLeft,
  ChevronDown,
  Lock,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { ApiClientError, api } from "../api/client";
import { useDeleteArtifact, useVersionInfo } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useCan, useHosted } from "../auth/permissions";
import { FolderMoveDialog } from "../folders/FolderMoveDialog";
import { ForYouBell } from "../foryou/ForYou";
import { useMuteToggle } from "../foryou/muteToggle";
import { OpenInApp, useHasHandoff } from "../handoff/Handoff";
import { toast } from "../layout/toast";
import { AppLink } from "../library/AppLink";
import { canMoveArtifactToFolder } from "../library/LibraryItems";
import { ConfirmDialog } from "../settings/ConfirmDialog";
import { CopyDialog } from "./CopyDialog";
import { usePhone } from "./comments/surfaces";
import { PenIcon } from "./InlineEditBanner";
import { VersionsDot } from "./LiveChip";
import {
  PublisherLine,
  usePictureOnly,
  usePublisherStage,
} from "./PublisherLine";
import { VERSIONS_PANEL_ID } from "./panels/Versions";
import { fullPath } from "./paths";
import { publisherFor } from "./publisher";
import { EditableTitle } from "./TitleBar";
import { TXT, VisibilityBadge } from "./ui";
import { useOfferUndo } from "./useOfferUndo";
import { versionDate } from "./versionDate";

const B1 = "h-[26px] px-2 text-[length:12px] font-medium";
const B2 = "h-[30px] px-2.5 text-[length:var(--oa-text-sm)]";

export function TopNavV2({
  artifact,
  version,
  explicitVersion,
  authed,
  onShare,
  onPrint,
  versionsOpen,
  onVersions,
  live,
  newer = false,
  gone = false,
  comments,
  asks,
  org = "",
  outsider = false,
  properties,
  meId = null,
  onRequestSignatures,
  docMode,
  inlineEdit,
  titleReadOnly = false,
  freshTitle = false,
  onFreshTitleEnter,
  onAttachments,
}: {
  /** #4505: opens the Attachments panel tab; present only when artifacts.attachments is on. */
  onAttachments?: () => void;
  inlineEdit?: { active: boolean; onToggle: () => void; disabled?: boolean };
  docMode?: ReactNode;
  onRequestSignatures?: () => void;
  titleReadOnly?: boolean;
  freshTitle?: boolean;
  onFreshTitleEnter?: () => void;
  meId?: string | null;
  org?: string;
  outsider?: boolean;
  asks?: { count: number; onClick: () => void; inPanel?: boolean };
  comments?: {
    open: number;
    expanded: boolean;
    onClick: () => void;
    selecting?: boolean;
  };
  properties?: { open: boolean; onClick: () => void };
  artifact: ArtifactSummary;
  version: number;
  explicitVersion: boolean;
  authed: boolean;
  onShare: () => void;
  onPrint: () => void;
  versionsOpen: boolean;
  onVersions: () => void;
  live?: ReactNode;
  newer?: boolean;
  gone?: boolean;
}) {
  const phone = usePhone();
  const handoff = useHasHandoff() && authed;
  const navigate = useNavigate();
  const router = useRouter();
  const del = useDeleteArtifact(artifact.id);
  const offerUndo = useOfferUndo();
  const [confirm, setConfirm] = useState(false);
  const [copying, setCopying] = useState(false);
  const [movingFolder, setMovingFolder] = useState(false);
  const [editingTitle, setEditingTitle] = useState(freshTitle);
  const hosted = useHosted();
  const foldersEnabled = useFlag("folders.enabled");
  const canMoveFolder =
    foldersEnabled &&
    authed &&
    !outsider &&
    canMoveArtifactToFolder(
      artifact,
      hosted,
      meId ?? undefined,
      Boolean(artifact.folderSealed),
    );
  const can = useCan(artifact);
  const memoryEnabled = useFlag("memory.enabled");
  const isMemoryLocked = memoryEnabled && Boolean(artifact.folderSealed);
  const canShare =
    authed && !outsider && (can.share || can.setVisibility || isMemoryLocked);
  const canDelete = authed && can.delete;
  const canCreate =
    authed && !outsider && hosted.cap === null && !hosted.soloPaused;
  const relinkFlag = useFlag("artifacts.relink_agent");
  const canRelink =
    authed && !outsider && can.edit && !isMemoryLocked && relinkFlag;

  const info = useVersionInfo(artifact.id, version).data;
  const publisher = info
    ? publisherFor(
        info,
        { outsider: outsider || !authed, meId, signedOut: !authed },
        artifact.currentVersion,
      )
    : null;
  const pictureOnly = usePictureOnly();
  const bar2Left = useRef<HTMLDivElement>(null);
  const bar2Right = useRef<HTMLDivElement>(null);
  const bar2 = useRef<HTMLDivElement>(null);
  const [sheet, setSheet] = useState(false);
  const mobilePublisher = useRef<HTMLButtonElement>(null);
  const pStage = usePublisherStage(
    bar2,
    bar2Left,
    bar2Right,
    pictureOnly,
    [
      artifact.title,
      artifact.visibility,
      org,
      version,
      publisher?.agent?.name ?? publisher?.person.id ?? "",
    ].join("|"),
  );

  const slidesOn = useFlag("slides.enabled");
  const rawFormat =
    info?.format ??
    (version === artifact.currentVersion ? artifact.format : undefined);
  const iconFormat = rawFormat === "slides" && !slidesOn ? "html" : rawFormat;
  const entry = info?.entry;

  const next = viewerPath(artifact.id, explicitVersion ? version : undefined);
  const full = fullPath(artifact.id);
  const openFull = () => window.open(full, "_blank", "noopener");
  const go = (to: string) => void navigate({ to: to as string });

  const suffix =
    version === artifact.currentVersion
      ? "Current"
      : info
        ? versionDate(info.createdAt)
        : "";
  const verLabel = `v${version}${suffix ? ` · ${suffix}` : ""}`;

  const waiting = !!comments && !!asks && asks.count > 0;
  const pill = waiting && !asks.inPanel && !phone;
  const mobilePill = waiting && !asks.inPanel && phone;
  const goldComments =
    phone && waiting && !asks.inPanel && !comments?.selecting;
  const asksLabel = `${asks?.count ?? 0} ask${asks?.count === 1 ? "" : "s"} for you`;
  const canRename = authed && !outsider && can.edit && !gone && !titleReadOnly;

  const isOlder = version !== artifact.currentVersion;
  const v1 = useVersionInfo(
    artifact.id,
    1,
    authed && !phone && sheet && version !== 1,
  ).data;
  const firstPublisher =
    version === 1 && info
      ? { person: info.createdBy, createdAt: info.createdAt }
      : v1
        ? { person: v1.createdBy, createdAt: v1.createdAt }
        : { person: artifact.owner, createdAt: artifact.createdAt };

  const deleting = useRef(false);
  const deleted = useRef(false);

  const back = () => {
    let sameSite = false;
    try {
      sameSite =
        !!document.referrer &&
        new URL(document.referrer).origin === location.origin;
    } catch {
      sameSite = false;
    }
    if (router.history.canGoBack() || sameSite) router.history.back();
    else go("/");
  };

  const pageMute = useMuteToggle(
    authed && !outsider ? { kind: "page", id: artifact.id } : null,
    artifact.title,
  );
  const pdfExportEnabled =
    useFlag("artifacts.pdf_export") && artifact.format !== "design";
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const downloadPdf = async () => {
    if (downloadingPdf) return;
    setDownloadingPdf(true);
    try {
      const result = await api.send(
        "POST",
        R.artifactPdf(artifact.id),
        { version },
        PdfExportResultSchema,
      );
      const res = await fetch(result.url);
      if (!res.ok) {
        let msg = "Could not export PDF.";
        try {
          const err = (await res.json()) as {
            error?: { code?: string; message?: string };
          };
          if (err?.error?.code === "not_configured")
            msg = "PDF export is not configured on this instance.";
          else if (err?.error?.message) msg = err.error.message;
        } catch {
          /* non-JSON */
        }
        toast({ title: msg, tone: "danger" });
        return;
      }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `${artifact.title?.trim() || `${artifact.id}-v${version}`}.pdf`;
      a.click();
      URL.revokeObjectURL(blobUrl);
    } catch (e) {
      const msg =
        e instanceof ApiClientError ? e.message : "Could not export PDF.";
      toast({ title: msg, tone: "danger" });
    } finally {
      setDownloadingPdf(false);
    }
  };

  const items: (
    | "separator"
    | {
        label: string;
        danger?: boolean;
        disabled?: boolean;
        onSelect: () => void;
      }
  )[] = [
    { label: "Print / Save as PDF", disabled: gone, onSelect: onPrint },
    ...(pdfExportEnabled
      ? [
          {
            label: downloadingPdf ? "Exporting PDF..." : "Download PDF",
            disabled: gone || downloadingPdf,
            onSelect: () => void downloadPdf(),
          },
        ]
      : []),
    {
      label: "Copy link",
      onSelect: () =>
        void navigator.clipboard
          ?.writeText(
            location.origin +
              (artifact.format === "design" ? next : viewerPath(artifact.id)),
          )
          .then(
            () => toast({ title: "Link copied", tone: "success" }),
            () => {},
          ),
    },
    {
      label: "Copy full-screen link",
      onSelect: () =>
        void navigator.clipboard?.writeText(location.origin + full).then(
          () => toast({ title: "Full-screen link copied", tone: "success" }),
          () => {},
        ),
    },
    ...(authed && onRequestSignatures
      ? [
          {
            label: "Request signatures",
            disabled: gone,
            onSelect: onRequestSignatures,
          },
        ]
      : []),
    ...(authed && canCreate
      ? [
          {
            label: "Make a copy",
            disabled: gone,
            onSelect: () => setCopying(true),
          },
        ]
      : []),
    ...(canMoveFolder
      ? [
          {
            label: "Move to folder...",
            disabled: gone,
            onSelect: () => setMovingFolder(true),
          },
        ]
      : []),
    ...(authed && entry
      ? [
          {
            label: "Download entry",
            onSelect: () => {
              const a = document.createElement("a");
              a.href = R.versionFile(artifact.id, version, entry);
              a.download = entry.split("/").pop() ?? entry;
              a.click();
            },
          },
        ]
      : []),
    ...(pageMute.available && pageMute.loaded
      ? [
          {
            label: pageMute.muted ? "Muted · Unmute" : "Mute",
            onSelect: pageMute.toggle,
          },
        ]
      : []),
    ...(canDelete
      ? [
          "separator" as const,
          { label: "Delete", danger: true, onSelect: () => setConfirm(true) },
        ]
      : []),
  ];

  const breadcrumb = artifact.folderBreadcrumb ?? [];
  const leafFolder = artifact.folder;

  return (
    <>
      {/* Bar 1: 36px navigation/mode bar */}
      <div
        className="flex h-9 items-center justify-between gap-3 border-0 border-b border-[var(--oa-divider)] bg-[var(--oa-chrome)] px-3.5 max-[600px]:hidden"
        data-topnav-bar1=""
      >
        <nav
          className="flex min-w-0 items-center gap-[5px] text-[length:12.5px]"
          aria-label="Breadcrumb"
        >
          {!outsider && (
            <>
              <AppLink
                href="/"
                className="font-semibold whitespace-nowrap text-foreground"
              >
                Open Artifacts
              </AppLink>
              <span
                className="text-muted-foreground/50 shrink-0"
                aria-hidden="true"
              >
                /
              </span>
              <AppLink
                href="/"
                className="shrink-0 whitespace-nowrap text-muted-foreground hover:text-foreground"
              >
                Library
              </AppLink>
              {breadcrumb.map((f) => (
                <span key={f.id} className="contents">
                  <span
                    className="text-muted-foreground/50 shrink-0"
                    aria-hidden="true"
                  >
                    /
                  </span>
                  <AppLink
                    href={`/f/${encodeURIComponent(f.id)}`}
                    className="truncate whitespace-nowrap text-muted-foreground hover:text-foreground"
                  >
                    {f.name}
                  </AppLink>
                </span>
              ))}
              {leafFolder &&
                !breadcrumb.some((b) => b.id === leafFolder.id) && (
                  <>
                    <span
                      className="text-muted-foreground/50 shrink-0"
                      aria-hidden="true"
                    >
                      /
                    </span>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          className="inline-flex max-w-[160px] items-center gap-1 truncate whitespace-nowrap text-muted-foreground hover:text-foreground"
                        >
                          <span className="truncate">{leafFolder.name}</span>
                          <ChevronDown
                            className="size-3 shrink-0 opacity-70"
                            aria-hidden="true"
                          />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start">
                        <DropdownMenuItem
                          onSelect={() =>
                            go(`/f/${encodeURIComponent(leafFolder.id)}`)
                          }
                        >
                          Open folder
                        </DropdownMenuItem>
                        {canMoveFolder && (
                          <DropdownMenuItem
                            disabled={gone}
                            onSelect={() => setMovingFolder(true)}
                          >
                            Move to folder...
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </>
                )}
            </>
          )}
        </nav>

        <div className="flex shrink-0 items-center gap-[3px]">
          {live}
          {isOlder && (
            <ShButton
              variant="outline"
              size="xs"
              className={`${B1} border-[var(--oa-accent-border)] bg-[var(--oa-accent-soft)] font-semibold text-[var(--oa-accent)]`}
              onClick={() =>
                void navigate({
                  to: viewerPath(artifact.id) as string,
                })
              }
            >
              v{artifact.currentVersion} available
            </ShButton>
          )}
          {authed && (
            <ShButton
              variant="outline"
              size="xs"
              className={`${B1} ${isOlder ? "border-[var(--oa-warning)] bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]" : ""}`}
              aria-label={`Version: ${verLabel}`}
              aria-expanded={versionsOpen}
              aria-controls={versionsOpen ? VERSIONS_PANEL_ID : undefined}
              data-versions-chip
              disabled={gone}
              onClick={onVersions}
            >
              {verLabel}
              <ChevronDown
                className="size-3 shrink-0 opacity-70"
                aria-hidden="true"
              />
              {newer && !gone && <VersionsDot />}
            </ShButton>
          )}
          {inlineEdit && (
            <ShButton
              variant="outline"
              size="xs"
              className={`${B1} ${inlineEdit.active ? "border-[var(--oa-accent-border)] bg-[var(--oa-accent-soft)] font-semibold text-[var(--oa-accent)]" : ""}`}
              aria-label="Edit artifact"
              aria-pressed={inlineEdit.active}
              disabled={gone || inlineEdit.disabled}
              onClick={inlineEdit.onToggle}
            >
              <PenIcon className="size-3" />
              {inlineEdit.active ? "Editing" : "Edit"}
            </ShButton>
          )}
          <div
            className="mx-[3px] h-[15px] w-px shrink-0 bg-[var(--oa-divider)]"
            aria-hidden="true"
          />
          {handoff && !phone && <OpenInApp title={artifact.title} />}
          {authed && <ForYouBell className="size-[26px]" />}
          {gone ? (
            <ShButton
              variant="ghost"
              size="xs"
              className={B1}
              disabled
              aria-label="Full screen"
            >
              <Maximize2 className="size-3" aria-hidden="true" />
            </ShButton>
          ) : (
            <ShButton
              asChild
              variant="ghost"
              size="xs"
              className={`${B1} text-muted-foreground hover:text-foreground`}
            >
              <a
                href={full}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Open full screen"
              >
                <Maximize2 className="size-3" aria-hidden="true" />
              </a>
            </ShButton>
          )}
        </div>
      </div>

      {/* Bar 2: 48px identity/collaboration bar */}
      <div
        ref={bar2}
        className="flex h-12 items-center gap-3 border-0 border-b border-border bg-card px-3.5 max-[600px]:hidden"
        data-topnav-bar2=""
      >
        <div ref={bar2Left} className="flex min-w-0 flex-1 items-center gap-2">
          {iconFormat && (
            <FormatIcon
              format={iconFormat}
              decorative={iconFormat === "slides"}
            />
          )}
          {canRename && !phone ? (
            <EditableTitle
              artifact={artifact}
              editing={editingTitle}
              onEditingChange={setEditingTitle}
              fresh={freshTitle}
              onFreshEnter={onFreshTitleEnter}
            />
          ) : (
            <TooltipProvider delayDuration={400} disableHoverableContent>
              <Tooltip>
                <TooltipTrigger asChild>
                  <h1 className="min-w-0 truncate text-[length:15.5px] font-semibold leading-tight tracking-tight">
                    {artifact.title}
                  </h1>
                </TooltipTrigger>
                <TooltipContent
                  side="bottom"
                  align="start"
                  collisionPadding={8}
                  className="max-w-[min(480px,calc(100vw-32px))] break-words"
                >
                  {artifact.title}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          <VisibilityBadge visibility={artifact.visibility} org={org} />
          {publisher && (
            <PublisherLine
              p={publisher}
              first={firstPublisher}
              phone={phone}
              phoneAnchor={mobilePublisher}
              stage={pStage}
              signedIn={authed}
              artifact={artifact}
              org={org}
              open={sheet}
              onOpenChange={setSheet}
              canSeeVersions={authed && !outsider}
              canRelink={canRelink}
              onVersions={() => {
                if (!versionsOpen) onVersions();
              }}
            />
          )}
        </div>

        <div ref={bar2Right} className="flex shrink-0 items-center gap-[5px]">
          {docMode}
          {pill && (
            <ShButton
              variant="outline"
              size="xs"
              data-asks-for-you
              aria-label={asksLabel}
              className={`${B2} border-0 bg-[var(--oa-warning-soft)] font-semibold text-[var(--oa-warning)] shadow-[inset_0_0_0_1px_var(--oa-warning)] hover:bg-[var(--oa-warning-soft)] hover:text-[var(--oa-warning)] dark:bg-[var(--oa-warning-soft)] dark:hover:bg-[var(--oa-warning-soft)]`}
              disabled={gone}
              onClick={asks?.onClick}
            >
              {asks?.count} ask{asks?.count === 1 ? "" : "s"} for you
            </ShButton>
          )}
          {comments && (
            <ShButton
              variant="outline"
              size="xs"
              className={`${B2} ${
                comments.selecting
                  ? "border-[var(--oa-accent)] bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)] hover:bg-[var(--oa-accent-soft)]"
                  : goldComments
                    ? `border-[var(--oa-warning)] bg-[var(--oa-warning)] font-semibold text-[var(--oa-surface)] hover:bg-[var(--oa-warning)] dark:bg-[var(--oa-warning)] dark:hover:bg-[var(--oa-warning)]`
                    : ""
              }`}
              aria-label={
                goldComments
                  ? asksLabel
                  : comments.selecting
                    ? "Comment on selection"
                    : comments.open > 0
                      ? `Comments, ${comments.open} open`
                      : "Comments"
              }
              aria-expanded={
                comments.selecting || goldComments
                  ? undefined
                  : comments.expanded
              }
              data-asks-for-you={goldComments ? "" : undefined}
              disabled={gone}
              data-oa-keep-selection=""
              onClick={goldComments && asks ? asks.onClick : comments.onClick}
            >
              {comments.selecting ? (
                <MessageSquarePlus aria-hidden="true" className="size-3.5" />
              ) : (
                <MessageSquare aria-hidden="true" className="size-3.5" />
              )}
              {goldComments && asks
                ? `${asks.count} ask${asks.count === 1 ? "" : "s"}`
                : comments.selecting
                  ? "Comment on selection"
                  : "Comments"}{" "}
              {!comments.selecting && !goldComments && comments.open > 0 && (
                <span className="rounded-full bg-primary px-1.5 text-[length:var(--oa-text-xs)] text-primary-foreground">
                  {comments.open}
                </span>
              )}
            </ShButton>
          )}
          {canShare && (
            <ShButton
              size="xs"
              variant={isMemoryLocked ? "outline" : "default"}
              className={B2}
              disabled={gone}
              data-memory-share-locked-btn={isMemoryLocked ? "" : undefined}
              onClick={onShare}
            >
              {isMemoryLocked && (
                <Lock className="size-3 flex-none" aria-hidden="true" />
              )}
              Share
            </ShButton>
          )}
          {authed ? (
            <TooltipProvider>
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                      <ShButton
                        variant="outline"
                        size="xs"
                        className={B2}
                        aria-label="More actions"
                      >
                        &bull;&bull;&bull;
                      </ShButton>
                    </DropdownMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent>More actions</TooltipContent>
                </Tooltip>
                <DropdownMenuContent align="end" className={TXT}>
                  {properties && (
                    <DropdownMenuItem
                      disabled={gone}
                      onSelect={properties.onClick}
                    >
                      Properties
                    </DropdownMenuItem>
                  )}
                  {properties && <DropdownMenuSeparator />}
                  {items.map((it) =>
                    it === "separator" ? (
                      <DropdownMenuSeparator key="separator" />
                    ) : (
                      <DropdownMenuItem
                        key={it.label}
                        variant={it.danger ? "destructive" : "default"}
                        disabled={it.disabled}
                        onSelect={it.onSelect}
                      >
                        {it.label}
                      </DropdownMenuItem>
                    ),
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </TooltipProvider>
          ) : (
            <ShButton
              asChild
              size="xs"
              className={`${B2} text-primary-foreground hover:text-primary-foreground`}
            >
              <a href={`${AUTH.login}?next=${encodeURIComponent(next)}`}>
                Log in
              </a>
            </ShButton>
          )}
        </div>
      </div>

      {/* Mobile: single compact bar (phones, below 600px) */}
      <div
        className="flex flex-col gap-1.5 border-0 border-b border-border bg-card px-3 py-2 min-[601px]:hidden"
        data-topnav-mobile=""
      >
        <div
          className={`flex min-w-0 items-center ${handoff ? "gap-[5px]" : "gap-[7px]"}`}
        >
          {!outsider && (
            <ShButton
              variant="ghost"
              size="icon"
              className="-ml-1.5 size-8 shrink-0"
              aria-label="Back"
              onClick={back}
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
            </ShButton>
          )}
          {iconFormat && !handoff && <FormatIcon format={iconFormat} />}
          {/* #4589: one EditableTitle at a time, in whichever bar shows (both are mounted; CSS hides one). */}
          {canRename && phone ? (
            <EditableTitle
              artifact={artifact}
              editing={editingTitle}
              onEditingChange={setEditingTitle}
              fresh={freshTitle}
              onFreshEnter={onFreshTitleEnter}
              compact
            />
          ) : (
            <h1 className="min-w-0 flex-1 truncate text-[length:14.5px] font-semibold leading-tight">
              {artifact.title}
            </h1>
          )}
          {handoff && (
            <VisibilityBadge
              visibility={artifact.visibility}
              org={org}
              iconOnly
            />
          )}
          {publisher && (
            <button
              type="button"
              className="size-[22px] shrink-0 rounded-md"
              style={{
                background: "#9f2950",
                color: "#fff",
                display: "grid",
                placeItems: "center",
                fontSize: 11,
                border: 0,
                cursor: "pointer",
                padding: 0,
              }}
              ref={mobilePublisher}
              onClick={() => setSheet(true)}
              aria-label={`Published by ${publisher.person.name ?? "agent"}`}
            >
              {(publisher.person.name ?? "?")[0].toUpperCase()}
            </button>
          )}
          {phone && handoff && !editingTitle && (
            <>
              <OpenInApp title={artifact.title} />
              <ForYouBell className="size-[26px]" />
            </>
          )}
        </div>
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1">
            {mobilePill && (
              <ShButton
                variant="outline"
                size="xs"
                data-asks-for-you
                aria-label={asksLabel}
                className="h-[26px] border-0 bg-[var(--oa-warning-soft)] px-2 text-[length:12px] font-semibold text-[var(--oa-warning)] shadow-[inset_0_0_0_1px_var(--oa-warning)]"
                disabled={gone}
                onClick={asks?.onClick}
              >
                {asks?.count} ask{asks?.count === 1 ? "" : "s"}
              </ShButton>
            )}
            {comments && (
              <ShButton
                variant="outline"
                size="xs"
                className={`h-[26px] gap-1 px-2 text-[length:12px] ${comments.expanded ? "bg-accent" : ""}`}
                aria-label={
                  comments.open > 0
                    ? `Comments, ${comments.open} open`
                    : "Comments"
                }
                aria-expanded={comments.expanded}
                data-topnav-mobile-comments=""
                data-oa-keep-selection=""
                disabled={gone}
                onClick={comments.onClick}
              >
                <MessageSquare aria-hidden="true" className="size-3.5" />
                {comments.open > 0 && (
                  <span className="rounded-full bg-primary px-1.5 text-[length:var(--oa-text-xs)] text-primary-foreground">
                    {comments.open}
                  </span>
                )}
              </ShButton>
            )}
            {authed && (
              <ShButton
                variant="outline"
                size="xs"
                className={`h-[26px] px-2 text-[length:12px] ${isOlder ? "border-[var(--oa-warning)] bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]" : ""}`}
                aria-expanded={versionsOpen}
                data-versions-chip
                disabled={gone}
                onClick={onVersions}
              >
                v{version}
                <ChevronDown className="size-3 opacity-70" aria-hidden="true" />
              </ShButton>
            )}
          </div>
          <div className="flex items-center gap-1">
            {canShare && (
              <ShButton
                size="xs"
                variant={isMemoryLocked ? "outline" : "default"}
                className="h-[26px] px-2 text-[length:12px]"
                disabled={gone}
                onClick={onShare}
              >
                Share
              </ShButton>
            )}
            {/* #4505: signed-out viewers get the menu too (Full screen, Print, Copy link); the auth-only items are already absent from `items`. */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <ShButton
                  variant="outline"
                  size="xs"
                  className="h-[26px] px-2 text-[length:12px]"
                  aria-label="More actions"
                >
                  &bull;&bull;&bull;
                </ShButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={TXT}>
                {inlineEdit && (
                  <DropdownMenuItem
                    disabled={gone || inlineEdit.disabled}
                    onSelect={inlineEdit.onToggle}
                  >
                    {inlineEdit.active ? "Finish editing" : "Edit"}
                  </DropdownMenuItem>
                )}
                {onAttachments && (
                  <DropdownMenuItem disabled={gone} onSelect={onAttachments}>
                    Attachments
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem disabled={gone} onSelect={openFull}>
                  Full screen
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {items.map((it) =>
                  it === "separator" ? (
                    <DropdownMenuSeparator key="separator" />
                  ) : (
                    <DropdownMenuItem
                      key={it.label}
                      variant={it.danger ? "destructive" : "default"}
                      disabled={it.disabled}
                      onSelect={it.onSelect}
                    >
                      {it.label}
                    </DropdownMenuItem>
                  ),
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            {authed && !(phone && handoff) && (
              <ForYouBell className="size-[26px]" />
            )}
            {!authed && (
              <ShButton
                asChild
                size="xs"
                className="h-[26px] px-2 text-[length:12px] text-primary-foreground hover:text-primary-foreground"
              >
                <a href={`${AUTH.login}?next=${encodeURIComponent(next)}`}>
                  Log in
                </a>
              </ShButton>
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Delete artifact?"
        body={<p>"{artifact.title}" will be recoverable for 30 days.</p>}
        confirm="Delete"
        danger
        pending="Deleting..."
        busy={del.isPending}
        onConfirm={() => {
          if (deleting.current) return;
          deleting.current = true;
          del.mutate(undefined, {
            onSuccess: () => {
              deleted.current = true;
              go("/");
              offerUndo(artifact.id);
            },
            onError: () => {
              deleting.current = false;
              toast({ title: "Couldn't delete", tone: "danger" });
            },
          });
        }}
      />
      <CopyDialog
        open={copying}
        onClose={() => setCopying(false)}
        artifact={artifact}
        version={version}
      />
      {canMoveFolder && movingFolder && (
        <FolderMoveDialog
          target={{
            kind: "artifact",
            id: artifact.id,
            name: artifact.title,
            spaceId: artifact.space?.id,
            spaceLabel:
              artifact.space?.kind === "shared"
                ? artifact.space.name
                : "My Artifacts",
            currentFolderId: artifact.folder?.id ?? null,
          }}
          onClose={() => setMovingFolder(false)}
        />
      )}
    </>
  );
}
