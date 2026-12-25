import { defineConfig } from "@playwright/test";
import { captureScale } from "./timeline.ts";

// The fixture waits for wrangler's plain "Ready" line. A color terminal splits it.
process.env.FORCE_COLOR = "0";
// Only the disposable dashboard e2e Worker reads these values.
process.env.OA_E2E_PORT ??= "8953";
process.env.OA_E2E_HOSTED = "1";
process.env.OA_E2E_FEATURES = "bus";
process.env.OA_E2E_FLAG_OVERRIDES = [
  "memory.enabled",
  "artifacts.esigning",
  "desktop.app",
  "onboarding.context_bootstrap",
  "agents.consolidated_view",
]
  .map((flag) => `${flag}=true`)
  .join(",");

export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  retries: 0,
  reporter: "list",
  timeout: 15 * 60_000,
  expect: { timeout: 15_000 },
  use: {
    browserName: "chromium",
    actionTimeout: 20_000,
    viewport: { width: 1000, height: 803 },
    deviceScaleFactor: captureScale,
    reducedMotion: "reduce",
    locale: "en-US",
    timezoneId: "UTC",
    serviceWorkers: "block",
    trace: "off",
    video: "off",
    screenshot: "off",
  },
  projects: [
    { name: "light", use: { colorScheme: "light" } },
    { name: "dark", use: { colorScheme: "dark" } },
  ],
});
