import { suggestionKey } from "@oa/doc-schema";
import {
  AI_FRONTIER_MODELS_FLAG,
  type AiModelCreditFamily,
  type ArtifactAgent,
  COMMENT_BODY_MAX,
  COMMENT_GUEST_NAME_MAX,
  type CommentAuthor,
  type CommentReactionEmoji,
  type Comment as CommentT,
  type CommentThread,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
  HOSTED_AI_FLAG,
  hostedAiModelFamilyOf,
  MENTIONS_MAX,
  type MentionCandidate,
  type ReplyBody,
  viewerPath,
} from "@oa/shared";
import { Button, Textarea } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { Check, FileText, Mail } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { CommentCreditNotice } from "../../ai/CommentCreditNotice";
import {
  HostedAiCreditsExhaustedCard,
  HostedAiModelBadge,
  HostedAiStreamLine,
} from "../../ai/HostedAiBits";
import {
  type AiStatusFrame,
  getHostedAiModelOption,
  isCreditsExhaustedMessage,
  isHostedAiAgent,
  isHostedAiAuthor,
  modelWeightOf,
  useAssistantDefaultModel,
} from "../../api/ai";
import { ApiClientError } from "../../api/client";
import {
  commentError,
  TooManyMentions,
  useArtifactAgents,
  useCommentErrorCtx,
  useCommentNotice,
  useCreateThread,
  useDeleteComment,
  useEditComment,
  useReply,
  useSetThreadStatus,
  useThreadStatusErrors,
  useToggleReaction,
} from "../../api/comments";
import {
  mentionCreditLabel,
  personalCreditScope,
  useTurnCredits,
} from "../../api/personalCredits";
import { useBusAgents } from "../../api/queries";
import { useFlag, useMePassiveQuery } from "../../api/useFlag";
import { PrivateRequest } from "../../connectors/ConnectorWriteReview";
import { ConnectorActivity } from "../../connectors/Thread";
import { isEmbed } from "../../embed";
import { firstName } from "../../foryou/held";
import { useDocSuggestions } from "../doc/DocSuggestionsContext";
import { CommentsSkeleton } from "../Loaders";
import { CTXT, TXT } from "../ui";
import { exactDate, versionDate } from "../versionDate";
import { AuthorFace, AuthorSub, initials } from "./AuthorFace";
import { useActionRowSlot } from "./actionRow";
import {
  AskBlock,
  AskHeader,
  actor,
  asksForMe,
  atomicBackspace,
  Delivery,
  DeliveryFaces,
  type Extras,
  extrasBody,
  MentionedText,
  MentionMenu,
  matchAgents,
  mentionedKeys,
  mentionToken,
  newProblems,
  nextAskFor,
  openAsks,
  removeMention,
  settleCommentForDisplay,
  unmatchedMentions,
  unmatchedMessage,
} from "./asks";
import { ReactionPills, ReactionQuickBar } from "./CommentReactions";
import { CommentsTabs, DecisionsView } from "./Decisions";
import {
  clearCommentDraft,
  loadCommentDraft,
  saveCommentDraft,
} from "./draftStorage";
import {
  focusRow,
  holdAnchor,
  NewReplyPill,
  revealComment,
  scrollerOf,
  scrollSubmittedWithin,
  scrollWithin,
  useKeepScroll,
} from "./keepScroll";
import { LIVE_TINT_MS } from "./liveReplies";
import {
  dropLost,
  lostKey,
  putLost,
  useLostDrafts,
  useLostPost,
} from "./lostPosts";
import { MentionMirror } from "./MentionMirror";
import {
  rankMentionsWithRecency,
  recentMentionKeys,
  recordRecentMentions,
} from "./mentionRecency";
import { pinChanged, pinNumberOf } from "./model";
import { takeNoteQuote, useNoteQuote } from "./noteQuote";
import { usePageAgentChip } from "./notifyChip";
import { type NotifyRecipient, WhoIsNotified } from "./notifyMenu";
import { CommentProfile, PersonCard } from "./PersonCard";
import {
  isPersonKey,
  isRoleKey,
  mentionsWithPeople,
  peopleIds,
  personAsAgent,
  personKey,
  useMentionCandidates,
} from "./people";
import {
  type CommentLink,
  CommentTime,
  commentLink,
  useCommentMenu,
} from "./permalinks";
import {
  AttachButton,
  AttachedThumbs,
  filesOf,
  hasFiles,
  PictureNotes,
  UploadStatus,
  usePictureDrawer,
} from "./pictures/drawer";
import { CommentPictures } from "./pictures/view";
import { PICTURE_WORDS } from "./pictures/words";
import { besideWidth, placeBeside } from "./pinPlacement";
import { useReactionError } from "./ReactionCard";
import { useRoving } from "./roving";
import {
  pairSuggestionThreads,
  type RailFilter,
  SuggestionCard,
  SuggestionRailTabs,
} from "./SuggestionCards";
import { signInHref } from "./signInHref";
import {
  beginNoteFilterSubmit,
  clearSubmitScroll,
  completeNoteFilterSubmit,
  failNoteFilterSubmit,
  getSubmitScrollTarget,
  hasActiveSubmitScrollSession,
  invokeBeforeThreadSubmit,
  isSending,
  recordUserFilterChange,
  registerBeforeThreadSubmit,
  type SubmitScrollTarget,
  type ThreadSubmitHandle,
  useSubmitScrollRev,
} from "./tempId";
import { useAgentRemoval } from "./threadAgents";
import { ThreadParticipants } from "./threadParticipants";
import { type CommentsApi, type Lost, useCommentsApi } from "./useComments";
import {
  fieldCap,
  keyboardInset,
  onViewport,
  onViewportResize,
  syncViewportVar,
  trackViewportVar,
  viewBottom,
} from "./viewport";

const touch = () =>
  typeof window !== "undefined" &&
  window.matchMedia?.("(pointer: coarse)").matches === true;

/** "Click where you want to comment" on a pointer device, "Tap where you want to comment" on touch. */
export const pinHint = () =>
  touch() ? "Tap where you want to comment" : "Click where you want to comment";

/** "Esc to cancel", on a device with a keyboard only: touch has the Select button. */
function EscHint({ esc }: { esc: boolean }) {
  // #1698: only where Esc actually leaves pin mode (a mode the reader chose).
  return esc && !touch() ? <span> · Esc to cancel</span> : null;
}

/** Select and Pin tools for images and pdf pages (#1490).
 * #4375: hidden for images — they are always-on pin, no toggle. */
function Tools({ api }: { api: CommentsApi }) {
  if (!api.pinFormat || !api.canComment) return null;
  if (api.imageAlwaysPin)
    return <p className={`${TXT} ${MUTED}`}>{pinHint()}</p>;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex gap-2">
        <Button
          size="xs"
          variant={api.mode === "select" ? "default" : "outline"}
          aria-pressed={api.mode === "select"}
          onClick={() => api.setMode("select")}
        >
          Select
        </Button>
        <Button
          size="xs"
          variant={api.mode === "pin" ? "default" : "outline"}
          aria-pressed={api.mode === "pin"}
          title="Comment on a spot"
          onClick={() => api.setMode("pin")}
        >
          Pin
        </Button>
      </div>
      {api.mode === "pin" && (
        <p className={`${TXT} ${MUTED}`}>
          <span>{pinHint()}</span>
          <EscHint esc={api.pinChosen} />
        </p>
      )}
    </div>
  );
}

/** Over the page while placing a pin when the list is a sheet that closed.
 * #4375: for images (always-on pin), show the hint but no Select button. */
export function PinBar() {
  const api = useCommentsApi();
  if (api.mode !== "pin") return null;
  return (
    <div
      role="status"
      className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-card px-3 py-1 shadow-md"
    >
      <span className={`${TXT} whitespace-nowrap`}>
        <span>{pinHint()}</span>
        <EscHint esc={api.pinChosen} />
      </span>
      {!api.imageAlwaysPin && (
        <Button size="xs" variant="ghost" onClick={() => api.setMode("select")}>
          Select
        </Button>
      )}
    </div>
  );
}

const MUTED = "text-muted-foreground";
const SUBMIT_COLORS =
  "bg-[var(--oa-accent)] text-[var(--oa-accent-text)] hover:bg-[var(--oa-accent-fg)]";

/**
 * #2486: the side panel between phones and wide windows. No band, a one-line
 * new-comment box, one box around an ask, and a 720px thread column.
 */
const Compact = createContext(false);
export const CompactComments = Compact.Provider;

/**
 * #1657: in the phone sheet's short height (a pin's card), the action row
 * stays on screen instead of being cut at the bottom edge. The sheet carries
 * the named group; elsewhere these variants do nothing. The row needs its own
 * surface while it floats (content scrolls under it), and that surface is the
 * one it sits on: a thread card's, or the sheet's in the note composer.
 */
const STICKY =
  "group-data-[sheet-height=pin]/sheet:sticky group-data-[sheet-height=pin]/sheet:bottom-0 group-data-[sheet-height=pin]/sheet:z-10";
export const ACTIONS = `${STICKY} group-data-[sheet-height=pin]/sheet:bg-background`;
export const ACTIONS_PLAIN = `${STICKY} group-data-[sheet-height=pin]/sheet:bg-card`;

/** Everything below renders comment text as React text: never HTML. */

function GuestName({ api }: { api: CommentsApi }) {
  if (!api.guest) return null;
  return (
    <input
      className={`w-full rounded-md border border-input bg-background px-2 py-1 ${TXT}`}
      aria-label="Your name"
      placeholder="Your name"
      maxLength={COMMENT_GUEST_NAME_MAX}
      value={api.guestName}
      onChange={(e) => api.setGuestName(e.target.value)}
    />
  );
}

/** A guest's way to sign in, back to this page. `box` fills the composer's place. */
function SignInLink({ box = false }: { box?: boolean }) {
  return (
    <a
      className={
        box
          ? `${TXT} flex min-h-9 w-full items-center justify-center rounded-md border border-[var(--oa-border)] px-3 text-[var(--oa-accent-fg)] underline focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)]`
          : `${TXT} text-[var(--oa-accent-fg)] underline`
      }
      href={signInHref()}
      target={isEmbed() ? "_blank" : undefined}
      rel="noopener noreferrer"
    >
      {box ? "Log in to comment" : "Log in"}
    </a>
  );
}

/** What the box really does: ⌘ Enter (Ctrl Enter elsewhere) sends. */
const isCoarse = () =>
  typeof window !== "undefined" &&
  !!window.matchMedia?.("(pointer: coarse)").matches;

function SendHint({ id }: { id?: string }) {
  // A touch screen has no ⌘ or Ctrl key to press: show it for fine pointers only.
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(pointer: coarse)").matches
  )
    return null;
  const mac =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  return (
    // #3942: read by screen readers only; it must take no horizontal space
    // in the action row or the bar wraps onto a second line.
    <span id={id} data-send-hint="" className="sr-only">
      {mac ? "⌘ Enter" : "Ctrl Enter"} to send
    </span>
  );
}

/** The quoted line under a 3px amber bar, two lines at most (#2118). */
function QuoteBar({
  children,
  ...rest
}: { children: React.ReactNode } & React.HTMLAttributes<HTMLQuoteElement>) {
  return (
    <blockquote
      {...rest}
      className={`m-0 border-0 border-l-[3px] border-l-[color-mix(in_srgb,var(--oa-warning)_60%,transparent)] pl-2.5 ${TXT} ${MUTED} ${rest.className ?? ""}`}
    >
      <span className="line-clamp-2 min-w-0 break-words">{children}</span>
    </blockquote>
  );
}

/**
 * #2234: the outlined field. Two lines when empty, then it grows a line at a
 * time up to ten lines and scrolls inside its own edge: 10 x 21px of text
 * (210px) at the body font, 10 x 24px (240px) at the phone's 16px. Both caps
 * are `min` with 40% of the visible height, so the phone keyboard shrinks them.
 * The lines are `em`, so the cap follows the font the field actually renders in.
 */
export const FIELD =
  "min-h-[calc(3em_+_18px)] max-h-[min(calc(15em_+_18px),calc(var(--oa-vvh,1svh)*40))] resize-none overflow-y-auto border-input bg-card px-2.5 py-2 leading-[1.5] focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-[601px]:text-[16px] [@media(pointer:coarse)]:text-[16px]";
/** The field's own chrome: 8px of padding top and bottom, and a 1px border each. */
export const FIELD_CHROME = 18;
/** One line at the body font (14px, 1.5) and at the phone font (16px, 1.5). */
export const FIELD_LINE = 21;
export const FIELD_LINE_PHONE = 24;
/** Two lines when empty, ten before it scrolls (#2234). */
export const FIELD_MIN_LINES = 2;
export const FIELD_MAX_LINES = 10;
/** 228px: 210px of text plus the chrome. 258px on the phone font. */
export const FIELD_MAX = FIELD_MAX_LINES * FIELD_LINE + FIELD_CHROME;
export const FIELD_MAX_PHONE =
  FIELD_MAX_LINES * FIELD_LINE_PHONE + FIELD_CHROME;

/**
 * The cap the field's own CSS gives it, in px: `max-height` is written in `em`
 * at the field's line-height, so it follows whatever font the field really got
 * (16px on a coarse pointer, 14px elsewhere). Reading it from the element keeps
 * this fallback in step with that rule instead of re-deciding the font by
 * width — an iPad is coarse and wider than 767px, and guessed 228px there
 * (8.75 lines) while rendering at 16px.
 */
export function cssCap(el: HTMLElement, win = window): number {
  const own = Number.parseFloat(getComputedStyle(el).maxHeight);
  if (Number.isFinite(own) && own > 0) return own;
  // No usable max-height (an old stylesheet): fall back to the width guess.
  const phone = win.matchMedia?.("(max-width: 767px)").matches === true;
  return phone ? FIELD_MAX_PHONE : FIELD_MAX;
}

/** Fallback for browsers without `field-sizing: content`: size to the text, capped. */
export function growField(el: HTMLTextAreaElement | null) {
  if (!el) return;
  if (typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content"))
    return;
  // #2239: 40% of what is visible, so the iOS keyboard counts.
  const max = fieldCap(cssCap(el));
  // Measuring with height:auto shortens the list and clamps the scroller:
  // put its scrollTop back.
  const box = scrollerOf(el);
  const at = box?.scrollTop ?? 0;
  el.style.height = "auto";
  const edge = el.offsetHeight - el.clientHeight; // borders (and a scrollbar)
  el.style.height = `${Math.min(el.scrollHeight + edge, max)}px`;
  if (box && box.scrollTop !== at) box.scrollTop = at;
}

/**
 * Focus without scrolling the document, then make the field visible inside
 * the panel's own scroller, between the sticky header and the action row.
 */
export function focusField(el: HTMLElement | null) {
  if (!el) return;
  el.focus({ preventScroll: true });
  const adjust = () => {
    if (document.activeElement !== el) return;
    const box = scrollerOf(el);
    if (!box || !el.isConnected) return;
    const head =
      box.querySelector<HTMLElement>("[data-comments-header]")?.offsetHeight ??
      0;
    const foot =
      box.querySelector<HTMLElement>("[data-oa-action-outlet]")?.offsetHeight ??
      0;
    const b = box.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const top = b.top + head;
    // Above the action row, and above the keyboard where there is one.
    const bottom = Math.min(b.bottom - foot, viewBottom());
    if (r.top < top) box.scrollTop -= top - r.top;
    else if (r.bottom > bottom)
      box.scrollTop += Math.min(r.bottom - bottom, r.top - top);
  };
  adjust();
  // #2239: the row's height is 0 until the layout settles (the pin sheet
  // claims the outlet after focus), and the keyboard arrives later still:
  // look again as they change, for a moment.
  const box = scrollerOf(el);
  const outlet = box?.querySelector<HTMLElement>("[data-oa-action-outlet]");
  const ro =
    outlet && typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(adjust)
      : null;
  if (outlet) ro?.observe(outlet);
  const off = onViewport(adjust);
  const frame = requestAnimationFrame(adjust);
  setTimeout(() => {
    ro?.disconnect();
    off();
    // The page (or a test's jsdom) may be gone by now.
    globalThis.cancelAnimationFrame?.(frame);
  }, 1000);
}

/**
 * Bottom clearance (px) inside the mobile keyboard sheet so the focused
 * composer and its action row stay above iOS 26's ~54px floating accessory bar (#5658).
 */
export const KEYBOARD_ACCESSORY_CLEARANCE = 64;

/**
 * Center a clipped composer in the visible part of its own scroller. A tall
 * Ask can span several screens, so measure just the field and its actions.
 */
export function keepCardClear(el: HTMLElement | null) {
  if (!el || keyboardInset() === 0 || document.activeElement !== el) return;
  const box = scrollerOf(el);
  const composer = el.closest("[data-oa-composer]");
  if (!box || !composer) return;
  const head =
    box.querySelector<HTMLElement>("[data-comments-header]")?.offsetHeight ?? 0;
  const bounds = box.getBoundingClientRect();
  const top = Math.max(
    bounds.top + head,
    window.visualViewport?.offsetTop ?? 0,
  );
  const rawBottom = Math.min(bounds.bottom, viewBottom());
  const rect = composer.getBoundingClientRect();
  if (rawBottom <= top) return;
  // #5658: inside the mobile keyboard sheet, keep the active composer and its
  // action row clear of iOS 26's floating accessory pill when room allows.
  const inKeyboardSheet = Boolean(box.closest("[data-shelf-keyboard]"));
  const clearance = inKeyboardSheet
    ? Math.min(
        KEYBOARD_ACCESSORY_CLEARANCE,
        Math.max(0, rawBottom - top - rect.height),
      )
    : 0;
  const bottom = rawBottom - clearance;
  if (rect.top >= top && rect.bottom <= bottom) return;
  if (rect.height <= bottom - top) {
    box.scrollTop += rect.top - top - (bottom - top - rect.height) / 2;
    return;
  }
  // With pictures or a long error, keep the field and as many actions as fit.
  const room = el.getBoundingClientRect().top - top;
  if (room < 0) box.scrollTop += room;
  else if (rect.bottom > bottom)
    box.scrollTop += Math.min(rect.bottom - bottom, room);
}

/** #5016, #5658: the keyboard can open, pan, and silently snap back after focus without resizing the field. */
export function watchComposer(el: HTMLElement) {
  const box = scrollerOf(el);
  const composer = el.closest("[data-oa-composer]");
  if (!box || !composer) return;
  const sheet = box.closest<HTMLElement>("[data-sheet-height]");
  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      keepCardClear(el);
    });
  };
  const refreshAndSchedule = () => {
    syncViewportVar();
    schedule();
  };
  const onSelectionChange = () => {
    if (document.activeElement !== el || keyboardInset() === 0) return;
    refreshAndSchedule();
  };
  const settled = (event: TransitionEvent) => {
    if (event.target === sheet && event.propertyName === "height")
      refreshAndSchedule();
  };
  const off = onViewport(schedule);
  el.addEventListener("input", refreshAndSchedule);
  document.addEventListener("selectionchange", onSelectionChange);
  sheet?.addEventListener("transitionend", settled);
  // Opening the keyboard can cancel the half-to-full height transition.
  sheet?.addEventListener("transitioncancel", settled);
  const observer =
    typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
  observer?.observe(box);
  observer?.observe(composer);
  // A short viewport can hide the filters without resizing the scroller.
  const filters = sheet?.querySelector(".filter-pills");
  if (filters) observer?.observe(filters);
  refreshAndSchedule();
  return () => {
    off();
    el.removeEventListener("input", refreshAndSchedule);
    document.removeEventListener("selectionchange", onSelectionChange);
    sheet?.removeEventListener("transitionend", settled);
    sheet?.removeEventListener("transitioncancel", settled);
    observer?.disconnect();
    if (frame) cancelAnimationFrame(frame);
  };
}

