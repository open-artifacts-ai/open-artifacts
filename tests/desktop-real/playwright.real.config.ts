// The desktop app against a real workspace (#4270 P02): the real apps/server
// with the built dashboard and a separate content origin, or a staging test
// install (see e2e/real/target.ts and e2e/real/staging-walk.mjs). The stand-in
// suite is playwright.config.ts.
import { defineConfig } from "@playwright/test";
import { realTimeout } from "./e2e/real/timeouts.ts";

// Read by the dashboard's real-server fixtures at import time, in this process
// and in every worker (they inherit the env). Its own port, so this suite and
// the dashboard's real suite (8787) can run side by side.
process.env.OA_E2E_PORT ??= process.env.OA_DESKTOP_REAL_PORT ?? "8847";

export default defineConfig({
  testDir: "./e2e/real",
  testMatch: "**/*.real.spec.ts",
  globalSetup: "./e2e/real/global-setup.ts",
  // One Electron app, one window: the cells run in order.
  workers: 1,
  fullyParallel: false,
  // A gate: a flaky pass must not hide a real failure.
  retries: 0,
  timeout: 15 * 60_000,
  globalTimeout: 30 * 60_000,
  expect: { timeout: realTimeout() },
  use:
    process.platform === "win32"
      ? { actionTimeout: realTimeout(), navigationTimeout: realTimeout() }
      : {},
  forbidOnly: Boolean(process.env.CI),
  reporter: "list",
});
