import type { CommentReaction, CommentReactionEmoji } from "@oa/shared";
import { useLayoutEffect, useRef } from "react";
import { ReactionPill } from "./ReactionCard";

/** #3999: quick-reaction emojis shown in the subtle hover/focus bar on a comment. */
export const QUICK_REACTION_EMOJIS: readonly CommentReactionEmoji[] = [
  "👍",
  "👀",
  "✅",
  "🎉",
];

/** Accessible tooltip text listing who reacted with an emoji. */
export function reactionTooltip(r: CommentReaction): string {
  const names = r.actors.map((a) => a.name).filter(Boolean);
  const extra = Math.max(0, r.count - names.length);
  if (names.length === 0)
    return `${r.count} reaction${r.count === 1 ? "" : "s"}`;
  if (extra > 0)
    return `${names.join(", ")} and ${extra} other${extra === 1 ? "" : "s"}`;
  return names.join(", ");
}

/**
 * The floating bar must not cover a mention or reaction pill. Measure its actual
 * footprint (including when hidden) so wrapping or resizing a comment can
 * move the same four controls into or out of Comment actions without a shift.
 */
export function ReactionQuickBar({
  reactions,
  onToggle,
  placement = "floating",
  onOverlap,
}: {
  reactions?: readonly CommentReaction[];
  onToggle: (emoji: CommentReactionEmoji) => void;
  placement?: "floating" | "hidden" | "actions";
  onOverlap?: (overlap: boolean) => void;
}) {
  const bar = useRef<HTMLFieldSetElement>(null);
  const inline = placement === "actions";
  useLayoutEffect(() => {
    const el = bar.current;
    const row = el?.closest("[data-comment]");
    if (!el || !row || !onOverlap || inline) return;
    const queryTargets = () => {
      const chips = [
        ...row.querySelectorAll(
          "button[data-mention-chip], .ask-undo .snack button, .ask-undo-actions button, .ask-undo-actions a",
        ),
      ];
      if (reactions?.length)
        chips.push(
          ...row.querySelectorAll("[data-reaction-pills=inspectable] button"),
        );
      return chips;
    };
    const observed = new Set<Element>();
    const measure = () => {
      const chips = queryTargets();
      if (observer) {
        const active = new Set<Element>(chips);
        for (const prev of observed) {
          if (!active.has(prev)) {
            observer.unobserve(prev);
            observed.delete(prev);
          }
        }
        for (const chip of chips) {
          if (!observed.has(chip)) {
            observed.add(chip);
            observer.observe(chip);
          }
        }
      }
      const b = el.getBoundingClientRect();
      onOverlap(
        chips.some((chip) => {
          const c = chip.getBoundingClientRect();
          return (
            c.left < b.right &&
            c.right > b.left &&
            c.top < b.bottom &&
            c.bottom > b.top
          );
        }),
      );
    };
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    observer?.observe(row);
    observer?.observe(el);
    measure();
    const mutations =
      typeof MutationObserver === "undefined"
        ? undefined
        : new MutationObserver(measure);
    mutations?.observe(row, { childList: true, subtree: true });
    return () => {
      mutations?.disconnect();
      observer?.disconnect();
    };
  }, [inline, onOverlap, reactions]);
  return (
    <fieldset
      ref={bar}
      inert={placement === "hidden"}
      data-reaction-bar=""
      aria-label="Quick reactions"
      className={`m-0 flex items-center gap-0.5 rounded-full border border-border bg-popover/95 px-1 py-0.5 shadow-sm backdrop-blur-sm ${
        inline
          ? "self-start"
          : "pointer-events-none absolute right-1 -bottom-2.5 z-10 opacity-0 transition-opacity group-hover/comment:pointer-events-auto group-hover/comment:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 group-has-[[data-person-card]]/comment:invisible"
      } ${placement === "hidden" ? "invisible" : ""}`}
    >
      {QUICK_REACTION_EMOJIS.map((emoji) => {
        const active =
          reactions?.some((r) => r.emoji === emoji && r.reactedByMe) ?? false;
        return (
          <button
            key={emoji}
            type="button"
            data-reaction-quick={emoji}
            aria-label={`React with ${emoji}`}
            aria-pressed={active}
            onClick={(e) => {
              e.stopPropagation();
              onToggle(emoji);
            }}
            className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs leading-none transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
              active
                ? "bg-primary/15 dark:bg-primary/25"
                : "hover:bg-muted dark:hover:bg-muted/70"
            }`}
          >
            <span aria-hidden="true">{emoji}</span>
          </button>
        );
      })}
    </fieldset>
  );
}

/**
 * Compact reaction pills below a comment body. Renders nothing when `reactions`
 * is absent or empty so comments without reactions keep identical layout.
 */
export function ReactionPills({
  reactions,
  canReact,
  onToggle,
  cards,
  viewerId,
}: {
  reactions?: readonly CommentReaction[];
  canReact: boolean;
  onToggle: (emoji: CommentReactionEmoji) => void;
  cards?: boolean;
  viewerId?: string | null;
}) {
  if (!reactions?.length) return null;
  return (
    <div
      data-reaction-pills={cards ? "inspectable" : ""}
      className="flex flex-wrap items-center gap-1 pt-0.5"
    >
      {reactions.map((r) => {
        if (cards) {
          return (
            <ReactionPill
              key={r.emoji}
              reaction={r}
              viewerId={viewerId}
              onToggle={canReact ? onToggle : undefined}
            />
          );
        }
        const tip = reactionTooltip(r);
        const label = `${r.emoji} ${r.count}, reacted by ${tip}`;
        const pillClass = r.reactedByMe
          ? "border-primary/40 bg-primary/10 text-foreground dark:border-primary/50 dark:bg-primary/20"
          : "border-border bg-muted/40 text-muted-foreground dark:bg-muted/30";
        if (!canReact) {
          return (
            <span
              key={r.emoji}
              role="img"
              data-reaction-pill={r.emoji}
              title={tip}
              aria-label={label}
              className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] leading-none ${pillClass}`}
            >
              <span aria-hidden="true">{r.emoji}</span>
              <span className="font-medium tabular-nums">{r.count}</span>
            </span>
          );
        }
        return (
          <button
            key={r.emoji}
            type="button"
            data-reaction-pill={r.emoji}
            title={tip}
            aria-label={label}
            aria-pressed={r.reactedByMe}
            onClick={(e) => {
              e.stopPropagation();
              onToggle(r.emoji);
            }}
            className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] leading-none transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${pillClass}`}
          >
            <span aria-hidden="true">{r.emoji}</span>
            <span className="font-medium tabular-nums">{r.count}</span>
          </button>
        );
      })}
    </div>
  );
}
