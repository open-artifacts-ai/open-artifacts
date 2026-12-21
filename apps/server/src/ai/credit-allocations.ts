// #5579. Only human billing owners can earmark existing prepaid funds.
// No checkout or balance mutation here. Consumption uses the common meter.
import {
  HOSTED_AI_FLAG,
  isId,
  type Member,
  MICRO_USD_PER_AI_CREDIT,
  newId,
} from "@oa/shared";
import { z } from "zod";
import { callerOf, capOfCaller } from "../auth/authz.js";
import { isOwnerRole, orgCan } from "../auth/policy.js";
import { billingOn, CHECK_KEY, PLAN_KEY, planOfRaw } from "../billing/plan.js";
import { BILLED_MEMBER } from "../billing/seats.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { allocationAuditId, audit, userActor } from "../services/audit.js";
import { getUserWithEpoch } from "../services/users.js";
import { sha256Hex } from "../util/crypto.js";
import { DEFAULT_CREDIT_SCOPE } from "./credits.js";
import { memberCreditsEnabled } from "./member-credits.js";

const scope = DEFAULT_CREDIT_SCOPE;
const hidden = () => new ApiError("not_found", "Not found");
const changed = () =>
  new ApiError("conflict", "Refresh balances before assigning credits.");

export const AssignCredits = z.strictObject({
  requestId: z.string().refine(isId),
  memberId: z.string().refine(isId),
  credits: z
    .int()
    .min(1)
    .max(Math.floor(Number.MAX_SAFE_INTEGER / MICRO_USD_PER_AI_CREDIT)),
  revision: z.string().regex(/^[0-9a-f]{64}$/),
});
type Assignment = z.infer<typeof AssignCredits>;

type Actor = { user: Member; epoch: number };
const PLAN = `(SELECT value FROM settings WHERE key='${PLAN_KEY}')`;
const CHECK = `(SELECT value FROM settings WHERE key='${CHECK_KEY}')`;

async function owner(env: Env, actor: Actor) {
  if (
    !billingOn(env) ||
    !isOwnerRole(actor.user.role) ||
    capOfCaller(callerOf(actor.user))
  )
    throw hidden();
  const live = await getUserWithEpoch(env, actor.user.id, { cookie: true });
  if (
    !live ||
    live.sessionEpoch !== actor.epoch ||
    !isOwnerRole(live.user.role) ||
    capOfCaller(callerOf(live.user)) ||
    !orgCan(live.user, "billing.allocate")
  )
    throw hidden();
  const flags = await runtimeFlags(env, live.user, undefined, {
    allowStale: false,
  });
  if (!flags[HOSTED_AI_FLAG] || !(await memberCreditsEnabled(env)))
    throw hidden();
  const raw = await env.DB.prepare(
    `SELECT ${PLAN} AS plan, ${CHECK} AS checked`,
  ).first<{ plan: string | null; checked: string | null }>();
  if (!raw) throw hidden();
  const plan = planOfRaw(env, raw.plan, raw.checked, Date.now(), {
    gate: true,
  });
  if (!plan || plan.lock || (plan.tier !== "team" && plan.tier !== "business"))
    throw hidden();
  return raw;
}

// Pre-rollout pooled requests can still settle against the account. Wait
// until they drain before accepting an owner assignment.
const AVAILABLE = `CASE WHEN EXISTS(
  SELECT 1 FROM ai_credit_reservations
  WHERE scope_id=?1 AND state='active' AND expires_at>?2 AND member_limit_micro_usd IS NULL
) THEN 0 ELSE MAX(0,
  COALESCE((SELECT prepaid_balance_micro_usd FROM ai_credit_accounts WHERE scope_id=?1),0) -
  COALESCE((SELECT SUM(remaining_micro_usd) FROM ai_credit_allocations WHERE scope_id=?1),0))
END`;
const ELIGIBLE = `${BILLED_MEMBER} AND erased_at IS NULL AND erase_claimed_at IS NULL
  AND NOT (EXISTS(SELECT 1 FROM directory_state WHERE key='sync.state' AND value='customer_mismatch')
    AND EXISTS(SELECT 1 FROM identities WHERE user_id=users.id AND provider='google' AND directory_bound=1))`;

interface Recipient {
  id: string;
  name: string;
  email: string;
  epoch: number;
  remainingMicroUsd: number;
  revision: string | null;
}
const recipientSql = `SELECT users.id AS id, COALESCE(display_name,name) AS name, email,
  session_epoch AS epoch, COALESCE(a.remaining_micro_usd,0) AS remainingMicroUsd, a.revision
  FROM users LEFT JOIN ai_credit_allocations a ON a.scope_id=?1 AND a.user_id=users.id
  WHERE ${ELIGIBLE}`;

