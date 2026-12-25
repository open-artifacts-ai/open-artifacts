import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBrandIconPng, PLUGIN_ICON_SPECS } from "./brand-icons.mjs";

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_ASSETS_DIR = join(PKG_ROOT, "plugin", "assets");
const DEFAULT_CLAUDE_ICON_PATH = join(
  PKG_ROOT,
  "claude-plugin",
  ".claude-plugin",
  "icon.png",
);

/**
 * Generates the four deterministic official Open Artifacts PNG icons
 * (`icon.png`, `icon-dark.png`, `logo.png`, `logo-dark.png`) and keeps the
 * 512x512 Claude plugin directory icon in sync.
 *
 * @param {string} [assetsDir]
 * @param {string | null} [claudeIconPath]
 */
export function generatePluginIcons(
  assetsDir = DEFAULT_ASSETS_DIR,
  claudeIconPath = DEFAULT_CLAUDE_ICON_PATH,
) {
  mkdirSync(assetsDir, { recursive: true });
  /** @type {string[]} */
  const written = [];
  for (const spec of PLUGIN_ICON_SPECS) {
    const outPath = join(assetsDir, spec.file);
    const png = createBrandIconPng(spec.size, spec.theme);
    writeFileSync(outPath, png);
    written.push(outPath);
    if (spec.file === "logo.png" && claudeIconPath) {
      mkdirSync(dirname(claudeIconPath), { recursive: true });
      writeFileSync(claudeIconPath, png);
      written.push(claudeIconPath);
    }
  }
  return written;
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const files = generatePluginIcons();
  console.log(
    `[agent-plugin] generated ${files.length} official icons in ${DEFAULT_ASSETS_DIR}`,
  );
}
