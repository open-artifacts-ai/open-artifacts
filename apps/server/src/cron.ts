import { workerPlanOf } from "@oa/shared";
import { sharingGate, withBrokerProps } from "./auth/broker-transport.js";
import { usageTick } from "./billing/creators.js";
import { planNow, withPlanScope } from "./billing/features.js";
import { billingActive } from "./billing/plan.js";
import { reportSeats } from "./billing/seats.js";
import { billingTick } from "./billing/store.js";
import { withReadBudget, withRetries } from "./db/retry.js";
import {
  DirectoryMaintenancePending,
  disconnectDirectoryMaintenance,
} from "./directory/connect.js";
import type { Env } from "./env.js";
import { logError, logInfo, logWarn } from "./log.js";
import {
  type DailyMaintenanceResult,
  runDailyMaintenance,
  runFixedMaintenanceChild,
} from "./page-reads/index.js";
import { socketIndexStub } from "./runtime/presence.js";
import { feedSync, syncPausedFor } from "./services/directory.js";
import { pullEmailEvents } from "./services/email-events.js";
import {
  drainMaintenance,
  finalizeMaintenanceDay,
  type MaintenanceReport,
} from "./services/maintenance.js";
import {
  maintenanceBudget,
  maintenanceUnit,
  withMaintenanceBudget,
} from "./services/maintenance-budget.js";
import { memberIndexTick } from "./services/member-index.js";
import { clearSuspended, markSuspended } from "./services/suspend.js";
import { drainSharing } from "./services/xshare-out.js";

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
 * install has one, RECOVERY_CRON (every 2 min). One tick in the daily slot
 * (03:17 up to 03:30 UTC) runs the daily work once that UTC day, replacing
 * recovery on that tick on Free. DAILY_CRON on self-host claims
 * the same day (claimDaily), so an install still on DAILY_CRON alone runs it
 * daily and one with both triggers runs it once, whichever fires first.
 * Hosted DAILY_CRON (the scheduler's nightly call) runs it every call. Any
 * other non-`oa:` cron runs the daily work every call and marks the day, as
 * before. Each run logs cron_daily_ran { day, via }. */
export async function scheduled(
  event: ScheduledEvent,
  raw: Env,
  ctx: ExecutionContext,
): Promise<void> {
  // The real binding is metered BEFORE the one canonical retry wrapper.
  const budget = maintenanceBudget(raw.DB, 47);
  const env = withRetries({ ...raw, DB: budget.DB });
  const pending: Promise<unknown>[] = [];
  const captured = new Proxy(ctx, {
    get(target, key) {
      if (key === "waitUntil")
        return (work: Promise<unknown>) => {
          pending.push(work);
          // Observe rejection immediately, retaining the SAME rejected work
          // for the owned all-started drain and original-error propagation.
          void work.catch(() => {});
          target.waitUntil(work);
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const frame: ScheduledFrame = { children: [], complete: true };
  await withMaintenanceBudget(budget, () =>
    withReadBudget(() =>
      withBrokerProps(captured, () =>
        withPlanScope(env, async () => {
          const errors: unknown[] = [];
          try {
            await run(event, env, captured, frame);
          } catch (error) {
            errors.push(error);
          }
          const settled = await drainMaintenance(pending);
          for (const item of settled)
            if (item.status === "rejected") errors.push(item.reason);
          if (frame.daily) {
            const result = await frame.daily.catch(() => undefined);
            if (result) {
              errors.push(...result.errors);
              if (result.claim) {
                const final = await finalizeMaintenanceDay(
                  budget,
                  result.claim,
                  result.successful &&
                    frame.complete &&
                    frame.children.every((r) => r.complete) &&
                    errors.length === 0,
                );
                logInfo("cron_daily_ran", {
                  day: result.claim.day,
                  via: event.cron === RECOVERY_CRON ? "slot" : "daily",
                  state: final.done ? "done" : "pending",
                  statements: budget.census.statements,
                });
              }
            }
          }
          if (errors.length === 1) throw errors[0];
          if (errors.length)
            throw new AggregateError(errors, "scheduled_work_and_drain_failed");
        }),
      ),
    ),
  );
}

/** The controller's cron, and its scheduledTime when the caller passes one. */
type ScheduledFrame = {
  daily?: Promise<DailyMaintenanceResult>;
  children: MaintenanceReport[];
  complete: boolean;
};
type ScheduledEvent = Pick<ScheduledController, "cron"> &
  Partial<Pick<ScheduledController, "scheduledTime">>;

async function run(
  event: ScheduledEvent,
  env: Env,
  ctx: ExecutionContext,
  frame: ScheduledFrame,
): Promise<void> {
  const at = event.scheduledTime ?? Date.now();
  // Hosted: this tick's plan, read once (lazily scoped), before any
  // features check.
  await planNow(env);
  if (event.cron?.startsWith(SYSTEM_JOB_PREFIX)) {
    if (event.cron === DIRECTORY_SYNC_CRON) {
      tickMaintenance(env, ctx, frame, "reindex-tick", at);
      // Recorded words not yet embedded (bounded; nothing without the bindings).
      tickRecall(env, ctx, frame, at);
      // Fixed auxiliary turns keep the broker in this original invocation.
      // Each source-bound unit is admitted before its external work. Backlogs
      // remain in their canonical stores; no catch-up loop is moved into RPC.
      const turn = Math.floor(at / 120000) % 8;
      if (billingActive(env)) {
        if (turn === 0) {
          const unit = await maintenanceUnit(env, 44, (e) =>
            billingTick(e, at),
          );
          if (!unit.admitted) frame.complete = false;
        } else if (turn === 1) {
          const unit = await maintenanceUnit(env, 22, (e) =>
            usageTick(e, at, 1),
          );
          if (!unit.admitted) frame.complete = false;
        } else if (turn === 2) {
          const unit = await maintenanceUnit(env, 14, (e) =>
            reportSeats(e, at, true),
          );
          if (!unit.admitted) frame.complete = false;
        }
      }
      if (
        env.HOSTED === "1" &&
        env.EMAIL_EVENTS_PULL === "on" &&
        (turn === 3 || turn === 7)
      ) {
        const unit = await maintenanceUnit(env, 14, (e) =>
          pullEmailEvents(e, 1),
        );
        if (!unit.admitted) frame.complete = false;
      }
      // These capabilities belong to this invocation: never forward them to RPC.
      // Durable queues keep the remainder for the next fixed auxiliary turn.
      if (turn === 4) {
        const unit = await maintenanceUnit(env, 40, (e) =>
          memberIndexTick(e, () => at, true),
        );
        if (!unit.admitted) frame.complete = false;
      }
      if (turn === 5 && sharingGate()) {
        const unit = await maintenanceUnit(env, 40, (e) => drainSharing(e, 4));
        if (!unit.admitted) frame.complete = false;
      }
      // #2719: the members a run-version change has not reached yet.
      // #2953: then, in the same task, the first-comment scan (one read once finished).
      tickMaintenance(env, ctx, frame, "bus-comments", at);
      const feed = await maintenanceUnit(env, 20, (e) => feedSync(e));
      if (!feed.admitted) {
        frame.complete = false;
        return;
      }
      const fed = feed.value;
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
    // Avoid waking DirectorySync for an empty notification journal before
    // the original Google revoke boundary. The strong local read includes
    // orphan members: absence is not inferred from a child's empty result.
    const noticeState = await maintenanceUnit(env, 3, (e) =>
      e.DB.prepare(
        "select exists(select 1 from directory_state where key='disconnect.notice' or (key>='disconnect.notice.member:' and key<'disconnect.notice.member;')) pending",
      ).first<{ pending: number }>(),
    );
    if (!noticeState.admitted || !noticeState.value)
      throw new DirectoryMaintenancePending();
    if (noticeState.value.pending) {
      const notices = await runFixedMaintenanceChild(env, {
        job: "directory-disconnect-notice",
        at,
      });
      frame.children.push(notices);
      if (notices.errors?.length)
        throw new AggregateError(
          notices.errors,
          "directory_disconnect_notices_failed",
        );
      if (!notices.complete) throw new DirectoryMaintenancePending();
    }
    // Five cold reads15 + tomb3 + original batch4 + notice companions3 =25.
    // Reserve the full retry/error suffix before Google sees any revoke.
    const result = await maintenanceUnit(env, 35, (e) =>
      disconnectDirectoryMaintenance(e),
    );
    if (!result.admitted || !result.value.complete)
      throw new DirectoryMaintenancePending();
    logInfo("system_job", { job: "directory-disconnect", state: "complete" });
    return;
  }
  if (event.cron === RECOVERY_CRON) {
    const at = event.scheduledTime ?? Date.now();
    const freeDailySlot = inDailySlot(at) && workerPlanOf(env) === "free";
    if (freeDailySlot) {
      // Preserve main's Free daily-only winning tick, using the owned claim.
      // A non-winning tick may still run its ordinary recovery children.
      frame.daily = runDailyMaintenance(env, at, false);
      const result = await frame.daily;
      if (result.claim) {
        ctx.waitUntil(frame.daily.then(() => undefined));
        return;
      }
      frame.daily = undefined;
    }
    // The bounded, windowed lost index and thumbnail sweep (two
    // indexed reads when there is nothing to recover).
    tickMaintenance(env, ctx, frame, "reindex-tick", at);
    // Recorded words not yet embedded (bounded; nothing without the bindings).
    tickRecall(env, ctx, frame, at);
    // #2719: the members a run-version change has not reached yet (one read
    // when there are none).
    // #2953: then, in the same task, the first-comment scan (one read once finished).
    tickMaintenance(env, ctx, frame, "bus-comments", at);
    if (!inDailySlot(at) || freeDailySlot) return;
    daily(env, ctx, at, frame);
    return;
  }
  if (env.HOSTED === "1") {
    daily(env, ctx, event.scheduledTime ?? Date.now(), frame);
    return;
  }
  if (event.cron === DAILY_CRON) {
    // Self-host: the slot tick may have claimed the day already (a late
    // 03:17 delivery), so DAILY_CRON claims it too; one run either way.
    daily(env, ctx, event.scheduledTime ?? Date.now(), frame);
    return;
  }
  daily(env, ctx, event.scheduledTime ?? Date.now(), frame, true);
}

/**
 * #2953, every 2-minute tick (self-host RECOVERY_CRON, hosted DIRECTORY_SYNC_CRON):
 * a small batch of pages for each person's first typed comment, then a few
 * first_comment events (their own marker). Both are one read once finished
 * (and the second nothing unless analytics is on). Never rejects.
 */
function tickRecall(
  env: Env,
  ctx: ExecutionContext,
  frame: ScheduledFrame,
  at: number,
): void {
  const work = (async () => {
    for (const job of ["recall-reconcile", "words", "memory-embed"] as const) {
      const report = await runFixedMaintenanceChild(env, { job, at });
      frame.children.push(report);
      if (report.errors?.length)
        throw new AggregateError(report.errors, "recall_maintenance_failed");
    }
  })();
  ctx.waitUntil(work);
}

function tickMaintenance(
  env: Env,
  ctx: ExecutionContext,
  frame: ScheduledFrame,
  job: "words" | "reindex-tick" | "bus-comments",
  at: number,
): void {
  ctx.waitUntil(
    runFixedMaintenanceChild(env, { job, at }).then((report) => {
      frame.children.push(report);
      if (report.errors?.length)
        throw new AggregateError(report.errors, "maintenance_tick_failed");
    }),
  );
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
/** Legacy exported slot constants retained for import compatibility only.
 * Actual production admission uses each fixed child's physical ledger and
 * the owning parent's complete suffix, never this historical idle estimate.
 */
export const NIGHTLY_OTHER_QUERIES = 37;
export const NIGHTLY_FOLDER_QUERIES = { free: 11, paid: 900 } as const;
export const NIGHTLY_BUDGET = { free: 50, paid: 1000 } as const;

function daily(
  env: Env,
  ctx: ExecutionContext,
  at: number,
  frame: ScheduledFrame,
  repeatCompleted = env.HOSTED === "1",
): void {
  frame.daily = runDailyMaintenance(env, at, repeatCompleted);
  ctx.waitUntil(frame.daily.then(() => undefined));
}
