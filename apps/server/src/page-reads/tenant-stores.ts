import { isolateRetries } from "../db/retry-policy.js";
import type { Env } from "../env.js";
import { tenantBucket } from "../multitenant/bucket.js";
import type { DoSnapshotPayload } from "../multitenant/do-snapshot.js";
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

// Platform migration uses the same scoped bindings as ordinary page reads.
// Keep the stub here so the caller can only transfer a logical snapshot.
export async function transferDoSnapshot(
  env: Env,
  kind: DoSnapshotPayload["kind"],
  name: string,
  data?: DoSnapshotPayload,
) {
  const ns = {
    artifact_runtime: env.ARTIFACT_RUNTIME,
    bus_hub: env.BUS_HUB,
    doc_room: env.DOC_ROOM,
  }[kind];
  if (!ns) return;
  const stub = ns.get(ns.idFromName(name));
  return data
    ? stub.importMigrationSnapshot(data)
    : stub.exportMigrationSnapshot();
}
