import { type WorkerPlanEnv, workerPlanOf } from "@oa/shared";
import { logAuth } from "../auth/audit.js";
import type { Env } from "../env.js";
import { logError } from "../log.js";
import {
  closeRuntimeTargets,
  MAX_CLOSE,
  type TargetResult,
} from "../page-reads/index.js";
import type { GoneReason } from "./do.js";
import { presenceStub } from "./presence.js";

export { closeRuntimeTargets, MAX_CLOSE, type TargetResult };

type Ctx = Pick<ExecutionContext, "waitUntil">;

/**
 * Revokes every OAuth grant (KV, outside D1) one user holds, as outbox work
 * (kind `grants`): ok when the revocation ran to the end, not ok when it
 * threw (the entry stays and is tried again). Never throws.
 */
export async function revokeGrantsResult(
  env: Env,
  userId: string,
  entry?: string,
): Promise<TargetResult> {
  try {
    const {
      postCutoffGrantDemandStatement,
      requireCompletedPostCutoffGrantDemand,
      advanceOwnedOutboxGrantDemand,
    } = await import("../mcp/oauth-receipts.js");
    const { maintenanceUnit } = await import(
      "../services/maintenance-budget.js"
    );
    const done = await maintenanceUnit(env, entry ? 27 : 25, async (e) => {
      if (entry) return advanceOwnedOutboxGrantDemand(e, { entry, userId });
      // Legacy rows may capture only a still-current lapsed cutoff. A
      // restored row without its original positive reference stays pending.
      await postCutoffGrantDemandStatement(e, {
        userId,
        purpose: "outbox",
      }).run();
      await requireCompletedPostCutoffGrantDemand(e, {
        userId,
        purpose: "outbox",
      });
      return true;
    });
    return { id: userId, ok: done.admitted && done.value };
  } catch (e) {
    logError("revoke_grants_failed", e);
    return { id: userId, ok: false };
  }
}

/**
 * Fire-and-forget form of closeRuntimeTargets: runs in waitUntil when a
 * context is given, so the response never waits on it. Never throws.
 */
/**
 * Closes runtime sockets for `ids`. Runs in waitUntil when `ctx` is given;
 * when `ctx` is omitted (e.g. direct-share downgrades/revocations, #4201),
 * awaits closure synchronously with retries on failed targets so connected
 * sockets stop receiving live broadcasts immediately. Never throws.
 */
export async function closeRuntimeSockets(
  env: Pick<Env, "ARTIFACT_RUNTIME" | "DOC_ROOM" | "DB">,
  ids: readonly string[],
  reason: string,
  ctx?: Ctx,
  gone: GoneReason = "changed",
): Promise<void> {
  const run = async () => {
    let pending = [...new Set(ids)];
    const attempts = ctx ? 1 : 3;
    for (let attempt = 0; attempt < attempts && pending.length > 0; attempt++) {
      const results = await closeRuntimeTargets(env, pending, reason, gone);
      pending = results.filter((r) => !r.ok).map((r) => r.id);
    }
  };
  const all = run().catch((e) => logError("close_sockets_failed", e));
  if (ctx) ctx.waitUntil(all);
  else await all;
}

/** Retries of a failed UserPresence.closeAll call inside revokeUserLive. */
export const REVOKE_RETRIES = 3;
/** Delay before the n-th retry (1-based): 50, 100, 200 ms. */
export const revokeRetryMs = (n: number) => 50 * 2 ** (n - 1);

/**
 * Closes every live socket `userId` holds (data and events, 4403) after
 * their access was cut: status change, membership or mapping narrowing,
 * sync, member removal, transfer, customer mismatch. UserPresence sets
 * revokedAt first, so a socket racing the revocation is refused too; failed
 * closes are retried by its alarm. A failed closeAll call is retried up to
 * REVOKE_RETRIES times (revokeRetryMs apart), each on a fresh stub; if it
 * still fails, an alert-level `presence_revoke_failed` is logged and
 * revokedAt alone is written (markRevoked), so new accepts are refused while
 * open sockets wait for their TTL. Without the USER_PRESENCE binding every
 * call logs presence_unbound. Runs in waitUntil when a context is given.
 * Never throws.
 */
