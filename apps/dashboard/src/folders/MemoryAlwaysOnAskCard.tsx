import { type CommentAuthor, MEMORY_LIMITS } from "@oa/shared";
import { useRef, useState } from "react";
import { AuthorFace } from "../viewer/comments/AuthorFace";
import { Markdown } from "../viewer/comments/Markdown";
import "./memoryUi.css";

export type AlwaysOnProposalChoice = "always" | "regular" | "discard";

export interface MemoryAlwaysOnAskProps {
  agentName: string;
  /** The asking comment's author: its real face (animal + palette colour) on the "asks you" line (#4331). */
  author?: CommentAuthor;
  /** The "X asks you" line; off inside a comment thread, whose own header says it (#4331, as AskBlock #2486). */
  from?: boolean;
  /** The card's own border and padding; off where the thread's card is the box (#4331, as AskBlock #2486). */
  boxed?: boolean;
  when?: string;
  decidedWhen?: string;
  question?: string;
  ruleText: string;
  ruleChars: number;
  /** The Global Always-on chars stored when the card was made (its snapshot). */
  currentAlwaysOnChars: number;
  /** The cap stored when the card was made; a decided card keeps showing it. */
  maxAlwaysOnChars?: number;
  /**
   * #4335: the live Global Always-on chars (React Query). An open card
   * measures against it; a decided card keeps its stored snapshot. Undefined
   * while loading, so the card falls back to the snapshot.
   */
  liveAlwaysOnChars?: number;
  /** #4335: the live cap (the folder meta's `alwaysOnLimit`). */
  liveMaxAlwaysOnChars?: number;
  /** #4446: where the rule loads, from the page's CURRENT folder (a move can change it). */
  scope?: "global" | "project";
  initialPick?: AlwaysOnProposalChoice | null;
  disabled?: boolean;
  sending?: boolean;
  unavailableChoices?: readonly AlwaysOnProposalChoice[];
  /** Called optimistically on 1-click pick; throwing rolls back cleanly with error feedback. */
  onPick?: (choice: AlwaysOnProposalChoice | null) => void | Promise<void>;
}

/**
 * #3846 Tap-confirm always-on rule Ask card (Leo's Dec 4 & Dec 5 picks,
 * DoR K1HXhLzgqsb4pV48):
 * - 1-click commit on option click (NO standalone Decide button)
 * - NO green outline on unselected Recommended option (neutral badge only)
 * - Optimistic pick update with clean rollback + visible error feedback on failure
 */
