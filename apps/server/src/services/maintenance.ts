import { sweepLoginCodes } from "../auth/codes.js";
import { withReadBudget, withRetries } from "../db/retry.js";
import { sweepEmailCounters } from "../email/send.js";
import type { Env } from "../env.js";
import { type OAuthStoreMode, sweepOAuthStore } from "../mcp/oauth-store.js";
import { sweepUngrantedClients } from "../mcp/registrations.js";
import { lapseHeld } from "./agent-requests.js";
import { purgeDeleted } from "./artifacts.js";
import { sweepAuditEvents } from "./audit.js";
import { sweepPictures } from "./comment-pictures.js";
import { sweepEmailEvents } from "./email-events.js";
import { sweepGithubData } from "./github.js";
import { sweepInboxLater } from "./inbox-later.js";
import {
  type MaintenanceCensus,
  maintenanceBudget,
} from "./maintenance-budget.js";
import { type ReminderProgress, sendSetupReminders } from "./setup-reminder.js";
import { sweepStaging } from "./upload-staging.js";
import { sweepUploads } from "./uploads.js";

export type MaintenanceJob =
  | "uploads"
  | "purge"
  | "retention"
  | "delivery"
  | "stages";
export interface MaintenanceOptions {
  at: number;
  oauthStore?: OAuthStoreMode;
  compatOnly?: boolean;
}
export interface MaintenanceReport {
  boundary: MaintenanceJob | "invalid";
  error?: "invalid_maintenance_request";
  invocation: string;
  complete: boolean;
  census: MaintenanceCensus;
  r2Failures: number;
  emailFailures?: number;
  delivery?: ReminderProgress;
  progress: number;
}

export function validateMaintenance(
  job: MaintenanceJob,
  options: MaintenanceOptions,
): void {
  if (
    !["uploads", "purge", "retention", "delivery", "stages"].includes(job) ||
    !Number.isSafeInteger(options.at) ||
    options.at < 0 ||
    (options.oauthStore !== undefined &&
      !["kv", "dual", "d1"].includes(options.oauthStore))
  )
    throw new Error("invalid_maintenance_request");
}

/** Fixed environment-local operations only: no broker props, actors or SQL payloads. */
export async function runMaintenance(
  raw: Env,
  job: MaintenanceJob,
  options: MaintenanceOptions,
): Promise<MaintenanceReport> {
  validateMaintenance(job, options);
  const budget = maintenanceBudget(raw.DB);
  let r2Failures = 0;
  let emailFailures = 0;
  const delivery: ReminderProgress = {
    attempted: 0,
    sent: 0,
    released: 0,
    uncertain: 0,
  };
  const EMAIL =
    raw.EMAIL &&
    new Proxy(raw.EMAIL, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "send")
          return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          try {
            return await value.apply(target, args);
          } catch (error) {
            emailFailures++;
            throw error;
          }
        };
      },
    });
  const FILES = new Proxy(raw.FILES, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        try {
          return await value.apply(target, args);
        } catch (error) {
          r2Failures++;
          throw error;
        }
      };
    },
  });
  // Accounting is below retry wrappers, so every actual attempt is charged.
  const env = withRetries({
    ...raw,
    DB: budget.DB,
    FILES,
    EMAIL,
    OAUTH_STORE: options.oauthStore ?? raw.OAUTH_STORE,
    UPLOAD_STAGE_COMPAT_ONLY:
      raw.UPLOAD_STAGE_COMPAT_ONLY === "1" || options.compatOnly
        ? "1"
        : raw.UPLOAD_STAGE_COMPAT_ONLY,
  });
  let progress = 0;
  let rejected = false;
  try {
    progress = await withReadBudget(async () => {
      if (job === "delivery")
        return sendSetupReminders(env, options.at, 10, true, delivery);
      if (job === "purge") return purgeDeleted(env, options.at, true);
      if (job === "uploads") return sweepUploads(env, options.at, "daily");
      if (job === "stages")
        return sweepStaging(env, options.at, undefined, {
          reconcileMarkers: true,
        });
      // Separate from parent: deleting registrations has its own provider/store work.
      await sweepGithubData(env, options.at);
      await sweepPictures(env, options.at);
      await sweepInboxLater(env, options.at);
      await sweepEmailEvents(env, options.at);
      await sweepEmailCounters(env, options.at);
      await sweepLoginCodes(env, options.at);
      await sweepAuditEvents(env, options.at);
      await lapseHeld(env, options.at);
      const expired = await sweepOAuthStore(env, options.at);
      return expired + (await sweepUngrantedClients(env, options.at, 3));
    });
  } catch {
    rejected = true;
  }
  return {
    boundary: job,
    invocation: crypto.randomUUID(),
    complete:
      !rejected &&
      budget.census.rejected === 0 &&
      budget.census.failedCalls === 0 &&
      r2Failures === 0 &&
      emailFailures === 0 &&
      delivery.uncertain === 0,
    census: { ...budget.census },
    r2Failures,
    emailFailures,
    ...(job === "delivery" ? { delivery } : {}),
    progress,
  };
}
