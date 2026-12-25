import {
  ADMIN_SUPPORT_ACCESS_FLAG,
  AUTH,
  newId,
  SUPPORT_ACCESS_GRANT_TTL_MS,
  SUPPORT_ACCESS_HANDOFF_TTL_MS,
  type SupportAccessRedeemInput,
  type SupportAccessRedeemResponse,
  type SupportAccessStatus,
} from "@oa/shared";
import {
  type ImpersonationContext,
  signSupportImpersonationToken,
} from "../auth/support-impersonation.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { type FlagUser, runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { revokeUserLive } from "../runtime/revoke.js";
import { b64urlEncode, sha256Hex } from "../util/crypto.js";
import { audit, auditText, userActor } from "./audit.js";
import { getUserWithEpoch } from "./users.js";

/** Keep "used" banner history visible on Account > Profile for 30 days. */
const USED_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

interface GrantRow {
  id: string;
  userId: string;
  status: "active" | "live" | "ended" | "revoked";
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
  redeemedAt: number | null;
  impersonationSid: string | null;
  impersonationExpiresAt: number | null;
  impersonationEndedAt: number | null;
  operatorId: string | null;
}

const GRANT_COLS = `id, user_id as userId, status, created_at as createdAt,
  expires_at as expiresAt, revoked_at as revokedAt, redeemed_at as redeemedAt,
  impersonation_sid as impersonationSid,
  impersonation_expires_at as impersonationExpiresAt,
  impersonation_ended_at as impersonationEndedAt,
  operator_id as operatorId`;

function durationMinutes(startedAt: number, endedAt: number): number {
  const diffMs = Math.max(0, endedAt - startedAt);
  return Math.max(1, Math.round(diffMs / 60_000));
}

function offStatus(): SupportAccessStatus {
  return {
    state: "off",
    grantId: null,
    expiresAt: null,
    impersonationExpiresAt: null,
    lastViewedAt: null,
    lastDurationMinutes: null,
  };
}

function rowToStatus(row: GrantRow | null, now: number): SupportAccessStatus {
  if (!row) return offStatus();
  if (
    row.status === "live" &&
    row.impersonationEndedAt === null &&
    row.impersonationExpiresAt !== null
  ) {
    if (row.impersonationExpiresAt > now) {
      return {
        state: "live",
        grantId: row.id,
        expiresAt: null,
        impersonationExpiresAt: new Date(
          row.impersonationExpiresAt,
        ).toISOString(),
        lastViewedAt: null,
        lastDurationMinutes: null,
      };
    }
    const started = row.redeemedAt ?? row.createdAt;
    const ended = row.impersonationExpiresAt;
    if (now - ended <= USED_WINDOW_MS) {
      return {
        state: "used",
        grantId: row.id,
        expiresAt: null,
        impersonationExpiresAt: null,
        lastViewedAt: new Date(started).toISOString(),
        lastDurationMinutes: durationMinutes(started, ended),
      };
    }
    return offStatus();
  }
  if (
    row.status === "active" &&
    row.revokedAt === null &&
    row.redeemedAt === null &&
    row.expiresAt > now
  ) {
    return {
      state: "granted",
      grantId: row.id,
      expiresAt: new Date(row.expiresAt).toISOString(),
      impersonationExpiresAt: null,
      lastViewedAt: null,
      lastDurationMinutes: null,
    };
  }
  if (row.status === "ended" && row.redeemedAt !== null) {
    const ended = row.impersonationEndedAt ?? row.impersonationExpiresAt ?? now;
    if (now - ended <= USED_WINDOW_MS) {
      return {
        state: "used",
        grantId: row.id,
        expiresAt: null,
        impersonationExpiresAt: null,
        lastViewedAt: new Date(row.redeemedAt).toISOString(),
        lastDurationMinutes: durationMinutes(row.redeemedAt, ended),
      };
    }
  }
  return offStatus();
}

/**
 * Strict gate for all support-access grant/redeem/impersonation operations:
 * hosted-only (`HOSTED === "1"`) AND `admin.support_access` enabled with
 * `allowStale: false`. Fails closed on self-hosted or when flag is off.
 */
