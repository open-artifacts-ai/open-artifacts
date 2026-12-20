import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hasPreloads, stagePreloads } from "./desktop-preloads.mjs";
import { resolveDesktopVersion } from "./desktop-version.mjs";
import { ensureElectronBinary } from "./ensure-electron.mjs";
import { stageBusRuntime } from "./stage-bus.mjs";
import { writeUpdateConfig } from "./update-config.mjs";

export { resolveDesktopVersion };

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);
const REPO_ROOT = dirname(dirname(DESKTOP_ROOT));

export const MAC_BUNDLE_ID = "com.openartifacts.desktop";
export const MAC_APP_NAME = "Open Artifacts";
export const MAC_PROTOCOL_SCHEME = "open-artifacts";
/**
 * The sentence macOS shows under "Open Artifacts wants access to control
 * Claude", the first time the onboarding Restart button is used. Without it
 * macOS refuses without asking. Leo's pick of 2026-12-12 (#4270).
 */
export const MAC_APPLE_EVENTS_USAGE =
  "Open Artifacts only uses this to quit and reopen the app when you click Restart.";

/** The chips we package for, and what `lipo -archs` prints for each. */
export const MAC_LIPO_ARCH = { arm64: "arm64", x64: "x86_64" };

/**
 * The arch to package: the one asked for, or this machine's own. A Mac of
 * either chip can build both, since the Electron binary is downloaded whole.
 */
export function resolveMacArch(requested, hostArch = process.arch) {
  const arch = requested ?? (hostArch === "x64" ? "x64" : "arm64");
  if (!Object.hasOwn(MAC_LIPO_ARCH, arch)) {
    throw new Error(
      `Unsupported macOS arch "${arch}". Supported: ${Object.keys(MAC_LIPO_ARCH).join(", ")}`,
    );
  }
  return arch;
}

/**
 * Reads `--arch <arm64|x64>` from a command line. A bare `--arch` is an error:
 * falling back to this machine's chip would ship one chip's app under the
 * other's name.
 */
export function parseMacArchArg(argv) {
  const idx = argv.indexOf("--arch");
  if (idx === -1) return undefined;
  const value = argv[idx + 1];
  if (!value || value.startsWith("--")) {
    throw new Error("--arch needs a value: arm64 or x64");
  }
  return resolveMacArch(value);
}

export function parseMacPackageArgs(argv) {
  const arch = parseMacArchArg(argv);
  const stage = argv.includes("--stage");
  const signStaged = argv.includes("--sign-staged");
  if (stage && signStaged) {
    throw new Error("--stage and --sign-staged cannot be combined");
  }
  return { arch, stage, signStaged };
}

export function readMacBinaryArchs(binaryPath) {
  return execFileSync("/usr/bin/lipo", ["-archs", binaryPath], {
    encoding: "utf8",
  })
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

// Thin and fat Mach-O magic, both byte orders and both word sizes. Helpers
// such as ShipIt have no extension and native modules need no executable bit.
const MACH_O_MAGIC = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca,
  0xcafebabf, 0xbfbafeca,
]);

function hasMachOHeader(file) {
  const magic = Buffer.alloc(4);
  const fd = openSync(file, "r");
  try {
    return (
      readSync(fd, magic, 0, magic.length, 0) === magic.length &&
      MACH_O_MAGIC.has(magic.readUInt32BE())
    );
  } finally {
    closeSync(fd);
  }
}

// Frameworks alias their contents via Versions/Current. Scan the real
// files once and reject links whose target would escape the inspected tree.
function* nestedMachOs(dir, root = realpathSync(dir)) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* nestedMachOs(file, root);
    } else if (entry.isSymbolicLink()) {
      const target = realpathSync(file);
      if (target !== root && !target.startsWith(root + sep)) {
        throw new Error(`macOS bundle link points outside the app: ${file}`);
      }
    } else if (entry.isFile() && hasMachOHeader(file)) {
      yield file;
    }
  }
}

/** Require the launcher and Electron framework, then check every native
 * component for the single architecture advertised by this package. */
