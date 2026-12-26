import { AWAY_RETAIN_MS, MAILBOX_RETAIN_MS } from "@oa/bus-protocol";

/**
 * The BusHub's whole database (#1291), ported from OpenBus 0.63.0. One DO per
 * member; every row still carries org_id, always OWNER_ORG_ID (bus/hub.ts),
 * kept as a constant for now (Product), so keys keep their OpenBus shape. Migrations add columns only: `create ... if not exists` is safe
 * to run on every wake, but it cannot change a key once deployed, so a key
 * change after the first deploy needs a new table.
 *
 * receipts is the durable spine of a message: one row per send, written before
 * any delivery attempt, so an eviction can never make a receipt lie. The body
 * lives in `mail` only when the hub had to store it (miss, oversized, or ack
 * timeout).
 *
 * agents.session_started_at (B11) is added the same way (migrateHub).
 *
 * B7 columns (added in place on an existing table by migrateHub):
 * notified_at is when the sender's machine was told the final state (null:
 * not yet told, replayed on its next agent_up); held_at is when the body was
 * last held in memory for an unacked inline push (null: not held), so a body
 * lost to an eviction is found with an index instead of a scan; final_at is
 * when the receipt left pending (retention of never-told receipts keys on it).
 *
 * #3933: the hub's single org id (bus/hub.ts OWNER_ORG_ID, defined here so
 * this module imports nothing from the server and hub.ts can import it
 * without a cycle).
 */
const OWNER_ORG_ID = "owner";

/**
 * machines mirrors the D1 bus_machines rows this hub accepted a socket for
 * (id, label, revoked_at): the token and its hash live only in D1. Open
 * Artifacts owns sign-in and the device flow, so OpenBus's device_codes,
 * oidc_states, linked_apps and card_rl tables are not here (roles came back
 * as role addresses, #1296). meta holds
 * the drain queues and the revocation time (BusHub.closeAll).
 */
