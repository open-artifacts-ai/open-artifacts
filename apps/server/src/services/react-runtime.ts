import { REACT_RUNTIME_FLAG } from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";

// #4263: `artifacts.react_runtime` for the server-side pieces that ship with
// the first-party runtime: chunked MCP upload, importKey and SVG thumbnails.
// Off (the default) every one of them fails closed.

type Ctx = Pick<ExecutionContext, "waitUntil">;

/** `artifacts.react_runtime` for this caller (Quonfig, FLAG_OVERRIDES, compiled false). */
export const isReactRuntimeEnabled = async (
  env: Env,
  caller: Caller,
  ctx?: Ctx,
): Promise<boolean> =>
  (await runtimeFlags(env, flagUserOf(caller), ctx))[REACT_RUNTIME_FLAG] ===
  true;

/** The one disabled message, so a client can match it. */
export const reactRuntimeDisabled = (what: string): ApiError =>
  new ApiError(
    "not_found",
    `${what} is not available: feature ${REACT_RUNTIME_FLAG} is disabled on this instance.`,
    { reason: "feature_disabled", feature: REACT_RUNTIME_FLAG },
  );

/** Throws the disabled error while the flag is off. */
export async function requireReactRuntime(
  env: Env,
  caller: Caller,
  what: string,
  ctx?: Ctx,
): Promise<void> {
  if (!(await isReactRuntimeEnabled(env, caller, ctx)))
    throw reactRuntimeDisabled(what);
}
