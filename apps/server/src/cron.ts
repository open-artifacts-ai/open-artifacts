import { withBrokerProps } from "./auth/broker-transport.js";
import { usageTick } from "./billing/creators.js";
import { planNow, withPlanScope } from "./billing/features.js";
import { billingActive } from "./billing/plan.js";
import { reportSeats } from "./billing/seats.js";
import { billingTick } from "./billing/store.js";
import { withReadBudget, withRetries } from "./db/retry.js";
import { stmt } from "./db/stmt.js";
import { disconnectDirectory } from "./directory/connect.js";
import { expirePending } from "./directory/store.js";
import type { Env } from "./env.js";
import { logError, logInfo, logWarn } from "./log.js";
import { UPLOAD_MAINTENANCE_READY } from "./maintenance-capability.js";
import { oauthStoreMode } from "./mcp/oauth-store.js";
import { socketIndexStub } from "./runtime/presence.js";
import { reconcileHeld } from "./services/agent-requests.js";
import {
  backfillActivation,
  backfillFirstComment,
} from "./services/analytics.js";
import { reindexStale, sweepLostIndexJobs } from "./services/artifacts.js";
import { drainRunVersionFanout } from "./services/bus.js";
import { feedSync, kickSync, syncPausedFor } from "./services/directory.js";
import { pullEmailEvents } from "./services/email-events.js";
import { scanFirstComments } from "./services/first-comment-scan.js";
import {
  checkGithubAppPermissions,
  githubReadsConfigured,
} from "./services/github-app.js";
import type {
  MaintenanceJob,
  MaintenanceReport,
} from "./services/maintenance.js";
import { maintenanceBudget } from "./services/maintenance-budget.js";
import { checkLatestRelease } from "./services/release.js";
import { directoryMode } from "./services/spaces.js";
import { clearSuspended, markSuspended } from "./services/suspend.js";

/**
 * Platform system jobs (hosted). The platform calls an install's
 * scheduled() through its dispatch namespace binding with one of these as
 * `cron`. No HTTP route reaches them and no user credential is involved:
 * only a holder of a binding to this script can call scheduled(), and
 * Cloudflare's own cron triggers pass a cron expression (a hosted upload has
 * none; a self-hosted install has CRON), never an `oa:` name.
 */
export const SYSTEM_JOB_PREFIX = "oa:";
/**
 * Before a hosted install is deleted: the directory disconnect (revoke the
 * Google grant while this install still holds its keys, wipe, stop sync),
 * actor system. Idempotent; the mismatch tombstone rule applies. Resolves
 * when Google confirmed the revoke (or the grant was already invalid) and
 * the state is wiped, or when nothing is connected. Rejects, keeping every
 * key, when a revoke failed (transport error, 5xx, 429; audited
 * revoke_failed), when a consent landed after its reads (audited
 * late_consent_kept), or when it could not run (a D1 error), so the
 * platform retries.
 * Order: run it before the install leaves DIRECTORY_REGISTRY. The broker
 * answers an unknown install 401 for good, and the job then never resolves.
 * Rejects on every retry (permanent, needs an operator): no transport
 * configured, a token this install cannot decrypt, an install unknown to
 * the broker.
 */
export const DIRECTORY_DISCONNECT_CRON = "oa:directory-disconnect";

/**
 * Every 2 min (hosted): DirectorySync's alarm can't reach the directory
 * broker, so this tick asks it whether a run is due (its own stored timing)
 * and, if so, mints the access token through this invocation's
 * DIRECTORY_BROKER capability and hands over the token (services/directory.ts
 * feedSync). Resolves with nothing to do on a self-hosted install. Rejects
 * on a D1 or DO error.
 * The same tick also runs the bounded, windowed sweep for index and
 * thumbnail jobs a publish lost (sweepLostIndexJobs "tick"), in waitUntil
 * and registered first, so a feedSync rejection never skips it.
 */