export async function isSupportAccessEnabled(
  env: Env,
  user: FlagUser = { id: "system", role: "owner", email: "" },
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  if (env.HOSTED !== "1") return false;
  const flags = await runtimeFlags(env, user, ctx, {
    allowStale: false,
    only: [ADMIN_SUPPORT_ACCESS_FLAG],
  });
  return flags[ADMIN_SUPPORT_ACCESS_FLAG] === true;
}

export async function getSupportAccessStatus(
  env: Env,
  userId: string,
  now = Date.now(),
): Promise<SupportAccessStatus> {
  const row = await stmt(
    env.DB,
    `select ${GRANT_COLS} from support_access_grants
     where user_id = ?1
     order by created_at desc
     limit 1`,
  )
    .bind(userId)
    .first<GrantRow>();
  return rowToStatus(row, now);
}

/**
 * Creates a one-time 24h support-access grant for `userId` and records a
 * `support_access.grant` audit event in the same D1 batch.
 */
export async function createSupportAccessGrant(
  env: Env,
  userId: string,
  now = Date.now(),
): Promise<SupportAccessStatus> {
  const latest = await stmt(
    env.DB,
    `select ${GRANT_COLS} from support_access_grants
     where user_id = ?1
     order by created_at desc
     limit 1`,
  )
    .bind(userId)
    .first<GrantRow>();

  const current = rowToStatus(latest, now);
  if (current.state === "live") {
    throw new ApiError(
      "conflict",
      "Support is already viewing your account right now",
    );
  }
  if (current.state === "granted") {
    return current;
  }

  const grantId = newId();
  const expiresAt = now + SUPPORT_ACCESS_GRANT_TTL_MS;
  await env.DB.batch([
    stmt(
      env.DB,
      `update support_access_grants
       set status = 'revoked', revoked_at = ?2
       where user_id = ?1 and status = 'active' and revoked_at is null`,
    ).bind(userId, now),
    stmt(
      env.DB,
      `insert into support_access_grants (id, user_id, status, created_at, expires_at)
       values (?1, ?2, 'active', ?3, ?4)`,
    ).bind(grantId, userId, now, expiresAt),
    audit(
      env,
      "support_access.grant",
      { type: "user", id: userId },
      userActor(userId),
      { detail: { grantId, expiresAt } },
    ),
  ]);

  return {
    state: "granted",
    grantId,
    expiresAt: new Date(expiresAt).toISOString(),
    impersonationExpiresAt: null,
    lastViewedAt: null,
    lastDurationMinutes: null,
  };
}

/**
 * Revokes an unused active grant (`state -> "off"`) OR ends a live support
 * impersonation session immediately (`state -> "used"`). Writes the matching
 * audit event atomically in D1.
 */
