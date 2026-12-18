// The hosted membership index (open-artifacts-cloud#849 Slice 3). A hosted
// install tells the platform which people it has, so the MCP gateway can show
// a person the workspaces they belong to after one sign-in. The index is a
// pointer, never authority: every gateway call is admitted again by this
// install (mcp/gateway-entry.ts).
//
// - The platform never receives an address. The install sends only
//   h1 = HMAC-SHA256(MEMBER_HASH_KEY, "oa-member-v1:" + normalized address),
//   lowercase hex; the platform stores a second HMAC of h1.
// - Triggers on `users` (migration 0097) queue the address a change touched.
//   The drain resolves each queued address against the live row and sends one
//   delta; a full sync (once a day, on the cron tick) repairs any drift.
// - Rides the LoginGate (ctx.props.LOGIN) like the opt-out list. Inert unless
//   HOSTED=1 with a gate, BROKER_SIGNING_KEY and MEMBER_HASH_KEY, and never
//   throws into the request path.
import { normalizeEmail } from "@oa/auth-core";
import {
  MEMBER_SYNC_MAX_ENTRIES,
  MEMBER_SYNC_PATH,
  MemberSyncResponseSchema,
  type MemberSyncUpsert,
} from "@oa/provisioning-contract/members";
import { loginGate } from "../auth/broker-transport.js";
import { authProviders } from "../auth/sign-in.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { logInfo, logWarn } from "../log.js";
import { LoginGateError, loginGateCall } from "./login-gate.js";

export const MEMBER_FULL_AT_KEY = "members.index.full_at";
export const MEMBER_BACKOFF_KEY = "members.index.backoff_until";
export const MEMBER_FULL_KEY = "members.index.full";

/** A full sync is due when the last completed one is older than this. */
export const FULL_SYNC_EVERY_MS = 24 * 3_600_000;
/** A full sync that has not moved for this long is abandoned. */
export const FULL_LEASE_MS = 10 * 60_000;
/** A refusal by the gate (404, gate_refused): back off this long. */
export const GATE_BACKOFF_MS = 3_600_000;
/** A 429: back off this long (full-sync progress is kept). */
export const RATE_BACKOFF_MS = 10 * 60_000;
/** At most this many delta batches in one drain. */
export const MAX_DELTA_BATCHES = 5;
/** At most this many full pages, or this long, in one tick. */
export const MAX_FULL_PAGES_PER_TICK = 4;
export const MAX_FULL_MS_PER_TICK = 12_000;

/**
 * h1 = HMAC-SHA256(key = UTF-8 bytes of MEMBER_HASH_KEY, msg = "oa-member-v1:"
 * + normalized address), lowercase hex. The caller normalizes (auth-core
 * normalizeEmail, no Gmail folding). Same value the gateway computes.
 */
export async function memberHash1(
  key: string,
  normalizedEmail: string,
): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    k,
    enc.encode(`oa-member-v1:${normalizedEmail}`),
  );
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The user row the index reads. */
export type IndexRow = {
  id?: string;
  role: string;
  status: string;
  restrictedManual: number;
  restrictedSync: number;
  lastSeenAt: number | null;
  erasedAt: number | null;
};

const ROLES = new Set(["owner", "admin", "member"]);

/**
 * What a row is sent as: null (a remove) unless it is indexable (D7): role
 * owner, admin or member, not removed, not erased, and it has signed in to
 * this install directly at least once. A pending invite is never indexed.
 */
export function indexEntryOf(
  row: IndexRow | null | undefined,
): Pick<MemberSyncUpsert, "role" | "status"> | null {
  if (!row) return null;
  if (!ROLES.has(row.role)) return null;
  if (row.status === "removed" || row.erasedAt !== null) return null;
  if (row.lastSeenAt === null) return null;
  if (row.status === "suspended")
    return { role: row.role as MemberSyncUpsert["role"], status: "suspended" };
  if (row.status !== "active") return null;
  return {
    role: row.role as MemberSyncUpsert["role"],
    status:
      row.restrictedManual !== 0 || row.restrictedSync !== 0
        ? "restricted"
        : "active",
  };
}

