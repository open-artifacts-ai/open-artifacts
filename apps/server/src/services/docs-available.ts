import { type Member, type RuntimeFlags, workerPlanOf } from "@oa/shared";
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

/**
 * Whether new Docs creation is open for this deployment given resolved flags:
 * - Requires the deployment switch (DOC_SWITCH.creation or DOCS_PREVIEW=1).
 * - Hosted installs and Workers Paid self-hosts keep GA creation (#4843)
 *   regardless of `docs.enabled`.
 * - Workers Free self-hosts require `docs.enabled` (default false in prod).
 */
export const docsCreationOpenFor = (
  env: Parameters<typeof docsAvailable>[0],
  flags: Partial<RuntimeFlags>,
): boolean =>
  docCreationOpen(env) &&
  (workerPlanOf(env) === "paid" || flags["docs.enabled"] === true);

/** Creation capability in /me, absent while creation is closed for this deploy. */
export const docsState = (
  env: Parameters<typeof docsAvailable>[0],
  flags: Partial<RuntimeFlags>,
): "on" | undefined => (docsCreationOpenFor(env, flags) ? "on" : undefined);

/** New creation only. Existing docs retain the legacy switch, authz and caps. */
export const docsCreationEnabled = async (
  env: Env,
  user: Pick<Member, "id" | "email" | "role">,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> => {
  if (!docsAvailable(env)) return false;
  if (workerPlanOf(env) === "paid") return true;
  return (await runtimeFlags(env, user, ctx, { allowStale: false }))[
    "docs.enabled"
  ];
};
