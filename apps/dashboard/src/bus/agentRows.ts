// #3533 slice 2: the agent list's rows, and what the details panel shows for
// one of them. Leo's pick, 2026-11-26: "List plus a side panel" — the list is
// full width and one line per agent, so about 40 agents stay quick to scan; the
// details sit in a panel next to it (mockup tajqieSRhov2WcKy, screen 1).
//
// Everything here is plain data in and plain data out, so the list's rules
// (search, chips, groups, how two sessions on one machine are told apart) are
// unit-tested without a browser.
import { type BusAgent, busAgentStarting } from "@oa/shared";
import { appName } from "./AgentApp";
import { dayTime, shortFolder, shortMachine } from "./format";
import { parseNamespace, shortName } from "./namespaces";
import type { Status } from "./ui";

/**
 * The name to show: the role it holds, else its own name. A session that handed
 * its role on, or that is waiting to take one over, has no public name to
 * show, so it is named by where it runs (as #3132's pages do).
 */
export const agentLabel = (a: BusAgent): string =>
  a.pendingRole || a.handedOver || (a.privateSessionName && !a.role)
    ? `Session on ${shortMachine(a.machineLabel, "a machine")}`
    : (a.role ?? a.name);

/**
 * The role chip a row shows, if any. A row names itself by the role it holds
 * (`agentLabel`), so a chip of that same role only says the name twice
 * (#3533 option C: "Names said twice"). It stays for the one case where the
 * two differ, and the panel always says the role in words.
 */
export const roleChip = (r: Pick<AgentRow, "role" | "label">): string | null =>
  r.role && r.role !== r.label ? r.role : null;

/**
 * The status words a row's second line starts with (#3533 option C, "Rows say
 * what the agent is doing"): the honest status, so a row always reads Live,
 * Away 3 h, Queued or Waiting for your OK. Never blank.
 */
export const statusWords = (r: Pick<AgentRow, "status">): string =>
  r.status.text ?? r.status.status;

/**
 * A row's second line in full: the status words, then the agent's own words
 * when it reported any. This is the row's status said once, never a line plus
 * a pill (#3663, Design).
 */
export function statusLine(r: Pick<AgentRow, "status" | "says">): string {
  const words = statusWords(r);
  return r.says ? `${words} · ${r.says}` : words;
}

/**
 * The line that opens the unnamed sessions (#3533 option C, "Unnamed sessions
 * are calm"): a count, the words, a middot and the one verb.
 */
export const unnamedToggle = (n: number, open = false): string =>
  `${n} ${n === 1 ? "has" : "have"} no name yet · ${open ? "Hide" : "Show"}`;

/** "away 3 h": how long ago an away session closed. */
export function awayAge(since: string | null | undefined, now = Date.now()) {
  const minutes = since
    ? Math.floor((now - Date.parse(since)) / 60000)
    : Number.NaN;
  if (!Number.isFinite(minutes)) return "away";
  if (minutes < 60) return `away ${Math.max(0, minutes)} min`;
  if (minutes < 1440) return `away ${Math.floor(minutes / 60)} h`;
  return `away ${Math.floor(minutes / 1440)} d`;
}

export type AgentStatus = {
  status: Status;
  /** What the pill says, when it isn't just the status. */
  text?: string;
  /** What the pill explains on hover. */
  title?: string;
};

/**
 * Honest status (#3192): Live means connected now, Away means the session
 * closed a while ago and its name is kept, Queued means its machine is not
 * connected. A permission prompt wins over all of them, because it is the one
 * a person has to answer.
 */
export function agentStatus(a: BusAgent, now = Date.now()): AgentStatus {
  if (a.state === "live" && a.waiting?.kind === "permission")
    return {
      status: "Waiting for your OK",
      text: a.waiting.label
        ? `Waiting for your OK (${a.waiting.label})`
        : "Waiting for your OK",
      title: a.waiting.label
        ? `The agent is waiting for you to ${a.waiting.label}.`
        : "The agent is waiting for you to allow something.",
    };
  // agy S2b: a starting session's label is the bus's, not the agent's.
  if (busAgentStarting(a)) return { status: "Starting" };
  if (a.state === "live") return { status: "Live" };
  if (a.state === "away")
    return {
      status: "Away",
      text: `Away ${awayAge(a.since, now).replace(/^away /, "")}`,
      title:
        "Its session closed. The bus keeps its name and its mail for an hour.",
    };
  return {
    status: "Queued",
    text: "Queued",
    title: "Its machine isn't connected. Messages wait up to an hour.",
  };
}

