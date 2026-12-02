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
} from "./agentRows";
import { StatusBadge } from "./ui";

/** The row's grid: the name, then App, Machine and Status on a wide screen. */
const COLUMNS =
  "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-[var(--oa-space-3)] gap-y-[2px] px-[var(--oa-space-2)] min-[700px]:grid-cols-[minmax(0,1fr)_110px_120px_104px]";

const ROLE_CHIP =
  "flex-none rounded-sm bg-secondary px-[6px] py-[1px] text-[length:var(--oa-text-xs)] font-medium text-muted-foreground";

/** One agent: a button, so the whole row picks it (the panel shows it). */
function Row({
  r,
  selected,
  onSelect,
}: {
  r: AgentRow;
  selected: boolean;
  onSelect: (a: BusAgent) => void;
}) {
  return (
    <li className="min-w-0 border-b last:border-b-0">
      <button
        type="button"
        // The list's rows, for tests and for anyone scripting the page.
        data-agent-row={r.agent.id}
        aria-pressed={selected}
        onClick={() => onSelect(r.agent)}
        className={cn(
          COLUMNS,
          "min-h-[38px] w-full py-[5px] text-left text-[length:var(--oa-text-sm)] text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
          selected && "bg-accent shadow-[inset_2px_0_0_var(--oa-accent)]",
        )}
      >
        <span className="flex min-w-0 flex-col gap-[1px]">
          <span className="flex min-w-0 items-center gap-[6px]">
            <span
              className={cn(
                "min-w-0 truncate font-medium",
                r.unnamed && "italic text-muted-foreground",
              )}
            >
              {r.label}
            </span>
            {r.role && !r.unnamed && (
              <span className={ROLE_CHIP}>{r.role}</span>
            )}
            {r.unnamed && (
              <span className="flex-none text-[length:var(--oa-text-xs)] text-muted-foreground">
                not named yet
              </span>
            )}
          </span>
          {/* A phone has no App or Machine column: the same facts sit here. */}
          <span
            className={`flex flex-wrap items-center gap-x-[6px] ${muted} min-[700px]:hidden`}
          >
            <AppMark
              product={r.agent.product}
              kind={r.agent.kind}
              name={r.app}
              className="size-[12px]"
            />
            {r.app}
            <span aria-hidden="true">·</span>
            <MachineIcon machine={r.machine} />
            {r.machine}
            <span aria-hidden="true">·</span>
            {r.project}
          </span>
          {/* Two sessions with one name on one machine (#3143 pick 5): told
              apart by folder and start time, never by a silent "-2". */}
          {r.dup && (
            <span className={`truncate ${muted}`}>
              {r.folder}
              {r.started && ` · started ${r.started}`}
            </span>
          )}
        </span>
        <span className="hidden min-w-0 min-[700px]:flex min-[700px]:items-center min-[700px]:gap-[6px]">
          <AppMark
            product={r.agent.product}
            kind={r.agent.kind}
            name={r.app}
            className="size-[14px]"
          />
          <span className={`truncate ${muted}`}>{r.app}</span>
        </span>
        <span className="hidden min-w-0 items-center gap-[5px] min-[700px]:flex">
          <MachineIcon machine={r.machine} />
          <span className={`truncate ${muted}`}>{r.machine}</span>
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
          {groupsOfChips.apps.length > 0 && (
            <span className={`ms-[6px] ${muted}`}>App</span>
          )}
          {groupsOfChips.apps.map((c) => (
            <ChipButton
              key={chipId(c.chip)}
              c={c}
              on={chipId(chip) === chipId(c.chip)}
              onClick={() => onChip(c.chip)}
            />
          ))}
          {groupsOfChips.machines.length > 0 && (
            <span className={`ms-[6px] ${muted}`}>Machine</span>
          )}
          {groupsOfChips.machines.map((c) => (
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
                Not named yet
                <span className={`font-normal ${muted}`}>
                  Give each one a name to list it.{" "}
                  <button
                    type="button"
                    className="underline underline-offset-2"
                    onClick={() => onUnnamed(false)}
                  >
                    Hide
                  </button>
                </span>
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
              {unnamed.length} {unnamed.length === 1 ? "agent" : "agents"} not
              named yet
            </button>
          )}
        </div>
      )}
    </div>
  );
}
