import { defineConfig } from "vitest/config";

// Real-browser MV3 Chromium E2E tests (Playwright). Kept out of `pnpm test`,
// which runs without browsers in CI; run with `pnpm --filter @oa/chrome-extension test:browser`.
export default defineConfig({
  test: {
    globalSetup: ["../../scripts/test/tmp-root.ts"],
    include: ["test-browser/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