export function MemoryAlwaysOnAskCard({
  agentName,
  author,
  from = true,
  boxed = true,
  when = "just now",
  decidedWhen,
  question = "Add this rule to your Always-on global memory?",
  ruleText,
  ruleChars,
  currentAlwaysOnChars: snapshotChars,
  maxAlwaysOnChars: snapshotMax = MEMORY_LIMITS.alwaysOnChars,
  liveAlwaysOnChars,
  liveMaxAlwaysOnChars,
  scope = "global",
  initialPick = null,
  disabled = false,
  sending = false,
  unavailableChoices,
  onPick,
}: MemoryAlwaysOnAskProps) {
  const [picked, setPicked] = useState<AlwaysOnProposalChoice | null>(
    initialPick,
  );
  const prevInitialRef = useRef(initialPick);
  if (prevInitialRef.current !== initialPick) {
    prevInitialRef.current = initialPick;
    setPicked(initialPick);
  }
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isPending = pending || sending;

  // #4335: an open card follows the live budget, so a decision on another
  // card (or an edit of Global memory) updates its diff and over-cap state at
  // once. A decided card keeps the numbers it was decided on.
  const open = picked === null;
  const isLive = open && liveAlwaysOnChars !== undefined;
  const currentAlwaysOnChars = isLive ? liveAlwaysOnChars : snapshotChars;
  const maxAlwaysOnChars = open
    ? (liveMaxAlwaysOnChars ?? MEMORY_LIMITS.alwaysOnChars)
    : snapshotMax;
  const nextChars =
    currentAlwaysOnChars + (currentAlwaysOnChars > 0 ? 1 : 0) + ruleChars;
  const overCap = nextChars > maxAlwaysOnChars;
  const overBy = nextChars - maxAlwaysOnChars;

  const commit = async (choice: AlwaysOnProposalChoice | null) => {
    if (isPending || disabled) return;
    const prev = picked;
    setError(null);
    setPicked(choice);
    if (!onPick) return;
    setPending(true);
    try {
      await onPick(choice);
    } catch (e) {
      setPicked(prev);
      setError(
        e instanceof Error
          ? e.message
          : "Couldn't save your choice. Try again.",
      );
    } finally {
      setPending(false);
    }
  };

  const options: {
    id: AlwaysOnProposalChoice;
    label: string;
    recommended: boolean;
    disabled?: boolean;
    detail: string;
  }[] = [
    {
      id: "always",
      label: "Add to Always-on",
      recommended: !overCap,
      disabled: overCap,
      detail: overCap
        ? `Exceeds the ${maxAlwaysOnChars.toLocaleString("en-US")}-char limit by ${overBy.toLocaleString("en-US")} chars. Trim an existing rule or save as regular memory.`
        : `Loads ${scope === "project" ? "in this project's sessions" : "at the start of every session"} (+${ruleChars.toLocaleString("en-US")} chars -> ${nextChars.toLocaleString("en-US")} / ${maxAlwaysOnChars.toLocaleString("en-US")} chars).`,
    },
    {
      id: "regular",
      label: "Save as regular memory",
      recommended: overCap,
      detail:
        "Saved in Memory; loaded on demand instead of every session start.",
    },
    {
      id: "discard",
      label: "Don't save",
      recommended: false,
      detail: "Discards this proposed rule.",
    },
  ];

  return (
    <section
      className={`oa-mem-ask-card${boxed ? "" : " oa-mem-ask-card-bare"}`}
      aria-label="Always-on memory rule proposal"
      data-ask=""
      data-memory-always-on-ask=""
      data-memory-budget={isLive ? "live" : "snapshot"}
      data-memory-over-cap={overCap ? "" : undefined}
      data-boxed={boxed ? "true" : "false"}
    >
      {from && (
        <div className="oa-mem-ask-meta">
          {author && <AuthorFace a={author} />}
          <span>
            <strong>{agentName}</strong>{" "}
            {picked && !isPending ? "asked" : "asks"} you · {when}
          </span>
        </div>
      )}

      <p className="oa-mem-ask-q">{question}</p>

      <div className="oa-mem-rule-quote">
        {/* The comment's safe Markdown subset (#2338): React elements only, never HTML (#4331). */}
        <div className="oa-mem-rule-text" data-memory-rule-text="">
          <Markdown body={ruleText} />
        </div>
        <small>
          Global memory · +{ruleChars.toLocaleString("en-US")} chars (
          {currentAlwaysOnChars.toLocaleString("en-US")} &rarr;{" "}
          {nextChars.toLocaleString("en-US")} /{" "}
          {maxAlwaysOnChars.toLocaleString("en-US")} chars)
        </small>
      </div>

      <div className="oa-mem-ask-opts">
        {options.map((o) => {
          const isPicked = picked === o.id;
          return (
            <button
              key={o.id}
              type="button"
              className={`oa-mem-ask-opt${isPicked ? " picked" : ""}`}
              data-memory-ask-opt={o.id}
              aria-pressed={isPicked}
              disabled={
                disabled ||
                isPending ||
                Boolean(o.disabled) ||
                Boolean(unavailableChoices?.includes(o.id))
              }
              onClick={() => void commit(o.id)}
            >
              <span className="oa-mem-ask-opt-top">
                <span>{o.label}</span>
                {isPicked ? (
                  <span className="oa-mem-badge oa-mem-badge-decided">
                    &#10003; You decided
                  </span>
                ) : (
                  o.recommended &&
                  !picked && (
                    <span className="oa-mem-badge oa-mem-badge-rec">
                      Recommended
                    </span>
                  )
                )}
              </span>
              <small>{o.detail}</small>
            </button>
          );
        })}
      </div>

      {error && (
        <p
          role="alert"
          className="m-0 text-[length:var(--oa-text-xs)] text-[var(--oa-danger)]"
          data-memory-ask-error=""
        >
          {error}
        </p>
      )}

      <div className="oa-mem-ask-foot">
        {isPending ? (
          <>
            <span role="status" aria-live="polite" data-memory-ask-pending="">
              Sending your decision...
            </span>
            <span>Personal memory</span>
          </>
        ) : picked ? (
          <>
            <span>
              Decided {decidedWhen ?? when}. {agentName} was told.
            </span>
            {!disabled && (
              <button
                type="button"
                className="oa-mem-link"
                onClick={() => void commit(null)}
              >
                Change
              </button>
            )}
          </>
        ) : (
          <>
            <span>One click confirms. No standalone Decide button.</span>
            <span>Personal memory</span>
          </>
        )}
      </div>
    </section>
  );
}
