import { type BusAgent, BusAgentSchema } from "@oa/shared";
import { logWarn } from "../log.js";
import { faceOf, productOf } from "../services/agent-display.js";
import type { AgentRow } from "./rows.js";
import { statusFields, waitingFields } from "./status.js";

/**
 * Epoch ms to ISO 8601 (UTC, `Z`); null stays null. Never throws: an
 * out-of-range or non-finite value gives "", which fails the schema, so that
 * row is skipped (validAgents) instead of breaking the whole list.
 */
export function iso(ms: number): string;
export function iso(ms: number | null): string | null;
export function iso(ms: number | null): string | null {
  if (ms === null) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

/** An open agent row joined with its (unrevoked) machine's label. */
export type AgentWithMachine = Omit<AgentRow, "sessionStartRowid"> & {
  machineLabel: string;
  sessionName?: string | null;
  /** agents.identity_id (#1822, #3452): verified bus session identity (never returned raw; hashed into `animal`). */
  identityId?: string | null;
  /** agents.session_started_at (#3143): when the current session started (ms); 0 on older rows. */
  sessionStartedAt?: number | null;
  /** agents.away_since (#1295): when a closed agent went away. */
  awaySince?: number | null;
  /** agents.name_chosen (#2311): the name was set by a rename of kind chosen. */
  nameChosen?: number;
  /** #2311: a role names this agent. */
  roleHolder?: number;
  /** #3132: the role it holds in its own namespace, by name. */
  roleName?: string | null;
  roleId?: string | null;
  /** #3479: 1 when the held role in its own namespace is an automatic session-name role (`auto_name = 1`). */
  roleAutoName?: number | null;
  /** #3132: it handed a role on and holds none now. */
  handedOver?: number;
  /** #3132: the role it asked to take over, while that ask is pending. */
  privateSessionName?: number | null;
  pendingRole?: string | null;
};

/**
 * An open agent as the dashboard's GET /api/v1/bus/agents lists it
 * (BusAgentSchema). `connected`: its machine holds a daemon socket (live),
 * else queued. Callers omit closed agents and agents of revoked machines.
 */
export const agentDto = (
  a: AgentWithMachine,
  connected: boolean,
  /** #4138: the clock the `working` TTL is read at. */
  now: number = Date.now(),
): BusAgent => {
  const product = productOf(a.kind);
  return {
    id: a.id,
    namespace: a.namespace,
    name: a.name,
    ...(a.sessionName && !a.privateSessionName && !a.pendingRole
      ? { sessionName: a.sessionName }
      : {}),
    kind: a.kind,
    // The app the kind runs, for the Agents page; absent for a kind the server doesn't know.
    ...(product ? { product } : {}),
    // #3452: verified session face (never leaks identityId).
    ...(a.identityId ? { linked: true, animal: faceOf(a.identityId) } : {}),
    machineId: a.machineId,
    machineLabel: a.machineLabel,
    global: a.global === 1,
    // #1295: a closed agent whose mailbox is kept is away, not running.
    state: a.live === 1 ? (connected ? "live" : "queued") : "away",
    running: a.live === 1,
    since:
      a.live !== 1 && a.awaySince !== undefined && a.awaySince !== null
        ? iso(a.awaySince)
        : null,
    startedAt:
      a.sessionStartedAt !== undefined &&
      a.sessionStartedAt !== null &&
      a.sessionStartedAt > 0
        ? iso(a.sessionStartedAt)
        : iso(a.updatedAt),
    updatedAt: iso(a.updatedAt),
    ...(a.nameChosen === 0 && a.roleHolder === 0 ? { unnamed: true } : {}),
    ...statusFields(a, now),
    ...waitingFields(a),
    ...(a.roleName ? { role: a.roleName } : {}),
    ...(a.roleId ? { roleId: a.roleId } : {}),
    ...(a.roleName && a.roleAutoName === 1
      ? { roleAutoName: true as const }
      : {}),
    ...(a.handedOver === 1 ? { handedOver: true } : {}),
    ...(a.privateSessionName === 1 ? { privateSessionName: true } : {}),
    ...(a.pendingRole ? { pendingRole: a.pendingRole } : {}),
  };
};

/** The DTOs that parse with BusAgentSchema; the rest are skipped (one log line, no contents). */
export function validAgents(dtos: BusAgent[]): BusAgent[] {
  const ok: BusAgent[] = [];
  for (const d of dtos) {
    const r = BusAgentSchema.safeParse(d);
    if (r.success) ok.push(r.data);
  }
  if (ok.length < dtos.length)
    logWarn("bus_invalid_agent_rows", undefined, {
      count: dtos.length - ok.length,
    });
  return ok;
}