export const HUB_SCHEMA = `
create table if not exists machines (
  id text primary key,
  org_id text not null,
  label text not null,
  created_at integer not null,
  revoked_at integer
);
create index if not exists machines_org on machines(org_id);
create index if not exists machines_list
  on machines(org_id, (revoked_at is null), created_at);

create table if not exists agents (
  id text primary key,
  org_id text not null,
  namespace text not null,
  name text not null,
  last_name text,
  kind text not null,
  machine_id text not null,
  native_ref text not null,
  global integer not null default 0,
  live integer not null default 0,
  updated_at integer not null,
  session_started_at integer not null default 0,
  session_start_rowid integer not null default 0,
  status text,
  status_label text,
  status_at integer,
  status_seen_at integer,
  status_next text,
  status_due integer,
  waiting_kind text,
  waiting_label text,
  waiting_since integer,
  waiting_notified_at integer,
  turn_state text,
  turn_at integer,
  turn_seen_at integer,
  unique(machine_id, native_ref)
);
create unique index if not exists agents_live_name
  on agents(org_id, namespace, name) where live = 1;
create unique index if not exists agents_global_name
  on agents(org_id, name) where live = 1 and global = 1;
create index if not exists agents_ns on agents(org_id, namespace, live);
create index if not exists agents_machine on agents(machine_id, live);
-- B5 fix 1: case-insensitive name checks (bus names are ASCII) and the
-- roster_changed fan-out (which machines host a live agent in a namespace).
create index if not exists agents_live_lname
  on agents(org_id, lower(name)) where live = 1;
create index if not exists agents_live_ns_machine
  on agents(org_id, namespace, machine_id) where live = 1;
create index if not exists agents_live_global_machine
  on agents(org_id, machine_id) where live = 1 and global = 1;
-- B6: send resolution also looks up closed agents by name (refused: closed).
create index if not exists agents_lname on agents(org_id, lower(name), live);
-- B9: the newest closed agent with a name decides revoked vs closed.
create index if not exists agents_lname_recent
  on agents(org_id, lower(name), live, updated_at);
-- B10: the dashboard's agent list, ordered by namespace then lower(name).
create index if not exists agents_live_ns_lname
  on agents(org_id, namespace, lower(name)) where live = 1;

create table if not exists receipts (
  id text primary key,
  org_id text not null,
  namespace text not null,
  to_agent text,
  to_name text not null,
  from_agent text not null,
  from_name text not null,
  state text not null,
  reason text,
  size integer not null,
  created_at integer not null,
  expires_at integer not null,
  acked_at integer,
  notified_at integer,
  held_at integer,
  final_at integer,
  replace_key text
);
create index if not exists receipts_to on receipts(to_agent, state);
create index if not exists receipts_due on receipts(state, expires_at);

create table if not exists mail (
  id text primary key,
  org_id text not null,
  to_agent text,
  body text not null,
  created_at integer not null,
  expires_at integer not null
);
create index if not exists mail_due on mail(expires_at);


-- B14: idempotent send. One row per (sender agent, send frame id) for
-- SEND_KEY_RETAIN_MS: the payload hash and the msg_id of the send's receipt.
-- Only a send that created a pending receipt has a key (a refused send
-- delivered nothing; its resend is evaluated again). A table of its own, not
-- columns on receipts: the per-agent cap must evict keys without touching
-- receipts, a key needs no column on the receipts hot path, and the
-- key's lifetime is independent of receipt retention. The primary key is the
-- dedupe key (agent ids are unique across orgs). send_keys_agent counts an
-- agent's keys for the per-agent cap; send_keys_due drives the alarm sweep.
-- final (added by migrateHub, with its partial indexes) is 1 once the key's
-- receipt has left pending; the caps evict only final keys.
create table if not exists send_keys (
  from_agent text not null,
  frame_id text not null,
  org_id text not null,
  payload_hash text not null,
  msg_id text not null,
  created_at integer not null,
  primary key (from_agent, frame_id)
);
create index if not exists send_keys_agent on send_keys(from_agent);
create index if not exists send_keys_due on send_keys(created_at);

-- R393b (#1325, OpenBus #393): names an agent left by a rename, which still
-- reach it until expires_at (LIMITS.formerNameGraceMs). kind is the left
-- name's kind: 'chosen' rows are reserved (nameTaken, putRole), 'default'
-- rows only resolve (their minted_names row keeps the name from anyone
-- else). OpenBus #451: 'held' rows are names an agent left a scope under (a
-- close, offline reap, namespace move or global flip): reserved there,
-- never resolving, never on the roster. #1448: a revoke deletes the rows
-- of the machine's agents that still reserve, so their names are free. A close keeps the chosen rows
-- (reserved, resolving to no one until a reopen in their scope) and drops
-- the default ones; expired rows are purged by the alarm. Never equal
-- (case-insensitively) to the agent's current name in its scope, distinct
-- per agent and scope (lname), at most LIMITS.maxFormerNames non-held rows
-- per agent (OpenBus #446: an older default one is dropped). Held rows are
-- never dropped early; every scope change counts in rename_rl, which bounds
-- them. OpenBus #451: namespace and global are the scope the name was
-- left in (added by migrateHub on an older hub). A row resolves only while
-- its agent is still in that scope; after a namespace move or global flip a
-- chosen row stays, reserving the name there for its grace (roles included)
-- and resolving to no one. New tables, so create-if-not-exists adds them to
-- an existing hub on its next wake; wipe() deletes them with everything else.
create table if not exists former_names (
  agent_id text not null,
  org_id text not null,
  name text not null,
  lname text not null,
  kind text not null,
  expires_at integer not null,
  namespace text not null default '',
  global integer not null default 0
);
create index if not exists former_names_lname on former_names(org_id, lname, expires_at);
create index if not exists former_names_agent on former_names(agent_id, expires_at);
create index if not exists former_names_due on former_names(expires_at);

-- R393b: every name minted for a default name_kind (<base>-<4 hex>). Kept
-- for good: a minted name is never minted again, and never assigned to any
-- other agent (nameTaken, OpenBus #446; the primary key serves its lookup);
-- its own agent gets it back.
create table if not exists minted_names (
  org_id text not null,
  lname text not null,
  name text not null,
  agent_id text not null,
  lbase text not null,
  created_at integer not null,
  primary key (org_id, lname)
);
create index if not exists minted_names_agent on minted_names(agent_id, lbase, created_at);

-- R393b: the rename rate limit, a sliding log: one row per name change
-- (no-ops excluded; a live agent_up's included), LIMITS.renamesPerHour per
-- agent per rolling hour. Kept through a close (OpenBus #446), dropped on a
-- revoke, purged by the alarm.
create table if not exists rename_rl (
  agent_id text not null,
  at integer not null
);
create index if not exists rename_rl_agent on rename_rl(agent_id, at);
create index if not exists rename_rl_at on rename_rl(at);

-- #1296 role addresses: a member-set alias (name, lname = lower(name)) in one
-- namespace pointing at one agent by id (agent_id, null: vacated), so it
-- follows a rename. A close leaves agent_id: the role reads vacant while its
-- holder isn't open in the namespace (bus/roles.ts). Role names share the
-- agent-name space of their namespace (nameTaken, putRole). A new table, so
-- create-if-not-exists adds it on the next wake; wipe() deletes it.
create table if not exists roles (
  id text primary key,
  org_id text not null,
  namespace text not null,
  name text not null,
  lname text not null,
  agent_id text,
  set_at integer not null,
  unique (org_id, namespace, lname)
);
create index if not exists roles_lname on roles(org_id, lname);

-- A legacy ask may identify its author only by address. Keep the last Free
-- for that address across role deletion, name reuse and hub restarts.
create table if not exists freed_role_names (
  namespace text not null,
  lname text not null,
  freed_at integer not null,
  primary key (namespace, lname)
);

-- #3132 role moves: a role re-pointed from one session to another
-- (putRole). The from-session's address and identity are kept as they were,
-- since its agents row may be gone, so a notice still sent there (an ask's
-- answer, a mention, a follow) reaches the role's current holder
-- (roleForward), for what it began while it held the role: held_from (the
-- role's held_since then) to at. A name reclaim (#1816) is not a move: nothing follows a
-- name by itself. A new table: create-if-not-exists adds it; wipe() deletes it.
create table if not exists role_moves (
  id text primary key,
  org_id text not null,
  role_id text not null,
  from_agent_id text not null,
  from_ns text not null,
  from_lname text not null,
  from_identity text,
  to_agent_id text not null,
  held_from integer not null,
  at integer not null
);
create index if not exists role_moves_from on role_moves(org_id, from_ns, from_lname);
create index if not exists role_moves_identity on role_moves(org_id, from_identity);

-- #3132 a role's pages that its holder also follows for itself: one follow
-- row (D1 follows, one per address and page) serves both, so the role's part
-- is kept here, and the role's next move gives the page to the new holder
-- while the old one keeps its own follow. A new table: create-if-not-exists
-- adds it; wipe() deletes it.
create table if not exists role_follows (
  role_id text not null,
  artifact_id text not null,
  primary key (role_id, artifact_id)
);

-- #1372 role proposals: a role change an AI agent proposed over MCP
-- (bus_role_propose). Nothing changes until the member confirms it in a
-- browser on its link; token_hash is the sha256 of that link's secret (the
-- secret is never stored). action: set | repoint | clear; role_id: the role
-- it re-points or clears (null for set); agent_id: the new holder (null for
-- clear); prior_agent_id: the holder it displaces, as of the proposal;
-- agent_name, prior_holder_name: their names then (what the member is
-- shown; a rename since refuses the confirm as changed). The
-- confirm applies only while the role is still as it was (bus/roles.ts
-- confirmProposal). status: pending | applied | refused | expired, decided
-- once. A new table: create-if-not-exists adds it; wipe() deletes it.
create table if not exists role_proposals (
  id text primary key,
  org_id text not null,
  token_hash text not null unique,
  action text not null,
  namespace text not null,
  name text not null,
  lname text not null,
  role_id text,
  agent_id text,
  agent_name text,
  prior_agent_id text,
  prior_holder_name text,
  created_at integer not null,
  expires_at integer not null,
  status text not null default 'pending',
  reason text,
  decided_at integer,
  credential text
);
create index if not exists role_proposals_created on role_proposals(org_id, created_at);
create index if not exists role_proposals_pending on role_proposals(expires_at)
  where status = 'pending';

-- #1567 grants: what the member allowed between namespaces. kind 'link': the
-- namespaces ns_a and ns_b (sorted, ns_a < ns_b) see each other's agents and
-- may message each other, directly only (bus/links.ts). kind is open for
-- #1346 (role_reach). A new table: create-if-not-exists adds it; wipe()
-- deletes it.
create table if not exists grants (
  id text primary key,
  org_id text not null,
  kind text not null,
  ns_a text not null,
  ns_b text not null,
  created_at integer not null,
  unique (org_id, kind, ns_a, ns_b)
);
create index if not exists grants_b on grants(org_id, kind, ns_b);

-- #1567 link proposals: a link or unlink a machine's CLI proposed for the
-- member (bus/link-proposals.ts), decided once on its one-time confirm link.
-- Only the secret's sha256 is kept. A new table: create-if-not-exists adds
-- it; wipe() deletes it.
create table if not exists link_proposals (
  id text primary key,
  org_id text not null,
  token_hash text not null unique,
  action text not null,
  ns_a text not null,
  ns_b text not null,
  machine_id text not null,
  created_at integer not null,
  expires_at integer not null,
  status text not null default 'pending',
  reason text,
  decided_at integer
);
create index if not exists link_proposals_machine on link_proposals(org_id, machine_id, created_at);

-- #3593 must-link: the credentials (grant:<id> or token:<id>, ids only) that
-- have proven a bus link, and a ring of the later proof-less write calls.
-- New tables: create-if-not-exists adds them; wipe() deletes them.
create table if not exists link_creds (
  cred text primary key,
  first_linked_at integer not null,
  last_linked_at integer not null,
  last_ref text,
  -- #3593: the newest link_misses id of this cred when it last linked; a miss
  -- with a higher id is still outstanding (ids order events, not clocks).
  linked_after_miss integer not null default 0
);
create table if not exists link_misses (
  id integer primary key autoincrement,
  at integer not null,
  cred text not null,
  why text not null
);

-- #1346 reach grants: what the member allowed a role to reach. One row per
-- role (role_ns, lname) and target namespace; the holder is read from roles,
-- so a vacant role gives no reach and a new holder inherits it. mode is
-- 'reach' only for now (a later 'listed' needs no alter table). Deleted with
-- its role (bus/roles.ts). A new table: create-if-not-exists adds it; wipe()
-- deletes it.
create table if not exists reach_grants (
  id text primary key,
  org_id text not null,
  role_ns text not null,
  role_name text not null,
  lname text not null,
  mode text not null default 'reach' check (mode = 'reach'),
  target_ns text not null,
  created_at integer not null,
  granted_by text not null default 'member',
  machine_id text,
  unique (org_id, role_ns, lname, mode, target_ns)
);
create index if not exists reach_grants_target on reach_grants(org_id, mode, target_ns);
create index if not exists reach_grants_role on reach_grants(org_id, role_ns, lname);

-- #1346 reach proposals: a reach a machine's agent proposed for the role it
-- holds (bus/reach-proposals.ts), decided once on its one-time confirm link.
-- Only the secret's sha256 is kept. The role and its holder are bound as
-- the member saw them (names then: a rename or a re-point since refuses the
-- confirm as changed). namespaces: a JSON array. A new table:
-- create-if-not-exists adds it; wipe() deletes it.
create table if not exists reach_proposals (
  id text primary key,
  org_id text not null,
  token_hash text not null unique,
  role_id text not null,
  role_ns text not null,
  role_name text not null,
  agent_id text not null,
  agent_name text not null,
  namespaces text not null,
  machine_id text not null,
  created_at integer not null,
  expires_at integer not null,
  status text not null default 'pending',
  reason text,
  decided_at integer
);
create index if not exists reach_proposals_machine on reach_proposals(org_id, machine_id, created_at);

create table if not exists meta (
  org_id text not null,
  key text not null,
  value text not null,
  primary key (org_id, key)
);

-- #1317: server notices waiting for their address (a notBefore not reached,
-- or a machine offline). One row per (address, coalesce key); a newer notice
-- replaces it. Written only by BusHub.deliverNotice; no frame reaches it.
-- parked: 1 = due, but the machine had no live socket (sent on its agent_up);
-- 2 = due, held for a live daemon too old to read it (own caps, #1828).
create table if not exists notices (
  to_ns text not null,
  to_lname text not null,
  ckey text not null,
  id text not null,
  text text not null,
  not_before integer not null,
  expires_at integer not null,
  parked integer not null default 0,
  ack text,
  -- #1752: notices this one replaced while waiting, the artifact and (single-line) title the
  -- "n more comments" line names, and the targets of the replaced ones (JSON array, bounded).
  fold_n integer not null default 0,
  fold_ref text,
  fold_acks text,
  -- #2238: the agent identity the notice is addressed to (null: by name only).
  to_identity text,
  -- #2768: the notice's structured fields (JSON, bounded; null: none).
  meta text,
  -- #5062: internal delivery source for rechecking a held decision.
  ask_route text,
  primary key (to_ns, to_lname, ckey)
);
create index if not exists notices_due on notices(parked, not_before);
create index if not exists notices_expiry on notices(expires_at);
create index if not exists notices_name on notices(to_lname);

-- #1752: notices sent to a notice_ack socket, waiting for its ack or refuse.
-- ack is the JSON the hub reports back to the comment target. Bounded and
-- expiring; written and read only by BusHub.
create table if not exists notice_acks (
  msg_id text primary key,
  machine_id text not null,
  ack text not null,
  expires_at integer not null,
  -- #3514: original notice row as JSON so an unacked send into a half-open
  -- socket can be parked back in notices and replayed when the agent reconnects.
  replay text
);
create index if not exists notice_acks_expiry on notice_acks(expires_at);
create index if not exists notice_acks_machine on notice_acks(machine_id);

-- #2211: the targets withdrawHeld withdrew, kept about an hour so a retried
-- call (a lost reply) returns them again. agent is 'i:<identity>' or
-- 'n:<namespace> NUL <lowercased name>', as the call named it. whole = 1 for a
-- thread-wide row (asker, thread_reply), returned whatever commentIds lists.
-- New table: create-if-not-exists adds it on an existing hub's next wake.
-- Written and read only by BusHub.withdrawHeld; swept by the alarm.
create table if not exists notice_withdrawals (
  agent text not null,
  artifact_id text not null,
  thread_id text not null,
  comment_id text not null,
  kind text not null,
  key text not null,
  whole integer not null default 0,
  at integer not null,
  primary key (agent, artifact_id, thread_id, comment_id, kind, key)
);
create index if not exists notice_withdrawals_at on notice_withdrawals(at);
`;

