import { defineConfig } from "vitest/config";

// The real sync engine against the real server (`wrangler dev`, booted once by
// test/global-setup.ts). No fake remote and no stubbed fetch.
export default defineConfig({
  test: {
    // tmp-root first: the server's local store lands inside the run's temp dir.
    globalSetup: ["../../scripts/test/tmp-root.ts", "./test/global-setup.ts"],
    setupFiles: ["../../scripts/test/agent-cli-guard.ts"],
    include: ["test/**/*.test.ts"],
    // Real HTTP, real disk and a real watcher. The waits are on the engine's
    // snapshots; these only bound a hang.
    testTimeout: 120_000,
    // Applying every D1 migration and starting wrangler takes most of a minute.
    hookTimeout: 240_000,
  },
});
