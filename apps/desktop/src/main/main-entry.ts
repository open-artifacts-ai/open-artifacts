import { createRequire } from "node:module";
import {
  bootElectronDesktop,
  type ElectronModuleLike,
  registerDesktopSchemes,
} from "./electron-main.ts";

/**
 * Dedicated Electron main entrypoint (`dist/main/electron-main.mjs`).
 * Registers `app://` as a privileged scheme synchronously before `app.whenReady()`,
 * without relying on fragile `process.argv[1]` path comparisons.
 */
const req = createRequire(import.meta.url);
const electron = req("electron") as ElectronModuleLike;
registerDesktopSchemes(electron.protocol);
void bootElectronDesktop(electron);
