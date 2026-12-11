import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);
const DEFAULT_RESOURCES_DIR = join(DESKTOP_ROOT, "resources");

export function resolveBusPackageDir() {
  const req = createRequire(import.meta.url);
  const pkgJsonPath = req.resolve("@open-artifacts/bus/package.json");
  return dirname(pkgJsonPath);
}

export function stageBusRuntime(opts = {}) {
  const busPkgDir = opts.busPkgDir ?? resolveBusPackageDir();
  const resourcesDir = opts.resourcesDir ?? DEFAULT_RESOURCES_DIR;
  const distEntry = join(busPkgDir, "dist", "index.js");
  const bundleScript = join(busPkgDir, "scripts", "bundle.mjs");

  if (!opts.skipBuild && (!existsSync(distEntry) || opts.forceBuild)) {
    if (!existsSync(bundleScript)) {
      throw new Error(
        `Missing @open-artifacts/bus bundle script at ${bundleScript}`,
      );
    }
    execFileSync(process.execPath, [bundleScript], {
      cwd: busPkgDir,
      stdio: "inherit",
    });
  }

  if (!existsSync(distEntry)) {
    throw new Error(`Missing bundled oa-bus entrypoint at ${distEntry}`);
  }

  const runtimeDir = join(resourcesDir, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  const targetEntry = join(runtimeDir, "oa-bus.mjs");
  copyFileSync(distEntry, targetEntry);
  chmodSync(targetEntry, 0o755);

  const srcAssetsDir = join(busPkgDir, "assets");
  const targetAssetsDir = join(resourcesDir, "assets");
  if (existsSync(srcAssetsDir)) {
    rmSync(targetAssetsDir, { recursive: true, force: true });
    cpSync(srcAssetsDir, targetAssetsDir, { recursive: true });
  }

  return {
    entryPath: targetEntry,
    assetsDir: existsSync(targetAssetsDir) ? targetAssetsDir : null,
  };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const skipBuild = process.argv.includes("--skip-build");
  const forceBuild = process.argv.includes("--force-build");
  const res = stageBusRuntime({ skipBuild, forceBuild });
  console.log(`[stage-bus] Staged oa-bus runtime at ${res.entryPath}`);
}
