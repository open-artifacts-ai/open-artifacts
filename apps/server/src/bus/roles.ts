// Role addresses (#1296): a member-set alias in one namespace (`backend-lead`)
// that points at one agent by its stable id, so it follows a rename. The only
// rerouting on the bus (design Decision 3): a send to a role resolves at send
// time to its holder; the system never guesses one. Only the member sets a
// role (BusHub.putRole, from the dashboard's REST); no frame does. One
// exception, by the user's decision (#1816): a session that reclaims an away
// holder's name (#1742) takes that holder's roles, except a role with reach.
//
// Adapted from OpenBus v0.63.0 apps/server/src/hub/roles.ts, without the
// agent card's `role` claim or the one-role-per-agent rule. A close does not
// clear the holder (v0.63 did): the role reads vacant while its holder isn't
// open in its namespace (holderOf), and the holder's reopened session holds
// it again, which lasting mailboxes (#1295, #1349) build on.
import {
  BusNameSchema,
  isFallbackName,
  LIMITS,
  type RefusalReason,
  WireNamespaceSchema,
} from "@oa/bus-protocol";
import { BUS_ROLE_MAX, type BusClearedRole, type BusRole } from "@oa/shared";
import { productOf } from "../services/agent-display.js";
import { iso } from "./dto.js";
import { AGENT_COLS, type AgentRow } from "./rows.js";

export type RoleResolution =
  | { ok: true; agent: AgentRow; viaRole: true }
  | { ok: false; reason: RefusalReason };

/**
 * #3132: a role re-pointed from one session to another, as recorded in
 * role_moves: the sessions' addresses at the time of the move.
 */
export type RoleMove = {
  /** The role_moves row (and its bus.role.moved audit row's) id. */
  id: string;
  roleId: string;
  /** When the old session started holding the role (ms). */
  heldFrom: number;
  /** When the role moved (ms): the new holder's held_since. */
  at: number;
  fromAgentId: string;
  toAgentId: string;
  /** The old holder's session link identity, if it had one. */
  fromIdentity: string | null;
  /** member: a browser or API write; holder: the holding session handed it over. */
  by: "member" | "holder";
  from: { namespace: string; name: string };
  to: { namespace: string; name: string };
};

/** #3389: live session rename side effect produced by putRole. */
export type AgentRenameEffect = {
  agentId: string;
  machineId: string;
  nativeRef: string;
  namespace: string;
  global: boolean;
  live: boolean;
  fromName: string;
  toName: string;
  /** Whether to rekey D1 follows and identity notices from `fromName` to `toName`. */
  rekeyFollows: boolean;
  /** Whether to carry `former` on the `renamed` wire frame. */
  keepFormer: boolean;
};

/** #3389: post-SQL side effects BusHub runs after putRole / handOver / decideProposal. */
export type PutRoleEffects = {
  renames: AgentRenameEffect[];
  arms: number[];
  followMove: {
    from: { namespace: string; name: string };
    to: { namespace: string; name: string };
    heldFrom: number;
    at: number;
    roleId: string;
  } | null;
  /** #3524: pending proposal ids closed by this change, so queued pushes drop. */
  closedProposals: string[];
  /**
   * #5177: set when an existing role (vacant or with a purged prior holder,
   * so no RoleMove row) is assigned to a new holder, so the incoming holder
   * still receives the offline/no-prior-holder self-orient notice.
   */
  roleTakenOver?: { roleId: string; toAgentId: string };
};

/** #3389: options passed from BusHub into putRole / handOver / decideProposal. */
export type PutRoleOptions = {
  /** Member explicitly confirmed replacing another separately created role held by the target session. */
  replace?: boolean;
  /** #3524: proposal currently being applied by decideStored, excluded from stale-proposal closure. */
  decidingProposalId?: string;
  /** Mints and commits a non-colliding personal route when moving a holder off a role name. */
  mintRoute?: (agent: {
    id: string;
    namespace: string;
    kind: string;
    global: boolean;
  }) => string;
  /** Checks whether `name` is taken for a global agent across all scopes. */
  nameTaken?: (
    namespace: string,
    name: string,
    global: boolean,
    selfId: string,
  ) => boolean;
  /**
   * #5662: true when `machineId` currently holds an open daemon socket.
   * When omitted, every `live = 1` session is treated as connected (fail closed).
   */
  isMachineOnline?: (machineId: string) => boolean;
  /**
   * #5662: allows creating a new role (`existing === null`) by displacing a
   * single offline (`queued`) named session of the same org. Must only be set
   * on user-confirmed takeover paths, with `isMachineOnline` verifying the
   * machine is disconnected.
   */
  allowOfflineTakeover?: boolean;
  /**
   * #5662: binds an offline takeover to the exact agent id shown to the user
   * when the proposal was created, so a different session can never be displaced.
   */
  displaceOfflineAgentId?: string | null;
};

export type PutRoleResult =
  | { ok: true; role: BusRole; moved: RoleMove | null }
  | { ok: false; reason: "invalid"; field: "namespace" | "name" }
  | { ok: false; reason: "holds_role"; currentRole: string }
  | { ok: false; reason: "name_taken" | "agent_not_open" | "role_limit" };

export type PutRoleOutcome =
  | { ok: true; role: BusRole; moved: RoleMove | null; effects: PutRoleEffects }
  | Exclude<PutRoleResult, { ok: true }>;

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

/**
 * The SQL fragment (and its bindings after `lname`) that is true when a role
 * reserves `lname` from an agent: a role in `namespace`, or for a global
 * agent (visible everywhere) a role in any namespace. A vacant role still
 * reserves its name. For nameTaken (hub.ts).
 */
export function roleTakenSql(
  orgId: string,
  lname: string,
  namespace: string,
  global: boolean,
  /** #3132: a role the agent itself holds never blocks it (the name is the role). */
  selfId: string | null = null,
): { sql: string; binds: SqlStorageValue[] } {
  return global
    ? {
        sql: "exists (select 1 from roles indexed by roles_lname where org_id = ? and lname = ? and coalesce(agent_id, '') <> ?)",
        binds: [orgId, lname, selfId ?? "-"],
      }
    : {
        sql: "exists (select 1 from roles where org_id = ? and namespace = ? and lname = ? and coalesce(agent_id, '') <> ?)",
        binds: [orgId, namespace, lname, selfId ?? "-"],
      };
}

/**
 * The SQL fragment (and its bindings) that is true when an agent other than
 * `selfId` (null: none) holds `lname` as a chosen or held former name still
 * in its grace, reserved in the scope of an agent in `namespace` (`global`:
 * in any scope). OpenBus #451: a row reserves in the scope it was left in
 * (former_names namespace, global), not its agent's current one, so a move
 * or flip keeps it reserved where it was; a `held` row (a name an agent left
 * a scope under: a close, move or flip; #1448: a revoke frees them) reserves the same way, and
 * both reserve whether or not the agent is live. One definition for
 * nameTaken (hub.ts) and putRole, so a role never takes a name an agent
 * couldn't.
 */
export function formerReservedSql(
  orgId: string,
  lname: string,
  now: number,
  namespace: string,
  global: boolean,
  selfId: string | null,
): { sql: string; binds: SqlStorageValue[] } {
  return {
    sql: `exists (select 1 from former_names f
            where f.org_id = ? and f.lname = ? and f.expires_at > ? and f.kind in ('chosen', 'held', 'away')
              and f.agent_id is not ?${global ? "" : " and (f.namespace = ? or f.global = 1)"})`,
    binds: [orgId, lname, now, selfId, ...(global ? [] : [namespace])],
  };
}

type StoredRole = {
  id: string;
  namespace: string;
  name: string;
  agentId: string | null;
  autoName: number;
  setAt: number;
  holderName: string | null;
  sessionName: string | null;
  holderLinked: number | null;
  privateSessionName: number | null;
  held: number;
  awayHolder: number;
  awayMachine: string | null;
  awaySince: number | null;
  awayKind: string | null;
  lastHolderId: string | null;
  lastHolderName: string | null;
  freedAt: number | null;
};

const ROLE_SELECT = `select r.id, r.namespace, r.name, r.agent_id as agentId, r.auto_name as autoName, r.set_at as setAt,
    h.session_name as sessionName, h.name as holderName, (h.id is not null and h.identity_id is not null) as holderLinked, h.takeover_route = h.name as privateSessionName, m.label as awayMachine, h.away_since as awaySince, h.kind as awayKind,
    r.last_holder_id as lastHolderId, r.last_holder_name as lastHolderName, r.freed_at as freedAt,
    (r.agent_id is not null and (h.id is null or h.live = 0)) as awayHolder,
    (h.id is not null and h.live = 1 and (h.namespace = r.namespace or h.global = 1)) as held
  from roles r left join agents h on h.id = r.agent_id left join machines m on m.id = h.machine_id`;