export const DIRECTORY_SYNC_CRON = "oa:directory-sync";

/**
 * After the platform paused this install's HOSTS (suspend, #1182): close
 * every open WebSocket on it, events and data, signed-in and anonymous, so
 * no socket opened before the pause keeps streaming until its 10 minute
 * TTL. Through the install's socket index (runtime/presence.ts
 * closeInstall): CLOSE_FANOUT artifacts now, the rest by its alarm, and a
 * second pass SECOND_PASS_MS later for reconnects that reached the install
 * before dispatch saw the pause. First records the suspended marker (D1
 * settings, services/suspend.ts) so /bus/connect refuses at once; RESUME_CRON
 * clears it. Logs counts only. Rejects when the index is
 * unbound (no USER_PRESENCE) or its call fails, so the caller can log it;
 * the platform's suspend never waits on it (the HOSTS pause is the stop).
 */
export const CLOSE_SOCKETS_CRON = "oa:close-sockets";

/**
 * The platform's resume (cloud #228): clears the suspended marker that
 * CLOSE_SOCKETS_CRON sets, so /bus/connect accepts again. Idempotent; a
 * resume without a prior suspend changes nothing.
 */
export const RESUME_CRON = "oa:resume";

/** Daily cron: purge soft-deleted artifacts past 30 days, sweep stale uploads,
 * delete OAuth clients that never completed a grant, re-enqueue search
 * indexing or a thumbnail job that never landed (C3), drop past days' email counters and
 * expired sign-in codes, check the latest release (B3; never on HOSTED=1), and drop a directory
 * connection left unconfirmed past 24 h (P3 T12), kick DirectorySync
 * (P3 T13), and delete audit rows past AUDIT_RETENTION_MS (400 days), a
 * bounded batch per run (sweepAuditEvents). An `oa:` cron is a platform
 * system job instead (above); an unknown one is refused (rejects, runs
 * nothing).
 * Self-host (O1): Workers Free allows 5 cron triggers per account, so an
 * install has one, RECOVERY_CRON (every 2 min): each tick runs the lost
 * index and thumbnail sweep, and a tick in the daily slot (03:17 up to 03:30
 * UTC) runs the daily work once that UTC day. DAILY_CRON on self-host claims
 * the same day (claimDaily), so an install still on DAILY_CRON alone runs it
 * daily and one with both triggers runs it once, whichever fires first.
 * Hosted DAILY_CRON (the scheduler's nightly call) runs it every call. Any
 * other non-`oa:` cron runs the daily work every call and marks the day, as
 * before. Each run logs cron_daily_ran { day, via }. */
