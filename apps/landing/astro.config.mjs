import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";
import { emitDesktopUpdateFeeds } from "./src/lib/desktop-update-feed.mjs";

export default defineConfig({
  site: "https://open-artifacts.com",
  output: "static",
  // The public site consists of static assets. Only build the selected routes
  // so the two home pages never load one another's styles or client scripts.
  integrations: [
    {
      name: "landing-routes",
      hooks: {
        "astro:config:setup"({ command, injectRoute }) {
          // Render the Workers headers with the same build env as the pages.
          injectRoute({ pattern: "/_headers", entrypoint: "./src/headers.ts" });
          const refresh =
            process.env.LANDING_V10 === "true" || command === "dev";
          injectRoute({
            pattern: "/",
            entrypoint: refresh
              ? "./src/views/Landing.astro"
              : "./src/views/Original.astro",
          });
          if (refresh)
            injectRoute({
              pattern: "/pricing",
              entrypoint: "./src/views/Pricing.astro",
            });
        },
        async "astro:build:done"({ dir }) {
          await emitDesktopUpdateFeeds(fileURLToPath(dir));
        },
      },
    },
  ],
  build: { format: "directory", inlineStylesheets: "always" },
  // Keep processed scripts external even when their bundle is small.
  vite: { build: { assetsInlineLimit: 0 } },
  markdown: {
    shikiConfig: { themes: { light: "github-light", dark: "github-dark" } },
  },
});
