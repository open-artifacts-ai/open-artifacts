import type { BusAgent, BusRole, BusRoleProposal } from "@oa/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  useIsMobile,
} from "@oa/ui/shadcn";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import {
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Filter,
  Folder,
  Link2,
  Plus,
  Radio,
  Search,
  Star,
  Users,
  X,
} from "lucide-react";
import {
  Fragment,
  type MouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  useBusAgents,
  useBusLinks,
  useBusRoles,
  usePutBusRole,
} from "../api/queries";
import { useDesktopWorkspace } from "../layout/DesktopWorkspace";
import { Notice } from "../layout/Notice";
import { StickyTopBar } from "../layout/stickyTopBar";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import { Projects } from "../settings/agents/Projects";
import { cardOf, pending, roleError } from "../settings/agents/RolesAndAccess";
import { ConfirmDialog } from "../settings/ConfirmDialog";
import { MemoryHint } from "../settings/MemoryHint";
import { errorText } from "../settings/ui";
import { AgentTile } from "../viewer/comments/AuthorFace";
import { AppMark, appName } from "./AgentApp";
import {
  type AgentRow,
  awayAge,
  rowsOf,
  statusWords,
  unnamedToggle,
} from "./agentRows";
import { roleHolderLabel, shortDate, shortMachine } from "./format";
import { LinkDialog } from "./Links";
import { inScope, parseScope, shortName } from "./namespaces";
import { RoleCard } from "./RoleCard";
import {
  ClearedBanner,
  HolderDialog,
  type RoleStatus,
  roleStatus,
} from "./RolesTab";
import { LIVE_DOWN } from "./ui";
import "./agentsTable.css";

declare module "@tanstack/react-router" {
  interface HistoryState {
    agentListPosition?: { id: string; top: number };
    fromAgentList?: boolean;
  }
}

const tabs = { sessions: "Sessions", roles: "Roles", projects: "Projects" };
export type AgentsTab = keyof typeof tabs;
const keys = ["project", "machine", "app"] as const;
const tokens = (q: string) => q.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
const qualifier = /^-?(project|machine|app|status):/i;
const unique = (values: string[]) => [...new Set(values)];
function value(r: AgentRow, k: (typeof keys)[number]) {
  return k === "machine" ? r.machineShort : r[k];
}
export function matchesAgent(r: AgentRow, q: string) {
  return tokens(q.toLowerCase()).every((token) => {
    const v = token.replace(/^-/, "").replaceAll('"', "");
    const key = keys.find((k) => v.startsWith(k + ":"));
    const term = v.slice(v.indexOf(":") + 1);
    const hit = key
      ? !term || value(r, key).toLowerCase() === term
      : v.startsWith("status:")
        ? !term || r.status.status.toLowerCase().split(" ")[0] === term
        : [r.label, r.says, r.project, r.machine, r.app, statusWords(r)]
            .join(" ")
            .toLowerCase()
            .includes(v);
    return token.startsWith("-") ? !hit : hit;
  });
}
type RoleEntry = {
  role: BusRole;
  holder?: BusAgent;
  holderRow?: AgentRow;
  status: RoleStatus;
  label: string;
  holderLabel: string;
  app: string;
  kind?: string;
  product?: string;
  project: string;
  machine: string;
  machineShort: string;
  says: string;
};

function requestMeta(
  p: BusRoleProposal,
  allNs: string[],
  agents: BusAgent[],
): string {
  const parts = [shortName(p.namespace, allNs)];
  const machine =
    p.targetMachine ??
    p.priorMachine ??
    agents.find((a) => a.id === p.agentId)?.machineLabel;
  if (machine) parts.push(shortMachine(machine));
  const msLeft = Date.parse(p.expiresAt) - Date.now();
  if (Number.isFinite(msLeft) && msLeft > 0) {
    const mins = Math.ceil(msLeft / 60_000);
    parts.push(
      mins < 60
        ? `Expires in ${mins} min`
        : `Expires in ${Math.ceil(mins / 60)} h`,
    );
  }
  return parts.join(" · ");
}

