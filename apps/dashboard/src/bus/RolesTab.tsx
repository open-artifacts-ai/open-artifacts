// #3933 PR 2: the consolidated Agents view's Roles tab. All of a member's
// roles, one row each with a live / away / vacant status dot, its holder (or
// last holder), and the actions the approved spec (uzUe4r8HfRSig2tU) calls for:
// Move (held or away), Assign (vacant), Free (held or away) and + Add role.
// The holder picker lists every live session open in the role's namespace
// (global ones too), whether or not it already holds a role, and says which
// role becomes vacant when it does. Above the list, the one-time "Cleared N
// roles that came from session names" banner (GET R.busRolesCleared) offers
// Restore per role and a Dismiss that acknowledges the notice.
import type {
  BusAgent,
  BusClearedRole,
  BusRole,
  BusRoleProposal,
} from "@oa/shared";
import { Button, Input, Label } from "@oa/ui/shadcn";
import { useLocation } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import {
  useAcknowledgeClearedRoles,
  useBusAgents,
  useBusRoles,
  useBusRolesCleared,
  useDismissClearedRole,
  usePutBusRole,
  useRestoreClearedRole,
} from "../api/queries";
import { LoadError } from "../layout/LoadError";
import { Modal } from "../layout/Modal";
import { Notice } from "../layout/Notice";
import { cardOf, pending, roleError } from "../settings/agents/RolesAndAccess";
import { ConfirmDialog } from "../settings/ConfirmDialog";
import { OptionSelect } from "../settings/OptionSelect";
import { errorText, muted } from "../settings/ui";
import { awayAge } from "./agentRows";
import { shortDate } from "./format";
import { shortName } from "./namespaces";
import { RoleCard } from "./RoleCard";
import { holderOption, RoleHolder } from "./RoleHolder";
import { LIVE_DOWN } from "./ui";

/** live / away / vacant / checking (while agents haven't loaded or are unavailable). */
export type RoleStatus = "live" | "away" | "vacant" | "checking";

export function roleStatus(
  role: BusRole,
  holder?: BusAgent,
  agentsKnown = true,
): RoleStatus {
  if (role.awayHolder) return "away";
  if (role.vacant) return "vacant";
  if (!agentsKnown || !holder) return "checking";
  return holder.state === "live" ? "live" : "away";
}

/** A dot plus the word, in the same tones the design uses (never colour alone). */
function RoleDot({ status }: { status: RoleStatus }) {
  const tone =
    status === "live"
      ? "bg-[var(--oa-success-soft)] text-[var(--oa-success-fg)]"
      : status === "away"
        ? "bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]"
        : "bg-secondary text-muted-foreground";
  const dot =
    status === "live"
      ? "bg-current"
      : "bg-transparent shadow-[inset_0_0_0_1.5px_currentColor]";
  const word =
    status === "live"
      ? "Live"
      : status === "away"
        ? "Away"
        : status === "vacant"
          ? "Vacant"
          : "Checking";
  return (
    <span
      data-role-status={status}
      className={`inline-flex h-[20px] items-center gap-[5px] rounded-full px-[8px] text-[length:var(--oa-text-xs)] font-medium ${tone}`}
    >
      <span aria-hidden="true" className={`size-[7px] rounded-full ${dot}`} />
      {word}
    </span>
  );
}

/** Session and machine for held roles, or the last holder for a vacant role. */
function HolderLine({
  role,
  holder,
  status,
}: {
  role: BusRole;
  holder?: BusAgent;
  status: RoleStatus;
}) {
  if (status === "vacant") {
    return (
      <span className={muted}>
        Vacant
        {role.lastHolderName &&
        role.lastHolderName.toLowerCase() !== role.name.toLowerCase()
          ? ` · last held by ${role.lastHolderName}, ${shortDate(role.freedAt ?? role.setAt)}`
          : ""}
      </span>
    );
  }
  return (
    <span className={muted}>
      <RoleHolder role={role} agent={holder} />
      {status === "away" && (
        <span className="block">{awayAge(role.awaySince)}</span>
      )}
    </span>
  );
}

