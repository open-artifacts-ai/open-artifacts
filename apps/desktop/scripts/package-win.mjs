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
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";
import {
  ensureElectronBinary,
  loadElectronManifest,
} from "./ensure-electron.mjs";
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

// electron-builder skips its resource editor for a prepackaged tree. Stamp
// the verified Electron copy once, before signing it for both ZIP and NSIS.
export function stampWindowsExecutable(file, version, iconPath) {
  const exe = NtExecutable.from(readFileSync(file));
  const resources = NtExecutableResource.from(exe);
  const [info] = Resource.VersionInfo.fromEntries(resources.entries);
  const [group] = Resource.IconGroupEntry.fromEntries(resources.entries);
  if (!info || !group) throw new Error("Missing Electron version or icon");
  info.setFileVersion(version);
  info.setProductVersion(version);
  for (const language of info.getAllLanguagesForStringValues()) {
    info.setStringValues(language, {
      CompanyName: WIN_APP_NAME,
      FileDescription: WIN_APP_NAME,
      FileVersion: version,
      InternalName: WIN_EXE_NAME,
      LegalCopyright: "Copyright © Open Artifacts",
      OriginalFilename: WIN_EXE_NAME,
      ProductName: WIN_APP_NAME,
      ProductVersion: version,
    });
  }
  info.outputToResourceEntries(resources.entries);
  Resource.IconGroupEntry.replaceIconsForResource(
    resources.entries,
    group.id,
    group.lang,
    Data.IconFile.from(readFileSync(iconPath)).icons.map((icon) => icon.data),
  );
  resources.outputResource(exe);
  writeFileSync(file, Buffer.from(exe.generate()));
}

export function writeWindowsChecksum(file) {
  const bytes = readFileSync(file);
  if (!bytes.length) throw new Error(`Empty Windows artifact: ${file}`);
  const digest = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(`${file}.sha256`, `${digest}  ${basename(file)}\n`, "utf8");
  return digest;
}

function installerPath(desktopRoot, version) {
  return join(
    desktopRoot,
    "release",
    "win-x64",
    `Open-Artifacts-${version}-win-x64-setup.exe`,
  );
}

