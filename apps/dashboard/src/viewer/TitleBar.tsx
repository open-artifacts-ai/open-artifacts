import {
  type ArtifactSummary,
  AUTH,
  DOCS_UNIFY_MARKDOWN_FLAG,
  PdfExportResultSchema,
  R,
  viewerPath,
} from "@oa/shared";
import { FormatIcon } from "@oa/ui";
import {
  Badge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Button as ShButton,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  ArrowLeft,
  ChevronDown,
  Folder as FolderIcon,
  Lock,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
} from "lucide-react";
import {
  type FocusEventHandler,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ApiClientError, api } from "../api/client";
import { apiFetch } from "../api/dashboardBuild";
import { useViewerPin } from "../api/pins";
import {
  qk,
  useDeleteArtifact,
  usePatchArtifact,
  useVersionInfo,
} from "../api/queries";
import { useFlag, useKnownViewer } from "../api/useFlag";
import { ownAccessLabel, useCan, useHosted } from "../auth/permissions";
import { FolderMoveDialog } from "../folders/FolderMoveDialog";
import { ForYouBell } from "../foryou/ForYou";
import { useMuteToggle } from "../foryou/muteToggle";
import { OpenInApp, useHasHandoff } from "../handoff/Handoff";
import { toast } from "../layout/toast";
import { canMoveArtifactToFolder } from "../library/LibraryItems";
import { PinMenuItem, PinnedBadge } from "../library/Pins";
import { ConfirmDialog } from "../settings/ConfirmDialog";
import { sharedSpaceName } from "../spaces/label";
import { CopyDialog } from "./CopyDialog";
import { useNarrow, usePhone } from "./comments/surfaces";
import { clearFresh } from "./doc/fresh";
import { InboxReturn } from "./InboxReturn";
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
import {
  type MarkdownReadOnlyReason,
  ReadOnlyPill,
} from "./ReadOnlyMarkdownBanner";
import { BAR, TXT, VisibilityBadge } from "./ui";
import { useOfferUndo } from "./useOfferUndo";
import { versionDate } from "./versionDate";

const TITLE_MAX = 200;
/** #2503: the title keeps at least this many characters before anything else gives way. */
const TITLE_FLOOR = 10;
/**
 * Between the phone layout and the wide one (#2486): the bar stays one row.
 * The exact complement of PHONE_QUERY (width <= 600px) and WIDE_QUERY
 * (width >= 960px), as are the `[@media(width>600px)_and_(width<960px)]`
 * classes, so no width (a zoom between 600 and 601px) mixes two layouts.
 */
export const BETWEEN = "(width > 600px) and (width < 960px)";
const between = {
  subscribe: (cb: () => void) => {
    const m = window.matchMedia?.(BETWEEN);
    m?.addEventListener?.("change", cb);
    return () => m?.removeEventListener?.("change", cb);
  },
  get: () => window.matchMedia?.(BETWEEN).matches ?? false,
};
/**
 * #4250: matches Tailwind v4 `max-[768px]` (`@media (width < 768px)`) so inline
 * title rename collapses secondary pills and uses full-row width on the exact
 * same predicate (including fractional zoom widths such as 767.2px) with zero
 * boundary gap against `min-[768px]` (`@media (width >= 768px)`).
 */
export const COMPACT_EDIT_QUERY = "(width < 768px)";
const compactEditStore = {
  subscribe: (cb: () => void) => {
    const m = window.matchMedia?.(COMPACT_EDIT_QUERY);
    m?.addEventListener?.("change", cb);
    return () => m?.removeEventListener?.("change", cb);
  },
  get: () => window.matchMedia?.(COMPACT_EDIT_QUERY).matches ?? false,
};
/** Stages the one-row bar gives way in (#2503): Comments to its icon, then the visibility chip, then the pill's "for you". */
export const BAR_STAGES = 3;

/**
 * #2503: the one-row bar (over 600px, under 960px) gives way a step at a time while it
 * overflows or cuts the title below its floor (see shortfall). Each step notes the width the row needed at the
 * step before, and steps back only once the bar is that wide again, so no
 * width flips between two stages. A change of content starts again from 0;
 * every step runs in a layout effect, before paint, and stops at BAR_STAGES.
 */
/**
 * How much wider the bar would need to be: its own overflow, or how far the
 * title is cut below TITLE_FLOOR characters (the first TITLE_FLOOR characters
 * plus room for the ellipsis; a shorter title, its whole width).
 */
