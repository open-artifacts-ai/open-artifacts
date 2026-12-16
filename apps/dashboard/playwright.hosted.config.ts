import { defineConfig } from "@playwright/test";
import real from "./playwright.real.config";

// Only this suite boots a hosted Team install. The real and spaces suites
// keep their existing server configurations.
process.env.OA_E2E_HOSTED = "1";

export default defineConfig({
  ...real,
  testDir: "e2e/hosted",
  workers: 1,
});
