import type { Env } from "../env.js";
import { docCreationOpen } from "./doc-switch.js";

/**
 * Whether this deployment creates collaborative docs (#1100): open whenever
 * docCreationOpen(env) is true — including self-hosted Workers Free using
 * SQLite Durable Objects (with client/server throttling in DocRoom).
 */
export const docsAvailable = (
  env: Pick<Env, "HOSTED" | "PLAN" | "DOCS_PREVIEW">,
): boolean => docCreationOpen(env);

/** What /me tells the dashboard: absent while the switch is off. */
export const docsState = (
  env: Parameters<typeof docsAvailable>[0],
): "on" | "needs_paid" | undefined =>
  docCreationOpen(env) ? (docsAvailable(env) ? "on" : "needs_paid") : undefined;
