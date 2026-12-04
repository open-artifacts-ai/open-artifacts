import { newId, planOf } from "@oa/shared";
import { logAuth } from "../auth/audit.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logError } from "../log.js";
import type { GoneReason } from "./do.js";
import { drainerStub } from "./presence.js";
import {
  closeRuntimeTargets,
  MAX_CLOSE,
  REVOKE_PAGE,
  revokeFanoutCap,
  revokeGrantsResult,
  revokeUserLiveResult,
  type TargetResult,
} from "./revoke.js";

// #1499, "Revocation" of the share-row contract. A write that shrinks access
// inserts who and what to close into `revoke_outbox` in its own batch, before
// it mutates anything. This file drains it:
// - the request drains right after the commit (in waitUntil);
// - the drainer (the UserPresence DO named REVOKE_DRAINER) holds a pending
//   marker and an alarm that was set BEFORE the batch, so a request that dies
//   after the commit, or an alarm that fires before a slow batch commits, is
//   still drained within DRAIN_RETRY_MS of the commit;
// - each alarm run drains one budget; only acknowledged entries are deleted;
// - the daily cron drains what is left and logs `revoke_outbox_stale`.

type Ctx = Pick<ExecutionContext, "waitUntil">;

/** The drainer DO's name: a UserPresence instance that is no user's (ids are base58). */
export const REVOKE_DRAINER = "~revoke";
/** The retry target: the next alarm after a write or a run that left entries. */
export const DRAIN_RETRY_MS = 30_000;
/**
 * A pending marker older than this is cleared after one last drain: the
 * socket lifetime, so every socket opened before the write has ended.
 */
export const PENDING_MAX_AGE_MS = 10 * 60_000;
/** An entry older than this after the daily drain means a broken drainer. */
export const STALE_AFTER_MS = 10 * 60_000;
/**
 * Targets one drain run closes in all: users (revokeFanoutCap) plus pages
 * (MAX_CLOSE), within the invocation's subrequest budget (Workers Free 50,
 * Paid 1000) after the run's own D1 and DO calls.
 */
export const DRAIN_TARGETS = { free: 40, paid: 500 } as const;
/** The reason of an entry for a guest whose last grant went: their sockets close and their OAuth grants are revoked. */
export const GUEST_LAPSE_REASON = "guest_lapse";
/**
 * People whose OAuth grants one drain run revokes (the `guest_lapse` entries):
 * each costs a listing and a revoke per grant against the store, so a run
 * takes few. The rest wait for the next alarm.
 */
export const GRANT_TARGETS = { free: 3, paid: 25 } as const;

export type DrainResult = {
  /** Targets whose close was acknowledged (their entries are deleted). */
  closed: number;
  /** Targets whose close failed (their entries stay, attempts + 1). */
  failed: number;
  /** Entries remain in the outbox after this run. */
  remaining: boolean;
};

type Entry = { id: string; kind: string; target: string; reason: string };

/** Why an entry's page close tells the sockets "deleted" (a trash) or "changed". */
const goneOf = (reason: string): GoneReason =>
  reason.endsWith("trash") ? "deleted" : "changed";

/**
 * Drains one budget of the outbox: users first, then pages, each oldest and
 * least-attempted first. Only entries whose close was acknowledged are
 * deleted; the rest stay with their attempts raised. Never throws.
 */
