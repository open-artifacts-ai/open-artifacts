import { newId, newPat, type TokenCreated, type TokenScope } from "@oa/shared";
import { storedScopeOf } from "../auth/pat.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { sha256Hex } from "../util/crypto.js";
import { audit, userActor } from "./audit.js";

/** Most live tokens (PATs, read keys and stream keys together) one member may hold. */
export const MAX_ACTIVE_TOKENS = 50;

const iso = (ms: number) => new Date(ms).toISOString();

const isActive = async (env: Env, id: string) =>
  (await env.DB.prepare(
    "select 1 as x from users where id = ? and status = 'active'",
  )
    .bind(id)
    .first()) !== null;

/**
 * Inserts one token for `userId` and returns it with its secret (shown once).
 * Atomic cap: the count and the insert are one statement. Only while the user
 * is still active: a suspension that committed after the caller's user read
 * already revoked their PATs, and this one must not outlive it into an
 * unsuspend (P3 T6). token.create (ids, the label and the scope, never the
 * secret) joins the batch and lands only when the insert did.
 */
export async function mintToken(
  env: Env,
  o: {
    userId: string;
    label: string;
    scope: TokenScope;
    /** The one stream a "stream" key may produce; null for every other scope. */
    stream: string | null;
  },
): Promise<TokenCreated> {
  const id = newId();
  const token = newPat();
  const now = Date.now();
  const [res] = await env.DB.batch([
    env.DB.prepare(
      `insert into tokens (id, user_id, label, token_hash, created_at, scope, stream_name)
       select ?1, ?2, ?3, ?4, ?5, ?6, ?8
       where (select count(*) from tokens where user_id = ?2 and revoked_at is null) < ?7
         and exists (select 1 from users where id = ?2 and status = 'active')`,
    ).bind(
      id,
      o.userId,
      o.label,
      await sha256Hex(token),
      now,
      storedScopeOf(o.scope),
      MAX_ACTIVE_TOKENS,
      o.scope === "stream" ? o.stream : null,
    ),
    audit(env, "token.create", { type: "token", id }, userActor(o.userId), {
      detail: {
        label: o.label,
        scope: o.scope,
        ...(o.scope === "stream" ? { streamName: o.stream } : {}),
      },
      when: { sql: "changes() > 0", args: [] },
    }),
  ]);
  if (!res || (res.meta.changes === 0 && !(await isActive(env, o.userId))))
    throw new ApiError("unauthorized", "Log in again");
  if (res.meta.changes === 0)
    throw new ApiError(
      "bad_request",
      `At most ${MAX_ACTIVE_TOKENS} active tokens; revoke one first`,
    );
  return {
    id,
    label: o.label,
    createdAt: iso(now),
    lastUsedAt: null,
    versionsPublished: 0,
    githubReads: false,
    scope: o.scope,
    ...(o.scope === "stream" && o.stream ? { streamName: o.stream } : {}),
    token,
  };
}
