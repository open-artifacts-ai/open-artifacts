import { type ArtifactSummary, REACT_RUNTIME_FLAG } from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { importKeysOf } from "../page-reads/index.js";
import { isReactRuntimeEnabled } from "./react-runtime.js";

// #4263 importKey: an optional idempotency key on publish_artifact, unique
// per owner. Bound when the artifact is created; a later publish with the same
// key is a new version of that artifact. Off with artifacts.react_runtime.

type Ctx = Pick<ExecutionContext, "waitUntil">;

export const IMPORT_KEY_OFF_MESSAGE = `importKey is not available: feature ${REACT_RUNTIME_FLAG} is disabled on this instance. Leave importKey out.`;

/** 400 while the flag is off: the key is never silently dropped (a retry would duplicate). */
export async function requireImportKeys(
  env: Env,
  caller: Caller,
  ctx?: Ctx,
): Promise<void> {
  if (!(await isReactRuntimeEnabled(env, caller, ctx)))
    throw new ApiError("bad_request", IMPORT_KEY_OFF_MESSAGE, {
      path: "importKey",
      reason: "feature_disabled",
    });
}

/**
 * Sets `importKey` (the owner's own key, else null) on summaries while the flag
 * is on. Other viewers never see it.
 */
export async function withImportKeys<
  T extends Pick<ArtifactSummary, "id" | "importKey">,
>(env: Env, caller: Caller, items: T[], ctx?: Ctx): Promise<T[]> {
  if (caller.kind !== "user" || items.length === 0) return items;
  if (!(await isReactRuntimeEnabled(env, caller, ctx))) return items;
  const keys = await importKeysOf(
    env,
    caller.user.id,
    items.map((i) => i.id),
  );
  for (const i of items) i.importKey = keys.get(i.id) ?? null;
  return items;
}
