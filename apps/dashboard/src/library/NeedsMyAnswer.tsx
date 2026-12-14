// #4339: the "Needs my answer" filter, inside the Filter popover (Leo's pick:
// Option B, State 4 of the Design of Record 5Lw3HREA7YQTeYdD). One toggle,
// the same at the Library root, every folder depth and Search; the URL keeps
// it as `?asks=for_me`.
import type { ArtifactSummary } from "@oa/shared";
import { Popover, PopoverContent, PopoverTrigger } from "@oa/ui/shadcn";
import { CircleCheckBig } from "lucide-react";
import { useState } from "react";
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

const FunnelIcon = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M2.2 3.5h11.6L9.4 8.5v4.1L6.6 14V8.5z" />
  </svg>
);

/**
 * The Filter trigger and popover for a folder (any depth): the same trigger as
 * the Library's, holding the Attention section.
 */
export function AsksFilterPopover({
  on,
  count,
  onToggle,
  label,
}: {
  on: boolean;
  count?: string;
  onToggle: () => void;
  /** The popover's accessible name, e.g. "Filter folder". */
  label: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-asks-filter-trigger=""
          aria-expanded={open}
          className={`libv2-btn libv2-btn-mob-xs${on ? " libv2-btn-warn-soft" : ""}`}
        >
          <FunnelIcon />
          <span>Filter</span>
          {on && (
            <span className="libv2-cnt-badge" data-filter-count="">
              1
            </span>
          )}
          <span aria-hidden="true" className="text-[10px] opacity-75">
            ▾
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        collisionPadding={12}
        className="libv2-popover-host w-auto border-0 bg-transparent p-0 shadow-none"
        aria-label={label}
        data-asks-filter-popover=""
      >
        <div className="libv2-popover libv2-popover-narrow">
          <NeedsMyAnswerSection on={on} count={count} onToggle={onToggle} />
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** The active filter chip with its one-click remove. */
export function NeedsMyAnswerChip({ onClear }: { onClear: () => void }) {
  return (
    <section
      className="libv2-chip-strip"
      aria-label="Active filters"
      data-active-filter-chips=""
    >
      <span className="libv2-active-chip">
        <span className="libv2-active-chip-lbl">{NEEDS_MY_ANSWER}</span>
        <button
          type="button"
          className="libv2-active-chip-rm"
          aria-label={`Remove ${NEEDS_MY_ANSWER}`}
          onClick={onClear}
        >
          ×
        </button>
      </span>
    </section>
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