const shortfall = (el: HTMLElement) => {
  const over = el.scrollWidth - el.clientWidth;
  const h1 = el.querySelector("h1");
  const text = (h1?.querySelector("button") ?? h1) as HTMLElement | null;
  const node = text?.firstChild;
  let cut = 0;
  if (text && node?.nodeType === Node.TEXT_NODE) {
    const r = document.createRange();
    if (typeof r.getBoundingClientRect === "function") {
      r.setStart(node, 0);
      r.setEnd(node, Math.min(TITLE_FLOOR, node.textContent?.length ?? 0));
      const em = Number.parseFloat(getComputedStyle(text).fontSize) || 16;
      const floor = Math.min(
        text.scrollWidth,
        r.getBoundingClientRect().width + 0.8 * em,
      );
      cut = Math.ceil(floor - text.clientWidth);
    }
  }
  return Math.max(0, over, cut);
};

export function useBarStage(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  content: string,
) {
  const [stage, setStage] = useState(0);
  const [, tick] = useState(0);
  const need = useRef<number[]>([]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !active || typeof ResizeObserver === "undefined") return;
    let w = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== w) {
        w = el.clientWidth;
        setStage((s) => {
          let n = s;
          while (n > 0 && w >= (need.current[n] ?? Number.POSITIVE_INFINITY))
            n--;
          return n;
        });
      }
      // Either way a render re-checks the overflow below.
      tick((t) => t + 1);
    });
    ro.observe(el);
    // A group changing size (a late font, the live chip) re-checks too.
    for (const c of Array.from(el.children)) ro.observe(c);
    return () => ro.disconnect();
  }, [ref, active]);
  const key = `${active}|${content}`;
  const was = useRef(key);
  // After every render: one step while the row overflows. New content (the
  // pill comes or goes, a count, the title) measures afresh from 0, in this
  // same effect so no step lands on top of the reset.
  useLayoutEffect(() => {
    const el = ref.current;
    if (was.current !== key) {
      was.current = key;
      need.current = [];
      if (stage !== 0) {
        setStage(0);
        return;
      }
    }
    if (!active || !el || stage >= BAR_STAGES) return;
    const over = shortfall(el);
    if (over > 0) {
      need.current[stage + 1] = el.clientWidth + over;
      setStage(stage + 1);
    }
  });
  return active ? stage : 0;
}
/** The page h1: Design's 20/600. */
const H1 =
  "min-w-0 truncate text-[length:var(--oa-text-xl)] leading-tight font-semibold";
/** #4268: full-title tooltip sizing so even a 200-char title wraps cleanly inside the viewport. */
const TITLE_TIP_CLASS = "max-w-[min(480px,calc(100vw-32px))] break-words";
/** #4250: while editing, drop truncate (overflow: hidden) so focus ring and borders never clip, and keep a 180px floor so the input never shrinks under sibling pills. */
const H1_EDITING =
  "flex min-w-[180px] flex-1 max-w-[480px] items-center py-0.5 text-[length:var(--oa-text-xl)] leading-tight font-semibold";
/** #4589: the phone bar's title, at the bar's 14.5px, filling the row between Back and the publisher. */
const H1_COMPACT =
  "min-w-0 flex-1 truncate text-[length:14.5px] font-semibold leading-tight";
/** #4589: editing in the phone bar takes the whole title row; the input stays 16px (36px tall) so iOS does not zoom, and -my-0.5 keeps the 32px row from growing. */
const H1_COMPACT_EDITING =
  "-my-0.5 flex min-w-0 flex-1 items-center text-[length:14.5px] leading-tight font-semibold";

