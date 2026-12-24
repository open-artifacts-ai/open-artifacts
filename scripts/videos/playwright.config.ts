import { defineConfig } from "@playwright/test";
import { scale, viewport } from "./timeline.ts";

// Only the disposable dashboard e2e Worker reads these values.
process.env.OA_E2E_PORT ??= "8953";
process.env.OA_E2E_FLAG_OVERRIDES =
  "memory.enabled=true,artifacts.esigning=true";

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
    viewport,
    deviceScaleFactor: scale,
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
