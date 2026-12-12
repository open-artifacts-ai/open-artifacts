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
  o: { userId: string; label: string; streamName: string },
): Promise<TokenCreated> {
  const id = newId();
  const token = newPat();
  const now = Date.now();
  const [res] = await env.DB.batch([
    env.DB.prepare(
      `insert into stream_keys (id, user_id, label, token_hash, stream_name, epoch, created_at)
       select ?1, ?2, ?3, ?4, ?5, u.session_epoch, ?6 from users u
       where u.id = ?2 and u.status = 'active'
         and (select count(*) from tokens where user_id = ?2 and revoked_at is null)
           + ${LIVE_STREAM_KEYS_SQL} < ?7`,
    ).bind(
      id,
      o.userId,
      o.label,
      await sha256Hex(token),
      o.streamName,
      now,
      MAX_ACTIVE_TOKENS,
    ),
    audit(env, "token.create", { type: "token", id }, userActor(o.userId), {
      detail: { label: o.label, scope: "stream", streamName: o.streamName },
      when: { sql: "changes() > 0", args: [] },
    }),
  ]);
  if (!res || res.meta.changes === 0) {
    const active = await env.DB.prepare(
      "select 1 as x from users where id = ? and status = 'active'",
    )
      .bind(o.userId)
      .first();
    if (!active) throw new ApiError("unauthorized", "Log in again");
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