export async function revokeUserLive(
  env: Pick<Env, "USER_PRESENCE">,
  userId: string,
  reason: string,
  ctx?: Ctx,
): Promise<void> {
  const run = revokeUserLiveResult(env, userId, reason).then(
    () => undefined,
    (e) => logError("revoke_user_live_failed", e),
  );
  if (ctx) {
    try {
      ctx.waitUntil(run);
      return;
    } catch (e) {
      logError("revoke_user_live_failed", e);
    }
  }
  await run;
}

/**
 * revokeUserLive's work, with a result: ok when the user's presence DO
 * acknowledged closeAll, not ok when it never did (the retries and the
 * markRevoked fallback of revokeUserLive still ran, so new accepts are
 * refused, but open sockets wait for their TTL) or the binding is missing.
 * Never throws.
 */
export async function revokeUserLiveResult(
  env: Pick<Env, "USER_PRESENCE">,
  userId: string,
  reason: string,
): Promise<TargetResult> {
  try {
    if (!env.USER_PRESENCE) {
      logError("presence_unbound", new Error("USER_PRESENCE is not bound"));
      return { id: userId, ok: false };
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await presenceStub(env, userId)?.closeAll(reason);
        return { id: userId, ok: true };
      } catch (e) {
        if (attempt >= REVOKE_RETRIES) {
          logError("revoke_user_live_failed", e);
          break;
        }
        logError("revoke_user_live_retry", e, { attempt: attempt + 1 });
        await new Promise((r) => setTimeout(r, revokeRetryMs(attempt + 1)));
      }
    }
    logAuth({ evt: "presence_revoke_failed", uid: userId });
    await presenceStub(env, userId)?.markRevoked();
  } catch (e) {
    logError("revoke_user_live_failed", e);
  }
  return { id: userId, ok: false };
}

/** Users revoked concurrently per page by revokeUsersLive. */
export const REVOKE_PAGE = 50;

/**
 * Most users one revokeUsersLive call revokes, per plan. Each user is one
 * UserPresence call (more on a retry: up to REVOKE_RETRIES more plus
 * markRevoked), and every call counts toward the invocation's subrequest
 * limit (Workers Free 50, Paid 1000 by default), alongside the request's own
 * D1 and DO calls. The cap keeps half the limit, after a reserve for the
 * request, for retries: Free (50 - 10) / 2 = 20, Paid (1000 - 100) / 2 = 450.
 */
export const REVOKE_FANOUT_CAP = { free: 20, paid: 450 } as const;

export const revokeFanoutCap = (env: WorkerPlanEnv): number =>
  REVOKE_FANOUT_CAP[workerPlanOf(env)];

/**
 * revokeUserLive for many users after a space-wide narrowing (a mapping
 * removed or lowered, allMembersRole lowered, a restricted group added):
 * pages of REVOKE_PAGE concurrent calls, one page after another, up to
 * revokeFanoutCap(env) users. Past the cap, an alert-level
 * `revoke_fanout_truncated` is logged and the rest are not signalled: the D1
 * change already refuses their next request and reconnect, and their open
 * sockets end at the socket TTL (10 minutes) until P3 T13's DirectorySync
 * queue takes the fan-out (accepted for M1). Callers read at most cap + 1
 * ids (`limit` in SQL), so `total` in the alert is then a lower bound.
 * Runs in waitUntil when a context is given, so
 * the response never waits on it. Never throws.
 */
export async function revokeUsersLive(
  env: Pick<Env, "USER_PRESENCE"> & WorkerPlanEnv,
  userIds: readonly string[],
  reason: string,
  ctx?: Ctx,
): Promise<void> {
  const all = [...new Set(userIds)];
  if (!all.length) return;
  const cap = revokeFanoutCap(env);
  if (all.length > cap)
    logAuth({ evt: "revoke_fanout_truncated", total: all.length, cap });
  const ids = all.slice(0, cap);
  const run = (async () => {
    for (let i = 0; i < ids.length; i += REVOKE_PAGE)
      await Promise.all(
        ids
          .slice(i, i + REVOKE_PAGE)
          .map((id) => revokeUserLive(env, id, reason)),
      );
  })().catch((e) => logError("revoke_users_live_failed", e));
  if (ctx) {
    try {
      ctx.waitUntil(run);
      return;
    } catch (e) {
      logError("revoke_users_live_failed", e);
    }
  }
  await run;
}
