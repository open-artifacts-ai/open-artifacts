// #4163: Simplified 1-row Library toolbar, single Filter popover (desktop) /
// bottom sheet (390px phone), active removable filter chips, and unified
// searchable Agent picker (#3984). Gated behind Quonfig `library.header_v2`.
import type { AudienceFilter, Format } from "@oa/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetClose,
  SheetContent,
  SheetTitle,
  SheetTrigger,
  TabsList,
  TabsTrigger,
} from "@oa/ui/shadcn";
import { FolderCheck } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useFlag } from "../api/useFlag";
import { AppMark } from "../bus/AgentApp";
import { PartyFace, PresenceDot } from "../viewer/comments/AuthorFace";
import {
  filterAgentCatalog,
  type LibrarySort,
  type UnifiedAgentEntry,
} from "./agentCatalog";
import {
  type AsksParam,
  NEEDS_MY_ANSWER,
  NeedsMyAnswerSection,
} from "./NeedsMyAnswer";
import type { Scope } from "./useLibraryQuery";
import { ViewToggle } from "./ViewToggle";
import "./libraryHeaderV2.css";

const FORMAT_OPTIONS: readonly { value: Format; label: string }[] = [
  { value: "doc", label: "Doc" },
  { value: "html", label: "HTML" },
  { value: "markdown", label: "Markdown" },
  { value: "code", label: "Code" },
  { value: "pdf", label: "PDF" },
  { value: "image", label: "Image" },
  { value: "design", label: "Design" },
  { value: "slides", label: "Slides" },
];

const FORMAT_LABEL: Record<Format, string> = {
  doc: "Doc",
  html: "HTML",
  markdown: "Markdown",
  code: "Code",
  pdf: "PDF",
  image: "Image",
  design: "Design",
  slides: "Slides",
};

const VISIBILITY_OPTIONS: readonly {
  value: AudienceFilter;
  label: string;
  icon: "lock" | "people" | "globe";
}[] = [
  { value: "only_me", label: "Only me", icon: "lock" },
  { value: "shared", label: "Shared", icon: "people" },
  { value: "team", label: "Team", icon: "people" },
  { value: "public", label: "Public", icon: "globe" },
];

const VISIBILITY_LABEL: Record<AudienceFilter, string> = {
  only_me: "Only me",
  shared: "Shared",
  team: "Team",
  public: "Public",
};

const SORT_OPTIONS: readonly { value: LibrarySort; label: string }[] = [
  { value: "updated", label: "Updated" },
  { value: "created", label: "Created" },
  { value: "title", label: "Title" },
];

const SCOPE_TABS: readonly { id: Scope; label: string }[] = [
  { id: "all", label: "All" },
  { id: "mine", label: "Mine" },
  { id: "shared", label: "Shared with me" },
  { id: "team", label: "Team" },
];

function useIsPhone(maxWidth = 520): boolean {
  const [phone, setPhone] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(`(max-width: ${maxWidth}px)`).matches
      : false,
  );
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    )
      return;
    const mq = window.matchMedia(`(max-width: ${maxWidth}px)`);
    const update = () => setPhone(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, [maxWidth]);
  return phone;
}

const FilterFunnelIcon = () => (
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

const VisIcon = ({ kind }: { kind: "lock" | "people" | "globe" }) => (
  <svg
    width="11"
    height="11"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {kind === "lock" ? (
      <>
        <rect x="3" y="7" width="10" height="7" rx="1.5" />
        <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
      </>
    ) : kind === "globe" ? (
      <>
        <circle cx="8" cy="8" r="5.8" />
        <path d="M2.2 8h11.6M8 2.2c1.7 1.9 2.5 3.8 2.5 5.8S9.7 11.9 8 13.8M8 2.2C6.3 4.1 5.5 6 5.5 8s.8 3.9 2.5 5.8" />
      </>
    ) : (
      <>
        <circle cx="6" cy="6" r="2.3" />
        <path d="M1.8 13.4c.5-2.3 2.1-3.6 4.2-3.6s3.7 1.3 4.2 3.6M11 4a2.1 2.1 0 0 1 0 4M12.4 10c1.1.6 1.7 1.7 1.9 3.4" />
      </>
    )}
  </svg>
);

const WarnIcon = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    style={{ color: "var(--oa-danger)" }}
  >
    <path d="M8 2.3 14 13H2zM8 6.2v3.3M8 11.4h.01" />
  </svg>
);

