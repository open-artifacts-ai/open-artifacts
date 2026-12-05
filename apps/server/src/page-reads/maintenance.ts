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
  /** Internal fixed child only; the owned caller preserves the original error. */
  error?: Error;
  /** Explicit elements also preserve aggregate members over the RPC DTO. */
  errors?: Error[];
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
  const budget = maintenanceBudget(raw.DB, 47);
  const failures = new Set<unknown>();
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
          failures.add(error);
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
            failures.add(error);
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
  } catch (error) {
    rejected = true;
    failures.add(error);
  }
  const originalErrors = [...failures].map((error) =>
    error instanceof Error
      ? error
      : new Error("maintenance_non_error_failure", { cause: error }),
  );
  return {
    boundary: request.job,
    invocation: crypto.randomUUID(),
    complete:
      !rejected &&
      budget.census.rejected === 0 &&
      budget.census.deferred === 0 &&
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
    ...(failures.size === 0
      ? {}
      : {
          errors: originalErrors,
          error:
            failures.size === 1
              ? originalErrors[0]
              : new AggregateError(
                  originalErrors,
                  "maintenance_effects_failed",
                ),
        }),
  };
}