export function scheduled(
  event: ScheduledEvent,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  const budget = maintenanceBudget(env.DB, 47);
  // Administrative suspend/resume/disconnect keep their existing entrypoint
  // behavior. This repair meters daily work and the two maintenance ticks;
  // it must not truncate an unrelated administrative disconnect transaction.
  const maintenance =
    !event.cron?.startsWith(SYSTEM_JOB_PREFIX) ||
    event.cron === DIRECTORY_SYNC_CRON;
  const counted = withRetries({ ...env, DB: maintenance ? budget.DB : env.DB });
  return withReadBudget(() =>
    withBrokerProps(ctx, () =>
      withPlanScope(counted, async () => {
        if (event.cron !== RECOVERY_CRON && event.cron !== DIRECTORY_SYNC_CRON)
          return run(event, counted, ctx, budget);
        // One report waits for every parent task, including broker/billing work,
        // and separately records the actual existing-DO maintenance boundary.
        const pending: Promise<unknown>[] = [];
        const tracked = {
          waitUntil: (p: Promise<unknown>) => pending.push(p),
          passThroughOnException: () => ctx.passThroughOnException(),
        } as unknown as ExecutionContext;
        let runFailed = false;
        try {
          await run(event, counted, tracked, budget);
        } catch (error) {
          runFailed = true;
          throw error;
        } finally {
          ctx.waitUntil(
            Promise.allSettled(pending).then((results) => {
              // A winning recovery slot already has the full daily report and
              // owner finalization. Preserve it rather than counting a second run.
              const daily = results.find(
                (r) =>
                  r.status === "fulfilled" &&
                  Array.isArray(r.value) &&
                  "boundaries" in r.value,
              );
              if (daily?.status === "fulfilled") return daily.value;
              const boundaries: MaintenanceReport[] = [];
              const collect = (value: unknown): void => {
                if (Array.isArray(value)) {
                  for (const entry of value) collect(entry);
                } else if (
                  value &&
                  typeof value === "object" &&
                  "boundary" in value
                )
                  boundaries.push(value as MaintenanceReport);
              };
              for (const r of results)
                if (r.status === "fulfilled") collect(r.value);
              const parent = {
                boundary: "parent",
                census: { ...budget.census },
              };
              const complete =
                !runFailed &&
                results.every((r) => r.status === "fulfilled") &&
                boundaries
                  .map((r) => r.boundary)
                  .sort()
                  .join(",") === "stages" &&
                boundaries.every((r) => r.complete) &&
                parent.census.rejected === 0 &&
                parent.census.failedCalls === 0;
              logInfo("cron_recovery_report", {
                cron: event.cron,
                complete,
                parentStatements: parent.census.statements,
                parentD1Calls: parent.census.d1Calls,
                boundaries: JSON.stringify(boundaries),
              });
              return Object.assign(results, {
                complete,
                parent,
                boundaries,
                tasks: [],
              });
            }),
          );
        }
      }),
    ),
  );
}

/** The controller's cron, and its scheduledTime when the caller passes one. */
type ScheduledEvent = Pick<ScheduledController, "cron"> &
  Partial<Pick<ScheduledController, "scheduledTime">>;

