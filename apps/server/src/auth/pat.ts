import {
  isPat,
  newId,
  newPat,
  type PatScope,
  type TokenScope,
} from "@oa/shared";
import { and, eq, isNull, lte, or } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { tokens } from "../db/schema.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { USE_WRITE_MS } from "../services/agent-usage.js";
import { noteMemberFirst } from "../services/analytics.js";
import { noteReferralStep } from "../services/referral-qualify.js";
import { sha256Hex } from "../util/crypto.js";
import { parsePatScopes } from "./pat-scopes.js";

/** last_used_at is written at most this often (USE_WRITE_MS). */
const MINUTE = USE_WRITE_MS;

type TokenRow = {
  id: string;
  userId: string;
  label: string;
  revokedAt: number | null;
  lastUsedAt: number | null;
  scope: string;
  scopes: string | null;
  busRecipient: string | null;
  expiresAt: number | null;
  desktopClient: string | null;
};
const TOKEN_BY_HASH =
  "select id, user_id as userId, label, revoked_at as revokedAt, last_used_at as lastUsedAt, scope, scopes, bus_recipient as busRecipient, expires_at as expiresAt, desktop_client as desktopClient from tokens where token_hash = ? limit 1";

const CREATE_PAT = `insert into tokens (id, user_id, label, token_hash, created_at, scope)
  select ?1, ?2, ?3, ?4, ?5, ?6
  where exists (select 1 from users where id = ?2 and status = 'active')`;

/** Fail closed: anything other than "full" is treated as "read". */
export const tokenScopeOf = (raw: string | null | undefined): TokenScope =>
  raw === "full" ? "full" : "read";

export async function createPat(
  env: Env,
  userId: string,
  label: string,
  scope: TokenScope = "full",
): Promise<{ id: string; token: string }> {
  const id = newId();
  const token = newPat();
  // Only for an active user, in the same statement: a PAT inserted after a
  // suspension revoked the others would come back on unsuspend (P3 T6).
  const res = await stmt(env.DB, CREATE_PAT)
    .bind(id, userId, label, await sha256Hex(token), Date.now(), scope)
    .run();
  if (res.meta.changes === 0)
    throw new ApiError("unauthorized", "Log in again");
  return { id, token };
}

export async function verifyPat(
  env: Env,
  token: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  usage: "rest" | "mcp" | "telemetry" = "rest",
): Promise<{
  userId: string;
  tokenId: string;
  label: string;
  scope: TokenScope;
  /** #5782: fine-grained scopes when set (null = legacy full/read token). */
  scopes: PatScope[] | null;
  /** #5782: optional pinned recipient for `bus:send`. */
  busRecipient: string | null;
  /** #5782: optional expiry timestamp (unix ms). */
  expiresAt: number | null;
  /** The one stream a "stream" key may produce (#3998), else null. */
  streamName: string | null;
} | null> {
  if (!isPat(token)) return null;
  const row = await stmt(env.DB, TOKEN_BY_HASH)
    .bind(await sha256Hex(token))
    .first<TokenRow>();
  // #3998: a stream key lives in its own table; only code that knows it looks
  // here, so an older build refuses the secret (it matches nothing in tokens).
  if (!row) return verifyStreamKey(env, token, ctx);
  if (row.revokedAt != null) return null;
  const now = Date.now();
  // #5782: enforce expiration immediately (even when auth.scoped_pats is off).
  if (row.expiresAt != null && row.expiresAt <= now) return null;
  if (
    usage !== "telemetry" &&
    (row.lastUsedAt == null || row.lastUsedAt <= now - MINUTE)
  ) {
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
    // Desktop/iOS use their own token for account reads. MCP reports a
    // connection after dispatch, when we know which resource it reached.
    if (row.lastUsedAt == null) {
      if (usage === "rest" && !row.desktopClient)
        void noteMemberFirst(
          env,
          row.userId,
          { event: "agent_connected", via: "token" },
          ctx,
        );
      noteReferralStep(env, row.userId, "connected_agent", ctx);
    }
  }
  return {
    userId: row.userId,
    tokenId: row.id,
    label: row.label,
    scope: tokenScopeOf(row.scope),
    scopes: parsePatScopes(row.scopes),
    busRecipient: row.busRecipient ?? null,
    expiresAt: row.expiresAt ?? null,
    streamName: null,
  };
}

const STREAM_KEY_BY_HASH = `select k.id, k.user_id as userId, k.label, k.stream_name as streamName,
    k.last_used_at as lastUsedAt
  from stream_keys k join users u on u.id = k.user_id
  where k.token_hash = ? and k.revoked_at is null
    and u.status = 'active' and k.epoch = u.session_epoch limit 1`;

async function verifyStreamKey(
  env: Env,
  token: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{
  userId: string;
  tokenId: string;
  label: string;
  scope: TokenScope;
  scopes: PatScope[] | null;
  busRecipient: string | null;
  expiresAt: number | null;
  streamName: string | null;
} | null> {
  const row = await stmt(env.DB, STREAM_KEY_BY_HASH)
    .bind(await sha256Hex(token))
    .first<{
      id: string;
      userId: string;
      label: string;
      streamName: string;
      lastUsedAt: number | null;
    }>();
  if (!row) return null;
  const now = Date.now();
  if (row.lastUsedAt == null || row.lastUsedAt <= now - MINUTE) {
    const upd = stmt(
      env.DB,
      "update stream_keys set last_used_at = ?2 where id = ?1 and (last_used_at is null or last_used_at <= ?3)",
    )
      .bind(row.id, now, now - MINUTE)
      .run()
      .then(() => undefined);
    if (ctx) ctx.waitUntil(upd);
    else await upd;
  }
  return {
    userId: row.userId,
    tokenId: row.id,
    label: row.label,
    scope: "stream",
    scopes: null,
    busRecipient: null,
    expiresAt: null,
    streamName: row.streamName,
  };
}
