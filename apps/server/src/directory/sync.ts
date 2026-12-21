import {
  type DirectoryBinding,
  type DirectoryMode,
  DirectoryModeSchema,
  HELD_SNOOZE_MS,
  type HeldSnoozeEnd,
  type HeldSweep,
  type LiftPaused,
  type LiftPausedReason,
  type SyncStatus,
} from "@oa/shared";
import {
  brokerTransportKind,
  withoutBrokerProps,
} from "../auth/broker-transport.js";
import { billingOn } from "../billing/plan.js";
import { stmt } from "../db/stmt.js";
import type { DirectoryAlert } from "../email/templates.js";
import type { Env } from "../env.js";
import { logError, logInfo, logWarn } from "../log.js";
import { revokeFanoutCap, revokeUsersLive } from "../runtime/revoke.js";
import { type AuditActor, audit } from "../services/audit.js";
import {
  RELEASE_RESTRICTED_CREDITS,
  REVOKE_RESTRICTED_WATCHES,
  setUserStatus,
} from "../services/members.js";
import { RESTRICTED_SYNC_CASE } from "../services/restriction.js";
import { directoryMode } from "../services/spaces.js";
import { testHold as testHoldImpl } from "../test-hooks/held.js";
import { alertOwners } from "./alert.js";
import { applyGroupDiff, applyUsers } from "./apply.js";
import { bindPage, retireTenant } from "./binding.js";
import { directoryClient } from "./client.js";
import { directoryStatus } from "./connect.js";
import {
  activities,
  GoogleApiError,
  type GoogleUser,
  getGroup,
  getUser,
  listMembers,
  listUsers,
} from "./google.js";
import {
  ALERT_AFTER_MS,
  clearHealth,
  HEALTH_CAS,
  type Health,
  HK,
  heldAt,
  markStale,
  putHealth,
  readHealth,
  readHealthRaw,
} from "./health.js";
import {
  liveSub,
  putInitial,
  readBinding,
  readInitial,
  readRetire,
} from "./store.js";
import { markThaw, type PendingRevokes, thawFrozenEdits } from "./thaw.js";
import { type DirectoryClient, TransportError } from "./transport.js";

// `false` in release builds (build-flags.d.ts): no reference to test-hooks/.
const testHoldFn =
  typeof __OA_TEST_HOOKS_ALLOWED__ !== "undefined" &&
  __OA_TEST_HOOKS_ALLOWED__ === true &&
  testHoldImpl;

// The DirectorySync engine (P3 T13). One DO per install runs it on its alarm;
// everything here takes the env and the DO's SQLite explicitly, so tests can
// drive it with any env and clock.
//
// - Two lanes, each a queue of steps persisted in the DO:
//   - fast (every 2 min): Reports admin and groups events since the cursor
//     (10 min overlap). User events re-read that user by address through
//     users.get and apply by Google id (suspensions at once; DELETE_USER
//     queues the deleted listing). Group events mark the group and its
//     ancestors dirty; the dirty mapped or restricted groups are re-read.
//   - rec (hourly, and on mapping, manual and signin kicks): the active,
//     suspended and deleted listings, then every mapped or restricted group
//     with its descendants.
//   The fast lane runs whenever it is due, even while a reconcile is paging
//   or stuck, so suspensions keep applying.
// - One Google page per alarm; while a lane has steps the alarm re-arms at
//   once, and an alarm is always set again (finally). A step's progress (its
//   page cursor, the members it saw) is committed in one DO transaction only
//   after its D1 work succeeded, so a failure retries the same page and a
//   partial read never removes anyone. A group's removals are computed only
//   after its last page (the members seen, in the DO's `seen` table, against
//   directory_members), and `seen` is cleared only after the sweep's writes.
// - Holds: a sweep removing over 50% of a group of 5+ (unless groups.get
//   reads directMembersCount 0), a 404 group without DELETE_GROUP, and every
//   sweep while the active listing read 0 users. A group answering another
//   4xx removes nobody that run. Suspensions and deletions are never held.
//   The owner's confirm re-reads the group and then applies its removals
//   once, so anyone re-added since the hold stays.
// - Snoozes (#412): the owner may snooze a sweep hold for HELD_SNOOZE_MS.
//   Visibility only: the hold stops counting in the Settings dot and shows
//   as snoozed, and its removals stay held exactly as before. Every whole
//   read of the group compares its hold's hash (held.hash: the reason and
//   the member list) with the snooze's: a change ends the snooze at once and the sweep is judged
//   afresh; so does `until` passing (each alarm), applying the hold, the
//   owner's cancel, or the hold ending. A reset (disconnect) drops them all.
// - Customer check on every run: the grant's own user (users.get) and every
//   listed user must carry the binding's customer id (a missing one counts
//   as a mismatch), else customer_mismatch (audited, owners emailed, retried
//   hourly).
// - Frozen (Team): user listings and user events continue; group sync stops.
// - Health is written to D1 only on change (lastSuccessAt at most hourly).

export const FAST_MS = 2 * 60_000;
export const RECONCILE_MS = 3600_000;
export const OVERLAP_MS = 10 * 60_000;
/** A signin kick starts a reconcile at most this often. */
export const SIGNIN_MIN_MS = 10 * 60_000;
export const BACKOFF_MIN_MS = 2 * 60_000;
export const BACKOFF_MAX_MS = 30 * 60_000;
/** auth_failed, scope_missing and customer_mismatch retry hourly. */
export const RETRY_HOURLY_MS = 3600_000;
/** users.get calls for user events per alarm; the rest carry over. */
export const USER_EVENTS_PER_PAGE = 100;
/** Google member ids resolved per D1 statement. */
const ID_CHUNK = 200;

/** "confirm" is internal: a held sweep's re-read (DirectorySync.confirmHeld). */
export type KickReason = "cron" | "mapping" | "manual" | "signin" | "confirm";
/** A queued access job (P3 T9: space-wide socket closes, revocation retries). */
export type SyncJob = { kind: string; [k: string]: unknown };

type Lane = "fast" | "rec";
/** Kicks that may run once during a backoff (retryAt). */
const REC_REASONS: readonly KickReason[] = ["mapping", "manual", "signin"];
const LANES: readonly Lane[] = ["fast", "rec"];
/** A confirmed hold applies on a sweep within this long of the click. */
export const CONFIRM_TTL_MS = 24 * 3600_000;
/** Reconciles in a row a group must refuse its listing before it is surfaced. */
export const CONSECUTIVE_REFUSALS = 3;
/** "Sync now" may run during a backoff at most this often. */
export const MANUAL_BYPASS_MS = 10 * 60_000;
/** How long an access token is used after it reached this DO (Google's last 1 h). */
export const TOKEN_TTL_MS = 45 * 60_000;
/**
 * Hosted: a lane due this long with no token handed over (the scheduler's
 * oa:directory-sync feed is down) fails as transport_no_feed, so health,
 * the stale mark and the owner alert work as for any failure.
 */
export const NO_FEED_MS = 15 * 60_000;
/** DO kv: when a due lane first found no token in hand (cleared once one is). */
const NOFEED_KEY = "nofeed.since";
/**
 * DO kv: the directory mode the last caller handed over (services/directory.ts
 * syncModeFor: hosted, the billing tier's; a locked plan is frozen). The alarm
 * follows it rather than the provisioned FEATURES, which this DO would read
 * outside any request.
 */
const MODE_KEY = "mode";
/**
 * DO kv: a plan lock paused user sync too. Set only by a caller whose
 * invocation has the BILLING gate and an actual plan lock (services/directory.ts
 * syncPausedFor); every other call (gateless included) clears it. Never
 * inferred from the mode: "frozen" is main's meaning (user lanes run, group
 * sync stops), whether the tier freezes it (Team) or a lock does.
 */
const PAUSED_KEY = "paused";
/**
 * DO kv: a snooze changed outside an alarm (an RPC). The next alarm rewrites
 * the D1 held list from the snoozed table, healing a health write of its
 * own that raced the RPC's.
 */
const SNOOZE_SYNC_KEY = "snooze.sync";
/** An RPC's compare-and-set tries on health before leaving it to the alarm. */
const SNOOZE_CAS_TRIES = 4;
/** A health row written only while there is none (casHealth's create). */
const HEALTH_INSERT =
  "insert into directory_state (key, value) values (?1, ?2) on conflict (key) do nothing";

/**
 * The directory access token, in memory only: never written to DO storage,
 * never logged, dropped at expiry, on a reset and on a 401. One per DO
 * instance (sync-do.ts), so an evicted DO starts empty.
 *
 * Where it comes from:
 * - handed in (handToken) by an invocation that holds the platform's
 *   DIRECTORY_BROKER capability: the scheduler's oa:directory-sync tick or a
 *   request's kick (services/directory.ts feedSync). The capability itself
 *   never reaches the DO, only the token (or why minting failed).
 * - minted here (self-host): when this install reaches its broker without
 *   props (a binding, or HTTPS off HOSTED) or holds its own Google app
 *   (direct), exactly as before.
 * A hosted alarm never calls the broker: without a token in hand it stops
 * cleanly (the run stays) until the next tick hands one over.
 */
/**
 * Why a handed-over mint failed: a transport stage, or "internal" (anything
 * else, a decrypt failure included), classified as a mint in the alarm was.
 */
export type MintFault = TransportError["stage"] | "internal";

export class TokenBox {
  /** `for`: the binding it was minted for (tokenFor). */
  tok: { token: string; exp: number; for: string } | null = null;
  /** A failed mint (feedSync), raised once by the next alarm as before. */
  fault: { stage: MintFault; for: string } | null = null;
}

/** Which binding a token belongs to: a reset to another one drops it. */
export const tokenFor = (
  b: Pick<DirectoryBinding, "customerId" | "connectedAt">,
) => `${b.customerId}:${b.connectedAt}`;

/**
 * This DO may mint its own access token (self-host): a direct client, or a
 * broker reachable without props (binding, or HTTPS off HOSTED). Only called
 * from the alarm, which runs under withoutBrokerProps, so a hosted install
 * answers false whatever scope reached the DO.
 */
const selfMints = (env: Env, client: DirectoryClient) =>
  client.kind === "direct" || brokerTransportKind(env, "directory") !== null;

const SYNC: AuditActor = { kind: "sync", id: null };
/** Snoozes ended by sync itself (group changed, expired, released). */
const SYSTEM: AuditActor = { kind: "system", id: null };

/** Why a sweep holds (sweep()). */
type HoldWhy = "group_404" | "empty_active_listing" | "over_half";
const HOLD_WHYS: readonly HoldWhy[] = [
  "group_404",
  "empty_active_listing",
  "over_half",
];

/**
 * A hold as a sweep saw it: why it held, and the group's member list (the
 * people it resolved to on this install, the list its removals are computed
 * from). SHA-256 over the reason and the sorted ids. A snooze lasts only
 * while this is unchanged: a new list, or the same list held for another
 * reason (group_404 turning into over_half), ends it.
 */
