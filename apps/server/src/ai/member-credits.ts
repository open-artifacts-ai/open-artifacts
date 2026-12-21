import { AI_MEMBER_CREDITS_FLAG } from "@oa/shared";
import { BILLED_MEMBER } from "../billing/seats.js";
import type { Env } from "../env.js";
import { runtimeFlagsDetailed } from "../flags/index.js";
import { ApiError } from "../http/errors.js";

export const CREDIT_MEMBER = `${BILLED_MEMBER} AND erased_at IS NULL AND erase_claimed_at IS NULL
  AND NOT (EXISTS(SELECT 1 FROM directory_state WHERE key='sync.state' AND value='customer_mismatch')
    AND EXISTS(SELECT 1 FROM identities WHERE user_id=users.id AND provider='google' AND directory_bound=1))`;

// Resolve once per reservation against the install, independent of the member
// or entry point. Falling back to shared spend during an outage would allow
// members to use unassigned prepaid funds.
export async function memberCreditsEnabled(env: Env): Promise<boolean> {
  const resolved = await runtimeFlagsDetailed(
    env,
    { id: "anon", role: "guest", email: "" },
    undefined,
    { allowStale: false },
  );
  if (
    resolved.snapshotUnavailable &&
    resolved.source[AI_MEMBER_CREDITS_FLAG] !== "operator"
  ) {
    throw new ApiError(
      "ai_unavailable",
      "Could not check credit limits. Try again shortly.",
    );
  }
  return resolved.flags[AI_MEMBER_CREDITS_FLAG];
}

// The caller supplies one req(scope, member, period, cap, now_ms, omit_id, projected)
// row. Compute both ceilings within the actual INSERT, never from a previous
// read. A pre-rollout hold has no split, so reserve it conservatively against
// both sources until it settles. Only prepaid commitments survive month end.
const MEMBER_BUDGET = `
holds AS (
  SELECT
    COALESCE(SUM(CASE WHEN r.period_key = q.period THEN
      r.reserved_micro_usd - COALESCE(r.held_prepaid_micro_usd, 0) ELSE 0 END), 0) AS included,
    COALESCE(SUM(CASE WHEN r.period_key = q.period AND r.user_id = q.member THEN
      r.reserved_micro_usd - COALESCE(r.held_prepaid_micro_usd, 0) ELSE 0 END), 0) AS mine,
    COALESCE(SUM(COALESCE(r.held_prepaid_micro_usd, r.reserved_micro_usd)), 0) AS prepaid,
    COALESCE(SUM(CASE WHEN r.user_id = q.member THEN
      COALESCE(r.held_prepaid_micro_usd, r.reserved_micro_usd) ELSE 0 END), 0) AS assigned
  FROM req q JOIN ai_credit_reservations r ON r.scope_id = q.scope
  WHERE r.state = 'active' AND r.expires_at > q.now_ms AND r.id IS NOT q.omit_id
),
balances AS (
  SELECT
    MAX(COALESCE(al.granted_micro_usd, 0), q.projected) - COALESCE(al.used_micro_usd, 0) - h.included AS workspaceIncluded,
    COALESCE(ac.prepaid_balance_micro_usd, 0) - h.prepaid AS workspacePrepaid,
    MAX(0,q.cap + COALESCE((
      SELECT SUM(l.included_delta_micro_usd) FROM ai_credit_ledger l
      WHERE l.scope_id = q.scope AND l.user_id = q.member
        AND l.period_key = q.period AND l.kind = 'turn_usage'
    ), 0)) AS monthlyLeft,
    CASE WHEN a.revision='released' AND q.omit_id IS NOT NULL THEN
      h.assigned + COALESCE((SELECT held_prepaid_micro_usd FROM ai_credit_reservations
        WHERE id=q.omit_id AND state='active' AND expires_at>q.now_ms),0)
    ELSE COALESCE(a.remaining_micro_usd, 0) END AS assignedLeft, h.mine, h.assigned
  FROM req q CROSS JOIN holds h
  LEFT JOIN ai_credit_allowances al ON al.scope_id = q.scope AND al.period_key = q.period
  LEFT JOIN ai_credit_accounts ac ON ac.scope_id = q.scope
  LEFT JOIN ai_credit_allocations a ON a.scope_id = q.scope AND a.user_id = q.member
),
budget AS (
  SELECT
    MAX(0, MIN(workspaceIncluded, monthlyLeft - mine)) AS included,
    MAX(0, MIN(workspacePrepaid, assignedLeft - assigned)) AS prepaid
  FROM balances
)`;