/** A failed post's text for a composer that has closed, kept outside this component (lostPosts) until a box takes it or the reader posts again. */
function useLost(key: string) {
  const lost = useLostPost(key);
  return {
    lost: lost ?? null,
    onLost: (l: Lost) => putLost(key, l),
    clear: () => dropLost(key),
  };
}

/** "Your reply wasn't posted. Restore": a failed post whose box is not on screen. */
function LostLine({
  what,
  onRestore,
  disabled,
}: {
  what: string;
  onRestore: () => void;
  disabled?: boolean;
}) {
  return (
    <p role="alert" className={`${TXT} text-destructive`} data-lost="">
      Your {what} wasn&apos;t posted.{" "}
      <button
        type="button"
        disabled={disabled}
        className="cursor-pointer border-0 bg-transparent p-0 underline disabled:cursor-default disabled:no-underline disabled:opacity-60"
        onClick={onRestore}
      >
        Restore
      </button>
    </p>
  );
}

/** New comments that failed while another draft was open. Restore reopens one once that draft is done. */
function LostDrafts({ api }: { api: CommentsApi }) {
  const items = useLostDrafts(api.artifactId);
  if (!items.length) return null;
  return (
    <>
      {items.map(([key, l]) => (
        <LostLine
          key={key}
          what="comment"
          disabled={!!api.draft}
          onRestore={() => {
            if (!l.draft) return;
            dropLost(key);
            api.reopenDraft(l.draft, l);
          }}
        />
      ))}
    </>
  );
}

/** #3432: true when a thread has any other human participant (author or mentioned person). */
function threadHasOtherPeople(t: CommentThread): boolean {
  const isOther = (a: CommentAuthor) =>
    a.kind === "user" && !a.me && Boolean(a.id);
  return t.comments.some(
    (c) => isOther(c.author) || (c.people ?? []).some(isOther),
  );
}

// The same edit tracking that keeps the picker closed also keeps a selected
// person bound to their own token. Two unnamed invitees both read @Member.
type Dismissed = { at: number; pick?: string; person?: MentionCandidate };
type SelRange = { start: number; end: number };

function shiftDismissed(
  prev: string,
  next: string,
  nextCaret: number,
  list: Dismissed[],
  prevSel?: SelRange,
): Dismissed[] {
  if (list.length === 0 || next === "") return [];
  const delta = next.length - prev.length;
  let maxPre = Math.min(
    prev.length,
    next.length,
    Math.max(0, nextCaret - Math.max(0, delta)),
  );
  const validSel =
    prevSel !== undefined &&
    prevSel.start >= 0 &&
    prevSel.start <= prevSel.end &&
    prevSel.end <= prev.length &&
    prevSel.start <= next.length &&
    prev.length - prevSel.end <= next.length &&
    prev.slice(0, prevSel.start) === next.slice(0, prevSel.start) &&
    prev.slice(prevSel.end) ===
      next.slice(next.length - (prev.length - prevSel.end));
  if (validSel) {
    maxPre = Math.min(maxPre, prevSel.start);
  }
  let pre = 0;
  while (pre < maxPre && prev[pre] === next[pre]) pre++;
  let maxSuf = Math.min(prev.length - pre, next.length - pre);
  if (validSel) {
    maxSuf = Math.min(maxSuf, prev.length - prevSel.end);
  }
  let suf = 0;
  while (
    suf < maxSuf &&
    prev[prev.length - 1 - suf] === next[next.length - 1 - suf]
  ) {
    suf++;
  }
  const sufStart = prev.length - suf;
  const out: Dismissed[] = [];
  for (const d of list) {
    let nextAt: number;
    if (d.at >= sufStart && pre <= d.at) {
      nextAt = d.at + delta;
    } else if (d.at < pre) {
      nextAt = d.at;
    } else {
      continue;
    }
    if (
      nextAt >= 0 &&
      next[nextAt] === "@" &&
      (d.pick === undefined || next.startsWith(d.pick, nextAt))
    ) {
      out.push(nextAt === d.at ? d : { ...d, at: nextAt });
    }
  }
  return out;
}

