import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://open-artifacts.com",
  output: "static",
  build: { format: "directory", inlineStylesheets: "always" },
  // Keep processed scripts external even when their bundle is small.
  vite: { build: { assetsInlineLimit: 0 } },
  markdown: {
    shikiConfig: { themes: { light: "github-light", dark: "github-dark" } },
  },
});