export function assertMacAppArch(
  appBundlePath,
  arch,
  readArchs = readMacBinaryArchs,
) {
  const expected = MAC_LIPO_ARCH[resolveMacArch(arch)];
  const binaries = new Set([
    join(appBundlePath, "Contents", "MacOS", MAC_APP_NAME),
    join(
      appBundlePath,
      "Contents",
      "Frameworks",
      "Electron Framework.framework",
      "Versions",
      "A",
      "Electron Framework",
    ),
  ]);
  for (const file of nestedMachOs(appBundlePath)) binaries.add(file);
  for (const binary of binaries) {
    if (!existsSync(binary)) {
      throw new Error(`macOS bundle is missing ${binary}`);
    }
    const archs = readArchs(binary);
    if (archs.length !== 1 || archs[0] !== expected) {
      throw new Error(
        `${binary} is built for ${archs.join(" ") || "nothing"}, not ${expected}`,
      );
    }
  }
  return expected;
}

/**
 * Opens the .dmg read-only, out of Finder's sight, and checks the app inside
 * has the expected architecture and the same verified icon as the signed app.
 */
export function assertMacDmg(dmgPath, arch, mountRoot, expectedIcon) {
  const mountPoint = join(mountRoot, "dmg-arch-check");
  mkdirSync(mountPoint, { recursive: true });
  execFileSync(
    "/usr/bin/hdiutil",
    [
      "attach",
      dmgPath,
      "-readonly",
      "-nobrowse",
      "-noautoopen",
      "-mountpoint",
      mountPoint,
    ],
    { stdio: "pipe" },
  );
  try {
    const app = join(mountPoint, `${MAC_APP_NAME}.app`);
    const icon = assertMacAppIcon(app);
    if (sha256File(icon) !== sha256File(expectedIcon))
      throw new Error("DMG app icon differs from the signed app");
    return assertMacAppArch(app, arch);
  } finally {
    try {
      execFileSync("/usr/bin/hdiutil", ["detach", mountPoint], {
        stdio: "pipe",
      });
    } catch {
      // Something still has a file open on the volume: it is read-only, so
      // nothing is lost by letting go of it anyway.
      execFileSync("/usr/bin/hdiutil", ["detach", mountPoint, "-force"], {
        stdio: "pipe",
      });
    }
  }
}

export function buildPackagedAppPackageJson(version) {
  return {
    name: "open-artifacts-desktop",
    version,
    private: true,
    type: "module",
    main: "./dist/main/electron-main.mjs",
  };
}

export function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

function plistReplaceString(plistPath, key, value) {
  execFileSync(
    "/usr/bin/plutil",
    ["-replace", key, "-string", value, plistPath],
    { stdio: "pipe" },
  );
}

function readPlist(path) {
  return JSON.parse(
    execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path], {
      encoding: "utf8",
    }),
  );
}

const templateIconKeys = [
  "CFBundleIconName",
  "CFBundleIcons",
  "CFBundleIconFiles",
];

function sourceIcon(desktopRoot) {
  return join(desktopRoot, "packaging", "icons", "icon.png");
}

// Give Finder a new resource name when the artwork changes, including upgrades
// from releases that always used icon.icns. Keep the bundle identifier stable.
export function macIconFile(desktopRoot = DESKTOP_ROOT) {
  return `OpenArtifacts-${sha256File(sourceIcon(desktopRoot)).slice(0, 12)}.icns`;
}

