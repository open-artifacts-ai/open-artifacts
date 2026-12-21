import {
  HOSTED_AI_FLAG,
  type Member,
  PersonalAiCreditsSchema,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { billingOn } from "../billing/plan.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { isOutsideUser } from "../services/mention-guards.js";
import {
  DEFAULT_CREDIT_SCOPE,
  monthlyAllowanceForPlan,
  resolvePlanForCredits,
  utcPeriodKey,
} from "./credits.js";
import { memberCreditsEnabled, PERSONAL_BALANCE } from "./member-credits.js";

const hidden = () => new ApiError("not_found", "Not found");
export async function personalAiCredits(env: Env, user: Member, epoch: number) {
  if (
    !billingOn(env) ||
    !canConnect(user) ||
    isOutsideUser(env, user) ||
    !(await runtimeFlags(env, user, undefined, { allowStale: false }))[
      HOSTED_AI_FLAG
    ] ||
    !(await memberCreditsEnabled(env))
  )
    throw hidden();
  const now = Date.now();
  const plan = await resolvePlanForCredits(env, now);
  if (plan.suspended || (plan.tier !== "team" && plan.tier !== "business"))
    throw hidden();
  // Project the same monthly grant a reservation would ensure. A balance
  // read never creates accounts, grants, audit rows or payment requests.
  const cap = plan.allowanceEligible ? monthlyAllowanceForPlan(plan.tier) : 0;
  const periodKey = utcPeriodKey(now);
  const row = await env.DB.prepare(PERSONAL_BALANCE)
    .bind(
      DEFAULT_CREDIT_SCOPE,
      user.id,
      periodKey,
      cap,
      now,
      epoch,
      cap * plan.seatCount,
    )
    .first<{
      includedRemainingMicroUsd: number;
      assignedMicroUsd: number;
      availableMicroUsd: number;
      reservedMicroUsd: number;
      limited: number;
    }>();
  if (!row) throw hidden();
  const { limited, ...personal } = row;
  const d = new Date(now);
  return PersonalAiCreditsSchema.parse({
    ...personal,
    periodKey,
    monthlyAllowanceMicroUsd: cap,
    resetsAt: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1),
    workspaceLimited: limited === 1,
  });
}