export async function memberListHash(
  seen: Iterable<string>,
  why: HoldWhy,
): Promise<string> {
  const data = new TextEncoder().encode([why, ...[...seen].sort()].join("\n"));
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

const isoOf = (n: number) => new Date(n).toISOString();

type Walk = {
  kind: "walk";
  target: string;
  stack: { g: string; page: string | null }[];
  visited: string[];
  had: number | null;
  partial: boolean;
  missing: boolean;
  /** The target itself refused its listing (a 4xx other than 401/429/404). */
  refused?: boolean;
  /** When this walk read its first page: rows added after it are kept. */
  startedAt?: number;
};
type Step =
  | { kind: "customer" }
  | { kind: "initial" }
  | {
      kind: "users";
      which: "active" | "suspended" | "deleted";
      page: string | null;
    }
  | { kind: "reports"; app: "admin" | "groups"; page: string | null }
  | { kind: "userkeys" }
  | { kind: "targets"; all: boolean }
  | { kind: "thaw" }
  | Walk
  | { kind: "finish" };

/** Steps that read groups or apply group-derived access: skipped while frozen. */
const GROUP_STEPS = new Set(["targets", "thaw", "walk", "reports:groups"]);
const stepGroup = (s: Step) =>
  s.kind === "reports" ? `reports:${s.app}` : s.kind;

type Run = {
  lane: Lane;
  startedAt: number;
  queue: Step[];
  /** Users in the active listing so far (rec). */
  active: number;
  /** DELETE_GROUP seen this run (group emails). */
  deletedGroups: string[];
  /** Kick reasons this run answers. */
  reasons: KickReason[];
  /** User-event addresses still to re-read (past USER_EVENTS_PER_PAGE). */
  userKeys: string[];
  /**
   * Targets this run read whole, each with when its read began: the finish
   * recompute lowers restricted_sync only once every restricted group is
   * here, and only for users created before the earliest such read.
   */
  read?: [string, number][];
  /** Targets this run did not read whole, with why (the lift pause's reason). */
  blocked?: [string, LiftPausedReason][];
};

/** What a step did: its status, whether it called Google, its commit. */
type Done = {
  status: "done" | "more" | "abort";
  called: boolean;
  /** Replaces the finished step (targets: one walk per group). */
  replace?: Step[];
  /** DO writes committed with the run, in one transaction. */
  tx?: () => void;
};

const SCHEMA = `
create table if not exists kv (k text primary key, v text not null) without rowid;
create table if not exists seen (
  lane text not null, target text not null, uid text not null,
  primary key (lane, target, uid)
) without rowid;
create table if not exists dirty (group_id text primary key) without rowid;
create table if not exists held (
  group_id text primary key, since integer not null,
  -- 'sweep': removals waiting for the owner; 'unreadable': the group
  -- refused its listing CONSECUTIVE_REFUSALS runs in a row (not confirmable).
  kind text not null default 'sweep',
  -- the removals the owner is shown (a confirm applies at most this many)
  would integer not null default 0,
  confirmed_at integer
) without rowid;
create table if not exists refused (
  group_id text primary key, runs integer not null, since integer not null
) without rowid;
-- #412: an owner's snooze of a 'sweep' hold. hash: held.hash when snoozed;
-- ends at until (ms), or sooner (SyncEngine.endSnooze).
create table if not exists snoozed (
  group_id text primary key, hash text not null, until integer not null,
  at integer not null, by text, reason text
) without rowid;
`;

export class SyncError extends Error {
  constructor(
    public state: "backoff" | "auth_failed" | "scope_missing",
    public code: string,
  ) {
    super(`directory sync: ${code}`);
    this.name = "SyncError";
  }
}

/** Maps a transport or Admin SDK failure to the health state it causes. */
export function classify(e: unknown): SyncError {
  if (e instanceof SyncError) return e;
  if (e instanceof TransportError)
    return e.stage === "invalid_grant"
      ? new SyncError("auth_failed", "invalid_grant")
      : new SyncError("backoff", `transport_${e.stage}`);
  if (e instanceof GoogleApiError) {
    if (e.status === 403 && e.reason === "insufficientPermissions")
      return new SyncError("scope_missing", "insufficient_permissions");
    return new SyncError("backoff", `google_http_${e.status}`);
  }
  return new SyncError("backoff", "internal");
}

/** A group-level Admin SDK refusal: that walk removes nobody, the run goes on. */
const groupRefusal = (e: unknown) =>
  e instanceof GoogleApiError &&
  e.status >= 400 &&
  e.status < 500 &&
  e.status !== 401 &&
  e.status !== 429 &&
  e.reason !== "insufficientPermissions";

export const backoffMs = (n: number) =>
  Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.max(0, n - 1));

/** A group's members this run (`seen`) against its stored rows (`cur`). */
export function memberDiff(
  seen: ReadonlySet<string>,
  cur: ReadonlySet<string>,
): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  for (const u of seen) if (!cur.has(u)) added.push(u);
  for (const u of cur) if (!seen.has(u)) removed.push(u);
  return { added, removed };
}

