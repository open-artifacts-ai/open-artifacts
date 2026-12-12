import type {
  ArtifactSummary,
  ArtifactToShell,
  CommentThread,
  SelectionAnchor,
} from "@oa/shared";
import {
  createContext,
  type Dispatch,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiClientError } from "../../api/client";
import { isSending, useThreads } from "../../api/comments";
import { isEmbed } from "../../embed";
import type { createBridge } from "../bridge";
import { asksForMe } from "./asks";
import { type Decision, decisionsOf } from "./decisionsModel";
import {
  clearCommentDraft,
  loadCommentDraft,
  saveCommentDraft,
} from "./draftStorage";
import { type LiveReplies, useLiveReplies } from "./liveReplies";
import { lostKey, putLost } from "./lostPosts";
import {
  arrange,
  createGate,
  type FramePosition,
  frameThreads,
  type Positions,
} from "./model";
import { draftBadge, threadBadge } from "./pinBadge";
import { chatIsOff, useChat } from "./useChat";

type Bridge = ReturnType<typeof createBridge>;

/** A post that failed after its box had closed: the text to put back and why. `clear` drops it once a box has taken it. */
export type Lost = {
  text: string;
  error: unknown;
  clear?: () => void;
  /** Open the box and put the cursor right after this text (a doc's quote, #1100). */
  focusEnd?: boolean;
};

export type Rect = { x: number; y: number; width: number; height: number };
export type PinPoint = Exclude<
  Extract<ArtifactToShell, { type: "comment.pin" }>["pin"],
  { kind: "element" }
> & {
  /** #4540: a Design artboard pin; x and y are fractions of that board. */
  artboardId?: string;
};
/** #4540: a pin placed on a Design artboard (fractions of the board). */
export type BoardPin = { artboardId: string; x: number; y: number };
/** A comment being started: on selected text, or on a placed pin (the server stamps the pin's contentHash). */
export type PanelView = "comments" | "decisions" | "chat";
/** A piece of state the shell owns, so it outlives a version swap (#3821). */
export type Held<T> = [T, (v: T) => void];
/** #3821: the chat box's unsent words; each edit gets a new id, so a send clears only the draft it sent. */
export type ChatDraft = { text: string; id: number; sending?: boolean };
export type HeldChatDraft = [ChatDraft, Dispatch<SetStateAction<ChatDraft>>];
let draftSeq = 0;
export const emptyChatDraft = (): ChatDraft => ({ text: "", id: ++draftSeq });

export type Draft =
  | { anchor: SelectionAnchor; version?: number }
  | { pin: PinPoint }
  | null;
/** Images and PDFs use coordinate pins. */
export type PinFormat = "image" | "pdf";

