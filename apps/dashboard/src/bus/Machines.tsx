// #1293: Settings › Machines (Design's "Bus pages in the dashboard", option 1).
import type { BusAgent, BusMachine } from "@oa/shared";
import {
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useIsMobile,
} from "@oa/ui/shadcn";
import { useState } from "react";
import { ApiClientError } from "../api/client";
import {
  useBusAgents,
  useBusMachines,
  useRevokeBusMachine,
  useSetBusUpdatesPaused,
} from "../api/queries";
import { LoadError } from "../layout/LoadError";
import { Notice } from "../layout/Notice";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { ConfirmDialog } from "../settings/ConfirmDialog";
import { Switch } from "../settings/spaces/Switch";
import { muted, SettingsCard, STACK } from "../settings/ui";
import { dayTime, shortDate } from "./format";
import {
  APPROVE_PATH,
  LIVE_DOWN,
  liveAgents,
  type Status,
  StatusBadge,
} from "./ui";

/** Live, Offline, Unknown (the bus couldn't be asked) or Revoked. */
export const machineStatus = (m: BusMachine): Status =>
  m.revokedAt !== null
    ? "Revoked"
    : m.connected === null
      ? "Unknown"
      : m.connected
        ? "Live"
        : "Offline";

/** Live agents on `m`, or null when that can't be known (revoked rows show None). */
export function liveOn(
  m: BusMachine,
  agents: BusAgent[] | undefined,
): number | null {
  if (m.revokedAt !== null) return 0;
  if (agents === undefined || m.connected === null) return null;
  return agents.filter((a) => a.machineId === m.id && a.state === "live")
    .length;
}

/** "2 live", never a raw count of rows. */
export const machinesSummary = (ms: BusMachine[]) =>
  `${ms.filter((m) => m.revokedAt === null && m.connected === true).length} live`;

const lastUsed = (m: BusMachine) =>
  m.lastUsedAt === null ? "Never" : dayTime(m.lastUsedAt);
const liveText = (n: number | null) =>
  n === null ? "—" : n === 0 ? "None" : String(n);

function ConnectLink({
  label,
  primary = false,
}: {
  label: string;
  primary?: boolean;
}) {
  return (
    <Button asChild variant={primary ? "default" : "outline"} size="sm">
      <a href={APPROVE_PATH} target="_blank" rel="noopener">
        {label}
      </a>
    </Button>
  );
}

function Empty() {
  return (
    <div className="grid gap-[var(--oa-space-3)]">
      <div className="grid gap-[2px]">
        <p className="m-0 font-medium">No machines yet</p>
        <p className={`m-0 ${muted}`}>
          Connect a computer so the AI agents on it can reach your agents on
          your other machines.
        </p>
      </div>
      <ol className="m-0 grid list-decimal gap-[var(--oa-space-2)] ps-[var(--oa-space-5)] text-[length:var(--oa-text-sm)]">
        <li>
          Ask any AI agent to set up the Open Artifacts bus client and connect
          it to <span className="font-mono">{location.host}</span>.
        </li>
        <li>
          It prints a code. Type it at{" "}
          <span className="font-mono">
            {location.host}
            {APPROVE_PATH}
          </span>
          , then approve the machine. <ConnectLink label="Enter a code" />
        </li>
      </ol>
    </div>
  );
}