export function configureInfoPlist(
  plistPath,
  version,
  desktopRoot = DESKTOP_ROOT,
) {
  const plist = readPlist(plistPath);
  for (const key of templateIconKeys) {
    if (Object.hasOwn(plist, key))
      execFileSync("/usr/bin/plutil", ["-remove", key, plistPath], {
        stdio: "pipe",
      });
  }
  plistReplaceString(plistPath, "CFBundleName", MAC_APP_NAME);
  plistReplaceString(plistPath, "CFBundleDisplayName", MAC_APP_NAME);
  plistReplaceString(plistPath, "CFBundleExecutable", MAC_APP_NAME);
  plistReplaceString(plistPath, "CFBundleIdentifier", MAC_BUNDLE_ID);
  plistReplaceString(plistPath, "CFBundleIconFile", macIconFile(desktopRoot));
  plistReplaceString(plistPath, "CFBundleVersion", version);
  plistReplaceString(plistPath, "CFBundleShortVersionString", version);
  plistReplaceString(plistPath, "NSUserNotificationAlertStyle", "alert");
  plistReplaceString(plistPath, "LSMinimumSystemVersion", "13.0");
  plistReplaceString(
    plistPath,
    "NSAppleEventsUsageDescription",
    MAC_APPLE_EVENTS_USAGE,
  );

  execFileSync(
    "/usr/bin/plutil",
    [
      "-replace",
      "CFBundleDocumentTypes",
      "-json",
      JSON.stringify([
        {
          CFBundleTypeName: "Open Artifacts document",
          CFBundleTypeRole: "Viewer",
          LSHandlerRank: "Alternate",
          CFBundleTypeExtensions: [
            "md",
            "markdown",
            "html",
            "htm",
            "pdf",
            "csv",
            "txt",
            "png",
            "jpg",
            "jpeg",
            "gif",
            "webp",
            "svg",
          ],
        },
      ]),
      plistPath,
    ],
    { stdio: "pipe" },
  );
  const urlTypesJson = JSON.stringify([
    {
      CFBundleURLName: MAC_APP_NAME,
      CFBundleURLSchemes: [MAC_PROTOCOL_SCHEME],
    },
  ]);
  execFileSync(
    "/usr/bin/plutil",
    ["-replace", "CFBundleURLTypes", "-json", urlTypesJson, plistPath],
    { stdio: "pipe" },
  );
  execFileSync("/usr/bin/plutil", ["-lint", plistPath], { stdio: "pipe" });
}

// Only the app's top-level icon resources compete with the main app icon.
function iconResources(resources) {
  return readdirSync(resources).filter((name) =>
    /^(Assets\.car|.*\.icns)$/i.test(name),
  );
}

export function stageMacIcon(
  resources,
  tmpRoot,
  desktopRoot = DESKTOP_ROOT,
  build = buildIcnsFromPng,
) {
  for (const name of iconResources(resources)) rmSync(join(resources, name));
  const png = sourceIcon(desktopRoot);
  const dock = join(resources, "icons", "icon.png");
  mkdirSync(dirname(dock), { recursive: true });
  copyFileSync(png, dock);
  build(png, join(resources, macIconFile(desktopRoot)), tmpRoot);
}

export function assertMacAppIcon(
  app,
  desktopRoot = DESKTOP_ROOT,
  loadPlist = readPlist,
) {
  const resources = join(app, "Contents", "Resources");
  const plist = loadPlist(join(app, "Contents", "Info.plist"));
  const file = macIconFile(desktopRoot);
  if (
    plist.CFBundleIconFile !== file ||
    templateIconKeys.some((key) => Object.hasOwn(plist, key))
  )
    throw new Error(`Expected CFBundleIconFile to select only ${file}`);
  const icons = iconResources(resources);
  if (icons.length !== 1 || icons[0] !== file)
    throw new Error(
      `Missing or conflicting macOS icon resources: ${icons.join(", ")}`,
    );
  if (
    sha256File(join(resources, "icons", "icon.png")) !==
    sha256File(sourceIcon(desktopRoot))
  )
    throw new Error("Bundled Dock PNG differs from the official icon");
  const path = join(resources, file);
  const bytes = readFileSync(path);
  if (
    bytes.length <= 8 ||
    bytes.toString("ascii", 0, 4) !== "icns" ||
    bytes.readUInt32BE(4) !== bytes.length
  )
    throw new Error(`Invalid macOS icon: ${path}`);
  return path;
}

function buildIcnsFromPng(pngPath, icnsOutPath, tmpRoot) {
  const iconsetDir = join(tmpRoot, "OpenArtifacts.iconset");
  rmSync(iconsetDir, { recursive: true, force: true });
  mkdirSync(iconsetDir, { recursive: true });
  const specs = [
    ["icon_16x16.png", 16],
    ["icon_16x16@2x.png", 32],
    ["icon_32x32.png", 32],
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 1024],
  ];
  try {
    for (const [filename, px] of specs) {
      execFileSync(
        "/usr/bin/sips",
        [
          "-z",
          String(px),
          String(px),
          pngPath,
          "--out",
          join(iconsetDir, filename),
        ],
        { stdio: "pipe" },
      );
    }
    execFileSync(
      "/usr/bin/iconutil",
      ["-c", "icns", iconsetDir, "-o", icnsOutPath],
      { stdio: "inherit" },
    );
  } finally {
    rmSync(iconsetDir, { recursive: true, force: true });
  }
}

