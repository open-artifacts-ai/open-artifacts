// #1293: the namespaces list, now Settings › Agents › Projects (#3533) as plain
// sections: the design's "Projects" is today's Agents › Namespaces, moved.
import type { BusAgent, BusLink as BusLinkRow, BusRole } from "@oa/shared";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useIsMobile,
} from "@oa/ui/shadcn";
import { type LinkQuery, useProjectLinks } from "../../api/projectLinks";
import { useBusAgents, useBusLinks, useBusRoles } from "../../api/queries";
import { shortDate } from "../../bus/format";
import { LinksCard, linkedTo } from "../../bus/Links";
import {
  buildRail,
  globalsFrom,
  globalsLine,
  listOf,
  parseNamespace,
  shortName,
} from "../../bus/namespaces";
import { BusLink, LINK } from "../../bus/nav";
import { RoleHolder } from "../../bus/RoleHolder";
import { LIVE_DOWN } from "../../bus/ui";
import { LinkLoadError } from "../../folders/ProjectLinkStates";
import { FilesInto, FullName } from "../../folders/ProjectLinks";
import { LoadError } from "../../layout/LoadError";
import { Notice } from "../../layout/Notice";
import { muted, SettingsCard, STACK } from "../ui";

/** "bus-lead points at pi-3." / "reviewer is vacant. Its holder isn't open here." */
export function RoleSentence({
  role,
  holder,
}: {
  role: BusRole;
  holder?: BusAgent;
}) {
  return (role.vacant && !role.awayHolder) || role.holderName === null ? (
    <>
      <b className="font-mono">{role.name}</b> is vacant. Its holder isn't open
      here.
    </>
  ) : (
    <>
      <b className="font-mono">{role.name}</b> points at{" "}
      <RoleHolder role={role} agent={holder} />.
    </>
  );
}

