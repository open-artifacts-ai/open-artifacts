// #3533 option C, the project rail's model. Leo's pick, 2026-12-03: "A left
// rail of projects, machines and apps; the list shows one project at a time"
// (mockup JYp9pz9P4i6ckiDu v3, ask thread MTJgmfJntajacAAX, typed pick).
//
// This file is the plain-data half of the rail, and its name says so: it must
// never share a name, ignoring case, with a sibling module. `agentRail.ts` sat
// beside `AgentRail.tsx` and a case-insensitive filesystem (macOS) resolved
// `./AgentRail` to this file, so /agents rendered blank there. Refs #3663.
//
// The rail is the page's filter, not a second navigation model: every item it
// lists carries the same `Chip` the filter row already uses, so a rail item and
// a chip are the same selection seen twice, and a person can use either.
//
// Plain data in, plain data out, so the rail's order, counts and grouping are
// unit-tested without a browser.
import type { AgentRow, Chip } from "./agentRows";
import { chipId } from "./agentRows";
import { shortMachine } from "./format";

export type RailBlock = {
  /** "Projects", "Machines", "Apps". */
  title: string;
  /** "All projects", "Any machine", "Any app": the block's own off switch. */
  all: RailItem;
  items: RailItem[];
};

export type RailItem = {
  chip: Chip;
  /** What the item says: the project's short name, the machine, the app. */
  label: string;
  /** Full label, for a title: a machine's untrimmed host (#3533 option C). */
  title?: string;
  /** How many agents in view the item holds now. */
  count: number;
};

const A_TO_Z = (a: string, b: string) => a.localeCompare(b, "en");

/** The rows a block counts: the same rows the list's chips count. */
const countBy = (rows: readonly AgentRow[], f: (r: AgentRow) => boolean) =>
  rows.filter(f).length;

/** One block: its own "all" item, then one item per value, A to Z. */
function block(
  rows: readonly AgentRow[],
  title: string,
  allLabel: string,
  values: readonly { value: string; label: string; title?: string }[],
  holds: (r: AgentRow, value: string) => boolean,
  chipOf: (value: string) => Chip,
): RailBlock {
  return {
    title,
    all: { chip: { kind: "all" }, label: allLabel, count: rows.length },
    items: values.map(({ value, label, title: t }) => ({
      chip: chipOf(value),
      label,
      ...(t && t !== label && { title: t }),
      count: countBy(rows, (r) => holds(r, value)),
    })),
  };
}

/**
 * The rail's three blocks, from the rows in view: projects, then machines, then
 * apps, each A to Z with the agents it holds now. The "All" items are first, so
 * every block can be turned off where it was turned on.
 */
export function railBlocks(rows: readonly AgentRow[]): RailBlock[] {
  const projects = [...new Set(rows.map((r) => r.project))].sort(A_TO_Z);
  // The rail shows the short machine name and matches the full label, so two
  // hosts in two domains stay one item each.
  const machines = new Map<string, string>();
  for (const r of rows) machines.set(r.machine, shortMachine(r.machine));
  const apps = [...new Set(rows.map((r) => r.app))].sort(A_TO_Z);
  return [
    block(
      rows,
      "Projects",
      "All projects",
      projects.map((p) => ({ value: p, label: p })),
      (r, v) => r.project === v,
      (value): Chip => ({ kind: "project", value }),
    ),
    block(
      rows,
      "Machines",
      "Any machine",
      [...machines.entries()]
        .map(([value, label]) => ({ value, label, title: value }))
        .sort((a, b) => A_TO_Z(a.label, b.label)),
      (r, v) => r.machine === v,
      (value): Chip => ({ kind: "machine", value }),
    ),
    block(
      rows,
      "Apps",
      "Any app",
      apps.map((a) => ({ value: a, label: a })),
      (r, v) => r.app === v,
      (value): Chip => ({ kind: "app", value }),
    ),
  ];
}

/**
 * Whether a rail item is the selection in force (one selection across blocks).
 * The "All" items are selections too: the page opens on All with nothing
 * filtered, so every block's All reads as picked from the first render, as the
 * mockup draws it (#3663, Design).
 */
export const railIsOn = (item: RailItem, chip: Chip): boolean =>
  chipId(item.chip) === chipId(chip);

/**
 * Nothing to choose between: one project, one machine and one app, so a rail
 * would only repeat the list. The page keeps the whole width for the list.
 */
export const railIsFlat = (rows: readonly AgentRow[]): boolean =>
  railBlocks(rows).every((b) => b.items.length <= 1);
