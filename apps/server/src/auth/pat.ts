import { isPat, newId, newPat, type TokenScope } from "@oa/shared";
import { and, eq, isNull, lte, or } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { tokens } from "../db/schema.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { USE_WRITE_MS } from "../services/agent-usage.js";
import { noteMemberFirst } from "../services/analytics.js";
import { sha256Hex } from "../util/crypto.js";

/** last_used_at is written at most this often (USE_WRITE_MS). */
const MINUTE = USE_WRITE_MS;

type TokenRow = {
  id: string;
  userId: string;
  label: string;
  revokedAt: number | null;
  lastUsedAt: number | null;
  scope: string;
  streamName: string | null;
};
const TOKEN_BY_HASH =
  "select id, user_id as userId, label, revoked_at as revokedAt, last_used_at as lastUsedAt, scope, stream_name as streamName from tokens where token_hash = ? limit 1";

const CREATE_PAT = `insert into tokens (id, user_id, label, token_hash, created_at, scope, stream_name)
  select ?1, ?2, ?3, ?4, ?5, ?6, ?7
  where exists (select 1 from users where id = ?2 and status = 'active')`;

/**
 * Fail closed: a row with a stream name is a stream key (#3998), anything else
 * other than "full" is treated as "read".
 */
export const tokenScopeOf = (
  raw: string | null | undefined,
  streamName?: string | null,
): TokenScope => (streamName ? "stream" : raw === "full" ? "full" : "read");

/** The scope string stored in tokens.scope (the 0076 CHECK allows only full/read). */
export const storedScopeOf = (scope: TokenScope): "full" | "read" =>
  scope === "full" ? "full" : "read";

export async function createPat(
  env: Env,
  userId: string,
  label: string,
  scope: TokenScope = "full",
  streamName: string | null = null,
): Promise<{ id: string; token: string }> {
  const id = newId();
  const token = newPat();
  // Only for an active user, in the same statement: a PAT inserted after a
  // suspension revoked the others would come back on unsuspend (P3 T6).
  const res = await stmt(env.DB, CREATE_PAT)
    .bind(
      id,
      userId,
      label,
      await sha256Hex(token),
      Date.now(),
      storedScopeOf(scope),
      scope === "stream" ? streamName : null,
    )
    .run();
  if (res.meta.changes === 0)
    throw new ApiError("unauthorized", "Log in again");
  return { id, token };
}

export async function verifyPat(
  env: Env,
  token: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{
  userId: string;
  tokenId: string;
  label: string;
  scope: TokenScope;
  /** The one stream a "stream" key may produce (#3998), else null. */
  streamName: string | null;
} | null> {
  if (!isPat(token)) return null;
  const row = await stmt(env.DB, TOKEN_BY_HASH)
    .bind(await sha256Hex(token))
    .first<TokenRow>();
  if (!row || row.revokedAt != null) return null;
  const now = Date.now();
  if (row.lastUsedAt == null || row.lastUsedAt <= now - MINUTE) {
    const upd = getDb(env)
      .update(tokens)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(tokens.id, row.id),
          or(isNull(tokens.lastUsedAt), lte(tokens.lastUsedAt, now - MINUTE)),
        ),
      )
      .then(() => undefined);
    if (ctx) ctx.waitUntil(upd);
    else await upd;
    // #2479: the token's first use is an agent connecting (no-op unless analytics is on).
    if (row.lastUsedAt == null)
      await noteMemberFirst(env, row.userId, "agent_connected", ctx);
  }
  return {
    userId: row.userId,
    tokenId: row.id,
    label: row.label,
    scope: tokenScopeOf(row.scope, row.streamName),
    streamName: row.streamName,
  };
}