const chunks = <T>(xs: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

// D1 statements.
const RESTRICTED_IDS = "select group_id from restricted_groups";
const TARGETS = `select group_id from group_mappings
  union select group_id from org_group_mappings
  union select group_id from restricted_groups`;
/**
 * Rows of groups that are no longer targets (an unmapping the route's own
 * DROP_UNTARGETED missed, a space deleted with its mappings): nothing reads
 * them for access, and a later mapping must not start from them.
 */
const PRUNE_UNTARGETED = `delete from directory_members
  where group_id not in (${TARGETS})`;
const GROUP_IDS_BY_EMAIL = `select group_id from directory_groups
  where email in (select value from json_each(?1))`;
/**
 * The dirty groups and every ancestor (parent_ids), intersected with the
 * targets: one row per (dirty mark, target it reaches).
 */
const DIRTY_TARGETS = `with recursive up(origin, g) as (
    select value, value from json_each(?1)
    union
    select up.origin, p.value from up join directory_groups dg on dg.group_id = up.g,
      json_each(dg.parent_ids) p
  )
  select distinct origin, g as group_id from up where g in (${TARGETS})`;
const UIDS_FOR_SUBJECTS = `select subject, user_id from identities
  where provider = 'google' and directory_bound = 1
    and subject in (select value from json_each(?1))`;
/** gen holds when the row was added (ms; 0 before T13): see sweep(). */
const MEMBERS_OF =
  "select user_id, gen from directory_members where group_id = ?1";
const COUNT_OF =
  "select count(*) as n from directory_members where group_id = ?1";
const GROUP_ROW = "select email from directory_groups where group_id = ?1";
/** A nested group's row and its parent link; written only when it changes. */
const UPSERT_CHILD = `insert into directory_groups (group_id, email, parent_ids)
  values (?1, ?2, json_array(?3))
  on conflict (group_id) do update set
    email = excluded.email,
    parent_ids = case
      when exists (select 1 from json_each(directory_groups.parent_ids) where value = ?3)
      then directory_groups.parent_ids
      else json_insert(directory_groups.parent_ids, '$[#]', ?3) end
  where directory_groups.email <> excluded.email
    or not exists (select 1 from json_each(directory_groups.parent_ids) where value = ?3)`;
/** A page of active synced users after ?1, by id (T18's customer_mismatch socket close). */
const SYNCED_PAGE = `select u.id from identities i join users u on u.id = i.user_id
  where i.provider = 'google' and i.directory_bound = 1 and u.status = 'active'
    and u.id > ?1
    and (select value from directory_state where key = 'sync.state') = 'customer_mismatch'
  order by u.id limit ?2`;
/**
 * RESTRICTED_ALL lifts only users created this long before the earliest
 * restricted-group read: users.created_at is stamped by whichever isolate
 * wrote the row, so a hire stamped a little before the read began by a
 * slower clock still isn't lifted from rows that predate them.
 */
export const CREATED_SKEW_MS = 5 * 60_000;
/** DO kv: the last user id whose sockets the customer_mismatch close signalled. */
const CLOSE_KEY = "mismatch.close";
/**
 * restricted_sync recomputed for every user after a reconcile read the
 * groups (P2.5 #5): derived state follows directory_members and
 * restricted_groups, whoever the diffs touched, so a new hire created
 * restricted (fail closed, binding.ts CREATE_USERS) and in no restricted
 * group is lifted. Raising always applies. Lowering (a lift) applies only
 * when this run read every restricted group whole (?1: [group, began]
 * pairs; a group restricted after the run planned, or one read partially,
 * refused or held, blocks every lift), and only to users created before the
 * earliest of those reads (a hire created since, by the fast lane or
 * sign-in, may be in a group whose rows predate them), less ?3
 * (CREATED_SKEW_MS). ?2: the bound when no
 * restricted group exists. Returns the users whose flag changed.
 */
const RESTRICTED_ALL = `update users set restricted_sync = ${RESTRICTED_SYNC_CASE}
  where restricted_sync <> ${RESTRICTED_SYNC_CASE}
    and (${RESTRICTED_SYNC_CASE} = 1 or (
      not exists (select 1 from restricted_groups rg where rg.group_id not in
        (select json_extract(j.value, '$[0]') from json_each(?1) j))
      and users.created_at < coalesce((select min(json_extract(j.value, '$[1]'))
        from json_each(?1) j join restricted_groups rg
          on rg.group_id = json_extract(j.value, '$[0]')) - ?3, ?2)))
  returning id, restricted_sync as r`;

/** A reset() landed since this alarm started: it writes nothing more. */
class StaleSignal extends Error {
  constructor() {
    super("directory sync: stale epoch");
  }
}

class MismatchSignal extends Error {
  constructor(public actual: string) {
    super("directory sync: customer_mismatch");
  }
}

/** Informational (T18): sync has not succeeded for STALE_MS. Nothing is revoked. */
const staleAudit = (env: Env, h: Health) =>
  audit(env, "directory.stale", { type: "directory", id: "google" }, SYNC, {
    detail: {
      lastSuccessAt: h.lastSuccessAt,
      staleAt: h.staleAt,
      state: h.state,
    },
  });

export class SyncEngine {
  private sql: SqlStorage;

  constructor(
    private env: Env,
    private storage: DurableObjectStorage,
    private ctx?: Pick<ExecutionContext, "waitUntil">,
    private box: TokenBox = new TokenBox(),
  ) {
    this.sql = storage.sql;
    this.sql.exec(SCHEMA);
    // Additive (#412): the member-list hash of the sweep that held.
    if (
      !this.sql
        .exec("select 1 from pragma_table_info('held') where name = 'hash'")
        .toArray().length
    )
      this.sql.exec("alter table held add column hash text");
  }

  // ------------------------------------------------------------ kv

  private get<T>(k: string): T | null {
    const r = this.sql.exec("select v from kv where k = ?", k).toArray()[0];
    if (!r) return null;
    try {
      return JSON.parse(String(r.v)) as T;
    } catch {
      return null;
    }
  }

  private put(k: string, v: unknown) {
    this.sql.exec(
      "insert into kv (k, v) values (?, ?) on conflict (k) do update set v = excluded.v",
      k,
      JSON.stringify(v),
    );
  }

  private del(k: string) {
    this.sql.exec("delete from kv where k = ?", k);
  }

  // ------------------------------------------------------- owed revokes

  /** Closes these users' sockets (the thaw's narrowed). Replaceable in tests. */
  revokeLive = (ids: string[]): Promise<void> =>
    revokeUsersLive(this.env, ids, "frozen edit undone", this.ctx);

  /** The thaw's owed socket closes, kept in kv until revoked (P3 T15). */
  private owed(): PendingRevokes {
    const K = "revoke.pending";
    const cur = () => new Set(this.get<string[]>(K) ?? []);
    const set = (s: Set<string>) => {
      if (s.size) this.put(K, [...s]);
      else {
        this.del(K);
        this.del("revoke.tries");
      }
    };
    // Held by this thaw only: users already owed stay owed whatever it finds.
    let held = new Set<string>();
    return {
      hold: (ids) => {
        const c = cur();
        held = new Set(ids.filter((x) => !c.has(x)));
        set(new Set([...c, ...ids]));
      },
      keep: (_ids, narrowed) => {
        const keep = new Set(narrowed);
        set(new Set([...cur()].filter((x) => keep.has(x) || !held.has(x))));
      },
      release: (ids) =>
        set(new Set([...cur()].filter((x) => !ids.includes(x)))),
    };
  }

  /** Retries socket closes a failed or interrupted thaw still owes. */
  private async retryOwed(): Promise<void> {
    const ids = this.get<string[]>("revoke.pending") ?? [];
    if (!ids.length) return;
    try {
      await this.revokeLive(ids);
      this.owed().release(ids);
      this.del("revoke.tries");
    } catch (e) {
      // Retried by the re-armed alarm, each time later (backoffMs).
      this.put("revoke.tries", (this.get<number>("revoke.tries") ?? 0) + 1);
      logError("directory_thaw_revoke", e);
    }
  }

  private reasons(): KickReason[] {
    return this.get<KickReason[]>("reasons") ?? [];
  }

  /** A run is in flight on either lane. */
  busy(): boolean {
    return (
      this.get<Run>("run.fast") !== null || this.get<Run>("run.rec") !== null
    );
  }

  /** Work can run at `now` on some lane. */
  due(now: number): boolean {
    return this.get<string>(CLOSE_KEY) !== null || this.nextAt(now) <= now;
  }

  /** When `lane` may next run (its backoff respected, kicks and bypasses counted). */
  private laneAt(lane: Lane, now: number): number {
    const retryAt = this.get<number>(`retryAt.${lane}`);
    const backing = retryAt !== null && now < retryAt;
    const reasons = this.reasons();
    const kicked =
      lane === "fast"
        ? reasons.includes("confirm")
        : reasons.some((r) => REC_REASONS.includes(r));
    const want =
      this.get<Run>(`run.${lane}`) !== null || kicked
        ? now
        : (this.get<number>(lane === "fast" ? "next.fast" : "next.reconcile") ??
          now);
    if (!backing) return Math.max(now, want);
    return this.bypass(lane, now) ? now : (retryAt as number);
  }

  /**
   * During a backoff a lane may still run for a kick that arrived after its
   * last failure: a confirm (fast) once per kick; a mapping change or "Sync
   * now" (rec) at most once per MANUAL_BYPASS_MS together, so repeated
   * mapping writes can't drive Google or broker load during a backoff.
   */
  private bypass(lane: Lane, now: number): boolean {
    const reasons = this.reasons();
    const failAt = this.get<number>(`failAt.${lane}`) ?? 0;
    const after = (r: KickReason) =>
      reasons.includes(r) && (this.get<number>(`kick.${r}`) ?? -1) > failAt;
    if (lane === "fast") return after("confirm");
    return (
      (after("mapping") || after("manual")) &&
      now - (this.get<number>("bypass.rec") ?? -MANUAL_BYPASS_MS) >=
        MANUAL_BYPASS_MS
    );
  }

  private nextAt(now: number): number {
    return Math.min(...LANES.map((l) => this.laneAt(l, now)));
  }

  // ------------------------------------------------------------ mode

  /**
   * The directory mode to follow: `passed` (the caller's, kept in MODE_KEY
   * for the alarms that follow), else the last one handed over, else the
   * provisioned FEATURES (a caller that never passed one). Hosted only:
   * self-hosted, FEATURES rules.
   */
  private follow(passed?: DirectoryMode): DirectoryMode {
    // Self-hosted: FEATURES is the only source (a caller's mode is the same).
    if (!billingOn(this.env)) return directoryMode(this.env);
    const ok = DirectoryModeSchema.safeParse(passed);
    if (ok.success) {
      if (this.get<string>(MODE_KEY) !== ok.data) this.put(MODE_KEY, ok.data);
      return ok.data;
    }
    const kept = DirectoryModeSchema.safeParse(this.get<string>(MODE_KEY));
    return kept.success ? kept.data : directoryMode(this.env);
  }

  /**
   * An RPC's hand-over: the caller's mode (follow) and whether a plan lock
   * pauses everything. Every RPC sets the flag from its own call, so a
   * caller without the lock (a gateless one included) clears it.
   */
  private handOver(mode?: DirectoryMode, paused?: boolean): void {
    this.follow(mode);
    const p = paused === true;
    if ((this.get<boolean>(PAUSED_KEY) ?? false) !== p) this.put(PAUSED_KEY, p);
  }

  /**
   * A plan lock (a caller with the BILLING gate and a locked plan set it):
   * nothing feeds this DO by design, so it calls nothing and fails nothing
   * (no transport_no_feed, so no unhealthy state, session cap or owner
   * alert). The binding, runs in flight and synced rows stay; sync resumes
   * when a caller hands over no lock. Never inferred from the mode: a frozen
   * install (Team) keeps its user lanes, as on main.
   */
  private paused(): boolean {
    return this.get<boolean>(PAUSED_KEY) === true;
  }

  // ------------------------------------------------------------ RPCs

  /** Asks for a run; returns the status. `mode`: the caller's (follow()). */
  async kick(
    reason: KickReason,
    now = Date.now(),
    mode?: DirectoryMode,
    paused?: boolean,
  ): Promise<SyncStatus> {
    this.handOver(mode, paused);
    const reasons = this.reasons();
    const lastRec = this.get<number>("reconcile.startedAt") ?? 0;
    const counts =
      reason !== "cron" &&
      (reason !== "signin" || now - lastRec >= SIGNIN_MIN_MS);
    // When it arrived: a kick after a lane's last failure may bypass its
    // backoff (bypass()).
    this.put(`kick.${reason}`, now);
    if (counts && !reasons.includes(reason)) {
      reasons.push(reason);
      this.put("reasons", reasons);
    }
    const alarm = await this.storage.getAlarm();
    if (counts || alarm === null) await this.storage.setAlarm(now);
    return this.status();
  }

  async status(now = Date.now()): Promise<SyncStatus> {
    // Expiry stays with the Worker (cron, status reads): it revokes first.
    const s = await directoryStatus(this.env, {
      showProblem: true,
      expire: false,
      // The mode this DO follows (the caller's), not the provisioned FEATURES.
      mode: this.follow(),
    });
    // The snoozes as this DO holds them: D1's copy may trail by an alarm
    // when a write raced an RPC's (SNOOZE_SYNC_KEY heals it).
    return { ...s, held: heldAt(this.snoozesOn(s.held), now) };
  }

  /**
   * A lane is due (the same timing the alarm uses: laneAt) and no unexpired
   * token is in hand: the caller should mint one and handToken it. Restarts
   * a lost alarm (like a cron kick). Reads only this DO's storage.
   */
  async wantsToken(
    now = Date.now(),
    mode?: DirectoryMode,
    paused?: boolean,
  ): Promise<boolean> {
    this.handOver(mode, paused);
    const m = this.follow();
    if (m === "off" || this.paused()) return false;
    if ((await this.storage.getAlarm()) === null)
      await this.storage.setAlarm(now);
    const t = this.box.tok;
    if (t && t.exp > now) return false;
    if (this.get<string>(CLOSE_KEY) !== null) return false;
    return LANES.some((l) => this.laneAt(l, now) <= now);
  }

  /**
   * Takes an access token minted by the caller for binding `forKey`
   * (tokenFor), or why minting failed, and runs the due step now: the alarm,
   * at once. The token stays in memory only (TokenBox).
   */
  async handToken(
    forKey: string,
    h: { token: string } | { error: MintFault },
    now = Date.now(),
    mode?: DirectoryMode,
    paused?: boolean,
  ): Promise<void> {
    this.handOver(mode, paused);
    if ("token" in h) {
      this.box.tok = { token: h.token, exp: now + TOKEN_TTL_MS, for: forKey };
      this.box.fault = null;
    } else this.box.fault = { stage: h.error, for: forKey };
    await this.storage.setAlarm(now);
  }

  /**
   * The org owner confirmed a held sweep: the group is re-read now and its
   * removals then apply once, at most the count the owner was shown and
   * within CONFIRM_TTL_MS (the next sweep consumes the click whatever its
   * outcome), so anyone re-added since the hold stays. Null when there is
   * nothing to confirm: an unreadable group can't be confirmed.
   */
  async confirmHeld(
    groupId: string,
    by: AuditActor = SYNC,
    now = Date.now(),
    mode?: DirectoryMode,
    paused?: boolean,
  ): Promise<SyncStatus | null> {
    // Hosted, group sync stopped (frozen or off): nothing can apply a
    // confirm. (Self-hosted, the route checks FEATURES before calling.)
    if (billingOn(this.env)) {
      this.handOver(mode, paused);
      if (this.follow() !== "google") return null;
    }
    let snoozedAt: number | null = null;
    const ok = this.storage.transactionSync(() => {
      const r = this.sql
        .exec("select kind from held where group_id = ?", groupId)
        .toArray()[0];
      if (!r || r.kind !== "sweep") return false;
      const z = this.sql
        .exec("select at from snoozed where group_id = ?", groupId)
        .toArray()[0];
      if (z) snoozedAt = Number(z.at);
      this.sql.exec(
        "update held set confirmed_at = ? where group_id = ?",
        now,
        groupId,
      );
      this.sql.exec(
        "insert or ignore into dirty (group_id) values (?)",
        groupId,
      );
      return true;
    });
    if (!ok) return null;
    // Applying a snoozed hold ends its snooze (the hold shows again until
    // the confirm's sweep applies it).
    if (snoozedAt !== null) {
      await this.endSnooze(groupId, snoozedAt, "applied", by, false);
      await this.snoozeHealth();
    }
    await audit(
      this.env,
      "directory.sweep.confirmed",
      { type: "group", id: groupId },
      by,
    ).run();
    return this.kick("confirm", now, mode, paused);
  }

  /**
   * The org owner snoozed a held sweep (#412) until now + HELD_SNOOZE_MS:
   * visibility only (the dot and the held list), nothing is applied or
   * reverted. A snooze of a snoozed hold renews it. Null when there is no
   * 'sweep' hold for the group, or its member list isn't hashed yet (a hold
   * from before #412, until its next sweep).
   */
  async snoozeHeld(
    groupId: string,
    by: AuditActor = SYNC,
    reason: string | null = null,
    now = Date.now(),
  ): Promise<SyncStatus | null> {
    const until = now + HELD_SNOOZE_MS;
    const renewed = this.storage.transactionSync(() => {
      const r = this.sql
        .exec("select kind, hash from held where group_id = ?", groupId)
        .toArray()[0];
      if (!r || r.kind !== "sweep" || r.hash === null) return null;
      const had =
        this.sql
          .exec("select 1 from snoozed where group_id = ?", groupId)
          .toArray().length > 0;
      this.sql.exec(
        `insert into snoozed (group_id, hash, until, at, by, reason)
          values (?, ?, ?, ?, ?, ?)
          on conflict (group_id) do update set hash = excluded.hash,
            until = excluded.until, at = excluded.at, by = excluded.by,
            reason = excluded.reason`,
        groupId,
        String(r.hash),
        until,
        now,
        by.id,
        reason,
      );
      this.put(SNOOZE_SYNC_KEY, true);
      return had;
    });
    if (renewed === null) return null;
    try {
      await audit(
        this.env,
        "directory.sweep.snoozed",
        { type: "group", id: groupId },
        by,
        { detail: { until: isoOf(until), renewed } },
      ).run();
    } catch (e) {
      // No audit row, no snooze.
      this.sql.exec(
        "delete from snoozed where group_id = ? and at = ?",
        groupId,
        now,
      );
      throw e;
    }
    await this.snoozeHealth();
    return this.status();
  }

  /** The owner's "Cancel snooze" (#412): the hold shows again. No snooze: no change. */
  async unsnoozeHeld(
    groupId: string,
    by: AuditActor = SYNC,
  ): Promise<SyncStatus> {
    // Read and delete together: a renewal racing this cancel lands either
    // before it (and is cancelled) or after it (a snooze of its own), so the
    // owner_cancel row is always true.
    const z = this.storage.transactionSync(() => {
      const r = this.sql
        .exec(
          "select hash, until, at, by, reason from snoozed where group_id = ?",
          groupId,
        )
        .toArray()[0];
      if (!r) return null;
      this.sql.exec("delete from snoozed where group_id = ?", groupId);
      this.put(SNOOZE_SYNC_KEY, true);
      return r;
    });
    if (z) {
      const why: HeldSnoozeEnd = "owner_cancel";
      try {
        await audit(
          this.env,
          "directory.sweep.unsnoozed",
          { type: "group", id: groupId },
          by,
          { detail: { why } },
        ).run();
      } catch (e) {
        // No audit row, no cancel: the snooze is back (unless one was
        // written since).
        this.sql.exec(
          `insert into snoozed (group_id, hash, until, at, by, reason)
            values (?, ?, ?, ?, ?, ?) on conflict (group_id) do nothing`,
          groupId,
          z.hash,
          z.until,
          z.at,
          z.by,
          z.reason,
        );
        throw e;
      }
      logInfo("directory_sweep_unsnoozed", { why });
      await this.snoozeHealth();
    }
    return this.status();
  }

  /**
   * Ends the snooze written at `at` (a renewal since is kept): audited
   * directory.sweep.unsnoozed { why } first, so a failed audit leaves the
   * snooze to be ended again. `guarded`: in an alarm (the epoch checked).
   */
  private async endSnooze(
    groupId: string,
    at: number,
    why: HeldSnoozeEnd,
    by: AuditActor = SYSTEM,
    guarded = true,
  ) {
    if (guarded) this.guard();
    await audit(
      this.env,
      "directory.sweep.unsnoozed",
      { type: "group", id: groupId },
      by,
      { detail: { why } },
    ).run();
    this.sql.exec(
      "delete from snoozed where group_id = ? and at = ?",
      groupId,
      at,
    );
    this.put(SNOOZE_SYNC_KEY, true);
    logInfo("directory_sweep_unsnoozed", { why });
  }

  /** `h` with each held entry's snooze from the snoozed table. */
  private withSnoozes(h: Health): Health {
    return { ...h, held: this.snoozesOn(h.held) };
  }

  /** Each entry's snooze from the snoozed table. */
  private snoozesOn(held: HeldSweep[]): HeldSweep[] {
    const z = new Map(
      this.sql
        .exec("select group_id, until, reason from snoozed")
        .toArray()
        .map((r) => [
          String(r.group_id),
          {
            until: Number(r.until),
            reason: r.reason === null ? null : String(r.reason),
          },
        ]),
    );
    return held.map((x) => {
      const s = z.get(x.groupId);
      return {
        ...x,
        snoozedUntil: s ? isoOf(s.until) : null,
        snoozeReason: s ? s.reason : null,
      };
    });
  }

  /**
   * An RPC's health write of the snoozes (never in an alarm, so no epoch):
   * a compare-and-set on the JSON it read, so it never overwrites an alarm's
   * write (a newly held group, lanes, lastError, alertedAt) or a disconnect's
   * clear. A lost race re-reads; past SNOOZE_CAS_TRIES the next alarm writes
   * it (SNOOZE_SYNC_KEY, set by every RPC change).
   */
  private snoozeHealth() {
    return this.casHealth((h) => h, false);
  }

  /**
   * An RPC's health write: `f` over the stored health, with the snoozes,
   * compare-and-set as snoozeHealth describes. `create`: a missing row is
   * inserted (only if still missing); else no row means nothing to write.
   * False: every try lost its race (nothing written).
   */
  private async casHealth(
    f: (h: Health) => Health,
    create: boolean,
  ): Promise<boolean> {
    for (let i = 0; i < SNOOZE_CAS_TRIES; i++) {
      const { h, raw } = await readHealthRaw(this.env);
      // No row (never synced, or cleared): nothing is held.
      if (raw === null && !create) return true;
      const next = JSON.stringify(this.withSnoozes(f(h)));
      if (raw !== null && next === JSON.stringify(h)) return true;
      const r = await (raw === null
        ? stmt(this.env.DB, HEALTH_INSERT).bind(HK.health, next)
        : stmt(this.env.DB, HEALTH_CAS).bind(next, HK.health, raw)
      ).run();
      if (r.meta.changes) return true;
    }
    return false;
  }

  /**
   * Test builds only (the directory-held hook, #1078): a held sweep on a
   * `test-` group, or none, where real sync keeps it (test-hooks/held.ts).
   * Null in release builds, which carry no reference to test-hooks/.
   */
  async testHold(
    groupId: string,
    email: string,
    on: boolean,
    now = Date.now(),
  ): Promise<boolean | null> {
    if (!testHoldFn) return null;
    return await testHoldFn(
      {
        sql: this.sql,
        transactionSync: (f) => this.storage.transactionSync(f),
        hash: () => memberListHash([], "over_half"),
        endSnooze: (g, at) => this.endSnooze(g, at, "released", SYSTEM, false),
        health: (f) => this.casHealth(f, true),
        heldIds: async () =>
          (await readHealth(this.env)).held.map((x) => x.groupId),
      },
      groupId,
      email,
      on,
      now,
    );
  }

  /**
   * A paused alarm's next wake: the earliest snooze's end, no sooner than
   * FAST_MS (a due snooze here is one snoozeTick failed to end). Null: none.
   */
  private nextSnoozeAt(now: number): number | null {
    const at = this.sql
      .exec("select min(until) as at from snoozed")
      .toArray()[0]?.at;
    return at === null || at === undefined
      ? null
      : Math.max(Number(at), now + FAST_MS);
  }

  /**
   * Each alarm: snoozes past `until` end (the hold shows again), and a
   * snooze changed by an RPC since the last alarm is written to D1 again.
   */
  private async snoozeTick(now: number) {
    const due = this.sql
      .exec("select group_id, at from snoozed where until <= ?", now)
      .toArray();
    for (const r of due)
      await this.endSnooze(String(r.group_id), Number(r.at), "expired");
    if (due.length || this.get<boolean>(SNOOZE_SYNC_KEY)) {
      this.del(SNOOZE_SYNC_KEY);
      await this.writeHealth((h) => h);
    }
  }

  async enqueue(_job: SyncJob): Promise<void> {
    // P3 T9's access jobs (space-wide socket closes, revocation retries)
    // land here; revokeUsersLive covers them inline until then.
  }

  /**
   * Forgets everything synced state remembers (a new binding replaced the
   * old one, or the directory was disconnected): runs, cursors, the active
   * count, holds, and the D1 health rows.
   */
  async reset(now = Date.now()): Promise<void> {
    // Only the epoch moves here; the next alarm does the clearing, serialized
    // with every other write (an alarm in flight then writes nothing more).
    this.put("epoch", (this.get<number>("epoch") ?? 0) + 1);
    this.dropToken();
    await this.storage.setAlarm(now);
  }

  // Only an in-flight alarm needs this fence. Advancing the persistent
  // reset epoch would discard holds and cursors when a tenant resumes.
  private stopped = false;
  async stop(): Promise<void> {
    this.stopped = true;
    this.dropToken();
    await this.storage.deleteAlarm();
  }

  /** Applies a reset(): clears runs, seen, holds, cursors and health. */
  private async applyReset(ep: number): Promise<void> {
    this.storage.transactionSync(() => {
      for (const t of ["seen", "dirty", "held", "refused", "snoozed"])
        this.sql.exec(`delete from ${t}`);
      this.sql.exec(
        `delete from kv where k in ('run.fast', 'run.rec', 'lastActive',
          'cursor.admin', 'cursor.groups', 'retryAt.fast', 'retryAt.rec',
          'backoff.fast', 'backoff.rec', 'failAt.fast', 'failAt.rec',
          'bypass.rec', 'next.fast', 'next.reconcile', 'lastLane',
          '${NOFEED_KEY}', '${SNOOZE_SYNC_KEY}')`,
      );
    });
    // No dropToken here: reset() already dropped the old binding's token,
    // and one handed over since is keyed to the new binding (inHand), so a
    // confirm's feed survives the clearing.
    await clearHealth(this.env).run();
    // Recorded last: a failure above retries the clearing next alarm.
    this.put("epoch.applied", ep);
  }

  /** Throws StaleSignal when a reset() landed since this alarm started. */
  private guard() {
    if (!this.fresh()) throw new StaleSignal();
  }

  /** The epoch this alarm started under; reset() bumps it. */
  private ep = 0;
  /** No reset() ran since this alarm started. */
  private fresh(): boolean {
    return !this.stopped && (this.get<number>("epoch") ?? 0) === this.ep;
  }
  /** This alarm's clock. */
  private now = 0;

  // ------------------------------------------------------------ alarm

  /**
   * One alarm: picks a lane (fast first when due), plans its run when none is
   * in flight, then works through steps until one Google call was made.
   * Whatever happens, the next alarm is set (finally), unless sync is off
   * and no socket close is owed: owed closes re-arm it (backing off from
   * BACKOFF_MIN_MS to BACKOFF_MAX_MS) in any mode until they are done.
   */
  alarm(now = Date.now()): Promise<void> {
    // An alarm never holds a broker capability, whatever reached this DO.
    return withoutBrokerProps(() => this.alarmIn(now));
  }

  private async alarmIn(now: number): Promise<void> {
    let next: number | null = now + FAST_MS;
    try {
      next = await this.tick(now);
    } catch (e) {
      logError("directory_sync_alarm", e);
      next = now + BACKOFF_MIN_MS;
    } finally {
      try {
        if (this.get<string[]>("revoke.pending")?.length) {
          const retry = now + backoffMs(this.get<number>("revoke.tries") ?? 1);
          next = next === null ? retry : Math.min(next, retry);
        }
      } catch (e) {
        logError("directory_thaw_revoke", e);
      }
      if (next !== null && this.fresh())
        await this.storage
          .setAlarm(next)
          .catch((e) => logError("directory_sync_rearm", e));
    }
  }

  /** The alarm's work; resolves to when the next alarm is due (null: none). */
  private async tick(now: number): Promise<number | null> {
    this.stopped = false;
    this.ep = this.get<number>("epoch") ?? 0;
    this.now = now;
    if (this.ep > (this.get<number>("epoch.applied") ?? 0)) {
      await this.applyReset(this.ep);
      if (!this.fresh()) return now;
    }
    // A tenant change a confirm didn't finish (binding.ts retireTenant):
    // before anything syncs, in any mode, so no success lifts the
    // customer_mismatch tombstone while the old users are still bound.
    const retire = await readRetire(this.env);
    if (retire) {
      await retireTenant(this.env, retire, this.ctx);
      if (!this.fresh()) return now;
    }
    // Socket closes a thaw still owes, first, in any mode.
    await this.retryOwed();
    // A customer_mismatch close still paging (T18): one page per alarm,
    // re-armed at once; a D1 error backs off. Once the state has left
    // customer_mismatch the page is empty, the cursor drops and sync resumes.
    if (this.get<string>(CLOSE_KEY) !== null) {
      const ids = await this.syncedPage();
      if (ids === null) return now + BACKOFF_MIN_MS;
      await revokeUsersLive(this.env, ids, "directory customer_mismatch");
      return now;
    }
    const mode = this.follow();
    const client = directoryClient(this.env);
    const { binding, sealed } = await readBinding(this.env);
    // Nothing to sync (off, unbound, no transport): stop until kicked. Runs
    // in flight are kept; they resume when sync is back. A first connect
    // waiting for its owner has no live binding, so nothing syncs until the
    // confirm; a reconnect waiting for one keeps syncing (and enforcing) the
    // live binding until the confirm swaps it (P2.5 #15).
    if (mode === "off" || !client || !binding || !sealed) return null;
    if (!this.fresh()) return now;
    // Snoozes past `until` end in any mode (frozen too). Never fatal: a
    // failure retries next alarm, and sync goes on. Before the paused stop:
    // a plan-frozen install's snoozes end on time too.
    try {
      await this.snoozeTick(now);
    } catch (e) {
      if (e instanceof StaleSignal || !this.fresh()) return now;
      logError("directory_snooze_tick", e);
    }
    if (this.paused()) {
      this.del(NOFEED_KEY);
      // Paused, no lane re-arms this alarm: wake for the next snooze's end.
      return this.nextSnoozeAt(now);
    }
    const groups = mode === "google";
    // Hosted with no token in hand: stop cleanly before planning anything
    // (no lane, run or bypass is touched); the run in flight stays and the
    // next oa:directory-sync tick (or a request's kick) hands a token over.
    // Due past NO_FEED_MS with none: that lane fails (transport_no_feed).
    const dueLane = LANES.find((l) => this.laneAt(l, now) <= now);
    if (dueLane && !this.canToken(client, binding, now)) {
      const since = this.get<number>(NOFEED_KEY);
      if (since === null) this.put(NOFEED_KEY, now);
      if (since === null || now - since < NO_FEED_MS) return now + FAST_MS;
      try {
        await this.fail(
          dueLane,
          new SyncError("backoff", "transport_no_feed"),
          now,
        );
      } catch (f) {
        if (f instanceof StaleSignal) return now;
        throw f;
      }
      return this.nextAt(now);
    }
    if (dueLane) this.del(NOFEED_KEY);
    const lane = this.pickLane(now, groups);
    if (!lane) return this.nextAt(now);
    const run = this.get<Run>(`run.${lane}`) as Run;
    try {
      const token = await this.token(client, binding, sealed, now);
      await this.work(run, token, binding, groups, now);
    } catch (e) {
      if (e instanceof StaleSignal || !this.fresh()) return now;
      try {
        if (e instanceof MismatchSignal) {
          this.del(`run.${lane}`);
          return await this.mismatch(binding.customerId, e.actual, now);
        }
        await this.fail(lane, classify(e), now);
      } catch (f) {
        if (f instanceof StaleSignal) return now;
        throw f;
      }
    }
    return this.nextAt(now);
  }

  /**
   * The lane to work now, planning its run when needed; null when neither
   * may run. When both may, they alternate, so neither starves the other.
   */
  private pickLane(now: number, groups: boolean): Lane | null {
    const ready = LANES.filter((l) => this.laneAt(l, now) <= now);
    if (!ready.length) return null;
    const last = this.get<Lane>("lastLane");
    const lane =
      ready.length === 2
        ? last === "fast"
          ? "rec"
          : "fast"
        : (ready[0] as Lane);
    const retryAt = this.get<number>(`retryAt.${lane}`);
    // A rec bypass (mapping or "Sync now"): spent for MANUAL_BYPASS_MS.
    if (lane === "rec" && retryAt !== null && now < retryAt)
      this.put("bypass.rec", now);
    this.put("lastLane", lane);
    if (!this.get<Run>(`run.${lane}`))
      this.plan(lane, now, groups, this.reasons());
    return lane;
  }

  private plan(
    lane: Lane,
    now: number,
    groups: boolean,
    reasons: KickReason[],
  ) {
    const queue: Step[] = [{ kind: "customer" }];
    if (lane === "rec") {
      this.put("reconcile.startedAt", now);
      queue.push(
        { kind: "initial" },
        { kind: "users", which: "active", page: null },
        { kind: "users", which: "suspended", page: null },
        { kind: "users", which: "deleted", page: null },
      );
      // Sync back after a freeze: the walks (targets is replaced by them, in
      // front of the thaw) refresh directory_members first, then frozen
      // edits get their outcomes on fresh membership (P3 T15).
      if (groups) queue.push({ kind: "targets", all: true }, { kind: "thaw" });
    } else {
      queue.push({ kind: "reports", app: "admin", page: null });
      if (groups) {
        queue.push({ kind: "reports", app: "groups", page: null });
        queue.push({ kind: "targets", all: false });
      }
    }
    queue.push({ kind: "finish" });
    const run: Run = {
      lane,
      startedAt: now,
      queue,
      active: 0,
      deletedGroups: [],
      reasons: reasons.filter((r) =>
        lane === "rec" ? REC_REASONS.includes(r) : r === "confirm",
      ),
      userKeys: [],
    };
    this.put(`run.${lane}`, run);
  }

  private dropToken() {
    this.box.tok = null;
    this.box.fault = null;
  }

  /**
   * What is in hand for binding `b` at `now`: a token minted for another
   * binding (a reset or customer swap, a late hand-over) or expired is
   * dropped, as is another binding's mint failure. The one check both
   * canToken and token() use.
   */
  private inHand(b: DirectoryBinding, now: number) {
    const key = tokenFor(b);
    const t = this.box.tok;
    if (t && (t.for !== key || t.exp <= now)) this.box.tok = null;
    if (this.box.fault && this.box.fault.for !== key) this.box.fault = null;
    return { tok: this.box.tok, fault: this.box.fault };
  }

  /** An unexpired token for `b`, a failed mint to report, or self-minting. */
  private canToken(
    client: DirectoryClient,
    b: DirectoryBinding,
    now: number,
  ): boolean {
    const h = this.inHand(b, now);
    return !!h.tok || !!h.fault || selfMints(this.env, client);
  }

  /**
   * The access token for `b` (TokenBox): the one in hand, else a handed-in
   * mint failure (thrown once, so it backs off or marks auth_failed as a
   * mint here did), else minted here (self-host only; canToken checked).
   */
  private async token(
    client: DirectoryClient,
    b: DirectoryBinding,
    sealed: string,
    now: number,
  ): Promise<string> {
    const h = this.inHand(b, now);
    if (h.tok) return h.tok.token;
    this.box.fault = null;
    if (h.fault)
      throw h.fault.stage === "internal"
        ? new Error("directory token mint failed")
        : new TransportError(h.fault.stage);
    if (!selfMints(this.env, client))
      throw new TransportError("broker_unavailable");
    const token = await client.accessToken(sealed);
    this.guard();
    this.box.tok = { token, exp: now + TOKEN_TTL_MS, for: tokenFor(b) };
    return token;
  }

  /**
   * Runs steps until one has called Google (or the queue is empty). Each
   * step's progress commits with the run in one DO transaction, after its
   * own D1 work; a throw commits nothing, so the step runs again.
   */
  private async work(
    run: Run,
    token: string,
    b: DirectoryBinding,
    groups: boolean,
    now: number,
  ): Promise<void> {
    const key = `run.${run.lane}`;
    for (;;) {
      const step = run.queue[0];
      if (!step) {
        this.del(key);
        return;
      }
      const res = await this.step(run, step, token, b, groups, now);
      // reset() ran meanwhile (a new binding): this run is gone; drop it.
      if (!this.fresh()) return;
      if (res.status === "abort") {
        this.storage.transactionSync(() => {
          res.tx?.();
          this.del(key);
        });
        return;
      }
      if (res.status === "done") {
        run.queue.shift();
        if (res.replace) run.queue.unshift(...res.replace);
      }
      this.storage.transactionSync(() => {
        res.tx?.();
        if (run.queue.length) this.put(key, run);
        else this.del(key);
      });
      if (res.called || !run.queue.length) return;
    }
  }

  private async step(
    run: Run,
    step: Step,
    token: string,
    b: DirectoryBinding,
    groups: boolean,
    now: number,
  ): Promise<Done> {
    // Frozen (Team): a run planned while sync was on reads no groups and
    // changes no group-derived access; it never widens (P3 T15).
    if (!groups && GROUP_STEPS.has(stepGroup(step)))
      return { status: "done", called: false };
    switch (step.kind) {
      case "customer": {
        const sub = await liveSub(this.env);
        if (!sub) return { status: "done", called: false };
        let who: GoogleUser | null = null;
        try {
          who = await getUser(token, sub);
        } catch (e) {
          // The grant's account gone: the listings still check every user.
          if (!(e instanceof GoogleApiError && e.status === 404)) throw e;
        }
        if (who && who.customerId !== b.customerId)
          throw new MismatchSignal(who.customerId ?? "");
        return { status: "done", called: true };
      }
      case "initial": {
        const init = await readInitial(this.env);
        if (init.done) return { status: "done", called: false };
        const page = await listUsers(token, b.customerId, {
          pageToken: init.cursor ?? undefined,
        });
        this.checkCustomer(page.users, b);
        this.guard();
        await bindPage(this.env, page.users, {
          tenant: b.domain,
          allowEmail: true,
          ctx: this.ctx,
          guard: () => this.guard(),
        });
        const done = !page.nextPageToken;
        this.guard();
        await putInitial(this.env, { done, cursor: page.nextPageToken }).run();
        return { status: done ? "done" : "more", called: true };
      }
      case "users": {
        const page = await listUsers(token, b.customerId, {
          query:
            step.which === "active"
              ? "isSuspended=false"
              : step.which === "suspended"
                ? "isSuspended=true"
                : undefined,
          showDeleted: step.which === "deleted",
          pageToken: step.page ?? undefined,
        });
        this.checkCustomer(page.users, b);
        if (step.which !== "deleted") {
          this.guard();
          await bindPage(this.env, page.users, {
            tenant: b.domain,
            allowEmail: false,
            ctx: this.ctx,
            guard: () => this.guard(),
          });
        }
        // By identity: deletions, unsuspensions, new addresses, recycled ids.
        await applyUsers(this.env, page.users, this.applyOpts(token, b));
        if (step.which === "active") run.active += page.users.length;
        step.page = page.nextPageToken;
        if (step.page) return { status: "more", called: true };
        const active = run.active;
        return {
          status: "done",
          called: true,
          tx:
            step.which === "active"
              ? () => this.put("lastActive", active)
              : undefined,
        };
      }
      case "reports": {
        const cursor = this.get<number>(`cursor.${step.app}`);
        const start = (cursor ?? run.startedAt) - OVERLAP_MS;
        const out = await activities(
          token,
          b.customerId,
          step.app,
          start,
          step.page ?? undefined,
        );
        const { keys, dirty, deleted } = this.events(run, step.app, out.events);
        for (const k of keys)
          if (!run.userKeys.includes(k)) run.userKeys.push(k);
        await this.userEvents(run, token, b);
        if (deleted) this.queueDeleted(run);
        if (groups && dirty.length) await this.markDirty(dirty);
        if (
          run.userKeys.length &&
          !run.queue.some((s) => s.kind === "userkeys")
        )
          run.queue.splice(1, 0, { kind: "userkeys" });
        step.page = out.nextPageToken;
        if (step.page) return { status: "more", called: true };
        const app = step.app;
        const at = run.startedAt;
        return {
          status: "done",
          called: true,
          tx: () => this.put(`cursor.${app}`, at),
        };
      }
      case "userkeys": {
        await this.userEvents(run, token, b);
        return {
          status: run.userKeys.length ? "more" : "done",
          called: true,
        };
      }
      case "targets": {
        const found = await this.targets(step.all);
        // The fast lane leaves a group the reconcile is walking to it (and
        // keeps the dirty marks, so it is read again after).
        const walking = new Set(
          run.lane === "fast"
            ? (this.get<Run>("run.rec")?.queue ?? []).flatMap((x) =>
                // Started walks only: one still queued reads the group later.
                x.kind === "walk" && x.had !== null ? [x.target] : [],
              )
            : [],
        );
        const ids = found.ids.filter((id) => !walking.has(id));
        // Clear every mark except those reaching a group left to the
        // reconcile (read again once it is done).
        const keep = new Set(
          found.pairs.filter((x) => walking.has(x.target)).map((x) => x.origin),
        );
        const dirty = found.dirty.filter((d) => !keep.has(d));
        return {
          status: "done",
          called: false,
          replace: ids.map(
            (target): Walk => ({
              kind: "walk",
              target,
              stack: [{ g: target, page: null }],
              visited: [target],
              had: null,
              partial: false,
              missing: false,
            }),
          ),
          // Only the marks read here: a mark added meanwhile stays.
          tx: () => {
            for (const id of dirty)
              this.sql.exec("delete from dirty where group_id = ?", id);
          },
        };
      }
      case "thaw": {
        // The thaw's start marker, once per run (#2150).
        if (this.get<number>("thaw.marked") !== run.startedAt) {
          this.guard();
          await markThaw(this.env, run.startedAt);
          this.put("thaw.marked", run.startedAt);
        }
        const more = await thawFrozenEdits(this.env, {
          guard: () => this.guard(),
          now,
          ctx: this.ctx,
          pending: this.owed(),
          revoke: this.revokeLive,
        });
        // One chunk per alarm: a long list never runs past the alarm's
        // subrequest budget.
        return more
          ? { status: "more", called: true }
          : { status: "done", called: false };
      }
      case "walk":
        return this.walk(run, step, token);
      case "finish": {
        // Frozen (groups false) never recomputes: no group is read, so the
        // flags stay as the last sync left them (fail closed; P3 T15).
        if (run.lane === "rec" && groups)
          await this.recomputeRestricted(run, now);
        await this.succeed(run, now, groups);
        return { status: "done", called: false };
      }
    }
  }

  /** Every listed user must carry the binding's customer id (missing too). */
  private checkCustomer(users: GoogleUser[], b: DirectoryBinding) {
    for (const u of users)
      if (u.customerId !== b.customerId)
        throw new MismatchSignal(u.customerId ?? "");
  }

  private queueDeleted(run: Run) {
    if (!run.queue.some((s) => s.kind === "users" && s.which === "deleted"))
      run.queue.splice(1, 0, { kind: "users", which: "deleted", page: null });
  }

  /** applyUsers' options: epoch-guarded, users.get for a recycled address. */
  private applyOpts(token: string, b: DirectoryBinding) {
    return {
      tenant: b.domain,
      ctx: this.ctx,
      guard: () => this.guard(),
      lookup: async (id: string) => {
        let u: GoogleUser | null;
        try {
          u = await getUser(token, id);
        } catch (e) {
          if (e instanceof GoogleApiError && e.status === 404) return null;
          throw e;
        }
        // Only a 404 proves the old subject is gone. An unusable response
        // must never turn a transient lookup failure into an offboarding.
        if (!u || u.id !== id) throw new GoogleApiError(200, "invalidUser");
        this.checkCustomer([u], b);
        return u;
      },
    };
  }

  /** One Reports page: the user addresses to re-read and the dirty groups. */
  private events(
    run: Run,
    app: "admin" | "groups",
    events: { name: string; params: Record<string, string> }[],
  ): { keys: string[]; dirty: string[]; deleted: boolean } {
    const keys = new Set<string>();
    const dirty = new Set<string>();
    let deleted = false;
    for (const e of events) {
      const p = e.params;
      if (app === "admin") {
        if (e.name === "SUSPEND_USER" || e.name === "UNSUSPEND_USER") {
          if (p.USER_EMAIL) keys.add(p.USER_EMAIL.toLowerCase());
        } else if (
          e.name === "RENAME_USER" ||
          e.name === "CHANGE_PRIMARY_EMAIL"
        ) {
          // A new primary address: re-read by the new one (the old one is
          // kept as an alias, or gone); applied by identity.
          const to = p.NEW_VALUE?.toLowerCase();
          if (to?.includes("@")) keys.add(to);
          else if (p.USER_EMAIL) keys.add(p.USER_EMAIL.toLowerCase());
        } else if (e.name === "DELETE_USER") deleted = true;
        else if (
          e.name === "ADD_GROUP_MEMBER" ||
          e.name === "REMOVE_GROUP_MEMBER" ||
          e.name === "DELETE_GROUP"
        ) {
          const g = p.GROUP_EMAIL?.toLowerCase();
          if (g) dirty.add(g);
          if (g && e.name === "DELETE_GROUP" && !run.deletedGroups.includes(g))
            run.deletedGroups.push(g);
        }
      } else if (
        e.name === "add_user" ||
        e.name === "remove_user" ||
        e.name === "change_user_role"
      ) {
        const g = p.group_email?.toLowerCase();
        if (g) dirty.add(g);
      }
    }
    return { keys: [...keys], dirty: [...dirty], deleted };
  }

  /**
   * Re-reads up to USER_EVENTS_PER_PAGE event addresses through users.get
   * (the Google id), and applies suspensions by that id only (identities),
   * never by the install's own emails. The rest stay in run.userKeys.
   */
  private async userEvents(run: Run, token: string, b: DirectoryBinding) {
    const batch = run.userKeys.slice(0, USER_EVENTS_PER_PAGE);
    if (!batch.length) return;
    const found: GoogleUser[] = [];
    let deleted = false;
    for (const key of batch) {
      try {
        const u = await getUser(token, key);
        if (u) found.push(u);
      } catch (e) {
        // Gone since the event: the deleted listing handles it.
        if (e instanceof GoogleApiError && e.status === 404) deleted = true;
        else throw e;
      }
    }
    this.checkCustomer(found, b);
    // Suspensions, unsuspensions and address changes, by identity.
    await applyUsers(this.env, found, this.applyOpts(token, b));
    if (deleted) this.queueDeleted(run);
    run.userKeys = run.userKeys.slice(batch.length);
  }

  private async markDirty(emails: string[]) {
    const { results } = await stmt(this.env.DB, GROUP_IDS_BY_EMAIL)
      .bind(JSON.stringify(emails))
      .all<{ group_id: string }>();
    for (const r of results)
      this.sql.exec(
        "insert or ignore into dirty (group_id) values (?)",
        r.group_id,
      );
  }

  /** The groups to walk, and (fast lane) the dirty marks they answer. */
  private async targets(all: boolean): Promise<{
    ids: string[];
    dirty: string[];
    pairs: { origin: string; target: string }[];
  }> {
    if (all) {
      this.guard();
      const [, { results }] = await this.env.DB.batch<{ group_id: string }>([
        stmt(this.env.DB, PRUNE_UNTARGETED),
        stmt(this.env.DB, TARGETS),
      ]);
      return { ids: results.map((r) => r.group_id), dirty: [], pairs: [] };
    }
    const dirty = this.sql
      .exec("select group_id from dirty")
      .toArray()
      .map((r) => String(r.group_id));
    if (!dirty.length) return { ids: [], dirty, pairs: [] };
    const { results } = await stmt(this.env.DB, DIRTY_TARGETS)
      .bind(JSON.stringify(dirty))
      .all<{ origin: string; group_id: string }>();
    const pairs = results.map((r) => ({
      origin: r.origin,
      target: r.group_id,
    }));
    return { ids: [...new Set(pairs.map((x) => x.target))], dirty, pairs };
  }

  /**
   * One members page of a target's tree, or the sweep once its stack is
   * empty. The page's D1 work runs first; the cursor, the stack and the
   * members seen commit together afterwards.
   */
  private async walk(run: Run, w: Walk, token: string): Promise<Done> {
    const lane = run.lane;
    const init = w.had === null;
    const had = init
      ? ((
          await stmt(this.env.DB, COUNT_OF)
            .bind(w.target)
            .first<{ n: number }>()
        )?.n ?? 0)
      : (w.had as number);
    const clearSeen = () =>
      this.sql.exec(
        "delete from seen where lane = ? and target = ?",
        lane,
        w.target,
      );
    const i = w.stack.length - 1;
    const top = w.stack[i];
    if (!top) return this.sweep(run, w, token);
    let page: Awaited<ReturnType<typeof listMembers>>;
    try {
      page = await listMembers(token, top.g, top.page ?? undefined);
    } catch (e) {
      const gone = e instanceof GoogleApiError && e.status === 404;
      if (!gone && !groupRefusal(e)) throw e;
      if (!gone)
        logWarn("directory_group_refused", e, {
          status: (e as GoogleApiError).status,
        });
      w.had = had;
      if (init) w.startedAt = this.now;
      if (top.g === w.target) {
        if (gone) w.missing = true;
        else {
          w.partial = true;
          w.refused = true;
        }
        w.stack = [];
      } else {
        // A nested group vanished or refused mid-walk: this run removes nobody.
        w.partial = true;
        w.stack.splice(i, 1);
      }
      return { status: "more", called: true, tx: init ? clearSeen : undefined };
    }
    const userIds = page.members
      .filter((m) => m.type === "USER")
      .map((m) => m.id);
    const uids: string[] = [];
    for (const ids of chunks(userIds, ID_CHUNK)) {
      const { results } = await stmt(this.env.DB, UIDS_FOR_SUBJECTS)
        .bind(JSON.stringify(ids))
        .all<{ user_id: string }>();
      for (const r of results) uids.push(r.user_id);
    }
    const children = page.members.filter((m) => m.type === "GROUP" && m.email);
    if (children.length) {
      this.guard();
      await this.env.DB.batch(
        children.map((c) =>
          stmt(this.env.DB, UPSERT_CHILD).bind(c.id, c.email, top.g),
        ),
      );
    }
    // D1 done: advance the walk.
    w.had = had;
    if (init) w.startedAt = this.now;
    if (page.nextPageToken) top.page = page.nextPageToken;
    else w.stack.splice(i, 1);
    // A whole-customer member can't be flattened here: removes nobody.
    if (page.members.some((m) => m.type === "CUSTOMER" || m.type === "OTHER"))
      w.partial = true;
    for (const c of children)
      if (!w.visited.includes(c.id)) {
        w.visited.push(c.id);
        w.stack.push({ g: c.id, page: null });
      }
    return {
      status: "more",
      called: true,
      tx: () => {
        if (init) clearSeen();
        for (const uid of uids)
          this.sql.exec(
            "insert or ignore into seen (lane, target, uid) values (?, ?, ?)",
            lane,
            w.target,
            uid,
          );
      },
    };
  }

  /**
   * After a target's last page: adds now, removals unless held. `seen`, the
   * hold rows and the refusal count change only in the commit after every
   * write succeeded. A confirm is consumed by this sweep whatever happens;
   * a click that lands while it runs is kept.
   */
  private async sweep(run: Run, w: Walk, token: string): Promise<Done> {
    const lane = run.lane;
    const now = this.now;
    // Every DO read before the first await: what this sweep decides on can't
    // change under it.
    const seen = new Set(
      this.sql
        .exec(
          "select uid from seen where lane = ? and target = ?",
          lane,
          w.target,
        )
        .toArray()
        .map((r) => String(r.uid)),
    );
    const prior = this.sql
      .exec(
        "select since, kind, would, confirmed_at from held where group_id = ?",
        w.target,
      )
      .toArray()[0];
    const refusedRow = this.sql
      .exec("select runs, since from refused where group_id = ?", w.target)
      .toArray()[0];
    const snoozeRow = this.sql
      .exec("select hash, until, at from snoozed where group_id = ?", w.target)
      .toArray()[0];
    const lastActive = this.get<number>("lastActive");
    const row = await stmt(this.env.DB, GROUP_ROW)
      .bind(w.target)
      .first<{ email: string }>();
    const email = row?.email ?? w.target;
    const { results } = await stmt(this.env.DB, MEMBERS_OF)
      .bind(w.target)
      .all<{ user_id: string; gen: number }>();
    const cur = new Set(results.map((r) => r.user_id));
    // A row added after this walk began (the other lane read the group
    // later) is newer than what this walk saw: never removed by it.
    const begun = w.startedAt ?? run.startedAt;
    const newer = new Set(
      results.filter((r) => Number(r.gen) >= begun).map((r) => r.user_id),
    );
    const d = memberDiff(seen, cur);
    const added = w.missing ? [] : d.added;
    let removed = (w.partial ? [] : w.missing ? [...cur] : d.removed).filter(
      (u) => !newer.has(u),
    );
    const had = w.had ?? cur.size;
    const clicked =
      prior?.confirmed_at === null || prior?.confirmed_at === undefined
        ? null
        : Number(prior.confirmed_at);
    const confirmOk =
      prior?.kind === "sweep" &&
      clicked !== null &&
      now - clicked < CONFIRM_TTL_MS &&
      removed.length <= Number(prior.would);
    let called = false;
    let hold: HoldWhy | null = null;
    if (removed.length && !confirmOk) {
      if (w.missing && !run.deletedGroups.includes(email)) hold = "group_404";
      else if ((lastActive ?? 1) === 0) hold = "empty_active_listing";
      else if (!w.missing && had >= 5 && removed.length * 2 > had) {
        called = true;
        try {
          const g = await getGroup(token, w.target);
          if (g?.name && !g.name.includes("@")) {
            await stmt(
              this.env.DB,
              "update directory_groups set name = ?1 where group_id = ?2 and (name is null or name <> ?1)",
            )
              .bind(g.name.trim(), w.target)
              .run()
              .catch(() => {});
          }
          if (g?.directMembersCount !== 0) hold = "over_half";
        } catch (e) {
          if (!groupRefusal(e)) throw e;
          hold = "over_half";
        }
      }
    }
    // #412: a whole read whose hold differs from the snooze's (another member
    // list, or the same list held for another reason) ends the snooze, as
    // does `until` passing; the sweep below then holds (unsnoozed) or
    // releases as usual. With no hold, the list changed unless some reason
    // gives the snooze's hash.
    const hash = hold ? await memberListHash(seen, hold) : null;
    let snoozedAt = snoozeRow ? Number(snoozeRow.at) : null;
    if (snoozeRow && snoozedAt !== null) {
      const was = String(snoozeRow.hash);
      const changed =
        !w.partial &&
        (hash !== null
          ? was !== hash
          : !(
              await Promise.all(HOLD_WHYS.map((y) => memberListHash(seen, y)))
            ).includes(was));
      const why: HeldSnoozeEnd | null = changed
        ? "group_changed"
        : now >= Number(snoozeRow.until)
          ? "expired"
          : null;
      if (why) {
        await this.endSnooze(w.target, snoozedAt, why);
        snoozedAt = null;
      }
    }
    // Consecutive reconciles that couldn't read the group.
    const runs =
      lane === "rec"
        ? w.refused
          ? Number(refusedRow?.runs ?? 0) + 1
          : 0
        : Number(refusedRow?.runs ?? 0);
    const refusedSince = refusedRow ? Number(refusedRow.since) : now;
    const unreadable = runs >= CONSECUTIVE_REFUSALS;
    const pre: D1PreparedStatement[] = [];
    const since = prior ? Number(prior.since) : now;
    // Released: a sweep that read the whole group and held nothing (or a
    // readable group that was surfaced as unreadable).
    const release =
      !!prior &&
      !hold &&
      ((prior.kind === "sweep" && !w.partial) ||
        (prior.kind === "unreadable" && !w.refused && lane === "rec"));
    // The snoozed hold ended (released, or now unreadable): so does its snooze.
    if (snoozedAt !== null && !hold && (release || unreadable)) {
      await this.endSnooze(w.target, snoozedAt, "released");
      snoozedAt = null;
    }
    if (hold) {
      if (!prior)
        pre.push(
          audit(
            this.env,
            "directory.sweep.held",
            { type: "group", id: w.target },
            SYNC,
            {
              detail: { why: hold, wouldRemove: removed.length, members: had },
            },
          ),
        );
      await this.writeHealth((h) => ({
        ...h,
        held: [
          ...h.held.filter((x) => x.groupId !== w.target),
          {
            groupId: w.target,
            email,
            name: email,
            wouldRemove: removed.length,
            members: had,
            since: new Date(since).toISOString(),
            // withSnoozes (writeHealth) fills both from the snoozed table.
            snoozedUntil: null,
            snoozeReason: null,
          },
        ],
      }));
      logInfo("directory_sweep_held", { why: hold });
    } else if (unreadable) {
      // Surfaced to the owner as a held entry that removes nobody.
      if (prior?.kind !== "unreadable")
        pre.push(
          audit(
            this.env,
            "directory.sweep.held",
            { type: "group", id: w.target },
            SYNC,
            { detail: { why: "unreadable", runs, members: had } },
          ),
        );
      await this.writeHealth((h) => ({
        ...h,
        held: [
          ...h.held.filter((x) => x.groupId !== w.target),
          {
            groupId: w.target,
            email,
            name: email,
            wouldRemove: 0,
            members: had,
            since: new Date(refusedSince).toISOString(),
            snoozedUntil: null,
            snoozeReason: null,
          },
        ],
      }));
    }
    const wouldRemove = removed.length;
    if (hold) removed = [];
    // Read whole: the finish recompute may lower flags from its rows
    // (RESTRICTED_ALL). A 404 counts only when the group is known gone
    // (DELETE_GROUP this run) or the owner confirmed its removal: a
    // transient 404 on a group with no rows yet must lift nobody.
    const gone = !hold && (run.deletedGroups.includes(email) || confirmOk);
    if (!w.partial && (!w.missing || gone))
      run.read = [
        ...(run.read ?? []).filter(([g]) => g !== w.target),
        [w.target, w.startedAt ?? run.startedAt],
      ];
    else
      run.blocked = [
        ...(run.blocked ?? []).filter(([g]) => g !== w.target),
        [
          w.target,
          hold
            ? "held"
            : w.refused
              ? "refused"
              : w.missing
                ? "not_found"
                : "partial",
        ],
      ];
    await this.apply(w.target, added, removed, pre);
    if (release)
      await this.writeHealth((h) => ({
        ...h,
        held: h.held.filter((x) => x.groupId !== w.target),
      }));
    return {
      status: "done",
      called,
      tx: () => {
        this.sql.exec(
          "delete from seen where lane = ? and target = ?",
          lane,
          w.target,
        );
        if (lane === "rec") {
          if (runs > 0)
            this.sql.exec(
              `insert into refused (group_id, runs, since) values (?, ?, ?)
                on conflict (group_id) do update set runs = excluded.runs`,
              w.target,
              runs,
              refusedSince,
            );
          else
            this.sql.exec("delete from refused where group_id = ?", w.target);
        }
        // `confirmed_at is ?` keeps a click that landed during this sweep.
        if (hold)
          this.sql.exec(
            `insert into held (group_id, since, kind, would, hash) values (?, ?, 'sweep', ?, ?)
              on conflict (group_id) do update set kind = 'sweep',
                would = excluded.would, hash = excluded.hash,
                confirmed_at = case when held.confirmed_at is ? then null
                  else held.confirmed_at end`,
            w.target,
            since,
            wouldRemove,
            hash,
            clicked,
          );
        else if (unreadable && !release)
          this.sql.exec(
            `insert into held (group_id, since, kind, would) values (?, ?, 'unreadable', 0)
              on conflict (group_id) do update set kind = 'unreadable', would = 0,
                hash = null, confirmed_at = null`,
            w.target,
            refusedSince,
          );
        else if (release)
          this.sql.exec(
            "delete from held where group_id = ? and confirmed_at is ?",
            w.target,
            clicked,
          );
        else if (clicked !== null)
          this.sql.exec(
            "update held set confirmed_at = null where group_id = ? and confirmed_at is ?",
            w.target,
            clicked,
          );
        // No sweep hold left, so no snooze of one either (an RPC's written
        // while this sweep ran included).
        if (!hold && (release || unreadable))
          this.sql.exec("delete from snoozed where group_id = ?", w.target);
      },
    };
  }

  /**
   * A group's member diff (applyGroupDiff, T14): directory_members, the
   * restriction flags and the synced space roles in one batch gated on the
   * epoch, then the sockets of the narrowed and newly capped close.
   */
  private async apply(
    groupId: string,
    added: string[],
    removed: string[],
    pre: D1PreparedStatement[],
  ) {
    await applyGroupDiff(this.env, groupId, added, removed, SYNC, {
      pre,
      guard: () => this.guard(),
      now: this.now,
      ctx: this.ctx,
    });
  }

  /**
   * The reconcile's full restricted_sync recompute (RESTRICTED_ALL); the
   * newly capped lose their live sockets.
   */
  private async recomputeRestricted(run: Run, now: number) {
    this.guard();
    await this.liftsPaused(run, now);
    const [{ results }] = await this.env.DB.batch<{ id: string; r: number }>([
      stmt(this.env.DB, RESTRICTED_ALL).bind(
        JSON.stringify(run.read ?? []),
        Number.MAX_SAFE_INTEGER,
        CREATED_SKEW_MS,
      ),
      stmt(this.env.DB, REVOKE_RESTRICTED_WATCHES),
      stmt(this.env.DB, RELEASE_RESTRICTED_CREDITS),
    ]);
    const capped = results.filter((x) => x.r === 1).map((x) => x.id);
    if (results.length)
      logInfo("directory_restricted_recomputed", {
        changed: results.length,
        capped: capped.length,
      });
    // Never guarded: the update committed.
    await revokeUsersLive(
      this.env,
      capped,
      "directory restriction recomputed",
      this.ctx,
    );
  }

  /**
   * Which restricted groups keep this reconcile from lifting (every one not
   * read whole: RESTRICTED_ALL's rule), into health; the owners get one
   * alert per pause once it has lasted ALERT_AFTER_MS, as for an outage.
   */
  private async liftsPaused(run: Run, now: number) {
    const { results } = await stmt(this.env.DB, RESTRICTED_IDS).all<{
      group_id: string;
    }>();
    const read = new Set((run.read ?? []).map(([g]) => g));
    const why = new Map(run.blocked ?? []);
    const paused: LiftPaused[] = results
      .filter((r) => !read.has(r.group_id))
      .map((r) => ({
        groupId: r.group_id,
        reason: why.get(r.group_id) ?? "not_read",
      }));
    let alert = false;
    await this.writeHealth((h) => {
      if (!paused.length)
        return {
          ...h,
          liftsPaused: [],
          liftsPausedSince: null,
          liftsAlertedAt: null,
        };
      const since = h.liftsPausedSince ?? now;
      alert = h.liftsAlertedAt === null && now - since >= ALERT_AFTER_MS;
      return {
        ...h,
        liftsPaused: paused,
        liftsPausedSince: since,
        liftsAlertedAt: alert ? now : h.liftsAlertedAt,
      };
    });
    if (paused.length)
      logWarn("directory_lifts_paused", undefined, { groups: paused.length });
    if (alert) {
      this.guard();
      await this.alertOwners("lifts_paused");
    }
  }

  // ------------------------------------------------------------ health

  /** Writes f(health) when it differs (re-read first: never a stale copy). */
  private async writeHealth(f: (h: Health) => Health) {
    const h = await readHealth(this.env);
    const out = putHealth(this.env, h, this.withSnoozes(f(h)));
    if (out.length) {
      this.guard();
      await this.env.DB.batch(out);
    }
  }

  /**
   * A run finished. Frozen (`groups` false) it polled user status but read
   * no group: lastSuccessAt (and staleAt from it) keeps the last run that
   * read groups, and an install that never had one stays "never", not ok
   * (P3 T15).
   */
  private async succeed(run: Run, now: number, groups: boolean) {
    this.guard();
    const lane = run.lane;
    const nextFast = now + FAST_MS;
    const nextRec =
      lane === "rec"
        ? now + RECONCILE_MS
        : (this.get<number>("next.reconcile") ?? now);
    await this.writeHealth((h) => {
      const lanes = { ...h.lanes, [lane]: null };
      const other = lane === "fast" ? lanes.rec : lanes.fast;
      // The other lane still failing: stay unhealthy (banner, email, state).
      if (other !== null) return { ...h, lanes };
      // lastSuccessAt at most hourly while healthy: no write per fast tick.
      const state = groups || h.lastSuccessAt !== null ? "ok" : "never";
      const stamp =
        h.state !== state ||
        (groups &&
          (h.lastSuccessAt === null || now - h.lastSuccessAt >= RECONCILE_MS));
      return {
        ...h,
        state,
        unhealthySince: null,
        lastSuccessAt: stamp && groups ? now : h.lastSuccessAt,
        lastError: null,
        // Frozen: no stamp, but each reconcile still moves the next run (hourly).
        nextRunAt:
          stamp || (!groups && lane === "rec")
            ? Math.min(nextFast, nextRec)
            : h.nextRunAt,
        alertedAt: null,
        customerMismatch: null,
        backoffN: 0,
        failState: null,
        lanes,
        staleAt: null,
      };
    });
    this.storage.transactionSync(() => {
      if (lane === "fast") this.put("next.fast", nextFast);
      else this.put("next.reconcile", nextRec);
      const left = this.reasons().filter((r) => !run.reasons.includes(r));
      this.put("reasons", left);
      for (const k of [`retryAt.${lane}`, `backoff.${lane}`, `failAt.${lane}`])
        this.del(k);
    });
  }

  /** Records a lane's failure (re-reading health); resolves to its retry time. */
  private async fail(lane: Lane, e: SyncError, now: number): Promise<number> {
    const h = await readHealth(this.env);
    this.guard();
    const n =
      e.state === "backoff"
        ? (this.get<number>(`backoff.${lane}`) ?? 0) + 1
        : 0;
    const delay = e.state === "backoff" ? backoffMs(n) : RETRY_HOURLY_MS;
    const retryAt = now + delay;
    if (e.state !== "backoff" || e.code === "google_http_401") this.dropToken();
    this.put(`retryAt.${lane}`, retryAt);
    this.put(`backoff.${lane}`, n);
    this.put(`failAt.${lane}`, now);
    const since = h.unhealthySince ?? now;
    // Audited once per lane per outage (never on every retry).
    const entering = h.lanes[lane] !== e.state;
    let alertedAt = h.alertedAt;
    const why: DirectoryAlert | null =
      e.state === "scope_missing" && entering
        ? "scope_missing"
        : alertedAt === null && now - since >= ALERT_AFTER_MS
          ? "unhealthy"
          : null;
    if (why) alertedAt = now;
    const { h: next, became } = markStale(
      {
        ...h,
        state:
          h.lastSuccessAt === null && e.state === "backoff" ? "never" : e.state,
        unhealthySince: since,
        lastError: { at: now, message: e.code },
        nextRunAt: retryAt,
        alertedAt,
        backoffN: n,
        failState: e.state,
        lanes: { ...h.lanes, [lane]: e.state },
      },
      now,
    );
    this.guard();
    await this.env.DB.batch([
      ...putHealth(this.env, h, next),
      ...(became ? [staleAudit(this.env, next)] : []),
      ...(entering
        ? [
            audit(
              this.env,
              "directory.sync.failed",
              { type: "directory", id: "google" },
              SYNC,
              { detail: { state: e.state, code: e.code, lane } },
            ),
          ]
        : []),
    ]);
    logWarn("directory_sync_failed", e, { state: e.state, lane });
    if (why) {
      this.guard();
      await this.alertOwners(why);
    }
    return retryAt;
  }

  /** A token or listing from another customer (or none): fail closed. */
  private async mismatch(
    expected: string,
    actual: string,
    now: number,
  ): Promise<number> {
    const h = await readHealth(this.env);
    this.guard();
    const entering = h.state !== "customer_mismatch";
    const retryAt = now + RETRY_HOURLY_MS;
    this.storage.transactionSync(() => {
      for (const l of LANES) this.put(`retryAt.${l}`, retryAt);
      this.del("reasons");
      this.del("run.fast");
      this.del("run.rec");
    });
    const { h: next, became } = markStale(
      {
        ...h,
        state: "customer_mismatch",
        unhealthySince: h.unhealthySince ?? now,
        lastError: { at: now, message: "customer_mismatch" },
        nextRunAt: retryAt,
        customerMismatch: { expected, actual },
        alertedAt: entering ? now : h.alertedAt,
        failState: "customer_mismatch",
        lanes: { fast: "customer_mismatch", rec: "customer_mismatch" },
      },
      now,
    );
    this.guard();
    await this.env.DB.batch([
      ...putHealth(this.env, h, next),
      ...(became ? [staleAudit(this.env, next)] : []),
      ...(entering
        ? [
            audit(
              this.env,
              "directory.sync.failed",
              { type: "directory", id: "google" },
              SYNC,
              { detail: { state: "customer_mismatch", expected, actual } },
            ),
          ]
        : []),
    ]);
    logWarn("directory_customer_mismatch");
    if (entering) {
      // Synced users now fail closed (T18: getUser and the content load), so
      // their live sockets close too: one page of revokeFanoutCap here, the
      // rest one page per alarm (tick) until every synced user is signalled.
      // Never guarded: the state committed.
      this.put(CLOSE_KEY, "");
      const ids = await this.syncedPage();
      await revokeUsersLive(this.env, ids ?? [], "directory customer_mismatch");
      this.guard();
      await this.alertOwners("customer_mismatch");
      // A D1 error: back off, then the tick retries the page.
      if (ids === null) return now + BACKOFF_MIN_MS;
    }
    return this.get<string>(CLOSE_KEY) !== null ? now : retryAt;
  }

  /**
   * The next page (revokeFanoutCap, the invocation's subrequest share) of
   * active synced users after the close cursor, advancing it. The cursor is
   * dropped after the last page, and as soon as the state is no longer
   * customer_mismatch (a reconnect, a reset or a success: the query then
   * returns nothing). Null on a D1 error (the cursor stays; the caller backs
   * off and the next alarm retries).
   */
  private async syncedPage(): Promise<string[] | null> {
    const after = this.get<string>(CLOSE_KEY);
    if (after === null) return [];
    const cap = revokeFanoutCap(this.env);
    try {
      const { results } = await stmt(this.env.DB, SYNCED_PAGE)
        .bind(after, cap)
        .all<{ id: string }>();
      const ids = results.map((r) => r.id);
      const last = ids[ids.length - 1];
      if (ids.length < cap || last === undefined) this.del(CLOSE_KEY);
      else this.put(CLOSE_KEY, last);
      return ids;
    } catch (err) {
      logError("directory_mismatch_close", err);
      return null;
    }
  }

  private async alertOwners(why: DirectoryAlert) {
    await alertOwners(this.env, why);
  }
}