/** A box with its buttons; `onSubmit` rejects with the failure to show. */
function CommentComposer({
  placeholder,
  mentionPlaceholder,
  label,
  submit,
  extra,
  onSubmit,
  onCancel,
  initial = "",
  restore,
  onText,
  autoFocus = false,
  focusKey = 0,
  alwaysOpen = true,
  failure,
  onDirty,
  mentionable = false,
  actions = ACTIONS,
  float = false,
  lead,
  card = false,
  flat = false,
  keepOnEsc = false,
  quote,
  instant = false,
  seed,
  onLost,
  collapse = false,
  pictures = false,
  mentionThreadId,
  notifyBase,
  pageAgentKey,
}: {
  /** #3939: the key of the page agent in `notifyBase`, hidden from the dropdown when it won't be added (a picture-only note, or an agent @mention). */
  pageAgentKey?: string;
  /** #3939: the base recipients shown in the who-is-notified dropdown (page agent, or thread followers), with their unticked keys and a toggle. */
  notifyBase?: {
    recipients: readonly NotifyRecipient[];
    excluded: ReadonlySet<string>;
    cannotRemove?: ReadonlySet<string>;
    onToggle: (key: string) => void;
  };
  /** #3432: thread id when replying in a thread with other people, so bare `@` puts them first with authoritative `canRead`. */
  mentionThreadId?: string;
  /** #2508: offer the picture button, paste and drop (members who can comment). */
  pictures?: boolean;
  /**
   * #2486: an empty box is one line (the field alone) until it is focused,
   * and goes back to one line when focus leaves it still empty.
   */
  collapse?: boolean;
  /**
   * Posting is optimistic: the box clears at once and the text comes back if
   * `onSubmit` rejects. Off for an edit, which the server may refuse.
   */
  instant?: boolean;
  /** Text (and the error that sent it back) to start with: a post that failed after this box had closed. */
  seed?: Lost | null;
  /** The post failed and this box is gone: the owner keeps the text and the error. */
  onLost?: (lost: Lost) => void;
  /** The composer as a card: quote on top, hint and button always visible (#2118). */
  card?: boolean;
  /** A card with no border of its own, inside a surface that has one (#2019). */
  flat?: boolean;
  /** Esc is swallowed here and the draft stays (the box never closes). */
  keepOnEsc?: boolean;
  /** Shown at the top of the card, under an amber bar. */
  quote?: React.ReactNode;
  /** Offer @mentions: the agent list is fetched on the composer's first focus. */
  mentionable?: boolean;
  /** The action row's own surface while it floats in the short sheet (#1657). */
  actions?: string;
  /** Let the sheet's outlet take the row while it is short (#1711). */
  float?: boolean;
  /**
   * Shown at the left of the button row (a guest's Sign in link). A function
   * is told whether an agent is @mentioned in the box (people don't count).
   */
  lead?:
    | React.ReactNode
    | ((s: {
        agentMentioned: boolean;
        /** #3610: pictures and no text: the server notifies no page agent for it. */
        picturesOnly: boolean;
      }) => React.ReactNode);
  /** Called when the box gains or loses text the reader typed. */
  onDirty?: (dirty: boolean, unmounting?: boolean) => void;
  placeholder: string;
  /** The placeholder for someone who can mention agents here. */
  mentionPlaceholder?: string;
  label: string;
  submit: string;
  extra?: React.ReactNode;
  onSubmit: (
    body: string,
    extras: Extras & Pick<ReplyBody, "notify">,
  ) => Promise<unknown>;
  onCancel?: () => void;
  initial?: string;
  /** Text kept by the owner of the draft across the box unmounting, and where to keep it. */
  restore?: string;
  onText?: (text: string) => void;
  autoFocus?: boolean;
  /**
   * #3042: bump this to move the caret into the box again (a second Reply on a
   * thread that is already open). `autoFocus` only fires on false -> true.
   */
  focusKey?: number;
  /** Collapsed to one line until focused. */
  alwaysOpen?: boolean;
  failure?: (e: unknown) => React.ReactNode;
}) {
  const api = useCommentsApi();
  const { capped, canMention, guest } = api;
  const errCtx = useCommentErrorCtx();
  // #2508: pictures. Guests, outsiders and signed-out visitors get no button.
  const pics = usePictureDrawer(api.artifactId);
  const attach =
    pictures && !guest && !api.outsider && !capped && api.canComment;
  const [dragging, setDragging] = useState(false);
  const [text, setText] = useState(seed?.text ?? restore ?? initial);
  const [open, setOpen] = useState(alwaysOpen);
  const [grown, setGrown] = useState(false);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const notifyOpenRef = useRef(false);
  const handleNotifyOpenChange = useCallback((next: boolean) => {
    notifyOpenRef.current = next;
    setNotifyOpen(next);
    if (next) setGrown(true);
  }, []);
  const [error, setError] = useState<unknown>(seed?.error ?? null);
  const mounted = useRef(true);
  // A seed is used up when a box takes it: at mount it is the starting text; a
  // later one (the post failed while this box was already on screen again)
  // goes in front of whatever is typed, never over it.
  const seeded = useRef(seed);
  // A seed that asks for it (a doc's quote, #1100): the cursor goes right
  // after its text once the box shows it.
  const [caretTo, setCaretTo] = useState<number | null>(null);
  useEffect(() => {
    if (!seed) return;
    if (seed !== seeded.current) {
      seeded.current = seed;
      // A quote ends in its own blank line: what was typed follows it.
      const join = seed.focusEnd ? "" : "\n";
      const shift = seed.text.length + join.length;
      setText((cur) => (cur.trim() ? `${seed.text}${join}${cur}` : seed.text));
      setDismissed((cur) => cur.map((d) => ({ ...d, at: d.at + shift })));
      setError(seed.error);
    }
    if (seed.focusEnd) {
      setOpen(true);
      setCaretTo(seed.text.length);
    }
    seed.clear?.();
  }, [seed]);
  useEffect(() => {
    if (caretTo === null) return;
    const el = ref.current;
    if (!el) return;
    // The panel's own scroller brings it into view (never the page).
    focusField(el);
    el.setSelectionRange(caretTo, caretTo);
    selRef.current = { start: caretTo, end: caretTo };
    setCaret(caretTo);
    setCaretTo(null);
  }, [caretTo]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [posting, setPosting] = useState(false);
  const [waitingSubmit, setWaitingSubmit] = useState(false);
  const busy = posting || waitingSubmit;
  const once = useRef(false);
  const cancelEpoch = useRef(0);
  const ref = useRef<HTMLTextAreaElement>(null);
  const selRef = useRef<SelRange>({ start: 0, end: 0 });
  const syncSel = (el: HTMLTextAreaElement) => {
    selRef.current = { start: el.selectionStart, end: el.selectionEnd };
  };
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const meQ = useMePassiveQuery();
  const isHostedInstance = meQ.data?.instance.hosted === true;
  const navigate = useNavigate();
  const canManageAiBilling =
    hostedAiOn &&
    isHostedInstance &&
    (meQ.data?.user.role === "owner" || meQ.data?.user.role === "admin");
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState<Dismissed[]>([]);
  const [activeOpt, setActiveOpt] = useState(0);
  const menuId = useId();
  const notifyMenuId = useId();
  const hintId = useId();
  const coarse = isCoarse();
  // The list is fetched lazily: first focus of a composer an owner/editor can
  // use (then kept), never on column open. A transient error is retried on the
  // next focus; a 404 (no route) stays answered.
  const [wantAgents, setWantAgents] = useState(false);
  const agentsQ = useArtifactAgents(
    api.artifactId,
    mentionable && wantAgents && api.canMention && api.canComment,
  );
  const presence = api.presence;
  const omitAgents = !api.canMention || api.outsider || guest || capped;
  const visibleAgents = useCallback(
    (list: typeof agentsQ.data) => {
      if (!presence) return list;
      if (omitAgents) return [];
      return list?.filter(
        (a) =>
          (a.linked && a.animal) ||
          a.vacant ||
          (hostedAiOn && isHostedAiAgent(a)),
      );
    },
    [presence, omitAgents, hostedAiOn],
  );
  const agents = useMemo(
    () => visibleAgents(agentsQ.data),
    [agentsQ.data, visibleAgents],
  );
  const agentsNotFound =
    agentsQ.error instanceof ApiClientError && agentsQ.error.status === 404;
  // #1711: in the short pin sheet the sheet's own outlet takes the row, so it
  // stays at the sheet's bottom for a long thread too. The outlet carries the
  // surface, the padding and the safe-area inset; the card keeps it elsewhere.
  const slot = useActionRowSlot(float && open);
  const retryAgents = () => {
    if (!wantAgents) setWantAgents(true);
    if (agentsQ.isError && !agentsQ.isFetching && !agentsNotFound)
      void agentsQ.refetch();
  };
  // #3376: people and agents share one list for any member who can comment.
  const peopleOn = mentionable && api.canMention && api.canComment;
  const mentionOk = peopleOn;
  const hasAt = /(^|\s)@/.test(text);
  // #2306: never resolve against a missing list. While it loads, Send waits;
  // after a failure, the first Send retries once and warns if it still fails.
  const checking = mentionOk && hasAt && agentsQ.isFetching && !agents;
  const [listFailed, setListFailed] = useState(false);
  useEffect(() => {
    if (agents) setListFailed(false);
  }, [agents]);
  const picked = useMemo(
    () =>
      dismissed.flatMap(({ person, at }) =>
        person ? [{ ...personAsAgent(person), pickedAt: at }] : [],
      ),
    [dismissed],
  );
  const [shareConfirm, setShareConfirm] = useState(false);
  const token =
    agents?.length || peopleOn ? mentionToken(text.slice(0, caret)) : null;
  const query = token?.query ?? null;
  const menuOff = token !== null && dismissed.some((d) => d.at === token.start);
  const { items: candidates, settled: candidatesSettled } =
    useMentionCandidates(
      api.artifactId,
      peopleOn && !menuOff ? query : null,
      peopleOn,
      mentionThreadId,
    );
  // The agents and the picked people: what the @names in the text can mean.
  const pool = useMemo(() => [...(agents ?? []), ...picked], [agents, picked]);
  const unmatched = useMemo(
    () => (mentionOk && agents ? unmatchedMentions(text, pool) : []),
    [mentionOk, agents, text, pool],
  );
  // #3479: whenever the @ picker opens or reopens in this composer, bypass the
  // 30s cache and fetch a fresh roster before offering agent rows, so a session
  // that just exited cannot reappear from stale cached data.
  const pickerWanted =
    peopleOn && query !== null && !menuOff && matchAgents(pool, query) !== null;
  const [wasPickerWanted, setWasPickerWanted] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [settledNonce, setSettledNonce] = useState(0);
  if (pickerWanted !== wasPickerWanted) {
    setWasPickerWanted(pickerWanted);
    if (pickerWanted && !agentsNotFound) {
      if (!wantAgents) setWantAgents(true);
      if (agentsQ.data !== undefined || agentsQ.isError) {
        setRefreshNonce((n) => n + 1);
      }
    }
  }
  const refetchAgentsRef = useRef(agentsQ.refetch);
  refetchAgentsRef.current = agentsQ.refetch;
  useEffect(() => {
    if (refreshNonce === 0) return;
    const n = refreshNonce;
    void refetchAgentsRef.current().finally(() => {
      if (mounted.current) setSettledNonce((s) => (s < n ? n : s));
    });
  }, [refreshNonce]);
  const waitingForFreshAgents = refreshNonce !== settledNonce;
  // #3855: agents are still loading both on the initial fetch (before data or
  // error has settled) and during a reopen refresh (`waitingForFreshAgents`).
  const agentsLoading =
    peopleOn &&
    !agentsNotFound &&
    (waitingForFreshAgents ||
      agentsQ.isFetching ||
      (!agentsQ.isSuccess && !agentsQ.isError));
  const pickerAgents =
    waitingForFreshAgents || agentsQ.isError ? [] : (agents ?? []);
  const mentionedNow = mentionedKeys(text, pool);
  const [mentionExcluded, setMentionExcluded] = useState<ReadonlySet<string>>(
    new Set(),
  );
  // An explicit mention can also be the page agent or a thread follower.
  // Its checkbox and the submitted request must use the same opt-out.
  // A fresh explicit @Assistant mention overrides a prior follower removal (#5415).
  const notifyExcluded = new Set([
    ...[...(notifyBase?.excluded ?? [])].filter(
      (k) => !(k === HOSTED_AI_AGENT_KEY && mentionedNow.includes(k)),
    ),
    ...mentionExcluded,
  ]);
  const unreadablePicked = picked.filter(
    (p) => p.canRead === false && mentionedNow.includes(p.key),
  );
  const invitedPicked = picked.filter(
    (p) =>
      p.invited && mentionedNow.includes(p.key) && !notifyExcluded.has(p.key),
  );
  const unreadableNonInvited = unreadablePicked.filter((p) => !p.invited);
  const atCap = mentionedNow.length >= MENTIONS_MAX;
  // #3939: the @mentioned people and agents, as who-is-notified recipients.
  const mentionRecipients: NotifyRecipient[] = (() => {
    const out: NotifyRecipient[] = [];
    for (const k of mentionedNow) {
      const agent = pool.find((a) => a.key === k);
      const person = picked.find((p) => p.key === k);
      if (person) {
        // #3942: an invited member who can read the page is ticked and enabled
        // ("by email, not signed in"); only `canRead === false` is untickable.
        const canTick = person.canRead !== false;
        out.push({
          key: k,
          name: `@${person.inviteAddress ?? person.name}`,
          sub: !canTick
            ? "can't see this page"
            : person.invited
              ? "by email, not signed in"
              : "mentioned",
          kind: "person",
          a: {
            kind: "user",
            name: person.personName ?? person.inviteAddress ?? person.name,
            me: !!person.me,
            ...(person.invited ? { invited: true as const } : {}),
          },
          canTick,
        });
      } else if (agent) {
        const away = agent.state === "away";
        out.push({
          key: k,
          name: agent.name,
          sub: away ? "away, gets it later" : "mentioned",
          kind: "agent",
          a: {
            kind: "agent",
            name: agent.name,
            for: agent.owner ?? undefined,
            hosted: agent.hosted,
            linked: agent.linked,
            product: agent.product,
            appKind: agent.appKind,
            animal: agent.animal,
            avatar: agent.avatar,
            me: false,
          },
          canTick: true,
          away,
        });
      }
    }
    return out;
  })();
  const baseRecipients = (notifyBase?.recipients ?? []).filter((r) => {
    if (r.key === HOSTED_AI_AGENT_KEY && mentionedNow.includes(r.key))
      return false;
    if (r.key !== pageAgentKey) return true;
    // The server adds the page agent only when there are words and no agent
    // @mention, so the dropdown omits it for a picture-only note or an agent mention.
    const picturesOnly = attach && pics.items.length > 0 && text.trim() === "";
    const agentMentionedNow = mentionedNow.some(
      (k) => !isPersonKey(k) && (k === pageAgentKey || !notifyExcluded.has(k)),
    );
    return !picturesOnly && !agentMentionedNow;
  });
  const notifyRecipients: NotifyRecipient[] = [
    ...baseRecipients,
    ...mentionRecipients.filter(
      (m) => !baseRecipients.some((b) => b.key === m.key),
    ),
  ];
  const toggleNotify = (key: string) => {
    const isEphemeralHostedMention =
      key === HOSTED_AI_AGENT_KEY && mentionedNow.includes(key);
    const isHostedPageAgent =
      key === HOSTED_AI_AGENT_KEY && key === pageAgentKey;
    if (mentionExcluded.has(key)) {
      setMentionExcluded((cur) => {
        const next = new Set(cur);
        next.delete(key);
        return next;
      });
      if (
        (!isEphemeralHostedMention || isHostedPageAgent) &&
        notifyBase?.excluded.has(key)
      )
        notifyBase.onToggle(key);
      return;
    }
    const ephemeralHosted =
      isEphemeralHostedMention ||
      (key === HOSTED_AI_AGENT_KEY && notifyBase?.cannotRemove?.has(key));
    if (isHostedPageAgent && isEphemeralHostedMention) {
      // New-thread @Assistant page agent: propagate untick to usePageAgentChip
      // so notifyPageAgent: false sticks even after deleting @Assistant (#5424).
      if (!notifyBase?.excluded.has(key)) notifyBase?.onToggle(key);
    } else if (
      !ephemeralHosted &&
      notifyBase?.recipients.some((r) => r.key === key)
    ) {
      notifyBase.onToggle(key);
      return;
    }
    setMentionExcluded((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const [recencyTick, setRecencyTick] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: recencyTick refreshes localStorage reads after a pick/submit
  const recentKeys = useMemo(
    () => recentMentionKeys(api.artifactId, api.viewerId, api.threads),
    [api.artifactId, api.viewerId, api.threads, recencyTick],
  );
  const found = (() => {
    if (query === null || menuOff) return null;
    // A finished mention ("@OA Design ") closes the list.
    if (matchAgents(pool, query) === null) return null;
    const agentMatches = matchAgents(pickerAgents, query) ?? [];
    const hostedMatches = hostedAiOn
      ? agentMatches.filter((a) => isHostedAiAgent(a))
      : [];
    const nonHostedAgentMatches = hostedAiOn
      ? agentMatches.filter((a) => !isHostedAiAgent(a))
      : agentMatches;
    const baseList = [
      ...candidates
        .filter((p) => !!p.id)
        .map(personAsAgent)
        .filter((p) => !mentionedNow.includes(p.key)),
      // v2 groups all verified agents by availability. The legacy menu
      // keeps separate Roles and Sessions sections (#3933).
      ...nonHostedAgentMatches.sort((a, b) =>
        presence
          ? Number(!!a.vacant) - Number(!!b.vacant) ||
            Number(b.online) - Number(a.online)
          : Number(isRoleKey(b.key)) - Number(isRoleKey(a.key)),
      ),
    ];
    // #3999: float top-3 recently mentioned people/agents into a leading Recent section.
    const rankedBase = presence
      ? { items: baseList, recentCount: 0 }
      : rankMentionsWithRecency(baseList, recentKeys);
    // #5213: Keep built-in @Assistant strictly at index 0 so keyboard nav and visual order match 1:1.
    const ranked =
      hostedMatches.length > 0
        ? {
            items: [...hostedMatches, ...rankedBase.items],
            recentCount: rankedBase.recentCount,
          }
        : rankedBase;
    if (ranked.items.length > 0) return ranked;
    // #3855: while agents are still loading for a typed query, keep the menu
    // open in its loading state instead of flashing "No one called …".
    if (query.trim() !== "" && agentsLoading) return ranked;
    // #3376: show "No one called '<q>' here" only once both agents and people
    // have settled with no matches.
    if (
      query.trim() !== "" &&
      !agentsLoading &&
      (!peopleOn || candidatesSettled)
    )
      return ranked;
    return null;
  })();
  const matches = found?.items ?? [];
  const frontierOn = useFlag(AI_FRONTIER_MODELS_FLAG);
  const hostedMentionVisible = hostedAiOn && matches.some(isHostedAiAgent);
  const assistantCreditsQ = useTurnCredits(
    meQ.data,
    canManageAiBilling,
    hostedMentionVisible,
  );
  const assistantDefaultModelQ = useAssistantDefaultModel(
    hostedMentionVisible && isHostedInstance && frontierOn,
  );
  const hostedRosterModel = pickerAgents.find(isHostedAiAgent)?.model;
  const planTier = meQ.data?.instance.billing?.tier ?? "free";
  const isPaidPlan =
    planTier === "solo" || planTier === "team" || planTier === "business";
  const rawAssistantFamily =
    frontierOn && isHostedInstance
      ? hostedAiModelFamilyOf(
          assistantDefaultModelQ.query.data?.model ??
            hostedRosterModel ??
            assistantDefaultModelQ.model,
        )
      : "deepseek";
  const assistantModelFamily: AiModelCreditFamily =
    !frontierOn ||
    (!isPaidPlan && getHostedAiModelOption(rawAssistantFamily).paidOnly)
      ? "deepseek"
      : rawAssistantFamily;
  const recentCount = found?.recentCount ?? 0;
  const menuOpen = matches.length > 0;
  // #3143: count the viewer's own live unnamed sessions (hidden from @) so the
  // menu footer offers "N agents not named yet · Name them".
  const busAgents = useBusAgents(canMention && Boolean(found));
  const unnamedCount = (busAgents.data?.agents ?? []).filter(
    (a) => a.state === "live" && a.unnamed === true && !a.role,
  ).length;
  // #2577: the active row is never an agent whose person turned asking off (a reset to 0 lands on the first pickable row).
  const firstOk = matches.findIndex((a) => a.askState !== "off");
  const activeIdx =
    matches[activeOpt]?.askState === "off" ? Math.max(firstOk, 0) : activeOpt;
  const pickedAt = useRef<number | null>(null);
  const dismissMention = () => {
    if (token && !menuOff) setDismissed((cur) => [...cur, { at: token.start }]);
  };
  const insertMention = (
    name: string,
    closeMenu = true,
    person?: MentionCandidate,
  ) => {
    const el = ref.current;
    const focused = el !== null && document.activeElement === el;
    const startPos = focused ? el.selectionStart : caret;
    const endPos = focused ? el.selectionEnd : caret;
    const before = text
      .slice(0, startPos)
      .replace(/@(?:[\w.+-]+@[\w.-]+|[\w .-]{0,40})$/, "");
    // #3974: always emit exactly one trailing space after the mention,
    // stripping any leading horizontal spaces from `after` while preserving newlines.
    const after = text.slice(endPos).replace(/^ +/, "");
    const nextText = `${before}@${name} ${after}`;
    setText(nextText);
    const at = before.length + name.length + 2;
    setCaret(at);
    selRef.current = { start: at, end: at };
    setDismissed((cur) => {
      const shifted = shiftDismissed(text, nextText, at, cur, {
        start: before.length,
        end: text.length - after.length,
      }).filter((d) => d.at !== before.length);
      return closeMenu
        ? [
            ...shifted,
            {
              at: before.length,
              pick: person ? `@${name}` : `@${name} `,
              person,
            },
          ]
        : shifted;
    });
    setActiveOpt(0);
    pickedAt.current = at;
  };
  const pick = (a: ArtifactAgent) => {
    if (busy) return;
    // #2577: its person turned asking off; a mention would be refused.
    if (a.askState === "off") return;
    // Over the cap nothing more is added (the note under the list says so).
    if (atCap) return;
    const person = candidates.find((p) => personKey(p) === a.key);
    if (isPersonKey(a.key) && !person) return;
    if (mentionExcluded.has(a.key)) {
      setMentionExcluded((cur) => {
        const next = new Set(cur);
        next.delete(a.key);
        return next;
      });
    }
    recordRecentMentions(api.artifactId, api.viewerId, [a.key]);
    setRecencyTick((n) => n + 1);
    insertMention(a.name, true, person);
  };
  const mentionOwner = (owner: string) => {
    if (busy) return;
    insertMention(owner, false);
  };
  // #2577 gap 2: owners whose agent will hold the mention until allowed.
  const heldOwners = useMemo(() => {
    const keys = new Set(mentionedKeys(text, pool));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const a of pool) {
      if (
        keys.has(a.key) &&
        a.owner &&
        a.askState === "held" &&
        !seen.has(a.owner)
      ) {
        seen.add(a.owner);
        out.push(a.owner);
      }
    }
    return out;
  }, [text, pool]);
  // Put the caret after the picked name in the same commit as the new text. A
  // frame later is too late: keys typed in between land before it (#1795).
  useLayoutEffect(() => {
    const at = pickedAt.current;
    if (at === null) return;
    pickedAt.current = null;
    ref.current?.focus({ preventScroll: true });
    ref.current?.setSelectionRange(at, at);
  });
  useEffect(() => {
    if (api.shown !== false && (autoFocus || focusKey > 0))
      focusField(ref.current);
  }, [api.shown, autoFocus, focusKey]);
  // Width changes (panel resize, rotation, a restored hidden draft)
  // change how many lines the text takes.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let w = el.offsetWidth;
    const ro = new ResizeObserver(() => {
      if (el.offsetWidth === w) return;
      w = el.offsetWidth;
      growField(el);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // A late font swap changes the line count without changing the width.
  useEffect(() => {
    let live = true;
    document.fonts?.ready.then(() => live && growField(ref.current));
    return () => {
      live = false;
    };
  }, []);
  // #2239: the keyboard changes the cap (40% of what is visible).
  useEffect(() => {
    const off = onViewportResize(() => growField(ref.current));
    const untrack = trackViewportVar();
    return () => {
      off();
      untrack();
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: text is what changes the height.
  useLayoutEffect(() => {
    syncViewportVar();
    growField(ref.current);
    keepCardClear(ref.current);
  }, [text]);
  useEffect(() => {
    if (grown && ref.current) return watchComposer(ref.current);
  }, [grown]);
  const body = text.trim();
  // #2508: a picture-only comment is fine unless it mentions an agent: then
  // it needs words, because a picture alone isn't a request.
  const withPictures = attach && pics.items.length > 0;
  const words = pool.reduce((t, a) => removeMention(t, a.name, pool), body);
  const needWords =
    withPictures && mentionedNow.length > 0 && words.trim() === "";
  const canSend = withPictures
    ? (body !== "" || pics.refs.length > 0) && pics.ready && !needWords
    : body !== "";
  // Words, attached pictures, or an edit in progress: a live swap must not drop them.
  const composing = body !== "" || initial !== "" || withPictures;
  // #3999: persist drafts only on actual text changes while this layer is shown
  // (never from a hidden v2 preload layer), and re-hydrate when shown flips false -> true.
  const prevTextRef = useRef(text);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  const shownRef = useRef(api.shown);
  shownRef.current = api.shown;
  const wasShownRef = useRef(api.shown);
  useEffect(() => {
    const wasShown = wasShownRef.current;
    wasShownRef.current = api.shown;
    if (wasShown === false && api.shown !== false && restore !== undefined) {
      prevTextRef.current = restore;
      setText(restore);
      const at = restore.length;
      selRef.current = { start: at, end: at };
      setCaret(at);
      if (autoFocus || focusKey > 0) {
        setCaretTo(at);
      }
    }
  }, [api.shown, restore, autoFocus, focusKey]);
  useEffect(() => {
    if (text === prevTextRef.current) return;
    prevTextRef.current = text;
    if (shownRef.current !== false) onTextRef.current?.(text);
  }, [text]);
  useEffect(() => {
    onDirty?.(body !== "");
    return () => onDirty?.(false, true);
  }, [body, onDirty]);
  const submitNow = async (sharePeople?: "commenter" | "viewer") => {
    if (!canSend || once.current) return;
    setShareConfirm(false);
    once.current = true;
    const rawAtSubmit = text;
    const epoch = cancelEpoch.current;
    let handedOff = false;
    setError(null);
    try {
      let list = agents;
      if (mentionOk && /(^|\s)@/.test(body) && !list && !listFailed) {
        if (!agentsNotFound) {
          setWaitingSubmit(true);
          if (!wantAgents) setWantAgents(true);
          list = visibleAgents(
            (await agentsQ.refetch({ cancelRefetch: false })).data,
          );
        }
        if (!mounted.current || cancelEpoch.current !== epoch) return;
        if (!list) {
          setListFailed(true);
          return;
        }
        setWaitingSubmit(false);
      }
      // Only agents whose @name is still in the text are mentioned.
      const sendPool = list === agents ? pool : [...(list ?? []), ...picked];
      // Picked offsets are relative to the untrimmed textarea.
      const keys = mentionedKeys(text, sendPool).filter(
        (k) => !notifyExcluded.has(k),
      );
      if (keys.length > MENTIONS_MAX) throw new TooManyMentions();
      if (keys.length > 0) {
        recordRecentMentions(api.artifactId, api.viewerId, keys);
        setRecencyTick((n) => n + 1);
      }
      const mentions = keys
        .filter((k) => !isPersonKey(k))
        .map((key) => ({ key }));
      // People go by id, apart from agents.
      const people = peopleIds(keys);
      const pictureRefs = withPictures ? pics.refs : [];
      if (instant) {
        // Clear now; the empty box is what stops a double submit, so the next
        // post can start while this one is on its way.
        setText((cur) => (cur === rawAtSubmit ? "" : cur));
        setDismissed([]);
        setListFailed(false);
        const submittedExclusions = mentionExcluded;
        setMentionExcluded(new Set());
        handedOff = true;
        setTimeout(() => {
          once.current = false;
        }, 0);
        const was = withPictures ? pics.take() : [];
        try {
          await onSubmit(body, {
            mentions,
            ...(hostedAiOn
              ? {
                  notify: [
                    ...mentions,
                    ...baseRecipients
                      .filter(
                        (r) =>
                          mentionOk &&
                          r.canTick &&
                          !notifyExcluded.has(r.key) &&
                          !keys.includes(r.key),
                      )
                      .map(({ key }) => ({ key })),
                  ],
                }
              : {}),
            ...(people.length ? { people } : {}),
            ...(sharePeople ? { sharePeople } : {}),
            ...(pictureRefs.length ? { pictures: pictureRefs } : {}),
          });
        } catch (e) {
          // Never lose typed text: it goes back in front of anything typed since.
          if (mounted.current) {
            setMentionExcluded(
              (cur) => new Set([...submittedExclusions, ...cur]),
            );
            setText((cur) => (cur.trim() ? `${body}\n${cur}` : body));
            const trim = rawAtSubmit.length - rawAtSubmit.trimStart().length;
            setDismissed((cur) => [
              ...dismissed.map((d) => ({ ...d, at: d.at - trim })),
              ...cur.map((d) => ({ ...d, at: d.at + body.length + 1 })),
            ]);
            if (was.length) pics.restore(was);
            setError(e);
          } else onLost?.({ text: body, error: e });
        }
        return;
      }
      setPosting(true);
      await onSubmit(body, {
        mentions,
        ...(people.length ? { people } : {}),
        ...(sharePeople ? { sharePeople } : {}),
        ...(pictureRefs.length ? { pictures: pictureRefs } : {}),
      });
      setText((cur) => (cur === rawAtSubmit ? "" : cur));
      setDismissed([]);
      // #3942: a fresh comment starts with no one unticked.
      setMentionExcluded(new Set());
      setListFailed(false);
      if (withPictures) pics.take();
      if (!alwaysOpen) setOpen(false);
    } catch (e) {
      setError(e);
    } finally {
      setWaitingSubmit(false);
      if (!handedOff) {
        once.current = false;
        setPosting(false);
      }
    }
  };
  const go = async () => {
    if (!canSend || once.current) return;
    if (api.canShare && unreadablePicked.length > 0 && !shareConfirm) {
      setShareConfirm(true);
      return;
    }
    await submitNow();
  };
  // Words, an error, a seed, or an open notify menu keep the box grown (#5650).
  const shut =
    collapse &&
    !grown &&
    !notifyOpen &&
    text === "" &&
    error == null &&
    pics.items.length === 0 &&
    pics.notes.length === 0;
  const cancel = () => {
    cancelEpoch.current++;
    setWaitingSubmit(false);
    setText(initial);
    setDismissed([]);
    setMentionExcluded(new Set());
    setError(null);
    setListFailed(false);
    setShareConfirm(false);
    if (!alwaysOpen) setOpen(false);
    onCancel?.();
  };
  const submitBtn = (
    <Button
      size="xs"
      className={`${SUBMIT_COLORS}${card ? " h-8 px-4" : ""}`}
      disabled={!canSend || busy}
      onClick={() => void go()}
    >
      {checking || waitingSubmit ? "Checking names…" : submit}
    </Button>
  );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: #2508 drop target; the picture button is the keyboard way in.
    <div
      className={
        card && !shut
          ? `flex flex-col gap-2 rounded-lg bg-card p-3${flat ? "" : " border border-input"}`
          : "flex flex-col gap-2"
      }
      onFocus={() => setGrown(true)}
      onBlur={(e) => {
        const related = e.relatedTarget;
        if (e.currentTarget.contains(related)) return;
        // The picker's links and buttons now live in a body portal.
        if (document.getElementById(menuId)?.contains(related)) return;
        // #5650: WhoIsNotified renders in a body portal, and on iOS Safari
        // tapping the trigger or a menu item can blur the field with
        // relatedTarget === null while the menu is open.
        if (notifyOpenRef.current) return;
        const notifyMenu = related?.closest("[data-notify-menu]");
        if (
          notifyMenu &&
          notifyMenu.getAttribute("data-notify-owner") === notifyMenuId
        ) {
          return;
        }
        setGrown(false);
        dismissMention();
      }}
      data-oa-composer=""
      data-oa-composing={composing ? "" : undefined}
      data-collapsed={collapse ? (shut ? "" : undefined) : undefined}
      onDragEnter={
        attach && !busy
          ? (e) => {
              if (hasFiles(e.dataTransfer)) setDragging(true);
            }
          : undefined
      }
      onDragOver={
        attach
          ? (e) => {
              if (!hasFiles(e.dataTransfer)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
              setDragging(true);
            }
          : undefined
      }
      onDragLeave={
        attach
          ? (e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                setDragging(false);
            }
          : undefined
      }
      onDrop={
        attach
          ? (e) => {
              const f = filesOf(e.dataTransfer);
              setDragging(false);
              if (!f.length) return;
              e.preventDefault();
              if (busy) return;
              setOpen(true);
              setGrown(true);
              void pics.add(f);
            }
          : undefined
      }
    >
      {quote}
      <div className="relative rounded-md bg-card">
        <Textarea
          ref={ref}
          aria-label={label}
          placeholder={
            mentionable && canMention && api.canComment && mentionPlaceholder
              ? mentionPlaceholder
              : placeholder
          }
          value={text}
          readOnly={busy}
          maxLength={COMMENT_BODY_MAX}
          rows={1}
          data-oa-field=""
          className={`${CTXT} ${FIELD} relative z-[1] bg-transparent${pool.length > 0 ? " text-transparent caret-[var(--oa-text)]" : ""}`}
          onPaste={
            attach
              ? (e) => {
                  if (busy) return;
                  const f = filesOf(e.clipboardData);
                  if (!f.length) return;
                  e.preventDefault();
                  void pics.add(f);
                }
              : undefined
          }
          onFocus={(e) => {
            syncSel(e.currentTarget);
            setOpen(true);
            retryAgents();
          }}
          onChange={(e) => {
            if (busy) return;
            const nextText = e.target.value;
            const nextCaret = e.target.selectionStart;
            const prevSel = selRef.current;
            setDismissed((cur) =>
              shiftDismissed(text, nextText, nextCaret, cur, prevSel),
            );
            setText(nextText);
            setCaret(nextCaret);
            selRef.current = {
              start: e.target.selectionStart,
              end: e.target.selectionEnd,
            };
            setShareConfirm(false);
            setActiveOpt(0);
          }}
          aria-describedby={card && !coarse && !shut ? hintId : undefined}
          aria-controls={menuOpen ? menuId : undefined}
          aria-activedescendant={
            menuOpen ? `${menuId}-${activeIdx}` : undefined
          }
          onSelect={(e) => {
            syncSel(e.currentTarget);
            setCaret(e.currentTarget.selectionStart);
          }}
          onKeyUp={(e) => syncSel(e.currentTarget)}
          onMouseUp={(e) => syncSel(e.currentTarget)}
          onKeyDown={(e) => {
            if (
              e.key === "Backspace" &&
              !busy &&
              !e.nativeEvent.isComposing &&
              !e.shiftKey &&
              !e.metaKey &&
              !e.ctrlKey &&
              !e.altKey &&
              pool.length > 0
            ) {
              const t = e.currentTarget;
              const cut = atomicBackspace(
                t.value,
                t.selectionStart,
                t.selectionEnd,
                pool,
              );
              // Select the name and let the native delete remove it: the
              // edit stays in the browser's undo stack.
              if (cut) t.setSelectionRange(cut.start, cut.end);
            }
            syncSel(e.currentTarget);
            if (menuOpen) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const n = matches.length;
                // #2577: an agent whose person turned asking off can't be picked: skip it.
                const step = e.key === "ArrowDown" ? 1 : n - 1;
                setActiveOpt(() => {
                  for (let k = 1; k <= n; k++) {
                    const j = (activeIdx + step * k) % n;
                    if (matches[j]?.askState !== "off") return j;
                  }
                  return activeIdx;
                });
                return;
              }
              if (
                (e.key === "Enter" || e.key === "Tab") &&
                !e.nativeEvent.isComposing &&
                !e.shiftKey &&
                !e.metaKey &&
                !e.ctrlKey
              ) {
                e.preventDefault();
                const a = matches[activeIdx];
                if (a) pick(a);
                return;
              }
            }
            if (found && e.key === "Escape" && !e.defaultPrevented) {
              e.preventDefault();
              e.stopPropagation();
              dismissMention();
              return;
            }
            if (
              e.key === "Enter" &&
              (e.metaKey || e.ctrlKey) &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              void go();
            }
            // An empty field lets Esc through (the phone sheet closes on it).
            if (
              e.key === "Escape" &&
              !e.defaultPrevented &&
              keepOnEsc &&
              text !== ""
            ) {
              e.stopPropagation();
              return;
            }
            if (
              e.key === "Escape" &&
              !e.defaultPrevented &&
              (onCancel || !alwaysOpen)
            ) {
              e.stopPropagation();
              cancel();
            }
          }}
        />
        {pool.length > 0 && (
          <MentionMirror
            field={ref}
            text={text}
            agents={pool}
            presence={presence}
          />
        )}
        {dragging && (
          <div
            data-drop-target=""
            className={`pointer-events-none absolute inset-0 z-[2] grid place-items-center rounded-md border-2 border-dashed border-[var(--oa-accent)] bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)] ${CTXT}`}
          >
            {PICTURE_WORDS.drop}
          </div>
        )}
      </div>
      {attach && <AttachedThumbs d={pics} disabled={busy} />}
      {attach && <PictureNotes d={pics} needWords={needWords} />}
      {!canMention &&
        !guest &&
        !capped &&
        !api.outsider &&
        initial === "" &&
        /(^|\s)@/.test(text) && (
          <p className={`${TXT} text-muted-foreground`}>
            Only the owner and editors can wake agents.
          </p>
        )}
      {found && (
        <MentionMenu
          id={menuId}
          matches={matches}
          presence={presence}
          all={pickerAgents}
          recentCount={recentCount}
          active={activeIdx}
          query={query ?? ""}
          loading={agentsLoading}
          onPick={pick}
          onMentionOwner={mentionOwner}
          unnamedCount={unnamedCount}
          anchorRef={ref}
          hostedAi={hostedAiOn}
          hosted={isHostedInstance}
          assistantHandle={
            agents?.find((a) => isHostedAiAgent(a))?.name ??
            HOSTED_AI_AGENT_NAME
          }
          personalCreditsLabel={mentionCreditLabel(assistantCreditsQ)}
          assistantCreditsRemaining={
            assistantCreditsQ.data?.totalRemainingCredits
          }
          assistantCreditWeight={modelWeightOf(
            assistantModelFamily,
            assistantCreditsQ.data?.modelCreditWeights,
          )}
          assistantModel={assistantModelFamily}
          onConfigureAssistant={() => void navigate({ to: "/settings/agents" })}
        />
      )}
      {found && atCap && (
        <p role="status" className={`${TXT} text-muted-foreground`}>
          You can mention up to {MENTIONS_MAX} agents or people in one comment.
          Remove one to add another.
        </p>
      )}
      {heldOwners.length > 0 && (
        <p
          role="status"
          data-held-hint=""
          className={`m-0 ${TXT} text-muted-foreground`}
        >
          {heldOwners
            .map((owner) => `${owner}'s agent answers once ${owner} allows it.`)
            .join(" ")}
        </p>
      )}
      {invitedPicked.length > 0 &&
        (() => {
          const readable = invitedPicked.filter((p) => p.canRead !== false);
          const unreadable = invitedPicked.filter((p) => p.canRead === false);
          const readNames = readable
            .map((p) => p.personName ?? p.name)
            .join(", ");
          const unreadNames = unreadable
            .map((p) => p.personName ?? p.name)
            .join(", ");
          return (
            <p
              role="status"
              data-invited-note=""
              className={`m-0 flex items-start gap-2 rounded-md bg-muted/60 px-2.5 py-1.5 ${TXT} text-muted-foreground`}
            >
              <Mail aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span className="flex min-w-0 flex-1 flex-col gap-1 [overflow-wrap:anywhere]">
                {readable.length > 0 && (
                  <span>
                    {readNames} {readable.length > 1 ? "haven't" : "hasn't"}{" "}
                    signed in yet. They'll get this by email and can read it
                    once they sign in.
                  </span>
                )}
                {unreadable.length > 0 && (
                  <span>
                    {unreadNames} {unreadable.length > 1 ? "haven't" : "hasn't"}{" "}
                    signed in and can't open this page.{" "}
                    {!api.canShare ? (
                      "Ask the owner to share it."
                    ) : shareConfirm ? (
                      "Share it so they get this by email."
                    ) : (
                      <>
                        <button
                          type="button"
                          className="cursor-pointer border-0 bg-transparent p-0 font-semibold text-[var(--oa-accent-fg)] underline underline-offset-2 hover:opacity-80"
                          onClick={() => setShareConfirm(true)}
                        >
                          Share it
                        </button>{" "}
                        so they get this by email.
                      </>
                    )}
                  </span>
                )}
              </span>
            </p>
          );
        })()}
      {!api.canShare && unreadableNonInvited.length > 0 && (
        <p role="status" className={`m-0 ${TXT} text-muted-foreground`}>
          {unreadableNonInvited.map((p) => p.personName ?? p.name).join(", ")}{" "}
          can't see this page. Ask the owner to share it.
        </p>
      )}
      {shareConfirm && api.canShare && unreadablePicked.length > 0 && (
        <section
          aria-label="Share before commenting"
          className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-2.5"
        >
          <p className={`m-0 font-medium ${TXT}`}>
            Share with{" "}
            {unreadablePicked.map((p) => p.personName ?? p.name).join(", ")}?
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              className="bg-[var(--oa-accent)] text-[var(--oa-accent-text)] hover:bg-[var(--oa-accent-fg)]"
              disabled={busy}
              onClick={() => void submitNow("commenter")}
            >
              Share as commenter
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void submitNow("viewer")}
            >
              Share as viewer
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => void submitNow(undefined)}
            >
              Mention without sharing
            </Button>
          </div>
        </section>
      )}
      {mentionOk &&
        (unmatched.length > 0 || (listFailed && hasAt && !agents)) && (
          <p
            role="status"
            data-unmatched-mention=""
            className={`m-0 ${TXT} text-muted-foreground`}
          >
            {unmatched.length > 0
              ? unmatchedMessage(unmatched)
              : "Couldn't check who's on this page, so @names won't notify anyone. Send again to post anyway."}
          </p>
        )}
      {error != null && (
        <p role="alert" className={`${TXT} text-destructive`}>
          {commentError(error, capped, errCtx)}
          {failure?.(error)}
        </p>
      )}
      {open &&
        !shut &&
        (() => {
          const cancelBtn = (onCancel || !alwaysOpen) && (
            <Button size="xs" variant="ghost" onClick={cancel}>
              Cancel
            </Button>
          );
          // Portaled into the sheet's outlet, the row keeps its layout and
          // drops its own surface: the outlet is the surface (#1711).
          const surface = slot ? "" : actions;
          const leadEl =
            typeof lead === "function"
              ? lead({
                  agentMentioned: mentionedNow.some((k) => !isPersonKey(k)),
                  picturesOnly:
                    text.trim() === "" && attach && pics.items.length > 0,
                })
              : lead;
          const notify = mentionOk && (
            <WhoIsNotified
              disabled={busy}
              recipients={notifyRecipients}
              excluded={notifyExcluded}
              onToggle={toggleNotify}
              onShare={api.canShare ? () => setShareConfirm(true) : undefined}
              onOpenChange={handleNotifyOpenChange}
              ownerId={notifyMenuId}
            />
          );
          // Keep the trailing actions together on the right, even when the
          // upload status or a long recipient stack wraps the bar.
          const row = (
            <div
              data-oa-actions=""
              className={`flex flex-wrap items-center gap-2 ${surface}`}
            >
              {attach && <AttachButton d={pics} disabled={busy} />}
              {notify}
              {leadEl}
              {attach && <UploadStatus d={pics} />}
              {card && !(attach && pics.uploading > 0) && (
                <SendHint id={hintId} />
              )}
              <span className="ml-auto flex items-center gap-2">
                {extra}
                {cancelBtn}
                {submitBtn}
              </span>
            </div>
          );
          return slot ? createPortal(row, slot) : row;
        })()}
    </div>
  );
}

export { initials };

/** #2247: how much wider the header must get before a step is taken back (px). */
export const GIVE_BACK = 24;

/**
 * The stage a header of `width` can go back down to. `gave[s]` is the width at
 * which stage s was needed; a stage is given back only once the header is
 * GIVE_BACK wider than that, so a drag that jitters around a boundary does
 * not flicker between two stages.
 */
export function stageFor(
  stage: number,
  gave: readonly number[],
  width: number,
) {
  let s = stage;
  while (s > 0 && width >= (gave[s] ?? 0) + GIVE_BACK) s--;
  return s;
}

/**
 * #2229: a header that is too tight for the faces gives way in order: the time
 * first (it stays in the name's tooltip), then the faces down to the summary
 * mark and its count, and only then the name truncates. While the name is cut
 * off, step once more, noting the width. #2247: it steps back down only when
 * the width has grown past that note by GIVE_BACK, however the width moves.
 */
function useTightHeader(active: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState(0);
  const [, tick] = useState(0);
  const gave = useRef<number[]>([]);
  const width = useRef(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !active || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width.current) return;
      width.current = el.clientWidth;
      // Down if there is room; either way a render re-checks the name below.
      setStage((s) => stageFor(s, gave.current, width.current));
      tick((n) => n + 1);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [active]);
  // Runs after every render: one step per cut-off name, until it fits or nothing is left to give.
  useLayoutEffect(() => {
    const el = ref.current;
    const name = el?.querySelector<HTMLElement>("[data-author-name]");
    if (
      active &&
      el &&
      name &&
      name.scrollWidth > name.clientWidth &&
      stage < 2
    ) {
      gave.current[stage + 1] = el.clientWidth;
      setStage(stage + 1);
    }
  });
  return { ref, stage: active ? stage : 0 };
}

function Who({
  a,
  at,
  edited,
  link,
  hideTime = false,
  askedBy,
}: {
  a: CommentAuthor;
  at: string;
  edited: boolean;
  link: CommentLink;
  hideTime?: boolean;
  askedBy?: string;
}) {
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const meQ = useMePassiveQuery();
  const isHostedInstance =
    meQ.data?.instance.hosted ?? a.product?.startsWith("Hosted · ") ?? false;
  const isAgent = a.kind === "agent";
  const isHostedAgent = hostedAiOn && isHostedAiAuthor(a);
  return (
    <div className="flex min-w-0 items-start gap-2">
      <PersonCard
        a={a}
        trigger={(_open, props) =>
          props["aria-haspopup"] ? (
            <button
              type="button"
              aria-label={a.name}
              aria-expanded={_open}
              {...props}
              className="inline-block cursor-pointer"
            >
              <AuthorFace a={a} hostedAi={hostedAiOn} />
            </button>
          ) : (
            <span {...props} className="inline-block">
              <AuthorFace a={a} hostedAi={hostedAiOn} />
            </span>
          )
        }
      />
      <div className="flex min-w-0 flex-col self-center">
        <p
          data-comment-byline={link ? "" : undefined}
          className={`m-0 flex min-w-0 items-baseline gap-x-1 ${CTXT} ${isHostedAgent || (hideTime && link) ? "flex-wrap" : ""}`}
        >
          <PersonCard
            a={a}
            trigger={(open, props) => (
              <button
                type="button"
                data-author-name=""
                aria-expanded={open}
                className="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left font-[inherit] font-semibold hover:underline focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)]"
                title={hideTime ? `${a.name}, ${exactDate(at)}` : a.name}
                {...props}
              >
                {a.name}
              </button>
            )}
          />
          {isHostedAgent ? (
            <HostedAiModelBadge hosted={isHostedInstance} model={a.model} />
          ) : (
            isAgent && (
              <span
                data-agent-tag=""
                className="shrink-0 rounded-full border border-primary/30 bg-primary/10 px-1.5 text-[length:var(--oa-text-xs)] text-foreground"
              >
                agent
              </span>
            )
          )}
          <CommentTime
            at={at}
            edited={edited}
            link={link}
            className={`${MUTED} shrink-0 whitespace-nowrap ${TXT} ${hideTime && !link ? "sr-only" : ""}`}
          />
        </p>
        {/* #1789/#1822: product (or "not linked") and "for <person>" on a muted line.
            #5246: omit duplicated product text when HostedAiModelBadge renders right above it. */}
        <AuthorSub
          a={a}
          askedBy={askedBy}
          hosted={isHostedAgent ? isHostedInstance : undefined}
          omitProduct={isHostedAgent}
        />
      </div>
    </div>
  );
}

const RATE_LIMIT_NOTICE =
  "That's a lot of mentions. Try again in a few minutes.";

/** #2577 gap 6: turns the server's generic hourly-limit notice into the named 10/hour line when an owner is known. */
function formatCommentNotice(notice: string, c: CommentT): string {
  if (notice !== RATE_LIMIT_NOTICE) return notice;
  const owner = (c.mentions ?? []).find((m) => m.for)?.for;
  if (!owner) {
    return "You've asked other people's agents 10 times this hour. Try again in a few minutes.";
  }
  const name = firstName(owner);
  return `You've asked ${name}'s agents 10 times this hour. Try again in a few minutes, or mention ${name}.`;
}

function CommentRow(props: Parameters<typeof CommentRowContent>[0]) {
  const { api, thread, c } = props;
  const content = <CommentRowContent {...props} />;
  if (!api.presence) return content;
  return (
    <CommentProfile.Provider
      value={{
        artifactId: api.artifactId,
        thread: thread.id,
        comment: c.id,
        audience: api.viewerId ?? "",
        restricted: api.guest || api.outsider || api.capped,
      }}
    >
      {content}
    </CommentProfile.Provider>
  );
}

function CommentRowContent({
  api,
  thread,
  c,
  root,
  firstVisibleReply,
  toggleReaction,
  reactionError,
  allProblems,
}: {
  api: CommentsApi;
  thread: CommentThread;
  c: CommentT;
  root: boolean;
  firstVisibleReply?: string;
  toggleReaction: ReturnType<typeof useToggleReaction>["mutate"];
  reactionError?: React.ReactNode;
  /** The thread's new delivery problems per comment, computed once in ThreadCard. */
  allProblems: ReturnType<typeof newProblems>;
}) {
  const nextAsk = nextAskFor(api, thread.id);
  const storedNotice = useCommentNotice(c.id);
  const notice = c.notice ?? storedNotice;
  const errCtx = useCommentErrorCtx();
  const edit = useEditComment(api.artifactId, api.guest);
  const react = (emoji: CommentReactionEmoji) =>
    toggleReaction({ thread: thread.id, comment: c.id, emoji });
  const del = useDeleteComment(api.artifactId, api.guest);
  const [requestedMode, setMode] = useState<"view" | "edit" | "delete">("view");
  // Keep can't undo a submitted deletion. Hide the prompt through the list
  // refresh, and restore it with the original row if the request fails.
  const mode =
    requestedMode === "delete" && (del.isPending || !c.can.delete)
      ? "view"
      : requestedMode;
  const [delError, setDelError] = useState<unknown>(null);
  const link = commentLink(api, thread.id, c.id);
  const menu = useCommentMenu(link);
  const canReact =
    !api.guest &&
    !api.outsider &&
    !api.capped &&
    api.canComment &&
    !isSending(c.id);
  const [overlap, setOverlap] = useState(false);
  const checkOverlap = Boolean(
    c.people?.length || c.mentions?.length || c.reactions?.length,
  );
  // An inline refusal occupies the floating bar's spot at the bottom of
  // the row. Keep the whole message readable, including “Try again”.
  const reactionsInMenu =
    canReact && (reactionError != null || (checkOverlap && overlap));
  const hasActions = link || c.can.edit || c.can.delete;
  // #2229: marks sit on people's comments, for members (#2004: not guests, nor the capped); an agent's own reply has none.
  const marks = !api.guest && !api.capped && c.author.kind !== "agent";
  const problems = allProblems.get(c.id);
  // #3939: a comment that mentions the viewer gets the yellow row.
  const mentionsMe = c.people?.some((p) => p.me);
  // #5455: suppress stale queued/gone delivery UI when the same linked agent
  // already replied later in this thread (historical threads).
  const displayComment = useMemo(
    () => settleCommentForDisplay(c, thread.comments),
    [c, thread.comments],
  );
  // The mentions (each with its delivery) and the thread agents told by a reply, together.
  const mentioned = (displayComment.mentions ?? []).filter(
    (m): m is typeof m & { delivery: NonNullable<typeof m.delivery> } =>
      !!m.delivery,
  );
  const told = displayComment.notified ?? [];
  const tight = useTightHeader(
    marks && (mentioned.length > 0 || told.length > 0),
  );
  const roving = useRoving<HTMLParagraphElement>();
  const askHead = !!c.ask && mode !== "edit";
  const commentBody =
    mode === "edit" ? (
      <CommentComposer
        label="Edit comment"
        actions={ACTIONS_PLAIN}
        placeholder="Edit comment"
        submit="Save"
        initial={c.body}
        autoFocus
        onCancel={() => setMode("view")}
        onSubmit={async (body) => {
          await edit.mutateAsync({
            thread: thread.id,
            comment: c.id,
            body,
          });
          setMode("view");
        }}
      />
    ) : c.ask ? (
      <AskBlock
        artifactId={api.artifactId}
        thread={thread}
        c={c}
        next={nextAsk ? () => api.reveal(nextAsk) : undefined}
        openCard={(id) => {
          const to = api.threads.find((x) =>
            x.comments.some((k) => k.id === id),
          );
          if (to) api.reveal(to.id);
        }}
        guest={api.guest}
        outsider={api.outsider && !api.guest}
        from={false}
        boxed={false}
        body={
          <div className="break-words" {...roving}>
            <MentionedText
              body={c.body}
              mentions={mentionsWithPeople(displayComment)}
              requestFacts={displayComment.requestFacts}
              guest={api.guest}
              marks={marks}
              createdAt={c.createdAt}
            />
          </div>
        }
      />
    ) : (
      <>
        {c.body !== "" && (
          <div className={`break-words ${CTXT}`} {...roving}>
            <MentionedText
              body={c.body}
              mentions={mentionsWithPeople(displayComment)}
              requestFacts={displayComment.requestFacts}
              guest={api.guest}
              marks={marks}
              createdAt={c.createdAt}
            />
          </div>
        )}
        <CommentPictures
          artifactId={api.artifactId}
          c={c}
          who={{ name: c.author.name, when: versionDate(c.createdAt) }}
        />
      </>
    );
  // Private proposals carry their own header. Keep the comment anchor
  // without drawing a second author line or exposing generic Ask controls.
  if (c.privateRequest || c.ask?.connectorApproval?.once)
    return (
      <li data-comment={c.id} data-comment-id={c.id}>
        {c.privateRequest ? <PrivateRequest /> : commentBody}
      </li>
    );
  return (
    <li
      className={`group/comment relative flex flex-col gap-1 transition-opacity${
        isSending(c.id) ? " opacity-60" : ""
      }${
        mentionsMe
          ? " -mx-2 rounded-md bg-[var(--oa-highlight)] px-2 py-1.5 shadow-[inset_3px_0_0_var(--oa-highlight-bar)]"
          : ""
      }`}
      data-comment={c.id}
      data-comment-id={c.id}
      data-mentions-me={mentionsMe ? "" : undefined}
      data-sending={isSending(c.id) ? "" : undefined}
      aria-busy={isSending(c.id) || undefined}
      data-live={api.live.tint.has(c.id) ? "" : undefined}
    >
      <div
        ref={tight.ref}
        data-header-stage={tight.stage}
        className="flex items-start justify-between gap-2"
      >
        {askHead ? (
          <AskHeader c={c} link={link} />
        ) : (
          <Who
            a={c.author}
            at={c.createdAt}
            edited={c.editedAt !== null}
            link={link}
            hideTime={tight.stage >= 1}
            askedBy={c.askedBy?.name}
          />
        )}
        <div className="flex shrink-0 items-center gap-1">
          {marks && (mentioned.length > 0 || told.length > 0) ? (
            <DeliveryFaces
              mentions={mentioned}
              told={told}
              requestFacts={displayComment.requestFacts}
              createdAt={c.createdAt}
              compact={tight.stage >= 2}
            />
          ) : null}
          {(hasActions || reactionsInMenu) && mode === "view" && menu.trigger}
        </div>
      </div>
      {/* #2118: the face hangs in its own column; the text lines up with the name. */}
      <div
        className={`flex flex-col gap-1 ${askHead ? "" : "pl-8"}`}
        data-comment-body=""
      >
        {menu.open && mode === "view" && hasActions && (
          <div className="flex flex-wrap gap-2">
            {menu.copy}
            {c.can.edit && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setMode("edit");
                  menu.close();
                }}
              >
                Edit
              </Button>
            )}
            {c.can.delete && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setDelError(null);
                  setMode("delete");
                  menu.close();
                }}
              >
                Delete
              </Button>
            )}
          </div>
        )}
        {canReact && mode === "view" && (
          <ReactionQuickBar
            key={c.editedAt}
            reactions={c.reactions}
            placement={
              reactionsInMenu ? (menu.open ? "actions" : "hidden") : "floating"
            }
            onOverlap={checkOverlap ? setOverlap : undefined}
            onToggle={react}
          />
        )}
        {mode === "delete" && (
          <div
            role="alertdialog"
            aria-label="Delete"
            className="flex flex-col gap-2 pb-1"
          >
            <p className={TXT}>
              {root
                ? c.author.me
                  ? "Delete this comment?"
                  : "Delete this thread? Its replies go too."
                : "Delete this reply?"}
            </p>
            {delError != null && (
              <p role="alert" className={`${TXT} text-destructive`}>
                {commentError(delError, api.capped, errCtx)}
              </p>
            )}
            <div className="flex gap-2">
              <Button
                size="xs"
                variant="destructive"
                onClick={() => {
                  setDelError(null);
                  del.mutate(
                    { thread: thread.id, comment: c.id },
                    { onError: setDelError, onSuccess: () => setMode("view") },
                  );
                }}
              >
                Delete
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  setDelError(null);
                  setMode("view");
                }}
              >
                Keep
              </Button>
            </div>
          </div>
        )}
        {!api.guest && !api.outsider && isHostedAiAuthor(c.author) ? (
          <ConnectorActivity
            artifactId={api.artifactId}
            threadId={thread.id}
            comment={c}
          >
            {commentBody}
          </ConnectorActivity>
        ) : (
          commentBody
        )}
        {!root &&
          !api.guest &&
          !api.outsider &&
          !api.capped &&
          isHostedAiAuthor(c.author) && (
            <CommentCreditNotice
              thread={thread}
              reply={c}
              viewerId={api.viewerId}
              firstVisibleReply={firstVisibleReply}
            />
          )}
        <ReactionPills
          reactions={c.reactions}
          canReact={canReact}
          viewerId={api.viewerId}
          onToggle={react}
        />
        {reactionError}
        <Delivery
          c={c}
          guest={api.guest}
          problems={api.guest ? [] : (problems ?? [])}
        />
        {notice && (
          <p role="status" className={`m-0 ${TXT} text-muted-foreground`}>
            {formatCommentNotice(notice, c)}
          </p>
        )}
        {!api.guest &&
          !api.capped &&
          c.author.kind === "agent" &&
          (c.mentions ?? []).some((m) => m.for && m.for !== c.author.for) && (
            <p
              data-agent-no-ask=""
              className={`m-0 ${TXT} text-muted-foreground`}
            >
              Agents can't ask other people's agents.
            </p>
          )}
      </div>
    </li>
  );
}

