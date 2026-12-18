import { sweepLoginCodes } from "../auth/codes.js";
import { sweepRevokedSessions } from "../auth/session.js";
import { withReadBudget, withRetries } from "../db/retry.js";
import { sweepSystemAsks } from "../db/system-asks.js";
import { advanceDisconnectNotice } from "../directory/disconnect-notices.js";
import { retireTenant } from "../directory/retire.js";
import { readRetire } from "../directory/store.js";
import { sweepEmailCounters } from "../email/send.js";
import type { Env } from "../env.js";
import {
  type AuthorizationMaintenanceStage,
  advanceOwnedUserGrantDemand,
  reopenCompletedUserGrantRetirement,
  runAuthorizationMaintenanceStage,
} from "../mcp/oauth-receipts.js";
import { sweepOAuthStore } from "../mcp/oauth-store.js";
import { runOwnedRevokeOutboxFrame } from "../runtime/revoke-outbox.js";
import { lapseHeld } from "../services/agent-requests.js";
import {
  backfillActivation,
  backfillFirstComment,
} from "../services/analytics.js";
import {
  purgeDeleted,
  reindexStale,
  sweepLostIndexJobs,
} from "../services/artifacts.js";
import { sweepAuditEvents } from "../services/audit.js";
import { drainRunVersionFanout } from "../services/bus.js";
import { sweepConfirmEffects } from "../services/confirm-effects.js";
import { sweepEmailEvents } from "../services/email-events.js";
import { scanFirstComments } from "../services/first-comment-scan.js";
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
import { purgeFolders } from "./folders-lifecycle.js";
import { reconcileHeld } from "./held-recovery.js";
import { sweepSupersededInlineEditKeys } from "./inline-edit.js";
import {
  sweepPendingPictures as sweepPictures,
  sweepExpiredUploads as sweepUploads,
} from "./maintenance-storage.js";
import { embedMemoryPages, reconcileUserWords } from "./memory-recall.js";
import { drainRecallDeletes } from "./recall-vectors.js";
import { embedUserWords } from "./word-embeddings.js";

type SimpleJob =
  | "uploads"
  | "purge"
  | "delivery"
  | "held"
  | "analytics"
  | "retention"
  | "comment-pictures";
