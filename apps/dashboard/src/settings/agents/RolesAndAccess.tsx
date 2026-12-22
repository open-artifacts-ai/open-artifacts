// #1293: Roles and access (#1296 roles, #1372 proposals), now Settings ›
// Agents › Roles and access (#3533) as plain sections, no inner box. The
// Access card waits for grants (#1346). #3132: a proposal shows as the
// handover card, on its role's row (or under "Waiting for you" when the role
// is new), and Yes or No answers it here.
import type {
  BusAgent,
  BusRole,
  BusRoleProposal,
  RoleCard as RoleCardData,
} from "@oa/shared";
import { BusNameLookupSchema, R } from "@oa/shared";
import {
  Button,
  Input,
  Label,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useIsMobile,
} from "@oa/ui/shadcn";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { Fragment, useEffect, useRef, useState } from "react";
import { ApiClientError, api } from "../../api/client";
import {
  useBusAgents,
  useBusRoles,
  useDeleteBusRole,
  usePutBusRole,
} from "../../api/queries";
import { roleHolderLabel, shortDate } from "../../bus/format";
import { shortName } from "../../bus/namespaces";
import { RoleCard } from "../../bus/RoleCard";
import { holderOption, RoleHolder } from "../../bus/RoleHolder";
import { LIVE_DOWN, StatusBadge } from "../../bus/ui";
import { LoadError } from "../../layout/LoadError";
import { Modal } from "../../layout/Modal";
import { Notice } from "../../layout/Notice";
import { AppLink } from "../../library/AppLink";
import { ConfirmDialog } from "../ConfirmDialog";
import { OptionSelect } from "../OptionSelect";
import { errorText, muted, SettingsCard, STACK } from "../ui";

/** PUT R.busRoles refusals (409 details.reason) as plain lines. */
export const ROLE_REFUSALS: Record<string, string> = {
  name_taken: "That name is taken in this namespace. Pick another.",
  agent_not_open: "That agent isn't open in this namespace anymore.",
  holds_role: "That session already holds another role.",
  role_limit: "You have the most roles allowed. Remove one first.",
  no_bus: "Connect a machine first.",
};
const INVALID = "Use lowercase letters, numbers, dots, dashes or underscores.";

export function roleError(e: unknown): string {
  if (e instanceof ApiClientError) {
    const reason = (e.details as { reason?: unknown } | undefined)?.reason;
    if (
      reason === "name_taken" &&
      Array.isArray((e.details as { reservations?: unknown }).reservations)
    )
      return e.message;
    if (typeof reason === "string" && ROLE_REFUSALS[reason])
      return ROLE_REFUSALS[reason];
    if (e.code === "bad_request") return INVALID;
  }
  return "That didn't save. Try again.";
}

/** The pending proposals that can still be answered (the card's window, a day). */
export const pending = (ps: BusRoleProposal[], now = Date.now()) =>
  ps.filter((p) => p.status === "pending" && Date.parse(p.expiresAt) > now);

/** A proposal as the handover card shows it; the holder's state is read from the open agents (away: since it closed). */
export function cardOf(p: BusRoleProposal, agents: BusAgent[]): RoleCardData {
  const prior = p.priorAgentId
    ? agents.find((a) => a.id === p.priorAgentId)
    : undefined;
  return {
    proposalId: p.id,
    action: p.action,
    name: p.name,
    namespace: p.namespace,
    agentName: p.agentName,
    priorHolderName: p.priorHolderName,
    targetMachine:
      p.targetMachine ?? agents.find((a) => a.id === p.agentId)?.machineLabel,
    priorMachine: p.priorMachine ?? prior?.machineLabel,
    holder: p.awaySince
      ? { state: "away", since: p.awaySince }
      : prior
        ? {
            state: prior.state === "live" ? "live" : "away",
            since: prior.state === "live" ? null : prior.since,
          }
        : null,
    ...(p.transfer ? { transfer: p.transfer } : {}),
    expiresAt: p.expiresAt,
  };
}

