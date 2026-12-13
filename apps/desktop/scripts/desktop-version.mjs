import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);

/**
 * The version a packaged app carries: the desktop package's own, or else the
 * repository's release version. The packagers and the bundled oa-bus helper
 * (stage-bus.mjs) both take it from here, so they cannot disagree.
 */
export function resolveDesktopVersion(desktopRoot = DESKTOP_ROOT) {
  const candidates = [
    join(desktopRoot, "package.json"),
    join(dirname(dirname(desktopRoot)), "package.json"),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8"));
      if (
        typeof parsed.version === "string" &&
        parsed.version.trim() &&
        parsed.version !== "0.0.0"
      ) {
        return parsed.version.trim();
      }
    } catch {
      // ignore
    }
  }
  return "0.1.0";
}