export async function drainRevokeOutbox(
  env: Env,
  now: number = Date.now(),
): Promise<DrainResult> {
  void now;
  const out: DrainResult = { closed: 0, failed: 0, remaining: false };
  try {
    const budget = DRAIN_TARGETS[planOf(env.PLAN)];
    const users = await pick(
      env,
      "user",
      Math.min(revokeFanoutCap(env), budget),
      "other",
    );
    const pages = await pick(
      env,
      "artifact",
      Math.max(0, Math.min(MAX_CLOSE, budget - uniq(users).length)),
    );
    // OAuth grants of lapsed guests: a few people per run (their own bound).
    const lapsed = await pick(
      env,
      "user",
      GRANT_TARGETS[planOf(env.PLAN)],
      "lapse",
    );
    const acked: string[] = [];
    const failed: string[] = [];
    const settle = (rs: TargetResult[], entries: Entry[]) => {
      const ok = new Map(rs.map((r) => [r.id, r.ok]));
      for (const e of entries) {
        // A target past the close cap has no result: it stays, untouched.
        const r = ok.get(e.target);
        if (r === true) acked.push(e.id);
        else if (r === false) failed.push(e.id);
      }
      for (const r of rs)
        if (r.ok) out.closed++;
        else out.failed++;
    };
    // Users: pages of REVOKE_PAGE concurrent calls, one page after another.
    const uids = uniq(users);
    const urs: TargetResult[] = [];
    for (let i = 0; i < uids.length; i += REVOKE_PAGE)
      urs.push(
        ...(await Promise.all(
          uids
            .slice(i, i + REVOKE_PAGE)
            .map((id) => revokeUserLiveResult(env, id, "access changed")),
        )),
      );
    settle(urs, users);
    // A lapsed guest: sockets and OAuth grants, both acknowledged to settle.
    const lrs: TargetResult[] = [];
    for (const id of uniq(lapsed)) {
      const sockets = await revokeUserLiveResult(env, id, "guest removed");
      const grants = await revokeGrantsResult(env, id);
      lrs.push({ id, ok: sockets.ok && grants.ok });
    }
    settle(lrs, lapsed);
    // Pages, grouped by what the sockets are told (a trash says "deleted").
    for (const gone of ["deleted", "changed"] as const) {
      const group = pages.filter((e) => goneOf(e.reason) === gone);
      if (!group.length) continue;
      const rs = await closeRuntimeTargets(
        env,
        uniq(group),
        gone === "deleted" ? "artifact deleted" : "access changed",
        gone,
      );
      settle(rs, group);
    }
    await ack(env, acked, failed);
    out.remaining = await hasEntries(env);
  } catch (e) {
    logError("revoke_drain_failed", e);
    out.remaining = true;
  }
  return out;
}

const uniq = (es: Entry[]): string[] => [...new Set(es.map((e) => e.target))];

async function pick(
  env: Env,
  kind: string,
  limit: number,
  /** `lapse`: the guest-lapse entries only; `other`: all the rest. */
  which: "lapse" | "other" | "all" = "all",
): Promise<Entry[]> {
  if (limit <= 0) return [];
  const { results } = await env.DB.prepare(
    `select id, kind, target_id as target, reason from revoke_outbox
     where kind = ?1 and (?3 = 'all' or (?3 = 'lapse') = (reason = ?4))
     order by attempts, created_at, id limit ?2`,
  )
    .bind(kind, limit, which, GUEST_LAPSE_REASON)
    .all<Entry>();
  return results;
}

async function ack(env: Env, acked: string[], failed: string[]) {
  const stmts: D1PreparedStatement[] = [];
  if (acked.length)
    stmts.push(
      env.DB.prepare(
        "delete from revoke_outbox where id in (select value from json_each(?))",
      ).bind(JSON.stringify(acked)),
    );
  if (failed.length)
    stmts.push(
      env.DB.prepare(
        "update revoke_outbox set attempts = attempts + 1 where id in (select value from json_each(?))",
      ).bind(JSON.stringify(failed)),
    );
  if (stmts.length) await env.DB.batch(stmts);
}

async function hasEntries(env: Env): Promise<boolean> {
  return !!(await env.DB.prepare(
    "select 1 from revoke_outbox limit 1",
  ).first());
}

/**
 * The outbox rows a write that moves pages away captures, as statements to
 * put FIRST in its batch (before any mutating statement): every page in `ids`
 * as an `artifact` entry (the source audience includes people who read through
 * `all_members_role` and hold no row of their own), and the user grantees of
 * every row on every folder above those pages. A superset is safe: a
 * reconnect checks access again.
 */
export function captureMovedPages(
  env: Env,
  reason: string,
  ids: readonly string[],
  now: number = Date.now(),
  gate?: MoveGate,
): D1PreparedStatement[] {
  const json = JSON.stringify(ids);
  // The capture only happens for a page the move's own guarded update would
  // change: a refused move writes nothing, so it closes no one's socket. The
  // gate is that update's WHERE on `artifacts`, read before the update runs
  // and tied to each captured page (`a`), so a bulk move captures exactly
  // the pages its update will move, never the whole preselected list.
  // Its parameters follow ?1 to ?3 (anonymous `?` continue the numbering).
  const g = gate
    ? ` and exists (select 1 from artifacts where artifacts.id = a.id and (${gate.sql}))`
    : "";
  const extra = gate?.params ?? [];
  return [
    env.DB.prepare(
      `insert into revoke_outbox (id, kind, target_id, reason, created_at)
       select lower(hex(randomblob(16))), 'artifact', a.id, ?1, ?2
       from artifacts a where a.id in (select value from json_each(?3))${g}`,
    ).bind(reason, now, json, ...extra),
    env.DB.prepare(
      `insert into revoke_outbox (id, kind, target_id, reason, created_at)
       select lower(hex(randomblob(16))), 'user', g.id, ?1, ?2 from (
         select distinct u.id as id
         from artifacts a
         join folder_paths fp on fp.folder_id = a.folder_id
         join share_rows sr on sr.resource_kind = 'folder'
           and sr.resource_id = fp.ancestor_id and sr.grantee_kind = 'email'
         join users u on u.email = sr.grantee_id
         where a.id in (select value from json_each(?3))${g}) g`,
    ).bind(reason, now, json, ...extra),
  ];
}

