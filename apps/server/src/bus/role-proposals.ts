// Role proposals (#1372): a role change an AI agent proposed for the member
// over MCP (bus_role_propose). The user's guardrail ("Let's do B", then "1,
// propose via MCP, I confirm by link"): nothing changes until the member
// confirms it in a browser on its one-time link. This is the hub's side,
// run by BusHub's Worker-only RPC methods; services/bus.ts mints the link
// and bus/role-confirm.ts is the page that confirms.
//
// A proposal is bound to what the member will see: the action, the role
// (namespace, name; its id unless it is new), the new holder's agent id and
// the holder it displaces. It applies only while the role is still exactly
// as it was when proposed, through putRole or deleteRole (roles.ts), the
// browser REST path's own functions, so putRole's checks run again then.
// It is decided once: applied, refused or expired.
import {
  BUS_REACH_PER_ROLE,
  BUS_ROLE_MAX,
  BUS_ROLE_PROPOSAL_CARD_TTL_MS,
  BUS_ROLE_PROPOSAL_TTL_MS,
  BUS_ROLE_PROPOSALS_LISTED,
  BUS_ROLE_PROPOSALS_PENDING_MAX,
  type BusRole,
  type BusRoleProposal,
  type BusRoleProposalAction,
} from "@oa/shared";
import { iso } from "./dto.js";
import { reachOfRole } from "./reach.js";
import {
  checkRole,
  deleteRole,
  type PutRoleEffects,
  type PutRoleOptions,
  putRole,
  type RoleMove,
  type RoleRefusal,
} from "./roles.js";

/** Decided proposals kept for the dashboard: at most this many, and none older than RETAIN_MS. */
const RETAIN_MAX = 100;
const RETAIN_MS = 7 * 24 * 3_600_000;

type Row = Record<string, SqlStorageValue>;
const all = <T extends Row>(
  sql: SqlStorage,
  q: string,
  ...b: SqlStorageValue[]
): T[] => sql.exec<T>(q, ...b).toArray();
const one = <T extends Row>(
  sql: SqlStorage,
  q: string,
  ...b: SqlStorageValue[]
): T | null => all<T>(sql, q, ...b)[0] ?? null;

/** What a proposal asks for (bus_role_propose, after the tool's own checks). */
export type ProposeInput = {
  action: "set" | "clear";
  namespace: string;
  name: string;
  /** The new holder's bus name (set only). */
  agent: string | null;
  /** The PAT (`t:<id>`) or OAuth grant (`g:<id>`) that proposed; null when unknown (#1403). */
  credential?: string | null;
};

/** The ids an audit row may carry (never names): services/bus.ts audits them. */
export type ProposalAudit = {
  proposalId: string;
  action: BusRoleProposalAction;
  roleId: string | null;
  agentId: string | null;
  priorAgentId: string | null;
};

export type ProposeResult =
  | { ok: true; proposal: BusRoleProposal; expired: ProposalAudit[] }
  | (RoleRefusal & { expired: ProposalAudit[] })
  | {
      ok: false;
      reason: "no_role" | "unchanged" | "ambiguous" | "proposal_limit";
      expired: ProposalAudit[];
    };

/**
 * Why a confirm or view can't apply: `unknown` (no proposal has that link
 * in this hub), `used` (already decided), `expired`, `changed` (the role
 * moved since it was proposed), or putRole's refusal.
 */
export type ProposalRefusalReason =
  | "unknown"
  | "used"
  | "expired"
  | "changed"
  | "invalid"
  | "holds_role"
  | "name_taken"
  | "agent_not_open"
  | "role_limit";

export type ViewResult =
  | {
      ok: true;
      proposal: BusRoleProposal;
      /**
       * #1346: the namespaces the role reaches now, sorted. A re-point or a
       * removal changes who holds that reach (or ends it), so the card lists
       * it: an agent's proposal can't hand over reach unseen.
       */
      reach: string[];
      expired: ProposalAudit[];
    }
  | {
      ok: false;
      reason: ProposalRefusalReason;
      proposal: BusRoleProposal | null;
      expired: ProposalAudit[];
    };

export type DecideResult =
  | {
      ok: true;
      proposal: BusRoleProposal;
      /** The role as set (set, repoint); null after a clear. */
      role: BusRole | null;
      /** #3132: set when the confirm moved the role between sessions. */
      moved: RoleMove | null;
      audit: ProposalAudit;
      expired: ProposalAudit[];
    }
  | {
      ok: false;
      reason: ProposalRefusalReason | "rejected";
      proposal: BusRoleProposal | null;
      /** Present when this call decided the proposal (refused): audit it. */
      audit: ProposalAudit | null;
      expired: ProposalAudit[];
    };

