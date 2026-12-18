import { execFileSync } from "node:child_process";
import {
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveDesktopVersion } from "./desktop-version.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);
const DEFAULT_RESOURCES_DIR = join(DESKTOP_ROOT, "resources");

export function resolveBusPackageDir() {
  const req = createRequire(import.meta.url);
  const pkgJsonPath = req.resolve("@open-artifacts/bus/package.json");
  return dirname(pkgJsonPath);
}

/**
 * Checks what a bundled helper printed for `--version` ("oa-bus <version>")
 * against the version the app was packaged with, and returns that version.
 * 0.0.0 is the unpublished package's own version: a helper that reports it was
 * built without the release version, and reads as outdated next to its hub.
 */
export function assertBundledBusVersion(output, expectedVersion) {
  const printed = String(output).trim();
  const match = /^oa-bus (\S+)$/.exec(printed);
  if (!match) {
    throw new Error(
      `Bundled oa-bus --version printed ${JSON.stringify(printed)}, expected "oa-bus ${expectedVersion}"`,
    );
  }
  const version = match[1];
  if (version === "0.0.0") {
    throw new Error(
      `Bundled oa-bus reports 0.0.0: it was built without the release version ${expectedVersion}`,
    );
  }
  if (version !== expectedVersion) {
    throw new Error(
      `Bundled oa-bus reports ${version}, but the app is packaged as ${expectedVersion}`,
    );
  }
  return version;
}

/** What `<entry> --version` prints, run away from the real home and bus home. */
export function readBusVersionOutput(entryPath, executable = process.execPath) {
  const home = mkdtempSync(join(tmpdir(), "oa-stage-bus-home-"));
  try {
    return execFileSync(executable, [entryPath, "--version"], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        OA_BUS_HOME: join(home, ".oa-bus"),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function carriesVersion(entryPath, version) {
  try {
    assertBundledBusVersion(readBusVersionOutput(entryPath), version);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stages the oa-bus helper the app bundles, stamped with `opts.version` (by
 * default the version the packagers use). `pnpm build` leaves a dist that
 * reports the package's own 0.0.0, so a dist carrying any other version is
 * rebuilt here with OA_BUS_CLI_VERSION set. `skipBuild` stages the dist as it
 * is, unchecked.
 */
export function stageBusRuntime(opts = {}) {
  const busPkgDir = opts.busPkgDir ?? resolveBusPackageDir();
  const resourcesDir = opts.resourcesDir ?? DEFAULT_RESOURCES_DIR;
  const version = opts.version ?? resolveDesktopVersion();
  const distEntry = join(busPkgDir, "dist", "index.js");
  const bundleScript = join(busPkgDir, "scripts", "bundle.mjs");

  if (
    !opts.skipBuild &&
    (opts.forceBuild ||
      !existsSync(distEntry) ||
      !carriesVersion(distEntry, version))
  ) {
    if (!existsSync(bundleScript)) {
      throw new Error(
        `Missing @open-artifacts/bus bundle script at ${bundleScript}`,
      );
    }
    execFileSync(process.execPath, [bundleScript], {
      cwd: busPkgDir,
      stdio: "inherit",
      env: { ...process.env, OA_BUS_CLI_VERSION: version },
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

  // Ship the same native Node runtime used to build and verify this CLI.
  // Unlike Electron's executable it runs independently of the app bundle
  // (including after a translocated macOS volume has been unmounted).
  const node = join(
    runtimeDir,
    process.platform === "win32" ? "node.exe" : "node",
  );
  copyFileSync(process.execPath, node, constants.COPYFILE_FICLONE);
  chmodSync(node, 0o755);
  const license = join(
    dirname(process.execPath),
    process.platform === "win32" ? "." : "..",
    "LICENSE",
  );
  if (existsSync(license))
    copyFileSync(license, join(runtimeDir, "LICENSE.node"));

  const srcAssetsDir = join(busPkgDir, "assets");
  const targetAssetsDir = join(resourcesDir, "assets");
  if (existsSync(srcAssetsDir)) {
    rmSync(targetAssetsDir, { recursive: true, force: true });
    cpSync(srcAssetsDir, targetAssetsDir, { recursive: true });
  }

  // The staged file is the one the packagers copy into the app: it must report
  // the version it was asked for, never the unpublished 0.0.0.
  if (!opts.skipBuild) {
    assertBundledBusVersion(readBusVersionOutput(targetEntry, node), version);
  }

  return {
    entryPath: targetEntry,
    assetsDir: existsSync(targetAssetsDir) ? targetAssetsDir : null,
    version,
  };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const skipBuild = process.argv.includes("--skip-build");
  const forceBuild = process.argv.includes("--force-build");
  const res = stageBusRuntime({ skipBuild, forceBuild });
  console.log(
    skipBuild
      ? `[stage-bus] Staged oa-bus runtime at ${res.entryPath} (version unchecked)`
      : `[stage-bus] Staged oa-bus ${res.version} runtime at ${res.entryPath}`,
  );
}