function roleStatusLabel(status: RoleStatus, since?: string | null): string {
  if (status === "live") return "Live";
  if (status === "away")
    return since ? awayAge(since).replace(/^away/, "Away") : "Away";
  if (status === "vacant") return "Vacant";
  return "Checking";
}

function roleStatusTitle(entry: RoleEntry): string | undefined {
  if (entry.status === "away") {
    const since = entry.role.awaySince ?? entry.holder?.since;
    return since
      ? `${awayAge(since).replace(/^away/, "Away")}. Its session closed; the bus keeps its name and mail for an hour.`
      : "Its session closed. The bus keeps its name and its mail for an hour.";
  }
  if (entry.status === "vacant") {
    return "No session currently holds this role.";
  }
  if (entry.status === "checking") {
    return "Checking holder status.";
  }
  return entry.holderRow?.status.title;
}

export function matchesRole(entry: RoleEntry, q: string) {
  return tokens(q.toLowerCase()).every((token) => {
    const v = token.replace(/^-/, "").replaceAll('"', "");
    const key = keys.find((k) => v.startsWith(k + ":"));
    const term = v.slice(v.indexOf(":") + 1);
    const val = (k: (typeof keys)[number]) =>
      k === "machine"
        ? entry.machineShort
        : k === "project"
          ? entry.project
          : entry.app;
    const hit = key
      ? !term || val(key).toLowerCase() === term
      : v.startsWith("status:")
        ? !term || entry.status === term
        : [
            entry.label,
            entry.holderLabel,
            entry.says,
            entry.project,
            entry.machine,
            entry.machineShort,
            entry.app,
            roleStatusLabel(entry.status),
          ]
            .join(" ")
            .toLowerCase()
            .includes(v);
    return token.startsWith("-") ? !hit : hit;
  });
}