/** What the card says about where its quote went (from the frame's state). */
function Quote({ t, api }: { t: CommentThread; api: CommentsApi }) {
  const isAsk = !!t.comments[0]?.ask;
  const a = t.anchor;
  const state = api.positions.get(t.id)?.state;
  if (a.kind === "note")
    return (
      <p className={`flex items-center gap-1 ${TXT} font-medium ${MUTED}`}>
        <FileText aria-hidden="true" className="size-3.5 shrink-0" />
        Whole page
      </p>
    );
  if (a.kind === "pin" && a.artboardId) {
    // #4540: a Design artboard pin: its number matches the dot on the board.
    const n = pinNumberOf(api.threads, t.id);
    return (
      <p className={`${TXT} ${MUTED}`} data-artboard-pin={a.artboardId}>
        <strong className="font-semibold text-foreground">
          {n ? `Pin #${n}` : "Pin"}
        </strong>
        {state === "orphan" ? " · Artboard removed" : ""}
      </p>
    );
  }
  if (a.kind === "pin") {
    // Only when both hashes are known and differ (a pdf's hash covers the whole file, so the note says file).
    const changed = pinChanged(a.contentHash, api.contentHash);
    return (
      <div className="flex flex-col gap-1">
        <p className={`${TXT} font-medium ${MUTED}`}>
          {a.page ? `Page ${a.page}` : "Pinned spot"}
        </p>
        {changed && api.pinFormat && (
          <p className={`${TXT} ${MUTED}`}>
            {api.pinFormat === "image"
              ? "The image changed since this was placed."
              : "This file changed since this was placed."}
          </p>
        )}
      </div>
    );
  }
  if (a.kind === "element") return <QuoteBar>{a.label}</QuoteBar>;
  if (a.kind !== "text") return null;
  const where = a.block?.page
    ? `Page ${a.block.page}`
    : a.block?.line
      ? `Line ${a.block.line}`
      : null;
  const original =
    state === "partial" ||
    state === "collapsed" ||
    state === "block" ||
    state === "orphan";
  return (
    <div className="flex flex-col gap-1">
      {where && <p className={`${TXT} ${MUTED}`}>{where}</p>}
      {state === "partial" && (
        <p className={`${TXT} ${MUTED}`}>
          Text changed since this {isAsk ? "ask" : "comment"}
        </p>
      )}
      {state === "block" && (
        <p className={`${TXT} ${MUTED}`} data-oa-anchor-state="block">
          Anchored to updated block
        </p>
      )}
      <QuoteBar>
        {original ? "Original text: " : ""}
        {original ? `“${a.exact}”` : a.exact}
      </QuoteBar>
    </div>
  );
}