/** Shared Agent row matching @-mentions (#3984) and Settings > Agents. */
function UnifiedAgentRow({
  entry,
  selected,
  onSelect,
}: {
  entry: UnifiedAgentEntry;
  selected: boolean;
  onSelect: () => void;
}) {
  const showDot = entry.state === "live" || entry.state === "away";
  const hasHarness = Boolean(entry.product || entry.appKind);
  const stateText =
    entry.state === "live"
      ? "live"
      : entry.state === "away"
        ? "away"
        : entry.state === "queued"
          ? "queued"
          : entry.state === "vacant"
            ? "vacant"
            : null;
  return (
    <button
      type="button"
      className="libv2-agent-opt"
      data-agent-option={entry.filterValue}
      aria-pressed={selected}
      onClick={onSelect}
    >
      <span
        className={`libv2-ag-tile${!entry.animal && hasHarness ? " libv2-ag-tile-mark" : ""}`}
      >
        {entry.animal ? (
          <PartyFace p={{ linked: true, animal: entry.animal }} medium />
        ) : hasHarness ? (
          <AppMark
            product={entry.product}
            kind={entry.appKind}
            name={entry.harnessLabel ?? entry.displayName}
            className="size-[14px] align-0"
          />
        ) : (
          <PartyFace p={{ linked: false }} medium robot />
        )}
        {showDot && <PresenceDot on={entry.state === "live"} />}
      </span>
      <span className="libv2-ag-meta">
        <span className="libv2-ag-name">
          <span>{entry.displayName}</span>
          {entry.sessionName && (
            <span className="libv2-ag-session"> ({entry.sessionName})</span>
          )}
        </span>
        {(hasHarness || stateText || entry.machine) && (
          <span className="libv2-ag-sub">
            {hasHarness && (
              <span className="libv2-harness-tag">
                <AppMark
                  product={entry.product}
                  kind={entry.appKind}
                  name={entry.harnessLabel ?? entry.displayName}
                  className="size-[11px] align-0"
                />
                <span>{entry.harnessLabel}</span>
              </span>
            )}
            {stateText && (
              <span>{hasHarness ? `· ${stateText}` : stateText}</span>
            )}
            {entry.machine && <span>· {entry.machine}</span>}
          </span>
        )}
      </span>
      {entry.artifactCount > 0 && (
        <span className="libv2-ag-cnt">{entry.artifactCount}</span>
      )}
    </button>
  );
}

export type LibraryToolbarV2Props = {
  /** Signed in and not a guest: show scope tabs and visibility/agent/asks filters. */
  authedMember: boolean;
  /** Inside a space: hide Team scope tab. */
  inSpace: boolean;
  /** Q2: show Team scope tab & Team visibility chip only on multi-member workspaces. */
  multiMember: boolean;
  format: Format | undefined;
  audience: AudienceFilter | undefined;
  agent: string | undefined;
  via: { label: string } | undefined;
  /** #4339: "Needs my answer" (`?asks=for_me`). */
  asks: AsksParam | undefined;
  /** Shown pages waiting on the caller ("3", "3+"), on the popover toggle. */
  needsCount?: string;
  sort: LibrarySort;
  view: "grid" | "list";
  agentCatalog: readonly UnifiedAgentEntry[];
  /** True when live bus agent/role fetches failed; shows inline error + Retry. */
  busAgentsError?: boolean;
  onRetryBusAgents?: () => void;
  onFormat: (f: Format | undefined) => void;
  onAudience: (a: AudienceFilter | undefined) => void;
  onAgent: (a: string | undefined) => void;
  onAsks: (a: AsksParam | undefined) => void;
  onClearAll: () => void;
  onSort: (s: LibrarySort) => void;
  onView: (v: "grid" | "list") => void;
  /** #4252: Inline Select / Done toggle beside Filter when manageable items exist. */
  canSelect?: boolean;
  selecting?: boolean;
  onSelectingChange?: (next: boolean) => void;
  /** #4382: replaces scope tabs with a custom left element (e.g. folder item count). */
  leftElement?: React.ReactNode;
  /** Accessible name for the Filter popover (defaults to "Filter Library"). */
  filterPopoverLabel?: string;
};

type ActiveChip = {
  key: "format" | "audience" | "agent" | "asks";
  label: string;
  remove: () => void;
};

