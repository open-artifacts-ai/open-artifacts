// #3533 slice 2: the agent list's rules, without a browser. The rows, the
// search, the chips, the grouping, and what the details panel shows for one
// row — the list is about 40 agents, so these are the rules that keep it
// honest and quick to scan.
import type { BusAgent } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  agentLabel,
  agentRow,
  agentStatus,
  awayAge,
  chipCounts,
  chipId,
  chipsAfter,
  firstRow,
  groupRows,
  listView,
  matches,
  panelInfo,
  roleChip,
  rowsOf,
  sameNameOnMachine,
  selectedRow,
  statusLine,
  unnamedToggle,
} from "../src/bus/agentRows";
import { shortFolder, shortMachine } from "../src/bus/format";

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

const AGENTS: BusAgent[] = [
  agent({
    id: "a1",
    name: "oa-manager",
    startedAt: "2026-01-03T08:10:00.000Z",
  }),
  agent({
    id: "a2",
    name: "oa-design",
    kind: "codex",
    product: "Codex",
    statusLabel: "Writing the spec",
  }),
  agent({
    id: "a3",
    name: "claw",
    namespace: "github.com/leourbina/jobs-paris",
    kind: "openclaw",
    product: "OpenClaw",
  }),
  agent({
    id: "a4",
    name: "pi-2",
    namespace: "notes",
    kind: "pi",
    product: "pi",
    machineId: "BmB2",
    machineLabel: "home-desktop",
    state: "queued",
  }),
  agent({
    id: "a5",
    name: "planner",
    namespace: "notes",
    kind: "opencode",
    product: "OpenCode",
  }),
];

describe("the rows", () => {
  it("carry the name, the app, the machine, the project and the folder", () => {
    const [row] = rowsOf(AGENTS, NOW);
    expect(row).toMatchObject({
      label: "oa-manager",
      app: "Claude Code",
      machine: "leo-work",
      project: "open-artifacts",
      folder: "github.com/open-artifacts-ai/open-artifacts",
      started: "today at 8:10 AM",
      status: { status: "Live" },
    });
  });

  it("a role is the name a row shows, and a private routing name never leaks", () => {
    expect(agentLabel(agent({ name: "Lead-2", role: "Lead" }))).toBe("Lead");
    expect(
      agentLabel(agent({ name: "Lead-2", privateSessionName: true })),
    ).toBe("Session on leo-work");
    expect(agentLabel(agent({ name: "Lead-2", handedOver: true }))).toBe(
      "Session on leo-work",
    );
  });

  it("no start time from an older server: an empty cell, never a made-up one", () => {
    const row = agentRow(
      agent(),
      ["github.com/open-artifacts-ai/open-artifacts"],
      false,
      NOW,
    );
    expect(row.started).toBe("");
  });

  it("two sessions with one name on one machine are marked, one on its own isn't", () => {
    const twice = [
      agent({ id: "d1", name: "oa-design" }),
      agent({ id: "d2", name: "oa-design" }),
      agent({ id: "d3", name: "other" }),
    ];
    expect(sameNameOnMachine(twice).get("oa-design|BmA1")).toBe(2);
    const rows = rowsOf(twice, NOW);
    expect(rows.map((r) => r.dup)).toEqual([true, true, false]);
    // Same name on another machine is a different session, not a duplicate.
    const apart = [
      agent({ id: "e1", name: "oa-design" }),
      agent({
        id: "e2",
        name: "oa-design",
        machineId: "BmB2",
        machineLabel: "home-desktop",
      }),
    ];
    expect(rowsOf(apart, NOW).map((r) => r.dup)).toEqual([false, false]);
  });
});

