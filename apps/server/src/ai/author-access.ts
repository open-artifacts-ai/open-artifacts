import { canConnect } from "../auth/agents.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { mintHostedAiJobCaller } from "../page-reads/index.js";
import type { HostedAiToolContext } from "./tools.js";
export const unavailable = () =>
  new ApiError("not_found", "Authoring unavailable.");

export async function currentAuthor(ctx: HostedAiToolContext) {
  const { env, caller, user, exec } = ctx;
  const fresh = await mintHostedAiJobCaller(env, user.id);
  if (
    !fresh ||
    caller.kind !== "user" ||
    caller.user.id !== user.id ||
    !canConnect(user) ||
    !canConnect(caller.user) ||
    !canConnect(fresh.user)
  )
    throw unavailable();
  const flags = await runtimeFlags(env, fresh.user, exec, {
    allowStale: false,
  });
  return { fresh, flags };
}