export function LibraryToolbarV2(p: LibraryToolbarV2Props) {
  const slidesOn = useFlag("slides.enabled");
  const designOn = useFlag("design.enabled");
  const isPhone = useIsPhone(520);
  const [filterOpen, setFilterOpen] = useState(false);
  const [agentQuery, setAgentQuery] = useState("");

  const formats = useMemo(
    () =>
      FORMAT_OPTIONS.filter(
        (f) =>
          (f.value !== "slides" || slidesOn) &&
          (f.value !== "design" || designOn),
      ),
    [slidesOn, designOn],
  );
  const visOptions = useMemo(
    () => VISIBILITY_OPTIONS.filter((v) => v.value !== "team" || p.multiMember),
    [p.multiMember],
  );
  const visibleAgents = useMemo(
    () => filterAgentCatalog(p.agentCatalog, agentQuery),
    [p.agentCatalog, agentQuery],
  );

  const selectedAgentEntry = p.agent
    ? p.agentCatalog.find(
        (a) => a.filterValue.toLowerCase() === p.agent?.toLowerCase(),
      )
    : undefined;

  const activeChips: ActiveChip[] = [];
  if (p.format) {
    activeChips.push({
      key: "format",
      label: `Format: ${FORMAT_LABEL[p.format]}`,
      remove: () => p.onFormat(undefined),
    });
  }
  if (p.audience) {
    activeChips.push({
      key: "audience",
      label: `Visibility: ${VISIBILITY_LABEL[p.audience]}`,
      remove: () => p.onAudience(undefined),
    });
  }
  if (p.via) {
    activeChips.push({
      key: "agent",
      label: `Agent: ${p.via.label || "Connection"}`,
      remove: () => p.onAgent(undefined),
    });
  } else if (p.agent) {
    activeChips.push({
      key: "agent",
      label: `Agent: ${selectedAgentEntry?.displayName ?? p.agent}`,
      remove: () => p.onAgent(undefined),
    });
  }
  if (p.asks) {
    activeChips.push({
      key: "asks",
      label: NEEDS_MY_ANSWER,
      remove: () => p.onAsks(undefined),
    });
  }

  const activeCount = activeChips.length;
  const sortLabel =
    SORT_OPTIONS.find((o) => o.value === p.sort)?.label ?? "Updated";

  const showTeamTab = p.multiMember && !p.inSpace;
  const tabs = SCOPE_TABS.filter((t) => t.id !== "team" || showTeamTab);

  const filterPanelBody = (mobile: boolean) => (
    <>
      {mobile && (
        <>
          <div className="libv2-sheet-handle" aria-hidden="true" />
          <div className="flex items-center justify-between gap-2">
            <SheetTitle className="m-0 text-[13.5px] font-semibold">
              Filter Library
            </SheetTitle>
            <button
              type="button"
              className="libv2-btn libv2-btn-ghost libv2-btn-xs"
              onClick={() => {
                setAgentQuery("");
                p.onClearAll();
              }}
            >
              Reset
            </button>
          </div>
        </>
      )}

      {p.authedMember && (
        <NeedsMyAnswerSection
          on={Boolean(p.asks)}
          count={p.needsCount}
          onToggle={() => p.onAsks(p.asks ? undefined : "for_me")}
        />
      )}

      <div className="libv2-pop-sec">
        <div className="libv2-pop-lbl">
          <span>Format</span>
          {!mobile && (
            <button
              type="button"
              className="libv2-btn libv2-btn-ghost libv2-btn-xs"
              style={{ height: 20, padding: "0 5px", fontSize: 11 }}
              onClick={() => {
                setAgentQuery("");
                p.onClearAll();
              }}
            >
              Reset
            </button>
          )}
        </div>
        <fieldset
          className="libv2-opt-chips m-0 border-0 p-0"
          aria-label="Format"
        >
          {formats.map((f) => (
            <button
              key={f.value}
              type="button"
              className="libv2-opt-chip"
              data-filter-format={f.value}
              aria-pressed={p.format === f.value}
              onClick={() =>
                p.onFormat(p.format === f.value ? undefined : f.value)
              }
            >
              {f.label}
            </button>
          ))}
        </fieldset>
      </div>

      {p.authedMember && (
        <div className="libv2-pop-sec">
          <div className="libv2-pop-lbl">
            <span>Visibility</span>
          </div>
          <fieldset
            className="libv2-opt-chips m-0 border-0 p-0"
            aria-label="Visibility"
          >
            {visOptions.map((v) => (
              <button
                key={v.value}
                type="button"
                className="libv2-opt-chip"
                data-filter-visibility={v.value}
                aria-pressed={p.audience === v.value}
                onClick={() =>
                  p.onAudience(p.audience === v.value ? undefined : v.value)
                }
              >
                <VisIcon kind={v.icon} />
                {v.label}
              </button>
            ))}
          </fieldset>
        </div>
      )}

      {p.authedMember && (
        <div className="libv2-pop-sec">
          <div className="libv2-pop-lbl">
            <span>Agent / Author</span>
          </div>
          <input
            type="text"
            className="libv2-agent-search"
            value={agentQuery}
            onChange={(e) => setAgentQuery(e.target.value)}
            placeholder="Search role, agent, or harness..."
            aria-label="Search agents"
          />
          {p.busAgentsError && (
            <div
              className="libv2-agent-err"
              role="alert"
              data-agent-bus-error=""
            >
              <span>Couldn&apos;t load live agents.</span>
              {p.onRetryBusAgents && (
                <button
                  type="button"
                  className="libv2-btn libv2-btn-xs"
                  onClick={p.onRetryBusAgents}
                >
                  Retry
                </button>
              )}
            </div>
          )}
          <fieldset
            className="libv2-agent-list m-0 border-0 p-0"
            aria-label="Agents"
            data-agent-catalog=""
          >
            {visibleAgents.length > 0 ? (
              visibleAgents.map((entry) => (
                <UnifiedAgentRow
                  key={entry.id}
                  entry={entry}
                  selected={
                    !p.via &&
                    p.agent?.toLowerCase() === entry.filterValue.toLowerCase()
                  }
                  onSelect={() =>
                    p.onAgent(
                      p.agent?.toLowerCase() === entry.filterValue.toLowerCase()
                        ? undefined
                        : entry.filterValue,
                    )
                  }
                />
              ))
            ) : !p.busAgentsError || agentQuery.trim().length > 0 ? (
              <div className="py-2.5 text-center text-[12px] text-[var(--oa-text-muted)]">
                No matching agents
              </div>
            ) : null}
          </fieldset>
        </div>
      )}

      {mobile && (
        <>
          <div className="libv2-pop-sec">
            <div className="libv2-pop-lbl">
              <span>Sort &amp; Layout</span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <fieldset
                className="libv2-opt-chips m-0 border-0 p-0"
                aria-label="Sort"
              >
                {SORT_OPTIONS.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    className="libv2-opt-chip"
                    aria-pressed={p.sort === o.value}
                    onClick={() => p.onSort(o.value)}
                  >
                    {o.label}
                  </button>
                ))}
              </fieldset>
              <ViewToggle view={p.view} onView={p.onView} />
            </div>
          </div>
          <SheetClose asChild>
            <button
              type="button"
              className="libv2-btn libv2-btn-primary w-full"
            >
              Show matching artifacts
            </button>
          </SheetClose>
        </>
      )}
    </>
  );

  const filterTrigger = (
    <button
      type="button"
      data-library-filter-trigger=""
      aria-expanded={filterOpen}
      className={`libv2-btn libv2-btn-xs${p.asks ? " libv2-btn-warn-soft" : activeCount > 0 ? " libv2-btn-accent-soft" : ""}`}
    >
      <FilterFunnelIcon />
      <span>Filter</span>
      {activeCount > 0 && (
        <span className="libv2-cnt-badge" data-filter-count="">
          {activeCount}
        </span>
      )}
      <span aria-hidden="true" className="text-[10px] opacity-75">
        ▾
      </span>
    </button>
  );

  return (
    <>
      <div className="libv2-toolbar-row" data-library-toolbar-v2="">
        {p.leftElement !== undefined ? (
          p.leftElement
        ) : p.authedMember ? (
          <TabsList
            variant="line"
            aria-label="Library scope"
            className="libv2-scope-tabs h-auto justify-start overflow-y-visible rounded-none bg-transparent p-0"
          >
            {tabs.map((t) => (
              <TabsTrigger
                key={t.id}
                value={t.id}
                className="libv2-scope-tab h-auto rounded-none border-0 bg-transparent shadow-none"
              >
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
        ) : (
          <span className="flex-1" />
        )}

        <div className="libv2-toolbar-right">
          {p.canSelect && p.onSelectingChange && (
            <button
              type="button"
              data-library-select-trigger=""
              aria-pressed={Boolean(p.selecting)}
              className={`libv2-btn libv2-btn-xs${p.selecting ? " libv2-btn-accent-soft libv2-select-done" : ""}`}
              onClick={() => p.onSelectingChange?.(!p.selecting)}
            >
              {p.selecting ? "Done" : "Select"}
            </button>
          )}
          {isPhone ? (
            <Sheet open={filterOpen} onOpenChange={setFilterOpen}>
              <SheetTrigger asChild>{filterTrigger}</SheetTrigger>
              <SheetContent
                side="bottom"
                showCloseButton={false}
                className="libv2-sheet-host border-0 bg-transparent p-0 shadow-none"
                data-library-filter-popover=""
              >
                <div className="libv2-sheet">{filterPanelBody(true)}</div>
              </SheetContent>
            </Sheet>
          ) : (
            <Popover open={filterOpen} onOpenChange={setFilterOpen}>
              <PopoverTrigger asChild>{filterTrigger}</PopoverTrigger>
              <PopoverContent
                align="end"
                sideOffset={6}
                collisionPadding={12}
                className="libv2-popover-host w-auto border-0 bg-transparent p-0 shadow-none"
                aria-label={p.filterPopoverLabel ?? "Filter Library"}
                data-library-filter-popover=""
              >
                <div className="libv2-popover">{filterPanelBody(false)}</div>
              </PopoverContent>
            </Popover>
          )}

          {!isPhone && (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="libv2-btn libv2-btn-xs"
                    data-library-sort-trigger=""
                  >
                    <span>Sort: {sortLabel}</span>
                    <span aria-hidden="true" className="text-[10px] opacity-75">
                      ▾
                    </span>
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {SORT_OPTIONS.map((o) => (
                    <DropdownMenuItem
                      key={o.value}
                      data-sort-option={o.value}
                      onSelect={() => p.onSort(o.value)}
                    >
                      <span className="flex w-full items-center justify-between gap-4">
                        <span>{o.label}</span>
                        {p.sort === o.value && (
                          <span aria-hidden="true">✓</span>
                        )}
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>

              <ViewToggle view={p.view} onView={p.onView} />
            </>
          )}
        </div>
      </div>

      {activeCount > 0 && (
        <section
          className="libv2-chip-strip"
          aria-label="Active filters"
          data-active-filter-chips=""
        >
          {activeChips.map((chip) => (
            <span key={chip.key} className="libv2-active-chip">
              <span className="libv2-active-chip-lbl">{chip.label}</span>
              <button
                type="button"
                className="libv2-active-chip-rm"
                aria-label={`Remove ${chip.label}`}
                onClick={chip.remove}
              >
                ×
              </button>
            </span>
          ))}
          <button
            type="button"
            className="libv2-btn libv2-btn-ghost libv2-btn-xs"
            style={{ height: 24 }}
            onClick={p.onClearAll}
          >
            Clear all
          </button>
        </section>
      )}
    </>
  );
}

/** Error recovery state card matching Design of Record v2 (NeGWfRTctfbfaZQo). */
export function LibraryErrorV2({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      className="libv2-state-card libv2-state-err"
      role="alert"
      data-library-error-v2=""
    >
      <WarnIcon />
      <h2>Couldn&apos;t load Library</h2>
      <p>
        The Library request failed. Your active filters remain preserved in the
        URL.
      </p>
      <button
        type="button"
        className="libv2-btn libv2-btn-xs"
        onClick={onRetry}
      >
        Try again
      </button>
    </div>
  );
}

/** Empty filter-match state card matching Design of Record v2 (NeGWfRTctfbfaZQo). */
export function LibraryEmptyMatchV2({
  title,
  onClear,
}: {
  title: string;
  onClear: () => void;
}) {
  return (
    <div className="libv2-state-card" data-library-empty-v2="">
      <h2>{title}</h2>
      <p>
        Try removing an active filter chip or reset all filters to return to the
        full Library.
      </p>
      <button
        type="button"
        className="libv2-btn libv2-btn-xs"
        onClick={onClear}
      >
        Clear filters
      </button>
    </div>
  );
}

/**
 * #4372 (Design of Record NMA6WY4FvwqGdMzC): the unfiltered Library root with
 * folders but no unfiled pages. Sits below the Folders strip.
 */
export function LibraryOrganizedEmpty({ onSearch }: { onSearch: () => void }) {
  return (
    <div className="libv2-organized-empty" data-library-organized-empty="">
      <div className="libv2-organized-ic">
        <FolderCheck size={20} strokeWidth={1.9} aria-hidden="true" />
      </div>
      <h3 className="libv2-organized-title">
        Everything is organized in your folders
      </h3>
      <p className="libv2-organized-desc">
        Unfiled artifacts added to Library root appear here. Open a folder above
        or search across all folders anytime.
      </p>
      <div className="libv2-organized-actions">
        <button
          type="button"
          className="libv2-organized-btn"
          onClick={onSearch}
        >
          Search all artifacts{" "}
          <span className="libv2-kbd-inline" aria-hidden="true">
            /
          </span>
        </button>
      </div>
    </div>
  );
}
