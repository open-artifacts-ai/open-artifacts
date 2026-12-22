import {
  type ArtifactSummary,
  CONTEXT_BOOTSTRAP_FLAG,
  REACT_RUNTIME_FLAG,
} from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { importKeysOf } from "../page-reads/index.js";

// #4263 importKey: an optional idempotency key on publish_artifact, unique
// per owner. Bound when the artifact is created; a later publish with the same
// key is a new version of that artifact. On with artifacts.react_runtime or
// onboarding.context_bootstrap (#5643).

type Ctx = Pick<ExecutionContext, "waitUntil">;

export const IMPORT_KEY_OFF_MESSAGE = `importKey is not available: feature ${REACT_RUNTIME_FLAG} is disabled on this instance. Leave importKey out.`;

/** Files imported from the user's computer (`oa-bus scan`, #5643). */
export const isLocalImportKey = (key: string): boolean =>
  key.startsWith("local:");

async function importKeysOn(
  env: Env,
  caller: Caller,
  ctx?: Ctx,
): Promise<boolean> {
  const flags = await runtimeFlags(env, flagUserOf(caller), ctx);
  return (
    flags[REACT_RUNTIME_FLAG] === true || flags[CONTEXT_BOOTSTRAP_FLAG] === true
  );
}

/** 400 while the flag is off: the key is never silently dropped (a retry would duplicate). */
export async function requireImportKeys(
  env: Env,
  caller: Caller,
  ctx?: Ctx,
): Promise<void> {
  if (!(await importKeysOn(env, caller, ctx)))
    throw new ApiError("bad_request", IMPORT_KEY_OFF_MESSAGE, {
      path: "importKey",
      reason: "feature_disabled",
    });
}

/**
 * Sets `importKey` (the owner's own key, else null) on summaries while import
 * keys are on. Other viewers never see it.
 */
export async function withImportKeys<
  T extends Pick<ArtifactSummary, "id" | "importKey">,
>(env: Env, caller: Caller, items: T[], ctx?: Ctx): Promise<T[]> {
  if (caller.kind !== "user" || items.length === 0) return items;
  if (!(await importKeysOn(env, caller, ctx))) return items;
  const keys = await importKeysOf(
    env,
    caller.user.id,
    items.map((i) => i.id),
  );
  for (const i of items) i.importKey = keys.get(i.id) ?? null;
  return items;
}