const HUB_SCHEMA_B7_INDEXES = `
-- Flush: a recipient's pending mail, oldest first.
create index if not exists receipts_to_age on receipts(to_agent, state, created_at);
-- Lost bodies: pending receipts whose body was held in memory.
create index if not exists receipts_held on receipts(held_at)
  where state = 'pending' and held_at is not null;
-- Replay: a sender's final receipts it was never told about, oldest first.
create index if not exists receipts_unnotified on receipts(from_agent, created_at)
  where notified_at is null and state != 'pending';
-- Retention of final receipts.
create index if not exists receipts_unnotified_final on receipts(final_at)
  where notified_at is null and state != 'pending';
create index if not exists receipts_notified on receipts(notified_at)
  where notified_at is not null;
`;

/**
 * Add-only migrations for tables created before the column existed, then the
 * indexes on those columns. Idempotent: run on every wake after HUB_SCHEMA.
 * Each statement is a fixed literal, or (AC3) built from a fixed literal list.
 *
 * The backfills run once, only in the step that adds the column:
 * - notified_at (absent on a B6 hub): B6 told senders live and recorded
 *   nothing, so already final rows count as told (no duplicate replay). B6
 *   also left a closed agent's spilled mail pending; it expires now as
 *   recipient_closed with its body dropped (spec: not kept for a reopened
 *   session) and reaches the sender by replay on its next agent_up.
 * - final_at: final rows get coalesce(acked_at, expires_at).
 */
