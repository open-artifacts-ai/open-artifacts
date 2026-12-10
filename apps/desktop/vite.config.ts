import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const CHROME_BUILD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

export default defineConfig({
  base: "./",
  plugins: [
    react(),
    {
      name: "oa-desktop-chrome-strict-csp",
      apply: "build",
      transformIndexHtml(html) {
        const meta = `  <meta http-equiv="Content-Security-Policy" content="${CHROME_BUILD_CSP}" />\n`;
        return html.replace("<head>\n", `<head>\n${meta}`);
      },
    },
  ],
  build: {
    assetsInlineLimit: 0,
    outDir: "dist/renderer",
    emptyOutDir: true,
  },
  test: {
    env: { TZ: "UTC" },
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          include: ["test/**/*.test.ts"],
          globalSetup: ["../../scripts/test/tmp-root.ts"],
          setupFiles: ["../../scripts/test/agent-cli-guard.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "jsdom",
          environment: "jsdom",
          execArgv: ["--no-experimental-webstorage"],
          include: ["test/**/*.test.tsx"],
          globalSetup: ["../../scripts/test/tmp-root.ts"],
          setupFiles: [
            "test/setup.ts",
            "../../scripts/test/agent-cli-guard.ts",
          ],
        },
      },
    ],
  },
});