function TitleTooltip({
  title,
  editable = false,
  onFocus,
  children,
}: {
  title: string;
  editable?: boolean;
  onFocus?: FocusEventHandler<HTMLButtonElement>;
  children: ReactNode;
}) {
  return (
    <TooltipProvider delayDuration={400} disableHoverableContent>
      <Tooltip>
        <TooltipTrigger asChild onFocus={onFocus}>
          {children}
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="start"
          collisionPadding={8}
          className={TITLE_TIP_CLASS}
        >
          <span className="block">{title}</span>
          {editable && (
            <span className="mt-0.5 block text-[11px] opacity-75">
              Click to rename
            </span>
          )}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function EditableTitle({
  artifact,
  editing,
  onEditingChange,
  fresh = false,
  onFreshEnter,
  compact = false,
}: {
  artifact: ArtifactSummary;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  fresh?: boolean;
  onFreshEnter?: () => void;
  /** #4589: the phone bar's size: 14.5px text and a 32px tap target (a button centers its text, so h-8 keeps it level). */
  compact?: boolean;
}) {
  const patch = usePatchArtifact(artifact.id);
  const [draft, setDraft] = useState(fresh ? artifact.title : "");
  const done = useRef(false);
  const dirty = useRef(false);
  const openedTitle = useRef(fresh ? artifact.title : "");
  const fromFresh = useRef(fresh);
  const button = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Enter/Escape return focus to the title; a blur elsewhere keeps it there.
  const refocus = useRef(false);
  // Suppress focus-triggered tooltip while programmatically refocusing after rename (#4268).
  const suppressFocusTip = useRef(false);
  // A fresh doc opens with its TitleBar title focused and selected, ready to type over.
  // biome-ignore lint/correctness/useExhaustiveDependencies: mount only for a fresh doc.
  useEffect(() => {
    if (!fresh) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  useEffect(() => {
    if (!editing && refocus.current) {
      refocus.current = false;
      suppressFocusTip.current = true;
      try {
        button.current?.focus();
      } finally {
        suppressFocusTip.current = false;
      }
    }
  }, [editing]);

  const finish = (save: boolean, keyboard = false) => {
    if (done.current) return;
    done.current = true;
    const wasDirty = dirty.current;
    dirty.current = false;
    const wasFresh = fromFresh.current;
    fromFresh.current = false;
    if (wasFresh) clearFresh(artifact.id);
    const moveToBody = wasFresh && keyboard && save && Boolean(onFreshEnter);
    refocus.current = keyboard && !moveToBody;
    onEditingChange(false);
    const opened = openedTitle.current.trim().slice(0, TITLE_MAX);
    const title = draft.trim().slice(0, TITLE_MAX);
    if (
      save &&
      wasDirty &&
      title &&
      title !== opened &&
      title !== artifact.title
    ) {
      patch.mutate(
        { title },
        {
          onError: (e) =>
            toast({
              title:
                e instanceof ApiClientError ? e.message : "Couldn't rename",
              tone: "danger",
            }),
        },
      );
    }
    if (moveToBody) onFreshEnter?.();
  };

  if (!editing)
    return (
      <h1 className={compact ? H1_COMPACT : H1}>
        <TitleTooltip
          title={artifact.title}
          editable
          onFocus={(e) => {
            if (suppressFocusTip.current) e.preventDefault();
          }}
        >
          <button
            ref={button}
            type="button"
            data-rename-title=""
            className={`block max-w-full cursor-text truncate border-0 bg-transparent p-0 ${compact ? "h-8" : ""} [font:inherit] underline-offset-[3px] hover:underline hover:decoration-dotted focus-visible:rounded-sm focus-visible:underline focus-visible:decoration-dotted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring`}
            onClick={() => {
              done.current = false;
              dirty.current = false;
              openedTitle.current = artifact.title;
              setDraft(artifact.title);
              onEditingChange(true);
            }}
          >
            {artifact.title}
          </button>
        </TitleTooltip>
      </h1>
    );
  return (
    <h1
      className={compact ? H1_COMPACT_EDITING : H1_EDITING}
      data-oa-composing=""
    >
      <Input
        ref={inputRef}
        className={`oa-vt-input h-8 w-full min-w-0 ${compact ? "" : "max-w-[480px] "}text-[length:var(--oa-text-lg)]`}
        aria-label="Title"
        value={draft}
        maxLength={TITLE_MAX}
        autoFocus
        onChange={(e) => {
          dirty.current = true;
          setDraft(e.target.value);
        }}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            e.preventDefault();
            finish(true, true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            finish(false, true);
          }
        }}
      />
    </h1>
  );
}

/** Full screen's icon: lucide Maximize2 at 14px, 4px from the label. */
const MAXIMIZE = <Maximize2 className="size-3.5" aria-hidden="true" />;
/** #2486: over 600px and under 960px Full screen is its icon; the label stays its name. */
const FS_LABEL = "[@media(width>600px)_and_(width<960px)]:sr-only";
/** #2486: the Comments button looks pressed while the panel shows the list (over 600px, under 960px). */
const PRESSED =
  "[@media(width>600px)_and_(width<960px)]:aria-expanded:border-[var(--oa-border-strong)] [@media(width>600px)_and_(width<960px)]:aria-expanded:bg-[var(--oa-sunken)] [@media(width>600px)_and_(width<960px)]:aria-expanded:shadow-[inset_0_1px_2px_rgb(0_0_0/0.12)]";

/** #2622: phone buttons trim their padding so the second row fits 360px. */
const BARP = `${BAR} [@media(max-width:600px)]:px-2.5`;
/** #2622: gold means "waiting for you": the Comments button with asks, as the bell's badge. */
// #2622: the outline variant's own `dark:bg-input/30` wins over a plain bg in
// dark, which left amber ink on #32363c. Name the fill for dark too.
const GOLD =
  "border-[var(--oa-warning)] bg-[var(--oa-warning)] font-semibold text-[var(--oa-surface)] hover:bg-[var(--oa-warning)] hover:text-[var(--oa-surface)] dark:bg-[var(--oa-warning)] dark:hover:bg-[var(--oa-warning)]";
/** #2622: the version pill on an older version turns amber (phone). */
const OLD =
  "border-[var(--oa-warning)] bg-[var(--oa-warning-soft)] text-[var(--oa-warning)] hover:bg-[var(--oa-warning-soft)] hover:text-[var(--oa-warning)] dark:bg-[var(--oa-warning-soft)] dark:hover:bg-[var(--oa-warning-soft)]";

export function TitleBar({
  artifact,
  version,
  explicitVersion,
  markdownReadOnlyReason,
  authed,
  onShare,
  onPrint,
  versionsOpen,
  onVersions,
  presence,
  live,
  newer = false,
  gone = false,
  titleReadOnly = false,
  freshTitle = false,
  onFreshTitleEnter,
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
}: {
  /** #6162: version-aware read-only backup status from Shell when `docs.unify_markdown` is on. */
  markdownReadOnlyReason?: MarkdownReadOnlyReason | null;
  /** #4143: Pen icon toggle for direct in-place HTML & Markdown editing (flag + ACL gated). */
  inlineEdit?: {
    active: boolean;
    onToggle: () => void;
    disabled?: boolean;
  };
  docSync?: ReactNode;
  /** #4142: Docs Editing / Suggesting / Viewing mode pill (flag-gated). */
  docMode?: ReactNode;
  /** #4005: opens the host-chrome Request Signatures dialog when `artifacts.esigning` is on. */
  onRequestSignatures?: () => void;
  /** #2610: the signed-in viewer's id ("your agent"); null signed out. */
  meId?: string | null;
  /** #2509: the instance's name, which a team badge shows. */
  org?: string;
  /** #2590: a signed-in guest, outside the team: no Share. */
  outsider?: boolean;
  /**
   * #1614: unanswered asks addressed to the viewer; absent when the page has no asks.
   * `inPanel` (#2486): the open panel shows the pill itself, so the bar doesn't.
   */
  asks?: { count: number; onClick: () => void; inPanel?: boolean };
  /** The Comments button (#682): the open count, and what it toggles. Absent when comments are off. */
  comments?: {
    open: number;
    expanded: boolean;
    onClick: () => void;
    /** #1732: text is selected; the button comments on it. */
    selecting?: boolean;
  };
  properties?: { open: boolean; onClick: () => void };
  artifact: ArtifactSummary;
  version: number;
  explicitVersion: boolean;
  authed: boolean;
  onShare: () => void;
  onPrint: () => void;
  /** The Versions panel is open (the chip's aria-expanded). */
  versionsOpen: boolean;
  /** The chip and ••• Versions: open the Versions panel, or close it. */
  onVersions: () => void;
  /** The live-version chip, right after the version chip. */
  live?: ReactNode;
  presence?: ReactNode;
  /** A newer version exists and isn't shown: a dot on the version chip. */
  newer?: boolean;
  /** Deleted or no access: Full screen, Versions and Share are disabled. */
  gone?: boolean;
  /** Suppress inline title renaming (e.g. when a doc room reports View only). */
  titleReadOnly?: boolean;
  /** Fresh doc created via New doc: open inline title rename focused & selected. */
  freshTitle?: boolean;
  /** Called on Enter after renaming a fresh doc, to move focus to the doc body. */
  onFreshTitleEnter?: () => void;
}) {
  const narrow = useNarrow();
  const phone = usePhone();
  const handoff = useHasHandoff() && authed;
  const navigate = useNavigate();
  const router = useRouter();
  // #2503: the one-row bar gives way in steps before the title drops below ~10 characters.
  const bar = useRef<HTMLDivElement>(null);
  const inBetween = useSyncExternalStore(
    between.subscribe,
    between.get,
    () => false,
  );
  const compactEdit = useSyncExternalStore(
    compactEditStore.subscribe,
    compactEditStore.get,
    () => false,
  );
  // #2622: on a phone the asks are the Comments button itself (gold, with the count).
  const waiting = !!comments && !!asks && asks.count > 0;
  const goldComments =
    phone && waiting && !asks.inPanel && !comments?.selecting;
  const pill = waiting && !asks.inPanel && !phone;
  const asksLabel = `${asks?.count ?? 0} ask${asks?.count === 1 ? "" : "s"} for you`;
  const [editingTitle, setEditingTitle] = useState(freshTitle);
  const qc = useQueryClient();
  const del = useDeleteArtifact(artifact.id);
  const offerUndo = useOfferUndo();
  const [confirm, setConfirm] = useState(false);
  const [copying, setCopying] = useState(false);
  const [movingFolder, setMovingFolder] = useState(false);
  // Passive /me read via useHosted: never refetch a failed (anonymous) /me.
  const hosted = useHosted();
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
  const spaceLabel =
    artifact.space?.kind === "shared"
      ? sharedSpaceName(artifact.space.name)
      : "My Artifacts";
  const canCreate =
    authed && !outsider && hosted.cap === null && !hosted.soloPaused;
  const can = useCan(artifact);
  const isMemoryLocked = Boolean(artifact.folderSealed);
  const canShare =
    authed && !outsider && (can.share || can.setVisibility || isMemoryLocked);
  const canDelete = authed && can.delete;
  const canEdit = authed && can.edit && !titleReadOnly;
  const relinkFlag = useFlag("artifacts.relink_agent");
  const canRelink =
    authed && !outsider && can.edit && !isMemoryLocked && relinkFlag;
  const titleEditing = canEdit && editingTitle;
  useEffect(() => {
    if (!canEdit) setEditingTitle(false);
  }, [canEdit]);
  // #4250: at width < 768px (matching Tailwind v4 `max-[768px]`),
  // temporarily hide secondary inline pills in the title row while editing so
  // the rename input gets comfortable full-row width with zero boundary gap.
  const hideCompactPills = (phone || compactEdit) && titleEditing;
  const phoneHandoff = phone && handoff && !titleEditing;
  const compactMode = phoneHandoff && !!docMode;
  // Live data the caller can't change: guests and contractors (D10), and
  // viewers of an editors-only artifact on any install (review item 28).
  const viewOnly = artifact.capabilities.db && !can.dataWrite;
  const go = (to: string) => void navigate({ to: to as string });
  // #2622: back to where the person came from: history back when there is
  // somewhere in the app to go (or they arrived from this site), else the Library.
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

  // #2610: every viewer reads who published the version on screen (a
  // signed-out visitor too, on a page they may open).
  const info = useVersionInfo(artifact.id, version).data;
  const publisher = info
    ? publisherFor(
        info,
        // Guests and signed-out visitors: the person only, never the agent.
        // Signed out: the real name or nothing, never an email (OA Axe).
        { outsider: outsider || !authed, meId, signedOut: !authed },
        artifact.currentVersion,
      )
    : null;
  const pictureOnly = usePictureOnly();
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const [sheet, setSheet] = useState(false);
  const pStage = usePublisherStage(
    bar,
    left,
    right,
    pictureOnly,
    [
      artifact.title,
      artifact.folder?.name ?? "",
      artifact.visibility,
      pin?.pinned,
      org,
      version,
      publisher?.agent?.name ?? publisher?.person.id ?? "",
      pill ? asks.count : "",
      comments?.open,
      !!live,
      !!properties,
      !!docMode,
      !!inlineEdit,
      titleEditing,
      handoff,
      authed,
    ].join("|"),
  );
  // #2503, #4268: on the single-row bar (> 600px, not editing), step down
  // secondary labels if the bar overflows or squeezes the title below TITLE_FLOOR.
  // On wide desktop (>= 960px), wait until PublisherLine has collapsed to its
  // avatar first so publisher metadata gives way before right-hand controls.
  const barStageActive =
    !phone && !titleEditing && (inBetween || !publisher || pStage === 3);
  const stage = useBarStage(
    bar,
    barStageActive,
    [
      artifact.title,
      artifact.folder?.name ?? "",
      artifact.visibility,
      pin?.pinned,
      org,
      pill ? asks.count : "",
      comments?.open,
      comments?.selecting,
      version,
      !!live,
      !!properties,
      !!docMode,
      !!inlineEdit,
      editingTitle,
      handoff,
      authed,
    ].join("|"),
  );
  // On a phone, tapping the picture, the title or the access chip opens the
  // combined access-plus-publisher sheet (screens v4).
  const opensSheet = phone && authed && publisher !== null;
  // Who first published the page (version 1) for the desktop card: already on
  // `info` when viewing v1; fetched lazily on v2+ with `artifact.owner` as fallback.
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
  const knownViewer = useKnownViewer();
  const unifyMarkdown = useFlag(DOCS_UNIFY_MARKDOWN_FLAG);
  const entry = info?.entry;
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
  const deleting = useRef(false);
  const deleted = useRef(false);
  // Dropped only once the viewer has unmounted, so nothing refetches the 404.
  useEffect(
    () => () => {
      if (deleted.current)
        qc.removeQueries({ queryKey: qk.artifact(artifact.id) });
    },
    [qc, artifact.id],
  );
  const next = viewerPath(artifact.id, explicitVersion ? version : undefined);
  const full = fullPath(artifact.id);
  const openFull = () => window.open(full, "_blank", "noopener");
  // "v24 · Current" following the latest; pinned, the rows' date ("v21 · Jan 22").
  const suffix =
    version === artifact.currentVersion
      ? "Current"
      : info
        ? versionDate(info.createdAt)
        : "";
  const label = `v${version}${suffix ? ` · ${suffix}` : ""}`;
  /** #2622: a phone showing an older version: the pill turns amber, and its name is the approved line. */
  const older = phone && version !== artifact.currentVersion;
  // #2860: mute where the noise is. A signed-in person's page menu, on a server with For you.
  const pageMute = useMuteToggle(
    authed && !outsider ? { kind: "page", id: artifact.id } : null,
    artifact.title,
  );
  // #3996: server-side PDF export (not supported on design artifacts).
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
          // non-JSON error body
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
            label: downloadingPdf ? "Exporting PDF…" : "Download PDF",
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
            label: "Move to folder…",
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
            label: pageMute.muted ? "Muted \u00b7 Unmute" : "Mute",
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

  return (
    // #2486, #4268: above phones (> 600px, when not inline-renaming) the title
    // and the right-hand actions share one single row; left shrinks cleanly and
    // the title truncates with ellipsis while right stays flex-none.
    <div
      ref={bar}
      data-bar-stage={barStageActive ? stage : undefined}
      className={[
        "oa-vt flex flex-wrap items-center gap-[10px] border-0 border-b border-border bg-card px-5 py-[10px] [@media(max-width:600px)]:gap-y-[6px] [@media(max-width:600px)]:px-4 [@media(max-width:600px)]:py-2",
        titleEditing ? "" : "[@media(width>600px)]:flex-nowrap",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <div
        ref={left}
        data-editing-title={titleEditing ? "" : undefined}
        className={`flex items-center ${phoneHandoff ? "gap-1 pr-1.5" : "gap-2"} ${titleEditing ? "min-w-0 max-[768px]:flex-[1_1_100%] min-[768px]:min-w-auto min-[768px]:flex-1" : "min-w-0 [@media(max-width:600px)]:flex-[1_1_100%] [@media(width>600px)]:flex-1"}`}
      >
        {phone && !outsider && (
          <InboxReturn>
            <ShButton
              variant="ghost"
              size="icon"
              className="-ml-1.5 size-8 shrink-0"
              aria-label="Back"
              data-back=""
              onClick={back}
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
            </ShButton>
          </InboxReturn>
        )}
        {iconFormat && !(phone && handoff) && (
          <FormatIcon
            format={iconFormat}
            decorative={iconFormat === "slides"}
          />
        )}
        {!hideCompactPills && iconFormat === "slides" && (
          <span className="oa-muted shrink-0">Slides</span>
        )}
        {canEdit ? (
          <EditableTitle
            artifact={artifact}
            editing={titleEditing}
            onEditingChange={setEditingTitle}
            fresh={freshTitle}
            onFreshEnter={onFreshTitleEnter}
          />
        ) : opensSheet ? (
          <h1 className={H1}>
            <TitleTooltip title={artifact.title}>
              <button
                type="button"
                data-title-opens-sheet=""
                onClick={() => setSheet(true)}
                className="block max-w-full cursor-pointer truncate border-0 bg-transparent p-0 text-left text-inherit outline-none focus-visible:ring-2 focus-visible:ring-[var(--oa-focus)]"
              >
                {artifact.title}
              </button>
            </TitleTooltip>
          </h1>
        ) : (
          <TitleTooltip title={artifact.title}>
            <h1 className={H1}>{artifact.title}</h1>
          </TitleTooltip>
        )}
        {!phone && !titleEditing && docSync}
        {!hideCompactPills && showReadOnlyPill && <ReadOnlyPill />}
        {!hideCompactPills &&
          authed &&
          artifact.folder &&
          (() => {
            const folder = artifact.folder;
            const folderClass = `inline-flex h-6 flex-none cursor-pointer items-center gap-1 rounded-full border border-border bg-[var(--oa-surface-2)] text-[length:var(--oa-text-xs)] font-medium text-muted-foreground hover:bg-[var(--oa-sunken)] hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring ${phoneHandoff ? "w-[38px] justify-center" : "max-w-[160px] px-2"}`;
            return canMoveFolder ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    data-viewer-folder-pill=""
                    aria-label={`Folder: ${folder.name}`}
                    className={folderClass}
                  >
                    <FolderIcon
                      className="size-3 flex-none"
                      aria-hidden="true"
                    />
                    {!phoneHandoff && (
                      <span className="truncate">{folder.name}</span>
                    )}
                    <ChevronDown
                      className="size-3 flex-none opacity-70"
                      aria-hidden="true"
                    />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem
                    onSelect={() => go(`/f/${encodeURIComponent(folder.id)}`)}
                  >
                    Open folder
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={gone}
                    onSelect={() => setMovingFolder(true)}
                  >
                    Move to folder…
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <button
                type="button"
                data-viewer-folder-pill=""
                aria-label={`Open folder ${folder.name}`}
                onClick={() => go(`/f/${encodeURIComponent(folder.id)}`)}
                className={folderClass}
              >
                <FolderIcon className="size-3 flex-none" aria-hidden="true" />
                {!phoneHandoff && (
                  <span className="truncate">{folder.name}</span>
                )}
              </button>
            );
          })()}
        {!hideCompactPills &&
          (opensSheet ? (
            <button
              type="button"
              data-chip-opens-sheet=""
              onClick={() => setSheet(true)}
              className="flex-none cursor-pointer rounded-sm border-0 bg-transparent p-0 outline-none focus-visible:ring-2 focus-visible:ring-[var(--oa-focus)]"
            >
              <VisibilityBadge
                visibility={artifact.visibility}
                iconOnly={stage >= 2 || phone}
                org={org}
              />
            </button>
          ) : (
            <VisibilityBadge
              visibility={artifact.visibility}
              iconOnly={stage >= 2 || phone}
              org={org}
            />
          ))}
        {pin?.pinned && !phone && stage === 0 && !hideCompactPills && (
          <PinnedBadge />
        )}
        {/* #2932: one access label. A signed-in person sees their access named
            (Viewer, Commenter, Editor…), in a space or on a page shared with
            them; the owner off a space sees none. "View only" is only for a
            visitor with no role to name (a link visitor) who can't write data.
            The data note rides on the label as a tooltip. */}
        {!hideCompactPills &&
          (() => {
            const named =
              authed && (!!artifact.space || artifact.access !== "owner");
            if (!named && !viewOnly) return null;
            const label = named ? ownAccessLabel(artifact) : "View only";
            return viewOnly ? (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge
                      variant="secondary"
                      tabIndex={0}
                      data-access-label=""
                      className="h-[18px] rounded-sm px-[6px] py-0 text-[length:var(--oa-text-xs)] [@media(max-width:600px)]:max-w-[30vw] [@media(max-width:600px)]:truncate"
                    >
                      {label}
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" collisionPadding={8}>
                    You can view this, but you can't change its data.
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : (
              <span
                data-access-label=""
                className="shrink-0 text-[length:var(--oa-text-sm)] text-muted-foreground [@media(max-width:600px)]:max-w-[30vw] [@media(max-width:600px)]:truncate [@media(max-width:600px)]:text-[length:var(--oa-text-xs)]"
              >
                {label}
              </span>
            );
          })()}
        {!hideCompactPills && publisher && (
          <PublisherLine
            p={publisher}
            first={firstPublisher}
            phone={phone}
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
        {phoneHandoff && (
          <>
            <OpenInApp title={artifact.title} />
            <ForYouBell className="size-8" />
          </>
        )}
        {!hideCompactPills && phone && !phoneHandoff && docMode && (
          <div className="ml-auto flex flex-none items-center">{docMode}</div>
        )}
      </div>
      {phone && !titleEditing && docSync}
      <div
        ref={right}
        className="ml-auto flex min-w-0 flex-nowrap items-center justify-end gap-2 [@media(max-width:600px)]:flex-[1_1_100%] [@media(max-width:600px)]:gap-[6px] [@media(width>600px)]:flex-none"
      >
        {!phone && docMode}
        {compactMode && (
          <div className="mx-auto flex flex-none items-center">{docMode}</div>
        )}
        {pill && (
          <ShButton
            variant="outline"
            size="xs"
            data-asks-for-you
            aria-label={asksLabel}
            className={`${BARP} border-0 bg-[var(--oa-warning-soft)] font-semibold text-[var(--oa-warning)] shadow-[inset_0_0_0_1px_var(--oa-warning)] hover:bg-[var(--oa-warning-soft)] hover:text-[var(--oa-warning)] dark:bg-[var(--oa-warning-soft)] dark:hover:bg-[var(--oa-warning-soft)]`}
            disabled={gone}
            onClick={asks.onClick}
          >
            {asks.count} ask{asks.count === 1 ? "" : "s"}
            {narrow || stage >= 3 ? "" : " for you"}
          </ShButton>
        )}
        {presence}
        {comments && (
          <ShButton
            variant="outline"
            size="xs"
            className={
              comments.selecting
                ? `${BARP} border-[var(--oa-accent)] bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)] hover:bg-[var(--oa-accent-soft)] hover:text-[var(--oa-accent-fg)]`
                : goldComments
                  ? `${BARP} ${GOLD}`
                  : `${BARP} ${PRESSED}`
            }
            aria-label={
              goldComments
                ? asksLabel
                : comments.selecting
                  ? narrow
                    ? "Comment"
                    : "Comment on selection"
                  : comments.open > 0
                    ? `Comments, ${comments.open} open`
                    : "Comments"
            }
            aria-expanded={
              comments.selecting || goldComments ? undefined : comments.expanded
            }
            data-asks-for-you={goldComments ? "" : undefined}
            disabled={gone}
            data-oa-keep-selection=""
            onClick={goldComments && asks ? asks.onClick : comments.onClick}
          >
            {/* A space in the text: the visible label must read "Comments 3", inside the name "Comments, 3 open". */}
            {comments.selecting ? (
              <MessageSquarePlus aria-hidden="true" className="size-3.5" />
            ) : (
              <MessageSquare aria-hidden="true" className="size-3.5" />
            )}
            {goldComments && asks ? (
              // #2622: the count replaces the words and the comment count.
              `${asks.count} ask${asks.count === 1 ? "" : "s"}`
            ) : comments.selecting ? (
              narrow ? (
                "Comment"
              ) : (
                "Comment on selection"
              )
            ) : (
              // #2503: the first to give way in a tight bar: the icon and count alone; the name stays "Comments, 3 open".
              <span
                className={
                  stage >= 1 || compactMode
                    ? "sr-only"
                    : properties
                      ? "[@media(max-width:600px)]:sr-only"
                      : "max-[365px]:sr-only"
                }
              >
                Comments
              </span>
            )}{" "}
            {!comments.selecting && !goldComments && comments.open > 0 && (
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
            className={`${BARP} ${older ? OLD : ""}`}
            // #2622: on an older version a phone's name is the approved
            // "Version 15, not the latest" exactly, so it cannot also start
            // with the visible "v15"; the visible text leaves the name and a
            // clipped copy carries it, which keeps label-in-name true.
            aria-label={
              older
                ? undefined
                : phone
                  ? `v${version}, the latest version`
                  : `Version: ${label}`
            }
            aria-expanded={versionsOpen}
            aria-controls={versionsOpen ? VERSIONS_PANEL_ID : undefined}
            data-versions-chip
            disabled={gone}
            onClick={onVersions}
          >
            {older ? (
              <>
                <span aria-hidden="true">v{version}</span>
                <span className="sr-only">{`Version ${version}, not the latest`}</span>
              </>
            ) : (
              <>
                v{version}
                {/* Phones show the number alone. */}
                {suffix && (
                  <span className="-ml-1 whitespace-pre max-[960px]:hidden">{` · ${suffix}`}</span>
                )}
              </>
            )}
            {newer && !gone && <VersionsDot />}
          </ShButton>
        )}
        {properties && (
          <ShButton
            variant="outline"
            size="xs"
            className={BARP}
            aria-expanded={properties.open}
            disabled={gone}
            onClick={properties.onClick}
          >
            Properties
          </ShButton>
        )}
        {live}
        {inlineEdit && (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <ShButton
                  variant="outline"
                  size="xs"
                  data-inline-edit-pen=""
                  aria-label="Edit artifact"
                  aria-pressed={inlineEdit.active}
                  disabled={gone || inlineEdit.disabled}
                  className={`${BARP} oa-ie-pen size-8 px-0`}
                  onClick={inlineEdit.onToggle}
                >
                  <PenIcon className="size-3.5" />
                </ShButton>
              </TooltipTrigger>
              <TooltipContent>
                {inlineEdit.active ? "Finish editing" : "Edit artifact"}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
        {/* On phones it moves into the ••• menu, which only logged-in
            viewers have. */}
        {gone ? (
          <ShButton
            variant="outline"
            size="xs"
            className={`${BARP} ${authed ? "[@media(max-width:600px)]:hidden" : ""}`}
            disabled
          >
            {MAXIMIZE}
            <span className={FS_LABEL}>Full screen</span>
          </ShButton>
        ) : (
          <ShButton
            asChild
            variant="outline"
            size="xs"
            className={`${BARP} text-foreground hover:text-accent-foreground ${authed ? "[@media(max-width:600px)]:hidden" : ""}`}
          >
            <a href={full} target="_blank" rel="noopener noreferrer">
              {MAXIMIZE}
              <span className={FS_LABEL}>Full screen</span>
            </a>
          </ShButton>
        )}
        {canShare && (
          <ShButton
            size="xs"
            variant={isMemoryLocked ? "outline" : "default"}
            className={BARP}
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
                      className={BARP}
                      aria-label="More actions"
                    >
                      •••
                    </ShButton>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent>More actions</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" className={TXT}>
                {pin && <PinMenuItem pin={pin} viewer />}
                <DropdownMenuItem
                  className="gap-1 [@media(width>600px)]:hidden"
                  disabled={gone}
                  onSelect={openFull}
                >
                  {MAXIMIZE}
                  Full screen
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="[@media(width>600px)]:hidden"
                  disabled={gone}
                  onSelect={onVersions}
                >
                  Versions
                </DropdownMenuItem>
                <DropdownMenuSeparator className="[@media(width>600px)]:hidden" />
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
            className={`${BARP} text-primary-foreground hover:text-primary-foreground`}
          >
            <a href={`${AUTH.login}?next=${encodeURIComponent(next)}`}>
              Log in
            </a>
          </ShButton>
        )}
        {/* #2512: the bell on every screen, last in the bar, at the bar's height. */}
        {handoff && !phone && <OpenInApp title={artifact.title} />}
        {authed && !(phone && handoff) && <ForYouBell className="size-8" />}
      </div>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Delete artifact?"
        body={<p>"{artifact.title}" will be recoverable for 30 days.</p>}
        confirm="Delete"
        danger
        pending="Deleting…"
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
            spaceLabel,
            currentFolderId: artifact.folder?.id ?? null,
          }}
          onClose={() => setMovingFolder(false)}
        />
      )}
    </div>
  );
}
