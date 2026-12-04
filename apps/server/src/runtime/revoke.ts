import { planOf } from "@oa/shared";
import { logAuth } from "../auth/audit.js";
import type { Env } from "../env.js";
import { logError } from "../log.js";
import { type GoneReason, runtimeStub } from "./do.js";
import { presenceStub } from "./presence.js";

type Ctx = Pick<ExecutionContext, "waitUntil">;

/** At most this many artifact DOs are signalled per call (best effort). */
export const MAX_CLOSE = 50;

/** One close target and whether its close was acknowledged. */
export type TargetResult = { id: string; ok: boolean };

/**
 * Revokes every OAuth grant (KV, outside D1) one user holds, as outbox work
 * (kind `grants`): ok when the revocation ran to the end, not ok when it
 * threw (the entry stays and is tried again). Never throws.
 */
export async function revokeGrantsResult(
  env: Env,
  userId: string,
): Promise<TargetResult> {
  try {
    const { revokeAllGrants } = await import("../mcp/oauth-api.js");
    await revokeAllGrants(env, userId);
    return { id: userId, ok: true };
  } catch (e) {
    logError("revoke_grants_failed", e);
    return { id: userId, ok: false };
  }
}

/**
 * Closes the live-data sockets (4403) of each artifact's runtime DO after an
 * access change (share revoked, visibility changed, deleted, member removed).
 * Subscribers reconnect through the shell, which re-checks access. Returns a
 * result per target, in the order of the unique ids; a target past MAX_CLOSE
 * is not signalled and not listed (an alert-level `close_sockets_truncated`
 * is logged). Never throws. `gone` is the R.events frame's reason: "deleted"
 * for a soft delete, "changed" otherwise.
 */
export async function closeRuntimeTargets(
  env: Pick<Env, "ARTIFACT_RUNTIME" | "DOC_ROOM" | "DB">,
  ids: readonly string[],
  reason: string,
  gone: GoneReason = "changed",
): Promise<TargetResult[]> {
  const all = [...new Set(ids)];
  if (all.length > MAX_CLOSE)
    logAuth({
      evt: "close_sockets_truncated",
      total: all.length,
      cap: MAX_CLOSE,
    });
  const targets = all.slice(0, MAX_CLOSE);
  const [runtime, rooms] = await Promise.all([
    Promise.allSettled(
      targets.map((id) => runtimeStub(env, id).closeSockets(reason, gone)),
    ),
    closeDocRooms(env, targets, reason, gone),
  ]);
  return targets.map((id, i) => {
    const r = runtime[i] as PromiseSettledResult<unknown>;
    if (r.status === "rejected") logError("close_sockets_failed", r.reason);
    const room = rooms.get(id);
    if (room) logError("close_sockets_failed", room.error);
    return { id, ok: r.status === "fulfilled" && !room };
  });
}

/**
 * Fire-and-forget form of closeRuntimeTargets: runs in waitUntil when a
 * context is given, so the response never waits on it. Never throws.
 */
export async function closeRuntimeSockets(
  env: Pick<Env, "ARTIFACT_RUNTIME" | "DOC_ROOM" | "DB">,
  ids: readonly string[],
  reason: string,
  ctx?: Ctx,
  gone: GoneReason = "changed",
): Promise<void> {
  const all = closeRuntimeTargets(env, ids, reason, gone).then(
    () => undefined,
    (e) => logError("close_sockets_failed", e),
  );
  if (ctx) ctx.waitUntil(all);
  else await all;
}

/**
 * The doc rooms (#1100) among `ids` close too: 4403, or 4404 for a deleted
 * doc. One D1 read picks the docs, so no room is created for a plain artifact.
 * Unbound DOC_ROOM: nothing to close. The result holds one entry per room
 * whose close failed (or every id, when the read itself failed).
 */
async function closeDocRooms(
  env: Pick<Env, "DOC_ROOM" | "DB">,
  ids: readonly string[],
  reason: string,
  gone: GoneReason,
): Promise<Map<string, { error: unknown }>> {
  const failed = new Map<string, { error: unknown }>();
  const rooms = env.DOC_ROOM;
  if (!rooms || ids.length === 0) return failed;
  try {
    const marks = ids.map(() => "?").join(",");
    const { results } = await env.DB.prepare(
      `SELECT id FROM artifacts WHERE doc = 1 AND id IN (${marks})`,
    )
      .bind(...ids)
      .all<{ id: string }>();
    const rs = await Promise.allSettled(
      results.map((r) =>
        rooms
          .get(rooms.idFromName(r.id))
          .closeSockets(reason, gone === "deleted" ? "deleted" : "changed"),
      ),
    );
    rs.forEach((r, i) => {
      if (r.status === "rejected")
        failed.set((results[i] as { id: string }).id, { error: r.reason });
    });
  } catch (error) {
    for (const id of ids) failed.set(id, { error });
  }
  return failed;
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

export const revokeFanoutCap = (env: Pick<Env, "PLAN">): number =>
  REVOKE_FANOUT_CAP[planOf(env.PLAN)];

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
  env: Pick<Env, "USER_PRESENCE" | "PLAN">,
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
