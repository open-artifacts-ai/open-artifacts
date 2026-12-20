import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

import { preloadNames } from "./desktop-preloads.mjs";
import { resolveDesktopVersion } from "./desktop-version.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// 1. Build Electron main process ESM bundle (`dist/main/electron-main.mjs`).
// Bundle all workspace & npm dependencies (`ssr.noExternal: true`) so the packaged
// `.app` / Windows directory runs standalone without shipping `node_modules/`.
await build({
  root: ROOT,
  configFile: false,
  logLevel: "warn",
  define: { __DESKTOP_VERSION__: JSON.stringify(resolveDesktopVersion()) },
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
        codeSplitting: false,
        format: "es",
        entryFileNames: "electron-main.mjs",
      },
    },
  },
});

// Only the trusted chrome surfaces use Electron preloads.
for (const name of preloadNames) {
  await build({
    root: ROOT,
    configFile: false,
    logLevel: "warn",
    build: {
      outDir: join(ROOT, "dist/preload"),
      emptyOutDir: name === "entry",
      lib: {
        entry: join(ROOT, `src/preload/${name}.ts`),
        formats: ["cjs"],
        fileName: () => `${name}.cjs`,
      },
      target: "node22",
      rollupOptions: {
        external: ["electron", /^node:/],
      },
    },
  });
}

// The authorized workspace adapter uses browser APIs only.
await build({
  root: ROOT,
  configFile: false,
  logLevel: "warn",
  build: {
    outDir: join(ROOT, "dist/main"),
    emptyOutDir: false,
    lib: {
      entry: join(ROOT, "src/renderer/workspace.ts"),
      name: "Workspace",
      formats: ["iife"],
      fileName: () => "workspace.js",
    },
    target: "es2022",
  },
});
