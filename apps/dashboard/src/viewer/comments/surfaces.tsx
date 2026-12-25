import type { CommentThread } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { MessageSquare, X } from "lucide-react";
import {
  createContext,
  type RefObject,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { TXT } from "../ui";
import { ActionRowOutlet, ActionRowProvider } from "./actionRow";
import { CommentsBody } from "./CommentsBody";
import { CommentsTabs } from "./Decisions";
import { MODAL_OR_FIELD, useCommentsApi } from "./useComments";

/** Where the comments list lives (Design's 1C + 3D). */
export type Surface = "column" | "panel" | "dialog";

export const WIDE_QUERY = "(min-width: 960px)";
export const PHONE_QUERY = "(max-width: 600px)";

const media = (q: string) => ({
  subscribe: (cb: () => void) => {
    const m = window.matchMedia?.(q);
    m?.addEventListener?.("change", cb);
    return () => m?.removeEventListener?.("change", cb);
  },
  get: () => window.matchMedia?.(q).matches ?? false,
});
const wide = media(WIDE_QUERY);
const phone = media(PHONE_QUERY);
const compact = media("(width < 640px)");
const coarse = media("(pointer: coarse)");
const narrow = media("(max-width: 599.98px)");

/** Touch input (#1732). */
export const useCoarsePointer = () =>
  useSyncExternalStore(coarse.subscribe, coarse.get, () => false);
/** The phone layout includes 600px. Tailwind max variants exclude their boundary. */
export const usePhone = () =>
  useSyncExternalStore(phone.subscribe, phone.get, () => false);
/** Below 600px: the header button's short label. */
export const useNarrow = () =>
  useSyncExternalStore(narrow.subscribe, narrow.get, () => false);

/**
 * A margin column beside the page from 960px; below that, a tab of the side
 * panel; on phones and in full screen, a sheet or overlay.
 */
export function useSurface(chromeless: boolean): Surface {
  const isWide = useSyncExternalStore(wide.subscribe, wide.get, () => true);
  const isPhone = useSyncExternalStore(phone.subscribe, phone.get, () => false);
  if (chromeless || isPhone) return "dialog";
  return isWide ? "column" : "panel";
}

/** #4987: use the existing Comments surface throughout the compact viewer,
 * including the narrow panel just above the 600px sheet breakpoint. */
export function useCanPinBeside(legacySurface: Surface): boolean {
  const isCompact = useSyncExternalStore(
    compact.subscribe,
    compact.get,
    () => false,
  );
  return legacySurface !== "dialog" && !isCompact;
}

/**
 * #1732: on touch, a full-width bar at the bottom of the viewer while text is
 * selected in the frame. Drawn by the shell (the frame's own button is off on
 * touch). The polite region announces once, when the bar appears.
 */
const ANNOUNCE_MS = 10_000;

export function SelectionBar() {
  const api = useCommentsApi();
  const touch = useCoarsePointer();
  const show = touch && api.hasSelection;
  // Announce when the bar appears, at most once per ANNOUNCE_MS: page code
  // can flip the selection state as often as it likes.
  const [say, setSay] = useState(false);
  const lastSaid = useRef(0);
  useEffect(() => {
    if (!show) {
      setSay(false);
      return;
    }
    if (Date.now() - lastSaid.current < ANNOUNCE_MS) return;
    lastSaid.current = Date.now();
    setSay(true);
  }, [show]);
  return (
    <>
      <div role="status" className="sr-only">
        {say ? "Comment on selection available" : ""}
      </div>
      {show && (
        // The bar is the chrome surface; the 48px accent button sits above the
        // home indicator (Design's final: plain bar, no quote line).
        <div
          data-oa-keep-selection=""
          className="fixed inset-x-0 bottom-0 z-20 animate-in border-t border-t-border bg-card pr-[max(0.75rem,env(safe-area-inset-right))] pl-[max(0.75rem,env(safe-area-inset-left))] pt-2 pb-[calc(0.5rem_+_env(safe-area-inset-bottom))] duration-200 slide-in-from-bottom motion-reduce:animate-none!"
        >
          <button
            type="button"
            className="flex min-h-12 w-full items-center justify-center gap-2 rounded-lg border-0 bg-[var(--oa-accent)] font-semibold text-[var(--oa-accent-text)] text-[15px] hover:bg-[var(--oa-accent-fg)]"
            // No preventDefault on press: WebKit then drops the tap's click.
            // The frame keeps the last selection if this tap collapses it.
            onClick={api.commentOnSelection}
          >
            <MessageSquare className="size-[18px]" aria-hidden="true" />
            Comment on selection
          </button>
        </div>
      )}
    </>
  );
}

/** The margin column: cards in document order beside the frame. */
export function CommentsColumn({
  textFormat,
  onDisplayedThreads,
}: {
  textFormat: boolean;
  onDisplayedThreads?: (threads: readonly CommentThread[]) => void;
}) {
  return (
    <aside
      aria-label="Comments"
      data-oa-keep-selection=""
      className="relative flex w-[340px] min-[960px]:w-[var(--oa-comments-w)] flex-none flex-col overflow-y-auto border-0 border-l border-l-[var(--oa-border)] bg-[var(--oa-bg)]"
    >
      <CommentsBody
        textFormat={textFormat}
        onDisplayedThreads={onDisplayedThreads}
      />
    </aside>
  );
}

/**
 * #3053: the viewer keeps a leaving or preloaded version layer mounted next to
 * the shown one (inert, cross-fading out). Only the shown layer may draw the
 * page-wide scrim: a second one stacked a dimmer veil over the first.
 */
export const ShownLayerContext = createContext(true);

/**
 * The dimmed layer behind the phone Comments sheet. It exists only while that
 * sheet can (a phone-width viewport, the shown layer), decided in JS from the
 * same query that makes the sheet, never left to a CSS media rule alone: a
 * layer the sheet has outgrown (rotation, window resize, a layer swap) must
 * leave the DOM with it, not sit over the header, page and panel until the
 * tab is closed.
 */
export function SheetBackdrop({
  onClose,
  flat = false,
}: {
  onClose: () => void;
  flat?: boolean;
}) {
  const onPhone = usePhone();
  const shown = useContext(ShownLayerContext);
  const active = onPhone && shown;
  // #3053: Esc closes the sheet from anywhere but a field or a modal above it,
  // not only while focus is inside the sheet's own section. A reader whose
  // focus sat on the page (or the frame had it last) pressed Esc and kept the
  // sheet, and the dimmed backdrop behind it, up.
  useEffect(() => {
    if (!active) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
      const t = e.target;
      if (
        t instanceof HTMLElement &&
        (t.isContentEditable || t.closest(MODAL_OR_FIELD) !== null)
      )
        return;
      onClose();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [active, onClose]);
  if (!active) return null;
  return (
    <div
      data-sheet-backdrop=""
      aria-hidden="true"
      className={`fixed inset-0 bg-black/40 [@media(width>600px)]:hidden ${flat ? "z-[25]" : "z-20"}`}
      // Keep the field's focus through the press: a blur lowers the
      // keyboard, the sheet drops with it, and the tap's click is lost.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClose}
    />
  );
}

function clearDrag(sheet?: HTMLElement | null) {
  sheet?.style.removeProperty("--oa-sheet-drag");
  sheet?.removeAttribute("data-dragging");
}

/** Both phone sheets use the same snap distance. The flat shelf also follows the pointer. */
export function SheetHandle({
  full,
  setFull,
  preview,
}: {
  full: boolean;
  setFull: (full: boolean) => void;
  preview?: RefObject<HTMLElement | null>;
}) {
  const drag = useRef<{ id: number; y: number; height: number } | null>(null);
  const dragged = useRef(false);
  useEffect(() => {
    // Rotation can unmount the handle mid-drag while the panel stays mounted.
    const sheet = preview?.current;
    return () => clearDrag(sheet);
  }, [preview]);
  const finish = (id: number) => {
    const start = drag.current;
    if (start?.id !== id) return;
    drag.current = null;
    clearDrag(preview?.current);
    return start;
  };
  return (
    <button
      type="button"
      data-sheet-handle=""
      aria-label={full ? "Shrink comments" : "Expand comments"}
      aria-expanded={full}
      className="flex w-full flex-none cursor-grab touch-none items-center justify-center border-0 bg-transparent py-2 [@media(width>600px)]:hidden"
      onClick={() => {
        if (dragged.current) dragged.current = false;
        else setFull(!full);
      }}
      onKeyDown={(e) => {
        dragged.current = false;
        if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          setFull(e.key === "ArrowUp");
        }
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || drag.current) return;
        drag.current = {
          id: e.pointerId,
          y: e.clientY,
          height: preview?.current?.getBoundingClientRect().height ?? 0,
        };
        dragged.current = false;
        e.currentTarget.setPointerCapture?.(e.pointerId);
      }}
      onPointerMove={(e) => {
        const start = drag.current;
        const sheet = preview?.current;
        if (!sheet || start?.id !== e.pointerId) return;
        sheet.dataset.dragging = "";
        sheet.style.setProperty(
          "--oa-sheet-drag",
          `${start.height + start.y - e.clientY}px`,
        );
      }}
      onPointerCancel={(e) => finish(e.pointerId)}
      onLostPointerCapture={(e) => finish(e.pointerId)}
      onPointerUp={(e) => {
        const start = finish(e.pointerId);
        if (!start) return;
        const dy = e.clientY - start.y;
        dragged.current = Math.abs(dy) > 30;
        if (dragged.current) setFull(dy < 0);
      }}
    >
      <span className="h-1 w-10 rounded-full bg-border" />
    </button>
  );
}