function RoleDialog({
  role,
  roles,
  agents,
  onClose,
}: {
  /** null: Add a role. */
  role: BusRole | null;
  roles: BusRole[];
  agents: BusAgent[];
  onClose: () => void;
}) {
  const put = usePutBusRole();
  const all = [...new Set(agents.map((a) => a.namespace))].sort();
  const [name, setName] = useState(role?.name ?? "");
  const [ns, setNs] = useState<string | null>(role?.namespace ?? null);
  const [holder, setHolder] = useState<string | null>(role?.agentId ?? null);
  const [error, setError] = useState<string | null>(null);
  const [confirmReplace, setConfirmReplace] = useState<string | null>(null);
  const holders = agents.filter(
    (a) =>
      a.state === "live" && ns !== null && (a.namespace === ns || a.global),
  );
  const selected = holders.find((a) => a.id === holder);
  const targetName = name.trim();
  const ok = targetName !== "" && ns !== null && selected !== undefined;
  const heldRole =
    selected && roles.find((r) => r.agentId === selected.id && !r.autoName);
  const replacedRole =
    heldRole &&
    (role
      ? heldRole.id !== role.id
      : heldRole.namespace !== ns ||
        heldRole.name.toLowerCase() !== targetName.toLowerCase())
      ? heldRole
      : undefined;
  const sessionLabel = roleHolderLabel(heldRole, selected);
  const save = async (forceReplace = false) => {
    if (!ok) return;
    if (replacedRole && !forceReplace) {
      setConfirmReplace(replacedRole.name);
      return;
    }
    setError(null);
    try {
      await put.mutateAsync({
        namespace: ns,
        name: targetName,
        agentId: selected.id,
        ...(forceReplace ? { replace: true } : {}),
      });
      onClose();
    } catch (e) {
      if (e instanceof ApiClientError) {
        const details = e.details as
          | { reason?: unknown; currentRole?: unknown }
          | undefined;
        if (
          details?.reason === "holds_role" &&
          typeof details.currentRole === "string"
        ) {
          setConfirmReplace(details.currentRole);
          return;
        }
      }
      setError(roleError(e));
    }
  };
  return (
    <>
      <Modal
        onClose={onClose}
        title={role ? `Change holder of ${role.name}` : "Add a role"}
        description="A message to a role goes to its holder at send time."
        footer={
          <>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button disabled={!ok || put.isPending} onClick={() => void save()}>
              {role ? "Save" : "Add role"}
            </Button>
          </>
        }
      >
        <div className="grid gap-[var(--oa-space-3)]">
          {!role && (
            <>
              <div className="grid gap-[4px]">
                <Label htmlFor="oa-role-name">Name</Label>
                <Input
                  id="oa-role-name"
                  value={name}
                  autoComplete="off"
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="grid gap-[4px]">
                <span className="text-[length:var(--oa-text-sm)] font-medium">
                  Namespace
                </span>
                <OptionSelect
                  label="Namespace"
                  value={ns}
                  placeholder="Pick a namespace"
                  options={all.map((n) => ({
                    value: n,
                    label: shortName(n, all),
                  }))}
                  onChange={(v) => {
                    setNs(v);
                    setHolder(null);
                  }}
                />
              </div>
            </>
          )}
          <div className="grid gap-[4px]">
            <span className="text-[length:var(--oa-text-sm)] font-medium">
              Held by
            </span>
            <OptionSelect
              label="Held by"
              value={selected?.id ?? null}
              disabled={ns === null}
              placeholder={
                ns === null
                  ? "Pick a namespace first"
                  : "Pick an agent open there"
              }
              options={holders.map((a) => holderOption(a, roles))}
              onChange={setHolder}
            />
            {replacedRole && (
              <p className={`m-0 ${muted}`}>
                {replacedRole.name} becomes vacant.
              </p>
            )}
            {ns !== null && holders.length === 0 && (
              <p className={`m-0 ${muted}`}>
                No agent is open in this namespace.
              </p>
            )}
          </div>
          {error && (
            <p role="alert" className={`m-0 ${errorText}`}>
              {error}
            </p>
          )}
        </div>
      </Modal>
      {confirmReplace !== null && (
        <ConfirmDialog
          open
          onClose={() => setConfirmReplace(null)}
          title={`Replace ${confirmReplace} with ${name.trim()} on ${sessionLabel}?`}
          body={
            <p>
              {confirmReplace} becomes vacant. {sessionLabel} will hold{" "}
              {name.trim()} instead.
            </p>
          }
          confirm="Replace"
          onConfirm={() => {
            setConfirmReplace(null);
            void save(true);
          }}
        />
      )}
    </>
  );
}

