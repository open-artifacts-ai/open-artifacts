// One real server for the whole run. Workers inherit the env set here.
//
// To run the same suite against an install that is already up (a staging
// workspace), set OA_SYNC_REAL_ORIGIN and OA_SYNC_REAL_TOKEN: nothing is
// booted, and every scenario syncs into a server folder of its own.
import { startRealServer } from "./server.ts";

export default async function setup(): Promise<() => Promise<void>> {
  const origin = process.env.OA_SYNC_REAL_ORIGIN;
  const token = process.env.OA_SYNC_REAL_TOKEN;
  if (origin || token) {
    if (!origin || !token) {
      throw new Error(
        "local-sync-real: set both OA_SYNC_REAL_ORIGIN and OA_SYNC_REAL_TOKEN, or neither",
      );
    }
    // The suite publishes, edits and trashes pages. Only disposable test
    // installs are valid external targets.
    if (!/^https:\/\/t-[a-z0-9-]+\.open-artifacts-staging\.app$/.test(origin))
      throw new Error("local-sync-real: expected a t-* staging test install");
    return async () => {};
  }
  const server = await startRealServer();
  process.env.OA_SYNC_REAL_ORIGIN = server.origin;
  // A scenario that boots a server of its own need not generate or migrate again.
  process.env.OA_SYNC_REAL_SKIP_GEN = "1";
  process.env.OA_SYNC_REAL_MIGRATED_STATE = server.migratedState;
  return async () => {
    await server.stop();
    delete process.env.OA_SYNC_REAL_ORIGIN;
    delete process.env.OA_SYNC_REAL_SKIP_GEN;
    delete process.env.OA_SYNC_REAL_MIGRATED_STATE;
  };
}
