// #4339: the "Needs my answer" filter, inside the Filter popover (Leo's pick:
// Option B, State 4 of the Design of Record 5Lw3HREA7YQTeYdD). One toggle,
// the same at the Library root, every folder depth and Search; the URL keeps
// it as `?asks=for_me`.
import type { ArtifactSummary } from "@oa/shared";
import { CircleCheckBig } from "lucide-react";
import "./libraryHeaderV2.css";

export const NEEDS_MY_ANSWER = "Needs my answer";

/** The URL value for the filter, the same param the server reads. */
export type AsksParam = "for_me";

/** `?asks=for_me` (or the older `?filter=needs_answer`) turns the filter on. */
export const readAsksParam = (s: {
  asks?: unknown;
  filter?: unknown;
}): AsksParam | undefined =>
  s.asks === "for_me" || s.filter === "needs_answer" ? "for_me" : undefined;

/**
 * How many shown pages wait on the caller: "3", or "3+" while more pages are
 * still to load. Undefined when nothing loaded carries the count.
 */
export function needsCount(
  items: readonly Pick<ArtifactSummary, "asksForYou">[],
  more: boolean,
): string {
  const n = items.filter((a) => (a.asksForYou ?? 0) > 0).length;
  return `${n}${more ? "+" : ""}`;
}

/** The popover's Attention section: one toggle row with the live count. */
export function NeedsMyAnswerSection({
  on,
  count,
  onToggle,
}: {
  on: boolean;
  count?: string;
  onToggle: () => void;
}) {
  return (
    <div className="libv2-pop-sec" data-attention-section="">
      <div className="libv2-pop-lbl">
        <span>Attention</span>
      </div>
      <button
        type="button"
        className="libv2-needs-toggle"
        aria-pressed={on}
        data-needs-answer-toggle=""
        onClick={onToggle}
      >
        <span>{NEEDS_MY_ANSWER}</span>
        {count !== undefined && (
          <span className="libv2-needs-cnt" data-needs-count="">
            {count}
          </span>
        )}
      </button>
    </div>
  );
}

/** The calm all-caught-up card when nothing here waits on the caller. */
export function NeedsMyAnswerEmpty({
  where,
  onClear,
}: {
  /** The folder's name, or "Library". */
  where: string;
  onClear: () => void;
}) {
  return (
    <div
      className="libv2-state-card libv2-needs-empty"
      data-needs-answer-empty=""
    >
      <span className="libv2-needs-empty-ic" aria-hidden="true">
        <CircleCheckBig className="size-5" />
      </span>
      <h2>Nothing needs your answer in {where}</h2>
      <p>
        All asks here have been answered. Clear the filter to view everything in{" "}
        {where}.
      </p>
      <button type="button" className="libv2-btn" onClick={onClear}>
        Clear filter
      </button>
    </div>
  );
}
