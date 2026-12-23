// The abuse guards on a hosted AI turn, apart from what pays for it (#5711):
// the workspace suspension check and the concurrency and per-minute caps. A
// turn on Open Artifacts credits passes them inside its credit reservation
// (credits.ts reserveTurn); a turn on the workspace's own key passes them in
// admitTurn below and holds no credits. Both kinds count toward one set of
// caps, so neither path is a way round the other's.
//
// Nothing here reads a balance, and nothing here may import credits.ts.
import { type BillingTier, newId } from "@oa/shared";
import { type PlanLock, planError } from "../billing/plan.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";

/** Burst & concurrency rate limits for hosted AI turns. */
export interface HostedAiRateLimits {
  readonly maxConcurrentPerUser: number;
  readonly maxConcurrentPerWorkspace: number;
  readonly maxTurnsPerUserPerWindow: number;
  readonly maxTurnsPerWorkspacePerWindow: number;
  readonly windowMs: number;
  readonly reservationTtlMs: number;
}

export const MIN_RESERVATION_TTL_MS = 1_000;
export const MAX_RESERVATION_TTL_MS = 660_000;

export const DEFAULT_HOSTED_AI_RATE_LIMITS: HostedAiRateLimits = {
  maxConcurrentPerUser: 3,
  maxConcurrentPerWorkspace: 10,
  maxTurnsPerUserPerWindow: 20,
  maxTurnsPerWorkspacePerWindow: 60,
  windowMs: 60_000,
  reservationTtlMs: 180_000,
};

/** How long a turn may hold its slot: the caller's wish within the bounds, else the default. */
export function turnTtlMs(
  wish: number | undefined,
  limits: HostedAiRateLimits,
): number {
  return wish !== undefined && Number.isFinite(wish)
    ? Math.min(
        MAX_RESERVATION_TTL_MS,
        Math.max(MIN_RESERVATION_TTL_MS, Math.floor(wish)),
      )
    : limits.reservationTtlMs;
}

/** Refuses a new turn on a suspended workspace, whoever would pay for it. */
export function assertNotSuspended(plan: {
  tier: BillingTier;
  suspended: boolean;
  lock: PlanLock | null;
}): void {
  if (plan.suspended)
    throw planError(
      plan.lock ?? { mode: "readOnly", tier: plan.tier, reason: "suspended" },
    );
}

type Params = {
  scope: string;
  user: string;
  now: string;
  windowStart: string;
};

/** The four counts the caps are checked against, as SQL over the caller's own bound parameters. */
const turnCounts = (p: Params) => {
  const sum = (who: string, held: string, admitted: string) =>
    `((SELECT COUNT(*) FROM ai_credit_reservations WHERE scope_id = ${p.scope}${who} AND ${held})
      + (SELECT COUNT(*) FROM ai_turn_admissions WHERE scope_id = ${p.scope}${who} AND ${admitted}))`;
  const active = [
    `state = 'active' AND expires_at > ${p.now}`,
    `ended_at IS NULL AND expires_at > ${p.now}`,
  ] as const;
  const recent = [
    `created_at >= ${p.windowStart}`,
    `created_at >= ${p.windowStart}`,
  ] as const;
  const mine = ` AND user_id = ${p.user}`;
  return {
    userActive: sum(mine, ...active),
    workspaceActive: sum("", ...active),
    userWindow: sum(mine, ...recent),
    workspaceWindow: sum("", ...recent),
  };
};

/**
 * The caps as one SQL condition. It belongs inside the INSERT that takes the
 * slot, so the check and the write are one atomic statement.
 */
export function withinTurnLimits(
  p: Params & {
    maxUserActive: string;
    maxWorkspaceActive: string;
    maxUserWindow: string;
    maxWorkspaceWindow: string;
  },
): string {
  const n = turnCounts(p);
  return `${n.userActive} < ${p.maxUserActive}
    AND ${n.workspaceActive} < ${p.maxWorkspaceActive}
    AND ${n.userWindow} < ${p.maxUserWindow}
    AND ${n.workspaceWindow} < ${p.maxWorkspaceWindow}`;
}

const COUNTS = (() => {
  const n = turnCounts({
    scope: "?1",
    user: "?2",
    now: "?3",
    windowStart: "?4",
  });
  return `SELECT ${n.userActive} AS user_active, ${n.workspaceActive} AS ws_active,
    ${n.userWindow} AS user_window, ${n.workspaceWindow} AS ws_window`;
})();

type Who = { scopeId: string; userId: string; now: number };

