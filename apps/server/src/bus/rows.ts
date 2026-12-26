// Row shapes of the BusHub's SQLite tables (bus/schema.ts), ported from
// OpenBus 0.63.0 (apps/server/src/hub/rows.ts).

/**
 * The hub's mirror of a D1 bus_machines row it has accepted a socket for.
 * Never carries the token or its hash (those live in D1 only).
 */
export type MachineRow = {
  id: string;
  label: string;
  createdAt: number;
  revokedAt: number | null;
  /** True while the hub holds a socket tagged with this id; always false once revoked. */
  connected: boolean;
};

export type AgentRow = {
  id: string;
  namespace: string;
  name: string;
  lastName: string | null;
  kind: string;
  machineId: string;
  nativeRef: string;
  global: number;
  live: number;
  updatedAt: number;
  /** max(receipts.rowid) when the current session began (B11 L1); 0 for older rows. */
  sessionStartRowid: number;
  /** AC3 applied status (bus/status.ts); null when none. */
  status?: string | null;
  statusLabel?: string | null;
  statusAt?: number | null;
  /** #4138: last status refresh (ms), for the `working` TTL. */
  statusSeenAt?: number | null;
  /** #4179 harness turn activity (bus/status.ts); null when no hook reports it. */
  turnState?: string | null;
  turnAt?: number | null;
  turnSeenAt?: number | null;
  /** #3363 daemon-set waiting state (bus/status.ts); null when none. */
  waitingKind?: string | null;
  waitingLabel?: string | null;
  waitingSince?: number | null;
};

/** Fixed column lists (no values): every value in a query stays a bound parameter. */
export const MACHINE_COLS =
  "id, label, created_at as createdAt, revoked_at as revokedAt";
export const AGENT_COLS =
  "id, namespace, name, last_name as lastName, kind, machine_id as machineId, native_ref as nativeRef, global, live, updated_at as updatedAt, session_start_rowid as sessionStartRowid, status, status_label as statusLabel, status_at as statusAt, status_seen_at as statusSeenAt, turn_state as turnState, turn_at as turnAt, turn_seen_at as turnSeenAt, waiting_kind as waitingKind, waiting_label as waitingLabel, waiting_since as waitingSince";

export type ReceiptRow = {
  id: string;
  namespace: string;
  toAgent: string | null;
  toName: string;
  fromAgent: string;
  fromName: string;
  state: string;
  reason: string | null;
  size: number;
  createdAt: number;
  expiresAt: number;
};

export const RECEIPT_COLS =
  "id, namespace, to_agent as toAgent, to_name as toName, from_agent as fromAgent, from_name as fromName, state, reason, size, created_at as createdAt, expires_at as expiresAt";