/** The sign-in methods this install offers that the gateway knows about. */
export function offeredMethods(env: Env): ("google" | "email")[] {
  const ids = new Set(authProviders(env).providers.map((p) => p.id));
  const out: ("google" | "email")[] = [];
  if (ids.has("google")) out.push("google");
  if (ids.has("email")) out.push("email");
  return out;
}

/** Whether this invocation can sync at all (no D1 read). */
export function memberIndexReady(env: Env): boolean {
  return (
    env.HOSTED === "1" &&
    loginGate() !== null &&
    Boolean(env.BROKER_SIGNING_KEY?.trim()) &&
    Boolean(env.MEMBER_HASH_KEY?.trim())
  );
}

/** Rows an install that keeps no index drops from the outbox per cron tick. */
const PURGE_BATCH = 1000;

const READ_SETTING = "select value from settings where key = ?1";
const WRITE_SETTING = `insert into settings (key, value) values (?1, ?2)
  on conflict (key) do update set value = excluded.value`;
const DELETE_SETTING = "delete from settings where key = ?1";

async function readSetting(env: Env, key: string): Promise<string | null> {
  const r = await stmt(env.DB, READ_SETTING)
    .bind(key)
    .first<{ value: string }>();
  return r?.value ?? null;
}

const writeSetting = (env: Env, key: string, value: string) =>
  stmt(env.DB, WRITE_SETTING).bind(key, value).run();

