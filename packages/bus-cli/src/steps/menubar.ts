// macOS menu-bar helper preference & asset resolution (#3531).
// Stored in `<OA_BUS_HOME>/install.json` under `menubar: { enabled, at }`,
// matching `habits` so installs, upgrades, and daemon restarts preserve it.

import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDefaultHome } from "./service.ts";
import { readInstallFile, updateInstallFile } from "./step.ts";

/** Exit code returned by the JXA helper when no macOS GUI session is available (e.g. headless SSH). */
export const MENUBAR_NO_GUI_EXIT = 78;

type MenubarRecord = {
  enabled: boolean;
  at?: string;
};

/** True on macOS (`darwin` or `darwin arm64` / `darwin x64`). */
export const isMacPlatform = (platform: string): boolean =>
  platform.startsWith("darwin");

/**
 * Reads the persisted macOS menu-bar preference from `<busHome>/install.json`.
 * Returns `undefined` when never decided yet (first install or upgrade from a
 * version before #3531), `true` when enabled, and `false` when turned off.
 */
export function readMenubarSetting(busHome: string): boolean | undefined {
  const raw = readInstallFile(join(busHome, "install.json")).menubar;
  if (typeof raw !== "object" || raw === null) return undefined;
  const enabled = (raw as Partial<MenubarRecord>).enabled;
  return typeof enabled === "boolean" ? enabled : undefined;
}

/** True only when the person explicitly turned the menu-bar icon on. */
export const menubarEnabled = (busHome: string): boolean =>
  readMenubarSetting(busHome) === true;

/** Persists the macOS menu-bar preference in `<busHome>/install.json` (atomic, 0600). */
export function setMenubarEnabled(
  busHome: string,
  enabled: boolean,
  at: string,
): void {
  updateInstallFile(join(busHome, "install.json"), {
    menubar: { enabled, at } satisfies MenubarRecord,
  });
}

/**
 * Tooltip shown on hover over the macOS menu-bar icon. Non-default homes
 * (such as staging test installs) include their folder name so multiple bus
 * homes on one Mac stay distinguishable.
 */
export function menubarTooltip(busHome: string, userHome: string): string {
  if (isDefaultHome(busHome, userHome)) return "Open Artifacts Bus";
  const tag = basename(busHome) || "custom";
  return `Open Artifacts Bus (${tag})`;
}

/**
 * The macOS JXA AppKit script: the CLI bundle's `assets/menubar/menubar.jxa.js`
 * (next to `dist/index.js`), else `packages/bus-cli/menubar/menubar.jxa.js` in dev.
 */
export function menubarScriptPath(): string {
  const packaged = fileURLToPath(
    new URL("../assets/menubar/menubar.jxa.js", import.meta.url),
  );
  if (existsSync(packaged)) return packaged;
  return fileURLToPath(
    new URL("../../menubar/menubar.jxa.js", import.meta.url),
  );
}
