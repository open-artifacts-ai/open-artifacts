/**
 * Self-reported agent status (agent card, AC3), on the agent row: `status`,
 * `status_label` and `status_at` are the applied update; `status_next` (JSON
 * AgentStatus) and `status_due` a coalesced one. The first update in a
 * STATUS_WINDOW_MS window applies at once; later ones only replace
 * `status_next`, which the alarm applies at `status_due` (applyDueStatus).
 * Both live in SQLite, so a pending update survives an eviction. Every close
 * clears all five (STATUS_CLEAR in the close statements, clearStatus on a
 * reopen).
 *
 * #4138: `status_seen_at` is when the agent last sent any status frame (a
 * refresh, even one equal to the applied status). A `working` status not
 * refreshed within WORKING_STATUS_TTL_MS reads as `idle` with no label
 * (statusFields, statusWire, BusHub.busyOf): `status_at` keeps when the work
 * started, so a refresh extends the TTL without resetting the busy duration.
 */
import {
  type AgentStatus,
  AgentStatusSchema,
  type AgentWaiting,
  type AgentWaitingInput,
  BAD_NS_CHARS,
  LIMITS,
  PermissionWaitLabelSchema,
  STATUS_WINDOW_MS,
  StatusLabelSchema,
  StatusStateSchema,
  workingExpired,
  workingExpiresAt,
} from "@oa/bus-protocol";
import { iso } from "./dto.js";

/** SET clause clearing applied/pending status and daemon-set waiting state (no values). */
export const STATUS_CLEAR =
  "status = null, status_label = null, status_at = null, status_seen_at = null, status_next = null, status_due = null, waiting_kind = null, waiting_label = null, waiting_since = null, waiting_notified_at = null";

/** #3363: wait duration before notifying the owner once per wait. */
export const WAITING_NOTIFY_MS = 5 * 60_000;

const BAD_LABEL_CHARS = new RegExp(BAD_NS_CHARS.source, "gu");

/**
 * Cleaned as newMachineLabel cleans a label (NFC, no control, bidi or
 * zero-width characters, trimmed), capped at maxLabelChars code points.
 * Null when nothing is left.
 */
export function cleanStatusLabel(label: string | undefined): string | null {
  if (label === undefined) return null;
  const clean = label
    .normalize("NFC")
    .replace(BAD_LABEL_CHARS, "")
    .normalize("NFC");
  const out = [...clean].slice(0, LIMITS.maxLabelChars).join("").trim();
  return out !== "" && StatusLabelSchema.safeParse(out).success ? out : null;
}

function set(
  sql: SqlStorage,
  agentId: string,
  s: AgentStatus,
  now: number,
  seenAt = now,
): void {
  sql.exec(
    "update agents set status = ?, status_label = ?, status_at = ?, status_seen_at = ?, status_next = null, status_due = null where id = ?",
    s.state,
    s.label ?? null,
    now,
    seenAt,
    agentId,
  );
}

/**
 * Applies `s` to open agent `agentId` now if its last applied update is a
 * window old (or none), else stores it as the pending one, due when that
 * window closes (the caller arms the alarm for `due`). An update equal to
 * the applied one (state and cleaned label) is no change: nothing is
 * written but a pending update is dropped (this one supersedes it), and
 * `status_at` keeps when the shown status was first applied. Every update,
 * applied or not, refreshes `status_seen_at` (#4138: the `working` TTL).
 */
export function applyStatus(
  sql: SqlStorage,
  agentId: string,
  s: { state: AgentStatus["state"]; label?: string },
  now: number,
): { applied: boolean; due: number | null } {
  const label = cleanStatusLabel(s.label);
  const next: AgentStatus =
    label === null ? { state: s.state } : { state: s.state, label };
  const row = sql
    .exec<{
      at: number | null;
      seen: number | null;
      state: string | null;
      label: string | null;
    }>(
      "select status_at as at, status_seen_at as seen, status as state, status_label as label from agents where id = ? and live = 1",
      agentId,
    )
    .toArray()[0];
  if (row === undefined) return { applied: false, due: null };
  // #4138: re-saying an expired `working` starts a new span (fresh status_at).
  if (
    row.state === next.state &&
    row.label === label &&
    !workingExpired(row.state, row.at, row.seen, now)
  ) {
    sql.exec(
      "update agents set status_seen_at = ?, status_next = null, status_due = null where id = ?",
      now,
      agentId,
    );
    return { applied: false, due: null };
  }
  if (row.at === null || now >= row.at + STATUS_WINDOW_MS) {
    set(sql, agentId, next, now);
    return { applied: true, due: null };
  }
  const due = row.at + STATUS_WINDOW_MS;
  sql.exec(
    "update agents set status_next = ?, status_due = ?, status_seen_at = ? where id = ?",
    JSON.stringify(next),
    due,
    now,
    agentId,
  );
  return { applied: false, due };
}