async function readNumber(env: Env, key: string): Promise<number | null> {
  const v = await readSetting(env, key);
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** The in-flight full sync, kept between ticks. `after` is the keyset cursor (last user id sent). */
type FullState = {
  gen: string;
  page: number;
  after: string;
  lease_until: number;
};

async function readFull(env: Env): Promise<FullState | null> {
  const v = await readSetting(env, MEMBER_FULL_KEY);
  if (v === null) return null;
  try {
    const s = JSON.parse(v) as Partial<FullState>;
    if (
      typeof s.gen === "string" &&
      typeof s.page === "number" &&
      typeof s.after === "string" &&
      typeof s.lease_until === "number"
    )
      return s as FullState;
  } catch {
    // Unreadable: treated as none; a new sync starts.
  }
  return null;
}

/** What the platform's answer means for the next trigger. */
async function noteFailure(env: Env, e: unknown, now: number): Promise<void> {
  if (e instanceof LoginGateError) {
    if (e.status === 404 || e.why === "gate_refused") {
      await writeSetting(
        env,
        MEMBER_BACKOFF_KEY,
        String(now + GATE_BACKOFF_MS),
      );
      logWarn("member_index_backoff", undefined, { why: "gate" });
      return;
    }
    if (e.status === 429) {
      await writeSetting(
        env,
        MEMBER_BACKOFF_KEY,
        String(now + RATE_BACKOFF_MS),
      );
      logWarn("member_index_backoff", undefined, { why: "rate" });
      return;
    }
    logWarn("member_index_retry", undefined, { why: e.why });
    return;
  }
  logWarn("member_index_retry", undefined, { why: "error" });
}

const ROW_BY_EMAIL = `select role, status, restricted_manual as restrictedManual,
    restricted_sync as restrictedSync, last_seen_at as lastSeenAt, erased_at as erasedAt
  from users where email = ?1 limit 1`;

type OutboxEmail = { email: string; maxId: number };

const NEXT_OUTBOX = `select email, max(id) as maxId from member_index_outbox
  group by email order by max(id) limit ?1`;
const DELETE_OUTBOX =
  "delete from member_index_outbox where email = ?1 and id <= ?2";

/** One delta batch. Returns false when the outbox was empty or the send failed. */
async function deltaBatch(
  env: Env,
  now: number,
  limit = MEMBER_SYNC_MAX_ENTRIES,
): Promise<boolean> {
  const key = env.MEMBER_HASH_KEY?.trim() ?? "";
  const queued =
    (await stmt(env.DB, NEXT_OUTBOX).bind(limit).all<OutboxEmail>()).results ??
    [];
  if (queued.length === 0) return false;
  const upserts = new Map<string, MemberSyncUpsert>();
  const removes = new Set<string>();
  const bad: OutboxEmail[] = [];
  for (const q of queued) {
    const address = normalizeEmail(q.email);
    if (!address) {
      bad.push(q);
      continue;
    }
    const row = await stmt(env.DB, ROW_BY_EMAIL)
      .bind(address)
      .first<IndexRow>();
    const h1 = await memberHash1(key, address);
    const entry = indexEntryOf(row);
    if (entry) {
      removes.delete(h1);
      upserts.set(h1, { h1, ...entry });
    } else if (!upserts.has(h1)) {
      removes.add(h1);
    }
  }
  if (bad.length > 0) {
    // Never sent and never blocks the others; only a fixed word is logged.
    await env.DB.batch(
      bad.map((b) => stmt(env.DB, DELETE_OUTBOX).bind(b.email, b.maxId)),
    );
    logInfo("member_index_skip", { why: "bad_address", n: bad.length });
  }
  if (upserts.size + removes.size === 0) return bad.length > 0;
  try {
    const out = MemberSyncResponseSchema.safeParse(
      await loginGateCall(env, MEMBER_SYNC_PATH, {
        mode: "delta",
        gen: null,
        page: null,
        last: null,
        methods: offeredMethods(env),
        upserts: [...upserts.values()],
        removes: [...removes],
      }),
    );
    if (!out.success) throw new LoginGateError("bad_answer");
  } catch (e) {
    await noteFailure(env, e, now);
    return false;
  }
  // A row re-queued during the send has a higher id and survives.
  const sent = queued.filter((q) => normalizeEmail(q.email) !== null);
  await env.DB.batch(
    sent.map((q) => stmt(env.DB, DELETE_OUTBOX).bind(q.email, q.maxId)),
  );
  return true;
}

/** Whether the sync may run now (no backoff, no live full-sync lease for a delta). */
async function backedOff(env: Env, now: number): Promise<boolean> {
  const until = await readNumber(env, MEMBER_BACKOFF_KEY);
  return until !== null && now < until;
}

/**
 * Drains the outbox as deltas, at most MAX_DELTA_BATCHES per run. Skipped
 * entirely while a full sync's lease is live (a delta remove must not race a
 * full page read earlier). Never throws.
 */
export async function drainMemberDelta(
  env: Env,
  now: () => number = Date.now,
): Promise<void> {
  try {
    if (!memberIndexReady(env)) return;
    const waiting = await stmt(
      env.DB,
      "select 1 as x from member_index_outbox limit 1",
    ).first();
    if (!waiting) return;
    if (await backedOff(env, now())) return;
    const full = await readFull(env);
    if (full && full.lease_until > now()) return;
    for (let i = 0; i < MAX_DELTA_BATCHES; i++) {
      if (!(await deltaBatch(env, now()))) break;
    }
  } catch (e) {
    logWarn("member_index_failed", e);
  }
}

// D7: indexable rows, by user id (keyset).
const FULL_PAGE = `select id, email, role, status, restricted_manual as restrictedManual,
    restricted_sync as restrictedSync, last_seen_at as lastSeenAt, erased_at as erasedAt
  from users
  where id > ?1 and role in ('owner', 'admin', 'member') and status in ('active', 'suspended')
    and erased_at is null and last_seen_at is not null
  order by id limit ${MEMBER_SYNC_MAX_ENTRIES + 1}`;

const newGen = () =>
  [...crypto.getRandomValues(new Uint8Array(8))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** Sends full pages until the budget is spent or the sync is done. */
async function fullSync(
  env: Env,
  now: () => number,
  start: FullState,
  maxPages = MAX_FULL_PAGES_PER_TICK,
): Promise<void> {
  const key = env.MEMBER_HASH_KEY?.trim() ?? "";
  const began = now();
  let state = start;
  let restarted = false;
  for (let pages = 0; pages < maxPages; ) {
    if (now() - began >= MAX_FULL_MS_PER_TICK) break;
    const rows =
      (
        await stmt(env.DB, FULL_PAGE).bind(state.after).all<
          IndexRow & {
            id: string;
            email: string;
          }
        >()
      ).results ?? [];
    const last = rows.length <= MEMBER_SYNC_MAX_ENTRIES;
    const page = rows.slice(0, MEMBER_SYNC_MAX_ENTRIES);
    const upserts = new Map<string, MemberSyncUpsert>();
    for (const r of page) {
      const address = normalizeEmail(r.email);
      const entry = indexEntryOf(r);
      if (!address || !entry) continue;
      const h1 = await memberHash1(key, address);
      upserts.set(h1, { h1, ...entry });
    }
    let done = false;
    try {
      const out = MemberSyncResponseSchema.safeParse(
        await loginGateCall(env, MEMBER_SYNC_PATH, {
          mode: "full",
          gen: state.gen,
          page: state.page,
          last,
          methods: offeredMethods(env),
          upserts: [...upserts.values()],
          removes: [],
        }),
      );
      if (!out.success) throw new LoginGateError("bad_answer");
      // The final page must be acknowledged as done.
      if (last && !("done" in out.data && out.data.done))
        throw new LoginGateError("bad_answer");
      done = last;
    } catch (e) {
      if (
        e instanceof LoginGateError &&
        e.status === 409 &&
        e.code === "sync_out_of_order" &&
        !restarted
      ) {
        // Restart with a new gen, once per tick.
        restarted = true;
        state = {
          gen: newGen(),
          page: 0,
          after: "",
          lease_until: now() + FULL_LEASE_MS,
        };
        await writeSetting(env, MEMBER_FULL_KEY, JSON.stringify(state));
        continue;
      }
      await noteFailure(env, e, now());
      return;
    }
    pages++;
    if (done) {
      await env.DB.batch([
        stmt(env.DB, WRITE_SETTING).bind(MEMBER_FULL_AT_KEY, String(now())),
        stmt(env.DB, DELETE_SETTING).bind(MEMBER_FULL_KEY),
      ]);
      logInfo("member_index_full_done", { pages: state.page + 1 });
      return;
    }
    state = {
      gen: state.gen,
      page: state.page + 1,
      after: page[page.length - 1]?.id ?? state.after,
      lease_until: now() + FULL_LEASE_MS,
    };
    await writeSetting(env, MEMBER_FULL_KEY, JSON.stringify(state));
  }
}

/**
 * The cron tick (oa:directory-sync): drains the outbox, then runs or resumes
 * the daily full sync. Never throws.
 */
export async function memberIndexTick(
  env: Env,
  now: () => number = Date.now,
  fixedMaintenance = false,
): Promise<void> {
  try {
    if (!memberIndexReady(env)) {
      // No index is kept here, so nothing drains the outbox: its addresses must
      // not pile up. The first full sync after the index is enabled repairs it.
      await stmt(
        env.DB,
        `delete from member_index_outbox where id in
           (select id from member_index_outbox order by id limit ${PURGE_BATCH})`,
      ).run();
      return;
    }
    if (await backedOff(env, now())) return;
    let full = await readFull(env);
    // An expired lease means the sync was abandoned: a new gen starts below.
    if (full && full.lease_until <= now()) {
      await stmt(env.DB, DELETE_SETTING).bind(MEMBER_FULL_KEY).run();
      full = null;
    }
    if (!full) {
      // The fixed cron frame already checked backoff/full ownership above.
      // One address and one page keep its complete cold suffix within40.
      if (fixedMaintenance) await deltaBatch(env, now(), 1);
      else await drainMemberDelta(env, now);
      if (await backedOff(env, now())) return;
      const outbox = await stmt(
        env.DB,
        "select 1 as x from member_index_outbox limit 1",
      ).first();
      if (outbox) return;
      const at = await readNumber(env, MEMBER_FULL_AT_KEY);
      if (at !== null && now() - at < FULL_SYNC_EVERY_MS) return;
      full = {
        gen: newGen(),
        page: 0,
        after: "",
        lease_until: now() + FULL_LEASE_MS,
      };
      await writeSetting(env, MEMBER_FULL_KEY, JSON.stringify(full));
    } else {
      full = { ...full, lease_until: now() + FULL_LEASE_MS };
      await writeSetting(env, MEMBER_FULL_KEY, JSON.stringify(full));
    }
    await fullSync(
      env,
      now,
      full,
      fixedMaintenance ? 1 : MAX_FULL_PAGES_PER_TICK,
    );
  } catch (e) {
    logWarn("member_index_failed", e);
  }
}

/** After a write that may have changed a member: drain in waitUntil. Never throws. */
export function memberIndexKick(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
): void {
  if (!memberIndexReady(env)) return;
  const p = drainMemberDelta(env);
  if (ctx) ctx.waitUntil(p);
}
