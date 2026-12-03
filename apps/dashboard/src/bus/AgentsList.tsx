// #3533 slice 2: the agent list. Full width, one line per agent, a search box
// and filter chips, and the rows grouped by project (mockup tajqieSRhov2WcKy,
// screen 1). Unnamed sessions wait behind a toggle (#3143 pick 4) and a
// session that closed is never listed as Live (#3192).
import type { BusAgent } from "@oa/shared";
import { cn, Input } from "@oa/ui/shadcn";
import { useId } from "react";
import { muted } from "../settings/ui";
import { AppMark, MachineIcon } from "./AgentApp";
import {
  type AgentRow,
  type Chip,
  type ChipCount,
  chipId,
  chipsAfter,
  type Group,
  roleChip,
  statusLine,
  unnamedToggle,
} from "./agentRows";
import { StatusBadge } from "./ui";

/**
 * The row's grid: the name, then App, Machine and Status on a wide screen.
 * With the rail the list's column is about 480 wide, so #3533 option C's rows
 * keep the app and the machine under the name instead of in columns.
 */
const COLUMNS = (compact: boolean) =>
  compact
    ? "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-[var(--oa-space-3)] gap-y-[2px] px-[var(--oa-space-2)]"
    : "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-[var(--oa-space-3)] gap-y-[2px] px-[var(--oa-space-2)] min-[700px]:grid-cols-[minmax(0,1fr)_110px_120px_104px]";

/** A phone's row facts; with the rail, every width is a phone's width. */
const FACTS = "flex flex-wrap items-center gap-x-[6px]";

const ROLE_CHIP =
  "flex-none rounded-sm bg-secondary px-[6px] py-[1px] text-[length:var(--oa-text-xs)] font-medium text-muted-foreground";

/**
 * A row that holds a role is named by that role (#3533 option C: "Names said
 * twice"), so the chip that used to repeat the name is a small mark now. Its
 * title, and the panel's Role line, still say it in words.
 */
function RoleMark({ role }: { role: string }) {
  return (
    <svg
      role="img"
      aria-label={`Holds the role ${role}`}
      viewBox="0 0 12 12"
      className="inline-block size-[11px] flex-none align-[-1px] text-muted-foreground"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
    >
      <title>{`Holds the role ${role}`}</title>
      <path d="M6 1.6l1.2 2.5 2.8.4-2 1.9.5 2.7L6 8l-2.5 1.1.5-2.7-2-1.9 2.8-.4z" />
    </svg>
  );
}