function Toolbar({
  options,
  tab,
  q,
  change,
  add,
}: {
  options: Record<(typeof keys)[number], string[]>;
  tab: AgentsTab;
  q: string;
  change: (q: string) => void;
  add: () => void;
}) {
  const [open, setOpen] = useState(false);
  const mobile = useIsMobile();
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const project = useRef<HTMLSelectElement>(null);
  const closeFilter = useCallback(() => {
    setOpen(false);
    trigger.current?.focus();
  }, []);
  useEffect(() => {
    if (open) project.current?.focus();
  }, [open]);
  const bar = useRef<HTMLDivElement>(null);
  const parts = tokens(q);
  const count = parts.filter((t) => qualifier.test(t)).length;
  const action = tab === "roles" ? "Add role" : "Link project";
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape") {
        if (open) {
          e.preventDefault();
          closeFilter();
        } else if (
          q &&
          e.target instanceof Element &&
          e.target.closest(".agents-table")
        ) {
          e.preventDefault();
          change("");
          input.current?.focus();
        }
        return;
      }
      if (
        e.key === "/" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !(
          e.target instanceof HTMLElement &&
          e.target.closest("input,textarea,select,[contenteditable]")
        )
      ) {
        e.preventDefault();
        input.current?.focus();
      }
    }
    function outside(e: PointerEvent) {
      if (!bar.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open, closeFilter, q, change]);
  function apply(form?: HTMLFormElement) {
    const next = parts.filter((t) =>
      form ? !/^(project|machine|app):/i.test(t) : !qualifier.test(t),
    );
    if (form)
      for (const [k, v] of new FormData(form))
        if (v) next.push(k + ":" + (/\s/.test(String(v)) ? '"' + v + '"' : v));
    change(next.join(" "));
    setOpen(false);
    input.current?.focus();
  }
  return (
    <div className="bar flex" ref={bar}>
      <div className="field flex grow">
        <Search />
        <input
          ref={input}
          className="grow"
          aria-label={`Search ${tab}`}
          placeholder={
            mobile
              ? `Search ${tab}`
              : `Search ${tab} or use project:, machine:, app:, status:`
          }
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || open) return;
            if (e.key === "Enter") {
              const results = bar.current
                ?.closest(".agents-table")
                ?.querySelectorAll<HTMLAnchorElement>("[data-agent-row]");
              if (!results?.length) return;
              e.preventDefault();
              if (results.length === 1) results[0]?.click();
              else results[0]?.focus();
            }
          }}
          value={q}
          onChange={(e) => {
            change(e.target.value);
            setOpen(false);
          }}
        />
        {q ? (
          <button
            type="button"
            className="icon"
            aria-label="Clear search"
            onClick={() => change("")}
          >
            <X />
          </button>
        ) : (
          <kbd>/</kbd>
        )}
      </div>
      <button
        type="button"
        className="btn"
        ref={trigger}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Filter />
        Filter{count ? ` ${count}` : ""}
        <span className="narrow-hide">
          <ChevronDown />
        </span>
      </button>
      {tab !== "sessions" && (
        <button type="button" aria-label={action} className="btn" onClick={add}>
          {tab === "roles" ? <Plus /> : <Link2 />}
          <span className="narrow-hide">{action}</span>
        </button>
      )}
      {open && (
        <form
          className="pop"
          onSubmit={(e) => {
            e.preventDefault();
            apply(e.currentTarget);
          }}
        >
          <div className="flex spread">
            <h2>Filter {tab}</h2>
            <button
              type="button"
              className="icon"
              aria-label="Close filters"
              onClick={closeFilter}
            >
              <X />
            </button>
          </div>
          {keys.map((k) => {
            const list = options[k];
            return (
              <label key={k}>
                {k.charAt(0).toUpperCase() + k.slice(1)}
                <select
                  ref={k === "project" ? project : undefined}
                  name={k}
                  defaultValue={
                    list.find((x) =>
                      parts.some(
                        (t) =>
                          t.replaceAll('"', "").toLowerCase() ===
                          k + ":" + x.toLowerCase(),
                      ),
                    ) ?? ""
                  }
                >
                  <option value="">Any {k}</option>
                  {list.map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
            );
          })}
          <small>
            For status, type <code>status:live</code> or{" "}
            <code>{tab === "roles" ? "status:vacant" : "status:queued"}</code>{" "}
            in search.
          </small>
          <footer className="flex spread">
            <button type="button" className="link" onClick={() => apply()}>
              Clear filters
            </button>
            <button type="submit">Apply</button>
          </footer>
        </form>
      )}
    </div>
  );
}