export type MaintenanceRequest =
  | {
      job:
        | SimpleJob
        | "folders"
        | "outbox"
        | "outbox-close"
        | "reindex"
        | "directory-retire"
        | "directory-disconnect-notice"
        | "recall-reconcile"
        | "memory-embed"
        | "words"
        | "bus-comments"
        | "reindex-tick";
      at: number;
    }
  | { job: "oauth-demand"; at: number; demandKey: string }
  | { job: "oauth-stage"; at: number; stage: AuthorizationMaintenanceStage }
  | { job: "oauth-reopen"; at: number; userId: string }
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
  /** Exact target failures from the fixed outbox frame, separate from pending. */
  outboxFailures?: number;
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
    "github-installation-refusal",
    "folders",
    "outbox",
    "outbox-close",
    "reindex",
    "directory-retire",
    "directory-disconnect-notice",
    "oauth-demand",
    "oauth-stage",
    "oauth-reopen",
    "recall-reconcile",
    "memory-embed",
    "words",
    "bus-comments",
    "reindex-tick",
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
            : v.job === "oauth-demand"
              ? ["demandKey"]
              : v.job === "oauth-stage"
                ? ["stage"]
                : v.job === "oauth-reopen"
                  ? ["userId"]
                  : []),
        ].includes(k),
    ) ||
    (v.job === "github-installation-refusal" &&
      (!Number.isSafeInteger(v.installationId) ||
        (v.installationId as number) <= 0)) ||
    (v.job === "oauth-demand" &&
      (typeof v.demandKey !== "string" ||
        v.demandKey.length > 8192 ||
        !/^oauth:cutoff-demand:[A-F0-9]+:[A-F0-9]+$/.test(v.demandKey))) ||
    (v.job === "oauth-stage" &&
      ![
        "receipt",
        "manifest",
        "effects",
        "receipt-close",
        "client-admit",
        "client-close",
        "client-effects",
        "writer-recovery",
        "writer-gc",
        "retirement-handoff",
        "retirement-gc",
        "user-close",
        "user-effects",
        "user-terminal",
        "user-gc",
      ].includes(v.stage as string)) ||
    (v.job === "oauth-reopen" &&
      (typeof v.userId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(v.userId)))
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
  let outboxFailures: number | undefined;
  let rejected = false;
  let unfinished = false;
  try {
    progress = await withMaintenanceBudget(budget, () =>
      withReadBudget(async () => {
        switch (request.job) {
          case "recall-reconcile": {
            // Erase pending recall IDs even while serving is off (#4998).
            const del = env.RECALL_INDEX
              ? await maintenanceUnit(env, 15, (e) =>
                  drainRecallDeletes(e, request.at),
                )
              : { admitted: true as const, value: true };
            const out = await maintenanceUnit(env, 32, (e) =>
              reconcileUserWords(e, request.at),
            );
            unfinished = !del.admitted || !del.value || !out.admitted;
            return 0;
          }
          case "memory-embed": {
            const out = await maintenanceUnit(env, 47, (e) =>
              embedMemoryPages(e, request.at, true),
            );
            unfinished = !out.admitted;
            return 0;
          }
          case "words": {
            // Four rows, one pass, one bounded recall delete flush at the end.
            // Access3 + queue3 + gone8 + reserve5 + write5 + ACK4 + flush15 =43.
            const out = await maintenanceUnit(env, 47, (e) =>
              embedUserWords(e, request.at, true),
            );
            unfinished = !out.admitted;
            return 0;
          }
          case "bus-comments": {
            const out = await maintenanceUnit(env, 47, async (e) => {
              await drainRunVersionFanout(e, 8);
              await scanFirstComments(e, 1);
              await backfillFirstComment(e, 1);
            });
            unfinished = !out.admitted;
            return 0;
          }
          case "reindex-tick": {
            const out = await maintenanceUnit(env, 8, (e) =>
              sweepLostIndexJobs(e, request.at, "tick"),
            );
            unfinished = !out.admitted;
            return out.admitted ? out.value.text + out.value.thumb : 0;
          }
          case "folders": {
            const out = await maintenanceUnit(env, 24, (e) =>
              purgeFolders(e, request.at, { queries: 14 }),
            );
            unfinished = !out.admitted;
            return out.admitted ? out.value : 0;
          }
          case "outbox":
          case "outbox-close": {
            // selectors9 + ACK/map3 + remaining3 + one room group3 +
            // exact map/positive receipt27 =45. Other entries stay queued.
            const out = await maintenanceUnit(env, 45, (e) =>
              runOwnedRevokeOutboxFrame(
                e,
                request.at,
                request.job === "outbox" ? 1 : 0,
              ),
            );
            outboxFailures = out.admitted ? out.value.failed : 0;
            unfinished = !out.admitted || out.value.remaining;
            return out.admitted ? out.value.closed : 0;
          }
          case "reindex": {
            const out = await maintenanceUnit(env, 8, (e) =>
              reindexStale(e, request.at),
            );
            unfinished = !out.admitted;
            return out.admitted ? out.value : 0;
          }
          case "directory-disconnect-notice": {
            const result = await advanceDisconnectNotice(env);
            unfinished = !result.done;
            return result.done ? 1 : 0;
          }
          case "directory-retire": {
            const customer = await readRetire(env);
            if (!customer) return 0;
            const out = await retireTenant(env, customer);
            unfinished = !out.done;
            return out.done ? 1 : 0;
          }
          case "oauth-demand": {
            const out = await advanceOwnedUserGrantDemand(env, {
              demandKey: request.demandKey,
            });
            unfinished =
              !out.admitted ||
              !(
                "demandComplete" in out.value &&
                out.value.demandComplete === true
              );
            if (out.admitted && out.value.operationFailed)
              throw out.value.error ?? new Error("oauth_demand_failed");
            return unfinished ? 0 : 1;
          }
          case "oauth-stage": {
            const out = await runAuthorizationMaintenanceStage(
              env,
              request.stage,
            );
            unfinished = !out.admitted || !out.localEmpty;
            if ("progress" in out && out.progress?.error !== undefined)
              throw out.progress.error;
            return unfinished ? 0 : 1;
          }
          case "oauth-reopen": {
            const out = await reopenCompletedUserGrantRetirement(env, {
              userId: request.userId,
            });
            unfinished =
              !out.admitted ||
              !["reopened", "already-reopened", "not-eligible"].includes(
                out.value.outcome,
              );
            if (out.admitted && out.value.operationFailed)
              throw out.value.error ?? new Error("oauth_reopen_failed");
            return unfinished ? 0 : 1;
          }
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
          case "comment-pictures": {
            // Preserve retention's existing31 envelope. This existing small
            // child has room for main's single bounded system-Ask delete:
            // pictures3-read+1-delete plus1, admitted before either effect.
            const result = await maintenanceUnit(env, 5, async (e) => {
              await sweepSystemAsks(e, request.at);
              return sweepPictures(e, request.at);
            });
            return result.admitted ? result.value : 0;
          }
          case "retention": {
            // Full current-main bounds, not idle observations: OAuth5 +
            // audit5 + confirms2 + counters1 + codes1 + email events3 +
            // GitHub3 + held5 + inbox1 + revoked sessions1 + superseded keys4 = 31 submitted statements. All writes
            // get one try; no nested provider grant/client enumeration here.
            const result = await maintenanceUnit(env, 31, async (e) => {
              await sweepConfirmEffects(e, request.at);
              await sweepOAuthStore(e, request.at);
              await sweepAuditEvents(e, request.at);
              await sweepEmailCounters(e, request.at);
              await sweepLoginCodes(e, request.at);
              await sweepRevokedSessions(e, request.at);
              await sweepSupersededInlineEditKeys(e, request.at);
              await sweepEmailEvents(e, request.at);
              await sweepGithubData(e, request.at);
              await lapseHeld(e, request.at);
              return sweepInboxLater(e, request.at);
            });
            return result.admitted ? result.value : 0;
          }
          case "analytics": {
            // done3 + candidate batch5 + selection3 + claim1 + plan3 + user3 + labs3 + completion1 + completion plan3.
            const result = await maintenanceUnit(env, 25, async (e) => {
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
  // AggregateError's member list is not a portable RPC Error property.
  // Preserve each original Error explicitly as a DTO element, as well as
  // the original aggregate object; never depend on custom props/cause.
  const explicitErrors: Error[] = [];
  const seenErrors = new Set<Error>();
  const retain = (error: Error) => {
    if (seenErrors.has(error)) return;
    seenErrors.add(error);
    explicitErrors.push(error);
    if (error instanceof AggregateError)
      for (const member of error.errors)
        retain(
          member instanceof Error
            ? member
            : new Error("maintenance_non_error_failure", { cause: member }),
        );
  };
  for (const error of originalErrors) retain(error);
  return {
    boundary: request.job,
    invocation: crypto.randomUUID(),
    complete:
      !rejected &&
      !unfinished &&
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
    ...(outboxFailures === undefined ? {} : { outboxFailures }),
    ...(failures.size === 0
      ? {}
      : {
          errors: explicitErrors,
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