export type DecideOutcome =
  | (Extract<DecideResult, { ok: true }> & { effects?: PutRoleEffects })
  | Exclude<DecideResult, { ok: true }>;

type StoredProposal = {
  assistant: number;
  id: string;
  tokenHash: string;
  action: BusRoleProposalAction;
  namespace: string;
  name: string;
  lname: string;
  roleId: string | null;
  agentId: string | null;
  agentName: string | null;
  priorAgentId: string | null;
  priorHolderName: string | null;
  priorMachine: string | null;
  freedRole: string | null;
  createdAt: number;
  expiresAt: number;
  status: BusRoleProposal["status"];
  reason: string | null;
  decidedAt: number | null;
};

// The names are the ones stored when the proposal was made: what the member
// is asked about. An agent renamed since makes the confirm refuse `changed`
// (blocker), so a proposer can't rename itself after the fact.
const PROPOSAL_SELECT = `select p.credential glob 'a:*' as assistant, p.id, p.token_hash as tokenHash, p.action, p.namespace, p.name, p.lname,
    p.role_id as roleId, p.agent_id as agentId, p.agent_name as agentName,
    p.prior_agent_id as priorAgentId, p.prior_holder_name as priorHolderName,
    pm.label as priorMachine,
    p.freed_role as freedRole,
    p.created_at as createdAt, p.expires_at as expiresAt, p.status, p.reason,
    p.decided_at as decidedAt
  from role_proposals p
  left join agents pa on pa.id = p.prior_agent_id and pa.org_id = p.org_id
  left join machines pm on pm.id = pa.machine_id and pm.org_id = p.org_id`;

/** Agent `id`'s current name (open or not), or null when it has no row. */
const nameOf = (sql: SqlStorage, orgId: string, id: string | null) =>
  id === null
    ? null
    : (one<{ name: string }>(
        sql,
        "select name from agents where org_id = ? and id = ?",
        orgId,
        id,
      )?.name ?? null);

const proposalDto = (p: StoredProposal): BusRoleProposal => ({
  id: p.id,
  action: p.action,
  namespace: p.namespace,
  name: p.name,
  roleId: p.roleId,
  agentId: p.agentId,
  agentName: p.agentName,
  priorAgentId: p.priorAgentId,
  priorHolderName: p.priorHolderName,
  ...(p.action === "set" && p.priorAgentId !== null && p.priorMachine
    ? { priorMachine: p.priorMachine }
    : {}),
  freedRole: p.freedRole,
  status: p.status,
  reason: p.reason,
  createdAt: iso(p.createdAt),
  expiresAt: iso(p.expiresAt),
  decidedAt: p.decidedAt === null ? null : iso(p.decidedAt),
});

const auditOf = (p: {
  id: string;
  action: BusRoleProposalAction;
  roleId: string | null;
  agentId: string | null;
  priorAgentId: string | null;
}): ProposalAudit => ({
  proposalId: p.id,
  action: p.action,
  roleId: p.roleId,
  agentId: p.agentId,
  priorAgentId: p.priorAgentId,
});

const byId = (sql: SqlStorage, orgId: string, id: string) =>
  one<StoredProposal>(
    sql,
    `${PROPOSAL_SELECT} where p.org_id = ? and p.id = ?`,
    orgId,
    id,
  );

/**
 * #3132: the one-time link of a proposal works only BUS_ROLE_PROPOSAL_TTL_MS
 * after it was made; the card in the dashboard (decideProposalById) stays
 * open until expires_at, a day on.
 */
const linkLapsed = (p: StoredProposal, now: number) =>
  now >= p.createdAt + BUS_ROLE_PROPOSAL_TTL_MS;

const byHash = (sql: SqlStorage, orgId: string, hash: string) =>
  one<StoredProposal>(
    sql,
    `${PROPOSAL_SELECT} where p.org_id = ? and p.token_hash = ?`,
    orgId,
    hash,
  );

/**
 * Marks every pending proposal past its expiry `expired`, and drops decided
 * ones past retention. Returns the newly expired, for their audit rows.
 */
