// #3533 slice 1: Settings › Agents › Apps you let in. The design's first
// section on the page (mockup tajqieSRhov2WcKy, Screen 2): each app the
// person's agents run, with its mark, the machines it is on and the agents it
// runs now. Read-only: the roster it reads is the same one the Agents page
// shows, from the same API.
import type { BusAgent } from "@oa/shared";
import { useBusAgents } from "../../api/queries";
import { AppMark, appName } from "../../bus/AgentApp";
import { listOf } from "../../bus/namespaces";
import { LIVE_DOWN } from "../../bus/ui";
import { LoadError } from "../../layout/LoadError";
import { Notice } from "../../layout/Notice";
import { muted, SettingsCard } from "../ui";

/** One app: its mark and name, the machines it runs on, its agents now. */
type App = {
  name: string;
  /** Any agent of the app: the mark comes from its product and kind. */
  sample: BusAgent;
  machines: string[];
  agents: string[];
};

/** The apps the roster's agents run, A to Z by name. */
export function appsOf(agents: BusAgent[]): App[] {
  const by = new Map<string, App>();
  for (const a of agents) {
    const name = appName(a);
    const app = by.get(name) ?? { name, sample: a, machines: [], agents: [] };
    if (!app.machines.includes(a.machineLabel))
      app.machines.push(a.machineLabel);
    if (!app.agents.includes(a.name)) app.agents.push(a.name);
    by.set(name, app);
  }
  for (const app of by.values()) app.machines.sort();
  return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** "2 agents now: pi, reviewer" / "No agents now". */
export const agentsLine = (names: string[]) =>
  names.length === 0
    ? "No agents now"
    : `${names.length} agent${names.length === 1 ? "" : "s"} now: ${listOf(names)}`;

export function AppsYouLetIn() {
  const q = useBusAgents();
  return (
    <SettingsCard
      flat
      id="oa-apps-h"
      title="Apps you let in"
      subtitle="Each app you approved, and the agents it runs now. An app can run many agents."
    >
      {q.isPending ? (
        <p className={`m-0 ${muted}`}>Loading…</p>
      ) : q.isError ? (
        <LoadError
          title="Couldn't load your apps."
          error={q.error}
          busy={q.isFetching}
          onRetry={() => void q.refetch()}
        />
      ) : !q.data.live ? (
        <Notice tone="warning">{LIVE_DOWN}</Notice>
      ) : (
        <AppList agents={q.data.agents} />
      )}
    </SettingsCard>
  );
}

function AppList({ agents }: { agents: BusAgent[] }) {
  const apps = appsOf(agents);
  if (apps.length === 0)
    return (
      <p className={`m-0 ${muted}`}>
        No apps yet. An app shows up here while one of its agents is running in
        one of your projects.
      </p>
    );
  return (
    <ul aria-label="Apps" className="m-0 list-none p-0">
      {apps.map((app) => (
        <li
          key={app.name}
          className="grid gap-[2px] border-b py-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] last:border-b-0"
        >
          <span className="flex min-w-0 items-center gap-[6px]">
            <AppMark
              product={app.sample.product}
              kind={app.sample.kind}
              name={app.name}
            />
            <b className="min-w-0 [overflow-wrap:anywhere]">{app.name}</b>
          </span>
          <span className={muted}>{listOf(app.machines)}</span>
          <span>{agentsLine(app.agents)}</span>
        </li>
      ))}
    </ul>
  );
}