function revision(row: Recipient, free: number) {
  return sha256Hex(
    JSON.stringify([
      row.id,
      row.name,
      row.email,
      row.epoch,
      row.remainingMicroUsd,
      row.revision,
      free,
    ]),
  );
}

export async function allocationPage(env: Env, actor: Actor, after = "") {
  await owner(env, actor);
  const [funds, people] = await env.DB.batch([
    env.DB.prepare(`SELECT ${AVAILABLE} AS free`).bind(scope, Date.now()),
    env.DB.prepare(
      `${recipientSql} AND users.id>?2 ORDER BY users.id LIMIT 51`,
    ).bind(scope, after),
  ]);
  const free = (funds.results[0] as { free: number }).free;
  const rows = people.results as unknown as Recipient[];
  return {
    unassignedMicroUsd: free,
    next: rows.length > 50 ? rows[49]?.id : null,
    members: await Promise.all(
      rows.slice(0, 50).map(async (r) => ({
        id: r.id,
        name: r.name,
        email: r.email,
        remainingMicroUsd: r.remainingMicroUsd,
        revision: await revision(r, free),
      })),
    ),
  };
}

// A request id identifies one owner and one immutable assignment. GET recovery
// never submits another mutation. Never expose a different owner's receipt.
async function receipt(env: Env, actor: Actor, requestId: string) {
  return env.DB.prepare(`SELECT json_extract(detail,'$.recipient') AS memberId,
    json_extract(detail,'$.credits') AS credits, json_extract(detail,'$.revision') AS revision
    FROM audit_events WHERE id=?1 AND actor_kind='user' AND actor_id=?2
      AND action='settings.change' AND json_extract(detail,'$.creditAssignment')=1`)
    .bind(requestId, actor.user.id)
    .first<{ memberId: string; credits: number; revision: string }>();
}
export async function assignmentStatus(
  env: Env,
  actor: Actor,
  requestId: string,
) {
  await owner(env, actor);
  if (!isId(requestId)) throw hidden();
  return receipt(env, actor, await allocationAuditId(actor.user.id, requestId));
}

export async function assignCredits(env: Env, actor: Actor, input: Assignment) {
  const raw = await owner(env, actor);
  const parsed = AssignCredits.safeParse(input);
  if (!parsed.success)
    throw new ApiError("bad_request", "Invalid credit assignment.");
  const { requestId, memberId, credits, revision: expected } = parsed.data;
  const receiptId = await allocationAuditId(actor.user.id, requestId);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT r.*, ${AVAILABLE} AS free FROM (${recipientSql} AND users.id=?3) r`,
  )
    .bind(scope, now, memberId)
    .first<Recipient & { free: number }>();
  const amount = credits * MICRO_USD_PER_AI_CREDIT;
  if (
    row &&
    row.free >= amount &&
    (await revision(row, row.free)) === expected
  ) {
    // Compare the reviewed recipient, share, actor, plan and available pool
    // inside the write. A second owner or a settlement can win the race.
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO ai_credit_allocations(scope_id,user_id,remaining_micro_usd,revision,updated_at)
        SELECT ?1,?3,?4,?5,?2 WHERE ${AVAILABLE}=?6
          AND NOT EXISTS(SELECT 1 FROM audit_events WHERE id=?7)
          AND ${PLAN} IS ?8 AND ${CHECK} IS ?9
          AND EXISTS(SELECT 1 FROM users WHERE id=?10 AND role='owner' AND session_epoch=?11 AND ${ELIGIBLE})
          AND EXISTS(SELECT 1 FROM users WHERE id=?3 AND session_epoch=?12 AND email=?13
            AND COALESCE(display_name,name)=?14 AND ${ELIGIBLE})
          AND (SELECT revision FROM ai_credit_allocations WHERE scope_id=?1 AND user_id=?3) IS ?15
        ON CONFLICT(scope_id,user_id) DO UPDATE SET
          remaining_micro_usd=remaining_micro_usd+excluded.remaining_micro_usd,
          revision=excluded.revision,updated_at=excluded.updated_at`).bind(
        scope,
        now,
        memberId,
        amount,
        newId(),
        row.free,
        receiptId,
        raw.plan,
        raw.checked,
        actor.user.id,
        actor.epoch,
        row.epoch,
        row.email,
        row.name,
        row.revision,
      ),
      audit(
        env,
        "settings.change",
        { type: "settings", id: "instance" },
        userActor(actor.user.id),
        {
          id: receiptId,
          detail: {
            creditAssignment: true,
            recipient: memberId,
            credits,
            revision: expected,
          },
          when: { sql: "changes()>0", args: [] },
        },
      ),
    ]);
  }
  const done = await receipt(env, actor, receiptId);
  if (
    !done ||
    done.memberId !== memberId ||
    done.credits !== credits ||
    done.revision !== expected
  )
    throw changed();
  return done;
}