export function macSigning(env = process.env) {
  const identity = env.APPLE_SIGNING_IDENTITY?.trim() || "";
  const profile = env.APPLE_NOTARY_KEYCHAIN_PROFILE?.trim();
  const keychain = env.APPLE_NOTARY_KEYCHAIN_PATH?.trim();
  if (!identity && !profile && !keychain) return null;
  if (!identity || identity === "-" || !profile) {
    throw new Error(
      "Developer ID signing requires both an identity and a notary profile",
    );
  }
  return { identity, profile, keychain };
}

export function codeSignArgs(targetPath, identity, entitlementsPath) {
  const args = ["--force"];
  if (identity) {
    args.push("--options", "runtime", "--timestamp");
    if (entitlementsPath) {
      args.push("--entitlements", entitlementsPath);
    }
    args.push("--sign", identity, targetPath);
  } else {
    args.push("--sign", "-", targetPath);
  }
  return args;
}

function signTarget(targetPath, identity, entitlementsPath) {
  execFileSync(
    "/usr/bin/codesign",
    codeSignArgs(targetPath, identity, entitlementsPath),
    { stdio: "inherit" },
  );
}

function notaryCredentials({ profile, keychain }) {
  return [
    "--keychain-profile",
    profile,
    ...(keychain ? ["--keychain", keychain] : []),
  ];
}

export function notaryArgs(dmgPath, signing) {
  return [
    "notarytool",
    "submit",
    dmgPath,
    ...notaryCredentials(signing),
    "--wait",
    "--output-format",
    "json",
  ];
}