export function expireProposals(
  sql: SqlStorage,
  orgId: string,
  now: number,
): ProposalAudit[] {
  const gone = all<{
    id: string;
    action: BusRoleProposalAction;
    roleId: string | null;
    agentId: string | null;
    priorAgentId: string | null;
  }>(
    sql,
    `update role_proposals set status = 'expired', decided_at = ?
      where org_id = ? and status = 'pending' and expires_at <= ?
      returning id, action, role_id as roleId, agent_id as agentId, prior_agent_id as priorAgentId`,
    now,
    orgId,
    now,
  ).map(auditOf);
  sql.exec(
    `delete from role_proposals where org_id = ? and status != 'pending'
       and (decided_at < ? or id not in (select id from role_proposals
         where org_id = ? and status != 'pending' order by created_at desc limit ?))`,
    orgId,
    now - RETAIN_MS,
    orgId,
    RETAIN_MAX,
  );
  return gone;
}

/** Freeing a name settles every pending proposal for its deleted role ID. */
export function refuseFreedRoleProposals(
  sql: SqlStorage,
  orgId: string,
  roleId: string,
  now: number,
): string[] {
  return all<{ id: string }>(
    sql,
    "update role_proposals set status = 'refused', reason = 'no_role', decided_at = ? where org_id = ? and role_id = ? and status = 'pending' returning id",
    now,
    orgId,
    roleId,
  ).map((r) => r.id);
}

/**
 * #3524: sweeps any pending proposal whose role state no longer matches what
 * the card describes (e.g. pre-existing stale rows left after a role moved or
 * was removed). Returns the closed proposal ids so queued pushes drop.
 */
export function closeStalePendingProposals(
  sql: SqlStorage,
  orgId: string,
  now: number,
): string[] {
  return all<{ id: string }>(
    sql,
    `update role_proposals set status = 'refused', reason = 'changed', decided_at = ?
      where org_id = ? and status = 'pending' and (
        (action = 'set' and (
          exists (
            select 1 from roles r
             where r.org_id = role_proposals.org_id
               and r.namespace = role_proposals.namespace
               and r.lname = role_proposals.lname
          )
          or (prior_agent_id is not null and not exists (
            select 1 from agents a
             left join machines m on m.id = a.machine_id and m.org_id = a.org_id
             where a.org_id = role_proposals.org_id
               and a.id = role_proposals.prior_agent_id
               and a.live = 1
               and a.name = role_proposals.prior_holder_name
               and (a.namespace = role_proposals.namespace or a.global = 1)
               and m.revoked_at is null
          ))
        ))
        or (action in ('repoint', 'clear') and not exists (
          select 1 from roles r
           where r.org_id = role_proposals.org_id
             and r.id = role_proposals.role_id
             and r.lname = role_proposals.lname
             and r.agent_id is role_proposals.prior_agent_id
        ))
      )
      returning id`,
    now,
    orgId,
  ).map((r) => r.id);
}

/**
 * #1403: expires every pending proposal `credential` (`t:<id>` or `g:<id>`)
 * made, at once, for the revoke of that PAT or grant. Decided proposals,
 * other credentials' and ones with no credential recorded are untouched.
 * Returns the newly expired, for their audit rows.
 */
export function expireByCredential(
  sql: SqlStorage,
  orgId: string,
  credential: string,
  now: number,
): ProposalAudit[] {
  return all<{
    id: string;
    action: BusRoleProposalAction;
    roleId: string | null;
    agentId: string | null;
    priorAgentId: string | null;
  }>(
    sql,
    `update role_proposals set status = 'expired', decided_at = ?
      where org_id = ? and status = 'pending' and credential = ?
      returning id, action, role_id as roleId, agent_id as agentId, prior_agent_id as priorAgentId`,
    now,
    orgId,
    credential,
  ).map(auditOf);
}

/** The newest proposals (pending or decided), newest first, for GET R.busRoles. */
export function listProposals(
  sql: SqlStorage,
  orgId: string,
): BusRoleProposal[] {
  return all<StoredProposal>(
    sql,
    `${PROPOSAL_SELECT} where p.org_id = ? order by p.created_at desc, p.rowid desc limit ?`,
    orgId,
    BUS_ROLE_PROPOSALS_LISTED,
  ).map(proposalDto);
}

