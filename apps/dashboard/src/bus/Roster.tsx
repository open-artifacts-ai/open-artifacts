// #3533 slice 2: the Agents page's list and details panel. Leo's pick,
// 2026-11-26: "Only the agent list. Click an agent to see its details and
// Message, Rename and Stop." The panel is details only for now: the three
// actions are out of this slice by Leo's "drop" pick (2026-12-04, ask thread
// Zttzn6fdwi9c12nU) until the bus has routes to a session's process. The
// namespace rail and the table it scoped are gone: the list is full width,
// groups its rows by project, and takes a search box and chips instead.
// Projects and roles now live in Settings › Agents (#3590, slice 1).
//
// Option C (Leo's typed pick, 2026-12-03, mockup JYp9pz9P4i6ckiDu v3, thread
// MTJgmfJntajacAAX) puts a project rail back, as navigation this time: one
// column of projects, machines and apps that scopes the same list. It shares
// the list's `Chip` state, so the rail and the chips are one selection, and on
// a phone it collapses to one picker line above the list.
import type { BusAgent, BusRole } from "@oa/shared";
import { Button, useIsMobile } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import {
  useAwayRoleAction,
  useBusAgents,
  useBusMachines,
  useBusRoles,
} from "../api/queries";
import { LoadError } from "../layout/LoadError";
import { Notice } from "../layout/Notice";
import { StickyTopBar } from "../layout/stickyTopBar";
import { muted } from "../settings/ui";
import { agentLocation, appName } from "./AgentApp";
import { AgentPanel } from "./AgentPanel";
import { AgentRail } from "./AgentRail";
import { AgentsList } from "./AgentsList";
import { railIsFlat } from "./agentRailModel";
import {
  awayAge,
  type Chip,
  firstRow,
  listView,
  panelInfo,
  rowsOf,
  selectedRow,
} from "./agentRows";
import { shortMachine } from "./format";
import {
  globalsFrom,
  globalsLine,
  inScope,
  parseScope,
  shortName,
} from "./namespaces";
import { BusLink } from "./nav";
import { LIVE_DOWN, QUEUE_LEGEND, WAITING_LEGEND } from "./ui";

/**
 * The terminal is still where a session starts or comes back (#3274): the
 * bus can't drive one from here yet.
 */
export const TERMINAL_LINE =
  "Start a session in your terminal with oa-bus start, or bring back the ones you had with oa-bus restore.";