function ensureBuiltDist(desktopRoot) {
  const mainEntry = join(desktopRoot, "dist", "main", "electron-main.mjs");
  const preloadEntry = join(desktopRoot, "dist", "preload", "entry.cjs");
  const rendererHtml = join(desktopRoot, "dist", "renderer", "index.html");
  if (
    existsSync(mainEntry) &&
    existsSync(preloadEntry) &&
    existsSync(join(desktopRoot, "dist", "main", "workspace.js")) &&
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

export function windowsSigner(env = process.env, run = execFileSync) {
  const tool = env.WIN_SIGNTOOL_PATH?.trim();
  const thumbprint = env.WIN_SIGN_THUMBPRINT?.trim();
  const timestamp = env.WIN_TIMESTAMP_URL?.trim();
  if (!tool && !thumbprint && !timestamp) return null;
  if (!tool || !thumbprint)
    throw new Error(
      "Windows signing requires both signtool and a certificate thumbprint",
    );
  return (file) => {
    run(
      tool,
      [
        "sign",
        "/fd",
        "SHA256",
        "/sha1",
        thumbprint,
        "/tr",
        timestamp || "http://timestamp.digicert.com",
        "/td",
        "SHA256",
        file,
      ],
      { stdio: "inherit" },
    );
    run(tool, ["verify", "/pa", "/v", file], { stdio: "inherit" });
  };
}

// electron-builder creates, embeds and deletes the uninstaller in one build.
// Only its signing hook can reach that file. The next workflow action signs
// the outer installer after the build returns.
export function azureUninstallerSigner(installer, run = execFileSync) {
  return (file) => {
    if (file === installer) return;
    if (file !== installer.replace(/\.exe$/, ".__uninstaller.exe"))
      throw new Error(`Unexpected NSIS signing target: ${file}`);
    run(
      "pwsh",
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        join(SCRIPTS_DIR, "sign-win-uninstaller.ps1"),
        file,
      ],
      { stdio: "inherit" },
    );
  };
}

// NSIS wraps the same verified Electron tree as the portable ZIP. Keep
// electron-builder out of the ordinary portable build and disable auto-publish.
export async function buildWindowsInstaller(
  desktopRoot,
  appOutDir,
  version,
  pfxSigner,
  azure = false,
) {
  const { build, Platform, Arch } = await import("electron-builder");
  const releaseDir = join(desktopRoot, "release", "win-x64");
  const installer = installerPath(desktopRoot, version);
  const sign = azure ? azureUninstallerSigner(installer) : pfxSigner;
  await build({
    projectDir: desktopRoot,
    prepackaged: appOutDir,
    targets: Platform.WINDOWS.createTarget("nsis", Arch.x64),
    publish: "never",
    config: {
      extends: "./packaging/electron-builder.win.yml",
      electronVersion: loadElectronManifest().version,
      extraMetadata: {
        name: buildPackagedAppPackageJson(version).name,
        version,
        description: WIN_APP_NAME,
        author: { name: WIN_APP_NAME },
      },
      directories: { output: releaseDir },
      // An electron-builder block map would describe the unsigned setup.
      ...(azure && { nsis: { differentialPackage: false } }),
      forceCodeSigning: Boolean(sign),
      win: sign
        ? {
            signtoolOptions: {
              signingHashAlgorithms: ["sha256"],
              sign: ({ path }) => sign(path),
            },
          }
        : {},
    },
  });
  // Azure signs setup outside electron-builder. Never write an unsigned digest.
  if (!azure) writeWindowsChecksum(installer);
  return installer;
}

async function stageWindowsApp(desktopRoot, version) {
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
    join(desktopRoot, "dist", "main", "workspace.js"),
    join(appDir, "dist", "main", "workspace.js"),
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
  copyFileSync(icoSrc, join(bundleResourcesDir, "icon.ico"));

  stampWindowsExecutable(exePath, version, icoSrc);
}

export async function packageWinApp(opts = {}) {
  const desktopRoot = opts.desktopRoot ?? DESKTOP_ROOT;
  const version = opts.version ?? resolveDesktopVersion(desktopRoot);
  const releaseDir = join(desktopRoot, "release", "win-x64");
  const appOutDir = join(releaseDir, WIN_APP_NAME);
  const exePath = join(appOutDir, WIN_EXE_NAME);
  const sign = opts.azure ? null : windowsSigner();
  if (opts.azure) {
    // Re-staging or stamping here would discard the Azure signatures.
    if (
      !opts.installer ||
      !existsSync(exePath) ||
      !existsSync(join(appOutDir, "resources", "runtime", "node.exe"))
    )
      throw new Error("Azure packaging requires the staged app and runtime");
  } else {
    await stageWindowsApp(desktopRoot, version);
    sign?.(exePath);
  }
  const installer = opts.installer
    ? await buildWindowsInstaller(
        desktopRoot,
        appOutDir,
        version,
        sign,
        opts.azure,
      )
    : undefined;

  const zipName = `Open-Artifacts-${version}-win-x64.zip`;
  const zipPath = join(releaseDir, zipName);
  archiveZip(appOutDir, zipPath);

  const zipSha256 = writeWindowsChecksum(zipPath);
  const shaPath = `${zipPath}.sha256`;

  return {
    version,
    appOutDir,
    exePath,
    zipPath,
    shaPath,
    zipSha256,
    installer,
    signed: Boolean(sign),
  };
}

export function parseWindowsArgs(args) {
  const { values } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: {
      installer: { type: "boolean" },
      azure: { type: "boolean" },
      stage: { type: "boolean" },
      checksum: { type: "boolean" },
    },
  });
  if ((values.stage || values.checksum) && Object.keys(values).length > 1)
    throw new Error("--stage and --checksum must each run alone");
  if (values.azure && !values.installer)
    throw new Error("--azure requires --installer");
  return values;
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const opts = parseWindowsArgs(process.argv.slice(2));
  if (opts.stage) {
    await stageWindowsApp(DESKTOP_ROOT, resolveDesktopVersion());
  } else if (opts.checksum) {
    writeWindowsChecksum(installerPath(DESKTOP_ROOT, resolveDesktopVersion()));
  } else {
    const result = await packageWinApp(opts);
    const signing = opts.azure
      ? "setup awaiting Azure signing"
      : `signed=${result.signed}`;
    console.log(
      `[package-win] Built ${result.appOutDir} and ${result.zipPath} (sha256=${result.zipSha256}, ${signing})`,
    );
  }
}
