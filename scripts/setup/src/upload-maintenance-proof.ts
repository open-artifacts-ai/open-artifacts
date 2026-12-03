import { UPLOAD_MAINTENANCE_READY } from "../../../apps/server/src/maintenance-capability.ts";
import type { Fs } from "./cf.ts";
import type { State } from "./state.ts";
import type { Ctx } from "./step.ts";
import { deployHash } from "./steps/deploy.ts";
import { currentVersion, scriptBindings } from "./worker.ts";

/** Reuses setup's existing deterministic bundle fingerprint and immutable serving id. */
export async function uploadMaintenanceProof(o: {
  fs: Fs;
  root: string;
  wrangler: Ctx["wrangler"];
  api: Ctx["api"];
  state: State;
  name: string;
  accountId: string;
  compatible: string;
  capable?: boolean;
}): Promise<string | null> {
  if (!(o.capable ?? UPLOAD_MAINTENANCE_READY))
    return "This staging-only build cannot activate uploads; install the validated scheduler repair first.";
  if (
    !o.state.workerVersion ||
    o.state.workerVersion !== o.compatible ||
    !o.state.deployHash
  )
    return "The attested serving version has no matching local setup bundle record; use a compatible setup build before activation.";
  const serving = await currentVersion(o.api, o.name, o.accountId);
  if (serving !== o.compatible)
    return "The attested version is not serving all traffic.";
  const bindings = await scriptBindings(o.api, o.name, o.accountId);
  if (
    !bindings?.some(
      (b) =>
        b.name === "DIRECTORY_SYNC" && b.type === "durable_object_namespace",
    )
  )
    return "The serving Worker is missing its existing DIRECTORY_SYNC binding.";
  const fingerprint = await deployHash(o, true);
  if (!fingerprint || fingerprint !== o.state.deployHash)
    return "The local scheduler/method/manifest bundle does not match the recorded serving version.";
  if ((await currentVersion(o.api, o.name, o.accountId)) !== o.compatible)
    return "The serving version changed during the capability check; obtain fresh serving/drain proof.";
  return null;
}