async function run(
  event: ScheduledEvent,
  env: Env,
  ctx: ExecutionContext,
  budget: ReturnType<typeof maintenanceBudget>,
): Promise<void> {
  // Hosted: this tick's plan, read once (lazily scoped), before any
  // features check.
  await planNow(env);
  if (event.cron?.startsWith(SYSTEM_JOB_PREFIX)) {
    if (event.cron === DIRECTORY_SYNC_CRON) {
      const at = Date.now();
      ctx.waitUntil(
        Promise.all([
          sweepLostIndexJobs(env, at, "tick").catch((e) =>
            logError("cron_task_failed", e),
          ),
          remoteMaintenance(env, "stages", at).catch((e) =>
            logError("cron_task_failed", e),
          ),
        ]),
      );
      // Hosted billing: read the tier through this tick's BILLING gate, then
      // the monthly creator report. Both never throw; nothing on a self-hosted
      // install.
      if (billingActive(env))
        ctx.waitUntil(
          (async () => {
            const now = Date.now();
            await billingTick(env, now);
            await usageTick(env, now);
            // Member count (#2580): sent when it moved (directory sync runs
            // in a DO with no billing gate, so its changes land on this
            // tick) and at least daily.
            await reportSeats(env, now, true);
          })().catch((e) => logError("cron_task_failed", e)),
        );
      // Hosted billing: no directory sync while team features are locked
      // (free, or read-only), nor on a tier that freezes it (Team:
      // sync_frozen). feedSync hands DirectorySync that mode (syncModeFor:
      // frozen), so its alarm stops too, and nothing is minted. Nothing is
      // disconnected or deleted: the binding and the synced rows stay, and
      // sync resumes with the tier.
      // Hosted, once switched on: pull the bounce and complaint events the
      // platform holds for this install (#2650). Never throws.
      if (env.HOSTED === "1" && env.EMAIL_EVENTS_PULL === "on")
        ctx.waitUntil(
          pullEmailEvents(env).catch((e) => logError("cron_task_failed", e)),
        );
      // #2719: the members a run-version change has not reached yet.
      // #2953: then, in the same task, the first-comment scan (one read once finished).
      ctx.waitUntil(
        drainRunVersionFanout(env)
          .catch((e) => logError("cron_task_failed", e))
          .then(() => firstCommentTick(env)),
      );
      const fed = await feedSync(env);
      if (fed === "fed" || fed === "mint_failed")
        logInfo("system_job", { job: "directory-sync", state: fed });
      else if (syncPausedFor(env))
        logInfo("system_job", { job: "directory-sync", state: "plan_paused" });
      return;
    }
    if (event.cron === CLOSE_SOCKETS_CRON) {
      // First: from now on /bus/connect refuses from this install's own D1
      // (cloud #228), before dispatch's cached HOSTS value turns paused.
      // A D1 error here must not skip the close: remember it, close, then
      // rethrow so the platform sees a non-ok outcome.
      let markErr: unknown;
      try {
        await markSuspended(env);
      } catch (e) {
        markErr = e;
        logError("system_job_failed", e);
      }
      const idx = socketIndexStub(env);
      if (!idx) {
        logWarn("system_job_failed", new Error("socket index unbound"));
        throw markErr ?? new Error("socket index unbound");
      }
      const r = await idx.closeInstall("suspended");
      logInfo("system_job", {
        job: "close-sockets",
        artifacts: r.artifacts,
        closed: r.closed,
        queued: r.queued,
      });
      if (markErr) throw markErr;
      return;
    }
    if (event.cron === RESUME_CRON) {
      await clearSuspended(env);
      logInfo("system_job", { job: "resume" });
      return;
    }
    if (event.cron !== DIRECTORY_DISCONNECT_CRON) {
      logWarn("system_job_unknown", new Error("unknown system job"));
      throw new Error("unknown system job");
    }
    const s = await disconnectDirectory(
      env,
      { kind: "system", id: null },
      { showProblem: false, retry: true },
    );
    logInfo("system_job", { job: "directory-disconnect", state: s.state });
    return;
  }
  if (event.cron === RECOVERY_CRON) {
    const at = event.scheduledTime ?? Date.now();
    const claim = inDailySlot(at) ? await claimDaily(env, at) : null;
    const now = Date.now();
    // The winning slot gets the daily D1 envelope. The next recovery tick
    // resumes indexing, fan-out and staged cleanup with its own budget.
    if (claim) return daily(env, ctx, now, "slot", budget, claim);
    ctx.waitUntil(
      Promise.all([
        sweepLostIndexJobs(env, at, "tick").catch((e) =>
          logError("cron_task_failed", e),
        ),
        remoteMaintenance(env, "stages", at).catch((e) =>
          logError("cron_task_failed", e),
        ),
      ]),
    );
    // #2719: the members a run-version change has not reached yet (one read
    // when there are none).
    // #2953: then, in the same task, the first-comment scan (one read once finished).
    ctx.waitUntil(
      drainRunVersionFanout(env)
        .catch((e) => logError("cron_task_failed", e))
        .then(() => firstCommentTick(env)),
    );
    return;
  }
  const claim = await claimDaily(env, event.scheduledTime ?? Date.now());
  if (claim) return daily(env, ctx, Date.now(), "daily", budget, claim);
}

/**
 * #2953, every 2-minute tick (self-host RECOVERY_CRON, hosted DIRECTORY_SYNC_CRON):
 * a small batch of pages for each person's first typed comment, then a few
 * first_comment events (their own marker). Both are one read once finished
 * (and the second nothing unless analytics is on). Never rejects.
 */
function firstCommentTick(env: Env): Promise<void> {
  return scanFirstComments(env)
    .then(() => backfillFirstComment(env))
    .catch((e) => logError("cron_task_failed", e));
}

