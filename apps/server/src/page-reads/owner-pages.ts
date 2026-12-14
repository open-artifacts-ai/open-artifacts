// Does this person own a real page: not the provisioner's self-test, not the
// seeded Welcome? The referral trigger (cloud #883) asks before reporting a
// first publish. The SQL is built per call: services/onboarding.ts imports
// this module's index, so its fragments are read at call time, not load time.
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { NOT_A_WELCOME, SELF_TEST } from "../services/onboarding.js";

export async function ownsRealPage(env: Env, userId: string): Promise<boolean> {
  const row = await stmt(
    env.DB,
    `select 1 as x from artifacts where owner_id = ?1 and deleted_at is null
       and not ${SELF_TEST} and ${NOT_A_WELCOME} limit 1`,
  )
    .bind(userId)
    .first();
  return row != null;
}
