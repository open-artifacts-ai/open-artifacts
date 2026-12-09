import { STREAMS_FLAG } from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";

/**
 * Live telemetry streams (#3998) are gated behind the Quonfig runtime flag
 * (default `false` in production) and the optional `STREAM_HUB` Durable Object
 * binding. Fails closed when either is absent.
 */
export async function streamsOn(
  env: Env,
  who: Caller,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  if (!env.STREAM_HUB) return false;
  return (await runtimeFlags(env, flagUserOf(who), ctx))[STREAMS_FLAG];
}
