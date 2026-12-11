import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  test: {
    globalSetup: ["../../scripts/test/tmp-root.ts"],
    setupFiles: ["../../scripts/test/agent-cli-guard.ts"],
    include: ["test/**/*.test.ts"],
    environment: "happy-dom",
    css: { include: [/runtime\.css/] },
  },
});
