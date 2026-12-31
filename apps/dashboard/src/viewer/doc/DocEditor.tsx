import {
  type ArtifactAgent,
  type CommentThread,
  DOCS_IMAGES_FLAG,
  HOSTED_AI_FLAG,
  type SelectionAnchor,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { QueryClientContext } from "@tanstack/react-query";
import { EditorContent, useEditor } from "@tiptap/react";
import {
  CloudOffIcon,
  LoaderCircleIcon,
  type LucideIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type * as Y from "yjs";
import { BlankDocAssistantPrompt } from "../../ai/HostedAiOnboarding";
import { useArtifactAgents } from "../../api/comments";
import { useFlag } from "../../api/useFlag";
import { dismissToast } from "../../layout/toast";
import { AskBlock } from "../comments/asks";
import {
  buildDocAnchor,
  COMMENT_ANCHORS_KEY,
  type CommentAnchorsConfig,
  isOpenAsk,
} from "./commentAnchors";
import { colorFor } from "./cursors";
import { DocBottomBar } from "./DocBottomBar";
import { DOC_CODE_REFRESH_META } from "./DocCodeBlock";
import { DOC_IMAGE_ERROR_EVENT, DocImagePasteDrop } from "./DocImageNode";
import {
  DocLoadingSkeleton,
  useDocLoadingPhase,
  useShowConnecting,
} from "./DocLoadingSkeleton";
import { DocMentionMenu } from "./DocMentionMenu";
import type { DocSuggestionActions } from "./DocSuggestionsContext";
import { DOC_TABLE_REFRESH_META } from "./DocTable";
import { DocTableToolbar } from "./DocTableToolbar";
import {
  collabExtensions,
  contentExtensions,
  type DocUser,
} from "./extensions";
import { clearFresh, NEW_DOC_TOAST } from "./fresh";
import { SelectionComment } from "./SelectionComment";
import { SmartChipContext, type SmartChipContextValue } from "./smartChips";
import {
  acceptSuggestion,
  type DocMode,
  extractSuggestions,
  focusSuggestion,
  rejectSuggestion,
  type SuggestingRuntimeState,
  type SuggestionItem,
  undoSuggestionResolution,
} from "./suggestions";
import { Toolbar } from "./Toolbar";
import {
  AUTH_POLL_MS,
  DOC_TOO_LARGE_CODE,
  type DocSnapshot,
  type DocStatus,
  defaultProvider,
  errorCopy,
  holdsUnsaved,
  loginHref,
  type RoomProvider,
  roomNotice,
  useDocRoom,
  type VersionEvent,
} from "./useDocRoom";

const EMPTY_AGENTS: readonly ArtifactAgent[] = [];
const INITIAL_AGENTS_STATE = {
  agents: EMPTY_AGENTS,
  ready: false,
} as const;

/**
 * Isolated React Query subscriber for live artifact agents. Rendered only when
 * `suggestingEnabled` is true and a `QueryClientProvider` is mounted so flag-off
 * paths and standalone unit tests never invoke React Query hooks.
 */
function ArtifactAgentsLoader({
  artifactId,
  enabled,
  onChange,
}: {
  artifactId: string;
  enabled: boolean;
  onChange: (agents: readonly ArtifactAgent[], ready: boolean) => void;
}) {
  const agentsQ = useArtifactAgents(artifactId, enabled);
  const agents = enabled ? (agentsQ.data ?? EMPTY_AGENTS) : EMPTY_AGENTS;
  const ready = enabled && (agentsQ.isSuccess || agentsQ.isError);
  useEffect(() => {
    onChange(agents, ready);
  }, [agents, ready, onChange]);
  return null;
}

/** The title bar's doc state: non-normal states only (normal saving/saved is quiet). */
export type DocLabel =
  | Exclude<DocStatus, "saving" | "saved">
  | "view"
  | "reconnecting";

export const STATUS_TEXT: Record<DocLabel, string> = {
  connecting: "Connecting…",
  offline: "Offline",
  // Product: a quiet label in the title bar, no banner.
  view: "View only",
  // Product: signed in again, the room still refusing (nothing unsent).
  reconnecting: "Reconnecting…",
};

/**
 * Design: under 480px the state is a 16px icon (its text stays the
 * accessible name and the title), so the header never wraps. A spinner for
 * connecting/reconnecting (no spin under prefers-reduced-motion), cloud-off
 * for Offline. "View only" keeps its words.
 */
export const STATUS_ICON: Partial<
  Record<DocLabel, { icon: LucideIcon; spin?: boolean }>
> = {
  connecting: { icon: LoaderCircleIcon, spin: true },
  reconnecting: { icon: LoaderCircleIcon, spin: true },
  offline: { icon: CloudOffIcon },
};

/** The doc's state in the title bar (quiet during normal saving/saved). */
export function DocState({
  label,
  note,
}: {
  label?: DocLabel | null;
  /** A transient version note shown only when no non-normal state is active. */
  note?: string | null;
}) {
  const text = label ? STATUS_TEXT[label] : (note ?? null);
  if (!text) return null;
  const glyph = label ? STATUS_ICON[label] : undefined;
  const Icon = glyph?.icon;
  return (
    <span
      className="oa-docstate"
      role="status"
      aria-live="polite"
      data-state={label ?? undefined}
      data-icon={Icon ? "" : undefined}
      title={text}
    >
      {Icon && (
        <Icon
          className="oa-docstate-icon"
          aria-hidden="true"
          data-spin={glyph.spin ? "" : undefined}
        />
      )}
      <span className="oa-docstate-text">{text}</span>
    </span>
  );
}

export interface DocEditorProps {
  /** New anchored comments and transient highlights; legacy editing stays on. */
  enhancements?: boolean;
  artifactId: string;
  title: string;
  /** artifact.can.edit: read-only viewers get no toolbar and no edits. */
  canEdit: boolean;
  /** artifact.can.comment: when suggesting is enabled, Commenters may suggest (#4142). */
  canComment?: boolean;
  /** Whether the viewer can fetch and @mention live oa-bus agents (#4142). */
  canMention?: boolean;
  /** Signed-out viewer (for comment submission parity). */
  guest?: boolean;
  /** Shown artifact version for text-anchored Ask Agent comments (#4142). */
  version?: number;
  /** Signed-in viewer's user id, used for suggestion authorship (#4142). */
  viewerId?: string | null;
  /** The signed-in viewer, or null (signed out). */
  viewer: { name: string | null; email?: string } | null;
  /** Signed-out or guest viewers never see agent details. */
  outsider: boolean;
  /** Whether suggesting mode, smart chips, and the floating bottom bar are enabled (requires comments.read, #4142, #4201). */
  suggestingEnabled?: boolean;
  /** Current document mode when `suggestingEnabled` is true (#4142). */
  docMode?: DocMode;
  /** Called after a comment-backed Ask Agent thread posts so the sidebar reveals it (#4142). */
  onAskPosted?: (threadId: string) => void;
  /** Reports the server-granted room role (`edit` | `suggest` | `read` | null). */
  onDocRole?: (role: DocSnapshot["role"]) => void;
  /** Reports active suggestions extracted from the live Yjs doc (#4142). */
  onSuggestionsChange?: (suggestions: SuggestionItem[]) => void;
  /** Click on an inline tracked suggestion mark in the doc body (#4142). */
  onSuggestionClick?: (suggestionId: string, authorId?: string) => void;
  /** Imperative accept / reject / focus handle for sidebar suggestion cards (#4142). */
  suggestionActionsRef?: React.MutableRefObject<DocSuggestionActions | null>;
  /** Reports non-normal doc status for the title bar; null during normal saves or on unmount. */
  onStatus?: (status: DocLabel | null) => void;
  /** A version was saved or restored (the room says so; no polling). */
  onVersion?: (e: VersionEvent) => void;
  /** The artifact's current version from the room's hello (#2490). */
  onCurrentVersion?: (version: number) => void;
  /** Imperative handle to focus the doc body (e.g. after Enter in TitleBar on a fresh doc). */
  focusBodyRef?: React.MutableRefObject<(() => void) | null>;
  /** Buttons beside the "doc is full" message (New doc, Version history). */
  fullActions?: React.ReactNode;
  /** Made by New doc a moment ago: TitleBar owns initial title focus. */
  fresh?: boolean;
  /**
   * "Comment" on a selection (#2535): live text anchor (Yjs RelativePosition
   * + quote fallback) for the anchored comment composer. Absent where the
   * viewer can't comment.
   */
  onDocPositions?: CommentAnchorsConfig["onPositions"];
  onTouchSelection?: (anchor: SelectionAnchor | null) => void;
  onCommentSelection?: (anchor: SelectionAnchor) => void;
  /** Existing image comments quote their Markdown line in the page composer. */
  onCommentImage?: (quote: string) => void;
  /** Active comment threads on this doc for inline anchor highlights (#2535). */
  commentThreads?: readonly CommentThread[];
  /** Currently selected thread id (highlighted stronger inline). */
  selectedThreadId?: string | null;
  /** Draft selection anchor while the user is composing a new anchored comment. */
  draftAnchor?: SelectionAnchor | null;
  /** Called when the user clicks an inline comment/Ask highlight. */
  onSelectThread?: (threadId: string) => void;
  /** The same Ask is already drawn in the comments surface. */
  commentsVisible?: boolean;
  /** A test seam: whether the viewer is still signed in. */
  checkAuth?: () => Promise<boolean>;
  /** A test seam: the provider for a room. */
  makeProvider?: (artifactId: string, ydoc: Y.Doc) => RoomProvider;
  /** Optional navigation handler for artifact smart chips (also used as a test seam). */
  onOpenArtifact?: (href: string, artifactId: string) => void;
}

export function DocEditor(props: DocEditorProps) {
  const { room, ...snap } = useDocRoom(
    props.artifactId,
    props.makeProvider ?? defaultProvider,
    props.checkAuth,
  );
  const { onStatus } = props;
  const { status } = snap;
  const { onVersion } = props;
  useEffect(
    () => (room && onVersion ? room.onVersion(onVersion) : undefined),
    [room, onVersion],
  );
  const { onCurrentVersion, onDocRole, focusBodyRef, artifactId } = props;
  const { version, role, ended } = snap;
  useEffect(() => {
    if (version !== null) onCurrentVersion?.(version);
  }, [onCurrentVersion, version]);
  useEffect(() => {
    onDocRole?.(role);
  }, [onDocRole, role]);
  useEffect(() => () => onDocRole?.(null), [onDocRole]);
  const pendingFocusBodyRef = useRef(false);
  const focusNowRef = useRef<(() => boolean) | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset pending focus when switching artifacts.
  useEffect(() => {
    pendingFocusBodyRef.current = false;
  }, [artifactId]);
  // Expose body focus to the shell (e.g. Enter in TitleBar after creating a new doc).
  // If called before the room grants editing, queue the request until editable.
  useEffect(() => {
    if (!focusBodyRef) return;
    focusBodyRef.current = () => {
      if (focusNowRef.current?.()) {
        pendingFocusBodyRef.current = false;
      } else {
        pendingFocusBodyRef.current = true;
      }
    };
    return () => {
      focusBodyRef.current = null;
    };
  }, [focusBodyRef]);
  // Cancel a queued body focus if the user moves focus to any other
  // interactive control before the room grants editing.
  useEffect(() => {
    const onFocus = (e: FocusEvent) => {
      if (!pendingFocusBodyRef.current) return;
      const target = e.target;
      if (
        target instanceof Element &&
        target !== document.body &&
        target !== document.documentElement &&
        !target.classList.contains("ProseMirror")
      ) {
        pendingFocusBodyRef.current = false;
      }
    };
    document.addEventListener("focus", onFocus, true);
    return () => document.removeEventListener("focus", onFocus, true);
  }, []);
  const suggestingEnabled = props.suggestingEnabled === true;
  const canSuggest = suggestingEnabled && props.canComment === true;
  const canWrite =
    (props.canEdit && role !== "read") ||
    (canSuggest && (role === "suggest" || role === "edit"));
  // #4276: suppress the "Connecting..." title-bar label during the initial
  // load's first 300ms (LOADER_DELAY_MS) so fast syncs never flicker status.
  // Once hasSyncedOnce is true the gate is removed permanently.
  const syncedOnceRef = useRef(false);
  if (snap.synced) syncedOnceRef.current = true;
  const [connectingGated, setConnectingGated] = useState(
    !syncedOnceRef.current,
  );
  useEffect(() => {
    if (syncedOnceRef.current) {
      setConnectingGated(false);
      return;
    }
    const t = setTimeout(() => setConnectingGated(false), 300);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (snap.synced) setConnectingGated(false);
  }, [snap.synced]);
  // The state belongs to editing. Design: normal saving/saved is quiet (#4139);
  // a doc that ended (deleted, access removed, logged out, save_failed) shows
  // its notice banner instead; any reader (the page says so, or the room's
  // hello, by access or because the room is full) sees "View only".
  const rawLabel: DocLabel | null =
    ended === "not_found" ||
    ended === "access_removed" ||
    ended === "signed_out" ||
    ended === "save_failed"
      ? null
      : !canWrite || snap.error === DOC_TOO_LARGE_CODE
        ? "view"
        : snap.reconnecting
          ? "reconnecting"
          : status === "saving" || status === "saved"
            ? null
            : status;
  const label = rawLabel === "connecting" && connectingGated ? null : rawLabel;
  useEffect(() => {
    onStatus?.(room ? label : null);
  }, [onStatus, room, label]);
  useEffect(() => () => onStatus?.(null), [onStatus]);
  // Design: while this tab holds edits the room does not have, leaving or
  // closing it asks first. Off again once they are delivered.
  // Reload can discard a buffered batch even after an earlier one was
  // acknowledged. Keep the warning until the last write drains and is stored.
  const holding = holdsUnsaved(snap) || (!snap.ended && snap.pendingWrites);
  useEffect(() => {
    if (!holding) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Older browsers need a returnValue to show the prompt.
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      // A pending desktop close can recheck the document once the room
      // drains its outgoing writes. The event itself never authorizes a close.
      if (window.oaDesktop) window.dispatchEvent(new Event("oa-doc-unblocked"));
    };
  }, [holding]);
  // Logged out: Log in opens another tab. Ask again whenever this tab comes
  // back (focus, visible) and slowly meanwhile; signed in, the room resumes
  // and sends what this tab still holds.
  useEffect(() => {
    if (!room || ended !== "signed_out") return;
    const recheck = () => room.recheckAuth();
    const onVisible = () => {
      if (document.visibilityState === "visible") recheck();
    };
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", onVisible);
    const poll = setInterval(recheck, AUTH_POLL_MS);
    return () => {
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(poll);
    };
  }, [room, ended]);
  if (!room) return <div className="oa-doc" aria-busy="true" />;
  return (
    <Loaded
      {...props}
      room={room}
      snap={snap}
      pendingFocusBodyRef={pendingFocusBodyRef}
      focusNowRef={focusNowRef}
    />
  );
}

function Loaded({
  enhancements = false,
  commentsVisible = false,
  room,
  snap,
  pendingFocusBodyRef,
  focusNowRef,
  artifactId,
  title,
  canEdit,
  canComment = false,
  canMention = false,
  guest = false,
  version,
  viewerId = null,
  viewer,
  outsider,
  suggestingEnabled = false,
  docMode,
  onAskPosted,
  onSuggestionsChange,
  onSuggestionClick,
  suggestionActionsRef,
  fullActions,
  fresh = false,
  onCommentSelection,
  onTouchSelection,
  onDocPositions,
  onCommentImage,
  commentThreads,
  selectedThreadId = null,
  draftAnchor = null,
  onSelectThread,
  onOpenArtifact,
}: DocEditorProps & {
  room: NonNullable<ReturnType<typeof useDocRoom>["room"]>;
  snap: DocSnapshot;
  pendingFocusBodyRef: React.MutableRefObject<boolean>;
  focusNowRef: React.MutableRefObject<(() => boolean) | null>;
}) {
  const { error, status } = snap;
  const name = viewer?.name?.trim() || "Guest";
  const user = useMemo<DocUser>(
    () => ({ name, color: colorFor(name), kind: "user" }),
    [name],
  );
  const page = useRef<HTMLDivElement>(null);
  // The editor's element, for "Comment" on a selection inside it.
  const docRoot = useCallback(
    () => page.current?.querySelector<HTMLElement>(".ProseMirror") ?? null,
    [],
  );
  const tooLarge = error === DOC_TOO_LARGE_CODE;
  const effectiveMode: DocMode = !suggestingEnabled
    ? "editing"
    : snap.role === "read" || (!canEdit && !canComment)
      ? "viewing"
      : !canEdit || snap.role === "suggest"
        ? docMode === "viewing"
          ? "viewing"
          : "suggesting"
        : (docMode ?? "editing");
  // Only the server's hello grants editing (#2490): never before it, and a
  // read hello (a viewer, or a full room) wins over what the page thinks. A
  // closed socket (access gone, doc deleted) takes no edits.
  const roleAllowsWrite =
    (canEdit && snap.role === "edit") ||
    (suggestingEnabled &&
      canComment &&
      (snap.role === "suggest" || snap.role === "edit"));
  const editable =
    roleAllowsWrite &&
    (!suggestingEnabled || effectiveMode !== "viewing") &&
    !tooLarge &&
    snap.ended === null &&
    // "You can read, and editing comes back when it reconnects."
    !snap.reconnecting;
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [inlineAsk, setInlineAsk] = useState<{
    threadId: string;
    top: number;
    left: number;
  } | null>(null);
  const enhancementsRef = useRef(enhancements);
  enhancementsRef.current = enhancements;
  const anchorCfgRef = useRef<CommentAnchorsConfig>({
    ydoc: room.ydoc,
    threads: enhancements ? (commentThreads ?? []) : [],
    selectedThreadId,
    draftAnchor: enhancements ? draftAnchor : null,
  });
  anchorCfgRef.current = {
    ydoc: room.ydoc,
    threads: enhancements ? (commentThreads ?? []) : [],
    selectedThreadId,
    draftAnchor: enhancements ? draftAnchor : null,
    onPositions: onDocPositions,
    onSelectThread: (threadId, el) => {
      setAnswerError(null);
      const thread = (commentThreads ?? []).find((t) => t.id === threadId);
      const hasAsk =
        thread?.status === "open" && thread.comments.some(isOpenAsk);
      if (!commentsVisible && hasAsk && page.current) {
        const r = el.getBoundingClientRect();
        const h = page.current.getBoundingClientRect();
        setInlineAsk({
          threadId,
          top: Math.max(8, r.bottom - h.top + 8),
          left: Math.max(
            8,
            Math.min(r.left - h.left, Math.max(8, h.width - 340)),
          ),
        });
      } else {
        onSelectThread?.(threadId);
        setInlineAsk(null);
      }
    },
  };
  const directEditing =
    editable &&
    (!suggestingEnabled || (canEdit && effectiveMode === "editing"));
  const suggestingStateRef = useRef<SuggestingRuntimeState>({
    mode: effectiveMode,
    author: {
      authorId: viewerId || "anon",
      authorName: name,
      authorKind: "user",
    },
  });
  suggestingStateRef.current = {
    mode: effectiveMode,
    author: {
      authorId: viewerId || "anon",
      authorName: name,
      authorKind: "user",
    },
  };
  const getSuggestingState = useCallback(() => suggestingStateRef.current, []);
  const mentionKeyHandlerRef = useRef<
    ((event: KeyboardEvent) => boolean) | null
  >(null);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [hasAgentChip, setHasAgentChip] = useState(false);
  const [editorInteracted, setEditorInteracted] = useState(false);
  const hasQueryClient = Boolean(useContext(QueryClientContext));
  const [agentsState, setAgentsState] = useState<{
    agents: readonly ArtifactAgent[];
    ready: boolean;
  }>(INITIAL_AGENTS_STATE);
  const handleAgentsChange = useCallback(
    (agents: readonly ArtifactAgent[], ready: boolean) => {
      setAgentsState((prev) =>
        prev.agents === agents && prev.ready === ready
          ? prev
          : { agents, ready },
      );
    },
    [],
  );
  const liveAgents =
    suggestingEnabled && hasQueryClient ? agentsState.agents : EMPTY_AGENTS;
  const agentsReady = suggestingEnabled && hasQueryClient && agentsState.ready;
  const imagesEnabled = useFlag(DOCS_IMAGES_FLAG);
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const [bodyEmpty, setBodyEmpty] = useState(true);
  const imagesEnabledRef = useRef(imagesEnabled);
  imagesEnabledRef.current = imagesEnabled;
  const imageCanCommentRef = useRef(canComment);
  imageCanCommentRef.current = canComment;
  const directEditingRef = useRef(directEditing);
  directEditingRef.current = directEditing;
  const imageDirectEditingRef = useRef(true);
  imageDirectEditingRef.current = !suggestingEnabled || directEditing;
  const imageOnCommentRef = useRef<((quote: string) => void) | null>(null);
  imageOnCommentRef.current = onCommentImage ?? null;

  const extensions = useMemo(
    () => [
      ...contentExtensions({
        suggestingEnabled,
        directEditingRef,
      }),
      DocImagePasteDrop.configure({
        artifactId,
        enabledRef: imagesEnabledRef,
        canCommentRef: imageCanCommentRef,
        directEditingRef: imageDirectEditingRef,
        ...(suggestingEnabled ? { getSuggestingState } : {}),
        onCommentRef: imageOnCommentRef,
      }),
      ...collabExtensions({
        ydoc: room.ydoc,
        provider: room.provider,
        user,
        outsider,
        root: () => page.current,
        commentAnchors: () => anchorCfgRef.current,
        onAgentEdit: (cb) => room.onAgentEdit(cb),
        highlightsEnabled: () => enhancementsRef.current,
        ...(suggestingEnabled
          ? {
              suggesting: getSuggestingState,
              mentionKeyHandlerRef,
            }
          : {}),
      }),
    ],
    [room, user, outsider, suggestingEnabled, getSuggestingState, artifactId],
  );
  const editor = useEditor(
    {
      extensions,
      editable,
      editorProps: {
        // Keep the caret clear of the phone toolbar / floating bottom bar.
        scrollMargin: {
          top: 8,
          right: 8,
          bottom: suggestingEnabled ? 120 : 64,
          left: 8,
        },
        scrollThreshold: {
          top: 8,
          right: 8,
          bottom: suggestingEnabled ? 120 : 64,
          left: 8,
        },
        attributes: {
          class: "oa-doc-prose",
          "aria-label": title,
          "aria-multiline": "true",
          role: "textbox",
        },
      },
      // The room is the source of truth; no initial content.
      immediatelyRender: false,
    },
    [extensions],
  );
  useEffect(() => {
    editor?.setEditable(editable);
    if (editor && !editor.isDestroyed) {
      editor.view.dispatch(
        editor.state.tr
          .setMeta(DOC_TABLE_REFRESH_META, { directEditing })
          .setMeta(DOC_CODE_REFRESH_META, { directEditing }),
      );
    }
  }, [editor, editable, directEditing]);
  // Refresh inline comment & Ask anchor decorations when threads or selection change.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.view.dispatch(
      editor.state.tr.setMeta(COMMENT_ANCHORS_KEY, {
        threads: enhancements ? commentThreads : [],
        selectedThreadId,
        draftAnchor: enhancements ? draftAnchor : null,
      }),
    );
  }, [editor, commentThreads, selectedThreadId, draftAnchor, enhancements]);
  // Sync live suggestions extracted from the Yjs/ProseMirror doc to the sidebar (#4142).
  const lastSugKey = useRef("");
  const onSuggestionsChangeRef = useRef(onSuggestionsChange);
  onSuggestionsChangeRef.current = onSuggestionsChange;
  useEffect(() => {
    if (!suggestingEnabled || !editor) {
      if (lastSugKey.current !== "") {
        lastSugKey.current = "";
        onSuggestionsChangeRef.current?.([]);
      }
      return;
    }
    const emit = () => {
      let foundAgentChip = false;
      editor.state.doc.descendants((n) => {
        if (n.type.name === "smartChip" && n.attrs.kind === "agent") {
          foundAgentChip = true;
          return false;
        }
        return !foundAgentChip;
      });
      setHasAgentChip(foundAgentChip);
      const items = extractSuggestions(editor.state.doc);
      const key = JSON.stringify(items);
      if (key === lastSugKey.current) return;
      lastSugKey.current = key;
      onSuggestionsChangeRef.current?.(items);
    };
    emit();
    editor.on("update", emit);
    return () => {
      editor.off("update", emit);
    };
  }, [editor, suggestingEnabled]);
  useEffect(() => {
    if (!editor || !hostedAiOn) return;
    const syncEmpty = () => {
      setBodyEmpty(editor.state.doc.textContent.trim().length === 0);
    };
    syncEmpty();
    editor.on("update", syncEmpty);
    return () => {
      editor.off("update", syncEmpty);
    };
  }, [editor, hostedAiOn]);
  useEffect(() => {
    if (!suggestionActionsRef) return;
    if (!editor || !suggestingEnabled) {
      suggestionActionsRef.current = null;
      return;
    }
    suggestionActionsRef.current = {
      accept: (id, authorId) => acceptSuggestion(editor, id, authorId),
      reject: (id, authorId) => rejectSuggestion(editor, id, authorId),
      undo: (id, authorId) => undoSuggestionResolution(editor, id, authorId),
      focus: (id, authorId) => focusSuggestion(editor, id, authorId),
    };
    return () => {
      suggestionActionsRef.current = null;
    };
  }, [editor, suggestingEnabled, suggestionActionsRef]);
  useEffect(() => {
    const dom = editor?.view.dom;
    if (!dom || !suggestingEnabled || !onSuggestionClick) return;
    const onClick = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      const markEl = target?.closest<HTMLElement>("[data-suggestion-id]");
      const id = markEl?.getAttribute("data-suggestion-id");
      const authorId = markEl?.getAttribute("data-author-id") ?? undefined;
      if (id) onSuggestionClick(id, authorId);
    };
    dom.addEventListener("click", onClick);
    return () => dom.removeEventListener("click", onClick);
  }, [editor, suggestingEnabled, onSuggestionClick]);
  const { phase: loadingPhase, retry: retryLoading } = useDocLoadingPhase(
    snap.synced,
  );
  const showConnecting = useShowConnecting(loadingPhase);
  const loading = loadingPhase !== null;
  // Connect the imperative body focus handle when the editor can accept focus.
  useEffect(() => {
    focusNowRef.current =
      editor && editable && !loading
        ? () => {
            editor.commands.focus("start");
            return true;
          }
        : null;
    return () => {
      focusNowRef.current = null;
    };
  }, [editor, editable, loading, focusNowRef]);
  // Drop any queued body focus request if the room resolves to read-only or ends.
  useEffect(() => {
    if (snap.role === "read" || snap.ended !== null) {
      pendingFocusBodyRef.current = false;
    }
  }, [snap.role, snap.ended, pendingFocusBodyRef]);
  // Apply a queued body focus request (e.g. Enter on a fresh title before the
  // room granted editing or finished initial sync) as soon as the editor is editable and visible.
  useEffect(() => {
    if (!pendingFocusBodyRef.current || !editor || !editable || loading) return;
    pendingFocusBodyRef.current = false;
    const active = document.activeElement;
    if (
      active instanceof Element &&
      active !== document.body &&
      active !== document.documentElement &&
      active !== editor.view.dom
    ) {
      return;
    }
    editor.commands.focus("start");
  }, [editor, editable, loading, pendingFocusBodyRef]);
  // The New doc toast is only a nudge: the first key in the body ends it.
  useEffect(() => {
    const dom = editor?.view.dom;
    if (!dom) return;
    const gone = () => dismissToast(NEW_DOC_TOAST);
    dom.addEventListener("keydown", gone, { once: true });
    return () => dom.removeEventListener("keydown", gone);
  }, [editor]);
  // Prefetch live artifact agents on the user's first pointer/key interaction
  // in an editable doc so typing `@` has agents ready immediately and
  // highlights the top agent instead of falling back to Dates (#4142).
  useEffect(() => {
    const dom = editor?.view.dom;
    if (
      !dom ||
      editorInteracted ||
      !suggestingEnabled ||
      !hasQueryClient ||
      !editable ||
      !canMention
    ) {
      return;
    }
    const prefetch = () => setEditorInteracted(true);
    dom.addEventListener("pointerdown", prefetch, { once: true });
    dom.addEventListener("keydown", prefetch, { once: true });
    return () => {
      dom.removeEventListener("pointerdown", prefetch);
      dom.removeEventListener("keydown", prefetch);
    };
  }, [
    editor,
    editorInteracted,
    suggestingEnabled,
    hasQueryClient,
    editable,
    canMention,
  ]);
  const placed = useRef(false);
  useEffect(() => {
    if (placed.current || !editor || !editable || status !== "saved") return;
    placed.current = true;
    // A new doc starts with the TitleBar rename input focused; do not steal it.
    if (fresh) {
      clearFresh(artifactId);
      return;
    }
    // Already typing in another input (e.g. TitleBar rename) or the body: keep focus there.
    const active = document.activeElement;
    if (
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement
    )
      return;
    if (editor.isFocused) return;
    editor.commands.focus("start");
  }, [editor, editable, status, fresh, artifactId]);
  const roomCanComment =
    canComment &&
    snap.ended === null &&
    (snap.role === "edit" || snap.role === "suggest");
  const roomCanMention = roomCanComment && canMention && !guest;
  const smartChipCtx = useMemo<SmartChipContextValue>(
    () => ({
      artifactId,
      version,
      canComment: roomCanComment,
      canMention: roomCanMention,
      canPing: roomCanMention,
      directEditing,
      editable,
      viewerId,
      suggestingEnabled,
      guest,
      agents: liveAgents,
      onAskPosted,
      onSuggestionClick,
      onOpenArtifact,
    }),
    [
      artifactId,
      version,
      roomCanComment,
      roomCanMention,
      directEditing,
      editable,
      viewerId,
      suggestingEnabled,
      guest,
      liveAgents,
      onAskPosted,
      onSuggestionClick,
      onOpenArtifact,
    ],
  );
  const [askOpen, setAskOpen] = useState(false);
  const showBottomBar =
    suggestingEnabled &&
    Boolean(editor) &&
    effectiveMode !== "viewing" &&
    (directEditing || editable || canComment);
  const message = errorCopy(error);
  const notice = message ? null : roomNotice(snap);
  // A suggested image that failed to upload (#4400 S3): nothing is in the doc.
  const [imageNotice, setImageNotice] = useState<string | null>(null);
  useEffect(() => {
    const onError = (e: Event) => {
      const m = (e as CustomEvent<{ message?: string }>).detail?.message;
      setImageNotice(m || "Could not upload that image.");
    };
    window.addEventListener(DOC_IMAGE_ERROR_EVENT, onError);
    return () => window.removeEventListener(DOC_IMAGE_ERROR_EVENT, onError);
  }, []);
  return (
    <div
      className="oa-doc"
      data-reload-guard={
        holdsUnsaved(snap) ? "draft" : snap.pendingWrites ? "saving" : undefined
      }
      data-editable={editable ? "" : undefined}
      data-doc-mode={suggestingEnabled ? effectiveMode : undefined}
      data-bottom-bar={showBottomBar ? "" : undefined}
      data-ask-open={showBottomBar && askOpen ? "" : undefined}
      data-agents-ready={agentsReady ? "" : undefined}
      data-loading={loading ? "" : undefined}
    >
      {!suggestingEnabled && directEditing && editor && (
        <Toolbar editor={editor} />
      )}
      {showConnecting && (
        <div className="oa-doc-hairline" data-on="" aria-hidden="true" />
      )}
      {message && (
        <div className="oa-doc-error">
          <p role="alert">{message}</p>
          {tooLarge && fullActions && (
            <div className="oa-doc-error-actions">{fullActions}</div>
          )}
        </div>
      )}
      {imageNotice && (
        <div className="oa-doc-error" data-tone="warning">
          <div className="oa-doc-error-msg">
            <p role="alert">{imageNotice}</p>
          </div>
          <div className="oa-doc-error-actions">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setImageNotice(null)}
            >
              Dismiss
            </Button>
          </div>
        </div>
      )}
      {notice && (
        <div className="oa-doc-error" data-tone={notice.tone}>
          <div className="oa-doc-error-msg">
            {notice.tone === "warning" && (
              <TriangleAlertIcon
                className="oa-doc-error-icon"
                aria-hidden="true"
              />
            )}
            <p role={snap.ended ? "alert" : "status"}>{notice.text}</p>
          </div>
          {notice.login && (
            <div className="oa-doc-error-actions">
              <Button asChild size="sm" variant="outline">
                <a
                  href={loginHref(location.pathname + location.search)}
                  target="_blank"
                  rel="noopener"
                >
                  {notice.login}
                </a>
              </Button>
            </div>
          )}
          {notice.retry && (
            <div className="oa-doc-error-actions">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => room.reconnect()}
              >
                {notice.retry}
              </Button>
            </div>
          )}
        </div>
      )}
      <div className="oa-doc-scroll">
        <div ref={page} className="oa-doc-page">
          {title.trim() && (
            <div className="oa-doc-print-title" aria-hidden="true">
              {title}
            </div>
          )}
          {loading && loadingPhase && (
            <DocLoadingSkeleton
              phase={loadingPhase}
              onRetry={() => {
                retryLoading();
                room.reconnect();
              }}
            />
          )}
          {!loading && onCommentSelection && (
            <SelectionComment
              page={page}
              root={docRoot}
              enhancements={enhancements}
              onTouchSelection={onTouchSelection}
              onComment={onCommentSelection}
              anchorOf={(s) => {
                if (!editor || !s.anchorNode || !s.focusNode) return null;
                try {
                  const { view } = editor;
                  const a = view.posAtDOM(s.anchorNode, s.anchorOffset);
                  const b = view.posAtDOM(s.focusNode, s.focusOffset);
                  return buildDocAnchor(view.state.doc, room.ydoc, a, b);
                } catch {
                  return null;
                }
              }}
            />
          )}
          {enhancements &&
            !commentsVisible &&
            inlineAsk &&
            (() => {
              const thread = (commentThreads ?? []).find(
                (t) => t.id === inlineAsk.threadId,
              );
              const askComment = thread?.comments.find(isOpenAsk);
              if (!thread || thread.status !== "open" || !askComment)
                return null;
              return (
                <div
                  className="oa-doc-ask-popover"
                  role="dialog"
                  aria-label="Inline ask"
                  style={{ top: inlineAsk.top, left: inlineAsk.left }}
                >
                  <div className="oa-doc-ask-popover-head">
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label="Close ask"
                      onClick={() => setInlineAsk(null)}
                    >
                      <XIcon aria-hidden="true" />
                    </Button>
                  </div>
                  {answerError && <div role="alert">{answerError}</div>}
                  <AskBlock
                    artifactId={artifactId}
                    thread={thread}
                    c={askComment}
                    guest={guest}
                    outsider={outsider}
                    body={
                      <div className="whitespace-pre-wrap break-words">
                        {askComment.body}
                      </div>
                    }
                    openCard={() => onSelectThread?.(thread.id)}
                    onAnswerError={setAnswerError}
                  />
                </div>
              );
            })()}
          <SmartChipContext.Provider value={smartChipCtx}>
            <div
              style={loading ? { display: "none" } : undefined}
              data-doc-editor-wrap=""
            >
              <EditorContent editor={editor} />
              {editor && !loading && (
                <DocTableToolbar
                  editor={editor}
                  directEditing={directEditing}
                />
              )}
            </div>
          </SmartChipContext.Provider>
          {hostedAiOn &&
            hasQueryClient &&
            editable &&
            canMention &&
            !guest &&
            !loading && (
              <BlankDocAssistantPrompt
                artifactId={artifactId}
                visible={bodyEmpty && title.trim().length === 0}
                onDraftDone={onAskPosted}
              />
            )}
          {suggestingEnabled && hasQueryClient && (
            <ArtifactAgentsLoader
              artifactId={artifactId}
              enabled={
                canMention && (editorInteracted || mentionOpen || hasAgentChip)
              }
              onChange={handleAgentsChange}
            />
          )}
          {suggestingEnabled && hasQueryClient && editable && editor && (
            <DocMentionMenu
              editor={editor}
              artifactId={artifactId}
              enabled={suggestingEnabled && editable}
              canMention={canMention}
              agents={liveAgents}
              getSuggestingState={getSuggestingState}
              keyHandlerRef={mentionKeyHandlerRef}
              onOpenChange={setMentionOpen}
            />
          )}
        </div>
      </div>
      {showBottomBar && editor && (
        <DocBottomBar
          editor={editor}
          artifactId={artifactId}
          title={title}
          version={version}
          directEditing={directEditing}
          editable={editable}
          docMode={effectiveMode}
          canComment={canComment}
          canMention={canMention}
          synced={snap.synced}
          guest={guest}
          onAskOpenChange={setAskOpen}
          onAskPosted={onAskPosted}
        />
      )}
    </div>
  );
}