/** Throws the 429 for the cap that refused a turn; returns when none did. */
export async function throwIfTurnLimited(
  env: Env,
  { scopeId, userId, now }: Who,
  limits: HostedAiRateLimits,
): Promise<void> {
  const counts = await env.DB.prepare(COUNTS)
    .bind(scopeId, userId, now, now - limits.windowMs)
    .first<{
      user_active: number;
      ws_active: number;
      user_window: number;
      ws_window: number;
    }>();
  const refuse = (
    message: string,
    scope: "user" | "workspace",
    reason: "concurrent_limit" | "burst_limit",
  ) =>
    new ApiError(
      "rate_limited",
      message,
      { scope, reason },
      {
        "retry-after":
          reason === "concurrent_limit"
            ? "5"
            : String(Math.max(1, Math.ceil(limits.windowMs / 1000))),
      },
    );
  if ((counts?.user_active ?? 0) >= limits.maxConcurrentPerUser)
    throw refuse(
      "Too many concurrent hosted AI requests for this user.",
      "user",
      "concurrent_limit",
    );
  if ((counts?.ws_active ?? 0) >= limits.maxConcurrentPerWorkspace)
    throw refuse(
      "Too many concurrent hosted AI requests for this workspace.",
      "workspace",
      "concurrent_limit",
    );
  if ((counts?.user_window ?? 0) >= limits.maxTurnsPerUserPerWindow)
    throw refuse(
      "Hosted AI turn rate limit reached for this user. Try again shortly.",
      "user",
      "burst_limit",
    );
  if ((counts?.ws_window ?? 0) >= limits.maxTurnsPerWorkspacePerWindow)
    throw refuse(
      "Hosted AI turn rate limit reached for this workspace. Try again shortly.",
      "workspace",
      "burst_limit",
    );
}

export type TurnAdmission = { id: string; expiresAt: number };

const ADMIT = `INSERT INTO ai_turn_admissions (id, scope_id, user_id, created_at, expires_at)
  SELECT ?1, ?2, ?3, ?4, ?5
  WHERE ${withinTurnLimits({
    scope: "?2",
    user: "?3",
    now: "?4",
    windowStart: "?6",
    maxUserActive: "?7",
    maxWorkspaceActive: "?8",
    maxUserWindow: "?9",
    maxWorkspaceWindow: "?10",
  })}
  RETURNING id`;

/**
 * Takes a turn slot under the caps and holds no credits. The caller checks the
 * plan first (assertNotSuspended, or byok.ts admitByokTurn, which does both)
 * and gives the slot back with endTurn. A slot nobody gives back ends at its
 * expiry.
 */
export async function admitTurn(
  env: Env,
  input: {
    scopeId: string;
    userId: string;
    now?: number;
    ttlMs?: number;
    limits?: Partial<HostedAiRateLimits>;
  },
): Promise<TurnAdmission> {
  const limits = { ...DEFAULT_HOSTED_AI_RATE_LIMITS, ...input.limits };
  const { scopeId, userId, now = Date.now() } = input;
  const id = `adm_${newId()}`;
  const expiresAt = now + turnTtlMs(input.ttlMs, limits);
  const windowStart = now - limits.windowMs;
  const [, inserted] = await env.DB.batch<{ id: string }>([
    // Rows that no longer count toward any cap.
    env.DB.prepare(
      `DELETE FROM ai_turn_admissions WHERE scope_id = ?1 AND created_at < ?2
        AND (ended_at IS NOT NULL OR expires_at <= ?3)`,
    ).bind(scopeId, windowStart, now),
    env.DB.prepare(ADMIT).bind(
      id,
      scopeId,
      userId,
      now,
      expiresAt,
      windowStart,
      limits.maxConcurrentPerUser,
      limits.maxConcurrentPerWorkspace,
      limits.maxTurnsPerUserPerWindow,
      limits.maxTurnsPerWorkspacePerWindow,
    ),
  ]);
  if (inserted?.results.length) return { id, expiresAt };
  await throwIfTurnLimited(env, { scopeId, userId, now }, limits);
  // A slot came free between the refusal and the count.
  throw new ApiError(
    "rate_limited",
    "Hosted AI is busy. Try again shortly.",
    { scope: "workspace", reason: "concurrent_limit" },
    { "retry-after": "5" },
  );
}

/** Gives a slot back. Safe to repeat. */
export async function endTurn(
  env: Env,
  id: string,
  now = Date.now(),
): Promise<void> {
  await env.DB.prepare(
    "UPDATE ai_turn_admissions SET ended_at = ?1 WHERE id = ?2 AND ended_at IS NULL",
  )
    .bind(now, id)
    .run();
}
