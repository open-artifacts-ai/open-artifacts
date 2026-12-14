// Exercise the macOS Claude config in Linux CI. Only the helper's readiness
// signal is controlled here. Chrome, IPC and the config writer are real.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import {
  bootElectronDesktop,
  type ElectronModuleLike,
  registerDesktopSchemes,
} from "../src/main/electron-main.ts";

const electron = createRequire(import.meta.url)(
  "electron",
) as ElectronModuleLike;
const root = process.env.TEST_DESKTOP_ROOT;
if (!root) throw new Error("Missing test root");
registerDesktopSchemes(electron.protocol);
let starts = 0;
void bootElectronDesktop(electron, {
  platform: "darwin",
  resourcesDir: join(root, "resources"),
  rendererDistDir: join(root, "dist/renderer"),
  preloadEntryPath: join(root, "dist/preload/entry.cjs"),
  createWorkspaceBusFn: () => ({
    start() {
      starts++;
    },
    stop() {},
    getStatus() {
      const ready = starts >= 2 && process.env.TEST_READY === "1";
      return {
        state: ready ? "running" : "error",
        pid: null,
        restarts: 0,
        lastExitCode: null,
        lastError: null,
        hubConnected: ready,
      };
    },
  }),
});

// Fail the first read after a real replacement, optionally also after
// rollback. Leave every byte on disk for the test to inspect.
const fs = createRequire(import.meta.url)(
  "node:fs",
) as typeof import("node:fs");
const rename = fs.renameSync;
const open = fs.openSync;
// Electron may spell the same macOS temp directory /var or /private/var.
function isRepairFile(path: import("node:fs").PathLike) {
  const expected = process.env.TEST_REPAIR_FILE;
  if (!expected) return false;
  try {
    return fs.realpathSync.native(path) === fs.realpathSync.native(expected);
  } catch {
    // Unrelated opens can create files that don't exist yet.
    return false;
  }
}
let failNextRead = false;
fs.renameSync = (source, target) => {
  rename(source, target);
  if (Number(process.env.TEST_READ_FAILURES) > 0 && isRepairFile(target)) {
    process.env.TEST_READ_FAILURES = String(
      Number(process.env.TEST_READ_FAILURES) - 1,
    );
    failNextRead = true;
  }
};
fs.openSync = (path, flags, mode) => {
  if (failNextRead && isRepairFile(path)) {
    failNextRead = false;
    throw new Error("Simulated read-back failure");
  }
  return open(path, flags, mode);
};
syncBuiltinESMExports();
