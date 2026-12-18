import type { CommentReaction, CommentReactionEmoji } from "@oa/shared";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { scrollerOf } from "./keepScroll";
import { onViewport, viewBottom } from "./viewport";

const labels: Record<CommentReactionEmoji, string> = {
  "👀": "eyes",
  "👍": "thumbs up",
  "🎉": "party popper",
  "✅": "check mark",
  "❤️": "red heart",
  "🚀": "rocket",
  "🤔": "thinking face",
  "👎": "thumbs down",
};
const list = new Intl.ListFormat("en");

function describe(r: CommentReaction, viewerId?: string | null) {
  // IDs may be masked or absent from the capped list. Never match by name.
  const actors = r.actors.filter((a) => a.name.trim());
  const me =
    r.reactedByMe && viewerId
      ? actors.find((a) => a.id === viewerId)
      : undefined;
  const names = actors.filter((a) => a !== me).map((a) => a.name);
  if (me) names.unshift("You");
  const shown = names.slice(0, 3);
  const more = r.count - shown.length;
  if (more > 0) shown.push(`${more} other${more === 1 ? "" : "s"}`);
  return {
    summary: names.length
      ? list.format(shown)
      : `${r.count} reaction${r.count === 1 ? "" : "s"}`,
    hint: (names.length ? "reacted with " : "") + labels[r.emoji],
  };
}

/** #4994 · vPBeD2iVMhtqfPXi. The scroller bounds the card without clipping
 * it. Measure the actual wrapped text, including both borders. */
function place(pill: HTMLElement, pop: HTMLElement, rail: HTMLElement | null) {
  const a = pill.getBoundingClientRect();
  const r = rail?.getBoundingClientRect();
  const vv = window.visualViewport;
  const top = Math.max(r?.top ?? 0, vv?.offsetTop ?? 0) + 12;
  const bottom = Math.min(r?.bottom ?? Infinity, viewBottom()) - 12;
  const left = Math.max(r?.left ?? 0, vv?.offsetLeft ?? 0) + 12;
  const right =
    Math.min(
      r?.right ?? Infinity,
      vv ? vv.offsetLeft + vv.width : window.innerWidth,
    ) - 12;
  if (
    !a.width ||
    !a.height ||
    a.top > bottom ||
    a.bottom < top ||
    a.right < left ||
    a.left > right
  )
    return false;
  pop.style.maxWidth = `${Math.min(252, right - left)}px`;
  const up = a.top - 6 - top;
  const down = bottom - a.bottom - 6;
  const height = pop.scrollHeight + 2;
  // A refusal sits after the thread. Keep it readable even when it's
  // immediately below the last pill.
  const error = pill
    .closest("[data-thread]")
    ?.querySelector("[data-reaction-error]");
  const above =
    (down < height && up > down) ||
    (up >= height &&
      !!error &&
      error.getBoundingClientRect().top < a.bottom + 6 + height);
  pop.style.maxHeight = `${Math.max(36, above ? up : down)}px`;
  pop.style.top = `${above ? a.top - 6 - pop.offsetHeight : a.bottom + 6}px`;
  pop.style.left = `${Math.max(left, Math.min(right - pop.offsetWidth, a.left))}px`;
  return true;
}

/** A zero-count pill disappears. Keep focus in its row, including when a
 * remote update removes the focused pill. Never reclaim it on navigation. */
function keepFocus(pill: HTMLButtonElement | null) {
  if (!pill) return;
  return () => {
    if (document.activeElement !== pill) return;
    const row = pill.closest("[data-comment]");
    const next =
      pill.nextElementSibling ??
      pill.previousElementSibling ??
      row?.querySelector(
        "button[data-reaction-quick]:not([inert] *), button[aria-label='Comment actions']",
      ) ??
      pill.closest("[data-thread]");
    queueMicrotask(() => {
      if (
        next instanceof HTMLElement &&
        next.isConnected &&
        document.activeElement === document.body
      )
        next.focus({ preventScroll: true });
    });
  };
}

