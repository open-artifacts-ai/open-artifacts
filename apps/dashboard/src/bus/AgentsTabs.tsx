import type { BusRole } from "@oa/shared";
import { useIsMobile } from "@oa/ui/shadcn";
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
  UserRound,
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
import { useBusAgents, useBusLinks, useBusRoles } from "../api/queries";
import { useDesktopWorkspace } from "../layout/DesktopWorkspace";
import { Notice } from "../layout/Notice";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import { Projects } from "../settings/agents/Projects";
import { MemoryHint } from "../settings/MemoryHint";
import { AgentTile } from "../viewer/comments/AuthorFace";
import { type AgentRow, rowsOf, statusWords, unnamedToggle } from "./agentRows";
import { LinkDialog } from "./Links";
import { inScope, parseScope } from "./namespaces";
import { HolderDialog, RolesTab } from "./RolesTab";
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
function Toolbar({
  rows,
  tab,
  q,
  change,
  add,
}: {
  rows: AgentRow[];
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
            const options = unique(rows.map((r) => value(r, k)));
            return (
              <label key={k}>
                {k.charAt(0).toUpperCase() + k.slice(1)}
                <select
                  ref={k === "project" ? project : undefined}
                  name={k}
                  defaultValue={
                    options.find((x) =>
                      parts.some(
                        (t) =>
                          t.replaceAll('"', "").toLowerCase() ===
                          k + ":" + x.toLowerCase(),
                      ),
                    ) ?? ""
                  }
                >
                  <option value="">Any {k}</option>
                  {options.map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
            );
          })}
          <small>
            For status, type <code>status:live</code> or{" "}
            <code>status:queued</code> in search.
          </small>
          <footer className="flex spread">
            <button type="button" className="link" onClick={() => apply()}>
              Clear filters
            </button>
            <button type="submit" className="btn primary">
              Apply
            </button>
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
    links = useBusLinks(tab === "projects");
  const location = useLocation();
  const { history } = useRouter();
  const table = useRef<HTMLDivElement>(null);
  const position = location.state.agentListPosition;
  const ready = agents.isSuccess && (tab !== "roles" || roles.isSuccess);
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
  function update(key: string, v: string) {
    if (v) params.set(key, v);
    else params.delete(key);
    void navigate({
      to: location.pathname + "?" + params,
      replace: true,
      resetScroll: false,
    } as never);
  }
  const sessions = agents.data?.agents ?? [],
    all = rowsOf(sessions).map((r) =>
      r.unnamed ? { ...r, label: `Session on ${r.machineShort}` } : r,
    );
  const assignments = roles.data?.roles ?? [];
  const projects = unique(all.map((r) => r.agent.namespace));
  const counts = {
    sessions: all.filter((r) => !r.unnamed).length,
    roles: assignments.length,
    projects: projects.length,
  };
  const roleTab = tab === "roles",
    grouped = tab === "projects";
  const candidates = roleTab
    ? assignments.flatMap((role) => {
        const row = all.find((r) => r.agent.id === role.agentId);
        return row ? [{ ...row, label: role.name, assignment: role }] : [];
      })
    : all.filter((r) => inScope(r.agent, parseScope(scope)));
  const matches = candidates.filter((r) => matchesAgent(r, q));
  const rows = matches.filter((r) => roleTab || !r.unnamed || show || q);
  const hidden = matches.filter((r) => r.unnamed).length;
  const free = roleTab
    ? assignments.filter(
        (role) =>
          !all.some((r) => r.agent.id === role.agentId) &&
          role.name.toLowerCase().includes(q.toLowerCase()),
      )
    : [];
  const failure =
    roleTab && roles.isError ? roles : agents.isError ? agents : null;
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
  const renderRow = (r: AgentRow & { assignment?: BusRole }) => {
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
    const role = r.assignment;
    return (
      <div className="item" key={role?.id ?? r.agent.id}>
        <AppLink
          className="row"
          data-selected={position?.id === (role?.id ?? r.agent.id) || undefined}
          data-agent-row={role?.id ?? r.agent.id}
          onClick={openProfile}
          href={`/agents/${role ? "role" : "session"}/${encodeURIComponent(role?.id ?? r.agent.id)}?${back}`}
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
                {r.role && !roleTab && (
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
          {!role && <ChevronRight className="arrow" />}
        </AppLink>
        {role && (
          <button
            type="button"
            className="icon more"
            aria-label={`Manage ${role.name}`}
            onClick={() => edit(role)}
          >
            <Ellipsis />
          </button>
        )}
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
    <>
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
              rows={all}
              tab={tab}
              q={q}
              change={(v) => update("q", v)}
              add={add}
            />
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
            ) : agents.isPending || (roleTab && roles.isPending) ? (
              <div className="table zero" role="status">
                Loading…
              </div>
            ) : !agents.data?.live || (roleTab && !roles.data?.live) ? (
              <Notice tone="warning">{LIVE_DOWN}</Notice>
            ) : (
              <div className={`table ${tab}`}>
                {rows.length || free.length ? (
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
                        <span>{roleTab ? "Role" : "Agent"}</span>
                        <span>Activity</span>
                        <span>Project</span>
                        <span>Status</span>
                      </div>
                      {rows.map(renderRow)}
                      {free.map((r) => (
                        <div key={r.id} className="item vacant">
                          <span className="tile ghost">
                            <UserRound />
                          </span>
                          <div className="grow cell">
                            {r.agentId ? (
                              <AppLink
                                data-agent-row={r.id}
                                onClick={openProfile}
                                href={`/agents/role/${r.id}?${back}`}
                              >
                                {r.name}
                              </AppLink>
                            ) : (
                              <b className="name">{r.name}</b>
                            )}
                            <small>
                              {r.awayHolder
                                ? "Away"
                                : r.agentId
                                  ? "Checking"
                                  : "Unassigned"}
                            </small>
                          </div>
                          <button
                            type="button"
                            className="btn"
                            onClick={() => edit(r)}
                          >
                            Assign
                          </button>
                        </div>
                      ))}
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
                        : roleTab
                          ? "Give a session a name that stays with the role."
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
                        {roleTab ? "Add role" : "Link project"}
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
            {rows.some((r) => r.agent.state === "queued") && (
              <p className="help">
                Queued messages expire if the machine doesn’t reconnect within
                one hour.
              </p>
            )}
          </>
        )}
      </div>
      {tab === "sessions" && <MemoryHint consolidated />}
      {roleTab && (
        <details
          open={!!roles.isError || !!proposal || !!roles.data?.proposals.length}
        >
          <summary>Manage roles and requests</summary>
          <RolesTab proposal={proposal} />
        </details>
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
    </>
  );
}