export function HolderDialog({
  initialAgent,
  role,
  roles,
  agents,
  onClose,
}: {
  initialAgent?: BusAgent;
  /** null: Add a role. */
  role: BusRole | null;
  roles: BusRole[];
  agents: BusAgent[];
  onClose: () => void;
}) {
  const put = usePutBusRole();
  const all = [...new Set(agents.map((a) => a.namespace))].sort();
  const [name, setName] = useState(role?.name ?? "");
  const [ns, setNs] = useState<string | null>(
    role?.namespace ?? initialAgent?.namespace ?? null,
  );
  const [holder, setHolder] = useState<string | null>(() => {
    if (!role?.agentId)
      return initialAgent?.state === "live" ? initialAgent.id : null;
    return agents.some(
      (a) =>
        a.id === role.agentId &&
        a.state === "live" &&
        (a.namespace === role.namespace || a.global),
    )
      ? role.agentId
      : null;
  });
  const [error, setError] = useState<string | null>(null);
  // Every live session open there (or global), whether or not it holds a role.
  const holders = agents.filter(
    (a) =>
      a.state === "live" && ns !== null && (a.namespace === ns || a.global),
  );
  const validHolder =
    holder !== null && holders.some((a) => a.id === holder) ? holder : null;
  const ok = name.trim() !== "" && ns !== null && validHolder !== null;
  const replacedRole = validHolder
    ? roles.find(
        (r) =>
          r.agentId === validHolder &&
          !r.autoName &&
          (role ? r.id !== role.id : r.namespace !== ns || r.name !== name),
      )
    : undefined;
  const save = async () => {
    if (!ok || put.isPending) return;
    setError(null);
    try {
      await put.mutateAsync({
        namespace: ns,
        name: name.trim(),
        agentId: validHolder,
        ...(replacedRole ? { replace: true } : {}),
      });
      onClose();
    } catch (e) {
      if (e instanceof ApiClientError) {
        const details = e.details as { reason?: unknown } | undefined;
        if (details?.reason === "holds_role") {
          setError(roleError(e));
          return;
        }
      }
      setError(roleError(e));
    }
  };
  const isVacant = role !== null && roleStatus(role) === "vacant";
  return (
    <Modal
      onClose={onClose}
      title={
        role === null
          ? "Add a role"
          : isVacant
            ? `Assign ${role.name}`
            : `Move ${role.name}`
      }
      description="A message to a role goes to its holder at send time."
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!ok || put.isPending} onClick={() => void save()}>
            {role === null ? "Add role" : isVacant ? "Assign" : "Move"}
          </Button>
        </>
      }
    >
      <div className="grid gap-[var(--oa-space-3)]">
        {role === null && (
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
            value={validHolder}
            disabled={ns === null}
            placeholder={
              ns === null ? "Pick a namespace first" : "Pick a live session"
            }
            options={holders.map((a) => holderOption(a, roles))}
            onChange={setHolder}
          />
          {ns !== null && holders.length === 0 && (
            <p className={`m-0 ${muted}`}>No live session is open there.</p>
          )}
        </div>
        {replacedRole && (
          <p data-role-vacates="" className={`m-0 ${muted}`}>
            <b className="text-foreground">{replacedRole.name}</b> becomes
            vacant.
          </p>
        )}
        {error && (
          <p role="alert" className={`m-0 ${errorText}`}>
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

const roleColumns =
  "sm:grid-cols-[minmax(5rem,9.25rem)_5.75rem_minmax(0,1fr)_3.875rem_7.375rem] sm:gap-3";

/** One role row: status dot, name, holder line, and the right actions. */
function RoleRow({
  role,
  holder,
  agentsKnown,
  onMove,
  onFree,
  proposals,
  agents,
  target,
}: {
  role: BusRole;
  holder?: BusAgent;
  agentsKnown: boolean;
  onMove: () => void;
  onFree: () => void;
  proposals: BusRoleProposal[];
  agents: BusAgent[];
  target?: string;
}) {
  const status = roleStatus(role, holder, agentsKnown);
  return (
    <li className="grid gap-[var(--oa-space-2)] border-b py-[9px] text-[length:var(--oa-text-sm)] last:border-b-0">
      <div
        className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 ${roleColumns}`}
      >
        <b className="truncate text-[length:var(--oa-text-sm)]">{role.name}</b>
        <span className="justify-self-end sm:justify-self-start">
          <RoleDot status={status} />
        </span>
        <div className="col-span-2 min-w-0 sm:col-span-1">
          <HolderLine role={role} holder={holder} status={status} />
        </div>
        <span className={muted}>{shortDate(role.setAt)}</span>
        <span className="flex justify-end gap-[var(--oa-space-1)]">
          {status === "vacant" ? (
            <Button size="xs" variant="outline" onClick={onMove}>
              Assign
            </Button>
          ) : (
            <>
              <Button size="xs" variant="outline" onClick={onMove}>
                Move
              </Button>
              <Button size="xs" variant="ghost" onClick={onFree}>
                Free
              </Button>
            </>
          )}
        </span>
      </div>
      {proposals.map((p) => {
        const targeted = target === p.id;
        return (
          <div
            key={p.id}
            data-role-card-target={targeted ? "" : undefined}
            className={`rounded-lg border bg-secondary/40 p-[var(--oa-space-3)] ${
              targeted ? "ring-2 ring-[var(--oa-accent)]" : ""
            }`}
          >
            <RoleCard card={cardOf(p, agents)} />
          </div>
        );
      })}
    </li>
  );
}

/** The one-time "Cleared N roles" notice: Restore per role, Dismiss acknowledges. */
export function ClearedBanner({ ns }: { ns: string[] }) {
  const cleared = useBusRolesCleared();
  const restore = useRestoreClearedRole();
  const dismiss = useDismissClearedRole();
  const acknowledge = useAcknowledgeClearedRoles();
  const [error, setError] = useState<string | null>(null);
  if (cleared.isPending) return null;
  if (cleared.isError) {
    return (
      <LoadError
        title="Couldn't load cleared roles."
        error={cleared.error}
        busy={cleared.isFetching}
        onRetry={() => void cleared.refetch()}
      />
    );
  }
  if (!cleared.data?.live) return null;
  const list = cleared.data.cleared;
  if (cleared.data.acknowledged || list.length === 0) return null;
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(roleError(e));
    }
  };
  return (
    <Notice tone="warning">
      <div data-cleared-roles="" className="grid gap-[var(--oa-space-2)]">
        <b>
          Cleared {list.length} role{list.length === 1 ? "" : "s"} that came
          from session names
        </b>
        <ul className="m-0 grid list-none gap-[var(--oa-space-2)] p-0">
          {list.map((c: BusClearedRole) => (
            <li
              key={c.id}
              className="flex flex-wrap items-center gap-[var(--oa-space-2)]"
            >
              <span className="mr-auto min-w-0">
                <span className={muted}>
                  {c.name} in {shortName(c.namespace, ns)}
                  {c.holderName ? ` · held by ${c.holderName}` : ""}
                </span>
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={restore.isPending}
                onClick={() => void run(() => restore.mutateAsync(c.id))}
              >
                Restore
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={dismiss.isPending}
                onClick={() => void run(() => dismiss.mutateAsync(c.id))}
              >
                Dismiss
              </Button>
            </li>
          ))}
        </ul>
        {error && (
          <p role="alert" className={`m-0 ${errorText}`}>
            {error}
          </p>
        )}
        <span>
          <Button
            size="sm"
            variant="ghost"
            disabled={acknowledge.isPending}
            onClick={() => void run(() => acknowledge.mutateAsync(true))}
          >
            Dismiss all
          </Button>
        </span>
      </div>
    </Notice>
  );
}

export function RolesTab({ proposal }: { proposal?: string }) {
  const roles = useBusRoles();
  const agents = useBusAgents(true, true);
  const put = usePutBusRole();
  const targetProposal = useLocation({
    select: (l) => new URLSearchParams(l.searchStr).get("proposal"),
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const scrolled = useRef<string | null>(null);
  const [editing, setEditing] = useState<BusRole | "new" | null>(null);
  const [freeing, setFreeing] = useState<BusRole | null>(null);
  const [freeError, setFreeError] = useState<string | null>(null);
  const target = proposal ?? targetProposal ?? undefined;
  useEffect(() => {
    if (!target || !roles.data?.live) return;
    if (scrolled.current === target) return;
    const el = [
      ...(rootRef.current?.querySelectorAll<HTMLElement>("[data-role-card]") ??
        []),
    ].find((node) => node.dataset.roleCard === target);
    if (!el) return;
    scrolled.current = target;
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center" });
    }
  }, [target, roles.data]);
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
  const agentsKnown = agents.isSuccess && agents.data.live;
  const live = agentsKnown ? agents.data.agents : [];
  const holders = new Map(live.map((a) => [a.id, a]));
  const all = [
    ...new Set([
      ...live.map((a) => a.namespace),
      ...roles.data.roles.map((r) => r.namespace),
    ]),
  ];
  const list = roles.data.roles;
  const byProject = new Map<string, BusRole[]>();
  for (const role of list) {
    const group = byProject.get(role.namespace);
    if (group) group.push(role);
    else byProject.set(role.namespace, [role]);
  }
  const waitingAll = pending(roles.data.proposals);
  const onRow = (r: BusRole) =>
    waitingAll.filter((p) => p.action !== "set" && p.roleId === r.id);
  const waiting = waitingAll.filter(
    (p) => p.action === "set" || !list.some((r) => r.id === p.roleId),
  );
  return (
    <div ref={rootRef} className="grid min-w-0 gap-[var(--oa-space-5)]">
      <ClearedBanner ns={all} />
      <section
        aria-label="Roles"
        className="grid min-w-0 gap-[var(--oa-space-3)]"
      >
        <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
          <h2 className="m-0 text-[length:var(--oa-text-lg)] font-semibold">
            Roles
          </h2>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setEditing("new")}
            className="ms-auto"
          >
            + Add role
          </Button>
        </div>
        {list.length === 0 ? (
          <p className={`m-0 ${muted}`}>
            No roles yet. A role is a stable name, like reviewer, that points at
            whichever agent holds it.
          </p>
        ) : (
          [...byProject].map(([namespace, group]) => (
            <div key={namespace} className="min-w-0">
              <h3 className="m-0 flex items-center gap-1.5 border-b pt-2.5 pb-1.5 text-xs font-semibold">
                {shortName(namespace, all)}{" "}
                <span className="rounded-full bg-secondary px-1.5 text-muted-foreground">
                  {group.length}
                </span>
              </h3>
              <div
                aria-hidden="true"
                className={`hidden border-b py-1.5 text-xs font-semibold text-muted-foreground sm:grid ${roleColumns}`}
              >
                <span>Role</span>
                <span>Status</span>
                <span>Held by (session)</span>
                <span>Set</span>
                <span className="text-right">Actions</span>
              </div>
              <ul
                aria-label={`Roles in ${shortName(namespace, all)}`}
                className="m-0 list-none p-0"
              >
                {group.map((r) => (
                  <RoleRow
                    key={r.id}
                    role={r}
                    holder={holders.get(r.agentId ?? "")}
                    agentsKnown={agentsKnown}
                    onMove={() => setEditing(r)}
                    onFree={() => {
                      setFreeError(null);
                      setFreeing(r);
                    }}
                    proposals={onRow(r)}
                    agents={live}
                    target={target}
                  />
                ))}
              </ul>
            </div>
          ))
        )}
      </section>
      {waiting.length > 0 && (
        <section
          aria-label="Waiting for you"
          className="grid min-w-0 gap-[var(--oa-space-3)]"
        >
          <h2 className="m-0 text-[length:var(--oa-text-lg)] font-semibold">
            Waiting for you
          </h2>
          <p className={`m-0 ${muted}`}>
            An AI agent asked for a change. Nothing changes unless you say yes.
          </p>
          <ul className="m-0 grid list-none gap-[var(--oa-space-2)] p-0">
            {waiting.map((p) => {
              const targeted = target === p.id;
              return (
                <li
                  key={p.id}
                  data-role-card-target={targeted ? "" : undefined}
                  className={`rounded-lg border bg-secondary/40 p-[var(--oa-space-3)] text-[length:var(--oa-text-sm)] ${
                    targeted ? "ring-2 ring-[var(--oa-accent)]" : ""
                  }`}
                >
                  <RoleCard card={cardOf(p, live)} />
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {editing && (
        <HolderDialog
          role={editing === "new" ? null : editing}
          roles={list}
          agents={live}
          onClose={() => setEditing(null)}
        />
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
    </div>
  );
}