/** One row of the list. */
export type AgentRow = {
  agent: BusAgent;
  /** The name shown: its role, else its own name. */
  label: string;
  /** The app it runs ("Claude Code"). */
  app: string;
  /** The machine's full label: what the rail and the chips filter by. */
  machine: string;
  /** The same machine with its domain trimmed, for showing (#3533 option C). */
  machineShort: string;
  /** The project: the repository, or the folder name. */
  project: string;
  /** The folder it started in, as the bus records it (a repository's path). */
  folder: string;
  /** The same folder with any host dropped, for showing (#3533 option C). */
  folderShort: string;
  role?: string;
  /** No person-chosen name or role yet (#2311): listed behind a toggle. */
  unnamed: boolean;
  /** True when another open session has the same name on the same machine. */
  dup: boolean;
  status: AgentStatus;
  /** "today at 9:41 AM"; "" on a server from before #3143. */
  started: string;
  /** The agent's own words ("agent says"), when it reported any (#1293). */
  says?: string;
  /** When it last reported, for the panel. */
  updated: string;
};

const key = (a: BusAgent) => `${agentLabel(a)}|${a.machineId}`;

/**
 * Two sessions with one name on one machine: the rows tell them apart by their
 * folder and start time, never by a silent "-2" (#3143 pick 5).
 */
export const sameNameOnMachine = (
  agents: readonly BusAgent[],
): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const a of agents) counts.set(key(a), (counts.get(key(a)) ?? 0) + 1);
  return counts;
};

export function agentRow(
  a: BusAgent,
  all: readonly string[],
  dup: boolean,
  now = Date.now(),
): AgentRow {
  return {
    agent: a,
    label: agentLabel(a),
    app: appName(a),
    machine: a.machineLabel,
    machineShort: shortMachine(a.machineLabel, "a machine"),
    project: shortName(a.namespace, all),
    folder: a.namespace,
    folderShort: shortFolder(a.namespace, "a folder"),
    ...(a.role && { role: a.role }),
    unnamed: a.unnamed === true,
    dup,
    status: agentStatus(a, now),
    started: a.startedAt ? dayTime(a.startedAt, now) : "",
    ...(a.statusLabel && !busAgentStarting(a) && { says: a.statusLabel }),
    updated: a.updatedAt,
  };
}

/** Every open agent as a row, in the order it arrived. */
export function rowsOf(agents: readonly BusAgent[], now = Date.now()) {
  const all = [...new Set(agents.map((a) => a.namespace))];
  const counts = sameNameOnMachine(agents);
  return agents.map((a) =>
    agentRow(a, all, (counts.get(key(a)) ?? 0) > 1, now),
  );
}

/** One chip of the filter row. */
export type Chip =
  | { kind: "all" }
  | { kind: "live" }
  | { kind: "queued" }
  | { kind: "app"; value: string }
  | { kind: "machine"; value: string }
  | { kind: "project"; value: string };

export const chipId = (c: Chip) =>
  c.kind === "all" ? "all" : `${c.kind}:${"value" in c ? c.value : ""}`;

export const sameChip = (a: Chip, b: Chip) => chipId(a) === chipId(b);

/** Whether a row survives `chip` and the search box. */
export function matches(r: AgentRow, chip: Chip, q = ""): boolean {
  if (chip.kind === "live" && r.agent.state !== "live") return false;
  if (chip.kind === "queued" && r.agent.state !== "queued") return false;
  if (chip.kind === "app" && r.app !== chip.value) return false;
  if (chip.kind === "machine" && r.machine !== chip.value) return false;
  if (chip.kind === "project" && r.project !== chip.value) return false;
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  // The project's full path is searchable too: a repository's folder is the
  // same string, and that is what a person pastes from their terminal.
  return [r.label, r.project, r.folder, r.app, r.machine, r.role ?? ""]
    .join(" ")
    .toLowerCase()
    .includes(needle);
}

export type ChipCount = { chip: Chip; label: string; count: number };

/**
 * The chip row's chips and their counts, from the rows in view: All, Live and
 * Queued, then one per app and one per machine, A to Z (#3533 screen 1).
 */
