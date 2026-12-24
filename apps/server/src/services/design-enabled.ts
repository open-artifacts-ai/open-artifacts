import { DESIGN_HTML_ARTBOARDS_FLAG } from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";

/** One rollout decision for every Design entry point; authorization stays separate. */
export const isDesignEnabled = async (
  env: Env,
  caller: Caller,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> =>
  (
    await runtimeFlags(env, flagUserOf(caller), ctx, {
      only: ["design.enabled"],
    })
  )["design.enabled"];

/** HTML Artboards need BOTH `design.enabled` and `design.html_artboards` (#4246). */
export const isDesignHtmlArtboardsEnabled = async (
  env: Env,
  caller: Caller,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> => {
  const flags = await runtimeFlags(env, flagUserOf(caller), ctx, {
    only: ["design.enabled", DESIGN_HTML_ARTBOARDS_FLAG],
  });
  return (
    flags["design.enabled"] === true &&
    flags[DESIGN_HTML_ARTBOARDS_FLAG] === true
  );
};

export async function requireDesignEnabled(
  env: Env,
  caller: Caller,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  if (!(await isDesignEnabled(env, caller, ctx)))
    throw new ApiError("not_found", "Design is not enabled on this instance.");
}
