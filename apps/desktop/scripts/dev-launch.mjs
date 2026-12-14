import { execFileSync, spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureElectronBinary } from "./ensure-electron.mjs";
import { stageBusRuntime } from "./stage-bus.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);
const REPO_ROOT = dirname(dirname(DESKTOP_ROOT));

function parseArgs(argv) {
  let serverUrl;
  let skipBuild = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--server" && argv[i + 1]) {
      serverUrl = argv[i + 1];
      i += 1;
    } else if (arg === "--skip-build") {
      skipBuild = true;
    }
  }
  return { serverUrl, skipBuild };
}

const { serverUrl, skipBuild } = parseArgs(process.argv.slice(2));

if (!skipBuild) {
  execFileSync("pnpm", ["--filter", "@oa/desktop...", "run", "build"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
}
stageBusRuntime({ resourcesDir: join(DESKTOP_ROOT, "resources") });
const electron = await ensureElectronBinary();
if (electron.skipped) {
  throw new Error(
    "ELECTRON_SKIP_BINARY_DOWNLOAD=1 is set and Electron binary is not cached.",
  );
}

const childEnv = { ...process.env };
if (serverUrl) {
  childEnv.OA_DESKTOP_HOME_URL = serverUrl;
}

const child = spawn(electron.binaryPath, [DESKTOP_ROOT], {
  cwd: DESKTOP_ROOT,
  env: childEnv,
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