export function notarizeMacRelease(
  dmgPath,
  appBundlePath,
  signing,
  run = spawnSync,
) {
  const xcrun = "/usr/bin/xcrun";
  const result = run(xcrun, notaryArgs(dmgPath, signing), {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  // A rejected submission may still have a successful CLI exit status.
  const { status, id } = JSON.parse(result.stdout);
  if (status === "Invalid" && id) {
    run(xcrun, ["notarytool", "log", id, ...notaryCredentials(signing)], {
      stdio: "inherit",
    });
  }
  if (result.status !== 0 || status !== "Accepted") {
    throw new Error(`Notarization ${id} failed (${status})`);
  }

  // The DMG submission also covers the app that Gatekeeper checks locally.
  for (const path of [dmgPath, appBundlePath]) {
    const staple = run(xcrun, ["stapler", "staple", path], {
      stdio: "inherit",
    });
    if (staple.error) throw staple.error;
    if (staple.status !== 0) throw new Error(`Failed to staple ${path}`);
  }
}

/**
 * Signs nested frameworks, dylibs, and helper apps inside-out before signing the outer
 * `.app` bundle (avoiding Apple's deprecated `codesign --deep` for Developer ID signing).
 *
 * Nested code is signed with `nestedEntitlementsPath`; only the outer bundle gets
 * `entitlementsPath`, which is the one that may ask to control other apps.
 */
export function signMacAppBundle(
  appBundlePath,
  identity,
  entitlementsPath,
  nestedEntitlementsPath,
  sign = signTarget,
) {
  const frameworksDir = join(appBundlePath, "Contents", "Frameworks");
  if (existsSync(frameworksDir)) {
    const entries = readdirSync(frameworksDir);
    // 1. Sign nested frameworks' internal libraries/helpers, then each .framework.
    for (const entry of entries) {
      if (!entry.endsWith(".framework")) continue;
      const fwPath = join(frameworksDir, entry);
      const versionsA = join(fwPath, "Versions", "A");
      const helpersDir = join(versionsA, "Helpers");
      if (existsSync(helpersDir)) {
        for (const helper of readdirSync(helpersDir)) {
          sign(join(helpersDir, helper), identity, nestedEntitlementsPath);
        }
      }
      const libsDir = join(versionsA, "Libraries");
      if (existsSync(libsDir)) {
        for (const lib of readdirSync(libsDir)) {
          if (lib.endsWith(".dylib")) {
            sign(join(libsDir, lib), identity, null);
          }
        }
      }
      // Squirrel.framework ships its extensionless ShipIt helper here.
      const resources = join(versionsA, "Resources");
      if (existsSync(resources)) {
        for (const file of nestedMachOs(resources)) {
          sign(file, identity, nestedEntitlementsPath);
        }
      }
      sign(fwPath, identity, nestedEntitlementsPath);
    }
    // 2. Sign standalone .dylibs and Electron Helper .app bundles.
    for (const entry of entries) {
      if (entry.endsWith(".dylib")) {
        sign(join(frameworksDir, entry), identity, null);
      } else if (entry.endsWith(".app")) {
        sign(join(frameworksDir, entry), identity, nestedEntitlementsPath);
      }
    }
  }
  const busNode = join(
    appBundlePath,
    "Contents",
    "Resources",
    "runtime",
    "node",
  );
  if (existsSync(busNode)) sign(busNode, identity, nestedEntitlementsPath);
  // 3. Sign the outer Open Artifacts.app bundle last.
  sign(appBundlePath, identity, entitlementsPath);
}

function ensureBuiltDist(desktopRoot) {
  const mainEntry = join(desktopRoot, "dist", "main", "electron-main.mjs");
  const rendererHtml = join(desktopRoot, "dist", "renderer", "index.html");
  if (
    existsSync(mainEntry) &&
    hasPreloads(desktopRoot) &&
    existsSync(join(desktopRoot, "dist", "main", "workspace.js")) &&
    existsSync(rendererHtml)
  ) {
    return;
  }
  execFileSync("pnpm", ["--filter", "@oa/desktop...", "run", "build"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
}

export async function packageMacApp(opts = {}) {
  if (process.platform !== "darwin") {
    throw new Error("package-mac.mjs must be run on macOS (darwin)");
  }
  if (opts.stage && opts.signStaged) {
    throw new Error("--stage and --sign-staged cannot be combined");
  }
  const signing = opts.stage ? null : macSigning();
  const arch = resolveMacArch(opts.arch);
  const target = `darwin-${arch}`;
  const desktopRoot = opts.desktopRoot ?? DESKTOP_ROOT;
  const version = opts.version ?? resolveDesktopVersion(desktopRoot);

  const releaseDir = join(desktopRoot, "release", `mac-${arch}`);
  const appBundlePath = join(releaseDir, `${MAC_APP_NAME}.app`);

  if (opts.signStaged) {
    if (!existsSync(appBundlePath)) {
      throw new Error(
        `--sign-staged requires an existing staged app at ${appBundlePath}`,
      );
    }
    assertMacAppIcon(appBundlePath, desktopRoot);
  } else {
    ensureBuiltDist(desktopRoot);
    stageBusRuntime({ resourcesDir: join(desktopRoot, "resources"), version });
    const electron = await ensureElectronBinary({ target });
    if (electron.skipped) {
      throw new Error(
        "Cannot package macOS app when ELECTRON_SKIP_BINARY_DOWNLOAD=1 and no cached Electron binary exists",
      );
    }

    rmSync(releaseDir, { recursive: true, force: true });
    mkdirSync(releaseDir, { recursive: true });

    const srcElectronApp = join(electron.dir, "Electron.app");
    execFileSync("/usr/bin/ditto", [srcElectronApp, appBundlePath], {
      stdio: "inherit",
    });

    // Rename executable Electron -> Open Artifacts.
    const macOsDir = join(appBundlePath, "Contents", "MacOS");
    renameSync(join(macOsDir, "Electron"), join(macOsDir, MAC_APP_NAME));

    // Configure the main bundle before signing.
    const bundleResourcesDir = join(appBundlePath, "Contents", "Resources");
    rmSync(join(bundleResourcesDir, "default_app.asar"), { force: true });
    configureInfoPlist(
      join(appBundlePath, "Contents", "Info.plist"),
      version,
      desktopRoot,
    );

    // Stage self-contained app/ bundle (zero node_modules required).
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
      join(desktopRoot, "dist", "main", "workspace.js"),
      join(appDir, "dist", "main", "workspace.js"),
    );
    stagePreloads(desktopRoot, appDir);
    cpSync(
      join(desktopRoot, "dist", "renderer"),
      join(appDir, "dist", "renderer"),
      { recursive: true },
    );

    // Stage bundled oa-bus runtime, assets, and tray icons into Contents/Resources/.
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

    stageMacIcon(bundleResourcesDir, releaseDir, desktopRoot);
    assertMacAppIcon(appBundlePath, desktopRoot);
  }

  // Include native code brought in by the staged app and runtime resources.
  const lipoArch = assertMacAppArch(appBundlePath, arch);

  if (opts.stage) {
    return {
      version,
      arch,
      lipoArch,
      appBundlePath,
      signed: false,
    };
  }

  // Env-gated Developer ID signing (inside-out, no deprecated `--deep`) or ad-hoc local signing.
  // Note: Electron fuses (EnableNodeOptionsEnvironmentVariable=false, EnableNodeCliInspectArguments=false,
  // OnlyLoadAppFromAsar=true, keeping RunAsNode=true per Q2) will be applied before signed release distribution.
  const identity = signing?.identity || "";
  const entitlementsPath = join(
    desktopRoot,
    "packaging",
    "entitlements.mac.plist",
  );
  const nestedEntitlementsPath = join(
    desktopRoot,
    "packaging",
    "entitlements.mac.inherit.plist",
  );
  if (signing) writeUpdateConfig(join(appBundlePath, "Contents", "Resources"));
  signMacAppBundle(
    appBundlePath,
    identity,
    entitlementsPath,
    nestedEntitlementsPath,
  );
  execFileSync(
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", appBundlePath],
    { stdio: "inherit" },
  );

  // Create compressed .dmg with /Applications symlink.
  const dmgName = `Open-Artifacts-${version}-mac-${arch}.dmg`;
  const dmgPath = join(releaseDir, dmgName);
  const dmgStageDir = join(releaseDir, ".dmg-stage");
  rmSync(dmgStageDir, { recursive: true, force: true });
  mkdirSync(dmgStageDir, { recursive: true });
  try {
    execFileSync(
      "/usr/bin/ditto",
      [appBundlePath, join(dmgStageDir, `${MAC_APP_NAME}.app`)],
      { stdio: "inherit" },
    );
    symlinkSync("/Applications", join(dmgStageDir, "Applications"));
    execFileSync(
      "/usr/bin/hdiutil",
      [
        "create",
        "-volname",
        MAC_APP_NAME,
        "-srcfolder",
        dmgStageDir,
        "-ov",
        "-format",
        "UDZO",
        dmgPath,
      ],
      { stdio: "inherit" },
    );
  } finally {
    rmSync(dmgStageDir, { recursive: true, force: true });
  }

  if (signing) {
    execFileSync(
      "/usr/bin/codesign",
      ["--force", "--timestamp", "--sign", identity, dmgPath],
      { stdio: "inherit" },
    );
    notarizeMacRelease(dmgPath, appBundlePath, signing);
    const zipName = dmgName.replace(/\.dmg$/, ".zip");
    const zipPath = join(releaseDir, zipName);
    execFileSync("/usr/bin/ditto", [
      "-c",
      "-k",
      "--sequesterRsrc",
      "--keepParent",
      appBundlePath,
      zipPath,
    ]);
    writeFileSync(`${zipPath}.sha256`, `${sha256File(zipPath)}  ${zipName}\n`);
  }

  const dmgSha256 = sha256File(dmgPath);
  const shaPath = `${dmgPath}.sha256`;
  writeFileSync(shaPath, `${dmgSha256}  ${dmgName}\n`, "utf8");

  return {
    version,
    arch,
    lipoArch,
    appBundlePath,
    dmgPath,
    shaPath,
    dmgSha256,
    signed: Boolean(identity),
  };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const args = parseMacPackageArgs(process.argv);
  const result = await packageMacApp(args);
  if (args.stage) {
    console.log(
      `[package-mac] Staged ${result.appBundlePath} (arch=${result.arch}, lipo=${result.lipoArch})`,
    );
  } else {
    console.log(
      `[package-mac] Built ${result.appBundlePath} and ${result.dmgPath} (arch=${result.arch}, lipo=${result.lipoArch}, sha256=${result.dmgSha256}, signed=${result.signed})`,
    );
  }
}