export function chipCounts(rows: readonly AgentRow[]): ChipCount[] {
  const apps = [...new Set(rows.map((r) => r.app))].sort((a, b) =>
    a.localeCompare(b),
  );
  const machines = [...new Set(rows.map((r) => r.machine))].sort((a, b) =>
    a.localeCompare(b),
  );
  const n = (f: (r: AgentRow) => boolean) => rows.filter(f).length;
  return [
    { chip: { kind: "all" }, label: "All", count: rows.length },
    {
      chip: { kind: "live" },
      label: "Live",
      count: n((r) => r.agent.state === "live"),
    },
    {
      chip: { kind: "queued" },
      label: "Queued",
      count: n((r) => r.agent.state === "queued"),
    },
    ...apps.map((value) => ({
      chip: { kind: "app", value } as Chip,
      label: value,
      count: n((r) => r.app === value),
    })),
    // The chip matches the full label and shows the short one.
    ...machines.map((value) => ({
      chip: { kind: "machine", value } as Chip,
      label: shortMachine(value),
      count: n((r) => r.machine === value),
    })),
  ];
}

/** Which chips come after the three fixed ones: an "App" group and a "Machine" group. */
export const chipsAfter = (list: readonly ChipCount[]) => ({
  fixed: list.filter((c) => ["all", "live", "queued"].includes(c.chip.kind)),
  apps: list.filter((c) => c.chip.kind === "app"),
  machines: list.filter((c) => c.chip.kind === "machine"),
});

export type Group = { project: string; rows: AgentRow[] };

/** Named rows grouped by project, projects A to Z, rows A to Z within each. */
export function groupRows(rows: readonly AgentRow[]): Group[] {
  const by = new Map<string, AgentRow[]>();
  for (const r of rows) by.set(r.project, [...(by.get(r.project) ?? []), r]);
  return [...by.entries()]
    .map(([project, list]) => ({
      project,
      rows: [...list].sort((a, b) =>
        a.label.localeCompare(b.label, "en", { sensitivity: "base" }),
      ),
    }))
    .sort((a, b) => a.project.localeCompare(b.project, "en"));
}

/** The list's rows for one view: the named ones, filtered and grouped. */
export function listView(
  rows: readonly AgentRow[],
  chip: Chip,
  q = "",
  scope?: (r: AgentRow) => boolean,
) {
  const anywhere = rows.filter((r) => (scope ? scope(r) : true));
  const named = anywhere.filter((r) => !r.unnamed);
  const shown = named.filter((r) => matches(r, chip, q));
  const unnamed = anywhere.filter(
    (r) => r.unnamed && matches(r, { kind: "all" }, q),
  );
  return {
    /** Every named row in view, before the chip and the search box. */
    named,
    /** The chips' counts, always over every named row in view. */
    counts: chipCounts(named),
    groups: groupRows(shown),
    shown,
    unnamed,
  };
}

/** The first row of the list as it is drawn: what a wide screen opens on. */
export const firstRow = (groups: readonly Group[]): AgentRow | null =>
  groups[0]?.rows[0] ?? null;

/** The row the panel shows: the selected one while it is still in the list. */
export const selectedRow = (
  rows: readonly AgentRow[],
  id: string | null,
): AgentRow | null =>
  id ? (rows.find((r) => r.agent.id === id) ?? null) : null;

/** What the details panel shows for one row. */
export type PanelInfo = {
  label: string;
  app: string;
  /** The short machine name, and the full label the bus records. */
  machine: string;
  machineFull: string;
  /** The short folder, and the path the bus records. */
  folder: string;
  folderFull: string;
  project: string;
  /** "today at 9:41 AM", or "" when the server doesn't say (#3143). */
  started: string;
  role?: string;
  /** The agent's own words ("agent says"), when it reported any. */
  says?: string;
  status: AgentStatus;
  /** How many agents run the same app now. */
  appAgents: number;
  unnamed: boolean;
  /** A repository's folder is a path; a loose folder's is just its name. */
  folderIsPath: boolean;
};

export function panelInfo(row: AgentRow, rows: readonly AgentRow[]): PanelInfo {
  return {
    label: row.label,
    app: row.app,
    machine: row.machineShort,
    machineFull: row.machine,
    folder: row.folderShort,
    folderFull: row.folder,
    project: row.project,
    started: row.started,
    ...(row.role && { role: row.role }),
    ...(row.says && { says: row.says }),
    status: row.status,
    appAgents: rows.filter((r) => r.app === row.app).length,
    unnamed: row.unnamed,
    folderIsPath: parseNamespace(row.folder).kind === "repo",
  };
}