function NamespacePage({
  ns,
  agents,
  roles,
  links,
  base,
  destinations,
}: {
  destinations: LinkQuery | null;
  ns: string;
  agents: BusAgent[];
  roles: BusRole[] | undefined;
  links: BusLinkRow[];
  /** The page the Projects list lives on (Settings › Agents, or the consolidated Agents view). */
  base: string;
}) {
  const all = [...new Set(agents.map((a) => a.namespace))];
  const here = agents.filter((a) => a.namespace === ns && !a.global);
  const globals = globalsLine(globalsFrom(agents, ns));
  const live = here.filter((a) => a.state === "live").length;
  const p = parseNamespace(ns);
  const machines = [...new Set(here.map((a) => a.machineLabel))].sort();
  const name = shortName(ns, all);
  const mine = (roles ?? []).filter((r) => r.namespace === ns);
  const linked = linkedTo(links, ns);
  const count = `${here.length} agent${here.length === 1 ? "" : "s"}, ${live} live`;
  return (
    <div className={STACK}>
      <p className="m-0 text-[length:var(--oa-text-sm)]">
        <BusLink to={base} className={LINK}>
          All namespaces
        </BusLink>
      </p>
      <SettingsCard
        flat
        id="oa-ns-h"
        title={name}
        subtitle={
          p.kind === "repo"
            ? `in ${p.owner} · ${count}`
            : `Folder name, no git remote · ${count}`
        }
      >
        {p.kind === "folder" && machines.length > 1 && (
          <Notice tone="warning">
            <span>
              Folders called <b>{ns}</b> on {machines.length} machines share
              this namespace, so their agents can see each other.
            </span>
          </Notice>
        )}
        <LinkLoadError query={destinations} />
        <dl className="m-0 grid grid-cols-[160px_minmax(0,1fr)] items-center gap-x-[var(--oa-space-4)] gap-y-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] max-[600px]:grid-cols-[minmax(0,1fr)] max-[600px]:gap-y-[4px]">
          <dt className="text-muted-foreground">
            {p.kind === "repo" ? "Full path" : "From"}
          </dt>
          <dd
            className={
              p.kind === "repo"
                ? "m-0 min-w-0 break-all font-mono text-[length:var(--oa-text-xs)]"
                : "m-0 min-w-0 text-[length:var(--oa-text-sm)]"
            }
          >
            {p.kind === "repo" ? ns : listOf(machines)}
          </dd>
          {destinations && (
            <>
              <dt className="text-muted-foreground">Files into</dt>
              <dd className="m-0 min-w-0">
                <FilesInto
                  detail
                  namespace={ns}
                  label={name}
                  query={destinations}
                />
              </dd>
            </>
          )}
        </dl>
        {globals && <p className={`m-0 ${muted}`}>{globals}</p>}
        {linked.length > 0 && (
          <p className="m-0 text-[length:var(--oa-text-sm)]">
            Linked with{" "}
            {listOf(linked.map((n) => shortName(n, [...all, ...linked])))}.{" "}
            <BusLink to={base} className={LINK}>
              Manage links
            </BusLink>
          </p>
        )}
        <p className="m-0 text-[length:var(--oa-text-sm)]">
          <BusLink to="/agents" search={{ in: `ns:${ns}` }} className={LINK}>
            See its agents
          </BusLink>
        </p>
      </SettingsCard>
      <SettingsCard
        flat
        id="oa-ns-roles-h"
        title="Roles in this project"
        subtitle="From Who can reach your agents. Change them there."
      >
        {roles === undefined ? (
          <p className={`m-0 ${muted}`}>Loading…</p>
        ) : mine.length === 0 ? (
          <p className={`m-0 ${muted}`}>No role in {name} yet.</p>
        ) : (
          <ul className="m-0 grid list-none gap-[var(--oa-space-3)] p-0">
            {mine.map((r) => (
              <li
                key={r.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-[var(--oa-space-4)] text-[length:var(--oa-text-sm)]"
              >
                <span>
                  <RoleSentence
                    role={r}
                    holder={agents.find((a) => a.id === r.agentId)}
                  />
                </span>
                <span className={muted}>Set {shortDate(r.setAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </SettingsCard>
    </div>
  );
}

export function Projects({
  ns,
  base = "/settings/agents",
}: {
  ns?: string;
  base?: string;
}) {
  const agents = useBusAgents();
  const roles = useBusRoles();
  const links = useBusLinks();
  const destinations = useProjectLinks();
  const stacked = useIsMobile();
  if (agents.isPending) return <p className={`m-0 ${muted}`}>Loading…</p>;
  if (agents.isError)
    return (
      <LoadError
        title="Couldn't load your namespaces."
        error={agents.error}
        busy={agents.isFetching}
        onRetry={() => void agents.refetch()}
      />
    );
  if (!agents.data.live) return <Notice tone="warning">{LIVE_DOWN}</Notice>;
  const list = agents.data.agents;
  if (ns)
    return (
      <NamespacePage
        ns={ns}
        agents={list}
        roles={roles.data?.live ? roles.data.roles : undefined}
        links={links.data?.live ? links.data.links : []}
        base={base}
        destinations={destinations}
      />
    );
  const rail = buildRail(list);
  const rows = [
    ...rail.orgs.flatMap((o) =>
      o.namespaces.map((n) => ({ ...n, where: o.owner })),
    ),
    ...rail.folders.namespaces.map((n) => ({
      ...n,
      where: `Folder on ${listOf(n.machines)}`,
    })),
  ];
  const filesInto = (row: { ns: string; label: string }) =>
    destinations && (
      <FilesInto namespace={row.ns} label={row.label} query={destinations} />
    );
  if (rows.length === 0)
    return (
      <p className={`m-0 ${muted}`}>
        Namespaces show up here while an agent is running in one.
      </p>
    );
  return (
    <div className={STACK}>
      <SettingsCard
        flat
        id="oa-nss-h"
        title="Projects"
        subtitle="Where your agents started. A code repository gives its name to the project. Any other folder uses the folder name."
      >
        <LinkLoadError query={destinations} />
        {stacked ? (
          <ul
            aria-label="Namespaces"
            className={
              destinations
                ? "project-mobile m-0 list-none p-0"
                : "m-0 list-none p-0"
            }
          >
            {rows.map((n) => (
              <li
                key={n.ns}
                className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-[var(--oa-space-3)] gap-y-[2px] border-b py-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] last:border-b-0"
              >
                <span className="min-w-0">
                  <FullName text={destinations ? n.ns : undefined}>
                    <BusLink
                      to={base}
                      search={{ ns: n.ns }}
                      title={n.ns}
                      className={
                        destinations
                          ? "project-name block truncate"
                          : `${LINK} font-medium`
                      }
                    >
                      {n.label}
                    </BusLink>
                  </FullName>
                </span>
                <span className="justify-self-end text-right tabular-nums">
                  {n.total}
                  {n.live > 0 && (
                    <span className={muted}> · {n.live} live</span>
                  )}
                </span>
                <span
                  className={`min-w-0 ${muted} ${destinations ? "col-span-full truncate" : ""}`}
                >
                  {n.where}
                </span>
                {destinations && (
                  <div className="col-span-full flex items-center justify-between gap-2 text-[12.5px]">
                    <span className="shrink-0 text-muted-foreground">
                      Files into
                    </span>
                    {filesInto(n)}
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <Table
            aria-label="Namespaces"
            className={destinations ? "project-table table-fixed" : undefined}
          >
            <TableHeader>
              <TableRow>
                <TableHead>Namespace</TableHead>
                <TableHead>In</TableHead>
                {destinations && <TableHead>Files into</TableHead>}
                <TableHead className="text-right">Agents</TableHead>
                <TableHead className="text-right">Live</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((n) => (
                <TableRow key={n.ns}>
                  <TableCell className="font-medium">
                    <FullName text={destinations ? n.ns : undefined}>
                      <BusLink
                        to={base}
                        search={{ ns: n.ns }}
                        title={n.ns}
                        className={
                          destinations ? "project-name block truncate" : LINK
                        }
                      >
                        {n.label}
                      </BusLink>
                    </FullName>
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {n.where}
                  </TableCell>
                  {destinations && <TableCell>{filesInto(n)}</TableCell>}
                  <TableCell className="text-right tabular-nums">
                    {n.total}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {n.live}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </SettingsCard>
      <LinksCard known={rows.map((r) => r.ns)} />
    </div>
  );
}