export function ReactionPill({
  reaction,
  viewerId,
  onToggle,
}: {
  reaction: CommentReaction;
  viewerId?: string | null;
  onToggle?: (emoji: CommentReactionEmoji) => void;
}) {
  const { emoji, count, reactedByMe } = reaction;
  const { summary, hint } = describe(reaction, viewerId);
  // Only remember the trigger. Both the label and the open card always
  // render from the same current reaction, including while a POST settles.
  const [anchor, show] = useState<HTMLButtonElement | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const leave = useRef<number | undefined>(undefined);
  const hold = useRef<AbortController | null>(null);
  const suppress = useRef(false);

  useLayoutEffect(
    () => () => {
      hold.current?.abort();
      window.clearTimeout(leave.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const pop = card.current;
    if (!anchor || !pop) return;
    const rail = scrollerOf(anchor);
    const position = () => {
      if (!place(anchor, pop, rail)) show(null);
    };
    position();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(position);
    observer?.observe(pop);
    observer?.observe(anchor);
    const thread = anchor.closest("[data-thread]");
    if (thread) observer?.observe(thread);
    if (rail) observer?.observe(rail);
    const off = onViewport(position);
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    window.addEventListener("scroll", position, options);
    window.addEventListener("resize", position, options);
    window.addEventListener("blur", () => show(null), {
      signal: events.signal,
    });
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        show(null);
      },
      options,
    );
    const outside = (e: Event) => {
      if (
        e.target instanceof Node &&
        !anchor.contains(e.target) &&
        !pop.contains(e.target)
      )
        show(null);
    };
    document.addEventListener("pointerdown", outside, options);
    document.addEventListener("focusin", outside, options);
    document.addEventListener(
      "pointerover",
      (e) => {
        if (
          e.pointerType === "mouse" &&
          e.target instanceof Element &&
          e.target.closest("[data-reaction-pill]")
        )
          outside(e);
      },
      options,
    );
    return () => {
      events.abort();
      observer?.disconnect();
      off();
    };
  }, [anchor]);

  function reveal(button: HTMLButtonElement) {
    window.clearTimeout(leave.current);
    show(button);
  }

  function delayHide(e: React.PointerEvent) {
    if (e.pointerType !== "mouse") return;
    window.clearTimeout(leave.current);
    leave.current = window.setTimeout(() => {
      if (!anchor?.matches(":focus-visible")) show(null);
    }, 140);
  }

  function start(e: React.PointerEvent<HTMLButtonElement>) {
    hold.current?.abort();
    suppress.current = false;
    if (e.pointerType === "mouse") return;
    show(null);
    const button = e.currentTarget;
    const press = new AbortController();
    hold.current = press;
    const options = { capture: true, signal: press.signal };
    const cancel = () => {
      press.abort();
      suppress.current = true;
      show(null);
    };
    const timer = window.setTimeout(() => {
      suppress.current = true;
      reveal(button);
    }, 400);
    press.signal.addEventListener("abort", () => window.clearTimeout(timer));
    window.addEventListener("pointerup", () => press.abort(), options);
    window.addEventListener("pointercancel", cancel, options);
    window.addEventListener("pointerdown", cancel, options);
    window.addEventListener("scroll", cancel, options);
    window.addEventListener(
      "pointermove",
      (move) => {
        if (Math.hypot(move.clientX - e.clientX, move.clientY - e.clientY) > 8)
          cancel();
      },
      options,
    );
  }

  return (
    <>
      <button
        ref={keepFocus}
        type="button"
        data-reaction-pill={emoji}
        data-open={anchor ? "" : undefined}
        aria-label={`${emoji}, ${count}, ${summary}`}
        aria-pressed={onToggle ? reactedByMe : undefined}
        className={`relative inline-flex touch-pan-y select-none items-center gap-1 rounded-full border border-border bg-background px-1.5 py-0.5 font-medium text-[11px] text-muted-foreground leading-none tabular-nums [-webkit-touch-callout:none] before:absolute before:-inset-x-0.5 before:-inset-y-1 aria-pressed:border-brand-soft-foreground/45 aria-pressed:bg-brand-soft aria-pressed:text-foreground hover:border-brand-soft-foreground data-[open]:border-brand-soft-foreground focus-visible:outline-2 focus-visible:outline-brand-soft-foreground focus-visible:outline-offset-2 ${onToggle ? "cursor-pointer" : "cursor-help"}`}
        onPointerEnter={(e) => {
          if (e.pointerType === "mouse") reveal(e.currentTarget);
        }}
        onPointerLeave={delayHide}
        onFocus={(e) => {
          if (e.currentTarget.matches(":focus-visible"))
            reveal(e.currentTarget);
        }}
        onBlur={(e) => {
          // During Tab, focus is briefly on body. Removing a portal then
          // makes the Inbox focus trap reclaim focus before the next pill.
          // Let focusin dismiss it once the destination has focus.
          if (!e.relatedTarget) show(null);
        }}
        onPointerDown={start}
        onContextMenu={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation();
          if (suppress.current && e.detail !== 0) {
            suppress.current = false;
            e.preventDefault();
            return;
          }
          if (onToggle) onToggle(emoji);
          else reveal(e.currentTarget);
        }}
      >
        <span aria-hidden="true">{emoji}</span>
        {count}
      </button>
      {anchor &&
        createPortal(
          <div
            ref={card}
            role="tooltip"
            data-reaction-card=""
            className="fixed z-40 flex w-max items-center gap-2.5 overflow-auto overscroll-contain rounded-[10px] border border-border bg-popover px-3 py-2.5 text-popover-foreground leading-[1.42] shadow-[0_4px_16px_#0002,0_1px_3px_#0001] [overflow-wrap:anywhere]"
            onPointerEnter={() => window.clearTimeout(leave.current)}
            onPointerLeave={delayHide}
          >
            <span
              aria-hidden="true"
              className="flex-none text-[23px] leading-[1.15]"
            >
              {emoji}
            </span>
            <div>
              <strong className="block font-semibold text-[13px]">
                {summary}
              </strong>
              <small className="mt-px block text-[12px] text-muted-foreground">
                {hint}
              </small>
            </div>
          </div>,
          // Radix makes the rest of the document inert while reviewing Inbox.
          anchor.closest("[data-inbox-tray]") ?? document.body,
        )}
    </>
  );
}