const roleDto = (r: StoredRole): BusRole => ({
  id: r.id,
  namespace: r.namespace,
  name: r.name,
  agentId: r.agentId,
  holderName: r.holderName,
  ...(r.sessionName && !r.privateSessionName
    ? { sessionName: r.sessionName }
    : {}),
  ...(r.awayMachine ? { machineLabel: r.awayMachine } : {}),
  ...(r.awayKind ? { kind: r.awayKind, product: productOf(r.awayKind) } : {}),
  ...(r.agentId !== null ? { holderLinked: r.holderLinked === 1 } : {}),
  ...(r.autoName === 1 ? { autoName: true as const } : {}),
  ...(r.privateSessionName === 1 ? { privateSessionName: true as const } : {}),
  vacant: r.held !== 1,
  ...(r.awayHolder === 1
    ? {
        awayHolder: true as const,
        ...(r.awayMachine && { awayMachine: r.awayMachine }),
        ...(r.awaySince != null && { awaySince: iso(r.awaySince) }),
        ...(r.awayKind && { awayKind: r.awayKind }),
      }
    : {}),
  lastHolderName: r.lastHolderName,
  freedAt: iso(r.freedAt),
  setAt: iso(r.setAt),
});

/** Every role of the hub (at most `max`), by namespace then name. */
export function listRoles(
  sql: SqlStorage,
  orgId: string,
  max: number = BUS_ROLE_MAX,
): BusRole[] {
  return all<StoredRole>(
    sql,
    `${ROLE_SELECT} where r.org_id = ? order by r.namespace, r.lname limit ?`,
    orgId,
    max,
  ).map(roleDto);
}

/** A role write's refusal (putRole, and a proposal's dry run of it). */
export type RoleRefusal = Exclude<PutRoleResult, { ok: true }>;

/** The role (namespace, lname), as stored, or null. */
const roleRow = (
  sql: SqlStorage,
  orgId: string,
  namespace: string,
  lname: string,
) =>
  one<{
    id: string;
    name: string;
    lname: string;
    agentId: string | null;
    autoName: number;
    heldSince: number | null;
  }>(
    sql,
    "select id, name, lname, agent_id as agentId, auto_name as autoName, held_since as heldSince from roles where org_id = ? and namespace = ? and lname = ?",
    orgId,
    namespace,
    lname,
  );

type HeldRoleRow = {
  id: string;
  namespace: string;
  name: string;
  lname: string;
  autoName: number;
  heldSince: number | null;
};

/** #3389: all roles currently held by `agentId` (non-auto first, most recent first). */
const rolesHeldBy = (
  sql: SqlStorage,
  orgId: string,
  agentId: string,
): HeldRoleRow[] =>
  all<HeldRoleRow>(
    sql,
    `select id, namespace, name, lname, auto_name as autoName, held_since as heldSince
       from roles where org_id = ? and agent_id = ?
      order by auto_name asc, set_at desc, rowid desc`,
    orgId,
    agentId,
  );

/** #3389/#1346: true when role (`namespace`, `lname`) currently has any reach grant. */
export const roleHasReach = (
  sql: SqlStorage,
  orgId: string,
  namespace: string,
  lname: string,
): boolean =>
  one(
    sql,
    "select 1 from reach_grants where org_id = ? and role_ns = ? and lname = ? limit 1",
    orgId,
    namespace,
    lname,
  ) !== null;

const ROLE_NOTICE_FOLD_MAX = 50;

