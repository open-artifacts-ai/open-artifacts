import type { CommentReaction, CommentReactionEmoji } from "@oa/shared";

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
 * Subtle hover/focus quick-reaction bar rendered completely out of flow as an
 * absolute floating pill anchored to the bottom-right edge of the comment card,
 * so it never overlaps the top-right actions/delivery controls and 0-reaction
 * comments have zero layout shift.
 */
export function ReactionQuickBar({
  reactions,
  onToggle,
}: {
  reactions?: readonly CommentReaction[];
  onToggle: (emoji: CommentReactionEmoji) => void;
}) {
  return (
    <fieldset
      data-reaction-bar=""
      aria-label="Quick reactions"
      className="pointer-events-none absolute right-1 -bottom-2.5 z-10 m-0 flex items-center gap-0.5 rounded-full border border-border bg-popover/95 px-1 py-0.5 opacity-0 shadow-sm backdrop-blur-sm transition-opacity group-hover/comment:pointer-events-auto group-hover/comment:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100"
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
}: {
  reactions?: readonly CommentReaction[];
  canReact: boolean;
  onToggle: (emoji: CommentReactionEmoji) => void;
}) {
  if (!reactions?.length) return null;
  return (
    <div
      data-reaction-pills=""
      className="flex flex-wrap items-center gap-1 pt-0.5"
    >
      {reactions.map((r) => {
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