export function migrateHub(sql: SqlStorage, now: number = Date.now()): void {
  // B11: when the agent's current session began (agent_up of a closed or new
  // agent); fetch, flush and ack serve only that session's mail. Backfilled
  // as 0 (the column default): every existing row keeps today's behavior
  // until its next new session.
  const agentCols = new Set(
    sql
      .exec<{ name: string }>("select name from pragma_table_info('agents')")
      .toArray()
      .map((r) => r.name),
  );
  if (!agentCols.has("session_started_at"))
    sql.exec(
      "alter table agents add column session_started_at integer not null default 0",
    );
  // B11 L1: the session boundary as a receipts rowid (max(rowid) at the
  // agent_up that started the session); fetch, flush, ack and the inbox cap
  // take rowid > it. Backfill 0: existing sessions see all their mail.
  // session_started_at (ms) is superseded by it and no longer read.
  if (!agentCols.has("session_start_rowid"))
    sql.exec(
      "alter table agents add column session_start_rowid integer not null default 0",
    );
  // AC3: self-reported status (hub/status.ts): applied, then a coalesced
  // pending update and when it is due. Null on a closed agent.
  for (const [col, type] of [
    ["status", "text"],
    ["status_label", "text"],
    ["status_at", "integer"],
    // #4138: last status frame (refresh) for the `working` TTL.
    ["status_seen_at", "integer"],
    ["status_next", "text"],
    ["status_due", "integer"],
    ["waiting_kind", "text"],
    ["waiting_label", "text"],
    ["waiting_since", "integer"],
    ["waiting_notified_at", "integer"],
    // #4179: harness-driven turn activity.
    ["turn_state", "text"],
    ["turn_at", "integer"],
    ["turn_seen_at", "integer"],
  ] as const)
    if (!agentCols.has(col))
      sql.exec(`alter table agents add column ${col} ${type}`);
  // #3132: when the role's current holder started holding it (set_at also
  // moves on a rename). Backfill: set_at.
  const roleCols = new Set(
    sql
      .exec<{ name: string }>("select name from pragma_table_info('roles')")
      .toArray()
      .map((r) => r.name),
  );
  if (!roleCols.has("held_since")) {
    sql.exec("alter table roles add column held_since integer");
    sql.exec("update roles set held_since = set_at");
  }
  // #3132: who moved a role (member: a browser or API write; holder: the
  // holding session handed it over) and whether its bus.role.moved audit row
  // is written. A move is recorded unaudited and settled once D1 has the row;
  // a failed write keeps the request's credential here and is retried
  // (services/bus.ts auditRoleMoves). Rows from before these columns were
  // audited best effort and count as done.
  const moveCols = new Set(
    sql
      .exec<{ name: string }>(
        "select name from pragma_table_info('role_moves')",
      )
      .toArray()
      .map((r) => r.name),
  );
  if (!moveCols.has("from_machine_label")) {
    sql.exec("alter table role_moves add column from_machine_label text");
    sql.exec(`update role_moves set from_machine_label = (
      select m.label from agents a join machines m on m.id = a.machine_id
      where a.id = role_moves.from_agent_id)`);
  }
  for (const [col, type] of [
    ["personal_route", "text"],
    ["route_retired_at", "integer"],
    ["retired_from_name", "integer not null default 0"],
    ["moved_by", "text not null default 'member'"],
    ["audited", "integer not null default 1"],
    ["cred_kind", "text"],
    ["cred_id", "text"],
  ] as const)
    if (!moveCols.has(col))
      sql.exec(`alter table role_moves add column ${col} ${type}`);
  sql.exec(
    "create index if not exists role_moves_unaudited on role_moves(at) where audited = 0",
  );
  // #1822: the session link. identity_id is opaque and random, minted at the
  // first accepted link_bind; proof_hash is the sha256 of the session's
  // current proof, null unless the session is live and bound.
  for (const col of ["identity_id", "proof_hash"] as const)
    if (!agentCols.has(col))
      sql.exec(`alter table agents add column ${col} text`);
  sql.exec(
    "create index if not exists agents_proof_hash on agents(proof_hash) where proof_hash is not null",
  );
  // #1984: a live session holds several proofs (the last few binds), one row
  // each. A proof names one session (hash is the key). They end with the
  // session: the triggers drop them when the row goes, or closes (live = 0)
  // with no away_since (a revoke). #2110: a close into away (away_since set)
  // keeps them for PROOF_AWAY_GRACE_MS (hub.ts agentByProof); the hub drops
  // them itself on a close for good (agent_down, revoke, sign-out, takeover,
  // the offline reap) and sweeps the rest once the grace has passed.
  sql.exec(
    "create table if not exists agent_proofs (hash text primary key, agent_id text not null, seq integer not null)",
  );
  sql.exec(
    "create index if not exists agent_proofs_agent on agent_proofs(agent_id, seq)",
  );
  sql.exec(
    "create trigger if not exists agent_proofs_gone after delete on agents begin delete from agent_proofs where agent_id = old.id; end",
  );
  // Rows bound before this table: their one proof carries over.
  sql.exec(
    "insert or ignore into agent_proofs (hash, agent_id, seq) select proof_hash, id, 0 from agents where proof_hash is not null and live = 1",
  );
  // #2793 S3b: GUESTS, a session homed on another instance that used this
  // one's tools. A table of their own, never `agents`: a guest has no
  // namespace, address, folder, global flag or role, is on no roster, no
  // presence and no @ picker, and no name resolves to it. It holds a proof only
  // (agent_proofs.agent_id may be a guest id) so a call it makes is attributed
  // to it, and it is reachable only by the three structured guest deliveries.
  sql.exec(
    "create table if not exists guests (id text primary key, machine_id text not null, native_ref text not null, name text not null, kind text not null, identity_id text, updated_at integer not null, unique(machine_id, native_ref))",
  );
  sql.exec(
    "create index if not exists guests_identity on guests(identity_id) where identity_id is not null",
  );
  sql.exec(
    "create trigger if not exists guest_proofs_gone after delete on guests begin delete from agent_proofs where agent_id = old.id; end",
  );
  sql.exec(
    "create index if not exists agents_status_due on agents(status_due) where status_due is not null",
  );
  // B11 H1: the recipient on every stored body, so close and revoke cleanup
  // walk only rows that hold a body (mail_to), never the delivered history.
  const mailCols = new Set(
    sql
      .exec<{ name: string }>("select name from pragma_table_info('mail')")
      .toArray()
      .map((r) => r.name),
  );
  if (!mailCols.has("to_agent")) {
    sql.exec("alter table mail add column to_agent text");
    sql.exec(
      "update mail set to_agent = (select r.to_agent from receipts r where r.id = mail.id)",
    );
  }
  sql.exec("create index if not exists mail_to on mail(to_agent)");
  const cols = new Set(
    sql
      .exec<{ name: string }>("select name from pragma_table_info('receipts')")
      .toArray()
      .map((r) => r.name),
  );
  const fromB6 = !cols.has("notified_at");
  if (fromB6) {
    sql.exec("alter table receipts add column notified_at integer");
    sql.exec(
      "update receipts set notified_at = coalesce(acked_at, created_at) where state != 'pending'",
    );
  }
  if (!cols.has("held_at"))
    sql.exec("alter table receipts add column held_at integer");
  if (!cols.has("final_at")) {
    sql.exec("alter table receipts add column final_at integer");
    sql.exec(
      "update receipts set final_at = coalesce(acked_at, expires_at) where state != 'pending'",
    );
  }
  // #3539: optional sender-chosen key for superseding stale pending mail.
  if (!cols.has("replace_key"))
    sql.exec("alter table receipts add column replace_key text");
  sql.exec(
    "create index if not exists receipts_replace_key on receipts(org_id, from_agent, to_agent, replace_key) where state = 'pending' and replace_key is not null",
  );
  if (fromB6) {
    sql.exec(
      `delete from mail where id in (select r.id from receipts r join agents a on a.id = r.to_agent
         where r.state = 'pending' and a.live = 0)`,
    );
    sql.exec(
      `update receipts set state = 'expired', reason = 'recipient_closed', final_at = ?
         where state = 'pending' and to_agent in (select id from agents where live = 0)`,
      now,
    );
  }
  // #1752: a waiting notice keeps the target JSON it was sent with.
  const noticeCols = new Set(
    sql
      .exec<{ name: string }>("select name from pragma_table_info('notices')")
      .toArray()
      .map((r) => r.name),
  );
  if (!noticeCols.has("ack"))
    sql.exec("alter table notices add column ack text");
  // #2062: each column is guarded on its own, so a half-applied migrate heals.
  if (!noticeCols.has("fold_n"))
    sql.exec(
      "alter table notices add column fold_n integer not null default 0",
    );
  if (!noticeCols.has("fold_ref"))
    sql.exec("alter table notices add column fold_ref text");
  if (!noticeCols.has("fold_acks"))
    sql.exec("alter table notices add column fold_acks text");
  if (!noticeCols.has("to_identity"))
    sql.exec("alter table notices add column to_identity text");
  if (!noticeCols.has("meta"))
    sql.exec("alter table notices add column meta text");
  if (!noticeCols.has("ask_route"))
    sql.exec("alter table notices add column ask_route text");
  sql.exec(HUB_SCHEMA_B7_INDEXES);
  // open-bus #422: when the machine's last daemon socket went (epoch ms);
  // null while it is connected, or not yet seen offline. The alarm closes the
  // live agents of a machine offline past OFFLINE_REAP_MS. No backfill here:
  // a machine already offline starts counting at the hub's next wake.
  const machineCols = new Set(
    sql
      .exec<{ name: string }>("select name from pragma_table_info('machines')")
      .toArray()
      .map((r) => r.name),
  );
  if (!machineCols.has("disconnected_at"))
    sql.exec("alter table machines add column disconnected_at integer");
  // #1295: when the agent's session closed into `away` (epoch ms; a reaped
  // agent uses its machine's disconnected_at), null while open or after a
  // revoke. Its pending mail expires at away_since + AWAY_RETAIN_MS at
  // the latest (#4280, capAwayRetention). Add-only.
  if (!agentCols.has("takeover_role_id")) {
    sql.exec("alter table agents add column takeover_role_id text");
    sql.exec("alter table agents add column takeover_route text");
    // Existing accepted proposals still identify both the role and its recipient.
    sql.exec(`update agents set (takeover_role_id, takeover_route) = (
      select p.role_id, p.agent_name from role_proposals p join roles r on r.id = p.role_id
      where p.org_id = agents.org_id and p.agent_id = agents.id and r.agent_id = agents.id
        and p.action = 'repoint' and p.status = 'applied' and p.agent_name = agents.name
        and lower(p.prior_holder_name) = p.lname
        and substr(lower(p.agent_name), 1, length(p.lname) + 1) = p.lname || '-'
        and cast(substr(p.agent_name, length(p.lname) + 2) as integer) >= 2
        and cast(cast(substr(p.agent_name, length(p.lname) + 2) as integer) as text) = substr(p.agent_name, length(p.lname) + 2)
      order by p.decided_at desc limit 1)`);
  }
  if (!agentCols.has("away_since"))
    sql.exec("alter table agents add column away_since integer");
  // #2311: 1 once the name was set by a `rename` of kind chosen (a user or a
  // session's own title), never a harness default; such an agent is never
  // expired or hidden as unnamed. Add-only.
  if (!agentCols.has("name_chosen"))
    sql.exec(
      "alter table agents add column name_chosen integer not null default 0",
    );
  // #3389: lowercase pre-role harness title superseded when a role was
  // assigned to the session, so reconnects carrying the old title keep the role.
  if (!agentCols.has("superseded_name"))
    sql.exec("alter table agents add column superseded_name text");
  // The role a hub release took off this session. Old daemons may replay it on join.
  if (!agentCols.has("released_name"))
    sql.exec("alter table agents add column released_name text");
  // Last title announced by this ref on the current machine socket.
  if (!agentCols.has("last_join_name"))
    sql.exec("alter table agents add column last_join_name text");
  // #2110 (after away_since exists): the first trigger dropped proofs on every live = 0; replaced on
  // existing hubs (drop if exists is a no-op once it has gone).
  sql.exec("drop trigger if exists agent_proofs_close");
  sql.exec(
    "create trigger if not exists agent_proofs_close_unaway after update of live on agents when new.live = 0 and new.away_since is null begin delete from agent_proofs where agent_id = new.id; end",
  );
  // #3393: direct lookup of live sessions by harness-set native_ref (agy, Codex, OpenCode).
  sql.exec(
    "create index if not exists agents_live_native_ref on agents(org_id, kind, native_ref) where live = 1",
  );
  // B14: send_keys.final (1 once the key's receipt left pending), set
  // wherever a receipt is finalized (settle, #expire). Backfilled from
  // receipts in the step that adds it (a missing receipt counts as final).
  const keyCols = new Set(
    sql
      .exec<{ name: string }>("select name from pragma_table_info('send_keys')")
      .toArray()
      .map((r) => r.name),
  );
  if (!keyCols.has("final")) {
    sql.exec(
      "alter table send_keys add column final integer not null default 0",
    );
    sql.exec(
      `update send_keys set final = 1 where not exists
         (select 1 from receipts r where r.id = send_keys.msg_id and r.state = 'pending')`,
    );
  }
  // #1296: send_keys.via_role is 1 when the send resolved through a role
  // address, so a resend repeats the role hit's to_name only to a socket
  // with BUS_CAPS.roles. Backfilled 0: no key predates roles.
  if (!keyCols.has("via_role"))
    sql.exec(
      "alter table send_keys add column via_role integer not null default 0",
    );
  sql.exec(HUB_SCHEMA_B14_INDEXES);
  sql.exec(HUB_SCHEMA_PURGE_INDEXES);
  // #1403: role_proposals.credential is the PAT or OAuth grant that proposed
  // (`t:<id>` or `g:<id>`, services/agent-usage.ts viaKey); revoking it
  // expires the proposal. Add-only: rows from before have null (no credential
  // recorded) and are never touched by a revoke.
  const proposalCols = new Set(
    sql
      .exec<{ name: string }>(
        "select name from pragma_table_info('role_proposals')",
      )
      .toArray()
      .map((r) => r.name),
  );
  if (!proposalCols.has("credential"))
    sql.exec("alter table role_proposals add column credential text");
  // #3933: the role the new holder already holds, which becomes vacant on
  // confirm (shown in the confirm copy). Add-only: older proposals have null.
  if (!proposalCols.has("freed_role"))
    sql.exec("alter table role_proposals add column freed_role text");
  // #1346: who a reach grant came from (member: a direct add; request: a
  // confirmed agent proposal) and the proposing machine. Add-only: grants
  // from before are the member's own adds.
  const reachCols = new Set(
    sql
      .exec<{ name: string }>(
        "select name from pragma_table_info('reach_grants')",
      )
      .toArray()
      .map((r) => r.name),
  );
  if (!reachCols.has("granted_by"))
    sql.exec(
      "alter table reach_grants add column granted_by text not null default 'member'",
    );
  if (!reachCols.has("machine_id"))
    sql.exec("alter table reach_grants add column machine_id text");
  // OpenBus #451: the scope a former name was left in. Backfilled from its
  // agent: before #451 a move or close dropped the rows, so every row is in
  // its agent's current scope.
  const formerCols = new Set(
    sql
      .exec<{ name: string }>(
        "select name from pragma_table_info('former_names')",
      )
      .toArray()
      .map((r) => r.name),
  );
  if (!formerCols.has("namespace") || !formerCols.has("global")) {
    if (!formerCols.has("namespace"))
      sql.exec(
        "alter table former_names add column namespace text not null default ''",
      );
    if (!formerCols.has("global"))
      sql.exec(
        "alter table former_names add column global integer not null default 0",
      );
    sql.exec(
      `update former_names set
         namespace = coalesce((select a.namespace from agents a where a.id = former_names.agent_id), ''),
         global = coalesce((select a.global from agents a where a.id = former_names.agent_id), 0)`,
    );
  }
  // #3389: one identity per session (additive-only migration). Track
  // auto-claimed name-roles (#3252) and index role holders; existing hubs keep
  // their rows, follows, reach and away state intact, and sync lazily on the
  // next assign or reconnect. Pre-#3389 roles stay auto_name = 0 because a
  // role matching its holder's name has ambiguous provenance (it may have been
  // created directly in Roles with no moves, proposals, or reach) and must
  // never be silently folded or deleted.
  if (!roleCols.has("auto_name")) {
    sql.exec(
      "alter table roles add column auto_name integer not null default 0",
    );
  }
  if (!agentCols.has("session_name")) {
    sql.exec("alter table agents add column session_name text");
    // A former-name reservation can still supply the original casing on upgrade.
    sql.exec(`update agents set session_name = case
      when takeover_route = name then null
      when exists (select 1 from roles where org_id = agents.org_id and auto_name = 0 and lname = lower(agents.name) and agent_id = agents.id)
      then coalesce(
        case when lower(last_join_name) = superseded_name then last_join_name end,
        (select f.name from former_names f where f.agent_id = agents.id and f.lname = agents.superseded_name limit 1),
        superseded_name)
      else name end`);
  }
  // #3933: who last held a role before it became vacant, and when, so a
  // vacant role shows "last held by X" and mentions/asks to it are kept for
  // its next holder. Add-only; putRole fills these on a later vacate, and a
  // role that is still held keeps them null.
  for (const col of ["last_holder_id", "last_holder_name"] as const)
    if (!roleCols.has(col))
      sql.exec(`alter table roles add column ${col} text`);
  if (!roleCols.has("freed_at"))
    sql.exec("alter table roles add column freed_at integer");
  sql.exec(
    "create index if not exists roles_agent on roles(org_id, agent_id) where agent_id is not null",
  );
  // #3514: keep notice payload on notice_acks until acked so a notice sent
  // into a half-open socket can be re-parked and replayed on reconnect.
  const noticeAckCols = new Set(
    sql
      .exec<{ name: string }>(
        "select name from pragma_table_info('notice_acks')",
      )
      .toArray()
      .map((r) => r.name),
  );
  if (!noticeAckCols.has("replay")) {
    sql.exec("alter table notice_acks add column replay text");
  }
  sql.exec(
    "create index if not exists notice_acks_machine on notice_acks(machine_id)",
  );
  // #3933: the one-time list of roles cleared because they were silently
  // auto-created from a session's chosen name. Kept so PR 2's Agents > Roles
  // view can show "Cleared N roles that came from session names" and offer a
  // per-role Restore and a dismiss/acknowledge. New table only.
  sql.exec(
    `create table if not exists cleared_roles (
       id text primary key,
       org_id text not null,
       namespace text not null,
       name text not null,
       lname text not null,
       holder_id text,
       holder_name text,
       cleared_at integer not null,
       restored_at integer,
       dismissed_at integer
     )`,
  );
  sql.exec(
    "create index if not exists cleared_roles_org on cleared_roles(org_id, cleared_at)",
  );
  // One-time, idempotent: clear every silently auto-created name-role
  // (auto_name = 1) while keeping its session's name, recording each so it
  // can be restored. Explicitly created/confirmed roles (auto_name = 0) stay.
  const autoClearDone =
    sql
      .exec<{ x: number }>(
        "select 1 as x from meta where org_id = ? and key = 'role_auto_clear_done'",
        OWNER_ORG_ID,
      )
      .toArray().length > 0;
  if (!autoClearDone) {
    const autoCount =
      sql
        .exec<{ n: number }>(
          "select count(*) as n from roles where org_id = ? and auto_name = 1",
          OWNER_ORG_ID,
        )
        .one()?.n ?? 0;
    if (autoCount > 0) {
      sql.exec(
        `insert into cleared_roles (id, org_id, namespace, name, lname, holder_id, holder_name, cleared_at)
         select r.id, r.org_id, r.namespace, r.name, r.lname, r.agent_id,
                coalesce((select a.name from agents a where a.id = r.agent_id), r.name), ?
           from roles r where r.org_id = ? and r.auto_name = 1`,
        now,
        OWNER_ORG_ID,
      );
      sql.exec(
        `delete from role_follows where role_id in
           (select id from roles where org_id = ? and auto_name = 1)`,
        OWNER_ORG_ID,
      );
      sql.exec(
        `delete from reach_grants where org_id = ? and (role_ns, lname) in
           (select namespace, lname from roles where org_id = ? and auto_name = 1)`,
        OWNER_ORG_ID,
        OWNER_ORG_ID,
      );
      // Pending proposals for the cleared roles are left to the normal
      // closeStalePendingProposals sweep (they name a role that is gone).
      sql.exec(
        "delete from roles where org_id = ? and auto_name = 1",
        OWNER_ORG_ID,
      );
      sql.exec(
        "insert into meta (org_id, key, value) values (?, 'role_auto_clear_done', '1')",
        OWNER_ORG_ID,
      );
    }
  }
  capAwayRetention(sql, now);
}

