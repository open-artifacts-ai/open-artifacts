import type { InboxSearchScope } from "@oa/shared";
import { CircleCheck, Search } from "lucide-react";

// Title and metadata widths in the locked #4617 row pattern.
const widths = [
  ["76%", 152],
  ["62%", 184],
  ["84%", 136],
  ["58%", 168],
  ["70%", 144],
] as const;

export function InboxSkeleton({ phone }: { phone: boolean }) {
  return (
    <div role="status" data-inbox-loading="">
      <span className="oa-sr">Loading inbox items...</span>
      {widths.slice(0, phone ? 4 : 5).map(([title, meta]) => (
        <div className="oa-ib-skel-row" key={title} aria-hidden="true">
          <div className="oa-ib-sk-check oa-ib-shimmer" />
          <div className="oa-ib-sk-avatar oa-ib-shimmer" />
          <div className="oa-ib-sk-lines">
            <div
              className="oa-ib-sk-title oa-ib-shimmer"
              style={{ width: title }}
            />
            <div className="oa-ib-sk-meta">
              <div className="oa-ib-sk-pill oa-ib-shimmer" />
              <div
                className="oa-ib-sk-sub oa-ib-shimmer"
                style={{ width: meta }}
              />
            </div>
          </div>
          <div className="oa-ib-sk-action oa-ib-shimmer" />
        </div>
      ))}
    </div>
  );
}

export function InboxEmpty({
  query,
  scope,
  historySearch,
  onClear,
}: {
  query: string;
  scope: InboxSearchScope;
  historySearch: boolean;
  onClear: () => void;
}) {
  const title =
    scope === "updates"
      ? "You’re all caught up."
      : "Nothing is waiting on you.";
  return (
    <div data-inbox-empty="" className="oa-ib-empty">
      {query ? (
        <>
          {historySearch ? (
            <>
              <h3>No matching results</h3>
              <p>Try fewer words or clear the filters.</p>
            </>
          ) : (
            <>
              <span className="oa-ib-empty-icon" aria-hidden="true">
                <Search size={20} />
              </span>
              <h3>No inbox items match "{query}"</h3>
              <p>
                Try broadening your search terms or clearing active filters.
              </p>
            </>
          )}
          <button
            type="button"
            className="oa-ib-btn"
            data-inbox-clear-filters=""
            onClick={onClear}
          >
            Clear filters
          </button>
        </>
      ) : (
        <>
          <span className="oa-ib-empty-icon caught-up" aria-hidden="true">
            <CircleCheck size={20} />
          </span>
          <h3>{title}</h3>
        </>
      )}
    </div>
  );
}
