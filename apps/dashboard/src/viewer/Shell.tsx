import type { SuggestionItem } from "@oa/doc-schema";
import {
  type ArtifactSummary,
  type Capabilities,
  type CommentThread,
  commentHref,
  DESIGN_HTML_ARTBOARDS_FLAG,
  DOC_UNIFY_MAX_MD_BYTES,
  DOCS_UNIFY_MARKDOWN_FLAG,
  HOSTED_AI_FLAG,
  INBOX_READ_MAX_THREADS,
  isExpiredMessage,
  KNOWLEDGE_GRAPH_FLAG,
  type Me,
  onPrintShortcut,
  projectDesignComponents,
  R,
  SLIDES_MANUAL_EDIT_FLAG,
  VIEWER_PRESENCE_FLAG,
  viewerPath,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { MessageSquare } from "lucide-react";
import {
  type Dispatch,
  lazy,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  Suspense,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  CommentDenials,
  emptyDenials,
  useCommentDenials,
} from "../ai/CommentCreditNotice";
import type { AiStatusFrame } from "../api/ai";
import { ApiClientError } from "../api/client";
import { isSending } from "../api/comments";
import { useEsigningFlag } from "../api/esigning";
import { useMarkArtifactUpdatesRead } from "../api/inbox-read";
import { firstName } from "../api/myOnboarding";
import { useConfirmedData } from "../api/optimistic";
import { qk, useArtifact, useVersionInfo } from "../api/queries";
import { useFlag, useKnownViewer } from "../api/useFlag";
import { useCan, useHosted } from "../auth/permissions";
import { useLoginRedirect } from "../auth/redirect";
import { useMe } from "../auth/useMe";
import { isEmbed } from "../embed";
import { CheckingSession } from "../handoff/Handoff";
import { useCpuSignals } from "../layout/cpu";
import { SyncedPill } from "../layout/DesktopWorkspace";
import { frameChord, usePaletteEnabled } from "../layout/shortcuts";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { isMember } from "../library/MemberGetStarted";
import { NotFound } from "../pages/NotFound";
import { NotPublic } from "../pages/NotPublic";
import { openPalette } from "../palette/store";
import { ViewerPaletteActions } from "../palette/useViewerPaletteActions";
import {
  AgentActionHost,
  type AgentController,
  agentBridge,
} from "./agent-actions/AgentActionHost";
import { BacklinkBar } from "./attachments/BacklinkBar";
import {
  createBridge,
  type ReportedAskSlot,
  type ScrollPos,
  type SlideEditCommand,
  type SlideEditFrameMessage,
  type WelcomeGreet,
} from "./bridge";
import { Crumbs } from "./Crumbs";
import { AskSlots } from "./comments/AskSlots";
import { createAskSlotStore } from "./comments/askSlotStore";
import { isSendingAnswer } from "./comments/askState";
import { asksForMe, nextAskFor, openAsks } from "./comments/asks";
import {
  CommentsBody,
  CompactComments,
  HostedAiStatusesContext,
  PinBar,
  PinBeside,
} from "./comments/CommentsBody";
import { quoteLines, quoteToNote } from "./comments/noteQuote";
import { countPairedOpenSuggestionThreads } from "./comments/SuggestionCards";
import {
  CommentsColumn,
  CommentsDialog,
  SelectionBar,
  ShownLayerContext,
  useCanPinBeside,
  useSurface,
} from "./comments/surfaces";
import { recordUserFilterChange } from "./comments/tempId";
import {
  CommentsProvider,
  canReadComments,
  type Held,
  type PanelView,
  useCommentsController,
} from "./comments/useComments";
import { pinOuterScroll } from "./comments/viewport";
import { CommentsResizer, useCommentsWidthVar } from "./commentsWidth";
import {
  DesignCanvas,
  useDesignCameras,
  useDesignSnapshot,
} from "./DesignCanvas";
import { useDesignViewport } from "./DesignWorkspaceControls";
import {
  type DesignPickedMode,
  designCanEdit,
  designModeFor,
  designModePill,
} from "./designMode";
import { type DesignSelection, liveDesignSelection } from "./designSelection";
import { DocEditor, type DocLabel, DocState } from "./doc/DocEditor";
import { DocModeSwitcher } from "./doc/DocModeSwitcher";
import {
  type DocSuggestionActions,
  type DocSuggestionsContextValue,
  DocSuggestionsProvider,
  type ResolvedSuggestionItem,
} from "./doc/DocSuggestionsContext";
import {
  isDocArtifact,
  mockDocNoComment,
  mockDocReadOnly,
} from "./doc/docMock";
import { isFresh, NEW_DOC_TOAST } from "./doc/fresh";
import { type DocMode, suggestionKey } from "./doc/suggestions";
import {
  type DocSnapshot,
  showsNote as docShowsNote,
  versionNote as docVersionNote,
  type VersionEvent,
} from "./doc/useDocRoom";
import {
  type EmbeddedViewer,
  TrayCanvas,
  TrayPlaceholder,
} from "./EmbeddedViewer";
import { EsigningChrome } from "./esigning/EsigningChrome";
import { FrameLoader, LOAD_TIMEOUT_MS, LOADER_DELAY_MS } from "./FrameLoader";
import { FsTip, FullScreenEscape } from "./FullScreenEscape";
import { frameLoad, newNonce, SANDBOX, safeContentUrl } from "./frame";
import { GuestBar, GuestOffer, useFirstCommentOffer } from "./guest";
import { InlineEditBanner } from "./InlineEditBanner";
import { LiveAudience } from "./LiveAudience";
import { FullLive, GoneBanner, LiveAnnouncer, TitleLive } from "./LiveChip";
import { JoinBanner } from "./LiveControls";
import { ArtifactLoader } from "./Loaders";
import {
  createLimiter,
  createNavigator,
  createOpener,
  linkHost,
} from "./navigate";
import { OlderBanner } from "./OlderBanner";
import { PermissionPrompt } from "./PermissionPrompt";
import { DesignProperties } from "./panels/DesignProperties";
import type { DesignEditorState, Snapshot } from "./panels/designPropertyDraft";
import { isPanelTab, type PanelTab, SidePanel } from "./panels/SidePanel";
import {
  type PermissionStatus,
  requestedPermissions as requestedPermissionKeys,
  usePermissionPrompt,
} from "./permissionRequests";
import { ViewerPresence } from "./presence/ViewerPresence";
import {
  type MarkdownReadOnlyReason,
  ReadOnlyMarkdownBanner,
} from "./ReadOnlyMarkdownBanner";
import { RenavNotice } from "./RenavNotice";
import { SignupNudge } from "./SignupNudge";
import { SlidesControls } from "./SlidesControls";
import { SlowNotice } from "./SlowNotice";
import {
  connectSlidesPresenterChannel,
  type SlideBlank,
  type SlideCommand,
  type SlideState,
  type SlideTarget,
} from "./slides";
import { SlideNotice } from "./slides/SlideNotice";
import { SlideObjectLayer } from "./slides/SlideObjectLayer";
import { SlidesBottomBar } from "./slides/SlidesBottomBar";
import { SlidesErrorBanner } from "./slides/SlidesErrorBanner";
import { SlidesFilmstrip } from "./slides/SlidesFilmstrip";
import { SlidesNotesDrawer } from "./slides/SlidesNotesDrawer";
import { SlidesVisualCanvas } from "./slides/SlidesVisualCanvas";
import {
  nextCanvasPaletteColor,
  parseSlideCanvas,
} from "./slides/slideCanvasHtml";
import { buildSlideEdit } from "./slides/slideSuggestions";
import { useSlideObjects } from "./slides/useSlideObjects";
import { useSlideSuggestions } from "./slides/useSlideSuggestions";
import { useSlidesEditor } from "./slides/useSlidesEditor";
import { useSlideThumbs } from "./slides/useSlideThumbs";
import { TitleBar } from "./TitleBar";
import { TopNavV2 } from "./TopNavV2";
import { useArtifactSideEffects } from "./useArtifactSideEffects";
import { prefetchContentUrl, useContentUrl } from "./useContentUrl";
import { useDesignCommit, useDesignCommitState } from "./useDesignCommit";
import { useEditSource } from "./useEditSource";
import { useInlineEdit } from "./useInlineEdit";
import {
  type FrameState,
  type Gone,
  type Swapped,
  useLiveVersions,
} from "./useLiveVersions";
import { type Room, useBroadcast } from "./usePresentation";
import { useTheme } from "./useTheme";
import "./viewer.css";
import { dismissToast, toast } from "../layout/toast";
import { FullDocNewDoc } from "../library/NewDoc";
import { fullPath, presenterPath } from "./paths";

/** Strictly lazy-loaded CodeMirror 6 Edit Source chunk (#4143 Slice 4). */
const LazyEditSourcePane = lazy(() => import("./source/EditSourcePane"));

// The router also parses all-digit IDs as numbers.
function linkId(value: unknown): string | undefined {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value ? value : undefined;
}

// Sign-in can happen before either the comments or the rollout flag arrive.
// Return to the requested IDs without forwarding unrelated query parameters.
function loginReturnPath(
  path: string,
  search: { thread?: unknown; comment?: unknown },
) {
  return commentHref(
    path,
    linkId(search.thread) ?? null,
    linkId(search.comment),
  );
}

function threadSeenBoundary(t: CommentThread): {
  seenThroughMs: number;
  seenCommentIds: string[];
} {
  if (isSending(t.id)) return { seenThroughMs: 0, seenCommentIds: [] };
  let max = Date.parse(t.createdAt);
  if (Number.isNaN(max)) max = 0;
  const atMax = new Set<string>();
  for (const c of t.comments) {
    if (isSending(c.id)) continue;
    const created = Date.parse(c.createdAt);
    if (!Number.isNaN(created)) {
      if (created > max) {
        max = created;
        atMax.clear();
        atMax.add(c.id);
      } else if (created === max) {
        atMax.add(c.id);
      }
    }
    const answer = c.ask?.answer;
    const answered =
      answer?.at && !isSendingAnswer(answer)
        ? Date.parse(answer.at)
        : Number.NaN;
    if (!Number.isNaN(answered)) {
      if (answered > max) {
        max = answered;
        atMax.clear();
        atMax.add(c.id);
      } else if (answered === max) {
        atMax.add(c.id);
      }
    }
  }
  return { seenThroughMs: max, seenCommentIds: [...atMax].slice(0, 100) };
}

function threadSeenThroughMs(t: CommentThread): number {
  return threadSeenBoundary(t).seenThroughMs;
}

function maxThreadsSeenThroughMs(threads: readonly CommentThread[]): number {
  let max = 0;
  for (const t of threads) {
    const ms = threadSeenThroughMs(t);
    if (ms > max) max = ms;
  }
  return max;
}

function serverCommentCount(t: CommentThread): number {
  let n = 0;
  for (const c of t.comments) {
    if (!isSending(c.id)) n += 1;
  }
  return n;
}

function displayedThreadsSig(threads: readonly CommentThread[]): string {
  return threads
    .filter((t) => !isSending(t.id))
    .map((t) => {
      const { seenThroughMs, seenCommentIds } = threadSeenBoundary(t);
      return `${t.id}:${serverCommentCount(t)}:${seenThroughMs}:${seenCommentIds.join(".")}`;
    })
    .join(",");
}

type Bridge = ReturnType<typeof createBridge>;
/** #5257: a loaded slide frame that has not said it can draw slides by now cannot. */
const SLIDE_READY_MS = 3_000;

// One navigator and opener for every viewer, so the rate limit survives the
// remount a navigation causes. `go` is the mounted viewer's router navigate.
const artifactNav = {
  go: (_path: string) => {},
  /** The mounted viewer's content origin: open never goes there. */
  contentOrigin: undefined as string | undefined,
};
const navLimit = createLimiter();
const onArtifactNavigate = createNavigator((p) => artifactNav.go(p), {
  limit: navLimit,
});
/**
 * A link without user activation asks in one toast at a time (Design: 10 s,
 * pauses on hover); http says it isn't secure, in the warning tone.
 */
const askToOpen = (u: URL, open: () => void, done: () => void) =>
  toast({
    id: "oa-open-link",
    title: `Open link to ${linkHost(u)}?`,
    ...(u.protocol === "http:"
      ? {
          tone: "warning" as const,
          description: "Not secure: this site doesn't use HTTPS.",
        }
      : { tone: "neutral" as const }),
    duration: 10_000,
    action: {
      label: "Open",
      onClick: () => {
        done();
        open();
      },
    },
    onClose: done,
  });
/** A link to an app page (or another artifact's content) was blocked in place. */
const noteRefused = (done: () => void) =>
  toast({
    id: "oa-open-link",
    title: "Artifacts can't open app pages.",
    description: "Use the sidebar to get there.",
    tone: "neutral",
    duration: 5_000,
    onClose: done,
  });
const onArtifactOpen = createOpener({
  go: (p) => artifactNav.go(p),
  ask: askToOpen,
  refuse: noteRefused,
  limit: navLimit,
  contentOrigin: () => artifactNav.contentOrigin,
});

/** No hello this long after the frame loaded: hint that it may be stuck. */
export const SLOW_MS = 8_000;

/**
 * At most one expiry announce reloads the frame in this window (#2959): an
 * artifact can post the shape from its own frame, and all it may buy is a
 * reload of itself. Real announces come one per expired frame document.
 */
export const ANNOUNCE_HEAL_MS = 10_000;

/**
 * After a failed mint, one more try this soon (#2959): the frame is on the
 * expiry page already, and the reader should not have to click.
 */
export const MINT_RETRY_MS = 3_000;

export function ErrorPanel({ onRetry }: { onRetry?: () => void }) {
  return (
    <div className="oa-edge" role="alert">
      <section className="oa-panel">
        <h1>Couldn't load this artifact</h1>
        <p>Something went wrong. Try again in a moment.</p>
        {onRetry && (
          <Button variant="outline" onClick={onRetry}>
            Retry
          </Button>
        )}
      </section>
    </div>
  );
}

function Viewer({
  agentHost,
  embedded,
  artifact,
  version,
  explicitVersion,
  newest,
  authed,
  anonymous,
  readOnly = false,
  viewer,
  meId,
  role,
  hosted,
  plan,
  org = "",
  chromeless,
  colState,
  activeState,
  viewState,
  presentation,
  presence,
  slot,
  swapped = null,
  onClearSwapped,
  newer = false,
  onLatest,
  gone = null,
  onFrame,
  onReady,
  onFrameHello,
  onDirty,
  onScroll,
  restoreScroll,
  onAccessLost,
  onUndelete,
  onInlineSaveStart,
  onInlineEditBusy,
  onInlineSavedVersion,
  onInlineReloadLatest,
  shown = true,
  designState,
  designCameras,
  designCommitState,
  designSelection,
}: {
  agentHost: RefObject<AgentController | null>;
  /** #4202: notify shell synchronously when an inline/source save starts (returns settle disposer). */
  onInlineSaveStart?: () => () => void;
  /** #4202: report active/flushing/saving edit state so chromeOpen() suppresses swaps while flushing/saving. */
  onInlineEditBusy?: (state: {
    active: boolean;
    flushing: boolean;
    saving: boolean;
  }) => void;
  /** #4143: record our own saved inline-edit version without triggering a swap or chip. */
  onInlineSavedVersion?: (v: number) => void;
  /** #4143: reload the viewer to the latest version after a conflict. */
  onInlineReloadLatest?: (v?: number) => void;
  /** This layer is the one on screen (not a preloaded version behind it). */
  shown?: boolean;
  chromeless: boolean;
  embedded?: EmbeddedViewer & {
    panel: PanelTab | null;
    setPanel: (tab: PanelTab | null) => void;
  };
  designCameras: ReturnType<typeof useDesignCameras>;
  designCommitState: ReturnType<typeof useDesignCommitState>;
  designState: [DesignEditorState, Dispatch<SetStateAction<DesignEditorState>>];
  designSelection: [DesignSelection, Dispatch<SetStateAction<DesignSelection>>];
  /** The column's open/closed choice, kept by the shell across version swaps. */
  colState: [boolean | null, (v: boolean | null) => void];
  /** #3999: active thread id, kept by the shell across version swaps so open reply composers survive v1 -> v2. */
  activeState?: Held<string | null>;
  viewState: Held<PanelView>;
  /** The live-version chip (title bar) or pill (/full); only on the shown layer. */
  slot?: ReactNode;
  swapped?: Swapped | null;
  onClearSwapped?: (version: number) => void;
  presentation?: Room;
  presence?: ReactNode;
  newer?: boolean;
  onLatest?: () => void;
  gone?: Gone | null;
  /** Registers this frame's state (hello, dirty, engaged) for the safe-swap rule. */
  onFrame?: (s: FrameState) => void;
  /** The artifact loaded (or failed to): a preloaded layer can be shown. */
  onReady?: () => void;
  /** The artifact runtime announced hello for this frame. */
  onFrameHello?: () => void;
  /** The frame became dirty (unsaved form/input mutation or in-frame navigation). */
  onDirty?: () => void;
  /** The shown frame scrolled. */
  onScroll?: (pos: ScrollPos) => void;
  /** A live swap's new frame: where to scroll once it says hello. */
  restoreScroll?: () => ScrollPos | null;
  /** A data socket closed with 4403: the shell re-checks access. */
  onAccessLost?: () => void;
  /** The owner's Restore of an artifact deleted while open. */
  onUndelete?: () => Promise<void>;
  role: Me["user"]["role"] | undefined;
  /** The signed-in install is hosted (Me.instance.hosted). */
  hosted: boolean;
  plan: Me["instance"]["plan"] | undefined;
  /** #2509: the instance's name, which a team badge shows. */
  org?: string;
  artifact: ArtifactSummary;
  version: number;
  explicitVersion: boolean;
  /** The newest version the live feed has seen (never below the artifact's own). */
  newest: number;
  authed: boolean;
  /** /me answered 401 (signed out), not loading or errored. */
  anonymous: boolean;
  /** A capped (guest or restricted) member: the server refuses their comment writes. */
  readOnly?: boolean;
  viewer: { email: string; name: string | null } | null;
  /** The signed-in viewer's id ("your agent"); never sent to the frame. */
  meId?: string | null;
}) {
  const theme = useTheme();
  const [el, setEl] = useState<HTMLIFrameElement | null>(null);
  const navigate = useNavigate();
  artifactNav.go = (p) => void navigate({ to: p as string });
  const routeSearch = useSearch({ strict: false }) as {
    panel?: string;
    tab?: string;
    thread?: unknown;
    comment?: unknown;
    copied?: unknown;
    embed?: unknown;
  };
  // In the tray, tab belongs to Inbox. Panel changes must neither mutate the
  // underlying filter nor consume the thread/comment permalink on reload.
  const search = embedded
    ? {
        ...routeSearch,
        panel: embedded.panel ? "open" : "closed",
        tab: embedded.panel ?? undefined,
        copied: undefined,
      }
    : routeSearch;
  // Presentation only. Never change framed embed detection, identity or access.
  const nativeComments = useFlag("mobile.native_comments");
  const iosReader = chromeless && nativeComments && search.embed === "ios";
  const requestedTab: PanelTab = isPanelTab(search.tab)
    ? search.tab
    : "versions";
  const setPanel = (open: boolean, t: PanelTab = tab) => {
    if (embedded) return embedded.setPanel(open ? t : null);
    void navigate({
      to: ".",
      replace: true,
      search: ((p: Record<string, unknown>) => ({
        ...p,
        panel: open ? "open" : "closed",
        tab: t,
      })) as never,
    });
  };
  const bridge = useRef<Bridge | null>(null);
  const shortcuts = usePaletteEnabled();
  const shortcutsRef = useRef(shortcuts);
  useEffect(() => {
    if (shortcutsRef.current === shortcuts) return;
    shortcutsRef.current = shortcuts;
    bridge.current?.setShortcuts(shortcuts);
  }, [shortcuts]);
  // #2426 B: where the page's `[data-oa-ask]` slots are, as the frame last said.
  const [askSlots] = useState(createAskSlotStore);
  const scrollAskSlot = useCallback(
    (marker: ReportedAskSlot, x: number, y: number, mode: number) =>
      bridge.current?.scrollAskSlot(marker, x, y, mode) ?? false,
    [],
  );
  const setAskSlotSize = useCallback(
    (key: string, h: number) => bridge.current?.setAskSlotSize(key, h),
    [],
  );
  const [inlineSessionVer, setInlineSessionVer] = useState<number | null>(null);
  // Tracks only bundle-changing Slides saves (add/duplicate/reorder/delete/Source)
  // that intentionally reload the iframe; local inline-edit text autosaves NEVER
  // advance contentVersion or navigate the active iframe (#5250 design review).
  // `rev` increments on every bundle-changing save so session-coalesced saves
  // that keep the same `version` still mint a fresh URL and reload once (#5250 r3).
  const [slidesFrameTarget, setSlidesFrameTarget] = useState<{
    version: number;
    rev: number;
    /** #5257: the editor's change count this load will show. */
    frameRev: number;
  } | null>(null);
  const [slidesLoadedFrameRev, setSlidesLoadedFrameRev] = useState(0);
  const slidesLoadedFrameRevRef = useRef(0);
  slidesLoadedFrameRevRef.current = slidesLoadedFrameRev;
  const lastLoadedSlidesFrameRevRef = useRef(0);
  const knownViewer = useKnownViewer();
  const slidesManualEditFlag = useFlag(SLIDES_MANUAL_EDIT_FLAG);
  const effectiveSessionVer = Math.max(version, inlineSessionVer ?? version);
  const loadedVersionInfo = useVersionInfo(artifact.id, version).data;
  const sessionVersionInfo = useVersionInfo(
    artifact.id,
    effectiveSessionVer,
  ).data;
  const versionInfo = sessionVersionInfo ?? loadedVersionInfo;
  const vformat = versionInfo?.format;
  const fmt =
    vformat ??
    (!explicitVersion || effectiveSessionVer === artifact.currentVersion
      ? artifact.format
      : undefined);
  const topNavV2 = knownViewer || !!embedded;
  const hostedInfo = useHosted();
  const knowledgeGraphOn = useFlag(KNOWLEDGE_GRAPH_FLAG) && !embedded;
  // #4514: a rotation must not leave the document scrolled, with the top bar above the screen.
  useEffect(() => (embedded ? undefined : pinOuterScroll()), [embedded]);
  const designEnabled = useFlag("design.enabled");
  const htmlArtboardsOn = useFlag(DESIGN_HTML_ARTBOARDS_FLAG);
  const [pickedDesignMode, setPickedDesignMode] =
    useState<DesignPickedMode>("editing");
  const design = fmt === "design" && designEnabled;
  const slides = fmt === "slides" && knownViewer;
  const slidesManualEditOn = slides && slidesManualEditFlag;
  const minimumDesignVersion =
    designCommitState.state[0].minimumSourceVersion ?? 0;
  const snapshot = useDesignSnapshot(
    artifact.id,
    explicitVersion ? version : Math.max(version, minimumDesignVersion),
    design,
    !explicitVersion,
  );
  // A disabled query may still expose cached data from an earlier flag-on view.
  const source = design ? snapshot.data : undefined;
  // The native source can advance on a commit receipt before the viewer's
  // frame version catches up. Mint the immutable URL for that exact source.
  const contentVersion = source?.native
    ? source.version
    : slidesManualEditOn && slidesFrameTarget !== null
      ? Math.max(version, slidesFrameTarget.version)
      : version;
  const contentRev =
    slidesManualEditOn && slidesFrameTarget !== null
      ? slidesFrameTarget.rev
      : 0;
  const content = useContentUrl(
    artifact.id,
    contentVersion,
    gone !== null,
    contentRev,
  );
  const exactBase =
    source?.native && content.currentVersion === source.version
      ? safeContentUrl(content.current)
      : null;
  const lastDesignView = useRef<{ source: Snapshot; imageBase: string }>(
    undefined,
  );
  useLayoutEffect(() => {
    if (!design) lastDesignView.current = undefined;
    else if (!explicitVersion && source && exactBase)
      lastDesignView.current = { source, imageBase: exactBase };
  }, [design, source, exactBase, explicitVersion]);
  // Keep the displayed Canvas intact while its successor's URL is minted.
  // Each source travels with its own authorized URL, including during refresh.
  const retainedDesignView =
    source?.native && !exactBase && !explicitVersion
      ? lastDesignView.current
      : undefined;
  const canvasSource = retainedDesignView?.source ?? source;
  const native = canvasSource?.native;
  const imageBase = retainedDesignView?.imageBase ?? exactBase ?? undefined;
  const lastSlideUrlRef = useRef<string | null>(null);
  const freshUrl = safeContentUrl(content.url);
  if (freshUrl && slidesFrameTarget === null) {
    lastSlideUrlRef.current = freshUrl;
  }
  const url =
    slidesManualEditOn && slidesFrameTarget !== null
      ? (lastSlideUrlRef.current ?? freshUrl)
      : freshUrl;
  if (url) artifactNav.contentOrigin = new URL(url).origin;
  const signedOut =
    content.error instanceof ApiClientError && content.error.status === 401;
  useLoginRedirect(
    signedOut,
    loginReturnPath(
      chromeless
        ? fullPath(artifact.id)
        : viewerPath(artifact.id, explicitVersion ? version : undefined),
      search,
    ),
  );
  const [asksOnly, setAsksOnly] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const shareLink =
    topNavV2 && search.panel === "open" && requestedTab === "share";
  const panelOpen =
    !shareLink &&
    search.panel === "open" &&
    !(native && requestedTab === "properties");
  const [selection, setSelection] = designSelection;
  const locateElement = (element: string) => {
    if (!native) return;
    const boardId = projectDesignComponents(native).layer(element)?.boardId;
    const page = native.layout.value.find(({ boards }) =>
      boards.some(({ id }) => id === boardId),
    );
    if (page) setSelection({ page: page.id, element, focus: true });
  };
  // #4540: an artboard pin's card brings its board into view.
  const locateArtboard = (artboard: string) => {
    if (!native) return;
    const page = native.layout.value.find(({ boards }) =>
      boards.some(({ id }) => id === artboard),
    );
    if (page) setSelection({ page: page.id, artboard, focus: true });
  };
  const can = useCan(artifact);
  const [readingSlides, setReadingSlides] = useState(false);
  const [presentingSlides, setPresentingSlides] = useState(false);
  const [presenterToken, setPresenterToken] = useState<string | null>(null);
  const [presenterVersion, setPresenterVersion] = useState<number | null>(null);
  const [presenterConnected, setPresenterConnected] = useState(false);
  const presenterTokenRef = useRef<string | null>(null);
  const presenterVersionRef = useRef<number | null>(null);
  const latestSlideNotesRef = useRef<Record<string, string> | null>(null);
  const [presenterError, setPresenterError] = useState<string | null>(null);
  const [slideBlank, setSlideBlank] = useState<SlideBlank>(null);
  const presenterChannel = useRef<ReturnType<
    typeof connectSlidesPresenterChannel
  > | null>(null);
  const viewerElement = useRef<HTMLDivElement>(null);
  const dismissLiveMenuRef = useRef<(() => boolean) | null>(null);
  const [slideReport, setSlideReport] = useState<{
    frame: HTMLIFrameElement;
    state: SlideState;
  }>();
  const latestPresenterState = useRef<{
    state?: SlideState;
    blank: SlideBlank;
  }>({ blank: null });
  latestPresenterState.current = {
    state: slideReport?.state,
    blank: slideBlank,
  };
  const sendSlideCommand = useCallback(
    (command: SlideCommand, target?: SlideTarget) => {
      bridge.current?.slide(command, target);
    },
    [],
  );
  // Fullscreen is a layout choice. The page owns the live session until
  // it ends, loses control or loses access.
  const canBroadcast =
    slides && presentation && can.edit && authed && role !== "guest";
  const broadcast = useBroadcast(
    artifact.id,
    canBroadcast ? presentation : undefined,
    slideReport?.state,
    !!slideBlank,
  );
  const broadcastRef = useRef(broadcast);
  broadcastRef.current = broadcast;
  const broadcastEnabled =
    canBroadcast &&
    (!broadcast.active ||
      presentingSlides ||
      broadcast.mine ||
      broadcast.busy === "start");
  const following =
    presentingSlides && !broadcast.mine ? broadcast.active : null;
  const wasLive = useRef(false);
  useEffect(() => {
    if (wasLive.current && !broadcast.active) setSlideBlank(null);
    wasLive.current = !!broadcast.active;
  }, [broadcast.active]);
  useEffect(() => {
    if (!following || !slideReport) return;
    if (
      slideReport.state.index !== following.index ||
      slideReport.state.step !== following.step
    )
      sendSlideCommand("goto", {
        index: following.index,
        step: following.step,
      });
    setSlideBlank(following.blank ? "black" : null);
  }, [following, slideReport, sendSlideCommand]);
  const slidesRef = useRef(slides);
  slidesRef.current = slides;
  const presentingSlidesRef = useRef(false);
  const stopPresentation = useCallback(() => {
    presentingSlidesRef.current = false;
    setPresentingSlides(false);
    presenterTokenRef.current = null;
    setPresenterToken(null);
    presenterVersionRef.current = null;
    setPresenterVersion(null);
    setPresenterConnected(false);
    setPresenterError(null);
    setSlideBlank(null);
    if (document.fullscreenElement === viewerElement.current)
      void document.exitFullscreen?.()?.catch(() => {});
  }, []);
  useEffect(() => {
    return () => {
      presentingSlidesRef.current = false;
    };
  }, []);
  const slideEscape = useRef<() => void>(() => {});
  slideEscape.current = () => {
    if (slides && presentingSlides) stopPresentation();
  };
  const togglePresentation = useCallback(() => {
    if (presentingSlides) {
      stopPresentation();
      return;
    }
    if (!slides) return;
    presentingSlidesRef.current = true;
    setReadingSlides(false);
    setPresentingSlides(true);
    const viewerEl = viewerElement.current;
    viewerEl?.focus();
    // The fixed-viewport layout remains usable when fullscreen is unavailable.
    void viewerEl
      ?.requestFullscreen?.()
      ?.then(() => {
        if (
          (!slidesRef.current || !presentingSlidesRef.current) &&
          document.fullscreenElement === viewerEl
        ) {
          void document.exitFullscreen?.()?.catch(() => {});
        }
      })
      ?.catch(() => {});
  }, [slides, presentingSlides, stopPresentation]);
  useEffect(() => {
    if (!slides && presentingSlides) stopPresentation();
  }, [slides, presentingSlides, stopPresentation]);
  const wasSlides = useRef(slides);
  useEffect(() => {
    if (!slides && wasSlides.current) {
      setReadingSlides(false);
      setSlideReport(undefined);
      bridge.current?.disableSlides?.();
    }
    wasSlides.current = slides;
  }, [slides]);
  useEffect(() => {
    if (!slides || !presentingSlides) return;
    const onFullscreenChange = () => {
      if (
        document.fullscreenElement !== viewerElement.current &&
        !presenterTokenRef.current
      ) {
        // Safari/WebKit exits native fullscreen on Escape without firing DOM
        // keydown: dismiss an open Live menu first and stay on stage.
        if (dismissLiveMenuRef.current?.()) return;
        stopPresentation();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      )
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        stopPresentation();
        return;
      }
      if (
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName) ||
          (event.key === " " && /^(BUTTON|A)$/.test(event.target.tagName)))
      )
        return;
      if (broadcast.mine && event.key.toLowerCase() === "b") {
        event.preventDefault();
        setSlideBlank((value) => (value ? null : "black"));
        return;
      }
      const command: SlideCommand | null =
        event.key === "ArrowRight" ||
        event.key === "ArrowDown" ||
        event.key === "PageDown" ||
        event.key === " "
          ? "next"
          : event.key === "ArrowLeft" ||
              event.key === "ArrowUp" ||
              event.key === "PageUp"
            ? "previous"
            : event.key === "Home"
              ? "first"
              : event.key === "End"
                ? "last"
                : null;
      if (!command) return;
      event.preventDefault();
      sendSlideCommand(command);
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [
    slides,
    presentingSlides,
    sendSlideCommand,
    stopPresentation,
    broadcast.mine,
  ]);

  const presenterChannelVersion =
    presenterVersion ?? Math.max(version, inlineSessionVer ?? version);
  const effectiveSessionVerRef = useRef(effectiveSessionVer);
  effectiveSessionVerRef.current = effectiveSessionVer;
  const presenterContentRevRef = useRef(0);
  const lastPresenterBroadcastVerRef = useRef(presenterChannelVersion);
  const lastPresenterBroadcastRevRef = useRef(0);

  useEffect(() => {
    if (!slides || !presentingSlides || !presenterToken) return;
    const livePresenters = new Map<
      string | undefined,
      ReturnType<typeof setTimeout>
    >();
    presenterContentRevRef.current = 0;
    lastPresenterBroadcastVerRef.current = presenterChannelVersion;
    lastPresenterBroadcastRevRef.current = 0;
    const dropPresenter = (peerId?: string) => {
      const timer = livePresenters.get(peerId);
      if (timer === undefined) return;
      clearTimeout(timer);
      livePresenters.delete(peerId);
      if (livePresenters.size === 0) {
        setPresenterConnected(false);
        setSlideBlank(null);
      }
    };
    const markPresenterAlive = (peerId?: string) => {
      const existing = livePresenters.get(peerId);
      if (existing !== undefined) clearTimeout(existing);
      livePresenters.set(
        peerId,
        setTimeout(() => {
          livePresenters.delete(peerId);
          if (livePresenters.size === 0) {
            setPresenterConnected(false);
            setSlideBlank(null);
          }
        }, 3_000),
      );
      setPresenterConnected(true);
    };
    const channel = connectSlidesPresenterChannel(
      artifact.id,
      presenterChannelVersion,
      presenterToken,
      "audience",
      (message, peerId) => {
        if (message.type === "ready") {
          markPresenterAlive(peerId);
          const liveVer = effectiveSessionVerRef.current;
          const liveRev = presenterContentRevRef.current;
          const presenterKnownVer = message.version ?? presenterChannelVersion;
          const presenterKnownRev = message.contentRev ?? 0;
          if (liveVer !== presenterKnownVer || liveRev !== presenterKnownRev) {
            lastPresenterBroadcastVerRef.current = liveVer;
            lastPresenterBroadcastRevRef.current = liveRev;
            channel.send({
              type: "version",
              version: liveVer,
              contentRev: liveRev,
            });
          }
          const { state, blank } = latestPresenterState.current;
          if (state)
            channel.send({
              type: "state",
              state,
              blank,
              version: liveVer,
              contentRev: liveRev,
            });
          else sendSlideCommand("state");
          if (latestSlideNotesRef.current) {
            channel.send({ type: "notes", notes: latestSlideNotesRef.current });
          }
        } else if (message.type === "command") {
          markPresenterAlive(peerId);
          sendSlideCommand(message.command, message.target);
        } else if (message.type === "blank") {
          markPresenterAlive(peerId);
          setSlideBlank(message.color);
        } else if (message.type === "bye") {
          dropPresenter(peerId);
        }
      },
    );
    presenterChannel.current = channel;
    const sendBye = () => {
      channel.send({ type: "bye" });
    };
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) sendBye();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      for (const timer of livePresenters.values()) clearTimeout(timer);
      livePresenters.clear();
      setPresenterConnected(false);
      sendBye();
      channel.close();
      presenterChannel.current = null;
    };
  }, [
    slides,
    presentingSlides,
    presenterToken,
    artifact.id,
    presenterChannelVersion,
    sendSlideCommand,
  ]);

  useEffect(() => {
    if (
      presenterChannel.current &&
      effectiveSessionVer !== lastPresenterBroadcastVerRef.current
    ) {
      presenterContentRevRef.current += 1;
      const nextRev = presenterContentRevRef.current;
      lastPresenterBroadcastVerRef.current = effectiveSessionVer;
      lastPresenterBroadcastRevRef.current = nextRev;
      presenterChannel.current.send({
        type: "version",
        version: effectiveSessionVer,
        contentRev: nextRev,
      });
    }
  }, [effectiveSessionVer]);

  useEffect(() => {
    if (slideReport?.state)
      presenterChannel.current?.send({
        type: "state",
        state: slideReport.state,
        blank: slideBlank,
        version: effectiveSessionVerRef.current,
        contentRev: presenterContentRevRef.current,
      });
  }, [slideReport, slideBlank]);

  const openPresenter = useCallback(() => {
    if (
      !slides ||
      !presentingSlides ||
      !can.edit ||
      typeof BroadcastChannel === "undefined"
    )
      return;
    const token = presenterToken ?? newNonce();
    presenterTokenRef.current = token;
    setPresenterToken(token);
    const presenterVer =
      presenterVersionRef.current ??
      Math.max(version, inlineSessionVer ?? version);
    presenterVersionRef.current = presenterVer;
    setPresenterVersion(presenterVer);
    const url = new URL(
      `${presenterPath(artifact.id, presenterVer)}#session=${token}`,
      location.origin,
    ).href;
    const failed = (message: string) => {
      if (presenterTokenRef.current !== token) return;
      presenterTokenRef.current = null;
      setPresenterToken(null);
      presenterVersionRef.current = null;
      setPresenterVersion(null);
      setPresenterError(message);
    };
    if (window.oaDesktop?.isDesktop && window.oaDesktop.openPresenter) {
      setPresenterError(null);
      void window.oaDesktop
        .openPresenter(url)
        .catch(() => failed("Couldn’t open Presenter view."));
      return;
    }
    const popup = window.open(url, "_blank");
    if (!popup) {
      failed("Allow pop-ups to open Presenter view.");
      return;
    }
    try {
      popup.opener = null;
    } catch {
      // A browser may sever the opener before the window becomes scriptable.
    }
    popup.focus();
    setPresenterError(null);
  }, [
    slides,
    presentingSlides,
    can.edit,
    presenterToken,
    artifact.id,
    version,
    inlineSessionVer,
  ]);
  // Comments (#682). The list lives in a column beside the page, a tab of the
  // side panel, or a dialog (phones, full screen).
  const legacySurface = useSurface(chromeless);
  const surface = topNavV2 && !chromeless ? "panel" : legacySurface;
  // The v2 panel can itself be the phone sheet (#2019, #4987).
  const besideOk = useCanPinBeside(legacySurface);
  const [colOpen, setColOpen] = colState;
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogOpener, setDialogOpener] = useState<HTMLElement | null>(null);
  const openSurface = useRef<(returnFocusTo?: HTMLElement | null) => void>(
    () => {},
  );
  const getBridge = useCallback(() => bridge.current, []);
  const esigningOn = useEsigningFlag();
  const canReadCmt = canReadComments(artifact);
  const showDocSuggestions = canReadCmt;
  const [requestSignOpen, setRequestSignOpen] = useState(false);
  const pinFmt =
    versionInfo?.format ??
    (!explicitVersion || version === artifact.currentVersion
      ? artifact.format
      : undefined);
  const docsRollout = useFlag("docs.enabled");
  const unifyMarkdown = useFlag(DOCS_UNIFY_MARKDOWN_FLAG);
  const markdownReadOnlyReason = useMemo<MarkdownReadOnlyReason | null>(() => {
    if (!unifyMarkdown || artifact.folderSealed) return null;
    if (explicitVersion && version !== artifact.currentVersion) {
      if (fmt !== "markdown" || !versionInfo) return null;
      const hasCompanion = versionInfo.files.some(
        (f) =>
          f.path !== versionInfo.entry &&
          !/\.(?:png|jpe?g|gif|webp)$/i.test(f.path),
      );
      if (hasCompanion) return "companion_files";
      const entryFile = versionInfo.files.find(
        (f) => f.path === versionInfo.entry,
      );
      if ((entryFile?.size ?? 0) > DOC_UNIFY_MAX_MD_BYTES) return "oversized";
      return null;
    }
    if (artifact.markdownReadOnly) return artifact.markdownReadOnly;
    if (fmt !== "markdown") return null;
    if (versionInfo) {
      const hasCompanion = versionInfo.files.some(
        (f) =>
          f.path !== versionInfo.entry &&
          !/\.(?:png|jpe?g|gif|webp)$/i.test(f.path),
      );
      if (hasCompanion) return "companion_files";
      const entryFile = versionInfo.files.find(
        (f) => f.path === versionInfo.entry,
      );
      if ((entryFile?.size ?? 0) > DOC_UNIFY_MAX_MD_BYTES) return "oversized";
    }
    return null;
  }, [
    artifact.currentVersion,
    artifact.folderSealed,
    artifact.markdownReadOnly,
    explicitVersion,
    fmt,
    unifyMarkdown,
    version,
    versionInfo,
  ]);
  const isDocEarly =
    isDocArtifact(artifact) &&
    !(explicitVersion && version !== artifact.currentVersion);
  const inlineReloadRef = useRef<(targetVersion?: number) => void>(() => {});
  const [sourceMode, setSourceMode] = useState(false);
  const effectiveLatest = Math.max(artifact.currentVersion, newest);
  const effectiveVersion = Math.max(version, inlineSessionVer ?? version);
  const viewingLatestForInlineEdit =
    (!explicitVersion || effectiveVersion >= artifact.currentVersion) &&
    effectiveVersion >= effectiveLatest;
  const canDirectInlineFormat = fmt === "html" || fmt === "markdown";
  const canSourceFormat =
    fmt === "html" || fmt === "markdown" || fmt === "code";
  const baseCanInlineEdit =
    knownViewer &&
    shown &&
    !chromeless &&
    gone === null &&
    authed &&
    can.edit &&
    !readOnly &&
    !isDocEarly &&
    !slides &&
    !artifact.folderSealed &&
    markdownReadOnlyReason === null &&
    canSourceFormat;
  const inlineEdit = useInlineEdit({
    artifactId: artifact.id,
    version,
    currentVersion: effectiveLatest,
    eligible: baseCanInlineEdit && canDirectInlineFormat,
    viewingLatest: viewingLatestForInlineEdit,
    getBridge,
    onSaveStart: onInlineSaveStart,
    onSaved: (res) => {
      setInlineSessionVer((prev) =>
        prev === null ? res.version : Math.max(prev, res.version),
      );
      onInlineSavedVersion?.(res.version);
    },
    onReloadLatest: (targetVersion) => {
      inlineReloadRef.current(targetVersion);
    },
  });
  const sourceEdit = useEditSource({
    artifactId: artifact.id,
    version: effectiveVersion,
    currentVersion: effectiveLatest,
    contentHash: versionInfo?.contentHash ?? null,
    format: canSourceFormat ? fmt : undefined,
    entry: versionInfo?.entry,
    files: versionInfo?.files,
    active: sourceMode && baseCanInlineEdit,
    onSaveStart: onInlineSaveStart,
    onSaved: (res) => {
      setInlineSessionVer((prev) =>
        prev === null ? res.version : Math.max(prev, res.version),
      );
      onInlineSavedVersion?.(res.version);
    },
    onReloadLatest: (targetVersion) => {
      setSourceMode(false);
      inlineReloadRef.current(targetVersion);
    },
  });
  useEffect(() => {
    if (!baseCanInlineEdit && sourceMode) {
      setSourceMode(false);
    }
  }, [baseCanInlineEdit, sourceMode]);
  const anyEditActive = inlineEdit.active || sourceMode;
  const anyEditFlushing = sourceMode
    ? sourceEdit.flushing
    : inlineEdit.flushing;
  const anyEditFlushingAll = inlineEdit.flushing || sourceEdit.flushing;
  const anyEditSaving =
    inlineEdit.flushing || inlineEdit.saving || sourceEdit.flushing;
  const exitSourceSavesRef = useRef(new Set<() => void>());
  useEffect(() => {
    void artifact.id;
    const saves = exitSourceSavesRef.current;
    return () => {
      for (const end of Array.from(saves)) {
        end();
      }
      saves.clear();
    };
  }, [artifact.id]);
  const activeEditError = sourceMode ? sourceEdit.error : inlineEdit.error;
  const canInlineEdit =
    baseCanInlineEdit && (viewingLatestForInlineEdit || anyEditActive);
  const inlineEditRef = useRef(inlineEdit);
  inlineEditRef.current = inlineEdit;
  const canInlineEditRef = useRef(canInlineEdit && canDirectInlineFormat);
  canInlineEditRef.current = canInlineEdit && canDirectInlineFormat;
  const [docSuggestions, setDocSuggestions] = useState<SuggestionItem[]>([]);
  const [resolvedSuggestions, setResolvedSuggestions] = useState<
    ResolvedSuggestionItem[]
  >([]);
  const hasDocSuggestions =
    isDocEarly &&
    showDocSuggestions &&
    (docSuggestions.length > 0 || resolvedSuggestions.length > 0);
  const pathname = useLocation({ select: (l) => l.pathname });
  const cmt = useCommentsController({
    disabled: iosReader,
    artifact,
    // Keep readable URLs. Version paths and Inbox previews link to the page.
    viewerPath: pathname.startsWith("/@") ? pathname : viewerPath(artifact.id),
    version,
    pinned: explicitVersion,
    notesOnly: slides,
    authed,
    readOnly,
    pinFormat: pinFmt === "image" || pinFmt === "pdf" ? pinFmt : null,
    contentHash: versionInfo?.contentHash ?? null,
    getBridge,
    locateElement,
    locateArtboard,
    openSurface: (returnFocusTo) => openSurface.current(returnFocusTo),
    besideOk,
    viewerName: viewer?.name ?? viewer?.email ?? null,
    viewerId: meId ?? null,
    outsider: authed && role === "guest",
    shown,
    suspendSelection: anyEditActive,
    activeState,
    viewState,
  });

  // #4232: Manual Slides editing behind Quonfig `slides.manual_edit`.
  const canSlideModeSurface =
    slidesManualEditOn &&
    shown &&
    !chromeless &&
    gone === null &&
    authed &&
    !artifact.folderSealed &&
    viewingLatestForInlineEdit;
  const slideCanEdit = canSlideModeSurface && can.edit && !readOnly;
  const slideCanComment = canSlideModeSurface && cmt.enabled && cmt.canComment;
  const showSlideModeSwitcher = slideCanEdit || slideCanComment;
  const slidesEditorEnabled = canSlideModeSurface && showSlideModeSwitcher;
  const [pickedSlideMode, setPickedSlideMode] = useState<DocMode | null>(null);
  const effectiveSlideMode: DocMode =
    broadcast.mine || !showSlideModeSwitcher
      ? "viewing"
      : !slideCanEdit
        ? pickedSlideMode === "viewing"
          ? "viewing"
          : "suggesting"
        : (pickedSlideMode ?? "editing");
  const [slideNotesOpen, setSlideNotesOpen] = useState(false);
  const [slideSourceMode, setSlideSourceMode] = useState(false);
  const [selectedSlideIdx, setSelectedSlideIdx] = useState(0);
  const selectedSlideIdxRef = useRef(0);
  selectedSlideIdxRef.current = selectedSlideIdx;
  /** The frame has had time to say it can draw its slides, whether or not it did (#5257). */
  const [slidesFrameLoaded, setSlidesFrameLoaded] = useState(false);
  const slidesSavedVersionRef = useRef(version);
  slidesSavedVersionRef.current = Math.max(version, inlineSessionVer ?? 0);
  const [selectedCanvasElId, setSelectedCanvasElId] = useState<string | null>(
    null,
  );
  const pendingGotoSlideRef = useRef<number | null>(null);
  const slideTouchRef = useRef<() => void>(() => {});
  const slidesInlineEditRef = useRef<ReturnType<typeof useInlineEdit> | null>(
    null,
  );
  const slidesInlineRevokedRef = useRef(false);
  const slidesInlineAutoRef = useRef<{
    eligible: boolean;
    frameKey: number;
    exited: boolean;
  }>({ eligible: false, frameKey: -1, exited: false });
  const slidesTransitionBusyRef = useRef(false);
  const slidesTransitionGenRef = useRef(0);
  const presentingTransitionRef = useRef(false);
  const pendingGoLiveRef = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset inline-edit auto-entry guard and invalidate in-flight transitions on artifact/version/visibility change or unmount
  useEffect(() => {
    slidesInlineRevokedRef.current = false;
    slidesInlineAutoRef.current = {
      eligible: false,
      frameKey: -1,
      exited: false,
    };
    slidesTransitionGenRef.current += 1;
    slidesTransitionBusyRef.current = false;
    presentingTransitionRef.current = false;
    pendingGoLiveRef.current = false;
    return () => {
      slidesTransitionGenRef.current += 1;
      slidesTransitionBusyRef.current = false;
      presentingTransitionRef.current = false;
      pendingGoLiveRef.current = false;
    };
  }, [artifact.id, explicitVersion, shown]);
  const slidesQc = useQueryClient();

  const slidesEditor = useSlidesEditor({
    artifactId: artifact.id,
    version: viewingLatestForInlineEdit ? effectiveVersion : version,
    currentVersion: effectiveLatest,
    contentHash: versionInfo?.contentHash ?? null,
    entry: versionInfo?.entry,
    files: versionInfo?.files,
    enabled: slidesEditorEnabled,
    canEdit: slideCanEdit,
    sourceMode:
      slideSourceMode && slideCanEdit && effectiveSlideMode === "editing",
    onSaveStart: onInlineSaveStart,
    onBeforeCommit: async () => {
      if (!slidesInlineEditRef.current?.active) return true;
      return slidesInlineEditRef.current.flushAndSave();
    },
    onSaved: (res, meta) => {
      setInlineSessionVer((prev) =>
        prev === null ? res.version : Math.max(prev, res.version),
      );
      onInlineSavedVersion?.(res.version);
      slidesInlineEditRef.current?.syncAfterSameTabSave(res.version);
      if (
        presenterChannel.current &&
        (meta.bundleChanged ||
          res.version !== lastPresenterBroadcastVerRef.current)
      ) {
        presenterContentRevRef.current += 1;
        const nextRev = presenterContentRevRef.current;
        lastPresenterBroadcastVerRef.current = res.version;
        lastPresenterBroadcastRevRef.current = nextRev;
        presenterChannel.current.send({
          type: "version",
          version: res.version,
          contentRev: nextRev,
        });
      }
      void slidesQc.invalidateQueries({ queryKey: qk.artifact(artifact.id) });
      void slidesQc.invalidateQueries({ queryKey: qk.versions(artifact.id) });
      // #5257: the frame that made a change already shows it; loading it again
      // would only blink and lose the selection.
      if (
        meta.bundleChanged &&
        meta.frameRev !== slidesLoadedFrameRevRef.current
      ) {
        setSlidesFrameTarget((prev) => ({
          version: Math.max(prev?.version ?? 0, res.version),
          rev: (prev?.rev ?? 0) + 1,
          frameRev: meta.frameRev,
        }));
        if (meta.targetSlideIndex !== undefined) {
          pendingGotoSlideRef.current = meta.targetSlideIndex;
        }
      }
    },
    onNotesChanged: (nextNotes) => {
      presenterChannel.current?.send({ type: "notes", notes: nextNotes });
    },
    onReloadLatest: (targetVersion) => {
      setSlideSourceMode(false);
      inlineReloadRef.current(targetVersion);
    },
  });
  latestSlideNotesRef.current =
    slidesEditorEnabled && slideCanEdit && slidesEditor.notesLoaded
      ? slidesEditor.notes
      : null;

  const slidesFrameRevRef = useRef(0);
  slidesFrameRevRef.current = slidesEditor.frameRev;
  const slideObjectsRef = useRef<ReturnType<typeof useSlideObjects> | null>(
    null,
  );
  /** #5257: load the last saved deck into the frame again, on the same slide. */
  const reloadSlideFrame = useCallback(() => {
    pendingGotoSlideRef.current = selectedSlideIdxRef.current;
    setSlidesFrameTarget((prev) => ({
      version: Math.max(prev?.version ?? 0, slidesSavedVersionRef.current),
      rev: (prev?.rev ?? 0) + 1,
      frameRev: slidesFrameRevRef.current,
    }));
  }, []);

  const flushSlidesInlineThen = useCallback(
    (
      next: () => void | Promise<void>,
      opts?: { waitForSync?: boolean; onFailed?: () => void },
    ): boolean => {
      const ie = slidesInlineEditRef.current;
      const objects = slideObjectsRef.current;
      const gen = slidesTransitionGenRef.current;
      const alive = () => slidesTransitionGenRef.current === gen;
      const runNext = async () => {
        if (!alive()) return;
        try {
          await next();
        } catch {
          if (alive()) opts?.onFailed?.();
        }
      };
      if (!ie?.active) {
        if (opts?.waitForSync || objects?.canEdit) {
          if (slidesTransitionBusyRef.current) return false;
          slidesTransitionBusyRef.current = true;
          void (async () => {
            try {
              await objects?.settle();
              if (!alive()) return;
              await slidesEditor.waitForExternalSync();
              if (!alive()) return;
              await runNext();
            } catch {
              if (alive()) opts?.onFailed?.();
            } finally {
              if (alive()) slidesTransitionBusyRef.current = false;
            }
          })();
          return true;
        }
        if (slidesTransitionBusyRef.current) return false;
        let maybePromise: void | Promise<void>;
        try {
          maybePromise = next();
        } catch {
          if (alive()) opts?.onFailed?.();
          return true;
        }
        if (
          maybePromise &&
          typeof (maybePromise as Promise<unknown>).then === "function"
        ) {
          slidesTransitionBusyRef.current = true;
          void (maybePromise as Promise<void>)
            .catch(() => {
              if (alive()) opts?.onFailed?.();
            })
            .finally(() => {
              if (alive()) slidesTransitionBusyRef.current = false;
            });
        }
        return true;
      }
      if (slidesTransitionBusyRef.current) return false;
      slidesTransitionBusyRef.current = true;
      slidesInlineAutoRef.current.exited = true;
      void (async () => {
        try {
          await objects?.settle();
          if (!alive()) return;
          const ok = await ie.done();
          if (!alive()) return;
          if (ok) {
            if (opts?.waitForSync) {
              await slidesEditor.waitForExternalSync();
              if (!alive()) return;
            }
            await runNext();
          } else {
            // Flush failed: remain in editing mode with the error banner visible.
            slidesInlineAutoRef.current.exited = false;
            opts?.onFailed?.();
          }
        } catch {
          if (alive()) {
            slidesInlineAutoRef.current.exited = false;
            opts?.onFailed?.();
          }
        } finally {
          if (alive()) slidesTransitionBusyRef.current = false;
        }
      })();
      return true;
    },
    [slidesEditor.waitForExternalSync],
  );

  const enterSlidePresentation = useCallback(
    (goLive: boolean) => {
      if (presentingSlides) {
        if (goLive) broadcastRef.current.start();
        else togglePresentation();
        return;
      }
      if (goLive && presentingTransitionRef.current) {
        pendingGoLiveRef.current = true;
        return;
      }
      if (slidesTransitionBusyRef.current || presentingTransitionRef.current)
        return;
      if (!slideCanEdit) {
        togglePresentation();
        if (goLive) broadcastRef.current.start();
        return;
      }
      const gen = slidesTransitionGenRef.current;
      const alive = () => slidesTransitionGenRef.current === gen;
      presentingTransitionRef.current = true;
      pendingGoLiveRef.current = goLive;
      const started = flushSlidesInlineThen(
        async () => {
          let flushed = false;
          try {
            flushed = (await slidesEditor.flush()) === true;
          } catch {
            flushed = false;
          }
          if (!alive()) return;
          const startLive = pendingGoLiveRef.current;
          presentingTransitionRef.current = false;
          pendingGoLiveRef.current = false;
          if (!flushed) {
            slidesInlineAutoRef.current.exited = false;
            return;
          }
          togglePresentation();
          if (startLive) broadcastRef.current.start();
        },
        {
          onFailed: () => {
            if (!alive()) return;
            presentingTransitionRef.current = false;
            pendingGoLiveRef.current = false;
          },
        },
      );
      if (!started && alive()) {
        presentingTransitionRef.current = false;
        pendingGoLiveRef.current = false;
      }
    },
    [
      presentingSlides,
      slideCanEdit,
      flushSlidesInlineThen,
      slidesEditor.flush,
      togglePresentation,
    ],
  );

  const flushSlidesInlineAndSync = useCallback(
    (mutate: () => void) => {
      const ie = slidesInlineEditRef.current;
      const objects = slideObjectsRef.current;
      if (!ie?.active && !objects?.canEdit) {
        mutate();
        return;
      }
      if (slidesTransitionBusyRef.current) return;
      const gen = slidesTransitionGenRef.current;
      const alive = () => slidesTransitionGenRef.current === gen;
      slidesTransitionBusyRef.current = true;
      void Promise.resolve(objects?.settle())
        .then(() => {
          if (!alive()) return false;
          return ie?.active ? ie.flushAndSave() : true;
        })
        .then(async (ok) => {
          if (!ok || !alive()) return;
          await slidesEditor.waitForExternalSync();
          if (!alive()) return;
          mutate();
        })
        .finally(() => {
          if (alive()) slidesTransitionBusyRef.current = false;
        });
    },
    [slidesEditor.waitForExternalSync],
  );

  // The desktop Window menu uses the same audience state and one-use
  // presenter channel as the toolbar.
  const menuPresenter = useRef(false);
  useEffect(() => {
    if (!slides || !can.edit || !navigator.userAgent.includes("Electron/"))
      return;
    if (menuPresenter.current && presentingSlides) {
      menuPresenter.current = false;
      openPresenter();
    }
    const start = (event: Event) => {
      event.preventDefault();
      if (presentingSlides) openPresenter();
      else {
        flushSlidesInlineThen(() => {
          menuPresenter.current = true;
          if (slideCanEdit) void slidesEditor.flush();
          togglePresentation();
        });
      }
    };
    window.addEventListener("oa-open-presenter", start);
    window.addEventListener("oa-end-presenter", stopPresentation);
    return () => {
      window.removeEventListener("oa-open-presenter", start);
      window.removeEventListener("oa-end-presenter", stopPresentation);
    };
  }, [
    slides,
    can.edit,
    slideCanEdit,
    slidesEditor.flush,
    flushSlidesInlineThen,
    presentingSlides,
    openPresenter,
    togglePresentation,
    stopPresentation,
  ]);
  // Keep selectedSlideIdx synced with iframe player state and honor pending goto after deck reload.
  useEffect(() => {
    const reported = slideReport?.frame === el ? slideReport?.state : undefined;
    if (!reported) return;
    if (pendingGotoSlideRef.current !== null) {
      const target = Math.max(
        0,
        Math.min(reported.count - 1, pendingGotoSlideRef.current),
      );
      pendingGotoSlideRef.current = null;
      setSelectedSlideIdx(target);
      if (target !== reported.index) {
        sendSlideCommand("goto", { index: target, step: 0 });
      }
      return;
    }
    setSelectedSlideIdx(reported.index);
  }, [slideReport, el, sendSlideCommand]);

  // Close editor-only drawers when leaving editing mode or starting presentation.
  useEffect(() => {
    if (!slideCanEdit || effectiveSlideMode !== "editing" || presentingSlides) {
      if (slideSourceMode) setSlideSourceMode(false);
      if (effectiveSlideMode === "viewing" || presentingSlides) {
        if (slideNotesOpen) setSlideNotesOpen(false);
      }
    }
  }, [
    slideCanEdit,
    effectiveSlideMode,
    presentingSlides,
    slideSourceMode,
    slideNotesOpen,
  ]);

  const handleSlideModeChange = useCallback(
    (nextMode: DocMode) => {
      if (nextMode !== "editing" && slideCanEdit) {
        flushSlidesInlineThen(() => {
          void slidesEditor.flush();
          setSlideSourceMode(false);
          if (nextMode === "viewing") {
            setSlideNotesOpen(false);
          }
          setPickedSlideMode(nextMode);
        });
        return;
      }
      if (nextMode === "viewing") {
        setSlideNotesOpen(false);
      }
      setPickedSlideMode(nextMode);
    },
    [slideCanEdit, slidesEditor.flush, flushSlidesInlineThen],
  );

  const toggleSlideSourceMode = useCallback(() => {
    if (slideSourceMode) {
      void slidesEditor.flush().then((ok) => {
        if (ok) setSlideSourceMode(false);
      });
    } else {
      flushSlidesInlineThen(
        () => {
          setSlideSourceMode(true);
        },
        { waitForSync: true },
      );
    }
  }, [slideSourceMode, slidesEditor.flush, flushSlidesInlineThen]);

  const selectSlide = useCallback(
    (index: number) => {
      void slideObjectsRef.current?.settle();
      slidesInlineEditRef.current?.flushFrameOnly();
      setSelectedSlideIdx(index);
      slideTouchRef.current();
      sendSlideCommand("goto", { index, step: 0 });
    },
    [sendSlideCommand],
  );
  const pendingSelectElRef = useRef<string | null>(null);
  const selectSlideRef = useRef(selectSlide);
  selectSlideRef.current = selectSlide;

  const handleSlideAdd = useCallback(() => {
    flushSlidesInlineAndSync(() => {
      const nextIdx = slidesEditor.addSlide();
      if (nextIdx !== null) setSelectedSlideIdx(nextIdx);
    });
  }, [flushSlidesInlineAndSync, slidesEditor.addSlide]);

  const handleSlideDuplicate = useCallback(
    (index: number) => {
      flushSlidesInlineAndSync(() => {
        const nextIdx = slidesEditor.duplicateSlide(index);
        if (nextIdx !== null) setSelectedSlideIdx(nextIdx);
      });
    },
    [flushSlidesInlineAndSync, slidesEditor.duplicateSlide],
  );

  const handleSlideReorder = useCallback(
    (fromIndex: number, toIndex: number) => {
      flushSlidesInlineAndSync(() => {
        const nextIdx = slidesEditor.reorderSlide(fromIndex, toIndex);
        if (nextIdx !== null) setSelectedSlideIdx(nextIdx);
      });
    },
    [flushSlidesInlineAndSync, slidesEditor.reorderSlide],
  );

  const handleSlideDelete = useCallback(
    (index: number) => {
      flushSlidesInlineAndSync(() => {
        const nextIdx = slidesEditor.deleteSlide(index);
        if (nextIdx !== null) {
          setSelectedSlideIdx(nextIdx);
          setSelectedCanvasElId(null);
        }
      });
    },
    [flushSlidesInlineAndSync, slidesEditor.deleteSlide],
  );

  const safeSlideIdx = slidesEditor.deck
    ? Math.min(
        selectedSlideIdx,
        Math.max(0, slidesEditor.deck.slides.length - 1),
      )
    : 0;
  // #4232 Slice 3: Suggesting mode posts tracked slide edits as note threads
  // and shows them in the shared Comments & Suggestions rail.
  const slideSuggestions = useSlideSuggestions({
    artifactId: artifact.id,
    guest: cmt.guest,
    enabled: slidesEditorEnabled && canReadCmt && cmt.enabled,
    canEdit: slideCanEdit,
    canComment: slideCanComment,
    viewerId: meId ?? null,
    threads: cmt.threads,
    editor: slidesEditor,
    onFocus: (index, elementId) => {
      if (index !== safeSlideIdx) {
        pendingSelectElRef.current = elementId;
        selectSlideRef.current(index);
      } else {
        setSelectedCanvasElId(elementId);
      }
    },
  });
  const slideSuggesting =
    slideSuggestions.context !== null &&
    slideCanComment &&
    effectiveSlideMode === "suggesting";
  const showVisualCanvas =
    slides &&
    slidesEditorEnabled &&
    ((slideCanEdit && effectiveSlideMode === "editing") || slideSuggesting) &&
    !presentingSlides &&
    !readingSlides &&
    !slideSourceMode;
  const canvasDeck = slideSuggesting
    ? (slideSuggestions.preview?.deck ?? null)
    : slidesEditor.deck;
  const canvasHtml = slideSuggesting
    ? (slideSuggestions.preview?.html ?? null)
    : slidesEditor.deckHtml;
  const currentSlideCanvas = useMemo(
    () =>
      showVisualCanvas
        ? parseSlideCanvas(canvasDeck, canvasHtml, safeSlideIdx, {
            usedIds: slidesEditor.usedElementIds,
          })
        : null,
    [
      showVisualCanvas,
      canvasDeck,
      canvasHtml,
      slidesEditor.usedElementIds,
      safeSlideIdx,
    ],
  );
  /** Suggesting mode: turn a canvas change into a tracked suggestion against the real deck. */
  const suggestCanvasChange = useCallback(
    (elementId: string, change: Parameters<typeof buildSlideEdit>[1]): void => {
      const real = parseSlideCanvas(
        slidesEditor.deck,
        slidesEditor.deckHtml,
        safeSlideIdx,
        { usedIds: slidesEditor.usedElementIds },
      );
      const el = real?.elements.find((e) => e.id === elementId);
      if (!real || !el) return;
      void slideSuggestions.suggest(
        real.slideId,
        elementId,
        change.op,
        buildSlideEdit(el, change),
      );
    },
    [
      slidesEditor.deck,
      slidesEditor.deckHtml,
      slidesEditor.usedElementIds,
      safeSlideIdx,
      slideSuggestions.suggest,
    ],
  );
  const visualCanvasActive = showVisualCanvas && currentSlideCanvas !== null;
  // #5250 Phase 1: enable #4143 in-place text editing directly on the real slide
  // iframe when a rich HTML/CSS deck bypasses SlidesVisualCanvas in Editing mode.
  const slidesInlineIframeEligible =
    slides &&
    slidesEditorEnabled &&
    slideCanEdit &&
    effectiveSlideMode === "editing" &&
    !presentingSlides &&
    !readingSlides &&
    !slideSourceMode &&
    !visualCanvasActive &&
    slidesEditor.deckHtml !== null &&
    knownViewer;
  const slidesInlineEdit = useInlineEdit({
    artifactId: artifact.id,
    version: viewingLatestForInlineEdit ? effectiveVersion : version,
    currentVersion: effectiveLatest,
    eligible: slidesInlineIframeEligible,
    viewingLatest: viewingLatestForInlineEdit,
    getBridge,
    onSaveStart: onInlineSaveStart,
    onSaved: (res) => {
      setInlineSessionVer((prev) =>
        prev === null ? res.version : Math.max(prev, res.version),
      );
      onInlineSavedVersion?.(res.version);
      slidesEditor.syncAfterExternalSave(res.version, res.contentHash);
      if (
        presenterChannel.current &&
        res.version !== lastPresenterBroadcastVerRef.current
      ) {
        presenterContentRevRef.current += 1;
        const nextRev = presenterContentRevRef.current;
        lastPresenterBroadcastVerRef.current = res.version;
        lastPresenterBroadcastRevRef.current = nextRev;
        presenterChannel.current.send({
          type: "version",
          version: res.version,
          contentRev: nextRev,
        });
      }
      void slidesQc.invalidateQueries({ queryKey: qk.artifact(artifact.id) });
      void slidesQc.invalidateQueries({ queryKey: qk.versions(artifact.id) });
    },
    onReloadLatest: (targetVersion) => {
      slidesInlineAutoRef.current.exited = true;
      inlineReloadRef.current(targetVersion);
    },
    onRevoked: () => {
      slidesInlineRevokedRef.current = true;
      slidesInlineAutoRef.current.exited = true;
    },
  });
  slidesInlineEditRef.current = slidesInlineEdit;
  inlineEditRef.current = slides ? slidesInlineEdit : inlineEdit;
  canInlineEditRef.current = slides
    ? slidesInlineIframeEligible
    : canInlineEdit && canDirectInlineFormat;
  // #5257: objects on the real slide of a styled deck. A deck the visual canvas
  // can draw, and Suggesting, keep their own tools.
  const slideStageActive =
    slides &&
    slidesEditorEnabled &&
    slideCanEdit &&
    effectiveSlideMode === "editing" &&
    !presentingSlides &&
    !readingSlides &&
    !slideSourceMode &&
    !visualCanvasActive &&
    slidesEditor.deckHtml !== null &&
    slidesEditor.canEditCanvas;
  const slideStageActiveRef = useRef(false);
  slideStageActiveRef.current = slideStageActive;
  const slideFrameSynced = slidesLoadedFrameRev === slidesEditor.frameRev;
  const slideSaveBlocked =
    slideStageActive &&
    (slidesEditor.error?.kind === "error" ||
      slidesEditor.error?.kind === "conflict");
  const sendSlideEdit = useCallback(
    (command: SlideEditCommand) => bridge.current?.slideEdit(command) ?? false,
    [],
  );
  const slideObjects = useSlideObjects({
    enabled: slideStageActive,
    synced: slideFrameSynced,
    locked: slideSaveBlocked,
    slideIndex: safeSlideIdx,
    editor: slidesEditor,
    send: sendSlideEdit,
    flushText: async () => {
      const ie = slidesInlineEditRef.current;
      const ok = ie?.active ? await ie.flushAndSave() : true;
      await slidesEditor.waitForExternalSync();
      return ok;
    },
    reloadFrame: reloadSlideFrame,
  });
  slideObjectsRef.current = slideObjects;
  const slideFilmstripShown =
    slides &&
    slidesEditorEnabled &&
    !presentingSlides &&
    !readingSlides &&
    !slideSourceMode &&
    effectiveSlideMode !== "viewing";
  const slideThumbs = useSlideThumbs({
    enabled: slideFilmstripShown,
    deck: slidesEditor.deck,
    deckHtml: slidesEditor.deckHtml,
    synced: slideFrameSynced,
    epoch: slideObjects.epoch,
    loaded: slidesFrameLoaded,
    currentIndex: safeSlideIdx,
    paused: slideObjects.typing || slideObjects.busy,
    send: sendSlideEdit,
  });
  const onSlideEditRef = useRef<(m: SlideEditFrameMessage) => void>(() => {});
  onSlideEditRef.current = (m) => {
    slideObjects.onMessage(m);
    slideThumbs.onMessage(m);
  };
  const discardSlideChange = useCallback(() => {
    const was = slidesEditor.latest().html;
    const back = slidesEditor.discardUnsaved();
    const { html } = slidesEditor.latest();
    slideObjects.discarded(was, html);
    void back.then(() => {
      const now = slidesEditor.latest().html;
      if (now !== html) slideObjects.discarded(html, null);
      reloadSlideFrame();
    });
  }, [
    slidesEditor.discardUnsaved,
    slidesEditor.latest,
    slideObjects.discarded,
    reloadSlideFrame,
  ]);

  const selectedCanvasElement = useMemo(
    () =>
      visualCanvasActive && selectedCanvasElId
        ? (currentSlideCanvas.elements.find(
            (el) => el.id === selectedCanvasElId,
          ) ?? null)
        : null,
    [visualCanvasActive, currentSlideCanvas, selectedCanvasElId],
  );

  // Clear element selection when switching slides, modes, or leaving visual canvas.
  const activeSlideIdForSelection = currentSlideCanvas?.slideId ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear selection strictly when slide or canvas availability changes
  useEffect(() => {
    // A suggestion card focused on another slide selects its element there (#4232).
    const pendingEl = pendingSelectElRef.current;
    pendingSelectElRef.current = null;
    setSelectedCanvasElId(pendingEl);
  }, [activeSlideIdForSelection, visualCanvasActive]);

  const handleCanvasAddText = useCallback(() => {
    const res = slidesEditor.addTextElement(safeSlideIdx);
    if (res) setSelectedCanvasElId(res.selectedElementId);
  }, [slidesEditor.addTextElement, safeSlideIdx]);

  const handleCanvasAddShape = useCallback(() => {
    const res = slidesEditor.addShapeElement(safeSlideIdx);
    if (res) setSelectedCanvasElId(res.selectedElementId);
  }, [slidesEditor.addShapeElement, safeSlideIdx]);

  const handleCanvasCycleColor = useCallback(() => {
    if (!selectedCanvasElement) return;
    if (slideSuggesting) {
      const el = selectedCanvasElement;
      suggestCanvasChange(el.id, {
        op: "color",
        color: nextCanvasPaletteColor(
          el.kind === "shape" ? (el.fill ?? el.color) : el.color,
        ),
      });
      return;
    }
    slidesEditor.cycleElementColor(safeSlideIdx, selectedCanvasElement.id);
  }, [
    slidesEditor.cycleElementColor,
    safeSlideIdx,
    selectedCanvasElement,
    slideSuggesting,
    suggestCanvasChange,
  ]);

  const handleCanvasDeleteElement = useCallback(() => {
    if (!selectedCanvasElement) return;
    if (slideSuggesting) {
      suggestCanvasChange(selectedCanvasElement.id, { op: "delete" });
      return;
    }
    const res = slidesEditor.deleteElement(
      safeSlideIdx,
      selectedCanvasElement.id,
    );
    if (res) setSelectedCanvasElId(res.selectedElementId);
  }, [
    slidesEditor.deleteElement,
    safeSlideIdx,
    selectedCanvasElement,
    slideSuggesting,
    suggestCanvasChange,
  ]);

  const slideEditBusy =
    slidesManualEditOn &&
    (slidesEditor.flushing ||
      slidesInlineEdit.flushing ||
      slidesInlineEdit.saving ||
      slideSourceMode ||
      effectiveSlideMode === "editing");
  // #5685: `slideEditBusy` holds live version swaps off for all of Editing.
  // Reload only waits for work that is saving or not saved.
  const slideSaving =
    slidesEditor.flushing ||
    slidesInlineEdit.flushing ||
    slidesInlineEdit.saving;
  const slideUnsaved =
    slidesEditor.unsaved ||
    slidesInlineEdit.unsaved ||
    slideObjects.unsaved ||
    slideObjects.typing;
  const busyActive = anyEditActive || slideEditBusy;
  const busyFlushing =
    anyEditFlushingAll || slidesEditor.flushing || slidesInlineEdit.flushing;
  const busySaving =
    anyEditSaving ||
    slidesEditor.flushing ||
    slidesInlineEdit.flushing ||
    slidesInlineEdit.saving;
  useEffect(() => {
    if (!shown) return;
    onInlineEditBusy?.({
      active: busyActive,
      flushing: busyFlushing,
      saving: busySaving,
    });
  }, [shown, onInlineEditBusy, busyActive, busyFlushing, busySaving]);
  useEffect(() => {
    return () => {
      if (shown) {
        onInlineEditBusy?.({ active: false, flushing: false, saving: false });
      }
    };
  }, [shown, onInlineEditBusy]);
  // The card being read is a pin's: the phone sheet shortens so its pin stays
  // in view (#1657).
  // #2019: so is a pin being placed on a phone: the flag stays in view while the box is typed in.
  const pinCard =
    cmt.threads.find((t) => t.id === cmt.active && t.anchor.kind === "pin")
      ?.id ?? (cmt.draft && "pin" in cmt.draft ? "new-pin" : null);
  // #1783: a pin with replies needs the half height to show one.
  const pinReplies =
    (cmt.threads.find((t) => t.id === pinCard)?.comments.length ?? 0) > 1;
  // A sheet or overlay would cover the page: leave it while placing a pin.
  useEffect(() => {
    if (cmt.mode === "pin") setDialogOpen(false);
  }, [cmt.mode]);
  // #3053: the dialog's open flag outlives the dialog. Rotating or resizing out
  // of the phone layout unmounts it with the flag still set, so the next
  // rotation back raised the sheet and its dimmed backdrop again, unasked.
  useEffect(() => {
    if (surface !== "dialog") {
      setDialogOpen(false);
      setDialogOpener(null);
    }
  }, [surface]);
  const cmtRef = useRef(cmt);
  cmtRef.current = cmt;
  // #2590: the guest's own comments, once loaded, for the after-first-comment offer.
  const offer = useFirstCommentOffer(
    role === "guest" && authed,
    cmt.loading || cmt.error
      ? null
      : cmt.threads.reduce(
          (n, t) => n + t.comments.filter((c) => c.author.me).length,
          0,
        ),
  );
  const commentsOn =
    cmt.enabled && (authed || cmt.canComment || cmt.threads.length > 0);
  const effectiveCommentsOn = commentsOn || (!iosReader && hasDocSuggestions);
  // The panel's Comments tab: offered only where comments (or doc suggestions)
  // are on and the list isn't a dialog; a link to it elsewhere falls back to Versions.
  const commentsTab = effectiveCommentsOn && surface !== "dialog";
  // Not state: a drag would re-render the whole viewer on every pointermove.
  const rootRef = viewerElement;
  useCommentsWidthVar(rootRef, topNavV2);
  const tab: PanelTab = !authed
    ? "comments"
    : requestedTab === "connections" && !knowledgeGraphOn
      ? topNavV2
        ? "details"
        : "versions"
      : topNavV2 &&
          ((requestedTab === "attachments" && !knownViewer) ||
            (requestedTab === "comments" && !commentsTab))
        ? "details"
        : (requestedTab === "comments" && !commentsTab) ||
            (requestedTab === "properties" && (!design || native))
          ? "versions"
          : requestedTab;
  const propertiesToggle =
    design && authed && gone === null
      ? {
          open: panelOpen && tab === "properties",
          onClick: () =>
            setPanel(!(panelOpen && tab === "properties"), "properties"),
        }
      : undefined;
  // Closed until asked for (#1731): the Comments button, a selection, a pin or
  // a thread's highlight opens it (each calls openSurface). A list that fails
  // to load opens it too, so the failure and its Retry are seen.
  const columnShown = colOpen ?? (cmt.enabled && cmt.error != null);
  // Where the list is on screen its Pin button is the cue; otherwise (a closed
  // column, another panel tab, a phone with no sheet) the bar is, so pin mode
  // never runs unannounced. Hidden under the sheet too: it would overlap it.
  const listShown =
    surface === "dialog"
      ? dialogOpen
      : panelOpen
        ? commentsTab && tab === "comments"
        : surface === "column" && columnShown;
  openSurface.current = (returnFocusTo) => {
    if (iosReader) return;
    if (surface === "dialog") {
      setDialogOpener(returnFocusTo ?? null);
      setDialogOpen(true);
    } else if (surface === "panel" || panelOpen) {
      if (!panelOpen || tab !== "comments") setPanel(true, "comments");
    } else setColOpen(true);
  };
  // Closing the list drops an unsent, empty draft with its selection; a typed
  // one stays (hidden), as before.
  const wasShown = useRef(false);
  const { dropDraft } = cmt;
  useEffect(() => {
    if (wasShown.current && !listShown) dropDraft();
    wasShown.current = listShown;
  }, [listShown, dropDraft]);
  // Latest values for the effect: the parent's key remounts this on id/version change.
  const formatRef = useRef(vformat);
  formatRef.current = vformat;
  const knownViewerRef = useRef(knownViewer);
  knownViewerRef.current = knownViewer;
  // A pending Share edit must never grant the frame new capabilities.
  const confirmed =
    useConfirmedData<ArtifactSummary>(qk.artifact(artifact.id)) ?? artifact;
  const agentActions =
    useFlag("artifacts.agent_actions") &&
    shown &&
    authed &&
    !!meId &&
    !readOnly &&
    role !== "guest" &&
    !embedded &&
    !isEmbed() &&
    !gone &&
    !signedOut &&
    !confirmed.folderSealed &&
    can.edit &&
    fmt === "html" &&
    confirmed.format === "html" &&
    confirmed.capabilities.agent === true &&
    (!explicitVersion || version === confirmed.currentVersion);
  const latest = useRef({ artifact: confirmed, viewer, theme });
  latest.current = { artifact: confirmed, viewer, theme };
  // #2287: the Welcome page may ask how far the checklist is; the bridge
  // answers only the owner, and (#2632) a member, on their own Welcome.
  const member = isMember(role);
  // From the props the shell already has (no fetch of its own): the bridge
  // adds the rest (who added them, the sixth step) from R.onboarding.
  const greet: WelcomeGreet | undefined =
    member && viewer ? { firstName: firstName(viewer.name), org } : undefined;
  const gate = useRef<{
    owner: boolean;
    member: boolean;
    greet?: WelcomeGreet;
  }>({ owner: role === "owner", member, greet });
  gate.current = { owner: role === "owner", member, greet };
  const fx = useArtifactSideEffects(
    artifact,
    version,
    () => bridge.current?.requestThumbnail() ?? false,
  );
  const fxRef = useRef(fx);
  fxRef.current = fx;

  // The slow notice: armed on each frame load, cleared by hello, gone for this view
  // once dismissed. Reloading remounts the frame (and so the bridge) with a fresh
  // URL; one reload per frame load, so a double click counts once.
  const cpu = useCpuSignals(role, plan);
  // Since this frame's last intentional load: did the runtime say hello, has
  // the viewer mutated unsaved form/input state, or is the frame engaged. Read
  // by the safe-swap rule.
  const fs = useRef<FrameState>({
    hello: false,
    dirty: false,
    engaged: false,
  });
  const cbs = useRef({
    onReady,
    onFrameHello,
    onDirty,
    onAccessLost,
    onScroll,
  });
  cbs.current = { onReady, onFrameHello, onDirty, onAccessLost, onScroll };
  // #3037: the live data boxes this page's code has called for. The layer
  // remounts per version, so a new version starts the marks over.
  const [usedCaps, setUsedCaps] = useState<ReadonlySet<keyof Capabilities>>(
    new Set(),
  );
  const noteUse = useCallback((cap: keyof Capabilities) => {
    setUsedCaps((prev) => (prev.has(cap) ? prev : new Set(prev).add(cap)));
  }, []);
  // #5710 (DoR KM84VGVaxBGjbJgC v3): what this page asked for and still can't
  // do. Only people who can change the page's permissions, on a live page of
  // their own code, see it. The count follows the server's capabilities, so
  // an unsaved edit never clears it.
  const memoryLocked = Boolean(artifact.folderSealed);
  const agentOwner =
    useFlag("artifacts.agent_actions") && !!meId && meId === artifact.owner.id;
  const permissionCue =
    useFlag("viewer.permission_requests") &&
    topNavV2 &&
    !chromeless &&
    authed &&
    role !== "guest" &&
    can.setVisibility &&
    !readOnly &&
    gone === null &&
    !memoryLocked &&
    fmt === "html" &&
    confirmed.format === "html";
  const requestedPermissions = useMemo(
    () =>
      permissionCue
        ? requestedPermissionKeys(usedCaps, confirmed.capabilities, {
            agent: agentOwner,
          })
        : [],
    [permissionCue, usedCaps, confirmed.capabilities, agentOwner],
  );
  const permissionPrompt = usePermissionPrompt(requestedPermissions);
  const [permissionReview, setPermissionReview] = useState(0);
  const [permissionStatus, setPermissionStatus] =
    useState<PermissionStatus | null>(null);
  const reviewReturn = useRef(false);
  const reviewPermissions = useCallback((fromPrompt?: boolean) => {
    reviewReturn.current = fromPrompt ?? reviewReturn.current;
    setPermissionReview((n) => n + 1);
    setShareOpen(true);
  }, []);
  // Fixed at mount: a swap shows this layer on load, before its hello.
  const restore = useRef(restoreScroll);
  // Register before the native effect so frames.current.get(version) never misses on cache hits.
  // biome-ignore lint/correctness/useExhaustiveDependencies: register the same native frame when the version changes
  useEffect(() => {
    onFrame?.(fs.current);
  }, [version]);
  useEffect(() => {
    if (!native) return;
    fs.current.nativeDesign = true;
    fs.current.hello = true;
    cbs.current.onReady?.();
    cbs.current.onFrameHello?.();
  }, [native]);
  const markDirty = useCallback(() => {
    if (fs.current.dirty) return;
    fs.current.dirty = true;
    cbs.current.onDirty?.();
  }, []);
  slideTouchRef.current = markDirty;
  const helloSeen = useRef(false);
  const slowTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dismissed = useRef(false);
  const reloading = useRef(false);
  const goneRef = useRef(gone);
  goneRef.current = gone;
  const srcRef = useRef<string | null>(null);
  const elRef = useRef<HTMLIFrameElement | null>(null);
  elRef.current = el;
  const reloadRef = useRef<(force: boolean) => void>(() => {});
  const urlStaleRef = useRef(content.urlStale);
  urlStaleRef.current = content.urlStale;
  /** One retry after a failed mint (see reloadWith); reset by a mint that works. */
  const mintRetry = useRef(0);
  /** At most one heal per ANNOUNCE_HEAL_MS: the announce and a wake share it. */
  const lastHeal = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(retryTimer.current), []);
  const [slow, setSlow] = useState(false);
  const [reloads, setReloads] = useState(0);
  const [frame, setFrame] = useState<{ key: number; src: string | null }>({
    key: 0,
    src: null,
  });
  // Auto-enter strictly on rising-edge eligibility or a fresh iframe key so
  // WS 4403 revocation, reloadLatest(), and intentional exits never bounce back.
  useEffect(() => {
    const prev = slidesInlineAutoRef.current;
    const risingEligible = slidesInlineIframeEligible && !prev.eligible;
    const newFrame = slidesInlineIframeEligible && frame.key !== prev.frameKey;
    slidesInlineAutoRef.current = {
      eligible: slidesInlineIframeEligible,
      frameKey: frame.key,
      exited: !slidesInlineIframeEligible
        ? false
        : newFrame
          ? false
          : prev.exited,
    };
    if (
      slidesInlineIframeEligible &&
      !slidesInlineRevokedRef.current &&
      !slidesInlineAutoRef.current.exited &&
      (risingEligible || newFrame) &&
      !slidesInlineEdit.active
    ) {
      slidesInlineEdit.enter();
    }
  }, [
    slidesInlineIframeEligible,
    frame.key,
    slidesInlineEdit.active,
    slidesInlineEdit.enter,
  ]);
  // Never white (#693): the frame stays hidden over the theme background until
  // its artifact has loaded (or said hello); a reload hides the new frame again.
  const [paintedKey, setPaintedKey] = useState(-1);
  const [loadedKey, setLoadedKey] = useState(-1);
  const painted = paintedKey === frame.key;
  useEffect(() => {
    if (!slides || loadedKey !== frame.key) return;
    const t = setTimeout(() => setSlidesFrameLoaded(true), SLIDE_READY_MS);
    return () => clearTimeout(t);
  }, [slides, loadedKey, frame.key]);
  // The loader (#693): ready once this frame painted (its load event or hello;
  // hello follows load within milliseconds, and a page that never says hello
  // gets the slow notice, not an endless loader). It appears after
  // LOADER_DELAY_MS; a frame still not loaded after LOAD_TIMEOUT_MS gets the
  // timeout message instead.
  const ready = painted;
  const [waitedKey, setWaitedKey] = useState(-1);
  const [timedOutKey, setTimedOutKey] = useState(-1);
  const paintedRef = useRef(painted);
  paintedRef.current = painted;
  useEffect(() => {
    if (ready) return;
    const key = frame.key;
    const t1 = setTimeout(() => setWaitedKey(key), LOADER_DELAY_MS);
    const t2 = setTimeout(() => {
      if (!paintedRef.current) setTimedOutKey(key);
    }, LOAD_TIMEOUT_MS);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [frame.key, ready]);
  const timedOut = timedOutKey === frame.key && !painted;
  // The renavigation notice: the frame left the page we loaded, so its bridge
  // is gone. Only artifacts with live data lose anything. Each later load in
  // that frame is another navigation and brings a dismissed notice back.
  const caps = artifact.capabilities;
  const live = caps.db || caps.viewer || caps.storage;
  // Read through a ref: onRenavigated is a dependency of the bridge effect, and
  // a second bridge on a loaded frame only changes the nonce in its URL, so the
  // page never reloads and its calls go unanswered. A save must not rebuild it.
  const liveRef = useRef(live);
  liveRef.current = live;
  const compactDesign = useDesignViewport();
  const designCanEditBase = designCanEdit({
    shown,
    authed,
    canEdit: can.edit,
    gone: !!gone,
    chromeless: !!chromeless,
    readOnly: !!readOnly,
    compact: !!(design && compactDesign),
  });
  const designMode = designModeFor({
    explicitVersion: !!explicitVersion,
    canEditBase: designCanEditBase,
    compact: !!(design && compactDesign),
    picked: htmlArtboardsOn ? pickedDesignMode : "editing",
  });
  const designDirty = Object.keys(designState[0].draft).length > 0;
  const designImages = Object.values(designState[0].imageSelections ?? {});
  const designUploading = designImages.some((selection) => selection?.busy);
  const designCommit = useDesignCommit(
    artifact.id,
    designMode,
    designDirty,
    designCommitState,
    designUploading,
    native && !exactBase ? undefined : canvasSource?.version,
    () => onAccessLost?.(),
  );
  // #1100: a collaborative doc is edited in place of the frame. An older
  // version of it (opened from Versions) shows what was saved, read-only, in
  // the frame like any version.
  const isDoc =
    isDocArtifact(artifact) &&
    !(explicitVersion && version !== artifact.currentVersion);
  const docSync =
    isDoc && authed && role !== "guest" ? (
      <SyncedPill
        artifactId={artifact.id}
        doc
        workspaceFolderName={artifact.folder?.name}
      />
    ) : null;
  const print = useCallback(() => {
    if (!isDoc) return bridge.current?.print();
    const root = rootRef.current;
    if (!root || root.hasAttribute("data-print-doc")) return;
    root.setAttribute("data-print-doc", "");
    window.addEventListener(
      "afterprint",
      () => root.removeAttribute("data-print-doc"),
      { once: true },
    );
    window.print();
  }, [isDoc]);
  useEffect(() => {
    if (shown && gone === null) return onPrintShortcut(print);
  }, [shown, gone, print]);
  const [docStatus, setDocStatus] = useState<DocLabel | null>(null);
  const [docRoomRole, setDocRoomRole] = useState<DocSnapshot["role"]>(null);
  const [pickedDocMode, setPickedDocMode] = useState<DocMode | null>(null);
  const [activeSuggestionKey, setActiveSuggestionKey] = useState<string | null>(
    null,
  );
  const suggestionActionsRef = useRef<DocSuggestionActions | null>(null);
  const docSuggestionsRef = useRef(docSuggestions);
  docSuggestionsRef.current = docSuggestions;
  // Clear session-resolved Undo cards (and live suggestions) when switching
  // artifacts, disabling the flag, or losing comments.read (#4201).
  const suggestionScope = `${artifact.id}:${showDocSuggestions ? "1" : "0"}`;
  const prevSuggestionScope = useRef(suggestionScope);
  useEffect(() => {
    if (prevSuggestionScope.current === suggestionScope) return;
    prevSuggestionScope.current = suggestionScope;
    if (!showDocSuggestions) setDocSuggestions([]);
    setResolvedSuggestions([]);
    setActiveSuggestionKey(null);
  }, [suggestionScope, showDocSuggestions]);
  const handleSuggestionsChange = useCallback((next: SuggestionItem[]) => {
    setDocSuggestions(next);
    if (next.length > 0) {
      const liveKeys = new Set(
        next.map((s) => suggestionKey(s.suggestionId, s.authorId)),
      );
      setResolvedSuggestions((prev) => {
        const filtered = prev.filter(
          (r) =>
            !liveKeys.has(
              suggestionKey(r.suggestion.suggestionId, r.suggestion.authorId),
            ),
        );
        return filtered.length === prev.length ? prev : filtered;
      });
    }
  }, []);
  const docCanEdit = can.edit && !readOnly && !mockDocReadOnly();
  const docCanComment =
    cmt.enabled && cmt.canComment && authed && !readOnly && !mockDocNoComment();
  const docCanAcceptReject =
    docCanEdit && docRoomRole !== "read" && docRoomRole !== "suggest";
  const effectiveDocMode: DocMode = !showDocSuggestions
    ? "editing"
    : docRoomRole === "read" || (!docCanEdit && !docCanComment)
      ? "viewing"
      : !docCanEdit || docRoomRole === "suggest"
        ? pickedDocMode === "viewing"
          ? "viewing"
          : "suggesting"
        : (pickedDocMode ?? "editing");
  const selectSuggestion = useCallback((id: string, authorId?: string) => {
    const match = docSuggestionsRef.current.find(
      (s) =>
        s.suggestionId === id &&
        (authorId === undefined || s.authorId === authorId),
    );
    const resolvedAuthorId = authorId ?? match?.authorId ?? "";
    setActiveSuggestionKey(suggestionKey(id, resolvedAuthorId));
    suggestionActionsRef.current?.focus(id, authorId ?? match?.authorId);
  }, []);
  const acceptDocSuggestion = useCallback(
    (id: string, authorId?: string): boolean => {
      const item = docSuggestionsRef.current.find(
        (s) =>
          s.suggestionId === id &&
          (authorId === undefined || s.authorId === authorId),
      );
      const ok = Boolean(
        suggestionActionsRef.current?.accept(id, authorId ?? item?.authorId),
      );
      if (ok && item && docCanAcceptReject) {
        const key = suggestionKey(item.suggestionId, item.authorId);
        setResolvedSuggestions((prev) => [
          ...prev.filter(
            (r) =>
              suggestionKey(
                r.suggestion.suggestionId,
                r.suggestion.authorId,
              ) !== key,
          ),
          {
            suggestion: item,
            outcome: "accepted",
            resolvedThreadIds: [],
          },
        ]);
      }
      return ok;
    },
    [docCanAcceptReject],
  );
  const rejectDocSuggestion = useCallback(
    (id: string, authorId?: string): boolean => {
      const item = docSuggestionsRef.current.find(
        (s) =>
          s.suggestionId === id &&
          (authorId === undefined || s.authorId === authorId),
      );
      const ok = Boolean(
        suggestionActionsRef.current?.reject(id, authorId ?? item?.authorId),
      );
      if (ok && item && docCanAcceptReject) {
        const key = suggestionKey(item.suggestionId, item.authorId);
        setResolvedSuggestions((prev) => [
          ...prev.filter(
            (r) =>
              suggestionKey(
                r.suggestion.suggestionId,
                r.suggestion.authorId,
              ) !== key,
          ),
          {
            suggestion: item,
            outcome: "rejected",
            resolvedThreadIds: [],
          },
        ]);
      }
      return ok;
    },
    [docCanAcceptReject],
  );
  const beginResolveThreads = useCallback(
    (id: string, authorId: string, threadIds: readonly string[]) => {
      if (threadIds.length === 0) return;
      const key = suggestionKey(id, authorId);
      setResolvedSuggestions((prev) =>
        prev.map((r) => {
          if (
            suggestionKey(r.suggestion.suggestionId, r.suggestion.authorId) !==
            key
          ) {
            return r;
          }
          const merged = new Set(r.pendingResolveThreadIds ?? []);
          for (const tid of threadIds) {
            if (!r.resolvedThreadIds.includes(tid)) merged.add(tid);
          }
          return { ...r, pendingResolveThreadIds: [...merged] };
        }),
      );
    },
    [],
  );
  const recordResolvedThread = useCallback(
    (id: string, authorId: string, threadId: string) => {
      const key = suggestionKey(id, authorId);
      setResolvedSuggestions((prev) =>
        prev.map((r) => {
          if (
            suggestionKey(r.suggestion.suggestionId, r.suggestion.authorId) !==
            key
          ) {
            return r;
          }
          const nextPending = r.pendingResolveThreadIds?.filter(
            (tid) => tid !== threadId,
          );
          const hasThread = r.resolvedThreadIds.includes(threadId);
          if (
            hasThread &&
            (nextPending?.length ?? 0) ===
              (r.pendingResolveThreadIds?.length ?? 0)
          ) {
            return r;
          }
          return {
            ...r,
            resolvedThreadIds: hasThread
              ? r.resolvedThreadIds
              : [...r.resolvedThreadIds, threadId],
            pendingResolveThreadIds: nextPending,
          };
        }),
      );
    },
    [],
  );
  const finishResolveThread = useCallback(
    (id: string, authorId: string, threadId: string) => {
      const key = suggestionKey(id, authorId);
      setResolvedSuggestions((prev) =>
        prev.map((r) => {
          if (
            suggestionKey(r.suggestion.suggestionId, r.suggestion.authorId) !==
            key
          ) {
            return r;
          }
          if (!r.pendingResolveThreadIds?.includes(threadId)) return r;
          return {
            ...r,
            pendingResolveThreadIds: r.pendingResolveThreadIds.filter(
              (tid) => tid !== threadId,
            ),
          };
        }),
      );
    },
    [],
  );
  const undoDocSuggestion = useCallback(
    (id: string, authorId?: string): boolean => {
      const ok = Boolean(suggestionActionsRef.current?.undo(id, authorId));
      if (ok) {
        const key = suggestionKey(id, authorId ?? "");
        setResolvedSuggestions((prev) =>
          prev.filter(
            (r) =>
              suggestionKey(
                r.suggestion.suggestionId,
                r.suggestion.authorId,
              ) !== key &&
              (authorId !== undefined || r.suggestion.suggestionId !== id),
          ),
        );
      }
      return ok;
    },
    [],
  );
  const onInlineSuggestionClick = useCallback(
    (id: string, authorId?: string) => {
      const match = docSuggestionsRef.current.find(
        (s) =>
          s.suggestionId === id &&
          (authorId === undefined || s.authorId === authorId),
      );
      setActiveSuggestionKey(
        suggestionKey(id, authorId ?? match?.authorId ?? ""),
      );
      cmtRef.current.setView("comments");
      openSurface.current();
    },
    [],
  );
  const docSuggestionsCtx = useMemo<DocSuggestionsContextValue | null>(
    () =>
      isDoc && showDocSuggestions
        ? {
            suggestions: docSuggestions,
            resolvedSuggestions,
            canEdit: docCanAcceptReject,
            canComment: docCanComment && docRoomRole !== "read",
            viewerId: meId ?? null,
            activeSuggestionKey,
            selectSuggestion,
            accept: acceptDocSuggestion,
            reject: rejectDocSuggestion,
            beginResolveThreads,
            recordResolvedThread,
            finishResolveThread,
            undo: undoDocSuggestion,
          }
        : null,
    [
      isDoc,
      showDocSuggestions,
      docSuggestions,
      resolvedSuggestions,
      docCanAcceptReject,
      docCanComment,
      docRoomRole,
      meId,
      activeSuggestionKey,
      selectSuggestion,
      acceptDocSuggestion,
      rejectDocSuggestion,
      beginResolveThreads,
      recordResolvedThread,
      finishResolveThread,
      undoDocSuggestion,
    ],
  );
  const pairedOpenSuggestions = useMemo(() => {
    if (!isDoc || !showDocSuggestions) return 0;
    return countPairedOpenSuggestionThreads(
      cmt.threads,
      docSuggestions,
      resolvedSuggestions,
    );
  }, [
    isDoc,
    showDocSuggestions,
    cmt.threads,
    docSuggestions,
    resolvedSuggestions,
  ]);
  const docTitleReadOnly =
    isDoc &&
    shown &&
    (!docCanEdit ||
      docRoomRole === "read" ||
      docRoomRole === "suggest" ||
      docStatus === "view");
  const [freshDoc, setFreshDoc] = useState(
    () => isDoc && shown && isFresh(artifact.id),
  );
  useEffect(() => {
    if (freshDoc && docTitleReadOnly) setFreshDoc(false);
  }, [freshDoc, docTitleReadOnly]);
  const docFocusRef = useRef<(() => void) | null>(null);
  // The room broadcasts saved and restored versions: refresh the version
  // list and say so in the title bar for a few seconds (no polling).
  const qc = useQueryClient();
  const [versionNote, setVersionNote] = useState<string | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  useEffect(() => () => clearTimeout(noteTimer.current), []);
  const onDocVersion = useCallback(
    (e: VersionEvent) => {
      // Every version event refreshes the version pill and list ...
      void qc.invalidateQueries({ queryKey: qk.artifact(artifact.id) });
      // ... but an auto-save says nothing.
      if (!docShowsNote(e)) return;
      setVersionNote(docVersionNote(e));
      clearTimeout(noteTimer.current);
      noteTimer.current = setTimeout(() => setVersionNote(null), 4000);
    },
    [qc, artifact.id],
  );
  // The room's hello names the current version (#2490): the pill follows it
  // at once, never down.
  const onDocCurrentVersion = useCallback(
    (v: number) => {
      const key = qk.artifact(artifact.id);
      const cur = qc.getQueryData<{ currentVersion: number }>(key);
      if (cur && v > cur.currentVersion) {
        qc.setQueryData(key, { ...cur, currentVersion: v });
        void qc.invalidateQueries({ queryKey: key });
      }
    },
    [qc, artifact.id],
  );
  useEffect(() => {
    // No frame to wait for: the layer is ready at once.
    if (isDoc) cbs.current.onReady?.();
  }, [isDoc]);
  const renavigated = useRef(false);
  const [renav, setRenav] = useState(false);
  const onRenavigated = useCallback(() => {
    // A reload is already replacing this frame (onFrameLoad's expiry recovery
    // runs just before the bridge reports the same load): nothing to flag.
    if (reloading.current) return;
    renavigated.current = true;
    setSlideReport(undefined);
    // The viewer followed a link inside the artifact.
    markDirty();
    // No bridge, so no hello: the slow notice would be wrong.
    clearTimeout(slowTimer.current);
    setSlow(false);
    setRenav(liveRef.current);
  }, [markDirty]);
  const frameKey = frame.key;
  const onHello = useCallback(() => {
    setPaintedKey(frameKey);
    helloSeen.current = true;
    fs.current.hello = true;
    cbs.current.onFrameHello?.();
    clearTimeout(slowTimer.current);
    setSlow(false);
  }, [frameKey]);
  const contentLoaded = content.onLoad;
  const onFrameLoad = useCallback(
    (e: SyntheticEvent<HTMLIFrameElement>) => {
      // No src prop, so a new frame first loads about:blank, before the bridge
      // calls loadArtifactFrame. That load isn't the artifact: it must neither
      // freeze the content URL nor arm the slow timer.
      const fl = frameLoad(e.currentTarget);
      if (!fl) return;
      // #2686: a load the shell didn't start (React's onLoad runs before the
      // bridge consumes `expected`, so ours still reads true here), by a frame
      // whose signed URL has expired: the content host would answer with an
      // expiry page. Start over from a fresh URL. Every renavigation gets this
      // check, not only the first (the bridge is gone after that one).
      if (
        !fl.expected &&
        !goneRef.current &&
        urlStaleRef.current(srcRef.current)
      ) {
        reloadRef.current(true);
        return;
      }
      setPaintedKey(frameKey);
      if (renavigated.current) {
        setRenav(live);
        return;
      }
      setLoadedKey(frameKey);
      // A presenter can connect before the deck installs its message listener.
      // Re-query on the actual load without resetting the current slide or step.
      if (slidesRef.current && presentingSlidesRef.current)
        sendSlideCommand("state");
      contentLoaded();
      cbs.current.onReady?.();
      reloading.current = false;
      clearTimeout(slowTimer.current);
      if (helloSeen.current || dismissed.current) return;
      slowTimer.current = setTimeout(() => {
        if (!helloSeen.current) setSlow(true);
      }, SLOW_MS);
    },
    [contentLoaded, live, frameKey, sendSlideCommand],
  );
  useEffect(() => () => clearTimeout(slowTimer.current), []);
  const reloadWith = (force: boolean) => {
    if (reloading.current) return;
    reloading.current = true;
    helloSeen.current = false;
    fs.current.hello = false;
    fs.current.dirty = false;
    fs.current.engaged = false;
    viewerElement.current?.removeAttribute("data-frame-engaged");
    clearTimeout(slowTimer.current);
    setSlow(false);
    renavigated.current = false;
    setRenav(false);
    setReloads((r) => r + 1);
    const ready =
      !force && content.fresh()
        ? Promise.resolve(content.current)
        : content.refresh();
    void ready.then((u) => {
      const next = safeContentUrl(u);
      // #2959: no URL means the mint failed. Reloading the frame on the URL it
      // already had would put the expiry page back (that URL is stale by
      // definition here) and spend the announce that got us here, so keep the
      // frame and try the mint once more; a wake (below) can always try again.
      if (!next) {
        reloading.current = false;
        if (mintRetry.current++ > 0) return;
        clearTimeout(retryTimer.current);
        retryTimer.current = setTimeout(
          () => reloadRef.current(true),
          MINT_RETRY_MS,
        );
        return;
      }
      mintRetry.current = 0;
      setFrame((f) => ({ key: f.key + 1, src: next }));
    });
  };
  const reload = () => reloadWith(false);
  // Advance the active slide iframe strictly once per bundle-changing save
  // (keyed by monotonic `rev` so session-coalesced same-version saves reload too)
  // after useContentUrl has minted the signed URL for that exact target,
  // avoiding a cancelled refresh() on the old contentVersion and 3s retry race.
  useEffect(() => {
    if (
      !slidesManualEditOn ||
      slidesFrameTarget === null ||
      lastLoadedSlidesFrameRevRef.current === slidesFrameTarget.rev ||
      content.currentVersion !== contentVersion ||
      !freshUrl
    ) {
      return;
    }
    lastLoadedSlidesFrameRevRef.current = slidesFrameTarget.rev;
    setSlidesLoadedFrameRev(slidesFrameTarget.frameRev);
    reloading.current = true;
    helloSeen.current = false;
    fs.current.hello = false;
    fs.current.dirty = false;
    fs.current.engaged = false;
    viewerElement.current?.removeAttribute("data-frame-engaged");
    clearTimeout(slowTimer.current);
    clearTimeout(retryTimer.current);
    mintRetry.current = 0;
    setSlow(false);
    renavigated.current = false;
    setRenav(false);
    setReloads((r) => r + 1);
    setFrame((f) => ({ key: f.key + 1, src: freshUrl }));
  }, [
    slidesManualEditOn,
    slidesFrameTarget,
    contentVersion,
    content.currentVersion,
    freshUrl,
  ]);
  inlineReloadRef.current = (targetVersion?: number) => {
    // Someone else's version replaces this one: nothing done here may land on it.
    if (slides) slideObjectsRef.current?.discarded(null, null);
    setInlineSessionVer(null);
    setSlidesFrameTarget(null);
    lastLoadedSlidesFrameRevRef.current = 0;
    setSlidesLoadedFrameRev(slidesFrameRevRef.current);
    if (
      targetVersion !== undefined &&
      targetVersion > version &&
      onInlineReloadLatest
    ) {
      onInlineReloadLatest(targetVersion);
      return;
    }
    reloadWith(true);
  };

  // Every intentional load (first load, a refreshed URL before the first load,
  // Reload) gets a fresh bridge, which loads the frame with a fresh nonce.
  const src = frame.src ?? url;
  // Read by onFrameLoad (declared earlier); set each render.
  srcRef.current = src;
  reloadRef.current = reloadWith;
  // #2959: the content host answers a frame navigation on an expired signed
  // URL with its expiry page, and that page now says so itself. The recovery
  // in onFrameLoad needs the shell to own the load bookkeeping; a tab restored
  // from Chrome's discard (or from the back/forward cache) can bring the frame
  // back on that page without giving the shell a load it can recognise, so the
  // reader sat on "This view has expired" until they reloaded the whole tab.
  // Nothing else in the shell needs a load event: this message is enough.
  //
  // No staleness test on our own URL (review of #2960): after a tab discard
  // the shell loads from scratch and holds a freshly minted URL, while Chrome
  // can restore the frame from session history on the URL it held before. The
  // announce then arrives under a fresh shell URL, which is exactly the case
  // #2686's load check misses. Bound it instead: an artifact can post the same
  // shape from its own frame, and all that may buy it is one reload of itself.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      // Only our artifact frame (sandboxed, so an opaque origin), and only the
      // expiry page's own shape.
      if (e.source !== elRef.current?.contentWindow) return;
      if (e.origin !== "null" || !isExpiredMessage(e.data)) return;
      if (goneRef.current || reloading.current) return;
      const now = Date.now();
      if (now - lastHeal.current < ANNOUNCE_HEAL_MS) return;
      lastHeal.current = now;
      reloadRef.current(true);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  // #2959: a restored tab can show the expiry page with neither a load event
  // the shell can tell apart nor an announce at all: a frame brought back from
  // the back/forward cache runs no script again, and Chrome's page restore
  // gives the parent no load. Nothing else re-checks, so the reader sat on
  // "This view has expired" until they reloaded the whole tab. On every wake,
  // a frame that never said hello (so it is not the artifact) while the URL we
  // hold is past its lifetime gets a freshly minted one. A frame that said
  // hello keeps its document: the URL only matters for its next navigation.
  //
  // The staleness test is ours (the URL we handed the frame), so a healthy
  // frame is never reloaded for no reason: a URL that is merely old is fine
  // while its document lives.
  useEffect(() => {
    const check = () => {
      if (document.visibilityState === "hidden") return;
      if (goneRef.current || reloading.current || helloSeen.current) return;
      if (!urlStaleRef.current(srcRef.current)) return;
      const now = Date.now();
      if (now - lastHeal.current < ANNOUNCE_HEAL_MS) return;
      lastHeal.current = now;
      reloadRef.current(true);
    };
    // pageshow: a back/forward cache restore; the others: a tab that comes
    // back or a window that gets focus again.
    window.addEventListener("pageshow", check);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener("pageshow", check);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);
  useEffect(() => {
    if (!el || !src || gone) return;
    // A frame can still send events after receiving mode "off". Check the
    // current controller on delivery, including across live flag changes.
    const frameComments = () =>
      cmtRef.current.enabled ? cmtRef.current : undefined;
    const b = createBridge({
      iframe: el,
      url: src,
      ...latest.current,
      ...agentBridge(agentHost, version),
      onboarding: () => gate.current,
      // #3037: what this page's code reaches for, for the Share panel. In
      // memory only: a full page reload clears the marks, a frame reload keeps
      // them. It is a report of calls so far, never a promise of what the page
      // needs.
      onCapability: noteUse,
      version,
      formatOf: () => formatRef.current,
      slidesEnabled: () => knownViewerRef.current,
      inlineEditEnabled: () => canInlineEditRef.current,
      onInlineEditPatch: (patches) =>
        inlineEditRef.current.onFramePatches(patches),
      onInlineEditState: (a, count) =>
        inlineEditRef.current.onFrameState(a, count),
      onInlineEditFlushed: (reqId, hasError) =>
        inlineEditRef.current.onFrameFlushed(reqId, hasError),
      onInlineEditError: (code, msg, leafId) =>
        inlineEditRef.current.onFrameError(code, msg, leafId),
      onInlineEditErrorCleared: (leafId) =>
        inlineEditRef.current.onFrameErrorCleared(leafId),
      slideEditEnabled: () => slideStageActiveRef.current,
      onSlideEdit: (m) => onSlideEditRef.current(m),
      onInlineEditDirty: (dirty) => inlineEditRef.current.onFrameDirty(dirty),
      onInlineEditFocus: (leafId, locator) =>
        inlineEditRef.current.onFrameFocus(leafId, locator),
      onHello: () => {
        onHello();
        cmtRef.current.resync();
        inlineEditRef.current.resyncFrame();
        fxRef.current.onHello();
        // A live swap keeps the reader's place.
        const pos = restore.current?.();
        // Once: a later Reload starts at the top, as usual.
        restore.current = undefined;
        if (pos) bridge.current?.scrollTo(pos);
      },
      onScroll: (pos) => cbs.current.onScroll?.(pos),
      onEngaged: (on) => {
        fs.current.engaged = on;
        viewerElement.current?.toggleAttribute("data-frame-engaged", on);
      },
      onCommentSelect: (a) => frameComments()?.onSelect(a),
      onCommentPositions: (p, ghost) => frameComments()?.onPositions(p, ghost),
      onCommentOpen: (id) => frameComments()?.onOpen(id),
      onCommentPin: (p, at) => frameComments()?.onPin(p, at),
      onCommentEscape: () => frameComments()?.onEscape(),
      onCommentSelection: (has) => frameComments()?.onSelection(has),
      onCommentAway: () => frameComments()?.onAway(),
      onAskSlots: askSlots.report,
      onPdfText: (t) => fxRef.current.onPdfText(t),
      onThumb: (b) => fxRef.current.onThumb(b),
      // The shell re-checks access: still readable, or the gone state.
      onAccessLost: () => cbs.current.onAccessLost?.(),
      onRenavigated,
      onNavigate: onArtifactNavigate,
      onOpen: onArtifactOpen,
      onInteracted: markDirty,
      onSlideState: (state) => setSlideReport({ frame: el, state }),
      onSlideEscape: () => slideEscape.current(),
      // #4513: Cmd/Ctrl+K pressed inside the page's frame (no-op unless the palette is mounted).
      shortcutsEnabled: shortcutsRef.current,
      onPaletteOpen: () => openPalette(el),
      onNavigationChord: (key) => {
        // A sandbox can construct its own messages. Require recent input and
        // share the viewer's navigation limit with links and open requests.
        if (navigator.userActivation?.isActive && navLimit())
          frameChord(el, key);
      },
    });
    bridge.current = b;
    return () => {
      b.dispose();
      bridge.current = null;
      // A new frame reports its own slots.
      askSlots.report([]);
    };
  }, [
    el,
    src,
    version,
    onHello,
    onRenavigated,
    markDirty,
    gone,
    noteUse,
    agentHost,
    askSlots,
  ]);

  // A preload that can't load the artifact still swaps in, to show why.
  const failed = !url && Boolean(content.current || content.error);
  useEffect(() => {
    if (failed) cbs.current.onReady?.();
  }, [failed]);

  useEffect(() => bridge.current?.setTheme(theme), [theme]);
  // Access settings changed under an open frame (Share): the bridge follows.
  useEffect(() => {
    // Re-check the host after a flag change or a preloaded layer becoming visible.
    void agentActions;
    bridge.current?.setArtifact(confirmed);
  }, [confirmed, agentActions]);

  const asks = useMemo(() => {
    const all = [...cmt.ordered, ...cmt.orphans];
    return all.some((t) => t.comments.some((c) => c.ask))
      ? { count: asksForMe(all).length }
      : undefined;
  }, [cmt.ordered, cmt.orphans]);
  // #3461: landing on a newly copied page (?copied=1) shows "Copy made" once
  // and drops the parameter so reloads or Back do not repeat the toast.
  const copiedDone = useRef(false);
  useEffect(() => {
    if (search.copied !== "1" || !shown || copiedDone.current) return;
    copiedDone.current = true;
    toast({ title: "Copy made", tone: "success", id: "oa-copy-made" });
    void navigate({
      to: ".",
      replace: true,
      search: (({ copied: _, ...p }: Record<string, unknown>) => p) as never,
    });
  }, [search.copied, shown, navigate]);
  // Thread-only email and audit links are consumed once. A comment URL is a
  // permalink: retain both IDs for reload, Back, and opening the full page.
  const routerHash = useLocation({ select: (l) => l.hash });
  const hashThread = (() => {
    const raw =
      routerHash || (typeof window !== "undefined" ? window.location.hash : "");
    const m = /^#?thread-(.+)$/.exec(raw);
    if (!m?.[1]) return undefined;
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  })();
  const wantThread = linkId(search.thread) ?? hashThread;
  const wantComment = cmt.permalinkPath ? linkId(search.comment) : undefined;
  const threadDone = useRef<{ thread?: string; comment?: string } | null>(null);
  const pendingThreadLink = useRef<string | null>(null);
  const markedThreadsSig = useRef<string | null>(null);
  const inFlightThreadsSig = useRef<string | null>(null);
  const failedThreadsSig = useRef<string | null>(null);
  const markReqId = useRef(0);
  const openSeq = useRef(0);
  const [markRetryTick, setMarkRetryTick] = useState(0);
  const [displayedThreads, setDisplayedThreads] = useState<
    readonly CommentThread[]
  >([]);
  const serverDisplayedThreads = useMemo(
    () => displayedThreads.filter((t) => !isSending(t.id)),
    [displayedThreads],
  );
  const handleDisplayedThreads = useCallback(
    (next: readonly CommentThread[]) => {
      setDisplayedThreads((prev) =>
        displayedThreadsSig(prev) === displayedThreadsSig(next) ? prev : next,
      );
    },
    [],
  );
  const meState = useMe();
  const meInbox = meState.status === "authed" ? meState.me.inbox : undefined;
  const { mutateAsync: markThreadsReadAsync, mutate: markSharedPageRead } =
    useMarkArtifactUpdatesRead();
  const [foreground, setForeground] = useState(!document.hidden);
  useEffect(() => {
    const sync = () => setForeground(!document.hidden);
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);
  // No thread IDs means only this person's share notices. Preloaded version
  // layers, embedded previews and background tabs are not page opens.
  const openedShare = useRef<string | null>(null);
  const viewing =
    authed &&
    shown &&
    foreground &&
    !isEmbed() &&
    !signedOut &&
    !content.notFound &&
    gone === null;
  useEffect(() => {
    if (
      !viewing ||
      !meInbox?.unreadUpdates ||
      !(isDoc || url || native) ||
      openedShare.current === artifact.id
    )
      return;
    openedShare.current = artifact.id;
    markSharedPageRead({ artifactId: artifact.id });
  }, [
    artifact.id,
    viewing,
    meInbox?.unreadUpdates,
    isDoc,
    url,
    native,
    markSharedPageRead,
  ]);
  useEffect(() => {
    if (!wantThread && !wantComment) {
      threadDone.current = null;
      return;
    }
    // The tray opens on Comments. If the reader switched panels before a
    // reply loaded, defer its reveal until they return to Comments.
    if (embedded && embedded.panel !== "comments") return;
    if (!shown || cmt.loading || cmt.error) return;
    if (
      threadDone.current?.thread === wantThread &&
      threadDone.current?.comment === wantComment
    )
      return;
    // An explicit thread owns the link. A missing reply must never select
    // another comment, even if a different thread contains the supplied ID.
    const t = cmt.threads.find((x) =>
      wantThread
        ? x.id === wantThread
        : x.comments.some((c) => c.id === wantComment),
    );
    // A cached thread can be missing its newest reply, or still include a
    // deleted reply. Let an in-flight refresh settle before choosing a row.
    if (cmt.fetching && (!t || wantComment)) return;
    const target = wantComment
      ? t?.comments.find((c) => c.id === wantComment)
      : undefined;
    threadDone.current = { thread: wantThread, comment: wantComment };
    if (t) {
      pendingThreadLink.current = t.id;
      if (topNavV2) {
        recordUserFilterChange(cmt.artifactId);
        if (!openAsks([t]).length) setAsksOnly(false);
        cmt.setShowResolved(t.status === "resolved");
      }
      cmt.reveal(t.id, target?.id);
    }
    if (wantComment || embedded) {
      if (t) openSurface.current();
      return;
    }
    // The panel keeps its open tab in the URL: set it in the same navigation
    // that drops the parameter, so neither write undoes the other.
    const viaPanel =
      !!t && surface !== "dialog" && (surface === "panel" || panelOpen);
    if (t && !viaPanel) openSurface.current();
    if (
      typeof window !== "undefined" &&
      window.location.hash.startsWith("#thread-")
    ) {
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${window.location.search}`,
      );
    }
    void navigate({
      to: ".",
      replace: true,
      ...(routerHash.startsWith("thread-") ? { hash: "" } : {}),
      search: (({ thread: _, ...p }: Record<string, unknown>) =>
        viaPanel ? { ...p, panel: "open", tab: "comments" } : p) as never,
    });
  }, [
    wantThread,
    wantComment,
    shown,
    cmt,
    navigate,
    surface,
    panelOpen,
    routerHash,
    topNavV2,
    embedded,
  ]);
  const listActive = listShown && serverDisplayedThreads.length > 0;
  const listActiveRef = useRef(listActive);
  listActiveRef.current = listActive;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Tag each rail-open session with an incrementing openSeq and reset the
  // failure guard when the rail closes/reopens or empties so a delayed failure
  // from an older openSeq never blocks retry in the reopened session.
  useEffect(() => {
    void listActive;
    openSeq.current += 1;
    failedThreadsSig.current = null;
  }, [listActive]);
  // Viewing actually displayed comment threads marks matching unread inbox
  // updates read (up to the rendered server timestamp watermark) so the bell
  // badge, popover, and full Inbox stay in sync.
  useEffect(() => {
    if (markRetryTick < 0) return;
    if (
      !viewing ||
      !listShown ||
      cmt.loading ||
      cmt.error ||
      serverDisplayedThreads.length === 0
    ) {
      return;
    }
    if (!meInbox?.unreadUpdates && !pendingThreadLink.current) return;
    const sig = `${artifact.id}|${displayedThreadsSig(serverDisplayedThreads)}`;
    if (
      markedThreadsSig.current === sig ||
      inFlightThreadsSig.current === sig ||
      failedThreadsSig.current === sig
    ) {
      return;
    }
    const priorityId =
      cmt.active ?? pendingThreadLink.current ?? wantThread ?? null;
    const orderedThreads =
      priorityId && serverDisplayedThreads.some((t) => t.id === priorityId)
        ? [
            ...serverDisplayedThreads.filter((t) => t.id === priorityId),
            ...serverDisplayedThreads.filter((t) => t.id !== priorityId),
          ]
        : serverDisplayedThreads;
    const reqId = ++markReqId.current;
    const reqOpenSeq = openSeq.current;
    inFlightThreadsSig.current = sig;
    const linkedThread = pendingThreadLink.current;
    void (async () => {
      try {
        for (
          let i = 0;
          i < orderedThreads.length;
          i += INBOX_READ_MAX_THREADS
        ) {
          const chunk = orderedThreads.slice(i, i + INBOX_READ_MAX_THREADS);
          const seenThroughMs = maxThreadsSeenThroughMs(chunk);
          const threads = chunk.map((t) => {
            const { seenThroughMs: tMs, seenCommentIds } =
              threadSeenBoundary(t);
            return {
              threadId: t.id,
              ...(tMs > 0 ? { seenThrough: new Date(tMs).toISOString() } : {}),
              ...(seenCommentIds.length > 0 ? { seenCommentIds } : {}),
            };
          });
          await markThreadsReadAsync({
            artifactId: artifact.id,
            threadIds: chunk.map((t) => t.id),
            ...(seenThroughMs > 0
              ? { seenThrough: new Date(seenThroughMs).toISOString() }
              : {}),
            threads,
          });
        }
        if (markReqId.current === reqId) {
          markedThreadsSig.current = sig;
          inFlightThreadsSig.current = null;
          failedThreadsSig.current = null;
          if (linkedThread && pendingThreadLink.current === linkedThread) {
            pendingThreadLink.current = null;
          }
        }
      } catch {
        if (markReqId.current === reqId) {
          inFlightThreadsSig.current = null;
          if (markedThreadsSig.current === sig) {
            markedThreadsSig.current = null;
          }
          if (openSeq.current === reqOpenSeq) {
            failedThreadsSig.current = sig;
          } else if (mountedRef.current && listActiveRef.current) {
            setMarkRetryTick((n) => n + 1);
          }
        }
      }
    })();
  }, [
    viewing,
    meInbox,
    listShown,
    cmt.loading,
    cmt.error,
    cmt.active,
    serverDisplayedThreads,
    wantThread,
    artifact.id,
    markThreadsReadAsync,
    markRetryTick,
  ]);
  if ((content.notFound || signedOut) && isEmbed())
    return <NotPublic id={artifact.id} />;
  if (content.notFound && !isDoc)
    return embedded ? (
      <TrayPlaceholder
        embedded={embedded}
        retry={() => void content.refresh()}
      />
    ) : (
      <NotFound />
    );
  if (signedOut) return null;
  const loader = (
    <FrameLoader
      show={
        !ready &&
        (!!embedded || waitedKey === frame.key) &&
        !slow &&
        !renav &&
        !slideStageActive
      }
      timedOut={timedOut && !slideStageActive}
      embed={isEmbed()}
      onRetry={() => {
        // A frame that never loaded never cleared the reload guard.
        reloading.current = false;
        reload();
      }}
    />
  );
  const textFormat = fmt !== "pdf" && fmt !== "image" && !slides;
  const totalCommentsOpen =
    isDoc && showDocSuggestions
      ? Math.max(0, cmt.listedOpen - pairedOpenSuggestions) +
        docSuggestions.length
      : cmt.listedOpen;
  const listButton = effectiveCommentsOn
    ? surface === "column"
      ? {
          open: totalCommentsOpen,
          expanded: columnShown && !panelOpen,
          onClick: () =>
            panelOpen ? setPanel(true, "comments") : setColOpen(!columnShown),
        }
      : surface === "panel"
        ? {
            open: totalCommentsOpen,
            expanded: panelOpen && tab === "comments",
            onClick: () =>
              setPanel(!(panelOpen && tab === "comments"), "comments"),
          }
        : {
            open: totalCommentsOpen,
            expanded: dialogOpen,
            onClick: () => {
              setDialogOpener(null);
              setDialogOpen((o) => !o);
            },
          }
    : undefined;
  // #1732: while text is selected the button is the same action as the bar.
  const commentsButton = listButton && {
    ...listButton,
    selecting: cmt.hasSelection,
    onClick: cmt.hasSelection ? cmt.commentOnSelection : listButton.onClick,
  };
  // #1614: "N asks for you" opens the comments surface (never toggles it shut) and steps to the next ask.
  const asksButton =
    commentsOn && asks
      ? {
          count: asks.count,
          // #4066: single-placement pill — when the comments surface is open on
          // the Comments tab (side panel, wide column, or mobile dialog), the
          // pill lives inside that header and hides from the title bar.
          inPanel:
            ((panelOpen && tab === "comments") ||
              (surface === "column" && columnShown) ||
              (surface === "dialog" && dialogOpen)) &&
            cmt.view === "comments",
          onClick: () => {
            const id = nextAskFor(cmt, cmt.active, { includeSelf: true });
            if (!id) return;
            if (topNavV2) {
              recordUserFilterChange(artifact.id);
              setAsksOnly(true);
              cmt.setShowResolved(false);
            }
            openSurface.current();
            cmt.reveal(id);
          },
        }
      : undefined;
  const askAgentFromInlineEdit = commentsOn
    ? () => {
        cmt.setView("comments");
        openSurface.current();
        requestAnimationFrame(() => {
          const field = document.querySelector<HTMLTextAreaElement>(
            "[data-oa-composer] textarea",
          );
          field?.focus();
        });
      }
    : undefined;
  const exitSourceMode = async (enterInlineAfter = false) => {
    const rawEnd = onInlineSaveStart?.();
    let ended = false;
    const endSave = () => {
      if (ended) return;
      ended = true;
      exitSourceSavesRef.current.delete(endSave);
      rawEnd?.();
    };
    if (rawEnd) {
      exitSourceSavesRef.current.add(endSave);
    }
    try {
      const { ok, saved, version: savedVer } = await sourceEdit.flush();
      if (!ok) return;
      setSourceMode(false);
      if (saved) {
        const nextVer = Math.max(effectiveVersion, savedVer ?? version);
        void qc.invalidateQueries({ queryKey: qk.artifact(artifact.id) });
        void qc.invalidateQueries({ queryKey: qk.versions(artifact.id) });
        if (nextVer > version && onInlineReloadLatest) {
          inlineReloadRef.current(nextVer);
        } else {
          reloadWith(true);
        }
      }
      if (enterInlineAfter && canDirectInlineFormat) {
        inlineEdit.enter();
      }
    } finally {
      endSave();
    }
  };
  const openSourceMode = async () => {
    if (inlineEdit.active) {
      const exited = await inlineEdit.exitForSource();
      if (!exited) return;
    }
    setSourceMode(true);
  };
  const togglePenEdit = () => {
    if (sourceMode) {
      void exitSourceMode(false);
      return;
    }
    if (inlineEdit.active) {
      void inlineEdit.done();
      return;
    }
    if (canDirectInlineFormat) {
      inlineEdit.enter();
    } else if (canSourceFormat) {
      setSourceMode(true);
    }
  };
  return (
    <CommentsProvider value={cmt}>
      {agentActions && meId && (
        <AgentActionHost
          key={meId}
          controller={agentHost}
          bridge={bridge}
          artifact={confirmed}
          viewerId={meId}
          version={version}
          author={
            versionInfo?.version === version ? versionInfo.createdBy : undefined
          }
          onReview={markDirty}
          onView={(n) => void navigate({ to: viewerPath(artifact.id, n) })}
        />
      )}
      {/* #4513: the palette lists this page's own actions first (nothing with the flag off). */}
      <ViewerPaletteActions
        artifact={artifact}
        version={effectiveVersion}
        canExport={authed && role !== "guest"}
        onShare={
          !chromeless &&
          authed &&
          role !== "guest" &&
          (can.share || can.setVisibility)
            ? () => (topNavV2 ? setShareOpen(true) : setPanel(true, "share"))
            : undefined
        }
        onVersions={
          !chromeless && authed
            ? () => setPanel(!(panelOpen && tab === "versions"), "versions")
            : undefined
        }
        onToggleComments={
          !chromeless && listButton ? listButton.onClick : undefined
        }
        commentCount={listButton ? totalCommentsOpen : undefined}
      />
      <DocSuggestionsProvider
        value={docSuggestionsCtx ?? slideSuggestions.context}
      >
        <div
          ref={viewerElement}
          className="oa-viewer"
          tabIndex={-1}
          data-viewer-artifact={artifact.id}
          data-reload-guard={
            anyEditSaving ||
            slideSaving ||
            designState[0].busy ||
            designUploading ||
            designCommit.status === "saving"
              ? "saving"
              : anyEditActive ||
                  slideUnsaved ||
                  designDirty ||
                  designImages.some((selection) => selection?.retry)
                ? "draft"
                : undefined
          }
          data-presenting={slides && presentingSlides ? "" : undefined}
          data-presenter-connected={
            slides && presentingSlides && presenterConnected ? "" : undefined
          }
        >
          <p className="oa-print-hint">
            {chromeless || !authed
              ? "To print the entire artifact, press Ctrl+P or Command+P in the viewer."
              : "To print the entire artifact, open More actions (•••) and choose Print / Save as PDF."}
          </p>
          {!chromeless && (
            <>
              {topNavV2 ? (
                <>
                  {role === "guest" && authed && (
                    <GuestBar
                      sender={artifact.sharedBy?.name ?? null}
                      hosted={hosted}
                    />
                  )}
                  <TopNavV2
                    presence={presence}
                    embedded={embedded}
                    docSync={docSync}
                    onPrint={print}
                    meId={meId ?? null}
                    org={org}
                    outsider={authed && role === "guest"}
                    artifact={artifact}
                    version={effectiveVersion}
                    explicitVersion={explicitVersion}
                    markdownReadOnlyReason={markdownReadOnlyReason}
                    authed={authed}
                    inlineEdit={
                      canInlineEdit
                        ? {
                            active: anyEditActive,
                            onToggle: togglePenEdit,
                            disabled: anyEditFlushing,
                          }
                        : undefined
                    }
                    viewer={viewer}
                    shareOpen={shown && (shareOpen || shareLink)}
                    onShare={(open) => {
                      setShareOpen(open);
                      if (!open) setPermissionReview(0);
                      else reviewReturn.current = false;
                      if (!open && shareLink) setPanel(false);
                    }}
                    usedCaps={usedCaps}
                    permissions={
                      permissionCue
                        ? {
                            requested: requestedPermissions,
                            review: permissionReview,
                            onReview: () => reviewPermissions(),
                            status: permissionStatus,
                            onStatus: setPermissionStatus,
                            returnFocus: () => {
                              const back =
                                reviewReturn.current &&
                                rootRef.current?.querySelector<HTMLElement>(
                                  "[data-permission-review]",
                                );
                              reviewReturn.current = false;
                              return back || null;
                            },
                          }
                        : undefined
                    }
                    onInfo={() => setPanel(true, "details")}
                    filesOpen={panelOpen && tab === "attachments"}
                    onLatest={onLatest}
                    versionsOpen={panelOpen && tab === "versions"}
                    onVersions={() =>
                      setPanel(!(panelOpen && tab === "versions"), "versions")
                    }
                    properties={native ? undefined : propertiesToggle}
                    live={
                      isDoc &&
                      (docStatus || versionNote) && (
                        <DocState label={docStatus} note={versionNote} />
                      )
                    }
                    swapped={swapped}
                    onClearSwapped={onClearSwapped}
                    newer={newer && effectiveVersion < newest}
                    gone={gone !== null}
                    docMode={
                      isDoc && showDocSuggestions && shown ? (
                        <DocModeSwitcher
                          mode={effectiveDocMode}
                          canEdit={
                            docCanEdit &&
                            docRoomRole !== "read" &&
                            docRoomRole !== "suggest"
                          }
                          canComment={docCanComment && docRoomRole !== "read"}
                          onChange={setPickedDocMode}
                          disabled={gone !== null}
                        />
                      ) : showSlideModeSwitcher ? (
                        <DocModeSwitcher
                          surface="slides"
                          mode={effectiveSlideMode}
                          canEdit={slideCanEdit}
                          canComment={slideCanComment}
                          onChange={handleSlideModeChange}
                          disabled={gone !== null}
                        />
                      ) : design && designModePill(htmlArtboardsOn, shown) ? (
                        <DocModeSwitcher
                          surface="design"
                          suggesting={false}
                          mode={
                            designMode === "current" ? "editing" : "viewing"
                          }
                          canEdit={designCanEditBase && !explicitVersion}
                          canComment={cmt.canComment}
                          onChange={(m) =>
                            setPickedDesignMode(
                              m === "viewing" ? "viewing" : "editing",
                            )
                          }
                          disabled={gone !== null}
                        />
                      ) : undefined
                    }
                    comments={commentsButton}
                    asks={asksButton}
                    onAttachments={
                      authed
                        ? () =>
                            setPanel(
                              !(panelOpen && tab === "attachments"),
                              "attachments",
                            )
                        : undefined
                    }
                    connections={
                      knowledgeGraphOn && authed
                        ? {
                            open: panelOpen && tab === "connections",
                            onClick: () =>
                              setPanel(
                                !(panelOpen && tab === "connections"),
                                "connections",
                              ),
                          }
                        : undefined
                    }
                    titleReadOnly={docTitleReadOnly}
                    freshTitle={freshDoc}
                    onFreshTitleEnter={
                      isDoc && shown
                        ? () => {
                            dismissToast(NEW_DOC_TOAST);
                            docFocusRef.current?.();
                          }
                        : undefined
                    }
                    onRequestSignatures={
                      esigningOn && authed && can.edit && !readOnly
                        ? () => setRequestSignOpen(true)
                        : undefined
                    }
                  />
                  {permissionCue && (
                    <PermissionPrompt
                      requested={requestedPermissions}
                      visible={permissionPrompt.visible}
                      status={permissionStatus}
                      shareOpen={shown && (shareOpen || shareLink)}
                      onReview={() => reviewPermissions(true)}
                      onDismiss={() => {
                        // Share keeps the dot; focus goes back to it.
                        rootRef.current
                          ?.querySelector<HTMLElement>("[data-share-trigger]")
                          ?.focus();
                        setPermissionStatus(null);
                        permissionPrompt.dismiss();
                      }}
                      onClearStatus={() => setPermissionStatus(null)}
                    />
                  )}
                </>
              ) : (
                <>
                  {role === "guest" && authed ? (
                    <GuestBar
                      sender={artifact.sharedBy?.name ?? null}
                      hosted={hosted}
                    />
                  ) : (
                    <Crumbs title={artifact.title} />
                  )}
                  <TitleBar
                    presence={presence}
                    docSync={docSync}
                    onPrint={print}
                    meId={meId ?? null}
                    org={org}
                    outsider={authed && role === "guest"}
                    artifact={artifact}
                    version={effectiveVersion}
                    explicitVersion={explicitVersion}
                    markdownReadOnlyReason={markdownReadOnlyReason}
                    authed={authed}
                    inlineEdit={
                      canInlineEdit
                        ? {
                            active: anyEditActive,
                            onToggle: togglePenEdit,
                            disabled: anyEditFlushing,
                          }
                        : undefined
                    }
                    onShare={() => setPanel(true, "share")}
                    versionsOpen={panelOpen && tab === "versions"}
                    onVersions={() =>
                      setPanel(!(panelOpen && tab === "versions"), "versions")
                    }
                    properties={native ? undefined : propertiesToggle}
                    live={
                      <>
                        {slot}
                        {isDoc && (docStatus || versionNote) && (
                          <DocState label={docStatus} note={versionNote} />
                        )}
                      </>
                    }
                    newer={newer && effectiveVersion < newest}
                    gone={gone !== null}
                    docMode={
                      isDoc && showDocSuggestions && shown ? (
                        <DocModeSwitcher
                          mode={effectiveDocMode}
                          canEdit={
                            docCanEdit &&
                            docRoomRole !== "read" &&
                            docRoomRole !== "suggest"
                          }
                          canComment={docCanComment && docRoomRole !== "read"}
                          onChange={setPickedDocMode}
                          disabled={gone !== null}
                        />
                      ) : showSlideModeSwitcher ? (
                        <DocModeSwitcher
                          surface="slides"
                          mode={effectiveSlideMode}
                          canEdit={slideCanEdit}
                          canComment={slideCanComment}
                          onChange={handleSlideModeChange}
                          disabled={gone !== null}
                        />
                      ) : design && designModePill(htmlArtboardsOn, shown) ? (
                        <DocModeSwitcher
                          surface="design"
                          suggesting={false}
                          mode={
                            designMode === "current" ? "editing" : "viewing"
                          }
                          canEdit={designCanEditBase && !explicitVersion}
                          canComment={cmt.canComment}
                          onChange={(m) =>
                            setPickedDesignMode(
                              m === "viewing" ? "viewing" : "editing",
                            )
                          }
                          disabled={gone !== null}
                        />
                      ) : undefined
                    }
                    comments={commentsButton}
                    asks={asksButton}
                    titleReadOnly={docTitleReadOnly}
                    freshTitle={freshDoc}
                    onFreshTitleEnter={
                      isDoc && shown
                        ? () => {
                            dismissToast(NEW_DOC_TOAST);
                            docFocusRef.current?.();
                          }
                        : undefined
                    }
                    onRequestSignatures={
                      esigningOn && authed && can.edit && !readOnly
                        ? () => setRequestSignOpen(true)
                        : undefined
                    }
                  />
                </>
              )}
              {knownViewer &&
                artifact.attachedTo &&
                artifact.attachedTo.length > 0 && (
                  <BacklinkBar artifact={artifact} />
                )}
              {markdownReadOnlyReason && gone === null && (
                <ReadOnlyMarkdownBanner
                  reason={markdownReadOnlyReason}
                  artifactId={artifact.id}
                  version={version}
                  entry={versionInfo?.entry ?? "README.md"}
                  fileCount={versionInfo?.files.length ?? 1}
                />
              )}
              {canInlineEdit && (
                <InlineEditBanner
                  active={anyEditActive}
                  mode={sourceMode ? "source" : "inline"}
                  canSwitchMode={canDirectInlineFormat}
                  flushing={anyEditFlushing}
                  error={activeEditError}
                  editors={inlineEdit.editors}
                  selfEditorKey={inlineEdit.selfEditorKey}
                  onAskAgent={askAgentFromInlineEdit}
                  onToggleSource={
                    canDirectInlineFormat
                      ? () => {
                          if (sourceMode) void exitSourceMode(true);
                          else void openSourceMode();
                        }
                      : undefined
                  }
                  onDone={() => {
                    if (sourceMode) void exitSourceMode(false);
                    else void inlineEdit.done();
                  }}
                  onRetry={() => {
                    if (sourceMode) void sourceEdit.retry();
                    else void inlineEdit.retry();
                  }}
                  onKeepMine={() => {
                    if (sourceMode) void sourceEdit.keepMine();
                    else void inlineEdit.keepMine();
                  }}
                  onReloadLatest={() => {
                    if (sourceMode) sourceEdit.reloadLatest();
                    else inlineEdit.reloadLatest();
                  }}
                />
              )}
              <SignupNudge
                authed={authed}
                anonymous={anonymous}
                guest={role === "guest"}
                hosted={hosted}
              />
              {offer.show && (
                <GuestOffer hosted={hosted} onDismiss={offer.dismiss} />
              )}
              {explicitVersion &&
                (!topNavV2 || chromeless) &&
                gone === null &&
                version < Math.max(artifact.currentVersion, newest) && (
                  <OlderBanner
                    artifact={artifact}
                    version={version}
                    current={Math.max(artifact.currentVersion, newest)}
                  />
                )}
              {gone && (
                <GoneBanner
                  gone={gone}
                  canRestore={
                    artifact.can?.delete ?? artifact.access === "owner"
                  }
                  onRestore={onUndelete ?? (async () => {})}
                  authed={authed}
                  next={viewerPath(artifact.id)}
                />
              )}
              <EsigningChrome
                artifact={artifact}
                version={version}
                entryPath={versionInfo?.entry}
                viewer={viewer}
                canEdit={authed && can.edit && !readOnly}
                canDelete={authed && can.delete && !readOnly}
                enabled={esigningOn && shown && gone === null}
                requestOpen={requestSignOpen}
                onRequestOpenChange={setRequestSignOpen}
              />
            </>
          )}
          {/* Before the frame in the DOM (it floats, fixed), so Tab and screen readers reach Comments and Exit before the artifact. */}
          {chromeless && !iosReader && (
            <FullScreenEscape
              artifact={artifact}
              live={
                <>
                  {presence}
                  {commentsButton && (
                    <FsTip label="Comments">
                      <button
                        type="button"
                        className="oa-fscomments"
                        aria-label={
                          commentsButton.open > 0
                            ? `Comments, ${commentsButton.open} open`
                            : "Comments"
                        }
                        aria-expanded={commentsButton.expanded}
                        onClick={commentsButton.onClick}
                      >
                        <MessageSquare
                          className="oa-fsicon"
                          aria-hidden="true"
                        />
                        {commentsButton.open > 0 && (
                          <span className="oa-fscount">
                            {commentsButton.open}
                          </span>
                        )}
                      </button>
                    </FsTip>
                  )}
                  {isEmbed() && artifact.comments === true && (
                    <a
                      className="oa-opencomment"
                      href={viewerPath(artifact.id)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open to comment
                    </a>
                  )}
                  {slot}
                </>
              }
              gone={gone !== null}
            />
          )}
          {presentation && !presentingSlides && !broadcastEnabled && (
            <JoinBanner room={presentation} />
          )}
          <div
            className="oa-vbody"
            data-oa-ios-version={iosReader ? version : undefined}
          >
            {isDoc && shown && (
              <div className="oa-vmain">
                <DocEditor
                  artifactId={artifact.id}
                  title={artifact.title}
                  version={version}
                  canEdit={docCanEdit}
                  canComment={docCanComment}
                  canMention={cmt.canMention && docCanComment}
                  guest={cmt.guest}
                  viewerId={meId ?? null}
                  viewer={viewer}
                  outsider={!authed || role === "guest"}
                  suggestingEnabled={showDocSuggestions}
                  docMode={effectiveDocMode}
                  onAskPosted={
                    commentsOn
                      ? (threadId) => {
                          openSurface.current();
                          cmt.reveal(threadId);
                        }
                      : undefined
                  }
                  onDocRole={setDocRoomRole}
                  onSuggestionsChange={handleSuggestionsChange}
                  onSuggestionClick={onInlineSuggestionClick}
                  suggestionActionsRef={suggestionActionsRef}
                  onStatus={setDocStatus}
                  onVersion={onDocVersion}
                  onCurrentVersion={onDocCurrentVersion}
                  enhancements={docsRollout}
                  onTouchSelection={cmt.onDocSelection}
                  onDocPositions={cmt.onPositions}
                  commentThreads={commentsOn ? cmt.threads : undefined}
                  selectedThreadId={cmt.active}
                  draftAnchor={
                    cmt.draft && "anchor" in cmt.draft
                      ? cmt.draft.anchor
                      : (cmt.heldQuote ?? null)
                  }
                  onSelectThread={(threadId) =>
                    (cmt.openThread ?? cmt.onOpen)(threadId)
                  }
                  onCommentImage={
                    cmt.canComment && commentsOn
                      ? (quote) => {
                          quoteToNote(artifact.id, quote);
                          openSurface.current();
                        }
                      : undefined
                  }
                  onCommentSelection={
                    cmt.canComment && commentsOn
                      ? (anchor) => {
                          if (docsRollout) cmt.onSelect(anchor);
                          else {
                            quoteToNote(artifact.id, quoteLines(anchor.exact));
                            openSurface.current();
                          }
                        }
                      : undefined
                  }
                  fullActions={
                    <>
                      {/* Mounted only when the doc is full and the viewer is signed
                        in: its hooks (hosted spaces, /me) never run for a
                        non-doc or anonymous viewer. */}
                      {authed && <FullDocNewDoc spaceOf={artifact.space?.id} />}
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setPanel(true, "versions")}
                      >
                        Version history
                      </Button>
                    </>
                  }
                  fresh={freshDoc}
                  focusBodyRef={docFocusRef}
                />
              </div>
            )}
            {!isDoc && native && canvasSource ? (
              <div className="oa-vmain relative">
                <DesignCanvas
                  artifactId={artifact.id}
                  commit={designCommit}
                  propertyState={designState[0]}
                  setPropertyState={designState[1]}
                  source={canvasSource}
                  native={native}
                  imageBase={imageBase}
                  selection={liveDesignSelection(selection, native)}
                  onSelect={setSelection}
                  cameras={designCameras}
                  shown={shown}
                  compact={compactDesign}
                  commentsOpen={listShown}
                  commentsDialogOpen={surface === "dialog" && dialogOpen}
                  openComments={
                    commentsOn ? () => openSurface.current() : undefined
                  }
                  properties={
                    !chromeless && authed
                      ? (creatingLayer, shapeSize) => (
                          <DesignProperties
                            shapeSize={shapeSize}
                            creatingLayer={creatingLayer}
                            id={artifact.id}
                            version={version}
                            editable={designMode === "current"}
                            fixedVersion={explicitVersion}
                            state={designState[0]}
                            setState={designState[1]}
                            replaceImage={selection.replaceImage}
                            selectedArtboard={selection.artboard}
                            commit={designCommit}
                            selection={liveDesignSelection(selection, native)}
                          />
                        )
                      : undefined
                  }
                  comments={cmt}
                  version={canvasSource.version}
                />
              </div>
            ) : !isDoc && design && snapshot.isPending ? (
              <div className="oa-vmain" aria-busy="true">
                <ArtifactLoader />
              </div>
            ) : !isDoc && !url && (content.current || content.error) ? (
              embedded ? (
                <div className="oa-vmain">
                  <TrayCanvas
                    title={artifact.title}
                    retry={() => void content.refresh()}
                  />
                </div>
              ) : (
                <ErrorPanel onRetry={() => void content.refresh()} />
              )
            ) : null}
            {!isDoc &&
              !native &&
              !(design && snapshot.isPending) &&
              !url &&
              !content.current &&
              !content.error && (
                <div className="oa-vmain" aria-busy="true">
                  {loader}
                </div>
              )}
            {!isDoc && url && !native && !(design && snapshot.isPending) && (
              <div className="oa-vmain" aria-busy={ready ? undefined : true}>
                {loader}
                {renav && (
                  <RenavNotice
                    onReload={reload}
                    onDismiss={() => setRenav(false)}
                  />
                )}
                {slow && (
                  <SlowNotice
                    cpu={(cpu.hits ?? 0) > 0 || cpu.recent}
                    reloads={reloads}
                    admin={cpu.admin}
                    paid={cpu.paid}
                    onReload={reload}
                    onDismiss={() => {
                      dismissed.current = true;
                      clearTimeout(slowTimer.current);
                      setSlow(false);
                    }}
                  />
                )}
                {slides && slidesEditorEnabled && !gone ? (
                  <div
                    className="oa-slides-workspace"
                    data-slides-workspace=""
                    data-slides-mode={effectiveSlideMode}
                  >
                    {!presentingSlides &&
                      !readingSlides &&
                      !slideSourceMode &&
                      effectiveSlideMode !== "viewing" &&
                      slidesEditor.deck && (
                        <SlidesFilmstrip
                          slides={slidesEditor.deck.slides}
                          thumb={(id) => {
                            const t = slideThumbs.get(id);
                            return timedOut && t.status === "loading" && !t.src
                              ? { status: "none" }
                              : t;
                          }}
                          onInView={slideThumbs.setInView}
                          locked={slideSaveBlocked}
                          currentIndex={Math.min(
                            selectedSlideIdx,
                            Math.max(0, slidesEditor.deck.slides.length - 1),
                          )}
                          canMutate={
                            slideCanEdit &&
                            effectiveSlideMode === "editing" &&
                            !slideSaveBlocked &&
                            !(
                              slideStageActive &&
                              !painted &&
                              waitedKey === frame.key
                            )
                          }
                          disabled={!slidesEditor.canMutateDeck}
                          onSelect={selectSlide}
                          onAdd={handleSlideAdd}
                          onDuplicate={handleSlideDuplicate}
                          onReorder={handleSlideReorder}
                          onDelete={handleSlideDelete}
                        />
                      )}
                    <div className="oa-slides-stage-col">
                      <SlidesErrorBanner
                        error={
                          (slideSaveBlocked ? null : slidesEditor.error) ??
                          (slidesInlineEdit.error
                            ? slidesInlineEdit.error
                            : null)
                        }
                        flushing={
                          slidesEditor.flushing || slidesInlineEdit.flushing
                        }
                        onRetry={() => {
                          if (slidesEditor.error) void slidesEditor.retry();
                          else void slidesInlineEdit.retry();
                        }}
                        onKeepMine={() => {
                          if (slidesEditor.error) void slidesEditor.keepMine();
                          else void slidesInlineEdit.keepMine();
                        }}
                        onReloadLatest={() => {
                          if (slidesEditor.error) slidesEditor.reloadLatest();
                          else slidesInlineEdit.reloadLatest();
                        }}
                        onOpenSource={
                          slideCanEdit && effectiveSlideMode === "editing"
                            ? () => {
                                flushSlidesInlineThen(
                                  () => {
                                    setSlideSourceMode(true);
                                  },
                                  { waitForSync: true },
                                );
                              }
                            : undefined
                        }
                      />
                      {slideSuggesting && slideSuggestions.postError && (
                        <SlidesErrorBanner
                          error={{
                            kind: "suggestion",
                            message: slideSuggestions.postError,
                          }}
                          onRetry={slideSuggestions.clearPostError}
                          onKeepMine={slideSuggestions.clearPostError}
                          onReloadLatest={slideSuggestions.clearPostError}
                        />
                      )}
                      <div
                        className="oa-slides-stage-area"
                        hidden={readingSlides}
                        data-slide-stage={slideStageActive ? "" : undefined}
                      >
                        {/* No src prop: the bridge sets it (loadArtifactFrame). */}
                        <iframe
                          key={frame.key}
                          ref={setEl}
                          className="oa-vframe"
                          data-painted={painted ? "" : undefined}
                          hidden={readingSlides || slideSourceMode}
                          data-behind={visualCanvasActive ? "" : undefined}
                          aria-hidden={visualCanvasActive || undefined}
                          onLoad={onFrameLoad}
                          title={artifact.title}
                          sandbox={SANDBOX}
                          referrerPolicy="no-referrer"
                          allow="clipboard-write"
                        />
                        {slideStageActive && (
                          <SlideObjectLayer
                            objects={slideObjects}
                            iframe={el}
                          />
                        )}
                        {slideStageActive && !painted && (
                          <div className="oa-slide-stage-note" role="status">
                            {timedOut ? (
                              <>
                                <span>Slide preview unavailable.</span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    reloading.current = false;
                                    reload();
                                  }}
                                >
                                  Retry
                                </button>
                              </>
                            ) : (
                              waitedKey === frame.key && (
                                <span>Loading slide…</span>
                              )
                            )}
                          </div>
                        )}
                        {visualCanvasActive && currentSlideCanvas && (
                          <SlidesVisualCanvas
                            canvas={currentSlideCanvas}
                            artifactId={artifact.id}
                            version={effectiveVersion}
                            selectedElementId={
                              selectedCanvasElement?.id ?? null
                            }
                            onSelectElement={setSelectedCanvasElId}
                            suggesting={slideSuggesting}
                            onMoveElement={(elId, x, y) => {
                              if (slideSuggesting) {
                                const el = currentSlideCanvas.elements.find(
                                  (e) => e.id === elId,
                                );
                                if (el) {
                                  suggestCanvasChange(elId, {
                                    op: "box",
                                    box: { x, y, w: el.w, h: el.h },
                                  });
                                }
                                return;
                              }
                              slidesEditor.moveElement(
                                safeSlideIdx,
                                elId,
                                x,
                                y,
                              );
                            }}
                            onResizeElement={(elId, box) => {
                              if (slideSuggesting) {
                                suggestCanvasChange(elId, { op: "box", box });
                                return;
                              }
                              slidesEditor.resizeElement(
                                safeSlideIdx,
                                elId,
                                box,
                              );
                            }}
                            onEditElementText={(elId, nextText) => {
                              if (slideSuggesting) {
                                suggestCanvasChange(elId, {
                                  op: "text",
                                  text: nextText,
                                });
                                return;
                              }
                              slidesEditor.updateElementText(
                                safeSlideIdx,
                                elId,
                                nextText,
                              );
                            }}
                            onDeleteElement={(elId) => {
                              if (slideSuggesting) {
                                suggestCanvasChange(elId, { op: "delete" });
                                return;
                              }
                              const res = slidesEditor.deleteElement(
                                safeSlideIdx,
                                elId,
                              );
                              if (res) {
                                setSelectedCanvasElId(res.selectedElementId);
                              }
                            }}
                          />
                        )}
                        {slideSourceMode &&
                          slideCanEdit &&
                          effectiveSlideMode === "editing" && (
                            <Suspense
                              fallback={
                                <div
                                  className="oa-src-loading"
                                  aria-busy="true"
                                  data-source-loading=""
                                >
                                  Loading editor…
                                </div>
                              }
                            >
                              <LazyEditSourcePane
                                artifactId={artifact.id}
                                version={effectiveVersion}
                                format="html"
                                theme={theme}
                                contentUrl={url}
                                sandboxAttr={SANDBOX}
                                getFileUrl={(p) =>
                                  R.versionFile(
                                    artifact.id,
                                    effectiveVersion,
                                    p,
                                  )
                                }
                                files={slidesEditor.source.files}
                                activePath={slidesEditor.source.activePath}
                                loadedByPath={slidesEditor.source.loadedByPath}
                                dirtyPaths={slidesEditor.source.dirtyPaths}
                                hasLocalEdits={
                                  slidesEditor.source.hasLocalEdits
                                }
                                entryText={slidesEditor.source.entryText}
                                editedCssFiles={
                                  slidesEditor.source.editedCssFiles
                                }
                                onSelectPath={slidesEditor.source.selectPath}
                                onFileChange={slidesEditor.source.onFileChange}
                                onSaveShortcut={() => void slidesEditor.flush()}
                                onReloadFile={slidesEditor.source.reloadFile}
                                onBackToInline={toggleSlideSourceMode}
                                backLabel="Back to slides"
                                flushing={slidesEditor.flushing}
                              />
                            </Suspense>
                          )}
                        {!presentingSlides &&
                          !readingSlides &&
                          !slideSourceMode &&
                          effectiveSlideMode !== "viewing" && (
                            <SlidesBottomBar
                              artifactId={artifact.id}
                              mode={effectiveSlideMode}
                              canEdit={slideCanEdit}
                              canComment={slideCanComment}
                              canMention={cmt.canMention && slideCanComment}
                              guest={cmt.guest}
                              slide={(() => {
                                const list = slidesEditor.deck?.slides ?? [];
                                const idx = Math.min(
                                  selectedSlideIdx,
                                  Math.max(0, list.length - 1),
                                );
                                const cur = list[idx];
                                return {
                                  index: idx,
                                  id: cur?.id ?? "",
                                  title: cur?.title ?? `Slide ${idx + 1}`,
                                  elementId:
                                    selectedCanvasElement?.hasPersistedId
                                      ? selectedCanvasElement.id
                                      : null,
                                  elementLabel:
                                    selectedCanvasElement?.label ?? null,
                                };
                              })()}
                              notesOpen={slideNotesOpen}
                              sourceMode={slideSourceMode}
                              hasSelectedElement={Boolean(
                                selectedCanvasElement,
                              )}
                              selectedElementColor={
                                selectedCanvasElement
                                  ? selectedCanvasElement.kind === "shape"
                                    ? (selectedCanvasElement.fill ??
                                      selectedCanvasElement.color)
                                    : selectedCanvasElement.color
                                  : null
                              }
                              canvasTools={
                                visualCanvasActive ||
                                (slideCanEdit &&
                                  effectiveSlideMode === "editing" &&
                                  slidesEditor.deckHtml !== null &&
                                  !slidesEditor.canEditCanvas)
                              }
                              onAddText={
                                slideSuggesting
                                  ? undefined
                                  : handleCanvasAddText
                              }
                              onAddShape={
                                slideSuggesting
                                  ? undefined
                                  : handleCanvasAddShape
                              }
                              onCycleColor={handleCanvasCycleColor}
                              onDeleteElement={handleCanvasDeleteElement}
                              onToggleNotes={() =>
                                setSlideNotesOpen((open) => !open)
                              }
                              onToggleSource={toggleSlideSourceMode}
                              onAskPosted={
                                commentsOn
                                  ? (threadId) => {
                                      openSurface.current();
                                      cmt.reveal(threadId);
                                    }
                                  : undefined
                              }
                            />
                          )}
                      </div>
                      {slideFilmstripShown && (
                        <SlideNotice
                          error={slideSaveBlocked ? slidesEditor.error : null}
                          saving={slidesEditor.flushing}
                          notice={slideObjects.notice}
                          thumbFailed={slideThumbs.failed}
                          empty={
                            slideObjects.canEdit &&
                            slideObjects.state?.empty === true
                          }
                          onRetrySave={() => void slidesEditor.retry()}
                          onDiscard={discardSlideChange}
                          onReloadLatest={slidesEditor.reloadLatest}
                          onUndo={() => void slideObjects.undo()}
                          onOpenSource={() =>
                            flushSlidesInlineThen(
                              () => setSlideSourceMode(true),
                              { waitForSync: true },
                            )
                          }
                          onRetryThumbs={slideThumbs.retry}
                        />
                      )}
                      {!presentingSlides &&
                        !readingSlides &&
                        !slideSourceMode &&
                        slideCanEdit &&
                        effectiveSlideMode === "editing" &&
                        slidesEditor.deck &&
                        (() => {
                          const list = slidesEditor.deck.slides;
                          const safeIdx = Math.min(
                            selectedSlideIdx,
                            Math.max(0, list.length - 1),
                          );
                          const cur = list[safeIdx];
                          if (!cur) return null;
                          return (
                            <SlidesNotesDrawer
                              open={slideNotesOpen}
                              slideIndex={safeIdx}
                              slideId={cur.id}
                              slideTitle={cur.title}
                              value={slidesEditor.notes[cur.id] ?? ""}
                              notesLoaded={slidesEditor.notesLoaded}
                              onChange={slidesEditor.setSlideNote}
                            />
                          );
                        })()}
                      <SlidesControls
                        live={broadcastEnabled ? broadcast : undefined}
                        dismissLiveMenuRef={dismissLiveMenuRef}
                        key={`slides-${frame.key}`}
                        id={artifact.id}
                        version={effectiveVersion}
                        loaded={loadedKey === frame.key && !renav}
                        state={
                          !renav && slideReport?.frame === el
                            ? slideReport?.state
                            : undefined
                        }
                        reading={readingSlides}
                        setReading={(wantReading) => {
                          if (wantReading && !readingSlides) {
                            flushSlidesInlineThen(() => {
                              if (slideCanEdit) void slidesEditor.flush();
                              setReadingSlides(true);
                            });
                            return;
                          }
                          setReadingSlides(wantReading);
                        }}
                        send={sendSlideCommand}
                        onInteract={markDirty}
                        presenting={presentingSlides}
                        onPresent={() => enterSlidePresentation(false)}
                        onGoLive={() => enterSlidePresentation(true)}
                        canPresenter={
                          can.edit && typeof BroadcastChannel !== "undefined"
                        }
                        onOpenPresenter={openPresenter}
                        presenterError={presenterError}
                        deckOverride={slidesEditor.deck}
                        locked={slideSaveBlocked}
                      />
                    </div>
                  </div>
                ) : (
                  <>
                    {/* No src prop: the bridge sets it (loadArtifactFrame). */}
                    <iframe
                      key={frame.key}
                      ref={setEl}
                      className="oa-vframe"
                      data-painted={painted ? "" : undefined}
                      hidden={(slides && readingSlides) || sourceMode}
                      onLoad={onFrameLoad}
                      title={artifact.title}
                      sandbox={SANDBOX}
                      referrerPolicy="no-referrer"
                      allow="clipboard-write"
                    />
                    {sourceMode && baseCanInlineEdit && canSourceFormat && (
                      <Suspense
                        fallback={
                          <div
                            className="oa-src-loading"
                            aria-busy="true"
                            data-source-loading=""
                          >
                            Loading editor…
                          </div>
                        }
                      >
                        <LazyEditSourcePane
                          artifactId={artifact.id}
                          version={effectiveVersion}
                          format={fmt}
                          theme={theme}
                          contentUrl={url}
                          sandboxAttr={SANDBOX}
                          getFileUrl={(p) =>
                            R.versionFile(artifact.id, effectiveVersion, p)
                          }
                          files={sourceEdit.files}
                          activePath={sourceEdit.activePath}
                          loadedByPath={sourceEdit.loadedByPath}
                          dirtyPaths={sourceEdit.dirtyPaths}
                          hasLocalEdits={sourceEdit.hasLocalEdits}
                          entryText={sourceEdit.entryText}
                          editedCssFiles={sourceEdit.editedCssFiles}
                          onSelectPath={sourceEdit.selectPath}
                          onFileChange={sourceEdit.onFileChange}
                          onSaveShortcut={() => void sourceEdit.flush()}
                          onReloadFile={sourceEdit.reloadFile}
                          onBackToInline={
                            canDirectInlineFormat
                              ? () => void exitSourceMode(true)
                              : undefined
                          }
                          flushing={sourceEdit.flushing}
                        />
                      </Suspense>
                    )}
                    {slides && !gone && (
                      <SlidesControls
                        live={broadcastEnabled ? broadcast : undefined}
                        dismissLiveMenuRef={dismissLiveMenuRef}
                        key={`slides-${frame.key}`}
                        id={artifact.id}
                        version={version}
                        loaded={loadedKey === frame.key && !renav}
                        state={
                          !renav && slideReport?.frame === el
                            ? slideReport?.state
                            : undefined
                        }
                        reading={readingSlides}
                        setReading={setReadingSlides}
                        send={sendSlideCommand}
                        onInteract={markDirty}
                        presenting={presentingSlides}
                        onPresent={() => enterSlidePresentation(false)}
                        onGoLive={() => enterSlidePresentation(true)}
                        canPresenter={
                          can.edit && typeof BroadcastChannel !== "undefined"
                        }
                        onOpenPresenter={openPresenter}
                        presenterError={presenterError}
                      />
                    )}
                  </>
                )}
                {commentsOn && besideOk && <PinBeside frame={el} />}
                <AskSlots
                  frame={el}
                  artifactId={artifact.id}
                  store={askSlots}
                  onWheel={scrollAskSlot}
                  setSize={setAskSlotSize}
                  enabled={authed && canReadComments(artifact)}
                />
                {slides && presentingSlides && slideBlank && (
                  <div
                    className="oa-slide-blank"
                    data-live={
                      broadcastEnabled && !presenterConnected ? "" : undefined
                    }
                    data-color={slideBlank}
                    role="img"
                    aria-label={`${slideBlank} presentation screen`}
                  />
                )}
              </div>
            )}
            {((effectiveCommentsOn &&
              surface === "column" &&
              columnShown &&
              !panelOpen) ||
              (panelOpen && (authed || commentsTab) && !chromeless)) && (
              <CommentsResizer flat={topNavV2} tray={!!embedded} />
            )}
            {effectiveCommentsOn &&
              surface === "column" &&
              columnShown &&
              !panelOpen && (
                <CommentsColumn
                  textFormat={textFormat}
                  onDisplayedThreads={handleDisplayedThreads}
                />
              )}
            {panelOpen && (authed || commentsTab) && !chromeless && (
              <SidePanel
                flat={topNavV2}
                onLatest={!explicitVersion ? onLatest : undefined}
                artifact={artifact}
                version={version}
                authed={authed}
                comments={
                  commentsTab ? (
                    <CompactComments value={surface === "panel"}>
                      <CommentsBody
                        flat={topNavV2}
                        asksOnly={topNavV2 && asksOnly}
                        setAsksOnly={setAsksOnly}
                        textFormat={textFormat}
                        onDisplayedThreads={handleDisplayedThreads}
                      />
                    </CompactComments>
                  ) : undefined
                }
                properties={
                  design && !native && authed ? (
                    <DesignProperties
                      id={artifact.id}
                      version={version}
                      editable={designMode === "current"}
                      fixedVersion={explicitVersion}
                      state={designState[0]}
                      setState={designState[1]}
                      commit={designCommit}
                      selection={selection}
                    />
                  ) : undefined
                }
                // #2486: between phones and wide windows the open count is on the tab, not in a band.
                commentsCount={
                  surface === "panel" && commentsTab
                    ? totalCommentsOpen
                    : undefined
                }
                tab={tab}
                usedCaps={usedCaps}
                attachmentsEnabled={knownViewer}
                connectionsEnabled={knowledgeGraphOn}
                outsider={authed && role === "guest"}
                hosted={hosted}
                canManageChannelRules={
                  authed &&
                  !readOnly &&
                  !hostedInfo.readOnly &&
                  hostedInfo.cap === null &&
                  !hostedInfo.soloPaused &&
                  (role === "admin" || role === "owner")
                }
                onTab={(t) => setPanel(true, t)}
                onClose={() => setPanel(false)}
                returnFocus={
                  native && tab === "properties"
                    ? () =>
                        rootRef.current?.querySelector<HTMLElement>(
                          "[data-design-primary]",
                        ) ??
                        rootRef.current?.querySelector<HTMLElement>(
                          "[data-artboard-select][aria-pressed=true]",
                        )
                    : undefined
                }
              />
            )}
          </div>
          {commentsOn && !listShown && <PinBar />}
          {commentsOn &&
            !chromeless &&
            !panelOpen &&
            !(surface === "dialog" && dialogOpen) && <SelectionBar />}
          {effectiveCommentsOn && surface === "dialog" && dialogOpen && (
            <CommentsDialog
              textFormat={textFormat}
              pinCard={pinCard}
              pinReplies={pinReplies}
              returnFocusTo={dialogOpener}
              onClose={() => {
                setDialogOpener(null);
                setDialogOpen(false);
              }}
              onDisplayedThreads={handleDisplayedThreads}
            />
          )}
        </div>
      </DocSuggestionsProvider>
    </CommentsProvider>
  );
}

/** The artifact viewer; `chromeless` is the full-screen view (#290): the frame
    and bridge only, with the same access and loading states. */
type ShellProps = {
  id: string;
  v?: number;
  chromeless?: boolean;
  embedded?: EmbeddedViewer;
};
export function Shell(props: ShellProps) {
  // A new id starts over: its own events socket and live state.
  return <ArtifactShell key={props.id} {...props} />;
}

/** A menu or dialog is open, or a comment/inline/ask edit or undo-send is in progress (the side panel doesn't count: it sits beside the frame). */
const chromeOpen = () =>
  document.querySelector(
    '[role="menu"],[role="dialog"]:not([data-inbox-tray]),[role="alertdialog"],[data-oa-composing],[data-oa-inline-editing],.oa-ask-composer,[data-ask] textarea,[data-edit-source-pane],.ask-undo .snack:not(.sent)',
  ) !== null;

const EMPTY_AI_STATUSES: ReadonlyMap<string, AiStatusFrame> = new Map();
const AI_STATUS_STALE_MS = 60_000;

function ArtifactShell({ id, v, chromeless = false, embedded }: ShellProps) {
  const q = useArtifact(id);
  // The comments column's open/closed choice outlives a version swap (each
  // version's Viewer is its own keyed layer).
  const colState = useState<boolean | null>(null);
  const designCameras = useDesignCameras(id);
  const designState = useState<DesignEditorState>({ draft: {} });
  const designCommitState = useDesignCommitState();
  const designSelection = useState<DesignSelection>({});
  // Keep the selected tab and active thread across version swaps.
  const viewState = useState<PanelView>("comments");
  const [panel, setPanel] = useState<PanelTab | null>("comments");
  const activeState = useState<string | null>(null);
  // In render, not an effect: child effects run first, and the viewer may
  // mount in this same commit when the info is cached.
  const prefetched = useRef(false);
  if (!prefetched.current) {
    prefetched.current = true;
    prefetchContentUrl(id, v);
  }
  const me = useMe();
  const embed = isEmbed();
  // Deleted or made private while open: keep what's on screen (never blank it).
  const last = useRef<ArtifactSummary | undefined>(undefined);
  if (q.data) last.current = q.data;
  const data = q.data ?? last.current;

  // Each layer's frame state, by version; the shown one decides a swap.
  const frames = useRef(new Map<number, FrameState>());
  /** The shown frame's last scroll position, carried into a live swap. */
  const lastScroll = useRef<ScrollPos | null>(null);
  const shownRef = useRef<number | undefined>(undefined);
  const nativeLayer = useRef<number | undefined>(undefined);
  const [inlineSaveInFlight, setInlineSaveInFlight] = useState(false);
  const inlineSaveCountRef = useRef(0);
  const inlineBusyRef = useRef({
    active: false,
    flushing: false,
    saving: false,
  });
  const setInlineEditBusy = useCallback(
    (next: { active: boolean; flushing: boolean; saving: boolean }) => {
      inlineBusyRef.current = next;
    },
    [],
  );
  const knownViewer = useKnownViewer();
  const topNavV2 = knownViewer || !!embedded;
  const presenceEnabled = useFlag(VIEWER_PRESENCE_FLAG);
  const liveQuery = useLocation({
    select: (l) => new URLSearchParams(l.searchStr).get("live") === "1",
  });
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const agentHost = useRef<AgentController | null>(null);
  const [aiStatuses, setAiStatuses] =
    useState<ReadonlyMap<string, AiStatusFrame>>(EMPTY_AI_STATUSES);
  const aiStatusTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  const clearAiStatuses = useCallback(() => {
    for (const timer of aiStatusTimers.current.values()) clearTimeout(timer);
    aiStatusTimers.current.clear();
    setAiStatuses((prev) => (prev.size === 0 ? prev : EMPTY_AI_STATUSES));
  }, []);
  useEffect(() => {
    void id;
    clearAiStatuses();
    return clearAiStatuses;
  }, [id, clearAiStatuses]);
  useEffect(() => {
    if (!hostedAiOn) clearAiStatuses();
  }, [hostedAiOn, clearAiStatuses]);
  const onAiStatus = useCallback(
    (status: AiStatusFrame) => {
      if (!hostedAiOn) return;
      const key = status.threadId ?? "__page__";
      const existing = aiStatusTimers.current.get(key);
      if (existing) {
        clearTimeout(existing);
        aiStatusTimers.current.delete(key);
      }
      if (status.active) {
        const timer = setTimeout(() => {
          aiStatusTimers.current.delete(key);
          setAiStatuses((prev) => {
            if (!prev.has(key)) return prev;
            const next = new Map(prev);
            next.delete(key);
            return next;
          });
        }, AI_STATUS_STALE_MS);
        aiStatusTimers.current.set(key, timer);
      }
      setAiStatuses((prev) => {
        const next = new Map(prev);
        if (status.active) next.set(key, status);
        else next.delete(key);
        return next;
      });
    },
    [hostedAiOn],
  );
  const presenceFor =
    presenceEnabled && !embedded && !embed && me.status === "authed"
      ? `${me.me.user.id}/${me.me.user.role}/${me.me.auth?.cap ?? ""}`
      : undefined;
  const denials = useCommentDenials(
    hostedAiOn && !embed && !embedded && me.status === "authed"
      ? me.me
      : undefined,
  );
  const live = useLiveVersions({
    onCreditDenial: denials.receive,
    id,
    onAgentRun: (run) => agentHost.current?.receive(run),
    onAgentSync: () => {
      agentHost.current?.sync();
      clearAiStatuses();
    },
    onAiStatus: hostedAiOn ? onAiStatus : undefined,
    presenceFor,
    data,
    explicit: v,
    chromeless,
    embed,
    doc: data ? isDocArtifact(data) : false,
    inlineSaveInFlight,
    actionLabel: topNavV2 && !chromeless ? "New version" : undefined,
    frame: (ver) =>
      frames.current.get(ver ?? shownRef.current ?? -1) ?? {
        hello: false,
        dirty: true,
        engaged: false,
      },
    chromeOpen: () =>
      chromeOpen() ||
      inlineBusyRef.current.active ||
      inlineBusyRef.current.flushing ||
      inlineBusyRef.current.saving ||
      inlineSaveCountRef.current > 0,
  });
  const shellUnmountedRef = useRef(false);
  useEffect(() => {
    shellUnmountedRef.current = false;
    return () => {
      shellUnmountedRef.current = true;
    };
  }, []);
  const beginInlineSave = useCallback(() => {
    inlineSaveCountRef.current += 1;
    if (!shellUnmountedRef.current) setInlineSaveInFlight(true);
    let ended = false;
    const releaseLocal = () => {
      if (ended) return;
      ended = true;
      inlineSaveCountRef.current = Math.max(0, inlineSaveCountRef.current - 1);
      if (inlineSaveCountRef.current === 0 && !shellUnmountedRef.current) {
        setInlineSaveInFlight(false);
      }
    };
    const endLive = live.beginInlineSave(releaseLocal);
    return () => {
      releaseLocal();
      endLive();
    };
  }, [live.beginInlineSave]);

  const status = q.error instanceof ApiClientError ? q.error.status : null;
  // A 404 or 403 after the artifact was on screen is the gone state, not a
  // new page: confirm it (the access check), and keep the copy meanwhile.
  const lost = (status === 404 || status === 403) && last.current !== undefined;
  const check = live.check;
  useEffect(() => {
    if (lost) void check();
  }, [lost, check]);
  const authed = me.status === "authed";
  // Signed out mid-visit (a 401 anywhere): only a public artifact stays viewable.
  const wasAuthed = useRef(false);
  if (authed) wasAuthed.current = true;
  const expired =
    wasAuthed.current &&
    me.status === "anonymous" &&
    data?.visibility !== "public";
  const toLogin =
    expired ||
    status === 401 ||
    (status === 404 &&
      !lost &&
      (me.status === "anonymous" || me.status === "error"));
  const loginSearch = useSearch({ strict: false });
  useLoginRedirect(
    toLogin,
    loginReturnPath(chromeless ? fullPath(id) : viewerPath(id, v), loginSearch),
  );
  // A private artifact's title is shown only to a signed-in viewer.
  useDocumentTitle(
    data && (authed || data.visibility !== "private") ? data.title : null,
  );

  // Framed, never a sign-in redirect (useLoginRedirect is inert there).
  if (isEmbed() && !lost && (toLogin || status === 404 || status === 403))
    return <NotPublic id={id} />;
  if (toLogin) return null;
  if (embedded && (!data || me.status === "loading")) {
    return (
      <TrayPlaceholder
        embedded={embedded}
        retry={q.isError ? () => void q.refetch() : undefined}
      />
    );
  }
  if (status === 404 && authed && !lost) return <NotFound />;
  if (q.error && !data) return <ErrorPanel onRetry={() => void q.refetch()} />;
  if (!data || me.status === "loading")
    return chromeless ? (
      <div className="oa-viewer" aria-busy="true">
        <ArtifactLoader />
      </div>
    ) : (
      <CheckingSession />
    );
  // Signed-out viewers have no /me. The server sends live frames only
  // after checking artifact access.
  const presentation =
    !embedded &&
    !embed &&
    !live.gone &&
    data.format === "slides" &&
    (authed || (me.status === "anonymous" && live.presentation?.snapshot))
      ? live.presentation
      : undefined;
  if (presentation && liveQuery)
    return (
      <LiveAudience id={id} version={data.currentVersion} room={presentation} />
    );
  // A doc has no frame to hold on an old version: it follows the latest, so
  // the pill ticks when the room saves one (#1100).
  const version =
    v ??
    (isDocArtifact(data) ? data.currentVersion : live.shown) ??
    data.currentVersion;
  if (
    v === undefined &&
    frames.current.get(shownRef.current ?? -1)?.nativeDesign
  )
    nativeLayer.current ??= shownRef.current;
  shownRef.current = version;
  const preload = live.preload?.version;
  const newer =
    v !== undefined
      ? live.latest > v
      : live.held !== null && live.held.version > (preload ?? version);
  const docFollows = v === undefined && isDocArtifact(data);
  const layers = [
    ...(live.leaving !== null && live.leaving !== version
      ? [live.leaving]
      : []),
    version,
    ...(preload !== undefined && preload !== version ? [preload] : []),
  ];
  const slot = chromeless ? (
    <FullLive
      id={id}
      title={data.title}
      embed={embed}
      held={live.held}
      swapped={live.swapped}
      onView={live.view}
      onExpire={live.clearSwapped}
    />
  ) : (
    <TitleLive
      held={live.held}
      swapped={live.swapped}
      onView={live.view}
      onExpire={live.clearSwapped}
    />
  );
  return (
    <LiveAssistantContext
      statuses={hostedAiOn ? aiStatuses : EMPTY_AI_STATUSES}
      denials={live.gone || lost ? emptyDenials : denials.events}
    >
      <div
        className="oa-vstack"
        data-reload-guard={inlineSaveInFlight ? "saving" : undefined}
      >
        {layers.map((n) => {
          const shown = n === version;
          return (
            <div
              // New id/version remounts everything, so a new document never inherits the old bridge.
              // A doc following Current is live in the room: a newer saved
              // version never remounts its editor (caret, focus, cursors).
              key={`${data.id}:${docFollows ? "doc" : v === undefined && n === version ? (nativeLayer.current ?? n) : n}`}
              className="oa-vlayer"
              data-preload={n === preload}
              data-arrived={shown && live.leaving !== null}
              inert={!shown}
              aria-hidden={shown ? undefined : true}
            >
              <ShownLayerContext.Provider value={shown}>
                <Viewer
                  agentHost={agentHost}
                  embedded={embedded && { ...embedded, panel, setPanel }}
                  artifact={data}
                  version={n}
                  explicitVersion={v !== undefined}
                  presentation={shown ? presentation : undefined}
                  newest={live.latest}
                  chromeless={chromeless}
                  colState={colState}
                  designState={designState}
                  designCameras={designCameras}
                  designCommitState={designCommitState}
                  designSelection={designSelection}
                  activeState={activeState}
                  viewState={viewState}
                  authed={authed}
                  anonymous={me.status === "anonymous"}
                  readOnly={authed && me.me.auth?.readOnly === true}
                  role={authed ? me.me.user.role : undefined}
                  hosted={authed && me.me.instance.hosted === true}
                  plan={authed ? me.me.instance.plan : undefined}
                  org={authed ? me.me.instance.name : ""}
                  viewer={
                    authed
                      ? { email: me.me.user.email, name: me.me.user.name }
                      : null
                  }
                  meId={authed ? me.me.user.id : null}
                  shown={shown}
                  slot={shown ? slot : undefined}
                  swapped={shown ? live.swapped : null}
                  onClearSwapped={live.clearSwapped}
                  presence={
                    shown && !live.gone && live.presence && presenceFor ? (
                      <ViewerPresence
                        artifactId={id}
                        store={live.presence}
                        audience={presenceFor}
                      />
                    ) : null
                  }
                  newer={shown && newer}
                  onLatest={live.held ? live.view : live.jumpToLatest}
                  gone={live.gone}
                  onFrame={(s) => frames.current.set(n, s)}
                  onReady={() => live.ready(n)}
                  onFrameHello={() => live.hello(n)}
                  onDirty={shown ? live.markDirty : undefined}
                  onScroll={
                    shown
                      ? (p) => {
                          lastScroll.current = p;
                        }
                      : undefined
                  }
                  restoreScroll={
                    n === preload ? () => lastScroll.current : undefined
                  }
                  onAccessLost={live.check}
                  onUndelete={live.undelete}
                  onInlineSaveStart={beginInlineSave}
                  onInlineEditBusy={shown ? setInlineEditBusy : undefined}
                  onInlineSavedVersion={live.recordInlineVersion}
                  onInlineReloadLatest={live.jumpToLatest}
                />
              </ShownLayerContext.Provider>
            </div>
          );
        })}
        <LiveAnnouncer text={live.announcement} />
      </div>
    </LiveAssistantContext>
  );
}

function LiveAssistantContext({
  statuses,
  denials,
  children,
}: {
  statuses: ReadonlyMap<string, AiStatusFrame>;
  denials: ReturnType<typeof useCommentDenials>["events"];
  children: ReactNode;
}) {
  return (
    <HostedAiStatusesContext.Provider value={statuses}>
      <CommentDenials.Provider value={denials}>
        {children}
      </CommentDenials.Provider>
    </HostedAiStatusesContext.Provider>
  );
}