describe("the status is honest (#3192)", () => {
  it("Live, Queued, and Away for a session that closed", () => {
    expect(agentStatus(agent(), NOW)).toEqual({ status: "Live" });
    expect(agentStatus(agent({ state: "queued" }), NOW).status).toBe("Queued");
    const away = agentStatus(
      agent({
        state: "away",
        running: false,
        since: "2026-01-03T09:00:00.000Z",
      }),
      NOW,
    );
    expect(away.status).toBe("Away");
    expect(away.text).toBe("Away 3 h");
    expect(agentStatus(agent({ state: "away", since: null }), NOW).text).toBe(
      "Away",
    );
  });

  it("a permission wait wins over Live, with what it is waiting for", () => {
    const s = agentStatus(
      agent({
        waiting: {
          kind: "permission",
          label: "run a command",
          since: "2026-01-03T11:55:00.000Z",
        },
      }),
      NOW,
    );
    expect(s.status).toBe("Waiting for your OK");
    expect(s.text).toBe("Waiting for your OK (run a command)");
    // Without a label, the plain words.
    expect(
      agentStatus(
        agent({
          waiting: { kind: "permission", since: "2026-01-03T11:55:00.000Z" },
        }),
        NOW,
      ).text,
    ).toBe("Waiting for your OK");
  });

  it("an Antigravity session found before its first message is Starting", () => {
    expect(
      agentStatus(
        agent({
          kind: "antigravity",
          product: "Antigravity",
          status: "idle",
          statusLabel: "starting",
        }),
        NOW,
      ).status,
    ).toBe("Starting");
  });

  it("awayAge: minutes, hours, days, and no time at all", () => {
    expect(awayAge(null, NOW)).toBe("away");
    expect(awayAge("2026-01-03T11:40:00.000Z", NOW)).toBe("away 20 min");
    expect(awayAge("2026-01-03T09:00:00.000Z", NOW)).toBe("away 3 h");
    expect(awayAge("2026-01-01T12:00:00.000Z", NOW)).toBe("away 2 d");
  });
});

describe("the search and the chips", () => {
  const rows = rowsOf(AGENTS, NOW);

  it("the search looks at the name, the project, the folder, the app and the machine", () => {
    const hit = (q: string) =>
      rows.filter((r) => matches(r, { kind: "all" }, q)).map((r) => r.label);
    expect(hit("design")).toEqual(["oa-design"]);
    expect(hit("jobs")).toEqual(["claw"]);
    expect(hit("notes")).toEqual(["pi-2", "planner"]);
    expect(hit("claude")).toEqual(["oa-manager"]);
    expect(hit("home-desktop")).toEqual(["pi-2"]);
    // Case and spare spaces don't matter.
    expect(hit("  OA-MANAGER ")).toEqual(["oa-manager"]);
    expect(hit("nothing like this")).toEqual([]);
    expect(hit("")).toHaveLength(rows.length);
  });

  it("All, Live and Queued, then one chip per app and per machine, with counts", () => {
    const counts = chipCounts(rows);
    expect(counts.slice(0, 3)).toEqual([
      { chip: { kind: "all" }, label: "All", count: 5 },
      { chip: { kind: "live" }, label: "Live", count: 4 },
      { chip: { kind: "queued" }, label: "Queued", count: 1 },
    ]);
    const groups = chipsAfter(counts);
    expect(groups.apps.map((c) => c.label)).toEqual([
      "Claude Code",
      "Codex",
      "OpenClaw",
      "OpenCode",
      "pi",
    ]);
    expect(groups.machines.map((c) => c.label)).toEqual([
      "home-desktop",
      "leo-work",
    ]);
    expect(groups.machines.find((c) => c.label === "leo-work")?.count).toBe(4);
  });

  it("the chips narrow by app and by machine, one at a time", () => {
    const app = rows.filter((r) => matches(r, { kind: "app", value: "Codex" }));
    expect(app.map((r) => r.label)).toEqual(["oa-design"]);
    const machine = rows.filter((r) =>
      matches(r, { kind: "machine", value: "home-desktop" }),
    );
    expect(machine.map((r) => r.label)).toEqual(["pi-2"]);
    // The search and a chip apply together.
    expect(
      rows
        .filter((r) => matches(r, { kind: "live" }, "oa"))
        .map((r) => r.label),
    ).toEqual(["oa-manager", "oa-design"]);
  });

  it("a chip round-trips through its id, so the row can mark it pressed", () => {
    expect(chipId({ kind: "all" })).toBe("all");
    expect(chipId({ kind: "app", value: "Codex" })).toBe("app:Codex");
    expect(chipId({ kind: "machine", value: "leo-work" })).toBe(
      "machine:leo-work",
    );
  });
});