function ThreadCard({
  t,
  api,
  statusErr,
}: {
  t: CommentThread;
  api: CommentsApi;
  statusErr?: string;
}) {
  const isActive = api.active === t.id;
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const meQ = useMePassiveQuery();
  const isHostedInstance = meQ.data?.instance.hosted === true;
  const canManageAiBilling =
    hostedAiOn &&
    isHostedInstance &&
    (meQ.data?.user.role === "owner" || meQ.data?.user.role === "admin");
  const aiStatuses = useContext(HostedAiStatusesContext);
  const activeAiStatus = hostedAiOn ? aiStatuses.get(t.id) : undefined;
  const lastReply = t.comments[t.comments.length - 1];
  // An old shared-balance message is not evidence about this reader.
  const personalScope = personalCreditScope(
    meQ.data,
    useFlag("ai.member_credits"),
  );
  const threadCreditsExhausted =
    hostedAiOn &&
    !personalScope &&
    lastReply !== undefined &&
    isHostedAiAuthor(lastReply.author) &&
    isCreditsExhaustedMessage(lastReply.body);
  // #2486: the card is the ask's one box, gold while it needs this reader.
  const reply = useReply(api.artifactId, api.guest);
  const reaction = useToggleReaction(api.artifactId, api.guest);
  const reactionError = useReactionError(reaction.failed);
  const lostReply = useLost(lostKey.reply(api.artifactId, t.id));
  // #3042: opened from Reply, not from the card: the reply box takes the caret
  // and the scroll, so the card does not jump to its top and steal the focus.
  const [replyWanted, setReplyWanted] = useState(0);
  const replyDone = useRef(0);
  const replyHere = () => {
    setReplyWanted((n) => n + 1);
    api.select(t.id, true);
  };
  const el = useRef<HTMLLIElement>(null);
  const status = useSetThreadStatus(api.artifactId, api.guest, () => {
    // Keep an earlier reply expanded until its Ask has saved. Deselecting
    // sooner unmounts the card that needs to show a refusal and allow retry.
    const card = el.current;
    if (!card) return;
    // #3999: anchor the list just before hiding the resolved thread.
    if (!api.showResolved) {
      const neighbor = card.nextElementSibling ?? card.previousElementSibling;
      if (neighbor instanceof HTMLElement) holdAnchor(neighbor);
    }
    // Another thread may have been selected during the POST.
    if (card.hasAttribute("data-active")) api.select(null);
  });
  const navigate = useNavigate();
  const resolved = t.status === "resolved";
  // A thread still on its way has no id the server knows: no reply or resolve yet.
  const canAct = api.canComment && !isSending(t.id);
  const [first, ...rest] = t.comments;
  const allProblems = useMemo(() => newProblems(t.comments), [t.comments]);
  // Thread followers share the notification menu with explicit mentions.
  const rm = useAgentRemoval(t, api);
  const followers = (t.agents ?? []).filter(
    (a) =>
      !isHostedAiAgent(a) ||
      (hostedAiOn &&
        !resolved &&
        !a.muted &&
        (!a.removed || a.key === rm.gone?.key)),
  );
  const notifyBase =
    !api.guest && !api.capped
      ? {
          recipients: followers.map<NotifyRecipient>((a) => ({
            key: a.key,
            name: a.name,
            sub: "gets replies",
            kind: "agent",
            a: {
              kind: "agent",
              name: a.name,
              for: a.for,
              hosted: a.hosted,
              linked: a.linked,
              product: a.product,
              appKind: a.appKind,
              animal: a.animal,
              avatar: a.avatar,
              me: false,
            },
            canTick: true,
          })),
          excluded: new Set<string>(
            followers
              .filter((a) => a.removed === true || a.key === rm.gone?.key)
              .map((a) => a.key),
          ),
          cannotRemove: new Set<string>(
            followers
              .filter((a) => isHostedAiAgent(a) && a.canRemove === false)
              .map((a) => a.key),
          ),
          onToggle: (key: string) => {
            const a = followers.find((x) => x.key === key);
            if (!a) return;
            const removed = a.removed === true || a.key === rm.gone?.key;
            rm.run(a, !removed);
          },
        }
      : undefined;
  const expanded = isActive || rest.length === 0;
  // #2179: a folded thread keeps its first comment and its latest reply in
  // view, and nothing the reader saw folds away mid-visit: the latest reply on
  // load and every reply since stay (api.live.kept). Only replies folded at
  // load stay behind the button.
  // A fold hides two replies or more: never "Show 1 earlier reply".
  const last = rest[rest.length - 1];
  const kept = rest.filter((c) => c === last || api.live.kept.has(c.id));
  const shown = expanded || rest.length - kept.length < 2 ? rest : kept;
  const hidden = rest.length - shown.length;
  const orphan = api.positions.get(t.id)?.state === "orphan";
  const revealTick = api.revealed.tick;
  const revealedHere = api.revealed.id === t.id;
  // #3999: only smooth-scroll when jumping inside an already-mounted list;
  // when a panel or sheet is just opening on mount, position immediately so
  // it lands on the target card with no mid-scroll shift.
  const initialRevealTick = useRef(revealTick);
  // A tab switch can remount a selected card. Only a new link should reclaim
  // focus, including when the same timestamp is clicked a second time.
  const consumedBeforeSelection = useRef(api.revealDone.current);
  // Runs on mount too, so a column that is just opening still scrolls and focuses.
  // biome-ignore lint/correctness/useExhaustiveDependencies: revealTick re-fires it for an already-active card; replyWanted is its own trigger.
  useEffect(() => {
    // Consumed by tick: a later reveal must still scroll normally, and a
    // second Reply on the same open thread counts again (#3042 review).
    const fromReply = replyWanted > replyDone.current;
    replyDone.current = replyWanted;
    if (!isActive || fromReply)
      consumedBeforeSelection.current = api.revealDone.current;
    if (!isActive) return;
    const inPinSheet = Boolean(
      el.current?.closest('[data-sheet-height="pin"]'),
    );
    const smooth =
      !inPinSheet && revealedHere && revealTick > initialRevealTick.current;
    if (
      revealedHere &&
      el.current &&
      api.revealed.commentId &&
      revealTick > consumedBeforeSelection.current
    ) {
      const clear = revealComment(el.current, api.revealed.commentId, smooth);
      if (clear) {
        api.revealDone.current = revealTick;
        return clear;
      }
    }
    if (!fromReply && el.current) scrollWithin(el.current, "nearest", smooth);
    // #1783: in the short pin sheet a thread with 2+ replies shows its last
    // reply just above the floating action row, not the card's top.
    const card = el.current;
    const last =
      t.comments.length > 2 ? t.comments[t.comments.length - 1] : null;
    let frame = 0;
    let watch: ResizeObserver | undefined;
    // Only where the sheet owns a floating row (its outlet exists): the wide
    // overlay at pin height has none and does not scroll.
    const outlet = card
      ?.closest('[data-sheet-height="pin"]')
      ?.querySelector<HTMLElement>("[data-oa-action-outlet]");
    if (!fromReply && card && last && outlet) {
      const go = () => {
        // Hidden (not claimed yet) or gone (the sheet grew for typing): wait
        // for a real measure, never scroll on 0.
        if (!outlet.isConnected || outlet.offsetHeight === 0) return;
        const reply = card.querySelector<HTMLElement>(
          `[data-comment="${last.id}"]`,
        );
        if (!reply) return;
        // The row's own height, which already includes the safe-area inset.
        // The composer claims the outlet after this effect, so the height
        // changes from 0 once it shows: the observer re-measures and scrolls.
        reply.style.scrollMarginBottom = `${outlet.offsetHeight}px`;
        // One measure is enough: later size changes (typing) don't re-scroll.
        watch?.disconnect();
        scrollWithin(reply, "end", true);
      };
      frame = requestAnimationFrame(go);
      if (typeof ResizeObserver !== "undefined") {
        watch = new ResizeObserver(go);
        watch.observe(outlet);
      }
    }
    if (!fromReply && revealedHere && revealTick > api.revealDone.current) {
      api.revealDone.current = revealTick;
      el.current?.focus({ preventScroll: true });
    }
    return () => {
      cancelAnimationFrame(frame);
      watch?.disconnect();
    };
  }, [isActive, revealTick, replyWanted]);
  // Reveal the error and retry together in the phone sheet. A refused pick
  // restores the Ask's options, while a failed PATCH can remount the thread
  // and reset the sheet's scroll. Align the containing box so fractional
  // scroll offsets leave the last line of the alert fully visible.
  useEffect(() => {
    const card = el.current;
    if (
      (!statusErr && !status.isError) ||
      !card?.closest("[data-sheet-height]")
    )
      return;
    const target = statusErr
      ? card
      : card
          .querySelector('[data-ask] [role="alert"]')
          ?.closest<HTMLElement>("[data-ask]");
    if (!target) return;
    const box = scrollerOf(target);
    if (
      box &&
      target.getBoundingClientRect().bottom > box.getBoundingClientRect().bottom
    )
      scrollWithin(target, "end");
  }, [statusErr, status.isError]);
  // #2179: "Show N earlier replies" moves focus to the first reply it
  // revealed (after the effect above, which may focus the card).
  const [revealFirst, setRevealFirst] = useState<string | null>(null);
  useEffect(() => {
    if (!revealFirst || !expanded) return;
    const r = el.current?.querySelector<HTMLElement>(
      `[data-comment="${CSS.escape(revealFirst)}"]`,
    );
    setRevealFirst(null);
    if (r) focusRow(r);
  }, [revealFirst, expanded]);
  // Leaving the thread clears the one-shot reply request.
  useEffect(() => {
    if (!isActive) setReplyWanted(0);
  }, [isActive]);
  if (!first) return null;
  const anchorLabel =
    t.anchor.kind === "text"
      ? t.anchor.exact
      : t.anchor.kind === "element"
        ? t.anchor.label
        : "comment";
  const toggle = () =>
    status.mutate({ thread: t.id, status: resolved ? "open" : "resolved" });
  // Keep the same trailing pair when an Ask activates the reply composer.
  const resolve = !api.outsider && (
    <Button
      size="xs"
      variant="outline"
      disabled={status.isPending}
      onClick={toggle}
    >
      {resolved ? "Reopen" : "Resolve"}
    </Button>
  );
  return (
    <li
      ref={el}
      data-thread={t.id}
      data-active={isActive ? "" : undefined}
      tabIndex={-1}
      className={`rounded-lg border focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] border-border bg-card p-3 data-[active]:border-ring data-[active]:ring-1 data-[active]:ring-ring has-[[data-needs-you]]:border-[var(--oa-warning)] data-[active]:has-[[data-needs-you]]:border-[var(--oa-warning)]`}
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-start gap-2">
          <button
            type="button"
            className="min-w-0 flex-1 cursor-pointer border-0 bg-transparent p-0 text-left"
            aria-label={
              t.anchor.kind === "pin"
                ? "Show pin in page"
                : `Show in page: ${anchorLabel}`
            }
            aria-pressed={isActive}
            onClick={() => api.select(t.id, true)}
          >
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <Quote t={t} api={api} />
              </div>
            </div>
          </button>
          <ThreadParticipants t={t} api={api} />
        </div>
        {orphan && (
          <p className={`${TXT} ${MUTED}`}>
            Made on version {t.version}.{" "}
            <a
              href={viewerPath(api.artifactId, t.version)}
              onClick={(e) => {
                e.preventDefault();
                void navigate({
                  to: viewerPath(api.artifactId, t.version) as string,
                });
              }}
            >
              See version {t.version}
            </a>
          </p>
        )}
        {resolved && (
          <p
            data-resolved-line=""
            className={`flex items-center gap-1 ${TXT} text-green-700 dark:text-green-400`}
          >
            <Check aria-hidden="true" className="size-3.5 shrink-0" />
            Resolved by{" "}
            {t.resolvedBy ? actor(t.resolvedBy, t.resolvedBy.name) : "someone"}
            {t.resolvedAt ? ` · ${versionDate(t.resolvedAt)}` : ""}
          </p>
        )}
        {/* The fold button sits between two lists, not inside one. */}
        <div className="flex flex-col gap-3">
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            <CommentRow
              api={api}
              thread={t}
              c={first}
              toggleReaction={reaction.mutate}
              reactionError={reactionError(first.id)}
              allProblems={allProblems}
              root
            />
          </ul>
          {hidden > 0 && (
            <Button
              size="xs"
              variant="ghost"
              data-earlier=""
              className="-my-1.5 ml-8 h-auto min-h-6 self-start px-0 py-1.5 max-sm:-my-2.5 max-sm:min-h-8 max-sm:py-2.5"
              onClick={() => {
                // The thread keeps its top: the revealed replies open below
                // it, not above the reader.
                holdAnchor(el.current);
                setRevealFirst(rest[0]?.id ?? null);
                api.select(t.id, true);
              }}
            >
              {`Show ${hidden} earlier replies`}
            </Button>
          )}
          {shown.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-3 p-0">
              {shown.map((c) => (
                <CommentRow
                  key={c.id}
                  api={api}
                  thread={t}
                  c={c}
                  toggleReaction={reaction.mutate}
                  reactionError={reactionError(c.id)}
                  allProblems={allProblems}
                  root={false}
                  firstVisibleReply={shown[0]?.id}
                />
              ))}
            </ul>
          )}
          {hostedAiOn && activeAiStatus?.active && (
            <div className="ml-8" data-thread-ai-status="">
              <HostedAiStreamLine label={activeAiStatus.label} />
            </div>
          )}
          {threadCreditsExhausted && (
            <div className="ml-8" data-thread-ai-exhausted="">
              <HostedAiCreditsExhaustedCard
                hosted={isHostedInstance}
                compact
                planTier={meQ.data?.instance.billing?.tier ?? "solo"}
                canTopUp={canManageAiBilling}
                canUpgrade={canManageAiBilling}
              />
            </div>
          )}
        </div>
        {reactionError()}
        {statusErr != null && (
          <p role="alert" className={`${TXT} text-destructive`}>
            {statusErr}
          </p>
        )}
        {/* A post that failed after its box closed, with no box on screen to take it back. */}
        {canAct && lostReply.lost && !isActive && (
          <LostLine what="reply" onRestore={replyHere} />
        )}
        {canAct && isActive ? (
          <>
            {api.guest && <GuestName api={api} />}
            <CommentComposer
              label="Reply"
              focusKey={replyWanted}
              actions={ACTIONS_PLAIN}
              placeholder="Reply"
              mentionPlaceholder="Reply. Type @ to mention an agent or a person."
              submit="Reply"
              mentionable
              mentionThreadId={threadHasOtherPeople(t) ? t.id : undefined}
              notifyBase={notifyBase}
              pictures
              float
              instant
              seed={lostReply.lost}
              onLost={lostReply.onLost}
              restore={loadCommentDraft(api.artifactId, t.id, api.viewerId)}
              onText={(text) => {
                if (api.shown !== false)
                  saveCommentDraft(api.artifactId, t.id, text, api.viewerId);
              }}
              onSubmit={(body, x) => {
                lostReply.clear();
                clearCommentDraft(api.artifactId, t.id, api.viewerId);
                return reply.mutateAsync({
                  thread: t.id,
                  body,
                  ...extrasBody(x),
                  notify: x.notify,
                  ...(api.guest ? { guestName: api.guestName.trim() } : {}),
                });
              }}
              extra={resolve}
            />
          </>
        ) : (
          canAct && (
            <div data-reply-actions="" className="flex justify-end gap-2">
              {resolve}
              {/* Preserve the outline trigger's hit area and the gap to Resolve. */}
              <Button
                size="xs"
                className={`${SUBMIT_COLORS} border border-transparent`}
                onClick={replyHere}
              >
                Reply
              </Button>
            </div>
          )
        )}
      </div>
    </li>
  );
}

