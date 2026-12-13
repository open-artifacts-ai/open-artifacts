import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAC_APPLE_EVENTS_USAGE } from "./package-mac.mjs";
import { assertBundledBusVersion } from "./stage-bus.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);
const arch = process.arch === "x64" ? "x64" : "arm64";

const req = createRequire(join(DESKTOP_ROOT, "package.json"));
const { _electron: electron } = req("@playwright/test");

const appBundle = join(
  DESKTOP_ROOT,
  "release",
  `mac-${arch}`,
  "Open Artifacts.app",
);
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

// 1. Verify bundled oa-bus.mjs executes under ELECTRON_RUN_AS_NODE=1 with empty PATH,
//    and reports the version the app is packaged as, never the unpublished 0.0.0.
const packagedVersion = JSON.parse(
  readFileSync(
    join(appBundle, "Contents", "Resources", "app", "package.json"),
    "utf8",
  ),
).version;
const tmpBusHome = mkdtempSync(join(tmpdir(), "oa-pkg-bus-"));
try {
  const busVersion = execFileSync(packagedBin, [packagedBus, "--version"], {
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      OA_BUS_HOME: tmpBusHome,
      HOME: tmpBusHome,
      PATH: "",
    },
    encoding: "utf8",
  }).trim();
  assertBundledBusVersion(busVersion, packagedVersion);
  console.log(
    `[verify-packaged-mac] bundled oa-bus: ${busVersion} (app ${packagedVersion})`,
  );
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
    `[verify-packaged-mac] PASS: isPackaged=true chrome=${result.chromeUrl} home=${result.homeUrl}`,
  );
} finally {
  await app.close();
}
