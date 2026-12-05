import { sweepLoginCodes } from "../auth/codes.js";
import { withReadBudget, withRetries } from "../db/retry.js";
import { sweepEmailCounters } from "../email/send.js";
import type { Env } from "../env.js";
import { sweepOAuthStore } from "../mcp/oauth-store.js";
import { lapseHeld } from "../services/agent-requests.js";
import { backfillActivation } from "../services/analytics.js";
import { purgeDeleted } from "../services/artifacts.js";
import { sweepAuditEvents } from "../services/audit.js";
import { sweepConfirmEffects } from "../services/confirm-effects.js";
import { sweepEmailEvents } from "../services/email-events.js";
import { sweepGithubData } from "../services/github.js";
import { refuseGithubInstallation } from "../services/github-app.js";
import { sweepInboxLater } from "../services/inbox-later.js";
import {
  type MaintenanceCensus,
  maintenanceBudget,
  maintenanceUnit,
  withMaintenanceBudget,
} from "../services/maintenance-budget.js";
import {
  type ReminderProgress,
  sendSetupReminders,
} from "../services/setup-reminder.js";
import { reconcileHeld } from "./held-recovery.js";
import {
  sweepPendingPictures as sweepPictures,
  sweepExpiredUploads as sweepUploads,
} from "./maintenance-storage.js";

type SimpleJob =
  | "uploads"
  | "purge"
  | "delivery"
  | "held"
  | "analytics"
  | "retention"
  | "comment-pictures"
  | "chat-pictures";
export type MaintenanceRequest =
  | { job: SimpleJob; at: number }
  | { job: "github-installation-refusal"; at: number; installationId: number };
export interface MaintenanceReport {
  boundary: MaintenanceRequest["job"];
  invocation: string;
  complete: boolean;
  census: MaintenanceCensus;
  held: number;
  r2Failures: number;
  emailFailures: number;
  delivery?: ReminderProgress;
  progress: number;
}

export function validateMaintenance(
  value: unknown,
): asserts value is MaintenanceRequest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid_maintenance_request");
  const v = value as Record<string, unknown>;
  const jobs = [
    "uploads",
    "purge",
    "delivery",
    "held",
    "analytics",
    "retention",
    "comment-pictures",
    "chat-pictures",
    "github-installation-refusal",
  ];
  if (
    !Object.hasOwn(v, "job") ||
    !Object.hasOwn(v, "at") ||
    typeof v.job !== "string" ||
    !jobs.includes(v.job) ||
    !Number.isSafeInteger(v.at) ||
    (v.at as number) < 0 ||
    (v.at as number) > 8_640_000_000_000_000 ||
    Object.keys(v).some(
      (k) =>
        ![
          "job",
          "at",
          ...(v.job === "github-installation-refusal"
            ? ["installationId"]
            : []),
        ].includes(k),
    ) ||
    (v.job === "github-installation-refusal" &&
      (!Number.isSafeInteger(v.installationId) ||
        (v.installationId as number) <= 0))
  )
    throw new Error("invalid_maintenance_request");
}

/** Fixed same-install work, never SQL, callbacks, actors or borrowed broker props. */
export async function runMaintenance(
  raw: Env,
  request: MaintenanceRequest,
): Promise<MaintenanceReport> {
  validateMaintenance(request);
  request = Object.freeze({ ...request });
  const budget = maintenanceBudget(raw.DB);
  let r2Failures = 0;
  let emailFailures = 0;
  const delivery: ReminderProgress = {
    attempted: 0,
    sent: 0,
    released: 0,
    uncertain: 0,
  };
  const FILES = new Proxy(raw.FILES, {
    get(target, key) {
      const v = Reflect.get(target, key, target);
      if (typeof v !== "function") return v;
      return async (...args: unknown[]) => {
        try {
          return await v.apply(target, args);
        } catch (error) {
          r2Failures++;
          throw error;
        }
      };
    },
  });
  const EMAIL =
    raw.EMAIL &&
    new Proxy(raw.EMAIL, {
      get(target, key) {
        const v = Reflect.get(target, key, target);
        if (key !== "send") return typeof v === "function" ? v.bind(target) : v;
        return async (...args: unknown[]) => {
          try {
            return await v.apply(target, args);
          } catch (error) {
            emailFailures++;
            throw error;
          }
        };
      },
    });
  const env = withRetries({ ...raw, DB: budget.DB, FILES, EMAIL });
  let progress = 0;
  let rejected = false;
  try {
    progress = await withMaintenanceBudget(budget, () =>
      withReadBudget(async () => {
        switch (request.job) {
          case "uploads":
            return sweepUploads(env, request.at);
          case "purge":
            return purgeDeleted(env, request.at);
          case "delivery":
            return sendSetupReminders(env, request.at, 10, true, delivery);
          case "held":
            return reconcileHeld(env, request.at, {
              pages: 1,
              targets: 2,
              fair: true,
            });
          case "comment-pictures":
            return sweepPictures(env, request.at);
          case "chat-pictures":
            return sweepPictures(env, request.at, "chat_pictures");
          case "retention": {
            // Full current-main bounds, not idle observations: OAuth5 +
            // audit5 + confirms2 + counters1 + codes1 + email events3 +
            // GitHub3 + held5 + inbox1 = 26 submitted statements. All writes
            // get one try; no nested provider grant/client enumeration here.
            const result = await maintenanceUnit(env, 26, async (e) => {
              await sweepConfirmEffects(e, request.at);
              await sweepOAuthStore(e, request.at);
              await sweepAuditEvents(e, request.at);
              await sweepEmailCounters(e, request.at);
              await sweepLoginCodes(e, request.at);
              await sweepEmailEvents(e, request.at);
              await sweepGithubData(e, request.at);
              await lapseHeld(e, request.at);
              return sweepInboxLater(e, request.at);
            });
            return result.admitted ? result.value : 0;
          }
          case "analytics": {
            // done3 + candidate batch5 + selection3 + claim1 + plan3 + final marker1.
            const result = await maintenanceUnit(env, 16, async (e) => {
              await backfillActivation(e, 1);
              return 0;
            });
            return result.admitted ? result.value : 0;
          }
          case "github-installation-refusal": {
            const result = await maintenanceUnit(env, 2, async (e) => {
              await refuseGithubInstallation(
                e,
                request.installationId,
                request.at,
              );
              return 1;
            });
            return result.admitted ? result.value : 0;
          }
        }
      }),
    );
  } catch {
    rejected = true;
  }
  return {
    boundary: request.job,
    invocation: crypto.randomUUID(),
    complete:
      !rejected &&
      budget.census.rejected === 0 &&
      budget.census.failedCalls === 0 &&
      budget.census.operationFailures === 0 &&
      budget.held === 0 &&
      r2Failures === 0 &&
      emailFailures === 0 &&
      delivery.uncertain === 0,
    census: { ...budget.census },
    held: budget.held,
    r2Failures,
    emailFailures,
    ...(request.job === "delivery" ? { delivery } : {}),
    progress,
  };
}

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
   (json_extract(settings.value,'$.state') is not 'done' and
    coalesce(json_extract(settings.value,'$.started'),0) <= ?4)
 else settings.value <> ?3 end`;

/** A failed claim never authorizes unowned work. Legacy done-day rows survive. */
export async function claimMaintenanceDay(
  env: Env,
  at: number,
  now = Date.now(),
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