function ReservedNameLookup() {
  const [input, setInput] = useState("");
  const [name, setName] = useState("");
  const lookup = useQuery({
    queryKey: ["bus", "reservedName", name],
    queryFn: ({ signal }) =>
      api.get(
        `${R.busRoles}?reservedName=${encodeURIComponent(name)}`,
        BusNameLookupSchema,
        signal,
      ),
    enabled: name !== "",
    retry: false,
  });
  return (
    <form
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (input.trim() === name) void lookup.refetch();
        else setName(input.trim());
      }}
    >
      <Label htmlFor="reserved-bus-name">Check a reserved name</Label>
      <div className="flex items-center gap-2">
        <Input
          className="min-w-0"
          id="reserved-bus-name"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <Button
          type="submit"
          variant="outline"
          disabled={!input.trim() || lookup.isFetching}
        >
          Check name
        </Button>
      </div>
      {name && (
        <div
          role="status"
          aria-label="Name reservations"
          className="text-sm [overflow-wrap:anywhere]"
        >
          {lookup.isFetching ? (
            "Checking…"
          ) : lookup.isError ? (
            lookup.error.message
          ) : lookup.data?.reservations.length ? (
            <ul>
              {lookup.data.reservations.map((r) => (
                <li key={JSON.stringify(r)}>
                  <strong>{r.name}</strong> · {r.namespace ?? "All projects"} ·{" "}
                  {r.holder}
                  {r.machine && ` on ${r.machine}`}
                  {r.expiresAt ? (
                    <>
                      {" "}
                      until{" "}
                      <time dateTime={r.expiresAt}>
                        {new Date(r.expiresAt).toLocaleString()}
                      </time>
                    </>
                  ) : r.kind === "minted" ? (
                    " · No expiry"
                  ) : r.kind === "queued" ? (
                    " · Offline (queued)"
                  ) : (
                    " · While live"
                  )}
                </li>
              ))}
            </ul>
          ) : (
            `No active name reservations for ${name}.`
          )}
        </div>
      )}
    </form>
  );
}

