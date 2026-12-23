import { defineConfig } from "vitest/config";

// Real-browser checks (Playwright Chromium and WebKit) against the built
// site. Kept out of `pnpm test`, which has no browsers in CI; run with
// `pnpm --filter @oa/landing test:browser` (the CI e2e job does).
// These suites build variants with different --outDir values, but Astro
// still replaces the same .astro/content-assets.mjs.tmp in both builds.
const builders = [
  "test-browser/analytics.test.ts",
  "test-browser/download.test.ts",
  "test-browser/videos.test.ts",
];

export default defineConfig({
  test: {
    testTimeout: 60_000,
    projects: [
      {
        extends: true,
        test: {
          name: "site",
          include: [
            "test-browser/**/*.test.ts",
            ...builders.map((file) => `!${file}`),
          ],
        },
      },
      {
        extends: true,
        test: { name: "builds", include: builders, fileParallelism: false },
      },
    ],
  },
});
