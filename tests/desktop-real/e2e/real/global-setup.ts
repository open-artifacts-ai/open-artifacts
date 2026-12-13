/// <reference types="node" />
import {
  PORT,
  portBusy,
} from "../../../../apps/dashboard/e2e/real/fixtures.ts";
import { startRealServer } from "./server.ts";
import { resolveTarget } from "./target.ts";

/** Local: boot the real server. Staging: nothing to start, only check the target. */
export default async function globalSetup() {
  const target = resolveTarget();
  if (target.kind !== "local") return;
  // For writing cells: keep one server up (e2e/real/serve.ts) and rerun the
  // walk against it. Never on CI, where every run gets a fresh database.
  if (
    process.env.OA_DESKTOP_REAL_REUSE_SERVER &&
    !process.env.CI &&
    (await portBusy(PORT))
  )
    return;
  return startRealServer();
}