export function RolesAndAccess() {
  const roles = useBusRoles();
  const agents = useBusAgents();
  const remove = useDeleteBusRole();
  const stacked = useIsMobile();
  const targetProposal = useLocation({
    select: (l) => new URLSearchParams(l.searchStr).get("proposal"),
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const scrolled = useRef<string | null>(null);
  const [editing, setEditing] = useState<BusRole | "new" | null>(null);
  const [removing, setRemoving] = useState<BusRole | null>(null);
  useEffect(() => {
    if (!targetProposal || !roles.data?.live) return;
    if (scrolled.current === targetProposal) return;
    const el = [
      ...(rootRef.current?.querySelectorAll<HTMLElement>("[data-role-card]") ??
        []),
    ].find((node) => node.dataset.roleCard === targetProposal);
    if (!el) return;
    scrolled.current = targetProposal;
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center" });
    }
  }, [targetProposal, roles.data]);
  if (roles.isPending) return <p className={`m-0 ${muted}`}>Loading…</p>;
  if (roles.isError)
    return (
      <LoadError
        title="Couldn't load your roles."
        error={roles.error}
        busy={roles.isFetching}
        onRetry={() => void roles.refetch()}
      />
    );
  if (!roles.data.live) return <Notice tone="warning">{LIVE_DOWN}</Notice>;
  if (roles.data.needsSetup)
    return (
      <p className={`m-0 ${muted}`}>
        No machine has connected yet.{" "}
        <AppLink
          href="/settings/connections"
          className="text-[var(--oa-accent-fg)] underline underline-offset-2"
        >
          Set up connection
        </AppLink>
      </p>
    );
  const live = agents.data?.live ? agents.data.agents : [];
  const holders = new Map(live.map((a) => [a.id, a]));
  const all = [
    ...new Set([
      ...live.map((a) => a.namespace),
      ...roles.data.roles.map((r) => r.namespace),
    ]),
  ];
  const list = roles.data.roles;
  const waitingAll = pending(roles.data.proposals);
  // A proposal for a role that exists shows on that role's row; a new role's waits above.
  const onRow = (r: BusRole) =>
    waitingAll.filter((p) => p.action !== "set" && p.roleId === r.id);
  const waiting = waitingAll.filter(
    (p) => p.action === "set" || !list.some((r) => r.id === p.roleId),
  );
  const actions = (r: BusRole) => (
    <span className="flex justify-end gap-[var(--oa-space-1)]">
      <Button
        variant="ghost"
        size="sm"
        aria-label={`Change holder of ${r.name}`}
        onClick={() => setEditing(r)}
      >
        Change holder
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="text-destructive"
        aria-label={`Remove ${r.name}`}
        onClick={() => setRemoving(r)}
      >
        Remove
      </Button>
    </span>
  );
  return (
    <div ref={rootRef} className={STACK}>
      <SettingsCard
        flat
        id="oa-roles-h"
        title="Who can reach your agents"
        subtitle="Give a job a name, like OA Manager. One agent holds it at a time. A message to the role goes to that agent."
        action={
          <Button variant="outline" size="sm" onClick={() => setEditing("new")}>
            Add a role
          </Button>
        }
      >
        {list.length === 0 ? (
          <p className={`m-0 ${muted}`}>
            No roles yet. A role is a stable name, like reviewer, that points at
            whichever agent holds it.
          </p>
        ) : stacked ? (
          <ul aria-label="Roles" className="m-0 list-none p-0">
            {list.map((r) => (
              <li
                key={r.id}
                className="grid gap-[2px] border-b py-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] last:border-b-0"
              >
                <span>
                  <RoleRowSentence
                    r={r}
                    all={all}
                    holder={holders.get(r.agentId ?? "")}
                  />
                </span>
                <span className={muted}>Set {shortDate(r.setAt)}</span>
                {actions(r)}
                {onRow(r).map((p) => (
                  <RoleCardBox
                    key={p.id}
                    p={p}
                    agents={live}
                    targeted={targetProposal === p.id}
                  />
                ))}
              </li>
            ))}
          </ul>
        ) : (
          <Table aria-label="Roles">
            <TableHeader>
              <TableRow>
                <TableHead>Role</TableHead>
                <TableHead>Held by</TableHead>
                <TableHead>Namespace</TableHead>
                <TableHead>Set</TableHead>
                <TableHead className="text-right">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.map((r) => (
                <Fragment key={r.id}>
                  <TableRow>
                    <TableCell className="font-mono text-[length:var(--oa-text-xs)] font-medium">
                      {r.name}
                    </TableCell>
                    <TableCell>
                      <HolderBadge
                        r={r}
                        holder={holders.get(r.agentId ?? "")}
                      />
                    </TableCell>
                    <TableCell
                      className="text-muted-foreground"
                      title={r.namespace}
                    >
                      {shortName(r.namespace, all)}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {shortDate(r.setAt)}
                    </TableCell>
                    <TableCell>{actions(r)}</TableCell>
                  </TableRow>
                  {onRow(r).map((p) => (
                    <TableRow key={p.id} data-role-card-row={p.id}>
                      <TableCell colSpan={5}>
                        <RoleCardBox
                          p={p}
                          agents={live}
                          targeted={targetProposal === p.id}
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        )}
        <ReservedNameLookup />
      </SettingsCard>
      {/* #3533: the section's own heading comes first, so a proposal sits
          under the list it would change. */}
      {waiting.length > 0 && (
        <SettingsCard
          flat
          id="oa-proposals-h"
          title="Waiting for you"
          subtitle="An AI agent asked for a change. Nothing changes unless you say yes."
        >
          <ul className="m-0 grid list-none gap-[var(--oa-space-2)] p-0">
            {waiting.map((p) => {
              const targeted = targetProposal === p.id;
              return (
                <li
                  key={p.id}
                  data-role-card-target={targeted ? "" : undefined}
                  className={`rounded-lg border bg-secondary/40 p-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] ${targeted ? "ring-2 ring-[var(--oa-accent)]" : ""}`}
                >
                  <RoleCard card={cardOf(p, live)} />
                </li>
              );
            })}
          </ul>
        </SettingsCard>
      )}
      {editing && (
        <RoleDialog
          role={editing === "new" ? null : editing}
          roles={list}
          agents={live}
          onClose={() => setEditing(null)}
        />
      )}
      {removing && (
        <ConfirmDialog
          open
          onClose={() => setRemoving(null)}
          title={`Remove ${removing.name}?`}
          body={<p>Messages to {removing.name} are refused from now on.</p>}
          confirm="Remove"
          danger
          onConfirm={() => {
            remove.mutate(removing.id);
            setRemoving(null);
          }}
        />
      )}
    </div>
  );
}

/** "Held by" as #1453 draws it: a dot badge carrying the agent's name, the
    green Live tone only when that agent is open now, a neutral one when it
    isn't (or liveness can't be read); "Vacant" when nothing holds it. */
function HolderBadge({ r, holder }: { r: BusRole; holder?: BusAgent }) {
  const held = (!r.vacant || r.awayHolder) && r.holderName !== null;
  return (
    <StatusBadge
      status={held && holder?.state === "live" ? "Live" : "Offline"}
      wrap={held}
      text={held ? <RoleHolder role={r} agent={holder} /> : "Vacant"}
    />
  );
}

function RoleRowSentence({
  r,
  all,
  holder,
}: {
  r: BusRole;
  all: string[];
  holder?: BusAgent;
}) {
  return (
    <>
      <b className="font-mono">{r.name}</b> in {shortName(r.namespace, all)}:{" "}
      {(r.vacant && !r.awayHolder) || r.holderName === null ? (
        "vacant"
      ) : (
        <RoleHolder role={r} agent={holder} />
      )}
    </>
  );
}

/** The handover card on a role's row (#3132). */
function RoleCardBox({
  p,
  agents,
  targeted = false,
}: {
  p: BusRoleProposal;
  agents: BusAgent[];
  targeted?: boolean;
}) {
  return (
    <div
      data-role-card-target={targeted ? "" : undefined}
      className={`rounded-lg border bg-secondary/40 p-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] ${targeted ? "ring-2 ring-[var(--oa-accent)]" : ""}`}
    >
      <RoleCard card={cardOf(p, agents)} />
    </div>
  );
}