/**
 * Records a proposal under `tokenHash` (the sha256 of its link's secret,
 * minted by the Worker). Refused with putRole's reasons (the same checks,
 * as a dry run: checkRole), or: `agent_not_open` (no open agent of this hub
 * has that name in the namespace), `ambiguous` (two do), `no_role` (clear
 * of a role that doesn't exist), `unchanged` (the role already points
 * there), `proposal_limit` (BUS_ROLE_PROPOSALS_PENDING_MAX pending).
 */
export function propose(
  sql: SqlStorage,
  orgId: string,
  input: ProposeInput,
  tokenHash: string,
  now: number,
  newId: () => string,
  maxRoles: number = BUS_ROLE_MAX,
  opts?: Pick<PutRoleOptions, "isMachineOnline" | "allowOfflineTakeover">,
): ProposeResult {
  const expired = expireProposals(sql, orgId, now);
  const lname = input.name.toLowerCase();
  let action: BusRoleProposalAction;
  let roleId: string | null;
  let agentId: string | null = null;
  let priorAgentId: string | null;
  let freedRole: string | null = null;
  if (input.action === "clear") {
    // The name rules first, as putRole's, so a bad name is `invalid`.
    const c = checkRole(sql, orgId, input.namespace, input.name, null, now);
    if (!c.ok && c.reason === "invalid") return { ...c, expired };
    const role = one<{ id: string; agentId: string | null }>(
      sql,
      "select id, agent_id as agentId from roles where org_id = ? and namespace = ? and lname = ?",
      orgId,
      input.namespace,
      lname,
    );
    if (role === null) return { ok: false, reason: "no_role", expired };
    action = "clear";
    roleId = role.id;
    priorAgentId = role.agentId;
  } else {
    const named = all<{ id: string }>(
      sql,
      `select id from agents where org_id = ? and lower(name) = ? and live = 1
         and (namespace = ? or global = 1) limit 2`,
      orgId,
      (input.agent ?? "").toLowerCase(),
      input.namespace,
    );
    if (named.length > 1) return { ok: false, reason: "ambiguous", expired };
    // No such open agent: checkRole answers agent_not_open (or invalid first).
    agentId = named[0]?.id ?? "";
    const c = checkRole(
      sql,
      orgId,
      input.namespace,
      input.name,
      agentId,
      now,
      maxRoles,
      opts,
    );
    if (!c.ok) return { ...c, expired };
    if (c.existing !== null && c.existing.agentId === agentId)
      return { ok: false, reason: "unchanged", expired };
    action = c.existing === null ? "set" : "repoint";
    roleId = c.existing?.id ?? null;
    priorAgentId = c.existing?.agentId ?? c.offlineHolder?.id ?? null;
    // #3933: the role the new holder already holds that becomes vacant.
    freedRole =
      c.heldByTarget.find((r) => c.existing === null || r.id !== c.existing.id)
        ?.name ?? null;
  }
  // Assistant may request only the displayed role. Never also vacate
  // a different role, or stack a second pending owner decision.
  if (input.credential?.startsWith("a:")) {
    if (freedRole !== null)
      return {
        ok: false,
        reason: "holds_role",
        currentRole: freedRole,
        expired,
      };
    if (
      one(
        sql,
        "select 1 from role_proposals where org_id=? and status='pending' and credential glob 'a:*' limit 1",
        orgId,
      )
    )
      return { ok: false, reason: "proposal_limit", expired };
  }
  const pending =
    one<{ n: number }>(
      sql,
      "select count(*) as n from role_proposals where org_id = ? and status = 'pending'",
      orgId,
    )?.n ?? 0;
  if (pending >= BUS_ROLE_PROPOSALS_PENDING_MAX)
    return { ok: false, reason: "proposal_limit", expired };
  const id = newId();
  sql.exec(
    `insert into role_proposals (id, org_id, token_hash, action, namespace, name, lname,
       role_id, agent_id, agent_name, prior_agent_id, prior_holder_name, freed_role, created_at, expires_at, credential)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    orgId,
    tokenHash,
    action,
    input.namespace,
    input.name,
    lname,
    roleId,
    agentId,
    nameOf(sql, orgId, agentId),
    priorAgentId,
    nameOf(sql, orgId, priorAgentId),
    freedRole,
    now,
    now + BUS_ROLE_PROPOSAL_CARD_TTL_MS,
    input.credential ?? null,
  );
  const row = byHash(sql, orgId, tokenHash);
  if (row === null) throw new Error("proposal row missing after write");
  return { ok: true, proposal: proposalDto(row), expired };
}

/**
 * Whether pending proposal `p` would apply now: null when yes, else why
 * not. The binding: the role is still as proposed (set: no such role;
 * repoint and clear: the same role, still on the same holder), then for
 * set and repoint putRole's own checks (checkRole).
 */
function blocker(
  sql: SqlStorage,
  orgId: string,
  p: StoredProposal,
  now: number,
  maxRoles: number,
  opts?: Pick<PutRoleOptions, "isMachineOnline">,
): ProposalRefusalReason | null {
  const role = one<{ id: string; agentId: string | null }>(
    sql,
    "select id, agent_id as agentId from roles where org_id = ? and namespace = ? and lname = ?",
    orgId,
    p.namespace,
    p.lname,
  );
  const same =
    p.action === "set"
      ? role === null
      : role !== null &&
        role.id === p.roleId &&
        role.agentId === p.priorAgentId;
  if (!same) return "changed";
  // The member is shown the names as proposed: a rename since is a change.
  if (
    nameOf(sql, orgId, p.agentId) !== p.agentName ||
    nameOf(sql, orgId, p.priorAgentId) !== p.priorHolderName
  )
    return "changed";
  if (p.action === "clear") return null;
  // #5662: when the proposal displaces an offline named session, verify that
  // exact session still exists as an open, unrevoked session in scope; then
  // checkRole verifies it is still offline (disconnected) and fails closed if
  // the machine reconnected in the meantime.
  const offlineTakeover = p.action === "set" && p.priorAgentId !== null;
  if (offlineTakeover) {
    const prior = one<{ live: number; revokedAt: number | null }>(
      sql,
      `select a.live, m.revoked_at as revokedAt
         from agents a
         left join machines m on m.id = a.machine_id and m.org_id = a.org_id
        where a.org_id = ? and a.id = ? and (a.namespace = ? or a.global = 1)`,
      orgId,
      p.priorAgentId,
      p.namespace,
    );
    if (prior === null || prior.live !== 1 || prior.revokedAt !== null)
      return "changed";
  }
  const c = checkRole(
    sql,
    orgId,
    p.namespace,
    p.name,
    p.agentId,
    now,
    maxRoles,
    {
      isMachineOnline: opts?.isMachineOnline,
      ...(offlineTakeover
        ? {
            allowOfflineTakeover: true,
            displaceOfflineAgentId: p.priorAgentId,
          }
        : {}),
    },
  );
  if (p.assistant && c.ok && c.heldByTarget.some((r) => r.id !== p.roleId))
    return "changed";
  return c.ok ? null : c.reason;
}

const settledReason = (p: StoredProposal): ProposalRefusalReason =>
  p.status === "expired"
    ? "expired"
    : p.status === "refused" &&
        (p.reason === "changed" || p.reason === "no_role")
      ? "changed"
      : "used";

/**
 * The proposal behind `tokenHash`, for the confirm page: ok while it is
 * pending and would apply now; else why not (nothing is decided here,
 * except expiry).
 */
export function viewProposal(
  sql: SqlStorage,
  orgId: string,
  tokenHash: string,
  now: number,
  maxRoles: number = BUS_ROLE_MAX,
  opts?: Pick<PutRoleOptions, "isMachineOnline">,
): ViewResult {
  const expired = expireProposals(sql, orgId, now);
  const p = byHash(sql, orgId, tokenHash);
  if (p === null)
    return { ok: false, reason: "unknown", proposal: null, expired };
  const dto = proposalDto(p);
  if (p.status !== "pending")
    return {
      ok: false,
      reason: settledReason(p),
      proposal: dto,
      expired,
    };
  if (linkLapsed(p, now))
    return { ok: false, reason: "expired", proposal: dto, expired };
  const why = blocker(sql, orgId, p, now, maxRoles, opts);
  return why === null
    ? {
        ok: true,
        proposal: dto,
        // A new role has none (the grants go with the role).
        reach:
          p.action === "set"
            ? []
            : reachOfRole(sql, orgId, p.namespace, p.lname, BUS_REACH_PER_ROLE),
        expired,
      }
    : { ok: false, reason: why, proposal: dto, expired };
}

/**
 * Decides the proposal behind `tokenHash`, once. "confirm": applies it while
 * it is pending, unexpired and the role is still as proposed (blocker),
 * through putRole or deleteRole, then marks it applied; a blocker marks it
 * refused with that reason. "reject": marks it refused (`rejected`). One
 * synchronous run in the hub: no other call interleaves, so a link applies
 * at most once.
 */
export function decideProposal(
  sql: SqlStorage,
  orgId: string,
  tokenHash: string,
  decision: "confirm" | "reject",
  now: number,
  newId: () => string,
  maxRoles: number = BUS_ROLE_MAX,
  opts?: PutRoleOptions,
): DecideOutcome {
  const expired = expireProposals(sql, orgId, now);
  return decideStored(
    sql,
    orgId,
    byHash(sql, orgId, tokenHash),
    true,
    decision,
    now,
    newId,
    maxRoles,
    expired,
    opts,
  );
}

/**
 * #3132: decides the proposal `id`, for the dashboard card (a member's
 * browser session; services/bus.ts). Same rules as decideProposal, but the
 * card lives until the proposal's own expiry, not the link's.
 */
export function decideProposalById(
  sql: SqlStorage,
  orgId: string,
  id: string,
  decision: "confirm" | "reject",
  now: number,
  newId: () => string,
  maxRoles: number = BUS_ROLE_MAX,
  opts?: PutRoleOptions,
): DecideOutcome {
  const expired = expireProposals(sql, orgId, now);
  const p = byId(sql, orgId, id);
  return decideStored(
    sql,
    orgId,
    p,
    false,
    decision,
    now,
    newId,
    maxRoles,
    expired,
    opts,
  );
}

function decideStored(
  sql: SqlStorage,
  orgId: string,
  p: StoredProposal | null,
  /** The one-time link's rules: it lapses sooner than the card. */
  byLink: boolean,
  decision: "confirm" | "reject",
  now: number,
  newId: () => string,
  maxRoles: number,
  expired: ProposalAudit[],
  opts?: PutRoleOptions,
): DecideOutcome {
  if (p === null)
    return {
      ok: false,
      reason: "unknown",
      proposal: null,
      audit: null,
      expired,
    };
  if (p.status !== "pending")
    return {
      ok: false,
      reason: settledReason(p),
      proposal: proposalDto(p),
      audit: null,
      expired,
    };
  if (byLink && linkLapsed(p, now))
    return {
      ok: false,
      reason: "expired",
      proposal: proposalDto(p),
      audit: null,
      expired,
    };
  const settle = (status: "applied" | "refused", reason: string | null) => {
    sql.exec(
      "update role_proposals set status = ?, reason = ?, decided_at = ? where id = ? and status = 'pending'",
      status,
      reason,
      now,
      p.id,
    );
    const row = byId(sql, orgId, p.id);
    if (row === null) throw new Error("proposal row missing after write");
    return proposalDto(row);
  };
  const refuse = (
    reason: ProposalRefusalReason | "rejected",
  ): DecideOutcome => ({
    ok: false,
    reason,
    proposal: settle("refused", reason),
    audit: auditOf(p),
    expired,
  });
  if (decision === "reject") return refuse("rejected");
  const why = blocker(sql, orgId, p, now, maxRoles, opts);
  if (why !== null) return refuse(why);
  let role: BusRole | null = null;
  let moved: RoleMove | null = null;
  let effects: PutRoleEffects | undefined;
  if (p.action === "clear") {
    if (p.roleId === null) throw new Error("clear proposal without a role id");
    const clearEffects: PutRoleEffects = {
      renames: [],
      arms: [],
      followMove: null,
      closedProposals: [],
    };
    deleteRole(sql, orgId, p.roleId, {
      now,
      mintRoute: opts?.mintRoute,
      effects: clearEffects,
      excludeProposalId: p.id,
    });
    effects = clearEffects;
  } else {
    const offlineTakeover = p.action === "set" && p.priorAgentId !== null;
    const r = putRole(
      sql,
      orgId,
      p.namespace,
      p.name,
      p.agentId,
      now,
      newId,
      maxRoles,
      {
        ...opts,
        decidingProposalId: p.id,
        ...(offlineTakeover
          ? {
              allowOfflineTakeover: true,
              displaceOfflineAgentId: p.priorAgentId,
            }
          : {}),
      },
    );
    if (!r.ok) return refuse(r.reason);
    role = r.role;
    moved = r.moved;
    effects = r.effects;
  }
  return {
    ok: true,
    proposal: settle("applied", null),
    role,
    moved,
    ...(effects ? { effects } : {}),
    audit: auditOf(p),
    expired,
  };
}