export async function revokeOrEndSupportAccess(
  env: Env,
  userId: string,
  now = Date.now(),
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<SupportAccessStatus> {
  const live = await stmt(
    env.DB,
    `select ${GRANT_COLS} from support_access_grants
     where user_id = ?1
       and status = 'live'
       and impersonation_ended_at is null
       and impersonation_expires_at > ?2
     order by created_at desc
     limit 1`,
  )
    .bind(userId, now)
    .first<GrantRow>();

  if (live) {
    await env.DB.batch([
      stmt(
        env.DB,
        `update support_access_grants
         set status = 'ended', impersonation_ended_at = ?2
         where id = ?1 and status = 'live' and impersonation_ended_at is null`,
      ).bind(live.id, now),
      audit(
        env,
        "support_access.impersonate_end",
        { type: "user", id: userId },
        userActor(userId),
        {
          detail: {
            grantId: live.id,
            endedBy: "user",
            ...(live.operatorId
              ? { operator: auditText(live.operatorId) }
              : {}),
          },
        },
      ),
    ]);
    await revokeUserLive(env, userId, "support_access_ended", ctx);
    const started = live.redeemedAt ?? live.createdAt;
    return {
      state: "used",
      grantId: live.id,
      expiresAt: null,
      impersonationExpiresAt: null,
      lastViewedAt: new Date(started).toISOString(),
      lastDurationMinutes: durationMinutes(started, now),
    };
  }

  const active = await stmt(
    env.DB,
    `select ${GRANT_COLS} from support_access_grants
     where user_id = ?1
       and status = 'active'
       and revoked_at is null
       and redeemed_at is null
     order by created_at desc
     limit 1`,
  )
    .bind(userId)
    .first<GrantRow>();

  if (active) {
    await env.DB.batch([
      stmt(
        env.DB,
        `update support_access_grants
         set status = 'revoked', revoked_at = ?2
         where id = ?1 and status = 'active' and revoked_at is null`,
      ).bind(active.id, now),
      audit(
        env,
        "support_access.revoke",
        { type: "user", id: userId },
        userActor(userId),
        { detail: { grantId: active.id } },
      ),
    ]);
    return offStatus();
  }

  return getSupportAccessStatus(env, userId, now);
}

function randomHandoffCode(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64urlEncode(bytes);
}

/**
 * Internal platform action: atomically consumes a valid active unconsumed
 * customer support-access grant, records `support_access.impersonate_start`
 * with operator + reason, and returns a single-use 60s handoff URL.
 */
export async function redeemSupportAccessGrant(
  env: Env,
  input: SupportAccessRedeemInput,
  now = Date.now(),
): Promise<SupportAccessRedeemResponse> {
  const userRow = await getUserWithEpoch(env, input.userId);
  if (!userRow) {
    throw new ApiError("not_found", "Active user not found");
  }

  const candidate = input.grantId
    ? await stmt(
        env.DB,
        `select ${GRANT_COLS} from support_access_grants
         where id = ?1 and user_id = ?2 and status = 'active'
           and revoked_at is null and redeemed_at is null and expires_at > ?3
         limit 1`,
      )
        .bind(input.grantId, input.userId, now)
        .first<GrantRow>()
    : await stmt(
        env.DB,
        `select ${GRANT_COLS} from support_access_grants
         where user_id = ?1 and status = 'active'
           and revoked_at is null and redeemed_at is null and expires_at > ?2
         order by created_at desc
         limit 1`,
      )
        .bind(input.userId, now)
        .first<GrantRow>();

  if (!candidate) {
    throw new ApiError(
      "no_support_access_grant",
      "No active support access grant for this user",
    );
  }

  const impersonationSid = crypto.randomUUID();
  const impersonationExpiresAt = now + input.ttlMinutes * 60_000;
  const handoffCode = randomHandoffCode();
  const handoffHash = await sha256Hex(handoffCode);
  const handoffExpiresAt = now + SUPPORT_ACCESS_HANDOFF_TTL_MS;
  const operator = auditText(input.operator);
  const reason = auditText(input.reason);

  const [updated] = await env.DB.batch([
    stmt(
      env.DB,
      `update support_access_grants
       set status = 'live',
           redeemed_at = ?2,
           impersonation_sid = ?3,
           impersonation_expires_at = ?4,
           handoff_jti_hash = ?5,
           handoff_expires_at = ?6,
           operator_id = ?7,
           reason = ?8
       where id = ?1
         and user_id = ?9
         and status = 'active'
         and revoked_at is null
         and redeemed_at is null
         and expires_at > ?2`,
    ).bind(
      candidate.id,
      now,
      impersonationSid,
      impersonationExpiresAt,
      handoffHash,
      handoffExpiresAt,
      operator,
      reason,
      input.userId,
    ),
    audit(
      env,
      "support_access.impersonate_start",
      { type: "user", id: input.userId },
      { kind: "system", id: null },
      {
        detail: {
          grantId: candidate.id,
          impersonationSid,
          operator,
          supportReason: reason,
          ttlMinutes: input.ttlMinutes,
        },
        when: {
          sql: `exists (select 1 from support_access_grants where id = ? and impersonation_sid = ?)`,
          args: [candidate.id, impersonationSid],
        },
      },
    ),
  ]);

  if ((updated?.meta.changes ?? 0) === 0) {
    throw new ApiError(
      "conflict",
      "Support access grant was already used or revoked",
    );
  }

  const handoffUrl = `${appOrigin(env)}${AUTH.supportAccessRedeem}?code=${encodeURIComponent(handoffCode)}`;
  return {
    grantId: candidate.id,
    userId: input.userId,
    impersonationSid,
    expiresAt: new Date(impersonationExpiresAt).toISOString(),
    handoffUrl,
    handoffExpiresAt: new Date(handoffExpiresAt).toISOString(),
  };
}

/**
 * Browser handoff: atomically consumes the single-use 60s handoff code and
 * mints the dedicated short-lived read-only support impersonation session token.
 */
export async function consumeSupportHandoffCode(
  env: Env,
  code: string,
  now = Date.now(),
): Promise<{ token: string; maxAgeS: number; expiresAt: number } | null> {
  if (!code || code.length < 16 || code.length > 256) return null;
  const hash = await sha256Hex(code);

  const row = await stmt(
    env.DB,
    `update support_access_grants
     set handoff_consumed_at = ?1
     where handoff_jti_hash = ?2
       and handoff_consumed_at is null
       and handoff_expires_at > ?1
       and status = 'live'
       and revoked_at is null
       and impersonation_ended_at is null
       and impersonation_expires_at > ?1
     returning ${GRANT_COLS}`,
  )
    .bind(now, hash)
    .first<GrantRow>();

  if (
    !row ||
    !row.impersonationSid ||
    row.impersonationExpiresAt === null ||
    !row.operatorId
  ) {
    return null;
  }

  const userRow = await getUserWithEpoch(env, row.userId);
  if (!userRow) return null;

  const remainingMs = row.impersonationExpiresAt - now;
  if (remainingMs <= 0) return null;

  const token = await signSupportImpersonationToken(env, {
    v: 1,
    sid: row.impersonationSid,
    gid: row.id,
    uid: row.userId,
    op: row.operatorId,
    iat: now,
    exp: row.impersonationExpiresAt,
    e: userRow.sessionEpoch,
    ro: 1,
  });

  return {
    token,
    maxAgeS: Math.max(1, Math.floor(remainingMs / 1000)),
    expiresAt: row.impersonationExpiresAt,
  };
}

/**
 * Per-request D1 verification of a live support impersonation session.
 * Returns null immediately if the customer ended access, the grant was revoked,
 * or the hard expiry has passed.
 */
export async function verifyLiveImpersonationGrant(
  env: Env,
  sid: string,
  grantId: string,
  userId: string,
  now = Date.now(),
): Promise<{
  grantId: string;
  impersonationExpiresAt: number;
  operatorId: string;
} | null> {
  const row = await stmt(
    env.DB,
    `select id as grantId, impersonation_expires_at as impersonationExpiresAt, operator_id as operatorId
     from support_access_grants
     where impersonation_sid = ?1
       and id = ?2
       and user_id = ?3
       and status = 'live'
       and revoked_at is null
       and impersonation_ended_at is null
       and impersonation_expires_at > ?4
     limit 1`,
  )
    .bind(sid, grantId, userId, now)
    .first<{
      grantId: string;
      impersonationExpiresAt: number;
      operatorId: string | null;
    }>();
  if (!row || !row.operatorId) return null;
  return {
    grantId: row.grantId,
    impersonationExpiresAt: row.impersonationExpiresAt,
    operatorId: row.operatorId,
  };
}

/** Operator exit: ends the live impersonation session and writes the audit row. */
export async function endImpersonationSession(
  env: Env,
  imp: ImpersonationContext,
  now = Date.now(),
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  await env.DB.batch([
    stmt(
      env.DB,
      `update support_access_grants
       set status = 'ended', impersonation_ended_at = ?2
       where impersonation_sid = ?1
         and id = ?3
         and status = 'live'
         and impersonation_ended_at is null`,
    ).bind(imp.sid, now, imp.grantId),
    audit(
      env,
      "support_access.impersonate_end",
      { type: "user", id: imp.userId },
      { kind: "system", id: null },
      {
        detail: {
          grantId: imp.grantId,
          impersonationSid: imp.sid,
          operator: auditText(imp.operator),
          endedBy: "operator",
        },
        when: {
          sql: `exists (select 1 from support_access_grants where id = ? and status = 'ended')`,
          args: [imp.grantId],
        },
      },
    ),
  ]);
  await revokeUserLive(env, imp.userId, "support_access_ended", ctx);
}