export type CommentsApi = {
  /** Comments are on for this artifact and this viewer isn't an embed. */
  enabled: boolean;
  /** False while this layer is a hidden live-version preload (`ArtifactShell`). */
  shown?: boolean;
  chatEnabled?: boolean;
  chatOwner?: boolean;
  chatOwnerName?: string;
  /** The page owner's user id: only the owner's own messages are bubbles (#3830). */
  chatOwnerId?: string;
  /** The signed-in viewer's user id (null when signed out): a chat message is the viewer's own when its author id is this. */
  viewerId?: string | null;
  /** The signed-in viewer's display name (null when signed out). */
  viewerName?: string | null;
  /** #3825: signed in, not a guest, and the server says this caller may write in the chat (`can.chat`). */
  chatCanWrite?: boolean;
  canComment: boolean;
  /** Owner or editor, signed in: may @mention agents (the server refuses anyone else). */
  canMention: boolean;
  /** #3376 part 2: owner or editor with share rights: may share when @-mentioning a non-reader. */
  canShare: boolean;
  /** A guest or restricted member: the server refuses their writes as read-only. */
  capped: boolean;
  /** Not signed in: composers ask for a display name. */
  guest: boolean;
  /**
   * #2590: a signed-in guest (Me role "guest"), someone outside the team. No
   * agent mentions or their hint, no Decisions and no Resolve; the server
   * refuses them anyway.
   */
  outsider: boolean;
  artifactId: string;
  /** The version the viewer shows. */
  version: number;
  /** The shown version's format when it takes pins, else null. */
  pinFormat: PinFormat | null;
  /** The shown version's content hash, when the server gave one. */
  contentHash: string | null;
  /** The tool in use; "pin" only where pins are offered and the viewer can comment. */
  mode: "select" | "pin";
  /** The reader turned Pin on themselves (not the default an image opens in). */
  pinChosen: boolean;
  /** #4375: image artifacts lock into pin mode — no Select/Pin toggle. */
  imageAlwaysPin: boolean;
  setMode: (m: "select" | "pin") => void;
  /** Viewing a pinned older version: the composer says so. */
  older: boolean;
  /** Open threads of the whole artifact. */
  open: number;
  /** Open threads in the list shown here, and so the toolbar count (differs from `open` on a pinned older version). */
  listedOpen: number;
  loading: boolean;
  /** True while the threads query is fetching (including stale-cache refreshes). */
  fetching?: boolean;
  error: unknown;
  refetch: () => void;
  /** Threads shown here: all of them, or the ones made on a pinned older version. */
  threads: readonly CommentThread[];
  /** Replies that arrived while the page was open (#2179). */
  live: LiveReplies;
  ordered: readonly CommentThread[];
  orphans: readonly CommentThread[];
  positions: Positions;
  active: string | null;
  /** Select a card; `frame` also scrolls to and flashes its highlight. */
  select: (id: string | null, frame?: boolean) => void;
  /** Select, frame and bring the card into view and focus, even when it is already active. */
  reveal: (id: string) => void;
  /** Open the comments surface and reveal a thread (expanding resolved threads if needed). */
  openThread?: (
    id: string,
    opts?: { returnFocusTo?: HTMLElement | null },
  ) => void;
  /** The last reveal: its card scrolls and takes focus when `tick` changes. */
  revealed: { id: string | null; tick: number };
  /** The last `revealed.tick` a card focused for: a remounted card must not focus again. */
  revealDone: { current: number };
  draft: Draft;
  /**
   * #2019: a pin being placed whose box opens beside its flag, where it was
   * clicked, in frame-viewport pixels. Null: the box is in the comments list.
   */
  pinBeside: { x: number; y: number } | null;
  /**
   * #2426: an unanswered ask the reader clicked in the page, whose card opens
   * beside its mark (`rect`: the mark's box in frame-viewport pixels).
   */
  /** Close the draft. `posted`: keep its quote painted until the list carries the new thread (#1834). */
  cancelDraft: (posted?: boolean) => void;
  /** A new comment that failed after its box closed: the draft opens again with its text and the error. */
  draftSeed: Lost | null;
  reopenDraft: (d: NonNullable<Draft>, lost: Lost) => void;
  /** The draft's composer has (or no longer has) text the reader typed. */
  setDraftDirty: (dirty: boolean, unmounting?: boolean) => void;
  /** What the reader typed in the draft's box, kept while the list is closed. */
  draftText: { current: string };
  setDraftText: (text: string) => void;
  showResolved: boolean;
  setShowResolved: (v: boolean) => void;
  /** #2381: the pane shows the comments, or the decided asks. */
  view: PanelView;
  setView: (v: PanelView) => void;
  /** The chat box's unsent words; the shell keeps them across a version swap (#3821). */
  chatText: string;
  setChatText: (v: string) => void;
  /** Id of the current draft; a send hands it back to clearChatDraft. */
  chatDraftId: number;
  /** Empty the draft only if it is still the one with this id. */
  clearChatDraft: (id: number) => void;
  /** The draft with this id has a send in flight (held by the shell, so it outlives a panel swap). */
  chatSending: boolean;
  /** Mark or unmark the draft with this id as sending; a newer draft is left alone. */
  markChatSending: (id: number, sending: boolean) => void;
  /** Every decided ask of the artifact, newest decision first. */
  decisions: readonly Decision[];
  /** The decision whose thread is open in place (its "← Decisions" back row), if any. */
  openDecision: string | null;
  setOpenDecision: (threadId: string | null) => void;
  guestName: string;
  setGuestName: (v: string) => void;
  /** Bridge callbacks. Every argument is a hint from page code. */
  onSelect: (a: SelectionAnchor, version?: number) => void;
  onPositions: (
    p: (FramePosition & { id: string })[],
    ghost?: { x: number; y: number },
  ) => void;
  onOpen: (id: string) => void;
  onPin: (p: PinPoint, at?: { x: number; y: number }) => void;
  /** #4540: the Design Pin tool placed a pin on an artboard; opens its draft in the rail. */
  onBoardPin: (p: BoardPin) => void;
  /** Esc in the frame: leaves pin mode (page code can send it; it only ever leaves). */
  onEscape: () => void;
  /** #1732: text is selected in the frame and the reader may comment on it (Select mode). */
  hasSelection: boolean;
  /** The frame's selection state (a hint from page code; only ever offers the tap). */
  onSelection: (has: boolean) => void;
  /** Tap on "Comment on selection": the frame runs its own Comment path. */
  commentOnSelection: () => void;
  /**
   * The reader clicked away (or closed the list): an empty draft goes with its
   * highlight; a typed one stays, only the live text selection clears.
   */
  dropDraft: (clearFrame?: boolean) => void;
  /** The frame saw a pointer go down on the page. */
  onAway: () => void;
  /** The frame said hello: send it the mode and threads again. */
  resync: () => void;
};