describe("the list a person sees", () => {
  const rows = rowsOf(AGENTS, NOW);

  it("groups by project A to Z, rows A to Z inside each, with a count", () => {
    const view = listView(rows, { kind: "all" });
    expect(view.groups.map((g) => g.project)).toEqual([
      "jobs-paris",
      "notes",
      "open-artifacts",
    ]);
    expect(view.groups[1]?.rows.map((r) => r.label)).toEqual([
      "pi-2",
      "planner",
    ]);
    expect(view.groups[2]?.rows.map((r) => r.label)).toEqual([
      "oa-design",
      "oa-manager",
    ]);
  });

  it("unnamed sessions stay out of the list and its counts (#3143 pick 4)", () => {
    const withUnnamed = rowsOf(
      [...AGENTS, agent({ id: "u1", name: "pi-9", unnamed: true })],
      NOW,
    );
    const view = listView(withUnnamed, { kind: "all" });
    expect(
      view.groups.flatMap((g) => g.rows.map((r) => r.label)),
    ).not.toContain("pi-9");
    expect(view.unnamed.map((r) => r.label)).toEqual(["pi-9"]);
    // The chips count the named rows only, so no chip says 6 and shows 5.
    expect(view.counts[0]?.count).toBe(5);
  });

  it("an empty result says so with nothing invented", () => {
    const view = listView(rows, { kind: "all" }, "no such agent");
    expect(view.groups).toEqual([]);
    expect(view.shown).toEqual([]);
    // The counts still describe the view, so the chips stay usable.
    expect(view.counts[0]?.count).toBe(5);
  });

  it("a project scope narrows the rows before anything else", () => {
    const notes = listView(
      rows,
      { kind: "all" },
      "",
      (r) => r.project === "notes",
    );
    expect(notes.counts[0]?.count).toBe(2);
    expect(notes.groups.map((g) => g.project)).toEqual(["notes"]);
  });
});

describe("picking one", () => {
  const rows = rowsOf(AGENTS, NOW);

  it("a wide screen opens on the first row of the first group", () => {
    const view = listView(rows, { kind: "all" });
    expect(firstRow(view.groups)?.label).toBe("claw");
  });

  it("the selection holds while the row is in the list, and drops when it isn't", () => {
    expect(selectedRow(rows, "a1")?.label).toBe("oa-manager");
    expect(selectedRow(rows, "gone")).toBeNull();
    expect(selectedRow(rows, null)).toBeNull();
  });

  it("the panel shows the app, machine, folder, project, start time and role", () => {
    const row = rows.find((r) => r.agent.id === "a1");
    if (!row) throw new Error("no oa-manager row");
    expect(panelInfo(row, rows)).toMatchObject({
      label: "oa-manager",
      app: "Claude Code",
      machine: "leo-work",
      folder: "open-artifacts-ai/open-artifacts",
      folderFull: "github.com/open-artifacts-ai/open-artifacts",
      project: "open-artifacts",
      started: "today at 8:10 AM",
      appAgents: 1,
      folderIsPath: true,
      unnamed: false,
    });
    // No role: the panel offers to give one instead.
    expect(panelInfo(row, rows).role).toBeUndefined();
  });

  it("the panel carries the role, its holder's own words, and a folder that isn't a path", () => {
    const rows2 = rowsOf(
      [
        agent({ id: "r1", name: "oa-manager", role: "OA Manager" }),
        agent({
          id: "r2",
          name: "planner",
          namespace: "notes",
          kind: "opencode",
          product: "OpenCode",
          statusLabel: "Reading notes",
        }),
      ],
      NOW,
    );
    const manager = rows2.find((r) => r.agent.id === "r1");
    const planner = rows2.find((r) => r.agent.id === "r2");
    if (!manager || !planner) throw new Error("missing rows");
    expect(panelInfo(manager, rows2).role).toBe("OA Manager");
    expect(panelInfo(manager, rows2).appAgents).toBe(1);
    expect(panelInfo(planner, rows2).says).toBe("Reading notes");
    expect(panelInfo(planner, rows2).folderIsPath).toBe(false);
  });

  it("counts the agents that run the same app now, for the panel's last line", () => {
    const rows3 = rowsOf(
      [
        agent({ id: "s1", name: "one" }),
        agent({ id: "s2", name: "two" }),
        agent({ id: "s3", name: "three", kind: "codex", product: "Codex" }),
      ],
      NOW,
    );
    const first = rows3[0];
    if (!first) throw new Error("no rows");
    expect(panelInfo(first, rows3).appAgents).toBe(2);
  });
});