/** Self-host's one cron trigger (O1): every 2 minutes. */
export const RECOVERY_CRON = "*/2 * * * *";
/** The daily trigger: self-host before O1, and the hosted scheduler's nightly call. */
export const DAILY_CRON = "17 3 * * *";
const DAY_MS = 86_400_000;
/**
 * The RECOVERY_CRON ticks that may run the daily work: from DAILY_CRON's
 * time (03:17 UTC) up to 03:30 UTC, so the 03:18 to 03:28 ticks. The first
 * one to claim the UTC day runs it (claimDaily), so one missed or late tick
 * doesn't skip the day, and a DAILY_CRON trigger at 03:17 as well (an
 * install with both) runs it once, in either order.
 */
export const DAILY_SLOT_START_MS = (() => {
  const [min, hour] = DAILY_CRON.split(" ").map(Number) as [number, number];
  return (hour * 60 + min) * 60_000;
})();
/** The end of the daily slot (exclusive): 03:30 UTC. */
export const DAILY_SLOT_END_MS = (3 * 60 + 30) * 60_000;
export const inDailySlot = (t: number): boolean => {
  const d = ((t % DAY_MS) + DAY_MS) % DAY_MS;
  return d >= DAILY_SLOT_START_MS && d < DAILY_SLOT_END_MS;
};

/** settings row: the UTC day (YYYY-MM-DD) the daily work last ran. */
export const DAILY_RAN_KEY = "cron_daily_ran";
const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
export const DAILY_CLAIM_STALE_MS = 10 * 60_000;
type DailyClaim = {
  day: string;
  owner: string;
  started: number;
  state: "running";
};
const CLAIM_DAY = `insert into settings(key,value) values (?1,?2)
 on conflict(key) do update set value=excluded.value where
 case when json_valid(settings.value) then
   json_extract(settings.value,'$.day') is not ?3 or
   (json_extract(settings.value,'$.state') is not 'done' and
    coalesce(json_extract(settings.value,'$.started'),0) <= ?4)
 else settings.value <> ?3 end`;

async function claimDaily(env: Env, at: number): Promise<DailyClaim | null> {
  const claim: DailyClaim = {
    day: utcDay(at),
    owner: crypto.randomUUID(),
    started: Date.now(),
    state: "running",
  };
  // A claim error is explicit, never an unowned run. Retry delivery can claim
  // after the bounded stale interval; all finalizers compare the exact owner.
  const r = await stmt(env.DB, CLAIM_DAY)
    .bind(
      DAILY_RAN_KEY,
      JSON.stringify(claim),
      claim.day,
      claim.started - DAILY_CLAIM_STALE_MS,
    )
    .run();
  return r.meta.changes ? claim : null;
}

async function daily(
  env: Env,
  ctx: ExecutionContext,
  now: number,
  via: "slot" | "daily",
  budget: ReturnType<typeof maintenanceBudget>,
  claim: DailyClaim,
): Promise<void> {
  // One line per daily run: Platform checks exactly one per UTC day.
  logInfo("cron_daily_ran", { day: utcDay(now), via });
  const configured = githubReadsConfigured(env);
  if (!UPLOAD_MAINTENANCE_READY)
    throw new Error("upload_maintenance_unavailable");
  const tasks: {
    name: string;
    census: ReturnType<typeof maintenanceBudget>["census"];
  }[] = [];
  const task = (name: string, cap: number, fn: (e: Env) => unknown) => {
    const bounded = maintenanceBudget(budget.DB, cap);
    tasks.push({ name, census: bounded.census });
    return fn(withRetries({ ...env, DB: bounded.DB }));
  };

  settleDaily(
    ctx,
    [
      remoteMaintenance(env, "uploads", now),
      remoteMaintenance(env, "purge", now),
      remoteMaintenance(env, "retention", now),
      task("reindex", 2, (e) => reindexStale(e, now)),
      env.HOSTED === "1"
        ? null
        : task("release", 2, (e) => checkLatestRelease(e, now)),
      task("directory-expiry", 7, (e) => expirePending(e, now, { cron: true })),
      configured
        ? task("github", 4, (e) => checkGithubAppPermissions(e, now))
        : null,
      remoteMaintenance(env, "delivery", now),
      env.HOSTED === "1"
        ? task("activation", 9, (e) => backfillActivation(e, 1))
        : null,
      task("held-reconcile", env.HOSTED === "1" ? 21 : 29, (e) =>
        reconcileHeld(e, now, { pages: 1, targets: 2, fair: true }),
      ),
      directoryMode(env) === "off"
        ? null
        : task("directory-kick", 2, (e) => kickSync(e, "cron")),
    ],
    env,
    now,
    budget,
    tasks,
    claim,
  );
}