export type StatusChange = { id: string; namespace: string; global: number };

/**
 * Applies up to `limit` pending updates due by `now`, oldest first; returns
 * the agents that changed. A pending update on a closed agent, or one that
 * no longer parses, is dropped, never applied.
 */
export function applyDueStatus(
  sql: SqlStorage,
  now: number,
  limit: number,
): StatusChange[] {
  if (limit <= 0) return [];
  const rows = sql
    .exec<
      StatusChange & {
        live: number;
        next: string | null;
        seen: number;
        due: number;
      }
    >(
      `select id, namespace, global, live, status_next as next,
              coalesce(status_seen_at, status_due) as seen, status_due as due from agents
        indexed by agents_status_due where status_due <= ? order by status_due limit ?`,
      now,
      limit,
    )
    .toArray();
  const changed: StatusChange[] = [];
  for (const r of rows) {
    let next: AgentStatus | null = null;
    try {
      const p = AgentStatusSchema.safeParse(JSON.parse(r.next ?? "null"));
      if (p.success) next = p.data;
    } catch {
      // Unparseable: dropped below.
    }
    if (r.live === 1 && next !== null) {
      // The alarm may run late. Its execution is not evidence of a live turn.
      set(sql, r.id, next, next.state === "working" ? r.due : now, r.seen);
      changed.push({ id: r.id, namespace: r.namespace, global: r.global });
    } else
      sql.exec(
        "update agents set status_next = null, status_due = null where id = ?",
        r.id,
      );
  }
  return changed;
}

/** Clears applied and pending status of `agentIds`. */
export function clearStatus(sql: SqlStorage, agentIds: string[]): void {
  if (agentIds.length === 0) return;
  sql.exec(
    `update agents set ${STATUS_CLEAR} where id in (select value from json_each(?))`,
    JSON.stringify(agentIds),
  );
}

/** The earliest pending update's due time, or null. */
export const nextStatusDue = (sql: SqlStorage): number | null =>
  sql
    .exec<{ t: number | null }>(
      "select min(status_due) as t from agents indexed by agents_status_due where status_due is not null",
    )
    .one().t;

/** Stored status columns, as AGENT_COLS reads them. */
export type StatusCols = {
  status?: string | null;
  statusLabel?: string | null;
  statusAt?: number | null;
  /** #4138: last status frame (refresh), ms; null on rows from before it. */
  statusSeenAt?: number | null;
};

/**
 * A row's applied status as REST fields, or {} when it has none or a stored
 * value no longer validates (the agent is still listed). #4138: a `working`
 * status expired by `now` (WORKING_STATUS_TTL_MS past its last refresh) reads
 * as `idle` since it expired, with no label.
 */
export function statusFields(
  r: StatusCols,
  now: number,
): {
  status?: AgentStatus["state"];
  statusLabel?: string;
  statusAt?: string;
} {
  const state = StatusStateSchema.safeParse(r.status);
  if (!state.success || typeof r.statusAt !== "number") return {};
  const expires = workingExpiresAt(state.data, r.statusAt, r.statusSeenAt);
  if (expires !== null && now >= expires)
    return { status: "idle", statusAt: iso(expires) };
  const label =
    typeof r.statusLabel === "string" &&
    StatusLabelSchema.safeParse(r.statusLabel).success
      ? r.statusLabel
      : undefined;
  return {
    status: state.data,
    ...(label === undefined ? {} : { statusLabel: label }),
    statusAt: iso(r.statusAt),
  };
}

/** The same, as roster row (wire) fields. */
export function statusWire(
  r: StatusCols,
  now: number,
): {
  status?: AgentStatus["state"];
  status_label?: string;
  status_at?: string;
} {
  const f = statusFields(r, now);
  if (f.status === undefined || f.statusAt === undefined) return {};
  return {
    status: f.status,
    ...(f.statusLabel === undefined ? {} : { status_label: f.statusLabel }),
    status_at: f.statusAt,
  };
}

/** Stored daemon-set waiting columns (#3363), as AGENT_COLS reads them. */
export type WaitingCols = {
  waitingKind?: string | null;
  waitingLabel?: string | null;
  waitingSince?: number | null;
};

/**
 * Sets or clears an open agent's daemon-set `waiting` state (#3363) without
 * touching its self-reported `status`. Returns true only when the row changed.
 */
