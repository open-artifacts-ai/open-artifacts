import type { Member, RuntimeFlags } from "@oa/shared";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { docCreationOpen } from "./doc-switch.js";

/**
 * Legacy stored-doc capability for this deployment (#1100): open whenever
 * docCreationOpen(env) is true — including self-hosted Workers Free using
 * SQLite Durable Objects (with client/server throttling in DocRoom).
 */
export const docsAvailable = (
  env: Pick<Env, "HOSTED" | "PLAN" | "DOCS_PREVIEW">,
): boolean => docCreationOpen(env);

/** Creation capability in /me, absent while either switch or rollout is off. */
export const docsState = (
  env: Parameters<typeof docsAvailable>[0],
  flags: RuntimeFlags,
): "on" | undefined =>
  docCreationOpen(env) && flags["docs.enabled"] ? "on" : undefined;

/** New creation only. Existing docs retain the legacy switch, authz and caps. */
export const docsCreationEnabled = async (
  env: Env,
  user: Pick<Member, "id" | "email" | "role">,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> =>
  docsAvailable(env) &&
  (await runtimeFlags(env, user, ctx, { allowStale: false }))["docs.enabled"];
