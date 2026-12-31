import {
  type ArtifactSummary,
  AUTH,
  type Capabilities,
  DOCS_UNIFY_MARKDOWN_FLAG,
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
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  ArrowLeft,
  Bell,
  BellOff,
  ChevronDown,
  Clock,
  Copy,
  Download,
  Ellipsis,
  ExternalLink,
  FileDown,
  FolderInput,
  Info,
  Link,
  Link2,
  type LucideIcon,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Pen,
  Printer,
  Signature,
  Trash2,
  X,
} from "lucide-react";
import {
  Fragment,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { ApiClientError, api } from "../api/client";
import { apiFetch } from "../api/dashboardBuild";
import { useViewerPin } from "../api/pins";
import { useDeleteArtifact, useVersionInfo } from "../api/queries";
import { useFlag, useKnownViewer } from "../api/useFlag";
import { ownAccessLabel, useCan, useHosted } from "../auth/permissions";
import { FolderMoveDialog } from "../folders/FolderMoveDialog";
import { ForYouBell } from "../foryou/ForYou";
import { useMuteToggle } from "../foryou/muteToggle";
import { OpenInApp, useHasHandoff } from "../handoff/Handoff";
import { personName } from "../layout/person";
import { toast } from "../layout/toast";
import { UserAvatar } from "../layout/UserAvatar";
import { AppLink } from "../library/AppLink";
import { canMoveArtifactToFolder } from "../library/LibraryItems";
import { PinMenuItem, PinnedBadge } from "../library/Pins";
import { ConfirmDialog } from "../settings/ConfirmDialog";
import { useAttachments } from "./attachments/useAttachments";
import { CopyDialog } from "./CopyDialog";
import { usePhone } from "./comments/surfaces";
import { type EmbeddedViewer, NavigateInTray } from "./EmbeddedViewer";
import { InboxReturn } from "./InboxReturn";
import { PenIcon } from "./InlineEditBanner";
import { ACCESS, Share } from "./panels/Share";
import {
  type PermissionRequestsUi,
  permissionsRequestedLabel,
} from "./permissionRequests";
import "./permissionRequests.css";
import "./topNavV2.css";
import {
  PublisherLine,
  usePictureOnly,
  usePublisherStage,
} from "./PublisherLine";
import { VERSIONS_PANEL_ID } from "./panels/Versions";
import { fullPath } from "./paths";
import { publisherFor } from "./publisher";
import {
  type MarkdownReadOnlyReason,
  ReadOnlyPill,
} from "./ReadOnlyMarkdownBanner";
import { EditableTitle } from "./TitleBar";
import { VisibilityBadge } from "./ui";
import type { Swapped } from "./useLiveVersions";
import { useOfferUndo } from "./useOfferUndo";

/** Brief auto-reload confirmation duration on the version chip (#5215 / #5214). */
export const UPDATED_CUE_MS = 4_000;

type Command = {
  label: string;
  icon: LucideIcon;
  disabled?: boolean;
  danger?: boolean;
  onSelect: () => void;
};

function VisibilityCue({
  visibility,
  org,
  iconOnly,
  viewOnly,
}: {
  visibility: ArtifactSummary["visibility"];
  org: string;
  iconOnly?: boolean;
  viewOnly: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const badge = (
    <VisibilityBadge visibility={visibility} org={org} iconOnly={iconOnly} />
  );
  useEffect(() => {
    if (!pinned) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && triggerRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest('[role="tooltip"], [data-slot="tooltip-content"]')
      )
        return;
      setPinned(false);
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setPinned(false);
      setOpen(false);
    };
    const onWindowBlur = () => {
      setPinned(false);
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [pinned]);
  if (!viewOnly) return badge;
  return (
    <TooltipProvider>
      <Tooltip
        open={open}
        onOpenChange={(next) => {
          if (pinned && !next) return;
          setOpen(next);
        }}
      >
        <TooltipTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            data-view-only-cue=""
            className="inline-flex shrink-0 cursor-default items-center rounded-sm border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            onPointerDown={(e) => {
              // Stop Radix TooltipTrigger from closing on touch/click press before onClick toggles pinned.
              if (e.pointerType === "touch" || e.pointerType === "pen")
                e.preventDefault();
            }}
            onClick={(e) => {
              e.preventDefault();
              setPinned((was) => {
                const next = !was;
                setOpen(next);
                return next;
              });
            }}
            onBlur={() => {
              setPinned(false);
              setOpen(false);
            }}
          >
            {badge}
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom" collisionPadding={8}>
          You can view this, but you can't change its data.
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function TopNavV2({
  embedded,
  artifact,
  version,
  explicitVersion,
  markdownReadOnlyReason,
  authed,
  shareOpen,
  onShare,
  usedCaps,
  permissions,
  viewer,
  onLatest,
  onInfo,
  filesOpen,
  onPrint,
  versionsOpen,
  onVersions,
  presence,
  live,
  swapped,
  onClearSwapped,
  newer = false,
  gone = false,
  comments,
  asks,
  org = "",
  outsider = false,
  properties,
  meId = null,
  onRequestSignatures,
  docSync,
  docMode,
  inlineEdit,
  titleReadOnly = false,
  freshTitle = false,
  onFreshTitleEnter,
  onAttachments,
  connections,
}: {
  embedded?: EmbeddedViewer;
  /** #4505: opens the Attachments panel tab; present only for a signed-in viewer. */
  onAttachments?: () => void;
  /** #5718: opens the Connections panel; present only when knowledge.graph is on. */
  connections?: { open: boolean; onClick: () => void };
  inlineEdit?: { active: boolean; onToggle: () => void; disabled?: boolean };
  docSync?: ReactNode;
  docMode?: ReactNode;
  onRequestSignatures?: () => void;
  titleReadOnly?: boolean;
  freshTitle?: boolean;
  onFreshTitleEnter?: () => void;
  meId?: string | null;
  org?: string;
  outsider?: boolean;
  asks?: { count: number; onClick: () => void };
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
  /** #6162: version-aware read-only backup status from Shell when `docs.unify_markdown` is on. */
  markdownReadOnlyReason?: MarkdownReadOnlyReason | null;
  authed: boolean;
  shareOpen?: boolean;
  onShare: (open: boolean) => void;
  usedCaps?: ReadonlySet<keyof Capabilities>;
  /** #5710: present only while viewer.permission_requests is on and this person can change the switches. */
  permissions?: PermissionRequestsUi & {
    /** Where focus goes when Share closes after Review (the prompt's button, while it is still there). */
    returnFocus?: () => HTMLElement | null;
  };
  viewer?: { name: string | null; email: string } | null;
  onLatest?: () => void;
  onInfo?: () => void;
  filesOpen?: boolean;
  onPrint: () => void;
  versionsOpen: boolean;
  onVersions: () => void;
  live?: ReactNode;
  swapped?: Swapped | null;
  onClearSwapped?: (version: number) => void;
  presence?: ReactNode;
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
  const navigateInTray = useContext(NavigateInTray);
  const pin = useViewerPin(
    artifact,
    authed && !gone ? (meId ?? undefined) : undefined,
  );
  const canMoveFolder =
    authed &&
    !outsider &&
    canMoveArtifactToFolder(
      artifact,
      hosted,
      meId ?? undefined,
      Boolean(artifact.folderSealed),
    );
  const can = useCan(artifact);
  const viewOnly = artifact.capabilities.db && !can.dataWrite;
  const namedAccess =
    authed && (!!artifact.space || artifact.access !== "owner")
      ? ownAccessLabel(artifact)
      : null;
  const isMemoryLocked = Boolean(artifact.folderSealed);
  const canManageShare =
    authed && !outsider && (can.share || can.setVisibility || isMemoryLocked);
  const requestCount =
    canManageShare && permissions ? permissions.requested.length : 0;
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
  const older = newer || (explicitVersion && version < artifact.currentVersion);
  const prevVersionRef = useRef({
    id: artifact.id,
    version,
    explicitVersion,
  });
  const [localUpdated, setLocalUpdated] = useState<number | null>(null);
  useEffect(() => {
    const prev = prevVersionRef.current;
    prevVersionRef.current = { id: artifact.id, version, explicitVersion };
    if (swapped !== undefined) {
      setLocalUpdated(null);
      return;
    }
    if (
      prev.id === artifact.id &&
      !prev.explicitVersion &&
      !explicitVersion &&
      version > prev.version
    ) {
      setLocalUpdated(version);
    } else if (prev.id !== artifact.id || explicitVersion) {
      setLocalUpdated(null);
    }
  }, [artifact.id, version, explicitVersion, swapped]);
  const swappedForVersion =
    swapped !== undefined
      ? swapped !== null && swapped.version === version
      : localUpdated === version;
  const updatedCue = !older && !gone && swappedForVersion;
  useEffect(() => {
    if (!updatedCue) return;
    const v = version;
    const id = setTimeout(() => {
      if (swapped !== undefined) onClearSwapped?.(v);
      else setLocalUpdated((cur) => (cur === v ? null : cur));
    }, UPDATED_CUE_MS);
    return () => clearTimeout(id);
  }, [updatedCue, version, swapped, onClearSwapped]);
  const onVersionChipClick = () => {
    if (updatedCue) {
      if (swapped !== undefined) onClearSwapped?.(version);
      else setLocalUpdated(null);
    }
    onVersions();
  };
  const pStage = usePublisherStage(
    bar2,
    bar2Left,
    bar2Right,
    pictureOnly,
    [
      artifact.title,
      artifact.visibility,
      pin?.pinned,
      org,
      version,
      older,
      updatedCue,
      publisher?.agent?.name ?? publisher?.person.id ?? "",
    ].join("|"),
  );

  const knownViewer = useKnownViewer();
  const unifyMarkdown = useFlag(DOCS_UNIFY_MARKDOWN_FLAG);
  const rawFormat =
    info?.format ??
    (version === artifact.currentVersion ? artifact.format : undefined);
  const iconFormat =
    rawFormat === "slides" && !knownViewer
      ? "html"
      : unifyMarkdown && rawFormat === "markdown"
        ? "doc"
        : rawFormat;
  const showReadOnlyPill = Boolean(
    unifyMarkdown &&
      (markdownReadOnlyReason !== undefined
        ? markdownReadOnlyReason !== null
        : Boolean(artifact.markdownReadOnly)),
  );
  const entry = info?.entry;

  const next = viewerPath(artifact.id, explicitVersion ? version : undefined);
  const full = fullPath(artifact.id);
  const openFull = () => window.open(full, "_blank", "noopener");
  const go = (to: string) => void navigate({ to: to as string });

  const files = useAttachments(artifact.id, !!onAttachments).data?.items.length;
  const waiting = comments && asks && asks.count > 0;
  const asksLabel = `${asks?.count ?? 0} ask${asks?.count === 1 ? "" : "s"} for you`;
  const canRename = authed && can.edit && !gone && !titleReadOnly;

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
  const pdfExportEnabled = artifact.format !== "design";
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
      const res = await apiFetch(result.url);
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

  const copyLink = () => {
    const path = artifact.format === "design" ? next : viewerPath(artifact.id);
    void navigator.clipboard?.writeText(location.origin + path).then(
      () => toast({ title: "Link copied", tone: "success" }),
      () => toast({ title: "Couldn't copy link", tone: "danger" }),
    );
  };
  const showProperties = properties?.onClick ?? onInfo;
  const groups: Command[][] = [
    [
      ...(phone && inlineEdit
        ? [
            {
              label: inlineEdit.active ? "Finish editing" : "Edit",
              icon: Pen,
              disabled: gone || inlineEdit.disabled,
              onSelect: inlineEdit.onToggle,
            },
          ]
        : []),
      ...(phone
        ? [
            {
              label: "Full screen",
              icon: Maximize2,
              disabled: gone,
              onSelect: openFull,
            },
          ]
        : []),
      ...(authed
        ? [
            {
              label: "Version history",
              icon: Clock,
              disabled: gone,
              onSelect: onVersions,
            },
          ]
        : []),
      ...(authed && showProperties
        ? [
            {
              label: "Properties",
              icon: Info,
              disabled: gone,
              onSelect: showProperties,
            },
          ]
        : []),
    ],
    [
      {
        label: "Print / Save as PDF",
        icon: Printer,
        disabled: gone,
        onSelect: onPrint,
      },
      ...(pdfExportEnabled
        ? [
            {
              label: downloadingPdf ? "Exporting PDF..." : "Download PDF",
              icon: FileDown,
              disabled: gone || downloadingPdf,
              onSelect: () => void downloadPdf(),
            },
          ]
        : []),
      { label: "Copy link", icon: Link, onSelect: copyLink },
      {
        label: "Copy full-screen link",
        icon: ExternalLink,
        onSelect: () =>
          void navigator.clipboard?.writeText(location.origin + full).then(
            () => toast({ title: "Full-screen link copied", tone: "success" }),
            () => toast({ title: "Couldn't copy link", tone: "danger" }),
          ),
      },
    ],
    [
      ...(authed && can.edit && onRequestSignatures
        ? [
            {
              label: "Request signatures",
              icon: Signature,
              disabled: gone,
              onSelect: onRequestSignatures,
            },
          ]
        : []),
      ...(canCreate
        ? [
            {
              label: "Make a copy",
              icon: Copy,
              disabled: gone,
              onSelect: () => setCopying(true),
            },
          ]
        : []),
      ...(canMoveFolder
        ? [
            {
              label: "Move to folder",
              icon: FolderInput,
              disabled: gone,
              onSelect: () => setMovingFolder(true),
            },
          ]
        : []),
      ...(authed && entry
        ? [
            {
              label: "Download entry",
              icon: Download,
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
              icon: pageMute.muted ? Bell : BellOff,
              onSelect: pageMute.toggle,
            },
          ]
        : []),
    ],
    ...(canDelete
      ? [
          [
            {
              label: "Delete",
              icon: Trash2,
              danger: true,
              onSelect: () => setConfirm(true),
            },
          ],
        ]
      : []),
  ];
  const newVersionButton = older && !gone && (
    <button
      type="button"
      className="vbtn newVersion"
      title="Open the latest version"
      onClick={() =>
        explicitVersion
          ? navigateInTray
            ? navigateInTray({ v: undefined })
            : go(viewerPath(artifact.id))
          : onLatest?.()
      }
    >
      New version
    </button>
  );
  const canOpenVersions = authed && (!outsider || can.edit);
  const versionChipClass = `vchip${older ? " older" : updatedCue ? " updated" : ""}`;
  const versionChipBody = older ? (
    <>
      <span className="vdot" aria-hidden="true" />
      <span aria-hidden="true">v{version}</span>
      <span className="sr-only">{`Version ${version}, not the latest`}</span>
    </>
  ) : updatedCue ? (
    <>
      <span className="vdot" aria-hidden="true" />
      Updated to v{version}
    </>
  ) : (
    `v${version}`
  );
  const versionChip = canOpenVersions ? (
    <button
      type="button"
      className={versionChipClass}
      data-versions-chip=""
      aria-label={
        older
          ? undefined
          : updatedCue
            ? `Updated to v${version}, the latest version`
            : `v${version}, the latest version`
      }
      aria-expanded={versionsOpen}
      aria-controls={versionsOpen ? VERSIONS_PANEL_ID : undefined}
      title="Version history"
      disabled={gone}
      onClick={onVersionChipClick}
    >
      {versionChipBody}
    </button>
  ) : (
    <span className={versionChipClass} data-versions-readonly="">
      {versionChipBody}
    </span>
  );
  const actions = (
    <>
      {!phone && inlineEdit && (
        <button
          type="button"
          className="vbtn"
          aria-label="Edit artifact"
          aria-pressed={inlineEdit.active}
          disabled={gone || inlineEdit.disabled}
          onClick={inlineEdit.onToggle}
        >
          <PenIcon className="size-[13px]" />
          {inlineEdit.active ? "Editing" : "Edit"}
        </button>
      )}
      {!phone && newVersionButton}
      {!phone && !embedded && connections && (
        <button
          type="button"
          className="vbtn icon"
          title="Connections"
          aria-label="Connections"
          aria-expanded={connections.open}
          data-connections-btn=""
          disabled={gone}
          onClick={connections.onClick}
        >
          <Link2 size={14} aria-hidden="true" />
        </button>
      )}
      {!phone && !embedded && versionChip}
      {!phone && (
        <>
          <span className="vsep" />
          {docMode}
        </>
      )}
      {phone && !embedded && connections && (
        <button
          type="button"
          className="vbtn icon"
          title="Connections"
          aria-label="Connections"
          aria-expanded={connections.open}
          data-connections-btn=""
          disabled={gone}
          onClick={connections.onClick}
        >
          <Link2 size={14} aria-hidden="true" />
        </button>
      )}
      {waiting && (
        <button
          type="button"
          className={phone ? "vbtn ask-solid" : "vbtn ask"}
          data-asks-for-you=""
          aria-label={asksLabel}
          disabled={gone}
          onClick={asks.onClick}
        >
          {asks.count} ask{asks.count === 1 ? "" : "s"}
        </button>
      )}
      {comments && (
        <button
          type="button"
          className="vbtn"
          title={comments.selecting ? "Comment on selection" : "Comments"}
          aria-label={
            comments.selecting
              ? "Comment on selection"
              : comments.open
                ? `Comments, ${comments.open} open`
                : "Comments"
          }
          aria-expanded={comments.selecting ? undefined : comments.expanded}
          data-oa-keep-selection=""
          disabled={gone}
          onClick={comments.onClick}
        >
          {comments.selecting ? (
            <MessageSquarePlus aria-hidden="true" size={14} />
          ) : (
            <>
              <MessageSquare aria-hidden="true" size={14} />
              {comments.open > 0 && (
                <span className="cnt">{comments.open}</span>
              )}
            </>
          )}
        </button>
      )}
      {onAttachments && (
        <button
          type="button"
          className="vbtn"
          title="Files"
          aria-label={
            files === undefined ? "Files" : `Files, ${files} attached`
          }
          aria-expanded={filesOpen}
          disabled={gone}
          onClick={onAttachments}
        >
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
            <path
              d="M11.6 7.4l-4.5 4.5a2.6 2.6 0 0 1-3.7-3.7l5.2-5.2a1.7 1.7 0 1 1 2.4 2.4L5.9 10.5a.85.85 0 0 1-1.2-1.2l4.4-4.4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {!!files && <span className="cnt">{files}</span>}
        </button>
      )}
      {authed && !outsider && (
        <Popover open={shareOpen} onOpenChange={onShare}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="vbtn share-calm"
              aria-label={
                requestCount
                  ? `Share, ${permissionsRequestedLabel(requestCount)}`
                  : "Share"
              }
              title="Share"
              disabled={gone}
              data-memory-share-locked-btn={isMemoryLocked ? "" : undefined}
              data-share-trigger=""
            >
              <svg
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
              >
                <path
                  d="M21 3L10 14M21 3l-6.5 18-3.8-7.7L3 9.5 21 3z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              {requestCount > 0 && (
                <span className="oa-perm-dot" aria-hidden="true" />
              )}
            </button>
          </PopoverTrigger>
          <PopoverContent
            aria-label="Share artifact"
            align="end"
            sideOffset={phone ? 10 : 14}
            alignOffset={phone ? -27 : -70}
            collisionPadding={10}
            className="oa-nav-share"
            onOpenAutoFocus={(e) => {
              // Review lands on the first requested switch, set by Share.
              if (permissions?.review) e.preventDefault();
            }}
            onInteractOutside={(e) => {
              // Review and Dismiss in the prompt are not a click away.
              if (
                (e.target as Element | null)?.closest?.("[data-permission-cue]")
              )
                e.preventDefault();
            }}
            onCloseAutoFocus={(e) => {
              const back = permissions?.returnFocus?.();
              if (!back) return;
              e.preventDefault();
              back.focus();
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <strong className="truncate text-[13.5px]">
                Share "{artifact.title}"
              </strong>
              <PopoverClose
                aria-label="Close share"
                className="grid size-6 shrink-0 place-items-center"
              >
                <X size={13} />
              </PopoverClose>
            </div>
            <ShareActions
              {...{
                artifact,
                org,
                usedCaps,
                permissions,
                canManageShare,
                isMemoryLocked,
                namedAccess,
                viewOnly,
                copyLink,
              }}
            />
          </PopoverContent>
        </Popover>
      )}
      {!phone &&
        !embedded &&
        (gone ? (
          <button
            type="button"
            className="vbtn icon"
            disabled
            aria-label="Full screen"
          >
            <Maximize2 size={14} />
          </button>
        ) : (
          <a
            className="vbtn icon"
            href={full}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open full screen"
            title="Full screen"
          >
            <Maximize2 size={14} />
          </a>
        ))}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="vbtn icon"
            aria-label="More actions"
            title="More actions"
            data-viewer-more=""
          >
            <Ellipsis size={15} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={8}
          collisionPadding={10}
          className="oa-nav-menu"
          aria-label="More actions"
        >
          {pin && <PinMenuItem pin={pin} viewer />}
          {groups
            .filter((group) => group.length)
            .map((group, i) => (
              <Fragment key={group[0]?.label}>
                {i > 0 && <DropdownMenuSeparator />}
                {group.map(({ icon: Icon, ...it }) => (
                  <DropdownMenuItem
                    key={it.label}
                    variant={it.danger ? "destructive" : "default"}
                    disabled={it.disabled}
                    onSelect={it.onSelect}
                    aria-controls={
                      it.onSelect === onVersions && versionsOpen
                        ? VERSIONS_PANEL_ID
                        : undefined
                    }
                  >
                    <Icon size={16} aria-hidden="true" />
                    {it.label}
                  </DropdownMenuItem>
                ))}
              </Fragment>
            ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {!authed && (
        <a
          className="vbtn"
          href={`${AUTH.login}?next=${encodeURIComponent(next)}`}
        >
          Log in
        </a>
      )}
    </>
  );
  const breadcrumb = artifact.folderBreadcrumb ?? [];
  const leafFolder = artifact.folder;

  const navigation = (
    <>
      {/* Bar 1: 36px navigation/mode bar */}
      <div
        className="flex h-9 items-center justify-between gap-2.5 border-0 border-b border-[var(--oa-divider)] bg-[var(--oa-chrome)] px-4 [@media(max-width:600px)]:hidden"
        data-topnav-bar1=""
      >
        {!outsider && (
          <nav
            className="flex min-w-0 items-center gap-[5px] text-[length:12.5px]"
            aria-label="Breadcrumb"
          >
            <InboxReturn />
            <AppLink
              href="/"
              className="inline-flex items-center gap-1.5 font-semibold whitespace-nowrap text-foreground"
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 32 32"
                aria-hidden="true"
              >
                <path
                  fill="currentColor"
                  d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"
                />
                <path
                  fill="var(--oa-accent)"
                  d="M22 2h5a3 3 0 0 1 3 3v5zM2 22v5a3 3 0 0 0 3 3h5zM12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"
                />
              </svg>{" "}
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
            {leafFolder && !breadcrumb.some((b) => b.id === leafFolder.id) && (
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
                        Move to folder…
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            )}
          </nav>
        )}

        <div className="flex shrink-0 items-center gap-[5px]">
          {!phone && live}
          {handoff && !phone && <OpenInApp title={artifact.title} />}
          {!phone && presence}
          {!phone && authed && <ForYouBell className="bell-pill" />}
          {viewer && <UserAvatar {...viewer} />}
        </div>
      </div>
    </>
  );
  const mobileNavigation = (
    <div
      className="flex flex-col bg-card [@media(width>600px)]:hidden"
      data-topnav-mobile=""
    >
      <div className="mob-row" style={handoff ? { gap: 5 } : undefined}>
        {!outsider && (
          <InboxReturn>
            <button
              type="button"
              className="vbtn icon"
              aria-label="Back"
              onClick={back}
            >
              <ArrowLeft size={15} />
            </button>
          </InboxReturn>
        )}
        <div className="mob-title-wrap">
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
          <VisibilityCue
            visibility={artifact.visibility}
            org={org}
            iconOnly
            viewOnly={viewOnly}
          />
        </div>
        {phone && docMode && !editingTitle && (
          <div className="flex shrink-0 items-center">{docMode}</div>
        )}
        {phone && live}
        {publisher && (
          <button
            type="button"
            className="size-6 shrink-0 rounded-md"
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
            aria-label={`Published by ${personName(publisher.person)}`}
          >
            {(personName(publisher.person) || "?")[0].toUpperCase()}
          </button>
        )}
        {phone && handoff && !editingTitle && (
          <OpenInApp title={artifact.title} />
        )}
        {phone && !editingTitle && presence}
        {phone && authed && <ForYouBell className="bell-pill" />}
      </div>
      {phone && !editingTitle && docSync}
      <div className="mob-row sub">
        {phone && (
          <>
            <div className="mob-sub-left">
              {showReadOnlyPill && <ReadOnlyPill />}
              {versionChip}
              {newVersionButton}
            </div>
            <div className="mob-sub-right">{actions}</div>
          </>
        )}
      </div>
    </div>
  );
  return (
    <>
      {!embedded && navigation}
      {/* Bar 2: 46px identity/collaboration bar */}
      <div
        ref={bar2}
        className="flex min-h-[46px] items-center gap-3 border-0 border-b border-[var(--oa-divider)] bg-card px-4 py-1.5 [@media(max-width:600px)]:hidden"
        data-topnav-bar2=""
      >
        {embedded?.controls}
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
          {!phone && !editingTitle && docSync}
          {!phone && !editingTitle && showReadOnlyPill && <ReadOnlyPill />}
          {!phone && embedded && versionChip}
          <VisibilityCue
            visibility={artifact.visibility}
            org={org}
            iconOnly={!!embedded}
            viewOnly={viewOnly}
          />
          {pin?.pinned && !phone && !embedded && <PinnedBadge />}
          {!embedded && publisher && (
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
              canSeeVersions={authed && (!outsider || can.edit)}
              canRelink={canRelink}
              onVersions={() => {
                if (!versionsOpen) onVersions();
              }}
            />
          )}
        </div>

        <div
          ref={bar2Right}
          data-topnav-actions=""
          className="flex shrink-0 items-center gap-[5px]"
        >
          {embedded && !phone && live}
          {!phone && actions}
          {embedded?.openFull}
        </div>
      </div>
      {!embedded && mobileNavigation}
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

// The access row expands to the existing permission controls. Both sharing
// implementations retain their invite validation, roles and delivery notices.
function ShareActions({
  artifact,
  org,
  usedCaps,
  permissions,
  canManageShare,
  isMemoryLocked,
  namedAccess,
  viewOnly,
  copyLink,
}: {
  artifact: ArtifactSummary;
  org: string;
  usedCaps?: ReadonlySet<keyof Capabilities>;
  permissions?: PermissionRequestsUi;
  canManageShare: boolean;
  isMemoryLocked: boolean;
  namedAccess: string | null;
  viewOnly: boolean;
  copyLink: () => void;
}) {
  const review = permissions?.review ?? 0;
  const [expanded, setExpanded] = useState(review > 0);
  // Review opens the whole access menu, where the switches are. Derived in the
  // render, so no frame shows the switches inside the hidden compact menu, and
  // Manage access can still collapse it afterwards.
  const [seenReview, setSeenReview] = useState(review);
  if (review !== seenReview) {
    setSeenReview(review);
    if (review > 0) setExpanded(true);
  }
  // A request that arrives while Share is open opens the access menu in
  // place, unless an invite address is being typed.
  const requests = permissions?.requested.length ?? 0;
  const seenRequests = useRef(requests);
  useEffect(() => {
    const first = requests > 0 && seenRequests.current === 0;
    seenRequests.current = requests;
    if (!first) return;
    const at = document.activeElement;
    const typing =
      at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement;
    if (!typing) setExpanded(true);
  }, [requests]);
  const [, description] = ACCESS(artifact.visibility, org, artifact.space);
  const summaryText =
    artifact.visibility === "private" && !artifact.space
      ? "Only invited people"
      : description;
  const summary = (
    <>
      <VisibilityBadge visibility={artifact.visibility} org={org} />
      <span className="text-right text-[11.5px] text-muted-foreground">
        {summaryText}
      </span>
    </>
  );
  if (isMemoryLocked) return <Share artifact={artifact} usedCaps={usedCaps} />;
  return (
    <>
      {canManageShare ? (
        <button
          type="button"
          className="access-summary"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <span className="sr-only">Manage access, </span>
          {summary}
        </button>
      ) : (
        <div className="access-summary">{summary}</div>
      )}
      {namedAccess && (
        <p
          className="m-0 text-[12px] text-muted-foreground"
          data-your-access=""
        >
          Your access · {namedAccess}
        </p>
      )}
      {!canManageShare && viewOnly && (
        <p className="m-0 text-[12px] text-muted-foreground">
          You can view this, but you can't change its data.
        </p>
      )}
      {canManageShare && !expanded && permissions?.requested.length ? (
        <button
          type="button"
          className="oa-perm-link"
          onClick={permissions.onReview}
        >
          <b>{permissionsRequestedLabel(permissions.requested.length)}</b>
          <span>Review ›</span>
        </button>
      ) : null}
      {canManageShare && (
        <Share
          artifact={artifact}
          usedCaps={usedCaps}
          permissions={permissions}
          compact={!expanded}
        />
      )}
      {!canManageShare && (
        <button type="button" className="vbtn self-start" onClick={copyLink}>
          <Link size={13} />
          Copy link
        </button>
      )}
    </>
  );
}