export function applyWaiting(
  sql: SqlStorage,
  agentId: string,
  waiting: AgentWaitingInput | null,
  now: number,
): boolean {
  const row = sql
    .exec<{ kind: string | null; label: string | null; since: number | null }>(
      "select waiting_kind as kind, waiting_label as label, waiting_since as since from agents where id = ? and live = 1",
      agentId,
    )
    .toArray()[0];
  if (row === undefined) return false;
  if (waiting === null) {
    if (row.kind === null && row.label === null && row.since === null)
      return false;
    sql.exec(
      "update agents set waiting_kind = null, waiting_label = null, waiting_since = null, waiting_notified_at = null where id = ?",
      agentId,
    );
    return true;
  }
  const isSameWait = row.kind === waiting.kind && row.since !== null;
  const label = waiting.label ?? (isSameWait ? row.label : null);
  if (row.kind === waiting.kind && row.label === label && row.since !== null)
    return false;
  const since = isSameWait ? (row.since as number) : now;
  sql.exec(
    isSameWait
      ? "update agents set waiting_kind = ?, waiting_label = ?, waiting_since = ? where id = ?"
      : "update agents set waiting_kind = ?, waiting_label = ?, waiting_since = ?, waiting_notified_at = null where id = ?",
    waiting.kind,
    label,
    since,
    agentId,
  );
  return true;
}

export type DueWaitingNotification = {
  id: string;
  name: string;
  machineLabel: string;
  waitingLabel: string | null;
  waitingSince: number;
};

/**
 * #3363: earliest time an unnotified live permission wait hits WAITING_NOTIFY_MS,
 * or null when none is pending.
 */
export function nextWaitingNotifyDue(sql: SqlStorage): number | null {
  const t = sql
    .exec<{ t: number | null }>(
      `select min(a.waiting_since) as t
         from agents a join machines m on m.id = a.machine_id
        where a.live = 1 and a.waiting_kind = 'permission'
          and a.waiting_since is not null and a.waiting_notified_at is null
          and m.revoked_at is null`,
    )
    .one().t;
  return t === null ? null : t + WAITING_NOTIFY_MS;
}

/**
 * #3363: live agents waiting for permission at least WAITING_NOTIFY_MS that have
 * not yet been notified for this wait. Marks `waiting_notified_at = now` so each
 * wait notifies at most once even across DO evictions.
 */
export function dueWaitingNotifications(
  sql: SqlStorage,
  now: number,
  limit: number,
): DueWaitingNotification[] {
  if (limit <= 0) return [];
  const cutoff = now - WAITING_NOTIFY_MS;
  const rows = sql
    .exec<DueWaitingNotification>(
      `select a.id, coalesce((
                select name from (
                  select r.name, r.namespace = a.namespace as same_namespace,
                         r.auto_name, r.set_at, r.rowid as role_rowid
                    from roles r
                   where r.org_id = a.org_id and r.agent_id = a.id
                     and (r.namespace = a.namespace or a.global = 1)
                )
                order by same_namespace desc, auto_name asc, set_at desc, role_rowid desc
                limit 1
              ), a.name) as name, m.label as machineLabel,
              a.waiting_label as waitingLabel, a.waiting_since as waitingSince
         from agents a join machines m on m.id = a.machine_id
        where a.live = 1 and a.waiting_kind = 'permission'
          and a.waiting_since is not null and a.waiting_since <= ?
          and a.waiting_notified_at is null and m.revoked_at is null
        order by a.waiting_since limit ?`,
      cutoff,
      limit,
    )
    .toArray();
  if (rows.length > 0) {
    sql.exec(
      "update agents set waiting_notified_at = ? where id in (select value from json_each(?))",
      now,
      JSON.stringify(rows.map((r) => r.id)),
    );
  }
  return rows;
}

/** A row's daemon-set waiting state as REST fields, or {} when none or invalid. */
export function waitingFields(r: WaitingCols): { waiting?: AgentWaiting } {
  if (r.waitingKind !== "permission" || typeof r.waitingSince !== "number")
    return {};
  const since = iso(r.waitingSince);
  if (!since) return {};
  const label =
    typeof r.waitingLabel === "string" &&
    PermissionWaitLabelSchema.safeParse(r.waitingLabel).success
      ? (r.waitingLabel as AgentWaiting["label"])
      : undefined;
  return {
    waiting: {
      kind: "permission",
      ...(label === undefined ? {} : { label }),
      since,
    },
  };
}

/** The same, as roster row (wire) fields, gated by `BUS_CAPS.waitingPermission`. */
export function waitingWire(
  r: WaitingCols,
  withWaitingPermission: boolean,
): { waiting_permission?: AgentWaiting } {
  if (!withWaitingPermission) return {};
  const { waiting } = waitingFields(r);
  return waiting === undefined ? {} : { waiting_permission: waiting };
}