/**
 * #2019: on a wide screen the box for a new pin opens right beside its flag,
 * where the reader clicked, over the page. It is the same box the list shows
 * (the list leaves it out while this is up). `frame` places it: the click is in
 * the frame's viewport pixels.
 */
export function PinBeside({ frame }: { frame: HTMLElement | null }) {
  const api = useCommentsApi();
  const at = api.pinBeside;
  const ref = useRef<HTMLElement>(null);
  const [h, setH] = useState(200);
  // The box grows as the reader types: keep it in view at its real height.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the box mounts when a pin is placed (`at`)
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => el.offsetHeight && setH(el.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [at]);
  if (!at || !frame || !api.draft || !api.canComment) return null;
  const w = besideWidth(frame.clientWidth);
  const { left, top } = placeBeside(
    at,
    { w: frame.clientWidth, h: frame.clientHeight },
    { w, h },
  );
  return (
    <section
      ref={ref}
      aria-label="New comment"
      data-oa-keep-selection=""
      data-pin-beside=""
      style={{
        left: frame.offsetLeft + left,
        top: frame.offsetTop + top,
        width: w,
      }}
      className="absolute z-20 max-h-[calc(100%-16px)] overflow-y-auto rounded-xl border border-border bg-card shadow-xl"
    >
      <NewThread
        flat
        key={JSON.stringify("pin" in api.draft ? api.draft.pin : null)}
        api={api}
      />
    </section>
  );
}

