// #3533 option C: the project rail. Leo's pick, 2026-12-03: "A left rail of
// projects, machines and apps; the list shows one project at a time" (mockup
// JYp9pz9P4i6ckiDu v3, ask thread MTJgmfJntajacAAX).
//
// One selection runs the page: a rail item and a filter chip are the same
// `Chip`, so picking in either place lights both. The rail is navigation, not a
// second layout: the list and the details panel are the ones #3607 built.
//
// On a phone the rail would eat the list, so it becomes one picker line at the
// top: a select, the same items, no column (#3533 option C's phone shape).

import { cn } from "@oa/ui/shadcn";
import { muted } from "../settings/ui";
import {
  type RailBlock,
  type RailItem,
  railBlocks,
  railIsFlat,
  railIsOn,
} from "./agentRailModel";
import type { AgentRow, Chip } from "./agentRows";
import { chipId } from "./agentRows";

const ITEM =
  "flex min-w-0 w-full items-center gap-[8px] rounded-md px-[8px] py-[5px] text-left text-[length:var(--oa-text-sm)] text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-ring";

const ON = "bg-accent font-medium shadow-[inset_0_0_0_1px_var(--oa-border)]";

function Item({
  item,
  chip,
  onPick,
}: {
  item: RailItem;
  chip: Chip;
  onPick: (c: Chip) => void;
}) {
  const on = railIsOn(item, chip);
  return (
    <li className="min-w-0">
      <button
        type="button"
        data-rail-item={chipId(item.chip)}
        data-rail-on={on ? "" : undefined}
        aria-pressed={on}
        // The count is in the name, so it reads as "OpenCode (1)" and never as
        // the same string the filter chip above already has.
        aria-label={`${item.label} (${item.count})`}
        title={item.title}
        onClick={() => onPick(item.chip)}
        className={cn(ITEM, on && ON)}
      >
        <span className="min-w-0 truncate">{item.label}</span>
        <span
          className={cn(
            "ms-auto flex-none tabular-nums text-[length:var(--oa-text-xs)]",
            muted,
          )}
        >
          {item.count}
        </span>
      </button>
    </li>
  );
}

function Block({
  block,
  chip,
  onPick,
}: {
  block: RailBlock;
  chip: Chip;
  onPick: (c: Chip) => void;
}) {
  return (
    <div className="grid min-w-0 gap-[2px]">
      <h2
        className={cn(
          "m-0 px-[8px] pt-[var(--oa-space-2)] pb-[2px] text-[length:var(--oa-text-xs)] font-semibold tracking-[0.07em] uppercase",
          muted,
        )}
      >
        {block.title}
      </h2>
      <ul className="m-0 grid list-none gap-[1px] p-0">
        {[block.all, ...block.items].map((i) => (
          <Item key={chipId(i.chip)} item={i} chip={chip} onPick={onPick} />
        ))}
      </ul>
    </div>
  );
}

/** The rail: a column at 1024 and wider, a picker line below it. */
export function AgentRail({
  rows,
  chip,
  onChip,
}: {
  /** Every named row in view: the rail's counts, before the chip and search. */
  rows: readonly AgentRow[];
  chip: Chip;
  onChip: (c: Chip) => void;
}) {
  const blocks = railBlocks(rows);
  // Nothing to navigate: one project, one machine, one app.
  if (railIsFlat(rows)) return null;
  return (
    <>
      <nav
        aria-label="Agents by project, machine and app"
        className="hidden min-w-0 content-start gap-[var(--oa-space-1)] min-[1024px]:grid"
      >
        {blocks.map((b) => (
          <Block key={b.title} block={b} chip={chip} onPick={onChip} />
        ))}
      </nav>
      {/* A phone keeps one line for the picker, so the list keeps the page. */}
      <div className="min-w-0 min-[1024px]:hidden">
        <label className="grid min-w-0 gap-[2px]">
          <span className={cn("text-[length:var(--oa-text-xs)]", muted)}>
            Project, machine or app
          </span>
          <select
            aria-label="Show agents from"
            value={chipId(chip)}
            onChange={(e) => {
              const found = blocks
                .flatMap((b) => [b.all, ...b.items])
                .find((i) => chipId(i.chip) === e.target.value);
              if (found) onChip(found.chip);
            }}
            className="h-[30px] w-full min-w-0 rounded-md border border-border bg-transparent px-[8px] text-[length:var(--oa-text-sm)] text-foreground"
          >
            {blocks.map((b) => (
              <optgroup key={b.title} label={b.title}>
                {[b.all, ...b.items].map((i) => (
                  <option key={chipId(i.chip)} value={chipId(i.chip)}>
                    {i.label} ({i.count})
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
      </div>
    </>
  );
}
