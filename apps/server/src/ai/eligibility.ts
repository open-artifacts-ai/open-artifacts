import type { Member } from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import type { Env } from "../env.js";
import { isGuestUser, isOutsideUser } from "../services/mention-guards.js";

/**
 * Whether `user` is an eligible billed/team member for built-in `@Assistant`:
 * active team role, not a guest, not an outside member, and `canConnect(user)`
 * (blocks restricted manual/synced members and suspended accounts) (#5586).
 */
export function isEligibleForHostedAi(
  env: Env,
  user: Member | null | undefined,
): user is Member {
  return (
    !!user &&
    !isGuestUser(user) &&
    !isOutsideUser(env, user) &&
    canConnect(user)
  );
}
