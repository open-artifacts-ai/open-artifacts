// Builds dist/ for /_oa/react-v1/ (assemble-assets copies it to _oa/react-v1/):
//   boot.js            entry, fixed name (the one URL pages reference)
//   <chunk>.js         core/ui/icons/charts/transpile/tailwind (stable names)
//   manifest.json      { version, files } - the only files the content host serves
import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "vite";

const root = path.join(import.meta.dirname, "..");
const dist = path.join(root, "dist");
await build({
  root,
  logLevel: "warn",
  publicDir: false,
  esbuild: { jsx: "automatic", legalComments: "none" },
  define: { "process.env.NODE_ENV": '"production"' },
  build: {
    outDir: dist,
    emptyOutDir: true,
    target: "es2022",
    minify: true,
    cssCodeSplit: false,
    modulePreload: false,
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      onwarn(w, warn) {
        if (w.code !== "MODULE_LEVEL_DIRECTIVE") warn(w);
      },
      input: { boot: path.join(root, "src", "entry.ts") },
      preserveEntrySignatures: false,
      output: {
        format: "es",
        entryFileNames: "[name].js",
        // v1 is frozen: stable names, no hash (see src/entry.ts); breaking
        // changes go to react-v2.
        chunkFileNames: "[name].js",
      },
    },
  },
});
const files = readdirSync(dist)
  .filter((f) => f.endsWith(".js"))
  .sort();
writeFileSync(
  path.join(dist, "manifest.json"),
  `${JSON.stringify({ version: 1, entry: "boot.js", files }, null, 2)}\n`,
);
