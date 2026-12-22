import { PLAN_STALE_MS, parseTier } from "@oa/shared";
import type { Env } from "../env.js";
import { configuredOwnerEmail, contactIdSql } from "./contact.js";
import { billingActive, billingOn, CHECK_KEY, PLAN_KEY } from "./plan.js";

/**
 * Hosted billing create/write entitlement predicate in SQLite matching
 * `effectivePlan` + `withEpoch` + `mayCreate` (`refuseViewOnly` + `cap = "plan"`):
 * - Blocks EVERYONE (including billing contact) under unpaid-Solo `viewOnly`
 *   (lapsed or past-due grace expired on Solo / expired Trial).
 * - Blocks every non-billing-contact member whenever `plan.lock !== null`
 *   (solo, free, ended trial, suspended, lapsed, expired past-due, or >7d
 *   billing outage) so a mid-request billing downgrade can NEVER create or
 *   mutate memory.
 */
export function billingCreateEntitlementSql(
  env: Env,
  assistant = false,
): {
  sql: string;
  params: unknown[];
} {
  if (!(assistant ? billingOn(env) : billingActive(env)))
    return { sql: "", params: [] };
  const provisioned = parseTier(env.TIER);
  const provPaid = provisioned === "team" || provisioned === "business" ? 1 : 0;
  const provUncapped =
    provisioned === "team" ||
    provisioned === "business" ||
    provisioned === "trial"
      ? 1
      : 0;
  const bp = `(select bs.value from settings bs where bs.key = '${PLAN_KEY}' and json_valid(bs.value))`;
  const bc = `(select bcs.value from settings bcs where bcs.key = '${CHECK_KEY}' and json_valid(bcs.value))`;
  const nowMs = `cast(round(unixepoch('subsec') * 1000) as integer)`;
  const isContact = `(mu.role = 'owner' and mu.id is ${contactIdSql("?")})`;
  const noRow = `(${bp} is null or (json_extract(${bp}, '$.version') = 0 and ${provPaid} = 1))`;
  const good = `max(coalesce(json_extract(${bp}, '$.asOf'), -1), coalesce(json_extract(${bc}, '$.lastGoodAt'), -1))`;
  const since = `(case when ${good} >= 0 then ${good} else json_extract(${bc}, '$.failingSince') end)`;
  const stale = `(${since} is not null and (${nowMs} - ${since}) > ${PLAN_STALE_MS})`;
  const effTier = `(case when ${noRow} then '${provisioned ?? "solo"}' when json_extract(${bp}, '$.tier') = 'trial' and json_extract(${bp}, '$.trialEndsAt') is not null and ${nowMs} > json_extract(${bp}, '$.trialEndsAt') then 'solo' else coalesce(json_extract(${bp}, '$.tier'), 'solo') end)`;
  const effStatus = `(case when ${noRow} then 'active' else coalesce(json_extract(${bp}, '$.status'), 'active') end)`;
  const graceOver = `(${effStatus} = 'past_due' and ${nowMs} > coalesce(json_extract(${bp}, '$.graceUntil'), coalesce(json_extract(${bp}, '$.asOf'), ${nowMs}) + ${PLAN_STALE_MS}))`;
  const isViewOnly = `(not ${stale} and ${effTier} = 'solo' and (${effStatus} = 'lapsed' or ${graceOver}))`;
  const isUncapped = `(not ${stale} and ${effStatus} not in ('suspended', 'lapsed') and not ${graceOver} and (case when ${noRow} then ${provUncapped} = 1 else (${effTier} in ('team', 'business') or (${effTier} = 'trial' and json_extract(${bp}, '$.trialEndsAt') is not null and ${nowMs} <= json_extract(${bp}, '$.trialEndsAt'))) end))`;
  // The Assistant runs in background jobs without the interactive billing
  // binding. A Solo contact can still write, but a read-only lock blocks
  // everyone, including that contact. Re-evaluate the cached plan at commit.
  if (assistant)
    return {
      sql: ` and not ${stale} and ${effStatus} not in ('suspended','lapsed') and not ${graceOver} and (${isUncapped} or (${effTier} in ('free','solo') and ${isContact}))`,
      params: [configuredOwnerEmail(env)],
    };
  return {
    sql: ` and not ${isViewOnly} and (${isUncapped} or ${isContact})`,
    params: [configuredOwnerEmail(env)],
  };
}