/**
 * Where Esc belongs to someone else: a text field, or a modal above the viewer.
 * Our own phone sheet is `role="dialog"` without `aria-modal` (and the wide
 * overlay is not modal), so a reader's Esc still leaves pin mode there. Radix
 * dialogs set `aria-modal="true"` and `data-state="open"`; the alert dialog is
 * matched by role for anything else.
 */
export const MODAL_OR_FIELD =
  "input, textarea, select, [aria-modal='true'], [data-state='open'][role='dialog'], [role='alertdialog']";

const Ctx = createContext<CommentsApi | null>(null);
export const CommentsProvider = Ctx.Provider;
export function useCommentsApi(): CommentsApi {
  const c = useContext(Ctx);
  if (!c) throw new Error("CommentsProvider missing");
  return c;
}

/**
 * How long a posted draft's quote stays painted if the list never shows its
 * thread (#1834): long enough for a slow refetch, short enough that a server
 * which normalises the quote does not leave a highlight behind.
 */
const HELD_QUOTE_MS = 1500;

/** Signed-out visitors may comment on public artifacts (the approved spec) unless commenters is "signed-in" (#2080); dataWriters is a separate, live-data setting. */
export const guestsMayComment = (a: ArtifactSummary) =>
  a.visibility === "public" && a.commenters !== "signed-in";

/**
 * #4201: the server's can.readComments wins when present; on older servers
 * without can.readComments (or without `can`), owners/managers/editors and
 * commenters keep access while pure Viewers fail closed instead of defaulting
 * to true.
 */
export const canReadComments = (a: ArtifactSummary) =>
  a.can?.readComments ??
  Boolean(
    a.can?.comment ||
      a.can?.edit ||
      a.access === "owner" ||
      a.access === "manager" ||
      a.access === "editor" ||
      (a.visibility === "public" && a.comments !== false),
  );

/**
 * The server's can.comment wins when present: it already weighs the caller's
 * cap, and lets a guest with a "Can comment" share comment while the rest of
 * their account stays read-only. `readOnly` (any cap) only decides when the
 * server sent no answer.
 */
export const canComment = (
  a: ArtifactSummary,
  authed: boolean,
  readOnly = false,
) =>
  canReadComments(a) &&
  (a.can?.comment ?? (!readOnly && (authed || guestsMayComment(a))));

/** #2426: an unanswered ask for the viewer, on a quote or a pin (a whole-page ask stays in the list). */
const isAskForMe = (t: CommentThread) =>
  t.anchor.kind !== "note" && asksForMe([t]).length > 0;

/**
 * #2426 review: only a plain ask opens beside its mark. A risky one (an option
 * with an action) is answered in the pane, where the page cannot choose where
 * the options sit.
 */
