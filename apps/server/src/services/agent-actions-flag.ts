import { AGENT_ACTIONS_FLAG, type Member } from "@oa/shared";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";

/** REST and MCP both publish versions or patch settings through these gates. */
export async function checkAgentOptIn(
  env: Env,
  member: Member,
  enabled: boolean | undefined,
  ownerId: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  if (enabled === undefined) return;
  if (member.id !== ownerId)
    throw new ApiError(
      "forbidden",
      "Only the artifact owner can change agent actions",
    );
  if (
    enabled &&
    !(
      await runtimeFlags(env, member, ctx, {
        allowStale: false,
        only: [AGENT_ACTIONS_FLAG],
      })
    )[AGENT_ACTIONS_FLAG]
  )
    throw new ApiError(
      "not_found",
      `Agent actions are disabled on this instance (${AGENT_ACTIONS_FLAG}).`,
      { reason: "feature_disabled", feature: AGENT_ACTIONS_FLAG },
    );
}
