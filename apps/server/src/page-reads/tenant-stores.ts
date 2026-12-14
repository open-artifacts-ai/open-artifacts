import { isolateRetries } from "../db/retry-policy.js";
import type { Env } from "../env.js";
import { tenantBucket } from "../multitenant/bucket.js";
import { namespace, validInstall } from "../multitenant/namespace.js";

export type PageStores = Pick<Env, "FILES" | "ARTIFACT_RUNTIME" | "DOC_ROOM">;

// The shared Worker passes its physical bindings only here. Callers receive
// the same three stores as a dedicated install, with no raw storage access.
export function tenantStores(
  base: PageStores,
  installId: string,
  secret: string,
): PageStores {
  if (!validInstall(installId)) throw new Error("Invalid workspace");
  const files = tenantBucket(base.FILES, installId, secret);
  isolateRetries(files);
  return {
    FILES: files,
    ARTIFACT_RUNTIME: namespace(base.ARTIFACT_RUNTIME, installId),
    DOC_ROOM: base.DOC_ROOM && namespace(base.DOC_ROOM, installId),
  };
}