// A continuation needs its entire bound. Diagnose the failed admission
// in the reservation transaction, before another turn can alter the reason.
export type LimitReason =
  | "workspace"
  | "partial"
  | "reserved"
  | "empty"
  | "prepaid";
export class ContinuationLimit extends Error {
  constructor(readonly reason: LimitReason) {
    super("Continuation unavailable");
  }
}

export const CONTINUATION_LIMIT = `
  WITH req(scope, member, period, cap, now_ms, omit_id, projected) AS (VALUES (?1, ?2, ?3, ?4, ?5, NULL, 0)),
  ${MEMBER_BUDGET}
  SELECT CASE
    WHEN available < personal AND (personal >= ?6 OR available = 0) THEN 'workspace'
    WHEN available > 0 THEN 'partial'
    WHEN held > 0 THEN 'reserved'
    WHEN ?4 = 0 THEN 'prepaid'
    ELSE 'empty'
  END AS reason FROM (
    SELECT included + prepaid AS available,
      MAX(0,monthlyLeft-mine) + MAX(0,assignedLeft-assigned) AS personal,
      MIN(monthlyLeft,mine) + MIN(assignedLeft,assigned) AS held
    FROM balances CROSS JOIN budget
  )
  WHERE available < ?6
    AND EXISTS (SELECT 1 FROM users WHERE id=?2 AND ${CREDIT_MEMBER})`;

// Parameters 1..13 match the pooled form. The last two parameters pin
// the member's grant and the minimum amount needed to start.
export const MEMBER_RESERVATION = `
  WITH req(scope, member, period, cap, now_ms, omit_id, projected) AS (VALUES (?2, ?3, ?4, ?14, ?7, NULL, 0)),
  ${MEMBER_BUDGET}
  INSERT INTO ai_credit_reservations (
    id, scope_id, user_id, period_key, model, reserved_micro_usd, state, created_at, expires_at,
    member_limit_micro_usd, held_prepaid_micro_usd
  )
  SELECT ?1, ?2, ?3, ?4, ?5, MIN(?6, included + prepaid), 'active', ?7, ?8,
    ?14, MIN(prepaid, MAX(0, ?6 - included))
  FROM budget
  WHERE included + prepaid >= ?15
    AND EXISTS (SELECT 1 FROM users WHERE id = ?3 AND ${CREDIT_MEMBER})`;

// Settlement may exceed an estimate, or arrive after expiry. Recompute the
// remaining share excluding this hold, protecting all other live holds.
export const MEMBER_SETTLEMENT = `
  WITH req(scope, member, period, cap, now_ms, omit_id, projected) AS (
    SELECT scope_id, user_id, period_key, member_limit_micro_usd, ?10, id, 0
    FROM ai_credit_reservations WHERE id = ?11 AND member_limit_micro_usd IS NOT NULL
  ),
  ${MEMBER_BUDGET},
  charge AS (
    SELECT MIN(?7, included) AS monthly, MIN(MAX(0, ?7 - included), prepaid) AS extra FROM budget
  )`;

export const MEMBER_DEBIT = `
  UPDATE ai_credit_allocations SET remaining_micro_usd = remaining_micro_usd + (
    SELECT prepaid_delta_micro_usd FROM ai_credit_ledger WHERE id = ?1
  ), updated_at = ?2, revision = ?1
  WHERE scope_id = ?3 AND user_id = ?4 AND revision!='released'
    AND EXISTS (SELECT 1 FROM ai_credit_ledger WHERE id = ?1 AND prepaid_delta_micro_usd < 0)`;

