import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// 1. Build Electron main process ESM bundle (`dist/main/electron-main.mjs`).
// Bundle all workspace & npm dependencies (`ssr.noExternal: true`) so the packaged
// `.app` / Windows directory runs standalone without shipping `node_modules/`.
await build({
  root: ROOT,
  configFile: false,
  logLevel: "warn",
  ssr: {
    noExternal: true,
  },
  build: {
    outDir: join(ROOT, "dist/main"),
    emptyOutDir: true,
    ssr: join(ROOT, "src/main/main-entry.ts"),
    target: "node22",
    rollupOptions: {
      external: ["electron", /^node:/],
      output: {
        format: "es",
        entryFileNames: "electron-main.mjs",
      },
    },
  },
});

// 2. Build Electron sandboxed preload CJS bundle (`dist/preload/entry.cjs`).
await build({
  root: ROOT,
  configFile: false,
  logLevel: "warn",
  build: {
    outDir: join(ROOT, "dist/preload"),
    emptyOutDir: true,
    lib: {
      entry: join(ROOT, "src/preload/entry.ts"),
      formats: ["cjs"],
      fileName: () => "entry.cjs",
    },
    target: "node22",
    rollupOptions: {
      external: ["electron", /^node:/],
    },
  },
});