export function useCommentsController({
  artifact,
  version,
  pinned,
  authed,
  readOnly = false,
  pinFormat: requestedFormat = null,
  contentHash = null,
  notesOnly = false,
  getBridge,
  openSurface,
  besideOk = false,
  viewerName = null,
  viewerId = null,
  outsider = false,
  locateElement,
  locateArtboard,
  shown = true,
  suspendSelection = false,
  activeState,
  viewState,
  chatTextState,
  hasDocSuggestions = false,
}: {
  /** True when doc suggestions keep the Comments pane active even if comments are disabled. */
  hasDocSuggestions?: boolean;
  /** #4143: suspend text-selection comment triggers while inline editing is active. */
  suspendSelection?: boolean;
  /**
   * #3821: the shell keeps the chosen tab, active thread and chat box's unsent
   * words, so a new version's layer (a fresh controller) does not reset them.
   */
  shown?: boolean;
  activeState?: Held<string | null>;
  viewState?: Held<PanelView>;
  chatTextState?: HeldChatDraft;
  /** #2590: the viewer is a signed-in guest (outside the team). */
  outsider?: boolean;
  /** #2019: the comment box may open beside the flag (not a phone sheet or full screen). */
  besideOk?: boolean;
  /** The signed-in viewer's name, for the initials on the flag being placed. */
  viewerName?: string | null;
  /** The signed-in viewer's user id, for telling their own chat messages. */
  viewerId?: string | null;
  pinFormat?: PinFormat | null;
  contentHash?: string | null;
  /** The address names this version (not following Current). */
  pinned: boolean;
  artifact: ArtifactSummary;
  version: number;
  authed: boolean;
  /** The caller is capped (Me.auth.readOnly): no comment writes. */
  readOnly?: boolean;
  notesOnly?: boolean;
  getBridge: () => Bridge | null;
  /** A frame event that needs the list in view (the panel or sheet, if folded). */
  openSurface: (returnFocusTo?: HTMLElement | null) => void;
  locateElement?: (id: string) => void;
  /** #4540: bring a Design artboard into view (an artboard pin's card was picked). */
  locateArtboard?: (id: string) => void;
}): CommentsApi {
  const id = artifact.id;
  // #4201: a Viewer without comments.read never fetches comments, chat, or
  // asks, and receives no comment marks or panel.
  const mayRead = canReadComments(artifact);
  // Absent `comments`: a server without them (older than #1496): nothing to show.
  const wanted = artifact.comments === true && mayRead && !isEmbed();
  const q = useThreads(id, wanted, !authed);
  // A 404 or comments_off from the list means comments are unavailable here:
  // no panel, no column, no badge and no error. The query stays enabled, so a
  // comments event, a refetch of the summary (comments: true again) or a focus
  // refetch can bring them back; the error is replaced by the next answer.
  const unavailable =
    q.error instanceof ApiClientError &&
    (q.error.status === 404 || q.error.code === "comments_off");
  const enabled = wanted && !unavailable;
  // #4201: never return stale cached TanStack Query threads/counts once
  // comments are disabled (e.g. after a live downgrade from Commenter to Viewer).
  const all = enabled ? q.data?.threads : undefined;
  const openCount = enabled ? (q.data?.open ?? 0) : 0;
  // Pinned to an older version by the address: not merely "behind" a current
  // version that a live event just raised before the swap.
  const older = pinned && version !== artifact.currentVersion;
  const threads = useMemo(
    () =>
      !notesOnly && !older
        ? (all ?? [])
        : (all ?? []).filter(
            (t) =>
              t.anchor.kind === "note" || (!notesOnly && t.version === version),
          ),
    [all, notesOnly, older, version],
  );
  const live = useLiveReplies(id, all, !q.isFetching);
  const [positions, setPositions] = useState<Positions>(new Map());
  const ownActive = useState<string | null>(null);
  const [active, setActive] = activeState ?? ownActive;
  const [draft, setDraft] = useState<Draft>(null);
  const [draftSeed, setDraftSeed] = useState<Lost | null>(null);
  const [pinAt, setPinAt] = useState<{ x: number; y: number } | null>(null);
  // #1834: a draft that was just posted stays painted until the refetched list
  // carries its thread, so posting turns the draft highlight into the thread's
  // without a frame in between. Cancel drops it at once.
  const [heldQuote, setHeldQuote] = useState<SelectionAnchor | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const ownView = useState<PanelView>("comments");
  const ownChatText = useState(emptyChatDraft);
  const [selectedView, setView] = viewState ?? ownView;
  const [chatDraft, setChatDraft] = chatTextState ?? ownChatText;
  const chatText = chatDraft.text;
  const chatDraftId = chatDraft.id;
  const setChatText = useCallback(
    (text: string) => setChatDraft({ text, id: ++draftSeq }),
    [setChatDraft],
  );
  const chatSending = chatDraft.sending === true;
  const markChatSending = useCallback(
    (id: number, sending: boolean) =>
      setChatDraft((d) => (d.id === id ? { ...d, sending } : d)),
    [setChatDraft],
  );
  const clearChatDraft = useCallback(
    (sent: number) =>
      setChatDraft((d) => (d.id === sent ? emptyChatDraft() : d)),
    [setChatDraft],
  );
  const wantsChat = !isEmbed() && mayRead && artifact.chat === true;
  const chatState = useChat(id, wantsChat ? "watch-setting" : "off");
  const chatEnabled = wantsChat && !chatIsOff(chatState.error);
  const hasCommentsPane = enabled || (mayRead && hasDocSuggestions);
  const view =
    !hasCommentsPane && chatEnabled
      ? "chat"
      : selectedView === "chat" && !chatEnabled
        ? "comments"
        : selectedView === "decisions" && !enabled
          ? "comments"
          : selectedView;
  const [openDecision, setOpenDecision] = useState<string | null>(null);
  const decisions = useMemo(() => decisionsOf(all ?? []), [all]);
  const [guestName, setGuestName] = useState("");
  const [hello, setHello] = useState(0);
  const [selected, setSelected] = useState(false);

  const mayComment = canComment(artifact, authed, readOnly);
  // #1657: an image opens in Pin mode and a pdf in Select (spec 6); the
  // reader's choice, once made, holds for this view.
  // #4375: images are always-on pin — the toggle is hidden and pin mode
  // cannot be left, so `wantPin` is ignored for images.
  const [wantPin, setWantPin] = useState<boolean | null>(null);
  const pinFormat = requestedFormat;
  const imageAlwaysPin = pinFormat === "image";
  const pins = imageAlwaysPin ? true : (wantPin ?? false);
  // #1698: a pin mode the reader turned on is theirs to keep and to leave with
  // Esc; the one an image opens in is only a default, so Esc goes on to close
  // what it was aimed at (full screen, the phone sheet).
  // #4375: for images, pin mode is always-on and not "chosen" (Esc does not
  // leave it), so the reader never sees the Select/Pin toggle.
  const pinChosen = !imageAlwaysPin && wantPin === true;
  const chosenRef = useRef(pinChosen);
  chosenRef.current = pinChosen;
  // Pin mode only where pins are offered and the viewer can comment.
  const mode: "select" | "pin" =
    pins && pinFormat !== null && mayComment ? "pin" : "select";
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // Esc leaves a pin mode the reader chose. Capture phase, and stopped: in full
  // screen the exit handler is on the document too, and must not also run.
  useEffect(() => {
    if (mode !== "pin" || !pinChosen) return;
    const k = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // The key is not ours when an IME is composing, when a text field has it
      // (the composer, the mention menu and the reply box close on Esc), or when
      // a modal sits above the viewer (#1698 review).
      if (e.isComposing) return;
      const t = e.target;
      if (
        t instanceof HTMLElement &&
        (t.isContentEditable || t.closest(MODAL_OR_FIELD) !== null)
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      setWantPin(false);
    };
    document.addEventListener("keydown", k, true);
    return () => document.removeEventListener("keydown", k, true);
  }, [mode, pinChosen]);
  // The frame's own copy of what to draw: ids and anchors only.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `hello` re-sends after the frame reloads
  useEffect(() => {
    const b = getBridge();
    if (!b) return;
    // `?.`: older test doubles of the bridge have no comment methods.
    b.setCommentsMode?.(
      enabled ? (mayComment && !suspendSelection ? mode : "view") : "off",
    );
    // A pin being composed is drawn as a ghost until it posts or is cancelled.
    let pin: Parameters<Bridge["setComments"]>[1];
    if (
      draft &&
      "pin" in draft &&
      (pinFormat === "image" || pinFormat === "pdf")
    ) {
      pin = {
        ...draft.pin,
        badge: draftBadge(
          authed ? (viewerName ?? "") : guestName.trim() || "Guest",
        ),
      };
    }
    // #1834: the quote being written about stays highlighted while the
    // composer takes the page's selection away.
    const quote: SelectionAnchor | undefined =
      (draft && "anchor" in draft ? draft.anchor : heldQuote) ?? undefined;
    if (enabled)
      b.setComments?.(
        frameThreads(
          threads,
          active,
          contentHash,
          pinFormat === "image" || pinFormat === "pdf"
            ? threadBadge(!authed || readOnly)
            : undefined,
          isAskForMe,
        ),
        pin,
        quote,
      );
  }, [
    enabled,
    mayComment,
    suspendSelection,
    mode,
    threads,
    active,
    draft,
    heldQuote,
    contentHash,
    hello,
    getBridge,
    pinFormat,
    authed,
    viewerName,
    guestName,
    readOnly,
  ]);

  // #1834: the held quote goes as soon as its thread is in the list, which is
  // what paints it from then on. The refetch usually settles BEFORE the post
  // resolves, so this has to look for the thread, not wait for a change; and a
  // list that never carries it (or normalises the quote) must not leave the
  // highlight on, so the hold also expires.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the payload and the hold
  useEffect(() => {
    if (!heldQuote) return;
    const there = (all ?? []).some(
      (t) =>
        // A thread still sending is not painted (the frame knows only real ids).
        !isSending(t.id) &&
        t.anchor.kind === "text" &&
        t.anchor.exact === heldQuote.exact &&
        t.anchor.prefix === heldQuote.prefix &&
        t.anchor.suffix === heldQuote.suffix,
    );
    if (there) {
      setHeldQuote(null);
      return;
    }
    const t = setTimeout(() => setHeldQuote(null), HELD_QUOTE_MS);
    return () => clearTimeout(t);
  }, [all, heldQuote]);

  const allRef = useRef<readonly CommentThread[]>(all ?? []);
  allRef.current = all ?? [];
  const ids = useRef(new Set<string>());
  ids.current = new Set((all ?? []).map((t) => t.id));
  const gates = useRef({
    select: createGate(5, 1000),
    positions: createGate(20, 1000),
    open: createGate(5, 1000),
    pin: createGate(5, 1000),
    away: createGate(20, 1000),
  });
  const dirty = useRef(false);
  // Typed text outlives the composer's unmount (the list closing): closing keeps such a draft.
  const typed = useRef(false);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const draftText = useRef(loadCommentDraft(id, "__new__", viewerId));
  useEffect(() => {
    if (shown) draftText.current = loadCommentDraft(id, "__new__", viewerId);
  }, [id, viewerId, shown]);
  const setDraftText = useCallback(
    (t: string) => {
      draftText.current = t;
      if (shownRef.current) saveCommentDraft(id, "__new__", t, viewerId);
    },
    [id, viewerId],
  );
  const mayRef = useRef(mayComment);
  mayRef.current = mayComment;
  const pinFormatRef = useRef(pinFormat);
  pinFormatRef.current = pinFormat;
  const draftRef = useRef<Draft>(null);
  draftRef.current = draft;
  const surface = useRef(openSurface);
  surface.current = openSurface;

  const select = useCallback(
    (tid: string | null, frame = false) => {
      setActive(tid);
      if (!tid || !frame) return;
      const anchor = threads.find((thread) => thread.id === tid)?.anchor;
      if (anchor?.kind === "text" && anchor.elementId && locateElement)
        locateElement(anchor.elementId);
      else if (anchor?.kind === "pin" && anchor.artboardId && locateArtboard)
        locateArtboard(anchor.artboardId);
      else getBridge()?.focusComment?.(tid);
    },
    [getBridge, locateArtboard, locateElement, setActive, threads],
  );
  const [revealed, setRevealed] = useState<{ id: string | null; tick: number }>(
    { id: null, tick: 0 },
  );
  const revealSeq = useRef(0);
  const revealDone = useRef(0);
  const resolvedRevealDone = useRef(0);
  const reveal = useCallback(
    (tid: string) => {
      const target = allRef.current.find((t) => t.id === tid);
      if (target?.status === "resolved") setShowResolved(true);
      setOpenDecision(null);
      setView("comments");
      select(tid, true);
      const tick = ++revealSeq.current;
      if (target) resolvedRevealDone.current = tick;
      setRevealed({ id: tid, tick });
    },
    [select, setView],
  );
  const openThread = useCallback(
    (tid: string, opts?: { returnFocusTo?: HTMLElement | null }) => {
      reveal(tid);
      surface.current(opts?.returnFocusTo);
    },
    [reveal],
  );
  // If a thread was revealed before the thread list finished loading, expand
  // resolved threads once that thread arrives (at most once per reveal tick).
  useEffect(() => {
    if (!revealed.id || revealed.tick <= resolvedRevealDone.current) return;
    const target = all?.find((t) => t.id === revealed.id);
    if (!target) return;
    resolvedRevealDone.current = revealed.tick;
    if (target.status === "resolved") setShowResolved(true);
  }, [all, revealed.id, revealed.tick]);
  const onSelect = useCallback(
    (anchor: SelectionAnchor, version?: number) => {
      // A pre-filled draft the reader must submit; page code can send this any time.
      if (!gates.current.select()) return;
      // A reader who can't comment is in the runtime's "view" mode and sends none; page code could still forge one.
      if (!mayRef.current) return;
      if (draftRef.current && (dirty.current || typed.current)) {
        // Never swap the draft under typed words: show it, so it can be sent or discarded.
        surface.current();
        return;
      }
      dirty.current = false;
      typed.current = false;
      draftText.current = "";
      if (shownRef.current) clearCommentDraft(id, "__new__", viewerId);
      setView("comments");
      setDraft({ anchor, version });
      surface.current();
    },
    [id, viewerId, setView],
  );
  const besideRef = useRef(besideOk);
  besideRef.current = besideOk;
  const onPin = useCallback(
    (pin: PinPoint, at?: { x: number; y: number }) => {
      // Page code can send this any time: only a click in pin mode counts, and
      // only for a viewer who can comment.
      if (modeRef.current !== "pin" || !mayRef.current) return;
      if (!gates.current.pin()) return;
      if (draftRef.current && (dirty.current || typed.current)) {
        // Never swap the draft under typed words: show it, so it can be sent or discarded.
        surface.current();
        return;
      }
      dirty.current = false;
      typed.current = false;
      draftText.current = "";
      if (shownRef.current) clearCommentDraft(id, "__new__", viewerId);
      setView("comments");
      setDraft({ pin });
      setPinAt(at ?? null);
      // #1698: a chosen pin mode holds for the view, so the next pin is one
      // click away; the default an image opens in falls back to Select.
      // #4375: images are always-on pin — never fall back to Select.
      if (!chosenRef.current && pinFormatRef.current !== "image")
        setWantPin(false);
      // #2019: beside the flag, the box needs no list; on a phone the sheet opens.
      if (!(at && besideRef.current)) surface.current();
    },
    [id, viewerId, setView],
  );
  // #4540: the Design canvas has its own Pin tool (not the frame's pin mode).
  const onBoardPin = useCallback(
    (pin: BoardPin) => {
      if (!mayRef.current) return;
      if (!gates.current.pin()) return;
      if (draftRef.current && (dirty.current || typed.current)) {
        // Never swap the draft under typed words: show it, so it can be sent or discarded.
        surface.current();
        return;
      }
      dirty.current = false;
      typed.current = false;
      draftText.current = "";
      if (shownRef.current) clearCommentDraft(id, "__new__", viewerId);
      setView("comments");
      setDraft({ pin });
      setPinAt(null);
      surface.current();
    },
    [id, viewerId, setView],
  );
  const selectedRef = useRef(false);
  selectedRef.current = selected;
  const dropDraft = useCallback(
    (clearFrame = true) => {
      const had = draftRef.current !== null;
      if (had && !typed.current && !dirty.current) {
        typed.current = false;
        draftText.current = "";
        if (shownRef.current) clearCommentDraft(id, "__new__", viewerId);
        setDraft(null);
      }
      // A typed draft keeps its anchor highlight (the shell paints it); only the live selection goes.
      if (clearFrame && (had || selectedRef.current)) {
        getBridge()?.clearSelection?.();
        setSelected(false);
      }
    },
    [getBridge, id, viewerId],
  );
  const onAway = useCallback(() => {
    if (gates.current.away()) {
      dropDraft(false);
    }
  }, [dropDraft]);
  // A pointer down in the shell, outside the comments surface and the offers
  // to comment, ends the selection (the frame sees its own).
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target;
      if (
        t instanceof Element &&
        t.closest(
          "[data-oa-keep-selection],[role='menu'],[role='dialog'],[role='alertdialog']",
        )
      )
        return;
      dropDraft();
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [dropDraft]);
  const onEscape = useCallback(() => {
    // Same rule as the shell's own Esc: only a chosen pin mode is left.
    if (chosenRef.current) setWantPin(false);
  }, []);
  const onSelection = useCallback((has: boolean) => {
    // Only where the reader may comment, in Select mode; page code can send this any time.
    setSelected(has && mayRef.current && modeRef.current === "select");
  }, []);
  const commentOnSelection = useCallback(() => {
    getBridge()?.commentOnSelection?.();
    setSelected(false);
    // Also open the list: page code can claim a selection, so the header
    // button must still reach comments when the frame has nothing to quote.
    surface.current();
  }, [getBridge]);
  // A mode change or a lost right drops the offer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on these
  useEffect(() => setSelected(false), [mode, mayComment, enabled]);
  const onPositions = useCallback<CommentsApi["onPositions"]>((list, ghost) => {
    // #2386: the flag moved (the page scrolled): the box beside it follows. Not
    // rate-limited with the list; it only moves a box a pin already opened.
    if (ghost)
      setPinAt((prev) =>
        prev && (prev.x !== ghost.x || prev.y !== ghost.y) ? ghost : prev,
      );
    if (!gates.current.positions()) return;
    const next = new Map<string, FramePosition>();
    // Only ids in the shell's own list count.
    for (const p of list)
      if (ids.current.has(p.id))
        next.set(p.id, { state: p.state, top: p.top, x: p.x, y: p.y });
    setPositions((prev) =>
      prev.size === next.size &&
      [...next].every(
        ([k, v]) =>
          prev.get(k)?.state === v.state &&
          prev.get(k)?.top === v.top &&
          prev.get(k)?.x === v.x &&
          prev.get(k)?.y === v.y,
      )
        ? prev
        : next,
    );
  }, []);
  // #3048: a click on a mark, an amber chip or a pin opens the comments at that
  // thread: part A of #2426 used to float an ask card beside the mark instead.
  // #3999: bump `revealed` so clicking an inline highlight or marker always
  // scrolls smoothly to the exact thread, even if it was already active.
  const onOpen = useCallback(
    (tid: string) => {
      if (!gates.current.open() || !ids.current.has(tid)) return;
      const target = allRef.current.find((t) => t.id === tid);
      if (target?.status === "resolved") setShowResolved(true);
      setOpenDecision(null);
      setView("comments");
      setActive(tid);
      const tick = ++revealSeq.current;
      if (target) resolvedRevealDone.current = tick;
      setRevealed({ id: tid, tick });
      surface.current();
    },
    [setActive, setView],
  );

  const { ordered, orphans } = useMemo(
    () => arrange(threads, positions),
    [threads, positions],
  );
  const refetch = q.refetch;
  return useMemo(
    () => ({
      enabled,
      shown,
      chatEnabled,
      chatOwner: authed && !outsider && artifact.access === "owner",
      chatCanWrite: authed && !outsider && (artifact.can?.chat ?? false),
      chatOwnerName: artifact.owner.name ?? artifact.owner.email ?? "the owner",
      chatOwnerId: artifact.owner.id,
      viewerId,
      viewerName,
      canComment: mayComment,
      canMention: authed && !readOnly && !outsider && mayComment,
      canShare: Boolean(artifact.can?.share ?? artifact.access === "owner"),
      capped: readOnly,
      guest: !authed,
      outsider,
      artifactId: id,
      version,
      pinFormat,
      contentHash,
      mode,
      pinChosen,
      imageAlwaysPin,
      setMode: (m) => setWantPin(m === "pin"),
      older,
      open: openCount,
      listedOpen: enabled
        ? older
          ? threads.filter((t) => t.status === "open").length
          : openCount
        : 0,
      loading: q.isPending && enabled,
      fetching: q.isFetching && enabled,
      error: q.error,
      refetch: () => void refetch(),
      threads,
      live,
      ordered,
      orphans,
      positions,
      active,
      select,
      reveal,
      openThread,
      revealed,
      revealDone,
      draft,
      pinBeside: besideOk && draft && "pin" in draft ? pinAt : null,
      cancelDraft: (posted = false) => {
        dirty.current = false;
        typed.current = false;
        draftText.current = "";
        if (shownRef.current) clearCommentDraft(id, "__new__", viewerId);
        if (posted && draft && "anchor" in draft) setHeldQuote(draft.anchor);
        setDraft(null);
        setDraftSeed(null);
      },
      draftSeed,
      reopenDraft: (d, lost) => {
        // A draft the reader has since started keeps its place: the failed one
        // waits behind a "Restore" line (lostPosts), text and error kept.
        if (draftRef.current) {
          putLost(lostKey.draft(id, d), { ...lost, draft: d });
          return;
        }
        setHeldQuote(null);
        setDraftSeed(lost);
        setPinAt(null);
        setDraft(d);
        surface.current();
      },
      draftText,
      setDraftText,
      setDraftDirty: (d, unmounting = false) => {
        dirty.current = d;
        if (!unmounting) typed.current = d;
      },
      showResolved,
      setShowResolved,
      view,
      setView,
      chatText,
      setChatText,
      chatDraftId,
      clearChatDraft,
      chatSending,
      markChatSending,
      decisions,
      openDecision,
      setOpenDecision,
      guestName,
      setGuestName,
      onSelect,
      onPositions,
      onOpen,
      onPin,
      onBoardPin,
      onEscape,
      hasSelection: selected,
      onSelection,
      commentOnSelection,
      dropDraft,
      onAway,
      resync: () => {
        setSelected(false);
        setHello((n) => n + 1);
      },
    }),
    [
      enabled,
      shown,
      chatEnabled,
      viewerId,
      viewerName,
      artifact.owner,
      mayComment,
      readOnly,
      authed,
      outsider,
      artifact.can?.share,
      artifact.can?.chat,
      artifact.access,
      id,
      version,
      older,
      openCount,
      q.isPending,
      q.isFetching,
      q.error,
      refetch,
      threads,
      live,
      ordered,
      orphans,
      positions,
      active,
      select,
      reveal,
      openThread,
      revealed,
      draft,
      pinAt,
      besideOk,
      draftSeed,
      showResolved,
      view,
      decisions,
      openDecision,
      guestName,
      pinFormat,
      contentHash,
      mode,
      pinChosen,
      imageAlwaysPin,
      onSelect,
      onPositions,
      onOpen,
      onPin,
      onBoardPin,
      onEscape,
      selected,
      onSelection,
      commentOnSelection,
      dropDraft,
      onAway,
      setDraftText,
      setView,
      chatText,
      setChatText,
      chatDraftId,
      clearChatDraft,
      chatSending,
      markChatSending,
    ],
  );
}