// #5579. Run in the ledger batch after pooled spend, or BEFORE a paid grant
// increases the balance. Existing assignments can outlive a plan/flag switch.
// Only this batch's new ledger id can change them. A replay is a no-op.
//
// Protect held prepaid first, including holds for seats since released. Scale
// only the remaining shares. Each member receives the difference between two
// consecutive cumulative amounts in stable user order. Thus rounding to whole
// micro-USD never creates money or leaves rounding dust in the unassigned pool.
export const RECONCILE_PREPAID = `
  WITH RECURSIVE
  funds AS (
    SELECT prepaid_balance_micro_usd AS balance
    FROM ai_credit_accounts WHERE scope_id=?1
      AND EXISTS (SELECT 1 FROM ai_credit_ledger
        WHERE id=?2 AND scope_id=?1 AND prepaid_delta_micro_usd<>0)
  ),
  held AS (
    -- Erasure removes the allocation. A released seat keeps its live holds
    -- despite having zero spendable funds. Other holds need a backing share.
    SELECT r.user_id, CASE WHEN a.revision='released' THEN SUM(r.held_prepaid_micro_usd)
      ELSE MIN(a.remaining_micro_usd,SUM(r.held_prepaid_micro_usd)) END AS amount
    FROM ai_credit_reservations r
    JOIN ai_credit_allocations a ON a.scope_id=r.scope_id AND a.user_id=r.user_id
    WHERE r.scope_id=?1 AND r.state='active' AND r.expires_at>?3 AND r.held_prepaid_micro_usd>0
    GROUP BY r.user_id,a.revision,a.remaining_micro_usd
  ),
  weights AS (
    SELECT a.user_id, COALESCE(h.amount,0) AS protected,
      a.remaining_micro_usd - COALESCE(h.amount,0) AS weight
    FROM ai_credit_allocations a LEFT JOIN held h ON h.user_id=a.user_id
    WHERE a.scope_id=?1 AND a.revision!='released'
      AND a.remaining_micro_usd>COALESCE(h.amount,0)
  ),
  budget AS (
    SELECT MAX(0,balance-COALESCE((SELECT SUM(amount) FROM held),0)) AS pool,
      (SELECT SUM(weight) FROM weights) AS total FROM funds
  ),
  ranges AS (
    SELECT user_id, protected, SUM(weight) OVER (ORDER BY user_id) AS endpoint, pool, total
    FROM budget CROSS JOIN weights WHERE pool<total
  ),
  -- floor(endpoint * pool / total), using integer math even when the
  -- intermediate product would overflow SQLite's signed 64-bit integer.
  -- For large products accumulate the quotient and remainder bit by bit.
  scale(user_id, protected, multiplier, total, whole, remainder, scaled, carry) AS (
    SELECT user_id, protected, pool, total, endpoint / total, endpoint % total, 0, 0
    FROM ranges WHERE endpoint>9223372036854775807 / MAX(pool,1)
    UNION ALL
    SELECT user_id, protected, multiplier / 2, total,
      whole * 2 + (remainder * 2) / total, (remainder * 2) % total,
      scaled + (multiplier % 2) * whole + (carry + (multiplier % 2) * remainder) / total,
      (carry + (multiplier % 2) * remainder) % total
    FROM scale WHERE multiplier>0
  ),
  cuts AS (
    SELECT user_id, protected, (endpoint * pool) / total AS scaled FROM ranges
    WHERE endpoint<=9223372036854775807 / MAX(pool,1)
    UNION ALL SELECT user_id, protected, scaled FROM scale WHERE multiplier=0
  ),
  targets AS (
    SELECT user_id, protected + scaled - LAG(scaled,1,0) OVER (ORDER BY user_id) AS amount
    FROM cuts
  )
  UPDATE ai_credit_allocations AS a
  SET remaining_micro_usd=t.amount, revision=?2, updated_at=?3
  FROM targets AS t
  WHERE a.scope_id=?1 AND a.user_id=t.user_id AND a.remaining_micro_usd>t.amount`;

// Projection for the signed-in member only. A workspace ceiling can limit
// availability, but its exact size and other members' usage stay private.
export const PERSONAL_BALANCE = `
  WITH req(scope, member, period, cap, now_ms, omit_id, projected) AS (VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?7)),
  ${MEMBER_BUDGET}
  SELECT monthlyLeft AS includedRemainingMicroUsd, assignedLeft AS assignedMicroUsd,
    included + prepaid AS availableMicroUsd,
    COALESCE((SELECT SUM(CASE WHEN period_key=?3 THEN reserved_micro_usd
      ELSE COALESCE(held_prepaid_micro_usd, reserved_micro_usd) END)
      FROM ai_credit_reservations
      WHERE scope_id=?1 AND user_id=?2 AND state='active' AND expires_at>?5),0) AS reservedMicroUsd,
    (included + prepaid < MAX(0,monthlyLeft-mine) + MAX(0,assignedLeft-assigned)) AS limited
  FROM balances CROSS JOIN budget
  WHERE EXISTS (SELECT 1 FROM users WHERE id=?2 AND session_epoch=?6 AND ${CREDIT_MEMBER})`;
