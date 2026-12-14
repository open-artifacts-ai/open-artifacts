import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureElectronBinary } from "./ensure-electron.mjs";
import {
  buildPackagedAppPackageJson,
  resolveDesktopVersion,
} from "./package-mac.mjs";
import { stageBusRuntime } from "./stage-bus.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);
const REPO_ROOT = dirname(dirname(DESKTOP_ROOT));

export const WIN_APP_NAME = "Open Artifacts";
export const WIN_EXE_NAME = "Open Artifacts.exe";

function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

function ensureBuiltDist(desktopRoot) {
  const mainEntry = join(desktopRoot, "dist", "main", "electron-main.mjs");
  const preloadEntry = join(desktopRoot, "dist", "preload", "entry.cjs");
  const rendererHtml = join(desktopRoot, "dist", "renderer", "index.html");
  if (
    existsSync(mainEntry) &&
    existsSync(preloadEntry) &&
    existsSync(join(desktopRoot, "dist", "preload", "workspace.cjs")) &&
    existsSync(join(desktopRoot, "dist", "preload", "tray.cjs")) &&
    existsSync(rendererHtml)
  ) {
    return;
  }
  execFileSync("pnpm", ["--filter", "@oa/desktop...", "run", "build"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
}

function archiveZip(sourceDir, outZipPath, hostPlatform = process.platform) {
  rmSync(outZipPath, { force: true });
  const parent = dirname(sourceDir);
  const folderName = sourceDir.slice(parent.length + 1);
  if (hostPlatform === "win32") {
    execFileSync("tar", ["-a", "-c", "-f", outZipPath, folderName], {
      cwd: parent,
      stdio: "inherit",
    });
    return;
  }
  execFileSync("zip", ["-qr", outZipPath, folderName], {
    cwd: parent,
    stdio: "inherit",
  });
}

export async function packageWinApp(opts = {}) {
  const desktopRoot = opts.desktopRoot ?? DESKTOP_ROOT;
  const version = opts.version ?? resolveDesktopVersion(desktopRoot);

  ensureBuiltDist(desktopRoot);
  stageBusRuntime({ resourcesDir: join(desktopRoot, "resources"), version });
  const electron = await ensureElectronBinary({ target: "win32-x64" });
  if (electron.skipped) {
    throw new Error(
      "Cannot package Windows app when ELECTRON_SKIP_BINARY_DOWNLOAD=1 and no cached Electron binary exists",
    );
  }

  const releaseDir = join(desktopRoot, "release", "win-x64");
  rmSync(releaseDir, { recursive: true, force: true });
  mkdirSync(releaseDir, { recursive: true });

  const appOutDir = join(releaseDir, WIN_APP_NAME);
  cpSync(electron.dir, appOutDir, { recursive: true });
  rmSync(join(appOutDir, ".verified-sha256"), { force: true });

  // Rename electron.exe -> Open Artifacts.exe.
  const exePath = join(appOutDir, WIN_EXE_NAME);
  renameSync(join(appOutDir, "electron.exe"), exePath);

  const bundleResourcesDir = join(appOutDir, "resources");
  rmSync(join(bundleResourcesDir, "default_app.asar"), { force: true });

  // Stage self-contained app/ bundle.
  const appDir = join(bundleResourcesDir, "app");
  mkdirSync(join(appDir, "dist", "main"), { recursive: true });
  mkdirSync(join(appDir, "dist", "preload"), { recursive: true });
  writeFileSync(
    join(appDir, "package.json"),
    `${JSON.stringify(buildPackagedAppPackageJson(version), null, 2)}\n`,
    "utf8",
  );
  copyFileSync(
    join(desktopRoot, "dist", "main", "electron-main.mjs"),
    join(appDir, "dist", "main", "electron-main.mjs"),
  );
  copyFileSync(
    join(desktopRoot, "dist", "preload", "entry.cjs"),
    join(appDir, "dist", "preload", "entry.cjs"),
  );
  copyFileSync(
    join(desktopRoot, "dist", "preload", "workspace.cjs"),
    join(appDir, "dist", "preload", "workspace.cjs"),
  );
  copyFileSync(
    join(desktopRoot, "dist", "preload", "tray.cjs"),
    join(appDir, "dist", "preload", "tray.cjs"),
  );
  cpSync(
    join(desktopRoot, "dist", "renderer"),
    join(appDir, "dist", "renderer"),
    { recursive: true },
  );

  // Stage bundled oa-bus runtime, assets, tray icons, and Windows app icon.
  cpSync(
    join(desktopRoot, "resources", "runtime"),
    join(bundleResourcesDir, "runtime"),
    { recursive: true },
  );
  if (existsSync(join(desktopRoot, "resources", "assets"))) {
    cpSync(
      join(desktopRoot, "resources", "assets"),
      join(bundleResourcesDir, "assets"),
      { recursive: true },
    );
  }
  if (existsSync(join(desktopRoot, "resources", "icons"))) {
    cpSync(
      join(desktopRoot, "resources", "icons"),
      join(bundleResourcesDir, "icons"),
      { recursive: true },
    );
  }
  const icoSrc = join(desktopRoot, "packaging", "icons", "icon.ico");
  if (existsSync(icoSrc)) {
    copyFileSync(icoSrc, join(bundleResourcesDir, "icon.ico"));
  }

  // Optional env-gated Authenticode signing via signtool (fixed argv, zero shell interpolation).
  // Note: Electron fuses (keeping RunAsNode=true per Q2) will be applied before signed release distribution.
  const signtoolPath = process.env.WIN_SIGNTOOL_PATH?.trim();
  const certThumbprint = process.env.WIN_SIGN_THUMBPRINT?.trim();
  const timestampUrl =
    process.env.WIN_TIMESTAMP_URL?.trim() || "http://timestamp.digicert.com";
  if (signtoolPath && certThumbprint) {
    execFileSync(
      signtoolPath,
      [
        "sign",
        "/fd",
        "SHA256",
        "/sha1",
        certThumbprint,
        "/tr",
        timestampUrl,
        "/td",
        "SHA256",
        exePath,
      ],
      { cwd: appOutDir, stdio: "inherit" },
    );
  }

  const zipName = `Open-Artifacts-${version}-win-x64.zip`;
  const zipPath = join(releaseDir, zipName);
  archiveZip(appOutDir, zipPath);

  const zipSha256 = sha256File(zipPath);
  const shaPath = `${zipPath}.sha256`;
  writeFileSync(shaPath, `${zipSha256}  ${zipName}\n`, "utf8");

  return {
    version,
    appOutDir,
    exePath,
    zipPath,
    shaPath,
    zipSha256,
    signed: Boolean(signtoolPath && certThumbprint),
  };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const result = await packageWinApp();
  console.log(
    `[package-win] Built ${result.appOutDir} and ${result.zipPath} (sha256=${result.zipSha256}, signed=${result.signed})`,
  );
}
