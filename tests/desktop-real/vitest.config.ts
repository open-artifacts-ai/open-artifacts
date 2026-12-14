import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["../../scripts/test/tmp-root.ts"],
    setupFiles: ["../../scripts/test/agent-cli-guard.ts"],
  },
});
