import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  HOSTED_AI_FLAG,
  HOSTED_AI_IDENTITY_NAMESPACE,
  type RuntimeFlags,
  SYSTEM_ASKS_FLAG,
} from "@oa/shared";
import { z } from "zod";
import { canConnect } from "../auth/agents.js";
import { capOfCaller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import {
  assistantPrivateRecordPage,
  authorizePage,
  mintHostedAiJobCaller,
  readProjectsForPages,
} from "../page-reads/index.js";
import { resolveByokRoute } from "./byok.js";

export function roleRequestsOn(flags: RuntimeFlags) {
  return (
    flags[HOSTED_AI_FLAG] &&
    flags[AI_TOOL_SEARCH_FLAG] &&
    flags[AI_GUARDED_AUTHORING_FLAG] &&
    flags[SYSTEM_ASKS_FLAG]
  );
}

// This is a revocation key in the hub, never an authentication token.
// Reuse the same check before filing and before a browser can decide.
const binding = z.tuple([
  z.number().int(),
  z.string().min(1),
  z.string().min(1),
]);
export function roleSource(epoch: number, page: string, namespace: string) {
  return `a:${JSON.stringify([epoch, page, namespace])}`;
}
export async function activeRoleSource(env: Env, userId: string, key: string) {
  if (!key.startsWith("a:") || !env.ASSISTANT_AGENT) return false;
  let value: unknown;
  try {
    value = JSON.parse(key.slice(2));
  } catch {
    return false;
  }
  const parsed = binding.safeParse(value);
  if (!parsed.success) return false;
  const [epoch, page, namespace] = parsed.data;
  const auth = await mintHostedAiJobCaller(env, userId);
  if (
    auth?.caller.kind !== "user" ||
    auth.sessionEpoch !== epoch ||
    !canConnect(auth.user) ||
    capOfCaller(auth.caller) !== null
  )
    return false;
  const flags = await runtimeFlags(env, auth.user, undefined, {
    allowStale: false,
  });
  if (!roleRequestsOn(flags)) return false;
  let byokRoute: Awaited<ReturnType<typeof resolveByokRoute>>;
  try {
    byokRoute = await resolveByokRoute(env, flags);
  } catch (err) {
    if (err instanceof ApiError && err.code === "plan_read_only") return false;
    throw err;
  }
  if (!env.AI?.run && !byokRoute) return false;
  const proof = await authorizePage(env, auth.caller, page, "view").catch(
    () => null,
  );
  if (!proof || !(await assistantPrivateRecordPage(env, proof))) return false;
  const scope = (await readProjectsForPages(env, auth.caller, [page])).get(
    page,
  )?.namespace;
  return (
    !scope ||
    scope === HOSTED_AI_IDENTITY_NAMESPACE ||
    scope === "guest" ||
    scope === namespace
  );
}