/** One agent: a button, so the whole row picks it (the panel shows it). */
function Row({
  r,
  selected,
  onSelect,
  compact,
}: {
  r: AgentRow;
  selected: boolean;
  onSelect: (a: BusAgent) => void;
  /** No room for the App and Machine columns: they sit under the name. */
  compact: boolean;
}) {
  const chipRole = roleChip(r);
  return (
    <li className="min-w-0 border-b last:border-b-0">
      <button
        type="button"
        // The list's rows, for tests and for anyone scripting the page.
        data-agent-row={r.agent.id}
        aria-pressed={selected}
        onClick={() => onSelect(r.agent)}
        className={cn(
          COLUMNS(compact),
          "min-h-[38px] w-full py-[5px] text-left text-[length:var(--oa-text-sm)] text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
          selected && "bg-accent shadow-[inset_2px_0_0_var(--oa-accent)]",
        )}
      >
        <span className="flex min-w-0 flex-col gap-[1px]">
          <span className="flex min-w-0 items-center gap-[6px]">
            <span
              className={cn(
                "min-w-0 truncate font-medium",
                // #3533 option C: an unnamed session is calm, not italic.
                r.unnamed && "text-muted-foreground",
              )}
            >
              {r.label}
            </span>
            {r.role && !r.unnamed && <RoleMark role={r.role} />}
            {/* A role that is not the name it goes by still shows as a chip. */}
            {chipRole && <span className={ROLE_CHIP}>{chipRole}</span>}
            {r.unnamed && (
              <span className="flex-none text-[length:var(--oa-text-xs)] text-muted-foreground">
                not named yet
              </span>
            )}
          </span>
          {/* The row's second line: what this agent is doing (#3533 option C).
              Live, Away 3 h, Queued or Waiting for your OK, then its own
              words when it reported any. */}
          <span className={`min-w-0 truncate ${muted}`}>{statusLine(r)}</span>
          {/* App, machine and project: the rail and the panel list them at every
              width, so the row keeps them on one muted line instead of two
              columns, and only where there is no column for them. */}
          <span
            className={`${FACTS} ${muted} ${compact ? "" : "min-[700px]:hidden"}`}
          >
            <AppMark
              product={r.agent.product}
              kind={r.agent.kind}
              name={r.app}
              className="size-[12px]"
            />
            {r.app}
            <span aria-hidden="true">·</span>
            <MachineIcon machine={r.machineShort} />
            {r.machineShort}
            <span aria-hidden="true">·</span>
            {r.project}
          </span>
          {/* Two sessions with one name on one machine (#3143 pick 5): told
              apart by folder and start time, never by a silent "-2". */}
          {r.dup && (
            <span className={`truncate ${muted}`}>
              {r.folderShort}
              {r.started && ` · started ${r.started}`}
            </span>
          )}
        </span>
        <span
          className={
            compact
              ? "hidden"
              : "hidden min-w-0 min-[700px]:flex min-[700px]:items-center min-[700px]:gap-[6px]"
          }
        >
          <AppMark
            product={r.agent.product}
            kind={r.agent.kind}
            name={r.app}
            className="size-[14px]"
          />
          <span className={`truncate ${muted}`}>{r.app}</span>
        </span>
        <span
          className={
            compact
              ? "hidden"
              : "hidden min-w-0 items-center gap-[5px] min-[700px]:flex"
          }
        >
          <MachineIcon machine={r.machineShort} />
          <span className={`truncate ${muted}`}>{r.machineShort}</span>
        </span>
        <span className="justify-self-end">
          <StatusBadge
            status={r.status.status}
            text={r.status.text}
            title={r.status.title}
          />
        </span>
      </button>
    </li>
  );
}

function ChipButton({
  c,
  on,
  onClick,
}: {
  c: ChipCount;
  on: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        "inline-flex h-[28px] flex-none items-center gap-[6px] rounded-full border px-[11px] text-[length:var(--oa-text-xs)] font-medium whitespace-nowrap",
        "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-ring",
        on
          ? "border-foreground bg-foreground text-background"
          : "border-border text-muted-foreground hover:text-foreground",
      )}
    >
      {c.label}
      <span
        className={cn(
          "tabular-nums",
          on ? "text-background opacity-70" : "text-muted-foreground",
        )}
      >
        {c.count}
      </span>
    </button>
  );
}