/**
 * #4280: an away reservation and its pending mail now last AWAY_RETAIN_MS
 * (1 h) from away_since, down from MAILBOX_RETAIN_MS (7 d). Rows written
 * under the old rule are cut to the new end on the wake that deploys this:
 * every away agent gone for over an hour then stops reserving its name at
 * once (every reader checks expires_at > now), and #armOnWake arms the
 * alarm, whose sweeps purge the rows and expire the mail, each sender told.
 *
 * One time: a meta marker (AWAY_RETAIN_DONE), written after the three
 * updates in the same wake once the hub holds any agent or name, so later
 * wakes skip the scan of live agents' pending mail, and every unexpired row
 * is checked (an agent gone 6 d 23 h has an old end within the hour, too). Rerunning it is harmless: each
 * update only lowers an end to away_since + 1 h. An away row whose agent
 * has no away_since (reopened, or purged) ends 1 h after its old base.
 */
const AWAY_RETAIN_DONE = "away_retain_1h_done";
function capAwayRetention(sql: SqlStorage, now: number): void {
  if (
    sql
      .exec<{ x: number }>(
        "select 1 as x from meta where org_id = ? and key = ?",
        OWNER_ORG_ID,
        AWAY_RETAIN_DONE,
      )
      .toArray().length > 0
  )
    return;
  const since = (col: string) =>
    `(select a.away_since from agents a where a.id = ${col} and a.live = 0)`;
  sql.exec(
    `update former_names set expires_at = coalesce(${since("former_names.agent_id")} + ?1, expires_at - ?2 + ?1)
      where kind = 'away' and expires_at > ?3
        and expires_at > coalesce(${since("former_names.agent_id")} + ?1, expires_at - ?2 + ?1)`,
    AWAY_RETAIN_MS,
    MAILBOX_RETAIN_MS,
    now,
  );
  sql.exec(
    `update receipts set expires_at = ${since("receipts.to_agent")} + ?1
      where state = 'pending' and expires_at > ?2
        and expires_at > ${since("receipts.to_agent")} + ?1`,
    AWAY_RETAIN_MS,
    now,
  );
  sql.exec(
    `update mail set expires_at = ${since("mail.to_agent")} + ?1
      where expires_at > ?2 and expires_at > ${since("mail.to_agent")} + ?1`,
    AWAY_RETAIN_MS,
    now,
  );
  // An empty hub (new, or just erased) has nothing to cut and stays empty;
  // the scan runs again, on empty tables, until it holds anything.
  if (
    sql
      .exec("select 1 from agents union all select 1 from former_names limit 1")
      .toArray().length > 0
  )
    sql.exec(
      "insert or ignore into meta (org_id, key, value) values (?, ?, '1')",
      OWNER_ORG_ID,
      AWAY_RETAIN_DONE,
    );
}

/**
 * Final review M1: closed agents are purged once idle. agents_closed drives
 * the alarm's purge (oldest closed first, hub-wide); agents_machine_closed
 * the per-machine cap's inline purge (that machine's oldest closed first).
 * receipts_from_pending answers "does this agent still have a send in
 * flight" without walking its sent history.
 */
const HUB_SCHEMA_PURGE_INDEXES = `
create index if not exists agents_closed on agents(updated_at) where live = 0;
create index if not exists agents_machine_closed
  on agents(machine_id, updated_at) where live = 0;
create index if not exists receipts_from_pending on receipts(from_agent)
  where state = 'pending';
`;

const HUB_SCHEMA_B14_INDEXES = `
-- Finalizing a receipt marks its key.
create index if not exists send_keys_msg on send_keys(msg_id);
-- The caps' eviction: the oldest final key, hub-wide and per agent.
create index if not exists send_keys_final on send_keys(created_at) where final = 1;
create index if not exists send_keys_agent_final
  on send_keys(from_agent, created_at) where final = 1;
`;