function Row({
  m,
  live,
  stacked,
  onRevoke,
}: {
  m: BusMachine;
  /** undefined: revoke-only, where live agents aren't listed (#1447). */
  live: number | null | undefined;
  stacked: boolean;
  onRevoke: () => void;
}) {
  const badge = (
    <StatusBadge
      status={machineStatus(m)}
      text={
        m.revokedAt === null ? undefined : `Revoked ${shortDate(m.revokedAt)}`
      }
    />
  );
  const revoke = m.revokedAt === null && (
    <Button
      variant="outline"
      size="sm"
      aria-label={`Revoke ${m.label}`}
      onClick={onRevoke}
    >
      Revoke
    </Button>
  );
  if (stacked)
    return (
      <li
        className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-[var(--oa-space-3)] gap-y-[2px] border-b py-[var(--oa-space-3)] last:border-b-0 ${
          m.revokedAt === null ? "" : "text-muted-foreground"
        }`}
      >
        <span className="min-w-0 truncate font-medium">{m.label}</span>
        <span className="justify-self-end">{badge}</span>
        <span className={muted}>
          {live !== undefined && `Live agents ${liveText(live)} · `}Last used{" "}
          {lastUsed(m)} · Added {shortDate(m.createdAt)}
        </span>
        <span className="justify-self-end">{revoke}</span>
      </li>
    );
  return (
    <TableRow
      className={m.revokedAt === null ? undefined : "text-muted-foreground"}
    >
      <TableCell className="font-medium">{m.label}</TableCell>
      <TableCell>{badge}</TableCell>
      {live !== undefined && <TableCell>{liveText(live)}</TableCell>}
      <TableCell>{lastUsed(m)}</TableCell>
      <TableCell>{shortDate(m.createdAt)}</TableCell>
      <TableCell className="text-right">{revoke}</TableCell>
    </TableRow>
  );
}

/** Revoked in the reloaded list, but the request failed: its connection didn't close. */
export const revokePartialLine = (label: string) =>
  `${label} is revoked and can't reconnect, but its open connection didn't close. Try again to close it.`;

/** Design's copy for a failed revoke the reloaded list doesn't show revoked. */
export const revokeFailedLine = (label: string) =>
  `${label} may not be revoked yet, and its connection may still be open. Try again.`;

/** The capped line, as Settings › Connections says it. */
export const REVOKE_ONLY_LINE =
  "You can't connect new machines. You can revoke these.";

/** The owner's Updates card, in one place (#2552). */
export const UPDATES_COPY = {
  title: "Updates",
  label: "Pause updates",
  off: "Machines update the bus by themselves, 24 hours after this instance gets a new release. If this instance names a version, they move to that one instead. Anyone can still turn updates off on their own machine.",
  on: "Paused. Every machine on this instance stays on the version it has now, until you turn this off.",
} as const;

/** Only the owner is told the state (the read omits it for everyone else), so only the owner sees this. */
function UpdatesCard({
  paused,
  onChange,
  saving,
}: {
  paused: boolean;
  onChange: (next: boolean) => void;
  saving: boolean;
}) {
  return (
    <SettingsCard id="oa-updates-h" title={UPDATES_COPY.title}>
      <div className="flex items-start justify-between gap-[var(--oa-space-3)]">
        <div className="grid gap-[2px]">
          <p id="oa-updates-label" className="m-0 font-medium">
            {UPDATES_COPY.label}
          </p>
          <p id="oa-updates-state" className={`m-0 ${muted}`}>
            {paused ? UPDATES_COPY.on : UPDATES_COPY.off}
          </p>
        </div>
        <Switch
          label={UPDATES_COPY.label}
          labelledBy="oa-updates-label"
          checked={paused}
          disabled={saving}
          describedBy="oa-updates-state"
          onChange={onChange}
        />
      </div>
    </SettingsCard>
  );
}

export function Machines({
  revokeOnly = false,
  embedded = false,
}: {
  revokeOnly?: boolean;
  /** #6175: embedded inline inside Settings > AI Apps & Access (#machines). */
  embedded?: boolean;
}) {
  useDocumentTitle(embedded ? null : "Machines");
  const q = useBusMachines();
  // GET bus/agents is 404 without canConnect: revoke-only never asks.
  const agents = useBusAgents(!revokeOnly);
  const revoke = useRevokeBusMachine();
  const pause = useSetBusUpdatesPaused();
  const stacked = useIsMobile();
  const [pick, setPick] = useState<BusMachine | null>(null);
  /**
   * A failed revoke, by what we know: "partial" when the reply says the
   * revoke landed and only the close failed (revoke_not_closed, #1453), else
   * whatever the reloaded list says. Try again reopens the dialog either way.
   */
  const [failed, setFailed] = useState<{
    m: BusMachine;
    revoked: boolean;
  } | null>(null);
  const agentList = agents.data?.live ? agents.data.agents : undefined;
  const liveFor = (m: BusMachine) =>
    revokeOnly ? undefined : liveOn(m, agentList);
  const machines = q.data?.machines ?? [];
  const unknown =
    machines.some((m) => m.revokedAt === null && m.connected === null) ||
    (!revokeOnly &&
      agents.data?.live === false &&
      machines.some((m) => m.revokedAt === null));

  const doRevoke = async (m: BusMachine) => {
    setPick(null);
    setFailed(null);
    try {
      await revoke.mutateAsync(m.id);
      toast({ title: `${m.label} revoked.`, tone: "success" });
    } catch (e) {
      // The server says which half failed: revoke_not_closed means the machine
      // is revoked and only its open connection stayed up, so no reload is
      // needed to say exactly what happened (#1453).
      if (e instanceof ApiClientError && e.code === "revoke_not_closed") {
        setFailed({ m, revoked: true });
        return;
      }
      // Anything else says nothing sure about the revoke: the reloaded list does.
      const after = await q.refetch();
      const row = after.data?.machines.find((x) => x.id === m.id);
      setFailed({ m, revoked: row !== undefined && row.revokedAt !== null });
    }
  };

  const pickLive = pick ? liveOn(pick, agentList) : null;
  return (
    <div className={STACK}>
      {failed && (
        <Notice
          tone="danger"
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPick(failed.m)}
            >
              Try again
            </Button>
          }
        >
          {failed.revoked
            ? revokePartialLine(failed.m.label)
            : revokeFailedLine(failed.m.label)}
        </Notice>
      )}
      {unknown && <Notice tone="warning">{LIVE_DOWN}</Notice>}
      <SettingsCard
        id="oa-machines-h"
        title="Your machines"
        subtitle={machines.length ? machinesSummary(machines) : undefined}
        action={
          !revokeOnly && machines.length > 0 ? (
            <ConnectLink label="Connect a machine" primary />
          ) : undefined
        }
      >
        {revokeOnly && <p className={`m-0 ${muted}`}>{REVOKE_ONLY_LINE}</p>}
        {q.isPending ? (
          <p className={`m-0 ${muted}`}>Loading…</p>
        ) : q.isError ? (
          <LoadError
            title="Couldn't load your machines."
            error={q.error}
            busy={q.isFetching}
            onRetry={() => void q.refetch()}
          />
        ) : machines.length === 0 ? (
          revokeOnly ? (
            <p className={`m-0 ${muted}`}>No machines left to revoke.</p>
          ) : (
            <Empty />
          )
        ) : stacked ? (
          <ul aria-label="Your machines" className="m-0 list-none p-0">
            {machines.map((m) => (
              <Row
                key={m.id}
                m={m}
                live={liveFor(m)}
                stacked
                onRevoke={() => setPick(m)}
              />
            ))}
          </ul>
        ) : (
          <Table aria-label="Your machines">
            <TableHeader>
              <TableRow>
                <TableHead>Machine</TableHead>
                <TableHead>Status</TableHead>
                {!revokeOnly && <TableHead>Live agents</TableHead>}
                <TableHead>Last used</TableHead>
                <TableHead>Added</TableHead>
                <TableHead className="text-right">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {machines.map((m) => (
                <Row
                  key={m.id}
                  m={m}
                  live={liveFor(m)}
                  stacked={false}
                  onRevoke={() => setPick(m)}
                />
              ))}
            </TableBody>
          </Table>
        )}
        {machines.length > 0 && (
          <p className={`m-0 ${muted}`}>
            Machines you approved can reach each other's agents, as you. Only
            you see this list.
          </p>
        )}
      </SettingsCard>
      {q.data?.updatesPaused !== undefined && (
        <UpdatesCard
          paused={q.data.updatesPaused}
          saving={pause.isPending}
          onChange={(next) => pause.mutate(next)}
        />
      )}
      {pick && (
        <ConfirmDialog
          open
          onClose={() => setPick(null)}
          title={`Revoke "${pick.label}"?`}
          body={
            <p>
              Its connection closes at once and{" "}
              {pickLive
                ? `its ${liveAgents(pickLive)} ${pickLive === 1 ? "leaves" : "leave"}`
                : "its agents leave"}{" "}
              the list. Messages to them are refused. This can't be undone.
            </p>
          }
          confirm="Revoke"
          danger
          onConfirm={() => void doRevoke(pick)}
        />
      )}
    </div>
  );
}