describe("grouping", () => {
  it("groups are A to Z whatever order the bus lists them in", () => {
    const rows = rowsOf(
      [
        agent({ id: "z", name: "zed", namespace: "alpha" }),
        agent({ id: "y", name: "yan", namespace: "beta" }),
      ],
      NOW,
    );
    expect(groupRows(rows).map((g) => g.project)).toEqual(["alpha", "beta"]);
  });
});

// #3533 option C: a machine shows its short name, the bus keeps the full one,
// and a row that is named by its role doesn't say that role twice.
describe("the short machine name (#3533 option C)", () => {
  it("a tailnet host loses its domain; a plain label is itself", () => {
    expect(shortMachine("leonardos-macbook-pro.tailb6503e.ts.net")).toBe(
      "leonardos-macbook-pro",
    );
    expect(shortMachine("Leo-Workstation")).toBe("Leo-Workstation");
    expect(shortMachine("  spaced.example.com ")).toBe("spaced");
    // Nothing to show: a fallback, never an empty label.
    expect(shortMachine("")).toBe("machine");
    expect(shortMachine("  ", "a machine")).toBe("a machine");
    expect(shortMachine(".tail.ts.net", "a machine")).toBe("a machine");
  });

  it("the row carries both, and only the short one is ever shown", () => {
    const [row] = rowsOf(
      [
        agent({
          machineLabel: "leonardos-macbook-pro.tailb6503e.ts.net",
        }),
      ],
      NOW,
    );
    expect(row?.machine).toBe("leonardos-macbook-pro.tailb6503e.ts.net");
    expect(row?.machineShort).toBe("leonardos-macbook-pro");
    // The chips filter by the full label, so two hosts stay two chips.
    expect(
      chipCounts([row!])
        .filter((c) => c.chip.kind === "machine")
        .map((c) => [c.chip, c.label]),
    ).toEqual([
      [
        { kind: "machine", value: "leonardos-macbook-pro.tailb6503e.ts.net" },
        "leonardos-macbook-pro",
      ],
    ]);
    expect(matches(row!, { kind: "machine", value: row!.machine })).toBe(true);
    // The panel says the short name and keeps the full one under it.
    expect(panelInfo(row!, [row!])).toMatchObject({
      machine: "leonardos-macbook-pro",
      machineFull: "leonardos-macbook-pro.tailb6503e.ts.net",
    });
  });

  it("a session named by where it runs is named by the short host", () => {
    expect(
      agentLabel(
        agent({
          name: "Lead-2",
          privateSessionName: true,
          machineLabel: "box.tailb6503e.ts.net",
        }),
      ),
    ).toBe("Session on box");
  });
});

describe("the role badge (#3533 option C)", () => {
  it("a row named by its role does not repeat it", () => {
    const [row] = rowsOf([agent({ name: "Lead-2", role: "Lead" })], NOW);
    expect(row?.label).toBe("Lead");
    expect(roleChip(row!)).toBeNull();
  });

  it("a role that is not the name it goes by still shows as a chip", () => {
    // The one case left: a row whose own words are not the role it holds.
    expect(roleChip({ label: "oa-design", role: "Design" })).toBe("Design");
    expect(roleChip({ label: "oa-design" })).toBeNull();
    expect(roleChip({ label: "oa-design", role: "" })).toBeNull();
  });
});