export function AgentsList({
  groups,
  counts,
  chip,
  onChip,
  q,
  onQ,
  unnamed,
  unnamedOpen,
  onUnnamed,
  selectedId,
  onSelect,
  scopeName,
  onClearScope,
  rail,
}: {
  groups: Group[];
  counts: ChipCount[];
  chip: Chip;
  onChip: (c: Chip) => void;
  q: string;
  onQ: (v: string) => void;
  /** The unnamed rows behind the toggle. */
  unnamed: AgentRow[];
  unnamedOpen: boolean;
  onUnnamed: (open: boolean) => void;
  selectedId: string | null;
  onSelect: (a: BusAgent) => void;
  /** The project `?in=` scopes the list to, if any. */
  scopeName?: string;
  onClearScope?: () => void;
  /**
   * The rail is showing: it lists every project, machine and app, so the chip
   * row keeps the three status chips and doesn't say the same lists twice.
   * The same selection, one control per idea (#3533 option C).
   */
  rail?: boolean;
}) {
  const head = useId();
  const groupsOfChips = chipsAfter(counts);
  const shownCount = groups.reduce((n, g) => n + g.rows.length, 0);
  return (
    <div className="grid min-w-0 content-start gap-[var(--oa-space-2)]">
      <div className="flex flex-wrap items-center gap-[6px]">
        <Input
          type="search"
          aria-label="Find an agent"
          placeholder="Find an agent"
          value={q}
          onChange={(e) => onQ(e.target.value)}
          className="h-[30px] w-[240px] max-w-full text-[length:var(--oa-text-sm)] md:text-[length:var(--oa-text-sm)]"
        />
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own border and legend */}
        <div
          role="group"
          aria-label="Filter agents"
          className="flex flex-wrap items-center gap-[6px]"
        >
          {scopeName && onClearScope && (
            <button
              type="button"
              aria-pressed={true}
              onClick={onClearScope}
              className="inline-flex h-[28px] flex-none items-center gap-[6px] rounded-full border border-foreground bg-foreground px-[11px] text-[length:var(--oa-text-xs)] font-medium whitespace-nowrap text-background"
            >
              {scopeName}
              <span aria-hidden="true">×</span>
            </button>
          )}
          {groupsOfChips.fixed.map((c) => (
            <ChipButton
              key={chipId(c.chip)}
              c={c}
              on={chipId(chip) === chipId(c.chip)}
              onClick={() => onChip(c.chip)}
            />
          ))}
          {!rail && groupsOfChips.apps.length > 0 && (
            <span className={`ms-[6px] ${muted}`}>App</span>
          )}
          {!rail &&
            groupsOfChips.apps.map((c) => (
              <ChipButton
                key={chipId(c.chip)}
                c={c}
                on={chipId(chip) === chipId(c.chip)}
                onClick={() => onChip(c.chip)}
              />
            ))}
          {!rail && groupsOfChips.machines.length > 0 && (
            <span className={`ms-[6px] ${muted}`}>Machine</span>
          )}
          {!rail &&
            groupsOfChips.machines.map((c) => (
              <ChipButton
                key={chipId(c.chip)}
                c={c}
                on={chipId(chip) === chipId(c.chip)}
                onClick={() => onChip(c.chip)}
              />
            ))}
        </div>
      </div>
      {shownCount === 0 ? (
        <p
          className={`m-0 px-[var(--oa-space-2)] py-[var(--oa-space-4)] ${muted}`}
        >
          No agent matches. Clear the search or pick All.
        </p>
      ) : (
        <div className="grid min-w-0 gap-[var(--oa-space-2)]">
          {groups.map((g) => (
            <section
              key={g.project}
              aria-labelledby={`${head}-${g.project}`}
              className="grid min-w-0 gap-[2px]"
            >
              <h2
                id={`${head}-${g.project}`}
                className="m-0 flex items-baseline gap-[8px] px-[var(--oa-space-2)] pt-[var(--oa-space-2)] text-[length:var(--oa-text-sm)] font-semibold"
              >
                {g.project}
                <span className={`font-normal ${muted}`}>
                  {g.rows.length} {g.rows.length === 1 ? "agent" : "agents"} now
                </span>
              </h2>
              <ul
                aria-label={`Agents in ${g.project}`}
                className="m-0 list-none p-0"
              >
                {g.rows.map((r) => (
                  <Row
                    key={r.agent.id}
                    r={r}
                    selected={r.agent.id === selectedId}
                    onSelect={onSelect}
                    compact={!!rail}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      {unnamed.length > 0 && (
        <div className="grid min-w-0 gap-[2px] px-[var(--oa-space-2)]">
          {unnamedOpen ? (
            <>
              <h2 className="m-0 flex flex-wrap items-baseline gap-[8px] pt-[var(--oa-space-2)] text-[length:var(--oa-text-sm)] font-semibold">
                <button
                  type="button"
                  className="text-left underline underline-offset-2"
                  onClick={() => onUnnamed(false)}
                >
                  {unnamedToggle(unnamed.length, true)}
                </button>
              </h2>
              <ul
                aria-label="Agents not named yet"
                className="m-0 list-none p-0"
              >
                {unnamed.map((r) => (
                  <Row
                    key={r.agent.id}
                    r={r}
                    selected={r.agent.id === selectedId}
                    onSelect={onSelect}
                    compact={!!rail}
                  />
                ))}
              </ul>
            </>
          ) : (
            <button
              type="button"
              className={`w-fit text-left underline underline-offset-2 ${muted}`}
              onClick={() => onUnnamed(true)}
            >
              {unnamedToggle(unnamed.length)}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