/** The WHERE of a move's guarded update on `artifacts` (no table alias), with its parameters. */
export type MoveGate = { sql: string; params: unknown[] };

/**
 * Runs `write` (the batch that inserts outbox rows and mutates) with the
 * drainer's pending marker around it, then drains after the commit. The
 * marker and its alarm are acknowledged BEFORE the batch is sent: when the
 * drainer cannot take them the write is refused (503 `storage_unavailable`,
 * safe to retry) and nothing was sent, since a write without its wake-up
 * could leave a socket open past its bound. The marker is cleared whether the
 * batch committed or failed. With a `ctx` the drain runs in waitUntil;
 * without one it is awaited here, so nothing floats. Without the
 * USER_PRESENCE binding (an install with no presence DO, where sockets keep
 * only their TTL ceiling) there is no wake-up to arm: logged, and the write
 * goes on.
 */
export async function withRevokeDrain<T>(
  env: Env,
  ctx: Ctx | undefined,
  write: () => Promise<T>,
  opts: { drain?: boolean } = {},
): Promise<T> {
  const drainer = drainerStub(env);
  const writeId = newId();
  if (drainer) {
    try {
      await drainer.markPending(writeId);
    } catch (e) {
      logPending(e);
      // The marker may have been recorded before the failure: best-effort clear.
      await drainer.clearPending(writeId).catch(logPending);
      throw new ApiError(
        "storage_unavailable",
        "That could not be saved right now. Try again.",
      );
    }
  } else logError("presence_unbound", new Error("USER_PRESENCE is not bound"));
  let result: T;
  try {
    result = await write();
  } finally {
    if (drainer) await drainer.clearPending(writeId).catch(logPending);
  }
  // `drain: false`: a caller that loops (the cron's folder purge) drains once
  // itself, awaited, instead of floating one drain per write.
  if (opts.drain !== false) await requestDrain(env, ctx);
  return result;
}

const logPending = (e: unknown) => logError("revoke_pending_failed", e);

/** The request's own drain; a test swaps `run` to keep the alarm's drain apart. */
export const requestDrainer: {
  run: (env: Env) => Promise<DrainResult>;
} = { run: (env) => drainRevokeOutbox(env) };

/** Drains one budget now, in waitUntil when a context is given. Never throws. */
export function requestDrain(env: Env, ctx: Ctx | undefined): Promise<void> {
  const run = requestDrainer.run(env).then(
    () => undefined,
    (e) => logError("revoke_drain_failed", e),
  );
  if (ctx) {
    try {
      ctx.waitUntil(run);
      return Promise.resolve();
    } catch (e) {
      logError("revoke_drain_failed", e);
    }
  }
  return run;
}

/**
 * Drain runs the daily backstop makes in one invocation: a run costs about 5
 * D1 queries and the cron invocation's 50 (Workers Free) are shared by every
 * nightly task, so Free leaves the rest of a backlog to the alarm.
 */
export const BACKSTOP_RUNS = { free: 2, paid: 20 } as const;

/**
 * The daily cron's backstop: drains until the outbox is empty or a run makes
 * no progress (at most `maxRuns` runs, BACKSTOP_RUNS by plan), then logs an
 * alert-level
 * `revoke_outbox_stale` for any entry older than STALE_AFTER_MS. Returns the
 * number of entries left.
 */
export async function revokeOutboxBackstop(
  env: Env,
  now: number,
  maxRuns: number = BACKSTOP_RUNS[planOf(env.PLAN)],
): Promise<number> {
  for (let i = 0; i < maxRuns; i++) {
    const r = await drainRevokeOutbox(env, now);
    if (!r.remaining || r.closed === 0) break;
  }
  const stale = await env.DB.prepare(
    "select count(*) as n, min(created_at) as oldest from revoke_outbox where created_at < ?",
  )
    .bind(now - STALE_AFTER_MS)
    .first<{ n: number; oldest: number | null }>();
  if (stale && stale.n > 0)
    logAuth({
      evt: "revoke_outbox_stale",
      count: stale.n,
      oldestAgeMs: stale.oldest === null ? 0 : now - stale.oldest,
    });
  const left = await env.DB.prepare(
    "select count(*) as n from revoke_outbox",
  ).first<{ n: number }>();
  return left?.n ?? 0;
}
