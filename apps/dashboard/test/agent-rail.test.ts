// #3533 option C: the project rail's rules, without a browser. Leo's pick,
// 2026-12-03: "A left rail of projects, machines and apps; the list shows one
// project at a time" (mockup JYp9pz9P4i6ckiDu v3, ask thread MTJgmfJntajacAAX).
//
// The rail is the list's filter, so what matters here is what each block lists,
// in what order, with what counts, and that a rail item is exactly the same
// selection as the filter chip of that name.
import type { BusAgent } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { railBlocks, railIsFlat, railIsOn } from "../src/bus/agentRailModel";
import { type AgentRow, type Chip, rowsOf } from "../src/bus/agentRows";

const NOW = Date.parse("2026-01-03T12:00:00.000Z");

const agent = (over: Partial<BusAgent> = {}): BusAgent => ({
  id: "BaA1",
  namespace: "github.com/open-artifacts-ai/open-artifacts",
  name: "oa-manager",
  kind: "claude-code",
  product: "Claude Code",
  machineId: "BmA1",
  machineLabel: "leo-work",
  global: false,
  state: "live",
  running: true,
  since: null,
  updatedAt: "2026-01-03T10:00:00.000Z",
  ...over,
});

const ROWS: AgentRow[] = rowsOf(
  [
    agent({ id: "a1", name: "oa-manager" }),
    agent({ id: "a2", name: "oa-design", kind: "codex", product: "Codex" }),
    agent({
      id: "a3",
      name: "claw",
      namespace: "github.com/leourbina/jobs-paris",
      kind: "openclaw",
      product: "OpenClaw",
      machineLabel: "leonardos-macbook-pro.tailb6503e.ts.net",
    }),
    agent({
      id: "a4",
      name: "planner",
      namespace: "notes",
      kind: "opencode",
      product: "OpenCode",
    }),
    agent({
      id: "a5",
      name: "pi-2",
      namespace: "notes",
      kind: "pi",
      product: "pi",
      machineLabel: "leonardos-macbook-pro.tailb6503e.ts.net",
    }),
  ],
  NOW,
);

const blocks = railBlocks(ROWS);
const blockOf = (title: string) => blocks.find((b) => b.title === title)!;

describe("the rail's blocks", () => {
  it("are projects, then machines, then apps", () => {
    expect(blocks.map((b) => b.title)).toEqual([
      "Projects",
      "Machines",
      "Apps",
    ]);
  });

  it("projects A to Z, whatever order the bus lists them in", () => {
    expect(blockOf("Projects").items.map((i) => i.label)).toEqual([
      "jobs-paris",
      "notes",
      "open-artifacts",
    ]);
    expect(blockOf("Projects").all).toEqual({
      chip: { kind: "all" },
      label: "All projects",
      count: 5,
    });
  });

  it("each project counts the agents it holds now", () => {
    const held = Object.fromEntries(
      blockOf("Projects").items.map((i) => [i.label, i.count]),
    );
    expect(held).toEqual({ "jobs-paris": 1, notes: 2, "open-artifacts": 2 });
  });

  it("machines show the short host but keep the full one to match on", () => {
    const machines = blockOf("Machines");
    expect(machines.all).toEqual({
      chip: { kind: "all" },
      label: "Any machine",
      count: 5,
    });
    expect(machines.items.map((i) => i.label)).toEqual([
      "leo-work",
      "leonardos-macbook-pro",
    ]);
    // Two agents on one long host: one item, its full label as the title.
    expect(machines.items[1]).toEqual({
      chip: {
        kind: "machine",
        value: "leonardos-macbook-pro.tailb6503e.ts.net",
      },
      label: "leonardos-macbook-pro",
      title: "leonardos-macbook-pro.tailb6503e.ts.net",
      count: 2,
    });
    // A plain label needs no title: the label is the whole thing.
    expect(machines.items[0]).toEqual({
      chip: { kind: "machine", value: "leo-work" },
      label: "leo-work",
      count: 3,
    });
  });

  it("apps A to Z, each with the agents running it", () => {
    expect(blockOf("Apps").items.map((i) => [i.label, i.count])).toEqual([
      ["Claude Code", 1],
      ["Codex", 1],
      ["OpenClaw", 1],
      ["OpenCode", 1],
      ["pi", 1],
    ]);
  });

  it("counts the rows it was given, so the rail follows the ?in= scope", () => {
    const scoped = ROWS.filter((r) => r.project === "notes");
    expect(railBlocks(scoped)[0]?.items.map((i) => i.label)).toEqual(["notes"]);
    expect(railBlocks(scoped)[0]?.all.count).toBe(2);
  });
});

describe("the rail and the chips are one selection", () => {
  const projects = blockOf("Projects");

  it("a rail item is pressed only while its own chip is the one in force", () => {
    const jobs = projects.items[0]!;
    expect(railIsOn(jobs, { kind: "project", value: "jobs-paris" })).toBe(true);
    expect(railIsOn(jobs, { kind: "project", value: "notes" })).toBe(false);
    // A chip of another kind never lights a project.
    expect(railIsOn(jobs, { kind: "app", value: "jobs-paris" })).toBe(false);
    expect(railIsOn(jobs, { kind: "all" })).toBe(false);
  });

  it("opens with All picked in every block, so a first render shows a pick", () => {
    // #3663, Design: the page opens on All with nothing filtered, and the rail
    // has to read that way from the first render, as the mockup draws it.
    for (const b of blocks) expect(railIsOn(b.all, { kind: "all" })).toBe(true);
    // One selection runs the page, so picking one thing leaves no All pressed:
    // a rail item and a chip are the same selection seen twice.
    for (const chip of [
      { kind: "project", value: "notes" } as const,
      { kind: "live" } as const,
    ])
      for (const b of blocks) expect(railIsOn(b.all, chip)).toBe(false);
  });

  it("the app and machine blocks light up for their own chips", () => {
    const codex = blockOf("Apps").items.find((i) => i.label === "Codex")!;
    expect(railIsOn(codex, { kind: "app", value: "Codex" } as Chip)).toBe(true);
    const mac = blockOf("Machines").items[1]!;
    expect(
      railIsOn(mac, {
        kind: "machine",
        value: "leonardos-macbook-pro.tailb6503e.ts.net",
      }),
    ).toBe(true);
  });
});

describe("when there is nothing to navigate", () => {
  it("one project, one machine and one app means no rail", () => {
    const one = rowsOf(
      [
        agent({ id: "s1", name: "oa-manager" }),
        agent({ id: "s2", name: "oa-design" }),
      ],
      NOW,
    );
    expect(railIsFlat(one)).toBe(true);
    expect(railIsFlat(ROWS)).toBe(false);
    // A second machine is enough reason to show it.
    expect(
      railIsFlat(
        rowsOf(
          [
            agent({ id: "s1" }),
            agent({
              id: "s2",
              machineId: "BmB2",
              machineLabel: "home-desktop",
            }),
          ],
          NOW,
        ),
      ),
    ).toBe(false);
  });
});
