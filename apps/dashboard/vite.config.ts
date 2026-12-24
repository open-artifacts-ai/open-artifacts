import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { dashboardBuildId } from "../../scripts/ci/dashboard-build.ts";
import { TEST_TIMEOUT_MS } from "./test/timeouts";

const target = "http://app.localhost:8787";

export default defineConfig({
  define: { "import.meta.env.OA_BUILD": JSON.stringify(dashboardBuildId()) },
  plugins: [
    {
      // heic2any ships its decoder as a string and constructs a blob worker.
      // Serve the same decoder as a versioned asset under worker-src 'self'.
      name: "oa-heic-worker",
      apply: "build",
      enforce: "pre",
      transform(code, id) {
        if (!id.endsWith("/heic2any/dist/heic2any.js")) return;
        const worker =
          /^var workerString = (.+);\r?\nvar blob = new Blob\(\[workerString\].*?\r?\nwindow\.__heic2any__worker = new Worker\(URL\.createObjectURL\(blob\)\);/m.exec(
            code,
          );
        if (!worker) throw new Error("Unrecognized heic2any decoder bundle");
        const ref = this.emitFile({
          type: "asset",
          name: "heic-decoder.js",
          source: JSON.parse(worker[1] as string),
        });
        return code.replace(
          worker[0],
          () =>
            `window.__heic2any__worker = new Worker(import.meta.ROLLUP_FILE_URL_${ref});`,
        );
      },
    },
    react(),
    // Tailwind for the @oa/ui/shadcn components (src/shadcn.css).
    tailwindcss(),
    {
      // ?mock=askslots (#2426 B): a page for the mock frame, served by the dev
      // server only; it is not in public/, so no build ships it.
      name: "oa-mock-askslots-page",
      apply: "serve",
      configureServer(server) {
        server.middlewares.use("/mock-askslots.html", (_req, res) => {
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(
            readFileSync(
              new URL("./dev/mock-askslots.html", import.meta.url),
              "utf8",
            ),
          );
        });
      },
    },
    {
      // The MSW worker lives in public/ for dev; keep it out of production output.
      name: "oa-drop-mock-worker",
      apply: "build",
      closeBundle() {
        rmSync(new URL("./dist/mockServiceWorker.js", import.meta.url), {
          force: true,
        });
      },
    },
  ],
  resolve: {
    // Resolve the workspace contract from source so no prior shared build is needed.
    alias: [
      {
        find: /^@oa\/shared$/,
        replacement: fileURLToPath(
          new URL("../../packages/shared/src/index.ts", import.meta.url),
        ),
      },
      {
        find: /^@oa\/shared\/(.*)$/,
        replacement: `${fileURLToPath(new URL("../../packages/shared/src", import.meta.url))}/$1`,
      },
      {
        find: /^@oa\/local-scan\/browser$/,
        replacement: fileURLToPath(
          new URL("../../packages/local-scan/src/browser.ts", import.meta.url),
        ),
      },
    ],
  },
  server: {
    port: 5173,
    // ?mock=askslots (#2426 B): a sandboxed frame (origin "null") loads the runtime module from the dev server.
    cors: { origin: "null" },
    proxy: {
      "/api": target,
      "/auth": target,
      "/mcp": target,
      "/oauth": target,
      "/healthz": target,
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // Small language subsets must still load from the self-hosted font files.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
  },
  test: {
    // Dates render the same on every machine and CI runner.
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
          // Node 25+ ships its own localStorage global, which shadows jsdom's
          // (and is undefined without --localstorage-file). Turn it off so
          // jsdom's window.localStorage is used on every Node version.
          execArgv: ["--no-experimental-webstorage"],
          include: ["test/**/*.test.tsx"],
          globalSetup: ["../../scripts/test/tmp-root.ts"],
          setupFiles: [
            "test/setup.ts",
            "../../scripts/test/agent-cli-guard.ts",
          ],
          // Above test/setup.ts's 5 s asyncUtilTimeout, so a stuck wait reports its own failure.
          testTimeout: TEST_TIMEOUT_MS,
        },
      },
    ],
  },
});