function parseNoticeAcks(s: string | null): string[] {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

type StoredNotice = {
  ckey: string;
  id: string;
  text: string;
  notBefore: number;
  expiresAt: number;
  parked: number;
  ack: string | null;
  foldN: number;
  foldRef: string | null;
  foldAcks: string | null;
  toIdentity: string | null;
  meta: string | null;
  askRoute: string | null;
};

/**
 * #3389: moves waiting notices from `(fromNs, fromLname)` to `(toNs, toLname)`.
 * On a `(to_ns, to_lname, ckey)` clash, merges the two rows — keeping the newer
 * notice's id/text/meta and combining `fold_n` and `fold_acks` (bounded) — so
 * neither notice nor its folded targets are dropped.
 */
export function moveNotices(
  sql: SqlStorage,
  fromNs: string,
  fromLname: string,
  toNs: string,
  toLname: string,
  unboundOnly: boolean,
): void {
  if (fromNs === toNs && fromLname === toLname) return;
  const cols = `ckey, id, text, not_before as notBefore, expires_at as expiresAt, parked,
    ack, fold_n as foldN, fold_ref as foldRef, fold_acks as foldAcks,
    to_identity as toIdentity, meta, ask_route as askRoute`;
  const srcRows = all<StoredNotice>(
    sql,
    `select ${cols} from notices where to_ns = ? and to_lname = ?${unboundOnly ? " and to_identity is null" : ""}`,
    fromNs,
    fromLname,
  );
  for (const src of srcRows) {
    const dst = one<StoredNotice>(
      sql,
      `select ${cols} from notices where to_ns = ? and to_lname = ? and ckey = ?`,
      toNs,
      toLname,
      src.ckey,
    );
    if (dst === null) {
      sql.exec(
        "update notices set to_ns = ?, to_lname = ? where to_ns = ? and to_lname = ? and ckey = ?",
        toNs,
        toLname,
        fromNs,
        fromLname,
        src.ckey,
      );
      continue;
    }
    const srcNewer =
      src.expiresAt > dst.expiresAt ||
      (src.expiresAt === dst.expiresAt && src.notBefore >= dst.notBefore);
    const keep = srcNewer ? src : dst;
    const other = srcNewer ? dst : src;
    const mergedAcks = [
      ...parseNoticeAcks(other.foldAcks),
      ...(other.ack ? [other.ack] : []),
      ...parseNoticeAcks(keep.foldAcks),
    ].slice(-ROLE_NOTICE_FOLD_MAX);
    const foldN = keep.foldN + other.foldN + 1;
    const foldRef = keep.foldRef ?? other.foldRef;
    sql.exec(
      `update notices set id = ?, text = ?, not_before = ?, expires_at = ?, parked = ?,
         ack = ?, fold_n = ?, fold_ref = ?, fold_acks = ?, to_identity = ?, meta = ?, ask_route = ?
       where to_ns = ? and to_lname = ? and ckey = ?`,
      keep.id,
      keep.text,
      Math.min(keep.notBefore, other.notBefore),
      Math.max(keep.expiresAt, other.expiresAt),
      Math.max(keep.parked, other.parked),
      keep.ack,
      foldN,
      foldRef,
      mergedAcks.length > 0 ? JSON.stringify(mergedAcks) : null,
      keep.toIdentity ?? other.toIdentity,
      keep.meta,
      keep.askRoute,
      toNs,
      toLname,
      src.ckey,
    );
    sql.exec(
      "delete from notices where to_ns = ? and to_lname = ? and ckey = ?",
      fromNs,
      fromLname,
      src.ckey,
    );
  }
}

type RoleAgentRow = {
  id: string;
  namespace: string;
  name: string;
  kind: string;
  machineId: string;
  nativeRef: string;
  identityId: string | null;
  global: number;
  live: number;
  sessionName: string | null;
  takeoverRoute: string | null;
};

const roleAgentRow = (sql: SqlStorage, orgId: string, id: string) =>
  one<RoleAgentRow>(
    sql,
    `select id, namespace, name, kind, machine_id as machineId, native_ref as nativeRef,
            identity_id as identityId, global, live,
            case when takeover_route = name then null else session_name end as sessionName,
            takeover_route as takeoverRoute
       from agents where org_id = ? and id = ?`,
    orgId,
    id,
  );

/** #5662: an offline (`queued`) named session eligible for user-confirmed displacement. */
export type OfflineNameHolder = {
  id: string;
  name: string;
  machineId: string;
  machineLabel: string | null;
  namespace: string;
  global: number;
};

/**
 * putRole's checks, writing nothing: ok with the role as stored (null: it
 * would be created) and any role currently held by `agentId`, or the refusal
 * putRole would answer. A proposal (#1372) runs the same checks when it is
 * made and again, through putRole, when it is confirmed.
 */
export function checkRole(
  sql: SqlStorage,
  orgId: string,
  namespace: string,
  name: string,
  agentId: string | null,
  now: number,
  max: number = BUS_ROLE_MAX,
  opts?: Pick<
    PutRoleOptions,
    | "replace"
    | "isMachineOnline"
    | "allowOfflineTakeover"
    | "displaceOfflineAgentId"
  >,
):
  | {
      ok: true;
      existing: {
        id: string;
        name: string;
        lname: string;
        agentId: string | null;
        autoName: number;
        heldSince: number | null;
      } | null;
      heldByTarget: HeldRoleRow[];
      /** #5662: set only when `existing === null` and `allowOfflineTakeover` matched a sole offline holder. */
      offlineHolder: OfflineNameHolder | null;
    }
  | RoleRefusal {
  if (!WireNamespaceSchema.safeParse(namespace).success)
    return { ok: false, reason: "invalid", field: "namespace" };
  if (!BusNameSchema.safeParse(name).success)
    return { ok: false, reason: "invalid", field: "name" };
  const lname = name.toLowerCase();
  if (agentId !== null) {
    const agent = one<{ namespace: string; global: number }>(
      sql,
      "select namespace, global from agents where id = ? and org_id = ? and live = 1",
      agentId,
      orgId,
    );
    if (agent === null || (agent.global !== 1 && agent.namespace !== namespace))
      return { ok: false, reason: "agent_not_open" };
  }
  const existing = roleRow(sql, orgId, namespace, lname);
  const heldByTarget = agentId !== null ? rolesHeldBy(sql, orgId, agentId) : [];
  // #3132: a role that exists already owns its name, even when a session
  // (its holder, now named after it) wears it: a repoint is no new claim.
  const former = formerReservedSql(orgId, lname, now, namespace, false, null);
  const nonAgentTaken =
    existing !== null
      ? null
      : one<{ x: number }>(
          sql,
          `select (${former.sql}
         or exists (select 1 from minted_names where org_id = ? and lname = ? and agent_id is not ?)) as x`,
          ...former.binds,
          orgId,
          lname,
          agentId,
        );
  if (nonAgentTaken?.x === 1) return { ok: false, reason: "name_taken" };
  let offlineHolder: OfflineNameHolder | null = null;
  if (existing === null) {
    const holders = all<{
      id: string;
      name: string;
      machineId: string;
      machineLabel: string | null;
      namespace: string;
      global: number;
      revokedAt: number | null;
      holdsRole: number;
    }>(
      sql,
      `select a.id, a.name, a.machine_id as machineId, m.label as machineLabel,
              a.namespace, a.global, m.revoked_at as revokedAt,
              exists (select 1 from roles r where r.org_id = a.org_id and r.agent_id = a.id) as holdsRole
         from agents a
         left join machines m on m.id = a.machine_id and m.org_id = a.org_id
        where a.org_id = ? and lower(a.name) = ? and a.live = 1
          and (a.namespace = ? or a.global = 1)
        limit 2`,
      orgId,
      lname,
      namespace,
    );
    if (holders.length > 0) {
      const soleHolder = holders.length === 1 ? holders[0] : null;
      // #5662: fail closed unless explicitly allowed for a single disconnected
      // session in this same org that is not the target itself, not on a
      // revoked machine, does not hold another namespace's role, and matches
      // the bound proposal target (if provided).
      const canDisplace =
        opts?.allowOfflineTakeover === true &&
        agentId !== null &&
        soleHolder !== null &&
        soleHolder.id !== agentId &&
        soleHolder.revokedAt === null &&
        soleHolder.holdsRole === 0 &&
        opts.isMachineOnline !== undefined &&
        !opts.isMachineOnline(soleHolder.machineId) &&
        (opts.displaceOfflineAgentId === undefined ||
          opts.displaceOfflineAgentId === soleHolder.id);
      if (!canDisplace) return { ok: false, reason: "name_taken" };
      offlineHolder = {
        id: soleHolder.id,
        name: soleHolder.name,
        machineId: soleHolder.machineId,
        machineLabel: soleHolder.machineLabel,
        namespace: soleHolder.namespace,
        global: soleHolder.global,
      };
    }
  }
  const sole = heldByTarget.length === 1 ? heldByTarget[0] : null;
  // Renaming a sole auto name-role (without explicit reach) in place adds no row.
  const renamesInPlace =
    existing === null &&
    sole !== null &&
    sole.autoName === 1 &&
    sole.namespace === namespace &&
    !roleHasReach(sql, orgId, sole.namespace, sole.lname);
  if (
    existing === null &&
    !renamesInPlace &&
    (one<{ n: number }>(
      sql,
      "select count(*) as n from roles where org_id = ?",
      orgId,
    )?.n ?? 0) >= max
  )
    return { ok: false, reason: "role_limit" };
  // #3933: a session holds at most one role, but assigning a new role to a
  // session that already holds one never refuses `holds_role`. The old role
  // is freed (made vacant) atomically by putRole; checkRole only reports it
  // back in `heldByTarget` so the caller can show what will become vacant.
  return { ok: true, existing, heldByTarget, offlineHolder };
}

/** Leaves `oldName` as a chosen former name on `agent` during grace (capped, never fails a role write). */
function recordRoleFormer(
  sql: SqlStorage,
  orgId: string,
  agent: RoleAgentRow,
  oldName: string,
  newName: string,
  now: number,
): number | null {
  const newLname = newName.toLowerCase();
  const oldLname = oldName.toLowerCase();
  sql.exec(
    `delete from former_names where agent_id = ? and lname = ? and global = ?${agent.global === 1 ? "" : " and namespace = ?"}`,
    agent.id,
    newLname,
    agent.global,
    ...(agent.global === 1 ? [] : [agent.namespace]),
  );
  if (oldLname === newLname) return null;
  sql.exec(
    `delete from former_names where agent_id = ? and lname = ? and global = ?${agent.global === 1 ? "" : " and namespace = ?"}`,
    agent.id,
    oldLname,
    agent.global,
    ...(agent.global === 1 ? [] : [agent.namespace]),
  );
  const until = now + LIMITS.formerNameGraceMs;
  sql.exec(
    `insert into former_names (agent_id, org_id, name, lname, kind, expires_at, namespace, global)
     values (?, ?, ?, ?, 'chosen', ?, ?, ?)`,
    agent.id,
    orgId,
    oldName,
    oldLname,
    until,
    agent.namespace,
    agent.global,
  );
  sql.exec(
    `delete from former_names where agent_id = ? and kind not in ('held', 'away')
       and rowid not in (
         select rowid from former_names
          where agent_id = ? and kind not in ('held', 'away')
          order by expires_at desc, rowid desc limit ?
       )`,
    agent.id,
    agent.id,
    LIMITS.maxFormerNames,
  );
  return until;
}

/** Moves a displaced or vacated holder off `roleLname` onto a fresh personal route. */
function moveAgentOffRoleName(
  sql: SqlStorage,
  orgId: string,
  agent: RoleAgentRow,
  roleLname: string,
  now: number,
  mintRoute: NonNullable<PutRoleOptions["mintRoute"]>,
): AgentRenameEffect | null {
  sql.exec(
    `delete from former_names where org_id = ? and agent_id = ? and lname = ? and global = ?${agent.global === 1 ? "" : " and namespace = ?"}`,
    orgId,
    agent.id,
    roleLname,
    agent.global,
    ...(agent.global === 1 ? [] : [agent.namespace]),
  );
  if (agent.name.toLowerCase() !== roleLname) return null;
  const route = mintRoute({
    id: agent.id,
    namespace: agent.namespace,
    kind: agent.kind,
    global: agent.global === 1,
  });
  sql.exec(
    `update agents set released_name = lower(name), name = ?, updated_at = ?, name_chosen = 0,
       takeover_role_id = null, takeover_route = null
     where id = ?`,
    route,
    now,
    agent.id,
  );
  return {
    agentId: agent.id,
    machineId: agent.machineId,
    nativeRef: agent.nativeRef,
    namespace: agent.namespace,
    global: agent.global === 1,
    live: agent.live === 1,
    fromName: agent.name,
    toName: route,
    rekeyFollows: true,
    keepFormer: false,
  };
}

/** Renames `agent` to match the role it now holds (`targetName`). */
function renameAgentToRole(
  sql: SqlStorage,
  orgId: string,
  agent: RoleAgentRow,
  targetName: string,
  now: number,
  opts: PutRoleOptions | undefined,
  leaveFormer: boolean,
  effects: PutRoleEffects,
): string {
  const targetLname = targetName.toLowerCase();
  const oldName = agent.name;
  const oldLname = oldName.toLowerCase();
  const wasPrivate = agent.takeoverRoute === agent.name;
  // A global agent's bus name must stay unique across every namespace; skip
  // renaming it only if another namespace already holds that name live.
  if (
    agent.global === 1 &&
    oldLname !== targetLname &&
    opts?.nameTaken?.(agent.namespace, targetName, true, agent.id)
  ) {
    sql.exec(
      "update agents set name_chosen = 1, takeover_role_id = null, takeover_route = null where id = ?",
      agent.id,
    );
    return oldName;
  }
  if (oldName === targetName) {
    sql.exec(
      "update agents set name_chosen = 1, takeover_role_id = null, takeover_route = null where id = ?",
      agent.id,
    );
    return targetName;
  }
  const keepFormer = leaveFormer && !wasPrivate && oldLname !== targetLname;
  if (keepFormer) {
    const until = recordRoleFormer(sql, orgId, agent, oldName, targetName, now);
    if (until !== null) effects.arms.push(until);
  } else {
    sql.exec(
      `delete from former_names where agent_id = ? and lname = ? and global = ?${agent.global === 1 ? "" : " and namespace = ?"}`,
      agent.id,
      targetLname,
      agent.global,
      ...(agent.global === 1 ? [] : [agent.namespace]),
    );
  }
  // Remember the pre-role harness title so reconnects carrying it keep the role;
  // when replacing a separately created role (`leaveFormer === false`), keep the
  // earlier superseded title if one was already recorded.
  const superseded =
    !wasPrivate &&
    leaveFormer &&
    oldLname !== targetLname &&
    !isFallbackName(oldName, agent.kind)
      ? oldLname
      : null;
  sql.exec(
    `update agents set name = ?, updated_at = ?, name_chosen = 1,
       takeover_role_id = null, takeover_route = null,
       session_name = coalesce(session_name, ?),
       superseded_name = coalesce(?, superseded_name)
     where id = ?`,
    targetName,
    now,
    superseded !== null ? oldName : null,
    superseded,
    agent.id,
  );
  if (leaveFormer && oldLname !== targetLname) {
    moveNotices(
      sql,
      agent.namespace,
      oldLname,
      agent.namespace,
      targetLname,
      true,
    );
  }
  effects.renames.push({
    agentId: agent.id,
    machineId: agent.machineId,
    nativeRef: agent.nativeRef,
    namespace: agent.namespace,
    global: agent.global === 1,
    live: agent.live === 1,
    fromName: oldName,
    toName: targetName,
    rekeyFollows: leaveFormer,
    keepFormer,
  });
  return targetName;
}

/**
 * #3524: closes pending role proposals invalidated by a role moving, vacating,
 * being created, or being removed. Returns the closed proposal ids so BusHub
 * drops any queued browser pushes for them.
 */
export function closeStaleProposalsForRole(
  sql: SqlStorage,
  orgId: string,
  target:
    | { kind: "role"; roleId: string; reason?: "changed" | "no_role" }
    | { kind: "renamed"; roleId: string; namespace: string; lname: string }
    | { kind: "created"; namespace: string; lname: string },
  now: number,
  excludeProposalId?: string,
): string[] {
  if (target.kind === "role") {
    const reason = target.reason ?? "changed";
    return all<{ id: string }>(
      sql,
      `update role_proposals set status = 'refused', reason = ?, decided_at = ?
        where org_id = ? and role_id = ? and status = 'pending'
          ${excludeProposalId ? "and id <> ?" : ""}
        returning id`,
      reason,
      now,
      orgId,
      target.roleId,
      ...(excludeProposalId ? [excludeProposalId] : []),
    ).map((r) => r.id);
  }
  const closed: string[] = [];
  if (target.kind === "renamed") {
    closed.push(
      ...all<{ id: string }>(
        sql,
        `update role_proposals set status = 'refused', reason = 'changed', decided_at = ?
          where org_id = ? and role_id = ? and lname <> ? and status = 'pending'
            ${excludeProposalId ? "and id <> ?" : ""}
          returning id`,
        now,
        orgId,
        target.roleId,
        target.lname,
        ...(excludeProposalId ? [excludeProposalId] : []),
      ).map((r) => r.id),
    );
  }
  closed.push(
    ...all<{ id: string }>(
      sql,
      `update role_proposals set status = 'refused', reason = 'changed', decided_at = ?
        where org_id = ? and action = 'set' and namespace = ? and lname = ? and status = 'pending'
          ${excludeProposalId ? "and id <> ?" : ""}
        returning id`,
      now,
      orgId,
      target.namespace,
      target.lname,
      ...(excludeProposalId ? [excludeProposalId] : []),
    ).map((r) => r.id),
  );
  return closed;
}

/**
 * #3389: folds an auto name-role (no explicit reach) into `targetRole`, merging
 * parked notices and follows, refusing pending proposals, and deleting the old
 * role. Never copies `reach_grants` (#1346: reach never passes silently).
 */
export function foldAutoRoleInto(
  sql: SqlStorage,
  orgId: string,
  oldRole: { id: string; namespace: string; lname: string },
  targetRole: { id: string; namespace: string; name: string; lname: string },
  now: number,
): string[] {
  moveNotices(
    sql,
    oldRole.namespace,
    `:${oldRole.id}`,
    targetRole.namespace,
    `:${targetRole.id}`,
    false,
  );
  sql.exec(
    "insert or ignore into role_follows (role_id, artifact_id) select ?, artifact_id from role_follows where role_id = ?",
    targetRole.id,
    oldRole.id,
  );
  sql.exec("delete from role_follows where role_id = ?", oldRole.id);
  sql.exec(
    "delete from reach_grants where org_id = ? and role_ns = ? and lname = ?",
    orgId,
    oldRole.namespace,
    oldRole.lname,
  );
  const closed = closeStaleProposalsForRole(
    sql,
    orgId,
    { kind: "role", roleId: oldRole.id, reason: "no_role" },
    now,
  );
  sql.exec("delete from roles where org_id = ? and id = ?", orgId, oldRole.id);
  return closed;
}

/**
 * Sets role (`namespace`, `name`) to `agentId`, or vacates it (null),
 * creating it if needed (a new random id); re-pointing keeps its id, and the
 * stored display name follows the latest call.
 *
 * #3389 (one identity per session):
 * - A session holds at most one role, and its bus name becomes that role's name.
 * - Assigning a role to a session holding its auto name-role (#3252) renames/
 *   replaces it cleanly (freeing the old name-role and moving mail and follows).
 * - Assigning a role to a session holding a separately created role refuses
 *   `holds_role` unless `opts.replace` is true, and vacates the old role rather
 *   than stacking.
 * - Moving a role off a prior holder gives the prior holder a fresh personal
 *   route so the new holder wears the role's name.
 */
export function putRole(
  sql: SqlStorage,
  orgId: string,
  namespace: string,
  name: string,
  agentId: string | null,
  now: number,
  newId: () => string,
  max: number = BUS_ROLE_MAX,
  opts?: PutRoleOptions,
): PutRoleOutcome {
  const c = checkRole(sql, orgId, namespace, name, agentId, now, max, opts);
  if (!c.ok) return c;
  const lname = name.toLowerCase();
  const effects: PutRoleEffects = {
    renames: [],
    arms: [],
    followMove: null,
    closedProposals: [],
  };
  const prior = c.existing?.agentId ?? null;

  // Case 1: Vacating or creating a vacant role (`agentId === null`).
  if (agentId === null) {
    const id = c.existing?.id ?? newId();
    // #3933: a freed role remembers its last holder (for the next holder and
    // the Agents view) with no name reservation; a fresh vacant role has none.
    const priorName =
      prior === null
        ? null
        : (roleAgentRow(sql, orgId, prior)?.sessionName ?? null);
    sql.exec(
      `insert into roles (id, org_id, namespace, name, lname, agent_id, auto_name, set_at, held_since, last_holder_id, last_holder_name, freed_at)
       values (?, ?, ?, ?, ?, null, 0, ?, ?, ?, ?, ?)
       on conflict (org_id, namespace, lname) do update set name = excluded.name, agent_id = null, auto_name = 0, set_at = excluded.set_at, held_since = excluded.held_since, last_holder_id = excluded.last_holder_id, last_holder_name = excluded.last_holder_name, freed_at = excluded.freed_at`,
      id,
      orgId,
      namespace,
      name,
      lname,
      now,
      now,
      prior,
      priorName,
      prior === null ? null : now,
    );
    let tenureId: string | null = null;
    if (c.existing !== null && prior !== null) {
      tenureId = recordTenureEnd(
        sql,
        orgId,
        id,
        prior,
        c.existing.heldSince ?? now,
        now,
        newId,
      );
      effects.closedProposals.push(
        ...closeStaleProposalsForRole(
          sql,
          orgId,
          { kind: "role", roleId: id },
          now,
          opts?.decidingProposalId,
        ),
      );
    } else if (c.existing === null) {
      effects.closedProposals.push(
        ...closeStaleProposalsForRole(
          sql,
          orgId,
          { kind: "created", namespace, lname },
          now,
          opts?.decidingProposalId,
        ),
      );
    }
    if (prior !== null && opts?.mintRoute) {
      const priorAgent = roleAgentRow(sql, orgId, prior);
      if (priorAgent) {
        const displaced = moveAgentOffRoleName(
          sql,
          orgId,
          priorAgent,
          lname,
          now,
          opts.mintRoute,
        );
        if (displaced) {
          effects.renames.push(displaced);
          if (tenureId !== null) {
            sql.exec(
              "update role_moves set personal_route = ?, route_retired_at = ? where id = ?",
              displaced.toName,
              now,
              tenureId,
            );
          }
        }
      }
    }
    const row = one<StoredRole>(sql, `${ROLE_SELECT} where r.id = ?`, id);
    if (row === null) throw new Error("role row missing after write");
    return { ok: true, role: roleDto(row), moved: null, effects };
  }

  const targetAgent = roleAgentRow(sql, orgId, agentId);
  if (targetAgent === null) return { ok: false, reason: "agent_not_open" };

  // #5662: when creating a new role by displacing an offline (`queued`) named
  // session, move the offline session onto a fresh minted personal route
  // before renaming `targetAgent` (covers both Case 3 and Case 4 cleanly).
  // Keep unbound mentions at `(namespace, lname)` so the new live holder
  // receives them immediately, while retargeting any identity-pinned notices
  // that belong strictly to the displaced session.
  if (c.existing === null && c.offlineHolder !== null) {
    if (!opts?.mintRoute) return { ok: false, reason: "name_taken" };
    const offlineAgent = roleAgentRow(sql, orgId, c.offlineHolder.id);
    if (offlineAgent === null) return { ok: false, reason: "name_taken" };
    const displacedOffline = moveAgentOffRoleName(
      sql,
      orgId,
      offlineAgent,
      lname,
      now,
      opts.mintRoute,
    );
    if (displacedOffline === null) return { ok: false, reason: "name_taken" };
    if (offlineAgent.identityId !== null) {
      sql.exec(
        "update or ignore notices set to_ns = ?, to_lname = ? where to_identity = ? and to_ns = ? and to_lname = ?",
        displacedOffline.namespace,
        displacedOffline.toName.toLowerCase(),
        offlineAgent.identityId,
        displacedOffline.namespace,
        displacedOffline.fromName.toLowerCase(),
      );
    }
    effects.renames.push({
      ...displacedOffline,
      // Keep same-namespace follows on the role name for the new holder;
      // only rekey follows when displacing a global agent from another namespace.
      rekeyFollows: displacedOffline.namespace !== namespace,
    });
  }

  // Case 2: Target already holds this exact role (e.g. case update or plain
  // re-save). Preserve `auto_name` so a plain re-save does not turn an auto
  // name-role into a separately created role; fold/vacate any legacy extras.
  if (c.existing !== null && prior === agentId) {
    const otherHeld = c.heldByTarget.filter((r) => r.id !== c.existing?.id);
    let hadPersonOther = false;
    for (const r of otherHeld) {
      if (r.autoName === 1 && !roleHasReach(sql, orgId, r.namespace, r.lname)) {
        effects.closedProposals.push(
          ...foldAutoRoleInto(
            sql,
            orgId,
            r,
            { id: c.existing.id, namespace, name, lname },
            now,
          ),
        );
      } else {
        hadPersonOther = true;
        recordTenureEnd(
          sql,
          orgId,
          r.id,
          agentId,
          r.heldSince ?? now,
          now,
          newId,
        );
        sql.exec(
          "update roles set agent_id = null, set_at = ?, last_holder_id = ?, last_holder_name = ?, freed_at = ? where org_id = ? and id = ?",
          now,
          agentId,
          targetAgent?.sessionName ?? null,
          now,
          orgId,
          r.id,
        );
        effects.closedProposals.push(
          ...closeStaleProposalsForRole(
            sql,
            orgId,
            { kind: "role", roleId: r.id },
            now,
            opts?.decidingProposalId,
          ),
        );
      }
    }
    sql.exec(
      "update roles set name = ?, set_at = ? where org_id = ? and id = ?",
      name,
      now,
      orgId,
      c.existing.id,
    );
    renameAgentToRole(
      sql,
      orgId,
      targetAgent,
      name,
      now,
      opts,
      !hadPersonOther,
      effects,
    );
    const row = one<StoredRole>(
      sql,
      `${ROLE_SELECT} where r.id = ?`,
      c.existing.id,
    );
    if (row === null) throw new Error("role row missing after write");
    return { ok: true, role: roleDto(row), moved: null, effects };
  }

  // Case 3: Creating a new role on a session holding only its auto name-role
  // (no explicit reach) in the same namespace — rename the role in place
  // ("Rename the existing role").
  const soleHeld = c.heldByTarget.length === 1 ? c.heldByTarget[0] : null;
  if (
    c.existing === null &&
    soleHeld !== null &&
    soleHeld.autoName === 1 &&
    soleHeld.namespace === namespace &&
    !roleHasReach(sql, orgId, soleHeld.namespace, soleHeld.lname)
  ) {
    const id = soleHeld.id;
    sql.exec(
      "update roles set name = ?, lname = ?, auto_name = 0, set_at = ? where org_id = ? and id = ?",
      name,
      lname,
      now,
      orgId,
      id,
    );
    effects.closedProposals.push(
      ...closeStaleProposalsForRole(
        sql,
        orgId,
        { kind: "renamed", roleId: id, namespace, lname },
        now,
        opts?.decidingProposalId,
      ),
    );
    renameAgentToRole(sql, orgId, targetAgent, name, now, opts, true, effects);
    const row = one<StoredRole>(sql, `${ROLE_SELECT} where r.id = ?`, id);
    if (row === null) throw new Error("role row missing after write");
    return { ok: true, role: roleDto(row), moved: null, effects };
  }

  // Case 4: Assigning an existing role (vacant or moving from `prior`), or
  // creating a new role on a session with no role or a confirmed replacement.
  const id = c.existing?.id ?? newId();
  let moved: RoleMove | null = null;
  let priorAgent: RoleAgentRow | null = null;
  let displaced: AgentRenameEffect | null = null;

  if (c.existing !== null && prior !== null && prior !== agentId) {
    priorAgent = roleAgentRow(sql, orgId, prior);
    moved = recordMove(
      sql,
      orgId,
      id,
      prior,
      agentId,
      c.existing.heldSince ?? now,
      now,
      newId,
    );
    if (priorAgent && opts?.mintRoute) {
      displaced = moveAgentOffRoleName(
        sql,
        orgId,
        priorAgent,
        lname,
        now,
        opts.mintRoute,
      );
      if (displaced) {
        effects.renames.push(displaced);
        if (moved !== null) {
          sql.exec(
            "update role_moves set personal_route = ?, route_retired_at = ? where id = ?",
            displaced.toName,
            now,
            moved.id,
          );
        }
      }
    } else if (priorAgent === null) {
      // Purged holder row: clear any lingering former_names reservation for the role name.
      sql.exec(
        "delete from former_names where org_id = ? and agent_id = ? and lname = ? and (global = 1 or namespace = ?)",
        orgId,
        prior,
        lname,
        namespace,
      );
    }
  }

  // Clear any other role(s) currently held by `agentId` before writing `id`.
  const otherHeld = c.heldByTarget.filter((r) => r.id !== id);
  let hadPersonOther = false;
  for (const held of otherHeld) {
    if (
      held.autoName === 1 &&
      !roleHasReach(sql, orgId, held.namespace, held.lname)
    ) {
      effects.closedProposals.push(
        ...foldAutoRoleInto(
          sql,
          orgId,
          held,
          { id, namespace, name, lname },
          now,
        ),
      );
    } else {
      // Separately created role (or role with explicit reach) confirmed with
      // `replace: true`: vacate it, leaving its reach and name intact on the role.
      hadPersonOther = true;
      recordTenureEnd(
        sql,
        orgId,
        held.id,
        agentId,
        held.heldSince ?? now,
        now,
        newId,
      );
      sql.exec(
        "update roles set agent_id = null, set_at = ?, last_holder_id = ?, last_holder_name = ?, freed_at = ? where org_id = ? and id = ?",
        now,
        agentId,
        targetAgent?.sessionName ?? null,
        now,
        orgId,
        held.id,
      );
      effects.closedProposals.push(
        ...closeStaleProposalsForRole(
          sql,
          orgId,
          { kind: "role", roleId: held.id },
          now,
          opts?.decidingProposalId,
        ),
      );
    }
  }

  sql.exec(
    `insert into roles (id, org_id, namespace, name, lname, agent_id, auto_name, set_at, held_since)
     values (?, ?, ?, ?, ?, ?, 0, ?, ?)
     on conflict (org_id, namespace, lname) do update set name = excluded.name, agent_id = excluded.agent_id, auto_name = 0, set_at = excluded.set_at, held_since = excluded.held_since, last_holder_id = null, last_holder_name = null, freed_at = null`,
    id,
    orgId,
    namespace,
    name,
    lname,
    agentId,
    now,
    now,
  );

  // #3132: a take-over ask the move answers (the role now held by the one
  // who asked) is settled, so no card is left for it. Run BEFORE clearing
  // `takeover_role_id` on `targetAgent`.
  if (moved !== null) {
    const applied = all<{ id: string }>(
      sql,
      `update role_proposals set status = 'applied', decided_at = ?
         where org_id = ? and role_id = ? and agent_id = ? and status = 'pending'
           ${opts?.decidingProposalId ? "and id <> ?" : ""}
           and exists (select 1 from agents a where a.id = role_proposals.agent_id
             and a.takeover_role_id = role_proposals.role_id)
       returning id`,
      now,
      orgId,
      id,
      agentId,
      ...(opts?.decidingProposalId ? [opts.decidingProposalId] : []),
    ).map((r) => r.id);
    effects.closedProposals.push(...applied);
  }

  // #3524: close every other pending proposal invalidated by this role move
  // or creation so no stale handover card remains naming the old holder.
  effects.closedProposals.push(
    ...closeStaleProposalsForRole(
      sql,
      orgId,
      c.existing !== null
        ? { kind: "role", roleId: id }
        : { kind: "created", namespace, lname },
      now,
      opts?.decidingProposalId,
    ),
  );

  // When replacing a separately created role (`hadPersonOther`), that old role
  // stays vacant in `roles`: do not keep it as a former name or move its
  // follows onto the new role.
  const leaveFormer = !hadPersonOther;
  const targetNewName = renameAgentToRole(
    sql,
    orgId,
    targetAgent,
    name,
    now,
    opts,
    leaveFormer,
    effects,
  );

  if (moved !== null && priorAgent !== null) {
    effects.followMove = {
      from: {
        namespace: priorAgent.namespace,
        name: displaced?.toName ?? priorAgent.name,
      },
      to: {
        namespace: targetAgent.namespace,
        name: targetNewName,
      },
      heldFrom: moved.heldFrom,
      at: moved.at,
      roleId: id,
    };
  } else if (c.existing !== null && prior !== agentId) {
    effects.roleTakenOver = { roleId: id, toAgentId: agentId };
  }

  const row = one<StoredRole>(sql, `${ROLE_SELECT} where r.id = ?`, id);
  if (row === null) throw new Error("role row missing after write");
  return { ok: true, role: roleDto(row), moved, effects };
}

/**
 * #3132: the role's live holder hands it to its open agent `agentName`, at
 * once (Leo's pick, 2026-11-26: "The holder hands it over, or you
 * approve"). not_holder when the session with `identityId` is not the
 * role's live holder, or names itself: then nothing is handed over and the
 * caller only proposes. Otherwise putRole's answer (ambiguous: two open agents have the
 * name).
 */
export type HandOverResult =
  | PutRoleResult
  | { ok: false; reason: "ambiguous" | "not_holder" };

export type HandOverOutcome =
  | PutRoleOutcome
  | { ok: false; reason: "ambiguous" | "not_holder" };

export function handOver(
  sql: SqlStorage,
  orgId: string,
  identityId: string,
  namespace: string,
  name: string,
  agentName: string,
  now: number,
  newId: () => string,
  max: number = BUS_ROLE_MAX,
  opts?: PutRoleOptions,
): HandOverOutcome {
  const notHolder = { ok: false, reason: "not_holder" } as const;
  const role = roleRow(sql, orgId, namespace, name.toLowerCase());
  if (role?.agentId == null) return notHolder;
  const holder = one<{ id: string }>(
    sql,
    `select id from agents where org_id = ? and id = ? and live = 1 and identity_id = ?
       and (namespace = ? or global = 1)`,
    orgId,
    role.agentId,
    identityId,
    namespace,
  );
  if (holder === null) return notHolder;
  const named = all<{ id: string }>(
    sql,
    `select id from agents where org_id = ? and lower(name) = ? and live = 1
       and (namespace = ? or global = 1) limit 2`,
    orgId,
    agentName.toLowerCase(),
    namespace,
  );
  if (named.length > 1) return { ok: false, reason: "ambiguous" };
  const to = named[0]?.id ?? "";
  if (to === holder.id) return notHolder;
  const r = putRole(sql, orgId, namespace, name, to, now, newId, max, opts);
  if (!r.ok || r.moved === null) return r;
  sql.exec(
    "update role_moves set moved_by = 'holder' where id = ?",
    r.moved.id,
  );
  return { ...r, moved: { ...r.moved, by: "holder" } };
}

/** #3132: a move whose bus.role.moved audit row D1 does not have yet. */
export type MoveAudit = {
  id: string;
  roleId: string;
  fromAgentId: string;
  toAgentId: string;
  /** The holder's session link identity, for a hand-over by the holder. */
  fromIdentity: string | null;
  by: "member" | "holder";
  at: number;
  /** The moving request's credential, kept when its first write failed. */
  cred: { kind: string; id: string | null } | null;
};

/** The oldest `max` moves not audited yet. */
export function pendingMoveAudits(
  sql: SqlStorage,
  orgId: string,
  max: number,
): MoveAudit[] {
  return all<{
    id: string;
    roleId: string;
    fromAgentId: string;
    toAgentId: string;
    fromIdentity: string | null;
    by: string;
    at: number;
    credKind: string | null;
    credId: string | null;
  }>(
    sql,
    `select id, role_id as roleId, from_agent_id as fromAgentId, to_agent_id as toAgentId,
       from_identity as fromIdentity, moved_by as by, at, cred_kind as credKind, cred_id as credId
     from role_moves indexed by role_moves_unaudited where audited = 0 and org_id = ? order by at limit ?`,
    orgId,
    max,
  ).map((r) => ({
    id: r.id,
    roleId: r.roleId,
    fromAgentId: r.fromAgentId,
    toAgentId: r.toAgentId,
    fromIdentity: r.fromIdentity,
    by: r.by === "holder" ? "holder" : "member",
    at: r.at,
    cred: r.credKind === null ? null : { kind: r.credKind, id: r.credId },
  }));
}

/**
 * Settles move audits: `done` are in D1 now; `held` failed and keep the
 * moving request's credential for the retry (a credential already kept is
 * never replaced).
 */
export function settleMoveAudits(
  sql: SqlStorage,
  orgId: string,
  done: string[],
  held: { id: string; cred: { kind: string; id: string | null } | null }[],
): void {
  for (const id of done)
    sql.exec(
      "update role_moves set audited = 1 where org_id = ? and id = ?",
      orgId,
      id,
    );
  for (const h of held)
    if (h.cred !== null)
      sql.exec(
        "update role_moves set cred_kind = ?, cred_id = ? where org_id = ? and id = ? and audited = 0 and cred_kind is null",
        h.cred.kind,
        h.cred.id,
        orgId,
        h.id,
      );
}

/**
 * #3132: records that role `roleId` moved from agent `fromId` to `toId`,
 * with the from-session's address and identity as they are now (its agents
 * row may be gone later). Null when either row is already gone: there is no
 * address to forward from.
 */
function recordMove(
  sql: SqlStorage,
  orgId: string,
  roleId: string,
  fromId: string,
  toId: string,
  heldFrom: number,
  now: number,
  newId: () => string,
): RoleMove | null {
  const row = (id: string) =>
    one<{
      namespace: string;
      name: string;
      identity: string | null;
      machine: string | null;
    }>(
      sql,
      "select a.namespace, a.name, a.identity_id as identity, m.label as machine from agents a left join machines m on m.id = a.machine_id where a.org_id = ? and a.id = ?",
      orgId,
      id,
    );
  const from = row(fromId);
  const to = row(toId);
  if (from === null || to === null) return null;
  const id = newId();
  sql.exec(
    `insert into role_moves (id, org_id, role_id, from_agent_id, from_ns, from_lname, from_identity, to_agent_id, held_from, at, from_machine_label, audited)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    id,
    orgId,
    roleId,
    fromId,
    from.namespace,
    from.name.toLowerCase(),
    from.identity,
    toId,
    heldFrom,
    now,
    from.machine,
  );
  return {
    id,
    roleId,
    heldFrom,
    at: now,
    fromAgentId: fromId,
    toAgentId: toId,
    fromIdentity: from.identity,
    by: "member",
    from: { namespace: from.namespace, name: from.name },
    to: { namespace: to.namespace, name: to.name },
  };
}

/**
 * #3973: records a closing tenure interval `[heldFrom, now)` in `role_moves`
 * when a role is vacated or deleted without an immediate successor. Uses
 * `to_agent_id = ''` (schema is NOT NULL) and `audited = 1` so `unauditedMoves`
 * does not emit a `bus.role.moved` audit row.
 */
function recordTenureEnd(
  sql: SqlStorage,
  orgId: string,
  roleId: string,
  fromId: string,
  heldFrom: number,
  now: number,
  newId: () => string,
): string | null {
  const from = one<{
    namespace: string;
    name: string;
    identity: string | null;
    machine: string | null;
  }>(
    sql,
    "select a.namespace, a.name, a.identity_id as identity, m.label as machine from agents a left join machines m on m.id = a.machine_id where a.org_id = ? and a.id = ?",
    orgId,
    fromId,
  );
  if (from === null) return null;
  const id = newId();
  sql.exec(
    `insert into role_moves (id, org_id, role_id, from_agent_id, from_ns, from_lname, from_identity, to_agent_id, held_from, at, from_machine_label, audited)
     values (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, 1)`,
    id,
    orgId,
    roleId,
    fromId,
    from.namespace,
    from.name.toLowerCase(),
    from.identity,
    heldFrom,
    now,
    from.machine,
  );
  return id;
}

/**
 * #3973: records closing tenure intervals `[held_from, now)` in `role_moves`
 * for any closed agent rows about to be deleted/purged while still holding a
 * role. Without this, deleting the `agents` row first would cause a later
 * vacate/handover/delete to find no `agents` row and skip recording the tenure,
 * preventing a successor from inheriting open asks posted during that tenure.
 */
export function recordPurgedAgentTenures(
  sql: SqlStorage,
  agentIds: readonly string[],
  now: number,
  newId: () => string,
): void {
  if (agentIds.length === 0) return;
  const held = all<{
    orgId: string;
    roleId: string;
    agentId: string;
    heldFrom: number;
  }>(
    sql,
    `select r.org_id as orgId, r.id as roleId, r.agent_id as agentId,
            coalesce(r.held_since, r.set_at) as heldFrom
       from roles r
       join agents a on a.org_id = r.org_id and a.id = r.agent_id
      where a.live = 0
        and r.agent_id in (select value from json_each(?))`,
    JSON.stringify(agentIds),
  );
  for (const h of held) {
    recordTenureEnd(sql, h.orgId, h.roleId, h.agentId, h.heldFrom, now, newId);
  }
}

/** Holding intervals use the same half-open bounds as roleForward. */
export type RoleInterval = {
  roleId: string;
  namespace: string;
  role: string;
  holder: string | null;
  privateHolder?: number | null;
  machine: string | null;
  holderMachine: string | null;
  holderKind: string | null;
  since: number;
  until: number | null;
};

export type AgentNameRow = {
  identityId: string;
  namespace?: string;
  name?: string;
  intervals?: RoleInterval[];
};

export function roleIntervals(
  sql: SqlStorage,
  orgId: string,
  identityId: string,
) {
  return all<RoleInterval>(
    sql,
    `select r.id as roleId, r.namespace as namespace, r.name as role, null as holder, a.takeover_route = a.name as privateHolder, machine.label as machine, null as holderMachine, null as holderKind, coalesce(r.held_since, r.set_at) as since, null as until
       from roles r join agents a on a.id = r.agent_id
       left join machines machine on machine.id = a.machine_id
       where r.org_id = ? and a.identity_id = ?
     union all
     select r.id, r.namespace, r.name, case when r.agent_id <> m.from_agent_id then h.name end, h.takeover_route = h.name, m.from_machine_label, machine.label, h.kind, m.held_from, m.at
       from role_moves m indexed by role_moves_identity
       join roles r on r.id = m.role_id
       left join agents h on h.id = r.agent_id
       left join machines machine on machine.id = h.machine_id
       where m.org_id = ? and m.from_identity = ?
     order by since desc, role`,
    orgId,
    identityId,
    orgId,
    identityId,
  );
}

/** #3335: a role's current name and holder, for comment views keyed by role id. */
export type RoleFaceRow = {
  roleId: string;
  namespace: string;
  name: string;
  holder?: string;
  holderIdentityId?: string;
  holderKind?: string;
  holderMachine?: string;
};

export function roleFaces(
  sql: SqlStorage,
  orgId: string,
  roleIds: string[],
): RoleFaceRow[] {
  if (roleIds.length === 0) return [];
  return all<{
    roleId: string;
    namespace: string;
    name: string;
    holder: string | null;
    holderIdentityId: string | null;
    holderKind: string | null;
    holderMachine: string | null;
  }>(
    sql,
    `select r.id as roleId, r.namespace, r.name,
            case when a.takeover_route = a.name then null else a.name end as holder,
            a.identity_id as holderIdentityId,
            a.kind as holderKind, m.label as holderMachine
       from roles r
       left join agents a on a.id = r.agent_id
       left join machines m on m.id = a.machine_id
      where r.org_id = ? and r.id in (${roleIds.map(() => "?").join(",")})`,
    orgId,
    ...roleIds,
  ).map((r) => ({
    roleId: r.roleId,
    namespace: r.namespace,
    name: r.name,
    ...(r.holder ? { holder: r.holder } : {}),
    ...(r.holderIdentityId ? { holderIdentityId: r.holderIdentityId } : {}),
    ...(r.holderKind ? { holderKind: r.holderKind } : {}),
    ...(r.holderMachine ? { holderMachine: r.holderMachine } : {}),
  }));
}

/**
 * #3132: where a notice for a session that handed its role on goes now: the
 * role's live holder. Approved design: what a session does "while it holds a
 * role belongs to the role", so a notice whose subject began (`originAt`:
 * the ask posted, the follow started, the thread joined) while the session
 * held the role, from held_from up to the move, goes with it; one begun
 * before or after stays the session's own. An undated notice (null: a new
 * mention of the old name) goes with the role it handed on last. `identity` set: the moves of the session with that
 * identity. Otherwise the moves from address (ns, lname), only while no
 * other agent has taken that name since (a namesake inherits nothing,
 * #3208). Undated mail stays with a session that currently holds a role.
 * A vacant, removed or offline target role cannot forward a notice. Null:
 * deliver as addressed.
 */
export function roleForward(
  sql: SqlStorage,
  orgId: string,
  ns: string,
  lname: string,
  identity: string | null,
  /** When the subject began; null: a new message to the session (a mention). */
  originAt: number | null,
): AgentRow | null {
  const scope =
    originAt === null
      ? "not exists (select 1 from roles h where h.org_id = m.org_id and h.agent_id = m.from_agent_id)"
      : "m.held_from <= ? and ? < m.at";
  const times = originAt === null ? [] : [originAt, originAt];
  const order =
    originAt === null
      ? "order by m.at desc, m.rowid desc"
      : "order by m.held_from desc, m.rowid desc";
  const move = one<{ roleId: string; fromId: string; toId: string }>(
    sql,
    identity !== null
      ? `select m.role_id as roleId, m.from_agent_id as fromId, m.to_agent_id as toId from role_moves m indexed by role_moves_identity
           where m.org_id = ? and m.from_identity = ? and ${scope}
           ${order} limit 1`
      : `select m.role_id as roleId, m.from_agent_id as fromId, m.to_agent_id as toId from role_moves m indexed by role_moves_from
           where m.org_id = ? and m.from_ns = ? and m.from_lname = ? and ${scope}
             ${originAt === null ? "and m.retired_from_name = 0" : ""}
             and not exists (select 1 from agents a where a.org_id = m.org_id
               and lower(a.name) = m.from_lname and a.namespace = m.from_ns
               and a.id <> m.from_agent_id)
           ${order} limit 1`,
    ...(identity !== null
      ? [orgId, identity, ...times]
      : [orgId, ns, lname, ...times]),
  );
  // #3973: select the latest move first (including vacancy rows where
  // to_agent_id = '') and stop undated forwarding if that latest tenure ended
  // in vacancy, so an earlier handover on the same or another role is never
  // revived as a fallback.
  if (move === null || (originAt === null && move.toId === "")) return null;
  return one<AgentRow>(
    sql,
    `select ${AGENT_COLS} from agents where id =
       (select r.agent_id from roles r where r.org_id = ? and r.id = ? and r.agent_id <> ?)
       and live = 1 and (namespace = (select namespace from roles where id = ?) or global = 1)`,
    orgId,
    move.roleId,
    move.fromId,
    move.roleId,
  );
}

/** #3973: whether an ask moved with a role handover, and its current live holder's identity id. */
export type RoleAskOwner =
  | { moved: false }
  | { moved: true; holderIdentityId: string | null };

/**
 * #3973: whether an ask posted by `identity` at `originAt` belonged to a role
 * that has since moved on (same half-open holding interval `[held_from, at)` as
 * `roleForward`), and if so, the current live holder's identity id (or null
 * when the role is vacant, deleted, or its holder is offline).
 *
 * When the role was handed back to the original session (`r.agent_id = fromId`),
 * returns `{ moved: false }`.
 */
export function roleAskOwner(
  sql: SqlStorage,
  orgId: string,
  identity: string,
  originAt: number,
): RoleAskOwner {
  const move = one<{ roleId: string; fromId: string }>(
    sql,
    `select m.role_id as roleId, m.from_agent_id as fromId
       from role_moves m indexed by role_moves_identity
      where m.org_id = ? and m.from_identity = ?
        and m.held_from <= ? and ? < m.at
      order by m.held_from desc, m.rowid desc
      limit 1`,
    orgId,
    identity,
    originAt,
    originAt,
  );
  if (move === null) return { moved: false };
  const role = one<{
    agentId: string | null;
    identityId: string | null;
    live: number | null;
    agentNs: string | null;
    agentGlobal: number | null;
    roleNs: string;
  }>(
    sql,
    `select r.agent_id as agentId, a.identity_id as identityId, a.live as live,
            a.namespace as agentNs, a.global as agentGlobal, r.namespace as roleNs
       from roles r
       left join agents a on a.id = r.agent_id
      where r.org_id = ? and r.id = ?`,
    orgId,
    move.roleId,
  );
  if (role && role.agentId === move.fromId && role.live !== null)
    return { moved: false };
  const holderIdentityId =
    role &&
    role.agentId !== null &&
    role.live === 1 &&
    (role.agentNs === role.roleNs || role.agentGlobal === 1)
      ? (role.identityId ?? null)
      : null;
  return { moved: true, holderIdentityId };
}

/** Removes role `id`; false when there was none. The name is free at once. */
export function deleteRole(
  sql: SqlStorage,
  orgId: string,
  id: string,
  release?: {
    now: number;
    mintRoute?: NonNullable<PutRoleOptions["mintRoute"]>;
    effects: PutRoleEffects;
    /** Explicit "Free" on an away role: release the away holder's name too. */
    forceFree?: boolean;
    /** #3524: clear proposal currently being applied by decideStored. */
    excludeProposalId?: string;
  },
): boolean {
  const target = release
    ? one<{
        agentId: string | null;
        namespace: string;
        lname: string;
        autoName: number;
        heldSince: number | null;
      }>(
        sql,
        "select agent_id as agentId, namespace, lname, auto_name as autoName, coalesce(held_since, set_at) as heldSince from roles where org_id = ? and id = ?",
        orgId,
        id,
      )
    : null;
  // #1346: the role's reach goes with it.
  sql.exec(
    `delete from reach_grants where org_id = ? and (role_ns, lname) in
       (select namespace, lname from roles where org_id = ? and id = ?)`,
    orgId,
    orgId,
    id,
  );
  // #3132: and the pages it carried.
  sql.exec("delete from role_follows where role_id = ?", id);
  const deleted =
    sql.exec("delete from roles where org_id = ? and id = ?", orgId, id)
      .rowsWritten > 0;
  if (deleted && release) {
    release.effects.closedProposals.push(
      ...closeStaleProposalsForRole(
        sql,
        orgId,
        { kind: "role", roleId: id, reason: "no_role" },
        release.now,
        release.excludeProposalId,
      ),
    );
  }
  if (deleted && target?.agentId && release) {
    const tenureId = recordTenureEnd(
      sql,
      orgId,
      id,
      target.agentId,
      target.heldSince ?? release.now,
      release.now,
      () => crypto.randomUUID(),
    );
    const holder = roleAgentRow(sql, orgId, target.agentId);
    // Deleting an auto name-role keeps the session's own name; deleting a role
    // on an away holder keeps its away mailbox hold unless explicitly freed.
    if (
      holder &&
      release.mintRoute &&
      (release.forceFree || (target.autoName === 0 && holder.live === 1))
    ) {
      const movedOff = moveAgentOffRoleName(
        sql,
        orgId,
        holder,
        target.lname,
        release.now,
        release.mintRoute,
      );
      if (movedOff) {
        release.effects.renames.push(movedOff);
        if (tenureId !== null) {
          sql.exec(
            "update role_moves set personal_route = ?, route_retired_at = ? where id = ?",
            movedOff.toName,
            release.now,
            tenureId,
          );
        }
      }
    } else if (holder === null && release.forceFree) {
      sql.exec(
        "delete from former_names where org_id = ? and agent_id = ? and lname = ? and (global = 1 or namespace = ?)",
        orgId,
        target.agentId,
        target.lname,
        target.namespace,
      );
    }
  }
  return deleted;
}

/**
 * Role `lname` in `ns` resolved: its live holder, or role_vacant. With
 * `awayAt` (#1349, a mailbox-capable sender; the time) a holder that is away
 * resolves too, so the send queues in its mailbox: closed (not live), its
 * `away` reservation unexpired (a newcomer's reclaim, #1742, releases it: a
 * plain role moves to the newcomer, a role with reach is then vacant), its machine not revoked, and still in the role's
 * namespace or global. A vacated role, or a holder that moved, stays vacant.
 */
function holderOf(
  sql: SqlStorage,
  orgId: string,
  ns: string,
  lname: string,
  awayAt?: number,
): RoleResolution {
  const agent = one<AgentRow>(
    sql,
    `select ${AGENT_COLS} from agents where id =
       (select r.agent_id from roles r where r.org_id = ? and r.namespace = ? and r.lname = ?)
       and live = 1 and (namespace = ? or global = 1)`,
    orgId,
    ns,
    lname,
    ns,
  );
  if (agent) return { ok: true, agent, viaRole: true };
  if (awayAt !== undefined) {
    const away = one<AgentRow>(
      sql,
      `select ${AGENT_COLS} from agents where id =
         (select r.agent_id from roles r where r.org_id = ? and r.namespace = ? and r.lname = ?)
         and live = 0 and (namespace = ? or global = 1)
         and exists (select 1 from former_names f where f.agent_id = agents.id and f.kind = 'away' and f.expires_at > ?)
         and not exists (select 1 from machines m where m.id = agents.machine_id and m.revoked_at is not null)`,
      orgId,
      ns,
      lname,
      ns,
      awayAt,
    );
    if (away) return { ok: true, agent: away, viaRole: true };
  }
  return { ok: false, reason: "role_vacant" };
}

const roleIn = (sql: SqlStorage, orgId: string, ns: string, lname: string) =>
  one(
    sql,
    "select 1 as x from roles where org_id = ? and namespace = ? and lname = ?",
    orgId,
    ns,
    lname,
  ) !== null;

/**
 * The role `lname` in namespace `ns`, resolved, or null when `ns` has no such
 * role (name resolution runs). Within a scope a role comes first: no live
 * agent can share its name there.
 */
export function resolveRoleIn(
  sql: SqlStorage,
  orgId: string,
  ns: string,
  lname: string,
  awayAt?: number,
): RoleResolution | null {
  return roleIn(sql, orgId, ns, lname)
    ? holderOf(sql, orgId, ns, lname, awayAt)
    : null;
}

/**
 * A global sender's role target outside its own namespace (no to_namespace),
 * or null when no namespace has a role `lname`. A role in two namespaces is
 * ambiguous; so is one role while a live agent elsewhere has the name
 * (`elsewhere`: hub.ts checks current and former names outside the role's
 * scope). The system never picks one.
 */
export function resolveRoleAnywhere(
  sql: SqlStorage,
  orgId: string,
  lname: string,
  elsewhere: (ns: string) => boolean,
  awayAt?: number,
): RoleResolution | null {
  const hits = all<{ namespace: string }>(
    sql,
    "select namespace from roles indexed by roles_lname where org_id = ? and lname = ? limit 2",
    orgId,
    lname,
  );
  const hit = hits[0];
  if (hit === undefined) return null;
  if (hits.length > 1 || elsewhere(hit.namespace))
    return { ok: false, reason: "ambiguous" };
  return holderOf(sql, orgId, hit.namespace, lname, awayAt);
}

// --------------------------------------------------------- cleared roles

/** #3933: one role the migration cleared because it was an auto name-role. */
type ClearedRoleRow = {
  id: string;
  namespace: string;
  name: string;
  lname: string;
  holderId: string | null;
  holderName: string | null;
  clearedAt: number;
  restoredAt: number | null;
  dismissedAt: number | null;
};

const CLEARED_SELECT = `select id, namespace, name, lname, holder_id as holderId,
  holder_name as holderName, cleared_at as clearedAt, restored_at as restoredAt,
  dismissed_at as dismissedAt from cleared_roles`;

const clearedDto = (r: ClearedRoleRow): BusClearedRole => ({
  id: r.id,
  namespace: r.namespace,
  name: r.name,
  holderId: r.holderId,
  holderName: r.holderName,
  clearedAt: iso(r.clearedAt),
  restoredAt: r.restoredAt === null ? null : iso(r.restoredAt),
  dismissedAt: r.dismissedAt === null ? null : iso(r.dismissedAt),
});

/** The roles the #3933 migration cleared, newest first (PR 2's Agents view). */
export function listClearedRoles(
  sql: SqlStorage,
  orgId: string,
  max: number = BUS_ROLE_MAX,
): BusClearedRole[] {
  return all<ClearedRoleRow>(
    sql,
    `${CLEARED_SELECT} where org_id = ? order by cleared_at desc, rowid desc limit ?`,
    orgId,
    max,
  ).map(clearedDto);
}

/**
 * #3933: restores a cleared auto name-role, now explicitly created
 * (auto_name = 0). It points at its old holder when that session still has a
 * row and holds no role, and is otherwise restored vacant. Null when there is
 * no such cleared role, it was already restored, or its name is taken again.
 */
export function restoreClearedRole(
  sql: SqlStorage,
  orgId: string,
  id: string,
  now: number,
): BusRole | null {
  const row = one<ClearedRoleRow>(
    sql,
    `${CLEARED_SELECT} where org_id = ? and id = ?`,
    orgId,
    id,
  );
  if (row === null || row.restoredAt !== null) return null;
  if (
    one(
      sql,
      "select 1 from roles where org_id = ? and namespace = ? and lname = ?",
      orgId,
      row.namespace,
      row.lname,
    ) !== null
  )
    return null;
  // The same BUS_ROLE_MAX cap as checkRole: a restore is a new role row, so
  // a full hub refuses it.
  if (
    (one<{ n: number }>(
      sql,
      "select count(*) as n from roles where org_id = ?",
      orgId,
    )?.n ?? 0) >= BUS_ROLE_MAX
  )
    return null;
  let holder = row.holderId;
  if (holder !== null) {
    const still = one(
      sql,
      `select 1 from agents where org_id = ? and id = ? and not exists
         (select 1 from roles where org_id = ? and agent_id = agents.id)`,
      orgId,
      holder,
      orgId,
    );
    if (still === null) holder = null;
  }
  sql.exec(
    `insert into roles (id, org_id, namespace, name, lname, agent_id, auto_name, set_at, held_since)
     values (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    id,
    orgId,
    row.namespace,
    row.name,
    row.lname,
    holder,
    now,
    now,
  );
  sql.exec(
    "update cleared_roles set restored_at = ? where org_id = ? and id = ?",
    now,
    orgId,
    id,
  );
  const role = one<StoredRole>(sql, `${ROLE_SELECT} where r.id = ?`, id);
  return role === null ? null : roleDto(role);
}

/** #3933: marks one cleared role dismissed (the Agents view hides it). */
export function dismissClearedRole(
  sql: SqlStorage,
  orgId: string,
  id: string,
  now: number,
): boolean {
  const r = sql.exec(
    "update cleared_roles set dismissed_at = ? where org_id = ? and id = ?",
    now,
    orgId,
    id,
  );
  return r.rowsWritten > 0;
}

const CLEARED_ACK_KEY = "role_auto_clear_ack";

/** #3933: whether the member dismissed the one-time cleared-roles notice. */
export function clearedRolesAcknowledged(
  sql: SqlStorage,
  orgId: string,
): boolean {
  return (
    one(
      sql,
      "select 1 from meta where org_id = ? and key = ?",
      orgId,
      CLEARED_ACK_KEY,
    ) !== null
  );
}

/** #3933: sets (or clears) the member's dismissal of the cleared-roles notice. */
export function setClearedRolesAcknowledged(
  sql: SqlStorage,
  orgId: string,
  acknowledged: boolean,
): void {
  if (acknowledged)
    sql.exec(
      "insert into meta (org_id, key, value) values (?, ?, '1') on conflict(org_id, key) do nothing",
      orgId,
      CLEARED_ACK_KEY,
    );
  else
    sql.exec(
      "delete from meta where org_id = ? and key = ?",
      orgId,
      CLEARED_ACK_KEY,
    );
}