export function AgentsTabs({
  tab,
  scope,
  ns,
  proposal,
}: {
  tab: AgentsTab;
  scope?: string;
  ns?: string;
  proposal?: string;
}) {
  useDocumentTitle("Agents");
  const { bridge } = useDesktopWorkspace();
  const agents = useBusAgents(true, true),
    roles = useBusRoles(),
    links = useBusLinks(tab === "projects"),
    put = usePutBusRole();
  const location = useLocation();
  const { history } = useRouter();
  const table = useRef<HTMLDivElement>(null);
  const requestsRef = useRef<HTMLElement>(null);
  const scrolled = useRef<string | null>(null);
  const position = location.state.agentListPosition;
  const targetProposal =
    proposal ??
    new URLSearchParams(location.searchStr).get("proposal") ??
    undefined;
  const ready = agents.isSuccess && (tab !== "roles" || roles.isSuccess);
  useEffect(() => {
    if (tab !== "roles" || !targetProposal || !roles.data?.live) return;
    if (scrolled.current === targetProposal) return;
    const el = [
      ...(requestsRef.current?.querySelectorAll<HTMLElement>(
        "[data-role-card]",
      ) ?? []),
    ].find((node) => node.dataset.roleCard === targetProposal);
    if (!el) return;
    scrolled.current = targetProposal;
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center" });
    }
  }, [tab, targetProposal, roles.data]);
  useEffect(() => {
    if (!position || !ready) return;
    // Run after AppLayout's ContentScrollReset and the router's window reset.
    // Anchor the row in the viewport even if polling reordered earlier rows.
    const frame = requestAnimationFrame(() => {
      const row = table.current?.querySelector<HTMLAnchorElement>(
        `[data-agent-row="${CSS.escape(position.id)}"]`,
      );
      if (!row) return;
      const main = row.closest("main");
      const delta = row.getBoundingClientRect().top - position.top;
      if (main && getComputedStyle(main).overflowY === "auto")
        main.scrollTop += delta;
      else window.scrollBy(0, delta);
      row.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [position, ready]);
  function openProfile(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const link = event.currentTarget;
    const id = link.dataset.agentRow;
    if (!id) return;
    event.preventDefault();
    const { href, state } = history.location;
    history.replace(href, {
      ...state,
      agentListPosition: { id, top: link.getBoundingClientRect().top },
    });
    history.flush();
    void navigate({
      href: link.getAttribute("href") ?? link.href,
      state: { fromAgentList: true },
    });
  }
  const navigate = useNavigate();
  const params = new URLSearchParams(location.searchStr);
  const q = params.get("q") ?? "",
    show = params.has("unnamed");
  const [editing, edit] = useState<BusRole | "new" | "link" | null>(null);
  const [freeing, setFreeing] = useState<BusRole | null>(null);
  const [freeError, setFreeError] = useState<string | null>(null);
  function update(key: string, v: string) {
    if (v) params.set(key, v);
    else params.delete(key);
    void navigate({
      to: location.pathname + "?" + params,
      replace: true,
      resetScroll: false,
    } as never);
  }
  const agentsKnown = agents.isSuccess && agents.data.live;
  const sessions = agentsKnown ? agents.data.agents : [],
    all = rowsOf(sessions).map((r) =>
      r.unnamed ? { ...r, label: `Session on ${r.machineShort}` } : r,
    );
  const assignments = roles.data?.roles ?? [];
  const allNamespaces = unique([
    ...sessions.map((a) => a.namespace),
    ...assignments.map((r) => r.namespace),
  ]);
  const projects = unique(all.map((r) => r.agent.namespace));
  const counts = {
    sessions: all.filter((r) => !r.unnamed).length,
    roles: assignments.length,
    projects: projects.length,
  };
  const roleTab = tab === "roles",
    grouped = tab === "projects";
  const holders = new Map(all.map((r) => [r.agent.id, r]));
  const roleEntries: RoleEntry[] = assignments.map((role) => {
    const holderRow = role.agentId ? holders.get(role.agentId) : undefined;
    const holder = holderRow?.agent;
    const status = roleStatus(role, holder, agentsKnown);
    const kind =
      status === "vacant"
        ? undefined
        : (holder?.kind ?? role.kind ?? role.awayKind);
    const product =
      status === "vacant" ? undefined : (holder?.product ?? role.product);
    const app = kind || product ? appName({ kind: kind ?? "", product }) : "";
    const machine =
      status === "vacant"
        ? ""
        : (holder?.machineLabel ?? role.machineLabel ?? role.awayMachine ?? "");
    const machineShort = machine ? shortMachine(machine) : "";
    const holderLabel =
      status === "vacant" ? "" : roleHolderLabel(role, holder);
    let says: string;
    if (status === "vacant") {
      says =
        role.lastHolderName &&
        role.lastHolderName.toLowerCase() !== role.name.toLowerCase()
          ? `Waiting for a session · last held by ${role.lastHolderName}`
          : "Waiting for a session";
    } else if (holderRow?.says) {
      says =
        (holder?.state === "live" ? "" : "Last report · ") + holderRow.says;
    } else if (status === "away" && (role.awaySince ?? holder?.since)) {
      says = `Last report · ${awayAge(role.awaySince ?? holder?.since)}`;
    } else {
      says = "No update yet";
    }
    return {
      role,
      holder,
      holderRow,
      status,
      label: role.name,
      holderLabel,
      app,
      kind,
      product,
      project: shortName(role.namespace, allNamespaces),
      machine,
      machineShort,
      says,
    };
  });
  const candidates = roleTab
    ? []
    : all.filter((r) => inScope(r.agent, parseScope(scope)));
  const matches = candidates.filter((r) => matchesAgent(r, q));
  const rows = matches.filter((r) => !r.unnamed || show || q);
  const roleRows = roleTab ? roleEntries.filter((e) => matchesRole(e, q)) : [];
  const hidden = roleTab ? 0 : matches.filter((r) => r.unnamed).length;
  const waitingProposals =
    roleTab && roles.data?.live ? pending(roles.data.proposals) : [];
  const filterOptions: Record<(typeof keys)[number], string[]> = roleTab
    ? {
        project: unique(roleEntries.map((r) => r.project).filter(Boolean)),
        machine: unique(roleEntries.map((r) => r.machineShort).filter(Boolean)),
        app: unique(roleEntries.map((r) => r.app).filter(Boolean)),
      }
    : {
        project: unique(all.map((r) => value(r, "project"))),
        machine: unique(all.map((r) => value(r, "machine"))),
        app: unique(all.map((r) => value(r, "app"))),
      };
  const failure = roleTab
    ? roles.isError
      ? roles
      : null
    : agents.isError
      ? agents
      : null;
  const add = () => edit(roleTab ? "new" : "link");
  const connect = (heading = false) => (
    <button
      type="button"
      className="btn"
      onClick={() => {
        if (bridge) void bridge.openAgentsPanel();
        else void navigate({ to: "/settings/connections" });
      }}
    >
      {heading && <span aria-hidden="true">＋</span>} Connect AI apps
    </button>
  );
  const back = new URLSearchParams(params);
  back.set("from", tab);
  const renderRoleRow = (entry: RoleEntry) => {
    const { role, holder, status, app, kind, product, holderLabel } = entry;
    const isVacant = status === "vacant";
    const statusText = roleStatusLabel(status, role.awaySince ?? holder?.since);
    const statusTitle = roleStatusTitle(entry);
    const animal = holder?.linked ? (holder.animal ?? null) : null;
    if (isVacant) {
      return (
        <div className="item vacant" key={role.id}>
          <div className="row">
            <span className="identity flex">
              <span className="tile ghost" aria-hidden="true">
                <Users />
              </span>
              <span className="cell">
                <b className="name">{role.name}</b>
                <small>No holder</small>
              </span>
            </span>
            <span className="report" title={entry.says}>
              {entry.says}
            </span>
            <span className="meta">
              <span className="cell">
                <span>{entry.project}</span>
              </span>
            </span>
            <span
              className="status vacant"
              data-role-status="vacant"
              title={statusTitle}
            >
              <span>{statusText}</span>
            </span>
            <time className="unassigned">Unassigned</time>
            <button
              type="button"
              className="btn row-action"
              onClick={() => edit(role)}
            >
              Assign
            </button>
          </div>
        </div>
      );
    }
    const holderTitle = [app, holderLabel].filter(Boolean).join(" · ");
    return (
      <div className="item" key={role.id}>
        <AppLink
          className="row"
          data-selected={position?.id === role.id || undefined}
          data-agent-row={role.id}
          onClick={openProfile}
          href={`/agents/role/${encodeURIComponent(role.id)}?${back}`}
          aria-label={`Open profile for ${role.name}${app ? ` · ${app}` : ""} · ${holderLabel}`}
        >
          <span className="identity flex">
            <span className="tile">
              <AgentTile animal={animal} size={24} />
            </span>
            <span className="cell">
              <b className="name">{role.name}</b>
              <small title={holderTitle}>
                {(kind || product) && (
                  <AppMark
                    kind={kind}
                    product={product}
                    name={app}
                    className="size-[15px] align-middle"
                  />
                )}
                <span>Held by {holderLabel}</span>
              </small>
            </span>
          </span>
          <span className="report" title={entry.says}>
            {entry.says}
          </span>
          <span className="meta">
            <span className="cell">
              <span>{entry.project}</span>
              {entry.machineShort && <small>{entry.machineShort}</small>}
            </span>
          </span>
          <span
            className={`status ${status}`}
            data-role-status={status}
            title={statusTitle}
          >
            <span>{statusText}</span>
          </span>
          <time dateTime={role.setAt}>{shortDate(role.setAt)}</time>
        </AppLink>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="icon more"
              aria-label={`Manage ${role.name}`}
            >
              <Ellipsis />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-[175px] rounded-[9px] border-[var(--oa-divider)] bg-[var(--oa-surface)] p-[5px] shadow-[var(--oa-shadow-2)] max-sm:flex max-sm:flex-col max-sm:gap-[8px]"
          >
            <DropdownMenuItem
              className="oa-touch-hit cursor-pointer rounded-[6px] px-[10px] py-[6px] text-[12px] font-[550] [--oa-touch-inset-y:-4px]"
              onSelect={() => edit(role)}
            >
              Move
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              className="oa-touch-hit cursor-pointer rounded-[6px] px-[10px] py-[6px] text-[12px] font-[550] text-[var(--oa-danger)] [--oa-touch-inset-y:-4px] focus:text-[var(--oa-danger)]"
              onSelect={() => {
                setFreeError(null);
                setFreeing(role);
              }}
            >
              Free
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  };
  const renderRow = (r: AgentRow) => {
    const status = (
      <span
        className={`status ${r.status.status.toLowerCase().split(" ")[0]}`}
        title={r.status.title}
      >
        <span>{statusWords(r)}</span>
      </span>
    );
    const report = r.says
      ? (r.agent.state === "live" ? "" : "Last report · ") + r.says
      : "No update yet";
    return (
      <div className="item" key={r.agent.id}>
        <AppLink
          className="row"
          data-selected={position?.id === r.agent.id || undefined}
          data-agent-row={r.agent.id}
          onClick={openProfile}
          href={`/agents/session/${encodeURIComponent(r.agent.id)}?${back}`}
          aria-label={`Open profile for ${r.label} · ${r.app} · ${r.machineShort}`}
        >
          <span className="identity flex">
            <span className="tile">
              <AgentTile
                animal={r.agent.linked ? (r.agent.animal ?? null) : null}
                size={24}
              />
            </span>
            <span className="cell">
              <b className="name">{r.label}</b>
              <small>
                {r.app}
                {r.role && (
                  <span className="roleMark" title="Assigned role">
                    <Star />
                  </span>
                )}
              </small>
            </span>
          </span>
          <span className="report" title={report}>
            {report}
          </span>
          <span className="meta">
            <span className="cell">
              <span>{grouped ? r.machineShort : r.project}</span>
              {!grouped && <small>{r.machineShort}</small>}
            </span>
          </span>
          {status}
          <ChevronRight className="arrow" />
        </AppLink>
      </div>
    );
  };
  const Empty = q ? Search : Users;
  const target = params.get("edit");
  const dialog =
    editing ??
    (roleTab && target && agents.isSuccess && roles.isSuccess
      ? (assignments.find((r) => r.id === target || r.agentId === target) ??
        "new")
      : null);
  const close = () => {
    edit(null);
    if (target) update("edit", "");
  };
  return (
    <div className="agents-column">
      <div ref={table} className="agents-table">
        <div className="heading flex spread">
          <div>
            <h1>Agents</h1>
            <p>Your agents on every machine. Only you see this page.</p>
          </div>
          {connect(true)}
        </div>
        <nav className="tabs flex" aria-label="Agents sections">
          {(Object.keys(tabs) as AgentsTab[]).map((t) => (
            <AppLink
              key={t}
              href={`/agents/${t}`}
              aria-current={tab === t ? "page" : undefined}
            >
              {tabs[t]}{" "}
              <span aria-hidden="true" className="num">
                {counts[t]}
              </span>
            </AppLink>
          ))}
        </nav>
        {(!grouped || !ns) && (
          <>
            <Toolbar
              options={filterOptions}
              tab={tab}
              q={q}
              change={(v) => update("q", v)}
              add={add}
            />
            {roleTab && !roles.isError && roles.data?.live && (
              <ClearedBanner ns={allNamespaces} />
            )}
            {failure ? (
              <div className="table zero" role="alert">
                <Radio />
                <h2>Couldn’t load {tab}</h2>
                <p>Check your connection and try again.</p>
                <button
                  type="button"
                  className="btn"
                  aria-disabled={failure.isFetching}
                  aria-busy={failure.isFetching}
                  onClick={() => {
                    if (!failure.isFetching) void failure.refetch();
                  }}
                >
                  Retry
                </button>
              </div>
            ) : (roleTab ? roles.isPending : agents.isPending) ? (
              <div className="table zero" role="status">
                Loading…
              </div>
            ) : (roleTab ? !roles.data?.live : !agents.data?.live) ? (
              <Notice tone="warning">{LIVE_DOWN}</Notice>
            ) : (
              <div className={`table ${tab}`}>
                {roleTab ? (
                  roleRows.length ? (
                    <>
                      <div className="cols">
                        <span>Role</span>
                        <span>Activity</span>
                        <span>Project</span>
                        <span>Status</span>
                        <span>Set</span>
                      </div>
                      {roleRows.map(renderRoleRow)}
                    </>
                  ) : (
                    <div className="zero" role="status">
                      <Empty />
                      <h2>{q ? "No matches" : "No roles yet"}</h2>
                      <p>
                        {q
                          ? "Try a different name or remove a filter."
                          : "Give a session a name that stays with the role. Use Add role above."}
                      </p>
                      {q && (
                        <button
                          type="button"
                          className="btn"
                          onClick={() => update("q", "")}
                        >
                          Clear search
                        </button>
                      )}
                    </div>
                  )
                ) : rows.length ? (
                  grouped ? (
                    unique(rows.map((r) => r.agent.namespace)).map((n) => {
                      const group = rows.filter((r) => r.agent.namespace === n);
                      return (
                        <Fragment key={n}>
                          <div className="section flex spread">
                            <span className="flex">
                              <Folder />
                              <AppLink
                                href={`/agents/projects?ns=${encodeURIComponent(n)}`}
                              >
                                <b>{group[0]?.project}</b>
                              </AppLink>
                              <span className="num">{group.length}</span>
                            </span>
                            <AppLink
                              className="link"
                              href={`/agents/sessions?in=${encodeURIComponent("ns:" + n)}`}
                            >
                              See sessions
                            </AppLink>
                          </div>
                          {group.map(renderRow)}
                        </Fragment>
                      );
                    })
                  ) : (
                    <>
                      <div className="cols">
                        <span>Agent</span>
                        <span>Activity</span>
                        <span>Project</span>
                        <span>Status</span>
                      </div>
                      {rows.map(renderRow)}
                    </>
                  )
                ) : (
                  <div className="zero" role="status">
                    <Empty />
                    <h2>
                      {q
                        ? "No matches"
                        : grouped
                          ? "No linked projects"
                          : `No ${tab} yet`}
                    </h2>
                    <p>
                      {q
                        ? "Try a different name or remove a filter."
                        : grouped
                          ? "Link a project to see its agents together."
                          : "Connect an AI app, then start a conversation to see your first agent."}
                    </p>
                    {q ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => update("q", "")}
                      >
                        Clear search
                      </button>
                    ) : tab === "sessions" ? (
                      connect()
                    ) : (
                      <button type="button" className="btn" onClick={add}>
                        Link project
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            {!roleTab && !q && hidden > 0 && (
              <button
                type="button"
                className="link show"
                onClick={() => update("unnamed", show ? "" : "1")}
              >
                {unnamedToggle(hidden, show)}
              </button>
            )}
            {!roleTab && rows.some((r) => r.agent.state === "queued") && (
              <p className="help">
                Queued messages expire if the machine doesn’t reconnect within
                one hour.
              </p>
            )}
          </>
        )}
      </div>
      {tab === "sessions" && <MemoryHint consolidated />}
      {roleTab && !roles.isError && waitingProposals.length > 0 && (
        <section
          ref={requestsRef}
          className="agents-requests"
          aria-label="Requests"
        >
          <h2>
            Requests <span className="num">{waitingProposals.length}</span>
          </h2>
          <div className="req-list">
            {waitingProposals.map((p) => {
              const targeted = targetProposal === p.id;
              return (
                <div
                  key={p.id}
                  data-role-card-target={targeted ? "" : undefined}
                  className={
                    targeted
                      ? "rounded-[9px] ring-2 ring-[var(--oa-accent)]"
                      : undefined
                  }
                >
                  <RoleCard
                    card={cardOf(p, sessions)}
                    layout="row"
                    meta={requestMeta(p, allNamespaces, sessions)}
                  />
                </div>
              );
            })}
          </div>
        </section>
      )}
      {grouped &&
        (ns ? (
          <Projects base="/agents/projects" ns={ns} />
        ) : (
          <details>
            <summary>Manage projects</summary>
            <Projects base="/agents/projects" />
          </details>
        ))}
      {dialog === "link" ? (
        <LinkDialog
          namespaces={projects}
          links={links.data?.links ?? []}
          onClose={close}
        />
      ) : (
        dialog && (
          <HolderDialog
            initialAgent={sessions.find((a) => a.id === target)}
            role={dialog === "new" ? null : dialog}
            roles={assignments}
            agents={sessions}
            onClose={close}
          />
        )
      )}
      {freeing && (
        <ConfirmDialog
          open
          onClose={() => {
            if (put.isPending) return;
            setFreeing(null);
            setFreeError(null);
          }}
          title={`Free ${freeing.name}?`}
          body={
            <>
              <p>
                {freeing.name} becomes vacant. Mentions and asks to it are kept
                for its next holder.
              </p>
              {freeError && (
                <p role="alert" className={`m-0 ${errorText}`}>
                  {freeError}
                </p>
              )}
            </>
          }
          confirm="Free"
          pending="Freeing…"
          busy={put.isPending}
          danger
          onConfirm={() => {
            if (put.isPending) return;
            void (async () => {
              setFreeError(null);
              try {
                await put.mutateAsync({
                  namespace: freeing.namespace,
                  name: freeing.name,
                  agentId: null,
                });
                setFreeing(null);
              } catch (e) {
                setFreeError(roleError(e));
              }
            })();
          }}
        />
      )}
      <StickyTopBar
        title={() => {
          const liveCount = agentsKnown
            ? (roleTab ? all : candidates).filter(
                (r) => !r.unnamed && r.agent.state === "live",
              ).length
            : null;
          return (
            <span className="oa-sticky-title-group">
              <span className="oa-sticky-title">Agents</span>
              {liveCount !== null && (
                <span
                  className={`oa-status-pill${liveCount > 0 ? " live" : ""}`}
                  data-sticky-agents-live=""
                >
                  {liveCount > 0 && <span className="dot" aria-hidden="true" />}
                  {liveCount} live
                </span>
              )}
            </span>
          );
        }}
        controls={(compact) => {
          if (compact || roleTab || !agentsKnown || all.length === 0)
            return null;
          const parts = tokens(q);
          const isLive = parts.some((t) => t.toLowerCase() === "status:live");
          const setLive = (liveOnly: boolean) => {
            const withoutStatus = parts.filter((t) => !/^-?status:/i.test(t));
            const next = liveOnly
              ? [...withoutStatus, "status:live"]
              : withoutStatus;
            update("q", next.join(" "));
          };
          return (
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
                aria-pressed={!isLive}
                onClick={() => setLive(false)}
              >
                All
              </button>
              <button
                type="button"
                className="libv2-seg-btn"
                aria-pressed={isLive}
                onClick={() => setLive(true)}
              >
                Live
              </button>
            </div>
          );
        }}
      />
    </div>
  );
}