/** Full screen: an overlay at the right; phones: a bottom sheet. */
export function CommentsDialog({
  textFormat,
  onClose,
  pinCard = null,
  pinReplies = false,
  onDisplayedThreads,
  returnFocusTo = null,
}: {
  textFormat: boolean;
  onClose: () => void;
  /** The pin whose card is being read: keep the sheet short so its pin stays in view (#1657). */
  pinCard?: string | null;
  /** The open pin has replies: the short sheet takes the half height (#1783). */
  pinReplies?: boolean;
  onDisplayedThreads?: (threads: readonly CommentThread[]) => void;
  /** Explicit return-focus target when opened from a closing popup (e.g. a LiveAskSurface reference chip). */
  returnFocusTo?: HTMLElement | null;
}) {
  const ref = useRef<HTMLElement>(null);
  const api = useCommentsApi();
  const [full, setFull] = useState(false);
  // #1657: reading a pin card shrinks the sheet, so the image and that pin
  // stay visible; dragging it back up still works. Keyed on the pin, so
  // moving from one pin's card to another's shrinks it again.
  useEffect(() => {
    if (pinCard) setFull(false);
  }, [pinCard]);
  const height = full ? "full" : pinCard ? "pin" : "half";
  // #1711: only the phone sheet's short height floats the row; the wide
  // overlay keeps it in the card, like the column and the panel.
  const onPhone = usePhone();
  const floating = onPhone && height === "pin";
  const [opener] = useState(
    () => returnFocusTo ?? (document.activeElement as HTMLElement | null),
  );
  useEffect(() => {
    if (!ref.current?.contains(document.activeElement)) {
      ref.current?.focus({ preventScroll: true });
    }
    return () => {
      if (opener?.isConnected) opener.focus?.({ preventScroll: true });
    };
  }, [opener]);
  return (
    <>
      <SheetBackdrop onClose={onClose} />
      <section
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-label="Comments"
        data-sheet-height={height}
        data-pin-replies={height === "pin" && pinReplies ? "" : undefined}
        className={`group/sheet fixed z-30 flex flex-col overflow-clip border border-border bg-[var(--oa-bg)] shadow-lg outline-none transition-[height] motion-reduce:transition-none ${
          onPhone
            ? "inset-x-0 bottom-[var(--oa-kb,0px)] right-[env(safe-area-inset-right)] left-[env(safe-area-inset-left)] max-h-[calc(100dvh-var(--oa-kb,0px)-1rem)] rounded-t-xl data-[sheet-height=half]:h-[50dvh] data-[sheet-height=full]:h-[90dvh] data-[sheet-height=pin]:h-[34dvh] data-[pin-replies]:data-[sheet-height=pin]:h-[50dvh]"
            : "top-14 right-[max(1rem,env(safe-area-inset-right))] bottom-4 w-[360px] rounded-xl"
        }`}
        onFocusCapture={(e) => {
          // The phone keyboard would cover a half-height sheet.
          const t = e.target as HTMLElement;
          if (t.tagName === "TEXTAREA" || t.tagName === "INPUT") setFull(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.defaultPrevented) {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        <SheetHandle full={full} setFull={setFull} />
        {/* #2179: the header sits above the sheet's scroller, so it never
            scrolls away. */}
        <div
          data-comments-header=""
          className={`flex flex-none items-center justify-between bg-[var(--oa-bg)] px-4 pt-3 ${TXT}`}
        >
          <CommentsTabs api={api} />
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Close comments"
            // As the backdrop: a press must not blur the field first.
            onMouseDown={(e) => e.preventDefault()}
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
        <ActionRowProvider>
          {/* `relative`: the sr-only spans inside are absolute, and without it their
              containing block is the fixed sheet, so they overflow the sheet's box
              (a 1000px+ scrollable overflow) instead of this scroller. */}
          <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
            <CommentsBody
              heading={false}
              textFormat={textFormat}
              grow={!floating}
              short={floating}
              onDisplayedThreads={onDisplayedThreads}
            />
            {/* #1711: in the short pin sheet the active card's action row
                floats here, at the bottom of the sheet, for a long thread
                too, and clear of a phone's home indicator. */}
            {floating && <ActionRowOutlet />}
          </div>
        </ActionRowProvider>
      </section>
    </>
  );
}