type NoteSubmitHandle = ThreadSubmitHandle;

function NewThread({
  api,
  flat = false,
  onNoteSubmit,
}: {
  api: CommentsApi;
  flat?: boolean;
  onNoteSubmit?: (anchorEl: HTMLElement | null) => NoteSubmitHandle;
}) {
  const create = useCreateThread(api.artifactId, api.guest);
  // #2610: the page's agent this thread will notify, removable.
  const notify = usePageAgentChip(api);
  const wrap = useRef<HTMLDivElement>(null);
  const last = useRef("");
  const lastDraft = useRef<NonNullable<typeof api.draft> | null>(null);
  const draft = api.draft;
  if (!draft) return null;
  const draftVersion =
    ("anchor" in draft ? draft.version : undefined) ?? api.version;
  const guest = api.guest ? { guestName: api.guestName.trim() } : {};
  return (
    <div ref={wrap} className="flex flex-col gap-2" data-oa-composing="">
      {(api.older || draftVersion !== api.version) && (
        <p className={`${TXT} ${MUTED}`}>
          You're commenting on version {draftVersion}.
        </p>
      )}
      <GuestName api={api} />
      <CommentComposer
        label="Add a comment"
        placeholder="Add a comment"
        mentionPlaceholder="Add a comment. Type @ to mention an agent or a person."
        submit="Comment"
        autoFocus
        card
        flat={flat}
        actions={ACTIONS_PLAIN}
        pictures
        quote={
          "pin" in draft ? (
            <p className={`${TXT} font-medium ${MUTED}`}>New comment</p>
          ) : (
            <QuoteBar>{draft.anchor.exact}</QuoteBar>
          )
        }
        // The server adds the page agent only when no other agent is named.
        lead={api.guest ? <SignInLink /> : undefined}
        notifyBase={notify.base}
        pageAgentKey={notify.pageAgentKey}
        mentionable
        instant
        seed={api.draftSeed}
        // The box closed with the post and the post failed: open it again with the text and the error.
        onLost={(l) =>
          lastDraft.current && api.reopenDraft(lastDraft.current, l)
        }
        onDirty={api.setDraftDirty}
        restore={api.draftText.current}
        onText={api.setDraftText}
        onCancel={api.cancelDraft}
        onSubmit={(body, x) => {
          last.current = body;
          lastDraft.current = draft;
          const fromPinBeside = api.pinBeside !== null;
          const submit = onNoteSubmit
            ? onNoteSubmit(wrap.current)
            : invokeBeforeThreadSubmit(api.artifactId, wrap.current);
          const done = create
            .mutateAsync({
              anchor:
                "pin" in draft
                  ? { kind: "pin", ...draft.pin, version: api.version }
                  : { ...draft.anchor, kind: "text", version: draftVersion },
              body,
              ...extrasBody(x),
              ...guest,
              ...notify.bodyFor(x),
              pageAgent: notify.pendingFor(body, x),
              contentHash: api.contentHash,
            })
            .then(
              (t) => {
                submit?.onSuccess();
                return t;
              },
              (err) => {
                submit?.rollback();
                throw err;
              },
            );
          // #6058: when submitted from PinBeside while the Comments surface is
          // closed, open the surface so CommentsBody mounts and scrolls the new
          // pin card into view.
          if (fromPinBeside) api.openSurface?.();
          // The thread shows at once, so the draft closes now. Keep the quote
          // painted until the list carries the thread (#1834), so the draft
          // highlight becomes the thread's, no gap.
          api.cancelDraft(true);
          return done;
        }}
        failure={(e) =>
          e instanceof ApiClientError && e.code === "anchor_not_in_version" ? (
            <>
              {" "}
              <button
                type="button"
                className="cursor-pointer border-0 bg-transparent p-0 underline"
                onClick={() => {
                  const fromPinBeside = api.pinBeside !== null;
                  const submit = onNoteSubmit
                    ? onNoteSubmit(wrap.current)
                    : invokeBeforeThreadSubmit(api.artifactId, wrap.current);
                  if (fromPinBeside) api.openSurface?.();
                  void create
                    .mutateAsync({
                      anchor: { kind: "note" },
                      body: last.current || api.draftSeed?.text || "",
                      ...guest,
                      ...notify.bodyFor(),
                      pageAgent: notify.pendingFor(
                        last.current || api.draftSeed?.text || "",
                      ),
                    })
                    .then(
                      (t) => {
                        api.cancelDraft(true);
                        // #3032 / #5281: reveal only if no newer note was submitted
                        // and the user did not manually switch filters while pending.
                        if (
                          "comments" in t &&
                          (submit ? submit.onSuccess() : true)
                        ) {
                          api.reveal(t.id);
                        }
                      },
                      () => {
                        submit?.rollback();
                      },
                    );
                }}
              >
                Add as a page note
              </button>
            </>
          ) : null
        }
      />
    </div>
  );
}

function NoteComposer({
  api,
  flat,
  onNoteSubmit,
}: {
  api: CommentsApi;
  flat: boolean;
  onNoteSubmit: (anchorEl: HTMLElement | null) => NoteSubmitHandle;
}) {
  const create = useCreateThread(api.artifactId, api.guest);
  const lost = useLost(lostKey.note(api.artifactId));
  // #1100: a doc's "Comment" on a selection hands its quote here.
  const quote = useNoteQuote(api.artifactId);
  const quoteSeed = useMemo<Lost | null>(
    () =>
      quote
        ? {
            text: quote.text,
            error: null,
            focusEnd: true,
            clear: () => takeNoteQuote(api.artifactId, quote),
          }
        : null,
    [quote, api.artifactId],
  );
  const compact = useContext(Compact);
  const wrap = useRef<HTMLDivElement>(null);
  // #2610: the page's agent this thread will notify, removable.
  const notify = usePageAgentChip(api);
  return (
    <div ref={wrap} className="flex flex-col gap-2">
      {api.guest && <GuestName api={api} />}
      <CommentComposer
        label="Comment on the whole page"
        placeholder={flat ? "Write a comment…" : "Comment on the whole page"}
        mentionPlaceholder="Add a comment. Type @ to mention an agent or a person."
        submit="Comment"
        card={!flat}
        keepOnEsc
        pictures
        actions={ACTIONS_PLAIN}
        // The server adds the page agent only when no other agent is named.
        lead={api.guest ? <SignInLink /> : undefined}
        notifyBase={notify.base}
        pageAgentKey={notify.pageAgentKey}
        mentionable
        instant={!flat}
        collapse={compact}
        seed={quoteSeed ?? lost.lost}
        onLost={lost.onLost}
        restore={loadCommentDraft(api.artifactId, null, api.viewerId)}
        onText={(text) => {
          if (api.shown !== false)
            saveCommentDraft(api.artifactId, null, text, api.viewerId);
        }}
        onSubmit={(body, x) => {
          lost.clear();
          // The shelf shows the optimistic thread but keeps the whole draft
          // together until success, including uploaded pictures and opt-outs.
          const reset = () => {
            clearCommentDraft(api.artifactId, null, api.viewerId);
            notify.reset();
          };
          const optOut = notify.bodyFor(x);
          const pageAgent = notify.pendingFor(body, x);
          if (!flat) reset();
          // #5281: switch hiding filters to All and reset scroll before
          // inserting the optimistic note so it renders immediately in view
          // right below the composer.
          const submit = onNoteSubmit(wrap.current);

          return create
            .mutateAsync({
              anchor: { kind: "note" },
              body,
              ...extrasBody(x),
              ...(api.guest ? { guestName: api.guestName.trim() } : {}),
              ...optOut,
              pageAgent,
            })
            .then(
              (t) => {
                if (flat) reset();
                if ("comments" in t && submit.onSuccess()) api.reveal(t.id);
                return t;
              },
              (err) => {
                submit.rollback();
                throw err;
              },
            );
        }}
      />
    </div>
  );
}

/** Amber "N asks for you" button: steps to the next unanswered ask. */
function AsksForYou({
  count,
  onClick,
}: {
  count: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-asks-for-you
      className="cursor-pointer rounded-sm border-0 bg-[var(--oa-warning-soft)] px-2 py-0.5 font-semibold text-[var(--oa-warning)] shadow-[inset_0_0_0_1px_var(--oa-warning)] focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)]"
    >
      {count} ask{count === 1 ? "" : "s"} for you
    </button>
  );
}

/** #5213: live `ai_status` frames keyed by threadId, provided by Shell when `agents.hosted_ai` is on. */
export const HostedAiStatusesContext = createContext<
  ReadonlyMap<string, AiStatusFrame>
>(new Map());

