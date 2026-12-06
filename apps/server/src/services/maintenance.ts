import type { Env } from "../env.js";
import type { maintenanceBudget } from "./maintenance-budget.js";

// Existing closed job entrypoints delegate to the canonical page-data owner.
export {
  type MaintenanceReport,
  type MaintenanceRequest,
  runMaintenance,
  validateMaintenance,
} from "../page-reads/index.js";

export const DAILY_CLAIM_STALE_MS = 10 * 60_000;
export const DAILY_RAN_KEY = "cron_daily_ran";
export interface DailyClaim {
  day: string;
  owner: string;
  started: number;
  state: "running";
}
const CLAIM_DAY = `insert into settings(key,value) values (?1,?2)
 on conflict(key) do update set value=excluded.value where
 case when json_valid(settings.value) then
   json_extract(settings.value,'$.day') is not ?3 or
   (?5=1 and json_extract(settings.value,'$.state')='done') or
   (json_extract(settings.value,'$.state') is not 'done' and
    coalesce(json_extract(settings.value,'$.started'),0) <= ?4)
 else settings.value <> ?3 or ?5 = 1 end`;

/** A failed claim never authorizes unowned work. Legacy done-day rows survive. */
export async function claimMaintenanceDay(
  env: Env,
  at: number,
  now = Date.now(),
  repeatCompleted = false,
): Promise<DailyClaim | null> {
  const claim: DailyClaim = {
    day: new Date(at).toISOString().slice(0, 10),
    owner: crypto.randomUUID(),
    started: now,
    state: "running",
  };
  const r = await env.DB.prepare(CLAIM_DAY)
    .bind(
      DAILY_RAN_KEY,
      JSON.stringify(claim),
      claim.day,
      now - DAILY_CLAIM_STALE_MS,
      repeatCompleted ? 1 : 0,
    )
    .run();
  return r.meta.changes === 1 ? claim : null;
}

/** Drain captured work, including waitUntil registered by another captured task. */
export async function drainMaintenance(
  pending: Promise<unknown>[],
): Promise<PromiseSettledResult<unknown>[]> {
  const results: PromiseSettledResult<unknown>[] = [];
  let consumed = 0;
  while (consumed < pending.length) {
    const next = pending.slice(consumed);
    consumed += next.length;
    results.push(...(await Promise.allSettled(next)));
  }
  return results;
}

/** Caller must first drain all work. Unknown completion is never a done result. */
export async function finalizeMaintenanceDay(
  budget: ReturnType<typeof maintenanceBudget>,
  claim: DailyClaim,
  successful: boolean,
): Promise<{ done: boolean; unknown: boolean }> {
  if (budget.held !== 0) return { done: false, unknown: true };
  const running = JSON.stringify(claim);
  let unknown = false;
  if (
    successful &&
    budget.census.rejected === 0 &&
    budget.census.failedCalls === 0 &&
    budget.census.operationFailures === 0
  ) {
    try {
      const r = await budget.finalizationDB
        .prepare("update settings set value=? where key=? and value=?")
        .bind(
          JSON.stringify({ ...claim, state: "done" }),
          DAILY_RAN_KEY,
          running,
        )
        .run();
      if (r.meta.changes === 1) return { done: true, unknown: false };
    } catch {
      unknown = true;
    }
  }
  // An uncertain earlier write may already have installed done. Exact running
  // bytes cannot erase that result, a legacy marker or a newer owner.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await budget.recoveryDB
        .prepare("delete from settings where key=? and value=?")
        .bind(DAILY_RAN_KEY, running)
        .run();
      return { done: false, unknown };
    } catch {
      unknown = true;
    }
  }
  return { done: false, unknown };
}
