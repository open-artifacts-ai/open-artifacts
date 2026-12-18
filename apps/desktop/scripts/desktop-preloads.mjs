import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// Build and package the same trusted preloads on both platforms. Keep stray
// files in a developer's dist/preload directory out of the signed app.
export const preloadNames = ["entry", "tray", "find"];

export function hasPreloads(root) {
  return preloadNames.every((name) =>
    existsSync(join(root, "dist", "preload", `${name}.cjs`)),
  );
}

export function stagePreloads(root, appDir) {
  for (const name of preloadNames) {
    const file = join("dist", "preload", `${name}.cjs`);
    copyFileSync(join(root, file), join(appDir, file));
  }
}
