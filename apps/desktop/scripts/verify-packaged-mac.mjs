import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertMacAppArch,
  assertMacDmgArch,
  MAC_APPLE_EVENTS_USAGE,
  parseMacArchArg,
  resolveMacArch,
} from "./package-mac.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);
// `--arch x64` checks the Intel package; with no flag, this machine's own.
const arch = resolveMacArch(parseMacArchArg(process.argv));

const req = createRequire(join(DESKTOP_ROOT, "package.json"));
const { _electron: electron } = req("@playwright/test");

const releaseDir = join(DESKTOP_ROOT, "release", `mac-${arch}`);
const appBundle = join(releaseDir, "Open Artifacts.app");
const packagedBin = join(appBundle, "Contents", "MacOS", "Open Artifacts");
const packagedBus = join(
  appBundle,
  "Contents",
  "Resources",
  "runtime",
  "oa-bus.mjs",
);

// 0. The bundle tells macOS why it may ask to control another app (the onboarding
//    Restart button). Without this sentence macOS refuses without asking.
const appleEventsUsage = execFileSync(
  "/usr/bin/plutil",
  [
    "-extract",
    "NSAppleEventsUsageDescription",
    "raw",
    join(appBundle, "Contents", "Info.plist"),
  ],
  { encoding: "utf8" },
).trim();
if (appleEventsUsage !== MAC_APPLE_EVENTS_USAGE) {
  throw new Error(
    `Info.plist NSAppleEventsUsageDescription is ${JSON.stringify(appleEventsUsage)}`,
  );
}
console.log(`[verify-packaged-mac] Automation usage: ${appleEventsUsage}`);

// 0b. The app, and the app inside the one .dmg people download, are built for
//     the chip the package is named for.
const lipoArch = assertMacAppArch(appBundle, arch);
const dmgs = readdirSync(releaseDir).filter((f) => f.endsWith(".dmg"));
if (dmgs.length !== 1 || !dmgs[0].endsWith(`-mac-${arch}.dmg`)) {
  throw new Error(
    `Expected one -mac-${arch}.dmg in ${releaseDir}, found: ${dmgs.join(", ") || "none"}`,
  );
}
const tmpMountRoot = mkdtempSync(join(tmpdir(), "oa-pkg-dmg-"));
try {
  assertMacDmgArch(join(releaseDir, dmgs[0]), arch, tmpMountRoot);
} finally {
  rmSync(tmpMountRoot, { recursive: true, force: true });
}
console.log(
  `[verify-packaged-mac] arch: ${arch} (lipo -archs: ${lipoArch}) in the app and in ${dmgs[0]}`,
);

// 1. Verify bundled oa-bus.mjs executes under ELECTRON_RUN_AS_NODE=1 with empty PATH.
const tmpBusHome = mkdtempSync(join(tmpdir(), "oa-pkg-bus-"));
try {
  // The packaged binary itself runs as that chip (an Intel Mac cannot run an
  // Apple Silicon binary at all, so on Intel this is the launch proof).
  const runArch = execFileSync(packagedBin, ["-p", "process.arch"], {
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      HOME: tmpBusHome,
      PATH: "",
    },
    encoding: "utf8",
  }).trim();
  if (runArch !== arch) {
    throw new Error(`Packaged binary runs as ${runArch}, expected ${arch}`);
  }
  const busVersion = execFileSync(packagedBin, [packagedBus, "--version"], {
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      OA_BUS_HOME: tmpBusHome,
      HOME: tmpBusHome,
      PATH: "",
    },
    encoding: "utf8",
  }).trim();
  if (!busVersion) {
    throw new Error("Bundled oa-bus.mjs --version produced empty output");
  }
  console.log(`[verify-packaged-mac] bundled oa-bus: ${busVersion}`);
} finally {
  rmSync(tmpBusHome, { recursive: true, force: true });
}

// 2. Launch packaged Open Artifacts.app while deliberately passing dev/E2E env overrides
//    to prove `app.isPackaged === true` ignores all of them fail-closed.
const app = await electron.launch({
  executablePath: packagedBin,
  args: ["--use-mock-keychain"],
  env: {
    ...process.env,
    OA_DESKTOP_HOME_URL: "https://attacker.example.com",
    OA_DESKTOP_ALLOW_DEV_HTTP: "1",
  },
});

try {
  const isPackaged = await app.evaluate(
    ({ app: electronApp }) => electronApp.isPackaged,
  );
  if (isPackaged !== true) {
    throw new Error(`Expected app.isPackaged === true, got ${isPackaged}`);
  }
  const appArch = await app.evaluate(() => process.arch);
  if (appArch !== arch) {
    throw new Error(`Packaged app runs as ${appArch}, expected ${arch}`);
  }

  let chromeWin;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    chromeWin = app.windows().find((w) => w.url().startsWith("app://desktop/"));
    if (chromeWin) break;
    await app.waitForEvent("window", { timeout: 2_000 }).catch(() => null);
  }
  if (!chromeWin) {
    throw new Error("Packaged app did not open app://desktop/ chrome window");
  }
  await chromeWin.waitForLoadState("domcontentloaded");

  const result = await chromeWin.evaluate(async () => {
    const tabs = await window.oaDesktop.tabs.list();
    let httpRejected = false;
    try {
      await window.oaDesktop.tabs.open("http://127.0.0.1:9999/a/dev");
    } catch {
      httpRejected = true;
    }
    let envOriginRejected = false;
    try {
      await window.oaDesktop.tabs.open("https://attacker.example.com/a/phish");
    } catch {
      envOriginRejected = true;
    }
    return {
      chromeUrl: location.href,
      homeUrl: tabs.homeTab.url,
      httpRejected,
      envOriginRejected,
    };
  });

  if (!result.chromeUrl.startsWith("app://desktop/")) {
    throw new Error(`Unexpected chrome URL: ${result.chromeUrl}`);
  }
  if (
    !result.homeUrl.startsWith("https://") ||
    result.homeUrl.includes("attacker.example.com")
  ) {
    throw new Error(`Unexpected packaged home URL: ${result.homeUrl}`);
  }
  if (!result.httpRejected) {
    throw new Error("Packaged app failed to reject http://127.0.0.1 tab");
  }
  if (!result.envOriginRejected) {
    throw new Error(
      "Packaged app failed to reject OA_DESKTOP_HOME_URL attacker origin",
    );
  }
  console.log(
    `[verify-packaged-mac] PASS: isPackaged=true arch=${appArch} chrome=${result.chromeUrl} home=${result.homeUrl}`,
  );
} finally {
  await app.close();
}
