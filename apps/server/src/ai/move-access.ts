import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  BULK_MCP_MOVE_FLAG,
  HOSTED_AI_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { capOfCaller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import {
  assistantPrivateRecordPage,
  authorizePage,
  mintHostedAiJobCaller,
} from "../page-reads/index.js";

export function moveEnabled(flags: RuntimeFlags, bulk: boolean) {
  return (
    flags[HOSTED_AI_FLAG] &&
    flags[AI_TOOL_SEARCH_FLAG] &&
    flags[AI_GUARDED_AUTHORING_FLAG] &&
    flags["folders.enabled"] &&
    (!bulk || flags[BULK_MCP_MOVE_FLAG])
  );
}

// The page holds only the native redacted placeholder. Even that placeholder
// must stay on the invoking member's own personal page.
export async function verifyMoveHost(
  env: Env,
  actor: string,
  page: string,
  epoch: number,
  bulk: boolean,
) {
  const auth = await mintHostedAiJobCaller(env, actor);
  if (
    auth?.caller.kind !== "user" ||
    !canConnect(auth.user) ||
    capOfCaller(auth.caller) !== null ||
    epoch !== auth.sessionEpoch ||
    !moveEnabled(
      await runtimeFlags(env, auth.user, undefined, { allowStale: false }),
      bulk,
    )
  )
    throw new ApiError("not_found", "Not found");
  const proof = await authorizePage(env, auth.caller, page, "view");
  if (
    proof.artifact.comments !== 1 ||
    !(await assistantPrivateRecordPage(env, proof))
  )
    throw new ApiError("not_found", "Not found");
}
