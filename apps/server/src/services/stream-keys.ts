import { newId, newPat, type TokenCreated } from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { sha256Hex } from "../util/crypto.js";
import { audit, userActor } from "./audit.js";

/** Most live tokens (PATs, read keys and stream keys together) one member may hold. */
export const MAX_ACTIVE_TOKENS = 50;

/** SQL fragment: live stream keys of ?2 (the user id placeholder of the caller's statement). */
export const LIVE_STREAM_KEYS_SQL =
  "(select count(*) from stream_keys where user_id = ?2 and revoked_at is null)";

/**
 * Mints a write-only stream key (#3998): a row in stream_keys, never in
 * tokens. Atomic cap over both tables, only for an active user, bound to the
 * user's current session_epoch. token.create (ids, label, stream; never the
 * secret) joins the batch and lands only when the insert did.
 */
export async function mintStreamKey(
  env: Env,
  o: {
    userId: string;
    label: string;
    streamName: string;
    /**
     * Slice 3b: the key is minted only while this request is still pending and
     * unexpired for this user, and the request moves to approved (with the
     * sealed key) in the same batch: both land or neither does.
     */
    approval?: {
      requestId: string;
      /** The key sealed for the CLI that will claim it (never the plaintext). */
      seal: (token: string, keyId: string) => Promise<string>;
      /** The claim window, ms after now. */
      claimMs: number;
    };
  },
): Promise<TokenCreated> {
  const id = newId();
  const token = newPat();
  const now = Date.now();
  const a = o.approval;
  const [res, , approved] = await env.DB.batch([
    env.DB.prepare(
      `insert into stream_keys (id, user_id, label, token_hash, stream_name, epoch, created_at)
       select ?1, ?2, ?3, ?4, ?5, u.session_epoch, ?6 from users u
       where u.id = ?2 and u.status = 'active'
         and (select count(*) from tokens where user_id = ?2 and revoked_at is null)
           + ${LIVE_STREAM_KEYS_SQL} < ?7
         and (?8 is null or exists (select 1 from stream_key_requests r
           join bus_machines m on m.id=r.machine_id and m.user_id=r.user_id and m.revoked_at is null
           where r.id = ?8 and r.user_id = ?2 and r.stream_name=?5 and r.outcome = 'pending' and r.expires_at > ?6))`,
    ).bind(
      id,
      o.userId,
      o.label,
      await sha256Hex(token),
      o.streamName,
      now,
      MAX_ACTIVE_TOKENS,
      a?.requestId ?? null,
    ),
    audit(env, "token.create", { type: "token", id }, userActor(o.userId), {
      detail: {
        label: o.label,
        scope: "stream",
        streamName: o.streamName,
        ...(a ? { request: a.requestId } : {}),
      },
      when: { sql: "changes() > 0", args: [] },
    }),
    // Only when the key row above landed in this batch.
    env.DB.prepare(
      `update stream_key_requests
       set outcome = 'approved', decided_at = ?3, key_id = ?2, sealed_key = ?4, expires_at = ?5
       where id = ?1 and outcome = 'pending' and ?1 is not null
         and exists (select 1 from stream_keys where id = ?2 and user_id = ?6)`,
    ).bind(
      a?.requestId ?? null,
      id,
      now,
      a ? await a.seal(token, id) : null,
      now + (a?.claimMs ?? 0),
      o.userId,
    ),
  ]);
  if (!res || res.meta.changes === 0 || (a && !approved?.meta.changes)) {
    const active = await env.DB.prepare(
      "select 1 as x from users where id = ? and status = 'active'",
    )
      .bind(o.userId)
      .first();
    if (!active) throw new ApiError("unauthorized", "Log in again");
    if (a) {
      const still = await env.DB.prepare(
        "select 1 as x from stream_key_requests r join bus_machines m on m.id=r.machine_id and m.user_id=r.user_id and m.revoked_at is null where r.id = ? and r.user_id = ? and r.outcome = 'pending' and r.expires_at > ?",
      )
        .bind(a.requestId, o.userId, now)
        .first();
      if (!still)
        throw new ApiError("conflict", "This request is no longer pending");
    }
    throw new ApiError(
      "bad_request",
      `At most ${MAX_ACTIVE_TOKENS} active tokens; revoke one first`,
    );
  }
  return {
    id,
    label: o.label,
    createdAt: new Date(now).toISOString(),
    lastUsedAt: null,
    versionsPublished: 0,
    githubReads: false,
    scope: "stream",
    streamName: o.streamName,
    token,
  };
}