// #3533 option C, the approved page's shared fixes: every row's second line is
// the status, an unnamed session is calm rather than italic, and a folder is
// shown short the way a machine host is.
describe("the status line (#3533 option C)", () => {
  it("is the honest status, never blank, for every state a row can be in", () => {
    const line = (over: Partial<BusAgent>) =>
      statusLine(rowsOf([agent(over)], NOW)[0]!);
    expect(line({})).toBe("Live");
    expect(line({ state: "queued" })).toBe("Queued");
    expect(
      line({
        state: "away",
        running: false,
        since: new Date(NOW - 3 * 3600_000).toISOString(),
      }),
    ).toBe("Away 3 h");
    expect(
      line({
        waiting: {
          kind: "permission",
          label: "run a command",
          since: "2026-01-03T11:55:00.000Z",
        },
      }),
    ).toBe("Waiting for your OK (run a command)");
    // A session found before its first message has no words of its own yet.
    expect(statusLine(rowsOf([agent({ status: "idle" })], NOW)[0]!)).toBe(
      "Live",
    );
  });

  it("carries the agent's own words after the status, when it reported any", () => {
    const [row] = rowsOf(
      [agent({ statusLabel: "Reviewing the release candidate" })],
      NOW,
    );
    expect(statusLine(row!)).toBe("Live · Reviewing the release candidate");
    // A starting session's own words are the bus's, not the agent's (agy S2b).
    const [starting] = rowsOf(
      [agent({ kind: "antigravity", status: "idle", statusLabel: "starting" })],
      NOW,
    );
    expect(statusLine(starting!)).toBe("Starting");
  });
});

describe("the unnamed toggle (#3533 option C)", () => {
  it("says the count, the words, a middot and the verb", () => {
    expect(unnamedToggle(1)).toBe("1 has no name yet · Show");
    expect(unnamedToggle(15)).toBe("15 have no name yet · Show");
    expect(unnamedToggle(2)).toBe("2 have no name yet · Show");
    // Open, the same line closes them again.
    expect(unnamedToggle(1, true)).toBe("1 has no name yet · Hide");
    expect(unnamedToggle(15, true)).toBe("15 have no name yet · Hide");
  });
});

describe("the short folder (#3533 option C)", () => {
  it("a repository's path loses its host; a folder keeps its name", () => {
    expect(shortFolder("github.com/open-artifacts-ai/open-artifacts")).toBe(
      "open-artifacts-ai/open-artifacts",
    );
    expect(shortFolder("github.com/leourbina/jobs-paris")).toBe(
      "leourbina/jobs-paris",
    );
    // Another host keeps its own name, as `shortName` does.
    expect(shortFolder("gitlab.com/acme/site")).toBe("gitlab.com/acme/site");
    expect(shortFolder("notes")).toBe("notes");
    // A deeper path survives whole.
    expect(shortFolder("github.com/owner/monorepo/packages/app")).toBe(
      "owner/monorepo/packages/app",
    );
    // Nothing to show: a fallback, never an empty label.
    expect(shortFolder("")).toBe("folder");
    expect(shortFolder("  ", "a folder")).toBe("a folder");
  });

  it("the row carries both, and the panel says the short one and the path", () => {
    const [row] = rowsOf(AGENTS, NOW);
    expect(row?.folder).toBe("github.com/open-artifacts-ai/open-artifacts");
    expect(row?.folderShort).toBe("open-artifacts-ai/open-artifacts");
    expect(panelInfo(row!, [row!])).toMatchObject({
      folder: "open-artifacts-ai/open-artifacts",
      folderFull: "github.com/open-artifacts-ai/open-artifacts",
      folderIsPath: true,
    });
    // A folder with no remote: short and full are the same, so it shows once.
    const [folder] = rowsOf([agent({ namespace: "notes" })], NOW);
    expect(folder?.folderShort).toBe("notes");
    expect(panelInfo(folder!, [folder!])).toMatchObject({
      folder: "notes",
      folderFull: "notes",
      folderIsPath: false,
    });
  });
});