function AwayName({
  role,
  agents,
  onFreed,
}: {
  role: BusRole;
  agents: BusAgent[];
  onFreed: (name: string) => void;
}) {
  const action = useAwayRoleAction();
  const [mode, setMode] = useState<"move" | "free" | null>(null);
  const [targetId, setTargetId] = useState("");
  const targets = agents.filter(
    (a) => a.state === "live" && (a.global || a.namespace === role.namespace),
  );
  const submit = async (id: string | null) => {
    if (!role.agentId || action.isPending) return;
    try {
      await action.mutateAsync({
        roleId: role.id,
        holderId: role.agentId,
        targetId: id,
      });
      if (id === null) onFreed(role.name);
    } catch {
      /* The mutation shows the failure and refreshes stale rows. */
    }
  };
  const cancel = (
    <Button
      size="sm"
      variant="ghost"
      disabled={action.isPending}
      onClick={() => {
        setMode(null);
        setTargetId("");
      }}
    >
      Cancel
    </Button>
  );
  return (
    <li className="flex flex-wrap items-center gap-2 py-2">
      <div className="mr-auto">
        <b>{role.name}</b>
        <div className={muted}>
          {[
            role.awayMachine &&
              `on ${agentLocation(shortMachine(role.awayMachine))}`,
            awayAge(role.awaySince),
          ]
            .filter(Boolean)
            .join(" · ")}
        </div>
      </div>
      {mode === null && (
        <>
          <Button
            size="sm"
            variant="outline"
            disabled={!targets.length}
            onClick={() => setMode("move")}
          >
            Move to…
          </Button>
          <Button size="sm" variant="outline" onClick={() => setMode("free")}>
            Free this name
          </Button>
        </>
      )}
      {mode === "move" && (
        <div className="flex basis-full flex-wrap items-center gap-2">
          <select
            aria-label={`Move ${role.name} to`}
            value={targetId}
            disabled={action.isPending}
            onChange={(e) => setTargetId(e.target.value)}
          >
            <option disabled value="">
              Choose a live session
            </option>
            {targets.map((a) => (
              <option key={a.id} value={a.id}>
                {appName(a)} on {agentLocation(shortMachine(a.machineLabel))}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            disabled={
              action.isPending || !targets.some((a) => a.id === targetId)
            }
            onClick={() => void submit(targetId)}
          >
            Move {role.name} here
          </Button>
          {cancel}
          <p className={`m-0 basis-full ${muted}`}>
            Its open asks, mentions and follows move too.
          </p>
        </div>
      )}
      {mode === "free" && (
        <div className="flex basis-full flex-wrap items-center gap-2">
          <p className="m-0 basis-full">
            Free {role.name}? It leaves the @ list. Another session can take the
            name without inheriting its asks or mentions.
          </p>
          <Button
            size="sm"
            disabled={action.isPending}
            onClick={() => void submit(null)}
          >
            Free it
          </Button>
          {cancel}
        </div>
      )}
    </li>
  );
}

/** The empty list, before any session has run. */
function EmptyList({ noMachine }: { noMachine: boolean }) {
  return (
    <div className="grid justify-items-start gap-[var(--oa-space-2)] rounded-lg border p-[var(--oa-space-5)]">
      <p className="m-0 font-medium">
        {noMachine ? "No agents yet" : "No agents running"}
      </p>
      <p className={`m-0 ${muted}`}>
        {noMachine
          ? "Connect a machine first."
          : "Agents appear here while a session on one of your machines is running."}
      </p>
      {noMachine ? (
        <Button asChild variant="outline" size="sm">
          <BusLink to="/settings/machines">Go to Machines</BusLink>
        </Button>
      ) : (
        <p className={`m-0 ${muted}`}>{TERMINAL_LINE}</p>
      )}
    </div>
  );
}

/** A `?in=` scope's name, as the removable chip shows it. */
export function scopeName(
  raw: string | undefined,
  ns: string[],
): string | null {
  const scope = parseScope(raw);
  switch (scope.kind) {
    case "all":
      return null;
    case "org":
      return scope.owner;
    case "global":
      return "global";
    case "folders":
      return "Other folders";
    case "ns":
      return shortName(scope.ns, ns);
  }
}

/** The page's columns, with the rail and without it. */
const COLS = {
  rail: {
    grid: "min-[768px]:grid-cols-[minmax(0,1fr)_340px] min-[1024px]:grid-cols-[176px_minmax(0,1fr)_320px]",
    list: "min-[1024px]:col-start-2",
    panel: "min-[1024px]:col-start-3",
  },
  flat: {
    grid: "min-[768px]:grid-cols-[minmax(0,1fr)_340px]",
    list: "min-[1024px]:col-start-1",
    panel: "min-[1024px]:col-start-2",
  },
} as const;

/** The list and the panel, for the agents in view. */
export function AgentRoster({ scope: raw }: { scope?: string }) {
  const agents = useBusAgents();
  const machines = useBusMachines();
  const roles = useBusRoles();
  const navigate = useNavigate();
  const stacked = useIsMobile();
  const [chip, setChip] = useState<Chip>({ kind: "all" });
  const [q, setQ] = useState("");
  const [unnamedOpen, setUnnamedOpen] = useState(false);
  /** The row a person picked; the panel opens on it. */
  const [picked, setPicked] = useState<string | null>(null);
  /** Closed by its ×, or never opened on a phone. */
  const [closed, setClosed] = useState(false);
  const [freed, setFreed] = useState<string | null>(null);
  /** The panel, so a phone can bring it into view when a tap opens it. */
  const panelRef = useRef<HTMLDivElement | null>(null);

  // A phone stacks the panel under the list, so the tap that opens it is
  // usually a screen above it. Bring it into view and move focus with it, or
  // the panel is open and nobody can see it (#3663, Design).
  useEffect(() => {
    if (!stacked || closed || picked === null) return;
    const el = panelRef.current;
    if (!el) return;
    el.scrollIntoView?.({ block: "center", behavior: "smooth" });
    // preventScroll: the panel is already where it should be.
    el.focus?.({ preventScroll: true });
  }, [stacked, closed, picked]);

  const scope = parseScope(raw);
  const agentsLive = agents.isSuccess && agents.data.live;
  const scopedLiveCount = agentsLive
    ? rowsOf(agents.data.agents).filter(
        (r) =>
          !r.unnamed && inScope(r.agent, scope) && r.agent.state === "live",
      ).length
    : null;
  const hasAgents = agentsLive && agents.data.agents.length > 0;
  const stickyBar = (
    <StickyTopBar
      title={() => (
        <span className="oa-sticky-title-group">
          <span className="oa-sticky-title">Agents</span>
          {scopedLiveCount !== null && (
            <span
              className={`oa-status-pill${scopedLiveCount > 0 ? " live" : ""}`}
              data-sticky-agents-live=""
            >
              {scopedLiveCount > 0 && (
                <span className="dot" aria-hidden="true" />
              )}
              {scopedLiveCount} live
            </span>
          )}
        </span>
      )}
      controls={(compact) =>
        !compact && hasAgents ? (
          // biome-ignore lint/a11y/useSemanticElements: segmented toggle button group
          <div
            className="libv2-seg"
            role="group"
            aria-label="Status filter"
            data-sticky-agents-filter=""
          >
            <button
              type="button"
              className="libv2-seg-btn"
              aria-pressed={chip.kind === "all"}
              onClick={() => setChip({ kind: "all" })}
            >
              All
            </button>
            <button
              type="button"
              className="libv2-seg-btn"
              aria-pressed={chip.kind === "live"}
              onClick={() => setChip({ kind: "live" })}
            >
              Live
            </button>
          </div>
        ) : null
      }
    />
  );

  if (agents.isPending || roles.isPending)
    return (
      <>
        {stickyBar}
        <p className={`m-0 ${muted}`}>Loading…</p>
      </>
    );
  if (agents.isError)
    return (
      <>
        {stickyBar}
        <LoadError
          title="Couldn't load your agents."
          error={agents.error}
          busy={agents.isFetching}
          onRetry={() => void agents.refetch()}
        />
      </>
    );
  if (roles.isError)
    return (
      <>
        {stickyBar}
        <LoadError
          title="Couldn't load held names."
          error={roles.error}
          busy={roles.isFetching}
          onRetry={() => void roles.refetch()}
        />
      </>
    );

  const list = agents.data.agents;
  if (!agents.data.live)
    return (
      <>
        {stickyBar}
        <Notice tone="warning">{LIVE_DOWN}</Notice>
      </>
    );

  const all = [...new Set(list.map((a) => a.namespace))];
  const rows = rowsOf(list);
  const away = roles.data.roles.filter(
    (r) =>
      r.awayHolder &&
      r.agentId &&
      inScope({ namespace: r.namespace, global: false }, scope),
  );
  if (list.length === 0 && away.length === 0) {
    const noMachine =
      machines.data !== undefined &&
      !machines.data.machines.some((m) => m.revokedAt === null);
    return (
      <>
        {stickyBar}
        <EmptyList noMachine={noMachine} />
      </>
    );
  }

  const view = listView(rows, chip, q, (r) => inScope(r.agent, scope));
  // On a phone the panel waits for a click; on a wide screen it opens on the
  // first agent in the list, so the page is never an empty second column.
  const fallback = firstRow(view.groups)?.agent.id ?? null;
  const activeId = closed ? null : (picked ?? fallback);
  // A wide screen always has the panel (it rests with a line when nothing is
  // picked); a phone only after a click, and not once its × closes it.
  const showPanel = !stacked || (!closed && picked !== null);
  const row = selectedRow(view.shown, activeId);
  const confirmation = freed ? (
    <p role="status" className={`m-0 ${muted}`}>
      {freed} is free
    </p>
  ) : null;
  const scopeLabel = scopeName(raw, all);
  const pick = (a: BusAgent) => {
    setPicked(a.id);
    setClosed(false);
  };
  // Nothing to choose between (one project, one machine, one app) means no
  // rail column at all, so a small roster keeps the whole width for the list.
  const rail = !railIsFlat(view.named);
  // Three columns at 1024 and wider: the rail, the list, the panel. Below that
  // the rail collapses to one picker line above the list, so a phone keeps its
  // page for the list (#3533 option C).
  const cols = rail ? COLS.rail : COLS.flat;
  return (
    <div className="grid min-w-0 gap-[var(--oa-space-5)]">
      <div
        className={`grid min-w-0 items-start gap-[var(--oa-space-4)] min-[768px]:gap-[var(--oa-space-7)] ${cols.grid}`}
      >
        {rail && (
          <div className="min-w-0 min-[1024px]:col-start-1 min-[1024px]:row-span-2 min-[1024px]:row-start-1">
            <AgentRail rows={view.named} chip={chip} onChip={setChip} />
          </div>
        )}
        <div
          className={`grid min-w-0 content-start gap-[var(--oa-space-3)] min-[768px]:col-start-1 min-[768px]:row-start-2 min-[1024px]:row-start-1 ${cols.list}`}
        >
          <AgentsList
            groups={view.groups}
            counts={view.counts}
            chip={chip}
            onChip={setChip}
            q={q}
            onQ={setQ}
            unnamed={view.unnamed}
            unnamedOpen={unnamedOpen}
            onUnnamed={setUnnamedOpen}
            selectedId={activeId}
            onSelect={pick}
            rail={rail}
            {...(scopeLabel && {
              scopeName: scopeLabel,
              onClearScope: () => void navigate({ to: "/agents" }),
            })}
          />
        </div>
        {/* A phone gets the panel stacked under the list (and its legends), and
            only once an agent is clicked; a wide screen always has it, beside
            the list. The left rule is the wrapper's, so the panel itself is a
            card on a phone only. */}
        {showPanel && (
          <div
            ref={panelRef}
            // Focusable only so the tap that opens it can move focus here.
            tabIndex={-1}
            className={`min-w-0 outline-none min-[768px]:col-start-2 min-[768px]:row-span-2 min-[768px]:row-start-1 min-[768px]:border-s min-[768px]:border-border min-[768px]:ps-[var(--oa-space-5)] ${cols.panel}`}
          >
            <AgentPanel
              row={row}
              info={row ? panelInfo(row, view.shown) : null}
              onClose={() => {
                setClosed(true);
                setPicked(null);
              }}
            />
          </div>
        )}
        {/* The page's help, under the list on a wide screen and last on a
            phone, so a clicked agent's details come before it. */}
        <div
          className={`grid min-w-0 content-start gap-[var(--oa-space-3)] min-[768px]:col-start-1 min-[768px]:row-start-3 min-[1024px]:row-start-2 ${cols.list}`}
        >
          {scope.kind === "ns" && globalsFrom(list, scope.ns) > 0 && (
            <p className={`m-0 ${muted}`}>
              {globalsLine(globalsFrom(list, scope.ns))}
            </p>
          )}
          <p className={`m-0 ${muted}`}>{QUEUE_LEGEND}</p>
          <p className={`m-0 ${muted}`}>{WAITING_LEGEND}</p>
        </div>
      </div>
      {away.length > 0 && (
        <section aria-label="Names held by away sessions">
          <h2 className="m-0 text-[length:var(--oa-text-sm)] font-semibold">
            Names held by away sessions
          </h2>
          <ul className="m-0 list-none divide-y p-0">
            {away.map((role) => (
              <AwayName
                key={role.id}
                role={role}
                agents={list}
                onFreed={setFreed}
              />
            ))}
          </ul>
        </section>
      )}
      {confirmation}
      {stickyBar}
    </div>
  );
}

export function Roster({ scope }: { scope?: string }) {
  const { data } = useBusMachines();
  return (
    <div className="grid gap-4">
      <AgentRoster scope={scope} />
      {data?.instanceVersion && (
        <section aria-label="Bus versions">
          <h2 className="font-medium">Bus versions</h2>
          <p>Instance {data.instanceVersion}</p>
          <dl>
            {data.machines
              .filter((m) => m.revokedAt === null)
              .map((m) => (
                <div key={m.id} className="flex gap-2">
                  <dt>{m.label}</dt>
                  <dd>{m.busVersion ?? "Version unknown"}</dd>
                </div>
              ))}
          </dl>
        </section>
      )}
    </div>
  );
}