/** The list, header and composers: one body for the column, panel tab and sheet. */
export function CommentsBody({
  asksOnly = false,
  setAsksOnly,
  flat = false,
  textFormat = true,
  /** Grow to fill the surface. Off in the phone sheet's short height, where the
      action row's outlet follows the list as a sibling (#1711). */
  grow = true,
  /** The phone sheet's short height, kept for reading one pinned card (#1783). */
  short = false,
  /** The "Comments" heading with the open count; the phone sheet has its own row. */
  heading: headingProp = true,
  /** Reports the exact comment threads currently displayed in the rail. */
  onDisplayedThreads,
}: {
  asksOnly?: boolean;
  setAsksOnly?: (value: boolean) => void;
  flat?: boolean;
  heading?: boolean;
  textFormat?: boolean;
  grow?: boolean;
  short?: boolean;
  onDisplayedThreads?: (threads: readonly CommentThread[]) => void;
}) {
  const api = useCommentsApi();
  const docSuggestions = useDocSuggestions();
  const statusErrors = useThreadStatusErrors(api.artifactId, api.capped);
  const renderThread = (t: CommentThread) => (
    <ThreadCard key={t.id} t={t} api={api} statusErr={statusErrors.get(t.id)} />
  );
  const [railFilter, setRailFilter] = useState<RailFilter>("all");
  // #2486: in the compact panel the tab carries the count (CompactComments).
  const compact = useContext(Compact);
  const heading = headingProp && !compact;
  const suggestions = docSuggestions?.suggestions ?? [];
  const resolvedSuggestions = docSuggestions?.resolvedSuggestions ?? [];
  // Pair threads per (suggestionId, authorId) card cleanly without letting a
  // resolved session card or a different author's colliding suggestionId steal
  // or resolve another author's discussion (#4142).
  const { pairedThreadsByCardKey, pairedThreadIds } = useMemo(() => {
    if (!docSuggestions) {
      return {
        pairedThreadsByCardKey: new Map<string, CommentThread[]>(),
        pairedThreadIds: new Set<string>(),
      };
    }
    return pairSuggestionThreads(api.threads, suggestions, resolvedSuggestions);
  }, [api.threads, docSuggestions, suggestions, resolvedSuggestions]);
  // Standalone comments exclude only threads actually paired onto a suggestion card.
  const isStandalone = (t: CommentThread) => !pairedThreadIds.has(t.id);
  const forMe = useMemo(
    () => asksForMe([...api.ordered, ...api.orphans]),
    [api.ordered, api.orphans],
  );
  const askIds = useMemo(
    () =>
      new Set(
        openAsks(
          [...api.ordered, ...api.orphans].filter(
            (t) => !pairedThreadIds.has(t.id),
          ),
        ),
      ),
    [api.ordered, api.orphans, pairedThreadIds],
  );
  const filter =
    flat && api.showResolved ? "resolved" : asksOnly ? "asks" : "all";
  const lastRailRevealTick = useRef(api.revealed.tick);
  useEffect(() => {
    if (api.revealed.tick === lastRailRevealTick.current) return;
    if (!api.revealed.id) {
      lastRailRevealTick.current = api.revealed.tick;
      return;
    }
    if (!api.threads.some((t) => t.id === api.revealed.id)) return;
    lastRailRevealTick.current = api.revealed.tick;
    if (flat) {
      const target = api.threads.find((t) => t.id === api.revealed.id);
      if (!askIds.has(api.revealed.id)) setAsksOnly?.(false);
      api.setShowResolved(target?.status === "resolved");
    }
    const isPaired = pairedThreadIds.has(api.revealed.id);
    if (
      (railFilter === "suggestions" && !isPaired) ||
      (railFilter === "comments" && isPaired)
    ) {
      setRailFilter("all");
    }
  }, [
    flat,
    setAsksOnly,
    askIds,
    api.setShowResolved,
    api.revealed.id,
    api.revealed.tick,
    api.threads,
    pairedThreadIds,
    railFilter,
  ]);
  const showSuggestions =
    docSuggestions !== null &&
    filter !== "asks" &&
    (railFilter === "all" || railFilter === "suggestions");
  const showComments =
    docSuggestions === null ||
    railFilter === "all" ||
    railFilter === "comments";
  const resolvedStandaloneCount = api.threads.filter(
    (t) => t.status === "resolved" && isStandalone(t),
  ).length;
  const resolvedSuggestionsCount = docSuggestions
    ? resolvedSuggestions.length
    : 0;
  const resolvedCount =
    (showComments ? resolvedStandaloneCount : 0) +
    (flat || showSuggestions ? resolvedSuggestionsCount : 0);
  // Render and mark read the same filtered set, including orphaned threads.
  const [ordered, orphans] = useMemo(() => {
    const visible = (t: CommentThread) =>
      !pairedThreadIds.has(t.id) &&
      (filter === "asks"
        ? askIds.has(t.id)
        : filter === "resolved"
          ? t.status === "resolved"
          : api.showResolved || t.status === "open");
    return [api.ordered.filter(visible), api.orphans.filter(visible)] as const;
  }, [
    api.ordered,
    api.orphans,
    api.showResolved,
    filter,
    askIds,
    pairedThreadIds,
  ]);
  const [orderedNotes, orderedAnchored] = useMemo(() => {
    const notes: CommentThread[] = [];
    const anchored: CommentThread[] = [];
    for (const t of ordered) {
      if (t.anchor.kind === "note") notes.push(t);
      else anchored.push(t);
    }
    return [notes, anchored] as const;
  }, [ordered]);
  const onUserRailFilter = useCallback(
    (next: RailFilter) => {
      recordUserFilterChange(api.artifactId);
      setRailFilter(next);
    },
    [api.artifactId],
  );
  const beforeNoteSubmit = useCallback(
    (_anchorEl: HTMLElement | null): NoteSubmitHandle => {
      // #5281 (OA Design) / #6058: switch any filter hiding newly submitted
      // comments to All immediately on submit; per-artifact bookkeeping survives
      // CommentsBody remounts and overlapping batches. Scroll visibility itself
      // is owned by useKeepScroll's overrideScroll so it never races or fights.
      const prevAsks = flat && asksOnly;
      const prevResolved = flat && api.showResolved;
      const prevRail = railFilter;
      const hides = prevAsks || prevResolved || prevRail === "suggestions";
      if (prevAsks) setAsksOnly?.(false);
      if (prevResolved) api.setShowResolved(false);
      if (prevRail === "suggestions") setRailFilter("all");
      const token = beginNoteFilterSubmit(
        api.artifactId,
        hides
          ? {
              asksOnly: prevAsks,
              showResolved: prevResolved,
              railFilter: prevRail,
            }
          : null,
      );
      return {
        onSuccess: () => completeNoteFilterSubmit(token),
        rollback: () => {
          const restore = failNoteFilterSubmit(token);
          if (!restore) return;
          if (restore.asksOnly) setAsksOnly?.(true);
          if (restore.showResolved) api.setShowResolved(true);
          if (restore.railFilter === "suggestions")
            setRailFilter(restore.railFilter);
        },
      };
    },
    [
      api.artifactId,
      flat,
      asksOnly,
      api.showResolved,
      api.setShowResolved,
      setAsksOnly,
      railFilter,
    ],
  );
  const beforeNoteSubmitRef = useRef(beforeNoteSubmit);
  beforeNoteSubmitRef.current = beforeNoteSubmit;
  useEffect(() => {
    if (api.shown === false) return;
    return registerBeforeThreadSubmit(api.artifactId, (el) =>
      beforeNoteSubmitRef.current(el),
    );
  }, [api.artifactId, api.shown]);
  useEffect(
    () => () => {
      if (!hasActiveSubmitScrollSession(api.artifactId)) {
        clearSubmitScroll(api.artifactId, undefined, true);
      }
    },
    [api.artifactId],
  );
  const suggestionCards = useMemo(() => {
    const items: {
      suggestion: (typeof suggestions)[number];
      resolvedOutcome?: "accepted" | "rejected";
      resolvedThreadIds?: readonly string[];
    }[] = [
      ...(filter === "resolved"
        ? []
        : suggestions.map((suggestion) => ({ suggestion }))),
      ...(api.showResolved
        ? resolvedSuggestions.map((r) => ({
            suggestion: r.suggestion,
            resolvedOutcome: r.outcome,
            resolvedThreadIds: r.resolvedThreadIds,
          }))
        : []),
    ];
    items.sort((a, b) => a.suggestion.from - b.suggestion.from);
    return items;
  }, [suggestions, resolvedSuggestions, api.showResolved, filter]);
  const openStandaloneCount = api.threads.filter(
    (t) => t.status === "open" && isStandalone(t),
  ).length;
  const none =
    api.threads.length === 0 &&
    suggestions.length === 0 &&
    resolvedSuggestions.length === 0;
  const decisions = api.view === "decisions";
  const displayedThreads = useMemo<readonly CommentThread[]>(() => {
    if (api.loading || (api.error != null && !api.threads.length)) {
      return [];
    }
    if (api.view === "decisions") {
      const open = api.openDecision
        ? api.decisions.find((d) => d.thread.id === api.openDecision)?.thread
        : undefined;
      return open ? [open] : [];
    }
    if (none) return [];
    const seen = new Set<string>();
    const out: CommentThread[] = [];
    const add = (t: CommentThread) => {
      if (seen.has(t.id)) return;
      seen.add(t.id);
      out.push(t);
    };
    if (showComments) {
      for (const t of orderedNotes) add(t);
    }
    if (showSuggestions) {
      for (const { suggestion: s } of suggestionCards) {
        const cardKey = suggestionKey(s.suggestionId, s.authorId);
        for (const t of pairedThreadsByCardKey.get(cardKey) ?? []) {
          add(t);
        }
      }
    }
    if (showComments) {
      for (const t of orderedAnchored) add(t);
      for (const t of orphans) add(t);
    }
    return out;
  }, [
    api.loading,
    api.error,
    api.threads.length,
    api.view,
    api.openDecision,
    api.decisions,
    orderedNotes,
    orderedAnchored,
    orphans,
    none,
    showSuggestions,
    showComments,
    suggestionCards,
    pairedThreadsByCardKey,
  ]);
  const body = useRef<HTMLDivElement>(null);
  const submitScrollRev = useSubmitScrollRev();
  void submitScrollRev;
  const lastScrolledPhase = useRef<string | null>(null);
  const findSubmitEl = (
    scroller: HTMLElement,
    target: SubmitScrollTarget,
  ): HTMLElement | null => {
    if (target.kind === "reply") {
      if (target.commentId) {
        const byComment =
          scroller.querySelector<HTMLElement>(
            `[data-comment="${CSS.escape(target.commentId)}"]`,
          ) ??
          scroller.querySelector<HTMLElement>(
            `[data-comment-id="${CSS.escape(target.commentId)}"]`,
          );
        if (byComment) return byComment;
      }
      return scroller.querySelector<HTMLElement>(
        `[data-thread="${CSS.escape(target.threadId)}"]`,
      );
    }
    const byThread = scroller.querySelector<HTMLElement>(
      `[data-thread="${CSS.escape(target.threadId)}"]`,
    );
    if (byThread) return byThread;
    if (target.commentId) {
      return scroller.querySelector<HTMLElement>(
        `[data-comment-id="${CSS.escape(target.commentId)}"]`,
      );
    }
    return null;
  };
  const keep = useKeepScroll(body, api.live.arrived, {
    overrideScroll: (scroller) => {
      const target = getSubmitScrollTarget(api.artifactId);
      if (!target) return false;
      const pos = target.awaitingPosition
        ? api.positions.get(target.threadId)
        : undefined;
      const hasPos = pos !== undefined;
      const posKey = !target.awaitingPosition
        ? "none"
        : !hasPos
          ? "unpos"
          : pos.state === "orphan"
            ? "orphan"
            : pos.top !== null
              ? `placed:${pos.top}`
              : "unplaced";
      const phaseKey = `${target.seq}:${target.threadId}:${target.commentId ?? ""}:${target.settled ? "settled" : "pending"}:${posKey}`;
      if (lastScrolledPhase.current === phaseKey) return false;
      const targetEl = findSubmitEl(scroller, target);
      if (!targetEl) return false;
      scrollSubmittedWithin(targetEl, target.preferTop === true);
      lastScrolledPhase.current = phaseKey;
      if (target.settled && (!target.awaitingPosition || hasPos)) {
        clearSubmitScroll(api.artifactId, { seq: target.seq }, true);
      }
      return true;
    },
    onUserScroll: () => clearSubmitScroll(api.artifactId, undefined, true),
  });
  // The list grows with its contents. Its enclosing column, panel or sheet
  // clips the visible cards, just as it does for the new-reply indicator.
  const box = keep.viewport;
  useEffect(() => {
    if (!onDisplayedThreads) return;
    // Rendered cards below the fold are still unread. Observe actual cards
    // inside the current panel, never the list of decision previews.
    if (
      !body.current ||
      !displayedThreads.length ||
      typeof IntersectionObserver === "undefined"
    ) {
      onDisplayedThreads(displayedThreads);
      return;
    }
    const visible = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = entry.target.getAttribute("data-thread");
          if (!id) continue;
          if (entry.isIntersecting) visible.add(id);
          else visible.delete(id);
        }
        onDisplayedThreads(displayedThreads.filter((t) => visible.has(t.id)));
      },
      { root: box.current },
    );
    for (const card of body.current.querySelectorAll("[data-thread]"))
      observer.observe(card);
    return () => observer.disconnect();
  }, [box, onDisplayedThreads, displayedThreads]);
  useEffect(() => () => onDisplayedThreads?.([]), [onDisplayedThreads]);
  const stickyRow =
    compact && !decisions && (forMe.length > 0 || resolvedCount > 0);
  // #2118: one composer at a time: a quote open hides the whole-page box
  // (mounted still, so a typed note survives) until Cancel or send.
  const draftOpen = api.draft != null && api.canComment;
  const tabsHeader = heading && (
    <div
      key="tabs"
      data-comments-header=""
      className="sticky top-0 z-20 -mx-4 -mt-4 flex items-baseline justify-between gap-2 border-b border-b-border bg-[var(--oa-bg)] px-4 pt-4"
    >
      <CommentsTabs api={api} />
    </div>
  );
  /* #1783: the short sheet is for the pinned card, so the whole-page box
          is not shown there. Hidden with CSS, never unmounted: a typed draft has
          to survive a pin tap, and dragging the sheet up brings the box back. */
  const note = (
    <div
      hidden={draftOpen || decisions}
      className={short || draftOpen || decisions ? "hidden" : "contents"}
    >
      {api.canComment ? (
        <NoteComposer api={api} flat={flat} onNoteSubmit={beforeNoteSubmit} />
      ) : (
        api.guest && <SignInLink box />
      )}
    </div>
  );
  const list = (
    // #1711: in the short sheet the list keeps its content height (`flex-none`:
    // no grow, no shrink, no zero basis), so the action row's outlet sits after
    // it, stuck to the sheet's bottom, instead of riding up to the sheet's top
    // when a card is scrolled into view. Every other surface grows as before.
    <div
      ref={body}
      data-compact={compact ? "" : undefined}
      className={`flex ${grow ? "min-h-fit flex-1" : "min-h-0 flex-none"} flex-col gap-3 p-4 [overflow-anchor:none]${compact ? " mx-auto w-full max-w-[720px]" : ""}`}
      style={
        { "--oa-live-tint-ms": `${LIVE_TINT_MS}ms` } as React.CSSProperties
      }
    >
      {keep.pill === "up" && (
        <NewReplyPill dir="up" onClick={keep.go} under={heading || stickyRow} />
      )}
      {/* #2179: one polite message per refetch that brought replies. The
          region stays mounted; a zero-width space alternates so the same
          words twice are still a change. */}
      <p data-live-region="" className="sr-only" aria-live="polite">
        {api.live.announce.text}
        {api.live.announce.n % 2 ? "\u200b" : ""}
      </p>
      {tabsHeader}
      {!flat && !decisions && docSuggestions !== null && (
        <SuggestionRailTabs
          filter={railFilter}
          onFilter={onUserRailFilter}
          suggestionsCount={suggestions.length}
          commentsCount={openStandaloneCount}
        />
      )}
      {!flat && !decisions && (forMe.length > 0 || resolvedCount > 0) && (
        // #2486: with no band in the compact panel this row sticks, so the
        // asks pill stays in reach; it is the header the scroll code steps under.
        <div
          data-comments-header={compact ? "" : undefined}
          className={`flex items-center justify-between gap-2 ${TXT}${compact ? " sticky top-0 z-20 -mx-4 -mt-4 bg-card px-4 pt-4 pb-2" : ""}`}
        >
          {forMe.length > 0 ? (
            <AsksForYou
              count={forMe.length}
              onClick={() => {
                const id = nextAskFor(api, api.active, { includeSelf: true });
                if (id) api.reveal(id);
              }}
            />
          ) : (
            <span />
          )}
          {resolvedCount > 0 && (
            <button
              type="button"
              aria-pressed={api.showResolved}
              className={`-my-1.5 min-h-6 cursor-pointer border-0 bg-transparent px-0 py-1.5 underline max-sm:-my-2.5 max-sm:min-h-8 max-sm:py-2.5 underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] ${MUTED}`}
              onClick={() => {
                recordUserFilterChange(api.artifactId);
                api.setShowResolved(!api.showResolved);
              }}
            >
              {api.showResolved
                ? "Hide resolved"
                : `Show resolved (${resolvedCount})`}
            </button>
          )}
        </div>
      )}
      {!decisions && <Tools api={api} />}
      {!decisions && <LostDrafts api={api} />}
      {!decisions && api.draft && api.canComment && !api.pinBeside && (
        <NewThread
          key={JSON.stringify(
            "pin" in api.draft ? api.draft.pin : api.draft.anchor,
          )}
          api={api}
          onNoteSubmit={beforeNoteSubmit}
        />
      )}
      {note}
      <div
        {...(!flat && {
          role: "tabpanel",
          id: `oa-panel-${api.view}`,
          "aria-labelledby": `oa-tab-${api.view}`,
        })}
        className="contents"
      >
        {api.error != null && !api.threads.length ? (
          <div role="alert" className={`flex flex-col gap-2 ${TXT}`}>
            <p>Couldn't load comments.</p>
            <Button
              size="xs"
              variant="outline"
              className="self-start"
              onClick={api.refetch}
            >
              Retry
            </Button>
          </div>
        ) : api.loading && !api.threads.length ? (
          <CommentsSkeleton />
        ) : decisions ? (
          <DecisionsView api={api} renderThread={renderThread} />
        ) : flat &&
          filter !== "all" &&
          !ordered.length &&
          !orphans.length &&
          !(showSuggestions && suggestionCards.length) ? (
          <p className={`${TXT} ${MUTED}`}>
            {filter === "asks" ? "No open asks." : "No resolved comments."}
          </p>
        ) : none ? (
          flat && api.canComment && !draftOpen ? (
            <p className="text-center text-[13px] text-[var(--oa-text-2)] py-[35px]">
              <strong className="block mb-[5px] text-[var(--oa-text)]">
                No comments yet
              </strong>
              Start a conversation above.
            </p>
          ) : (
            <p className={`${TXT} ${MUTED}`}>
              {api.pinFormat === "image" && api.canComment
                ? "No comments yet. Place a pin to add one."
                : textFormat && api.canComment
                  ? "No comments yet. Select text to add one."
                  : "No comments yet."}
            </p>
          )
        ) : (
          <>
            {showComments && orderedNotes.length > 0 && (
              <ul className="m-0 flex list-none flex-col gap-3 p-0">
                {orderedNotes.map(renderThread)}
              </ul>
            )}
            {showSuggestions && suggestionCards.length > 0 && (
              <ul
                aria-label="Suggestions"
                className="m-0 flex list-none flex-col gap-2.5 p-0"
              >
                {suggestionCards.map(
                  ({ suggestion: s, resolvedOutcome, resolvedThreadIds }) => {
                    const cardKey = suggestionKey(s.suggestionId, s.authorId);
                    const paired = pairedThreadsByCardKey.get(cardKey) ?? [];
                    return (
                      <SuggestionCard
                        key={cardKey}
                        suggestion={s}
                        pairedThreads={paired}
                        resolvedOutcome={resolvedOutcome}
                        resolvedThreadIds={resolvedThreadIds}
                        api={api}
                        docSuggestions={docSuggestions}
                      />
                    );
                  },
                )}
              </ul>
            )}
            {showSuggestions &&
              !showComments &&
              suggestionCards.length === 0 && (
                <p className={`${TXT} ${MUTED}`}>No open suggestions.</p>
              )}
            {showComments && orderedAnchored.length > 0 && (
              <ul className="m-0 flex list-none flex-col gap-3 p-0">
                {orderedAnchored.map(renderThread)}
              </ul>
            )}
            {showComments &&
              !showSuggestions &&
              ordered.length === 0 &&
              orphans.length === 0 && (
                <p className={`${TXT} ${MUTED}`}>No comments yet.</p>
              )}
            {showComments && orphans.length > 0 && (
              <section
                aria-labelledby="oa-orphans"
                className="flex flex-col gap-3"
              >
                <h3 id="oa-orphans" className={`${TXT} font-medium`}>
                  On earlier text
                </h3>
                <ul className="m-0 flex list-none flex-col gap-3 p-0">
                  {orphans.map(renderThread)}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
      {keep.pill === "down" && (
        <NewReplyPill
          dir="down"
          foot={keep.foot}
          onClick={keep.go}
          under={heading || stickyRow}
        />
      )}
    </div>
  );
  return flat ? (
    <>
      <fieldset aria-label="Filter comments" className="filter-pills">
        {(
          [
            ["all", "All", openStandaloneCount + suggestions.length],
            ["asks", "Asks", askIds.size],
            ["resolved", "Resolved", resolvedCount],
          ] as const
        ).map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            className="fpill"
            aria-pressed={filter === key}
            onClick={() => {
              recordUserFilterChange(api.artifactId);
              setAsksOnly?.(key === "asks");
              api.setShowResolved(key === "resolved");
            }}
          >
            {label} ({count})
          </button>
        ))}
      </fieldset>
      <div className="shelf-threads min-h-0 flex-1 overflow-y-auto">{list}</div>
    </>
  ) : (
    list
  );
}