async function remoteMaintenance(
  env: Env,
  job: MaintenanceJob,
  at: number,
): Promise<MaintenanceReport> {
  const namespace = env.DIRECTORY_SYNC;
  if (!namespace)
    throw new Error("maintenance_unavailable: DIRECTORY_SYNC binding missing");
  const result = await namespace
    .get(namespace.idFromName("install"))
    .maintenance(job, {
      at,
      oauthStore: oauthStoreMode(env),
      compatOnly: env.UPLOAD_STAGE_COMPAT_ONLY === "1",
    });
  if (result.boundary !== job) throw new Error("maintenance_invalid_boundary");
  if (!result.complete)
    logWarn("maintenance_incomplete", undefined, {
      boundary: job,
      ...result.census,
    });
  return result;
}

function settleDaily(
  ctx: ExecutionContext,
  jobs: unknown[],
  env: Env,
  now: number,
  budget: ReturnType<typeof maintenanceBudget>,
  tasks: {
    name: string;
    census: ReturnType<typeof maintenanceBudget>["census"];
  }[],
  claim: DailyClaim,
) {
  ctx.waitUntil(
    Promise.allSettled(jobs).then(async (results) => {
      const boundaries = results.flatMap((result) =>
        result.status === "fulfilled" &&
        result.value &&
        typeof result.value === "object" &&
        "boundary" in result.value
          ? [result.value as MaintenanceReport]
          : [],
      );
      let complete =
        results.every((result) => result.status === "fulfilled") &&
        boundaries
          .map((r) => r.boundary)
          .sort()
          .join(",") === "delivery,purge,retention,uploads" &&
        boundaries.every((report) => report.complete) &&
        budget.census.rejected === 0 &&
        budget.census.failedCalls === 0 &&
        tasks.every(
          (t) => t.census.rejected === 0 && t.census.failedCalls === 0,
        );
      const owned = JSON.stringify(claim);
      if (complete) {
        try {
          const final = await budget.finalizationDB
            .prepare("update settings set value=? where key=? and value=?")
            .bind(
              JSON.stringify({ ...claim, state: "done" }),
              DAILY_RAN_KEY,
              owned,
            )
            .run();
          complete = final.meta.changes === 1;
        } catch {
          complete = false;
        }
      }
      if (!complete) {
        // Two reserved attempts, including completion's unknown-commit path.
        // If completion committed, this predicate cannot remove its done mark;
        // if a newer owner took over, it cannot remove that owner's claim.
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await budget.recoveryDB
              .prepare("delete from settings where key=? and value=?")
              .bind(DAILY_RAN_KEY, owned)
              .run();
            break;
          } catch {
            /* Storage outage remains visibly running until stale takeover. */
          }
        }
      }
      for (const result of results)
        if (result.status === "rejected")
          logError("cron_task_failed", result.reason);
      const parent = { boundary: "parent", census: { ...budget.census } };
      logInfo("cron_daily_report", {
        day: utcDay(now),
        complete,
        tasks: JSON.stringify(tasks),
        parentStatements: parent.census.statements,
        parentD1Calls: parent.census.d1Calls,
        boundaries: JSON.stringify(boundaries),
      });
      return Object.assign(results, { complete, parent, boundaries, tasks });
    }),
  );
}
