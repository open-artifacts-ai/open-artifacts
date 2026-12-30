import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertMacAppArch,
  assertMacAppIcon,
  assertMacDmg,
  MAC_APPLE_EVENTS_USAGE,
  parseMacArchArg,
  resolveMacArch,
} from "./package-mac.mjs";
import { assertBundledBusVersion } from "./stage-bus.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);
// `--arch x64` checks the Intel package; with no flag, this machine's own.
const arch = resolveMacArch(parseMacArchArg(process.argv));

const req = createRequire(join(DESKTOP_ROOT, "package.json"));
const { _electron: electron, expect } = req("@playwright/test");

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
const bundleIcon = assertMacAppIcon(appBundle);
const dmgs = readdirSync(releaseDir).filter((f) => f.endsWith(".dmg"));
if (dmgs.length !== 1 || !dmgs[0].endsWith(`-mac-${arch}.dmg`)) {
  throw new Error(
    `Expected one -mac-${arch}.dmg in ${releaseDir}, found: ${dmgs.join(", ") || "none"}`,
  );
}
const tmpMountRoot = mkdtempSync(join(tmpdir(), "oa-pkg-dmg-"));
try {
  assertMacDmg(join(releaseDir, dmgs[0]), arch, tmpMountRoot, bundleIcon);
} finally {
  rmSync(tmpMountRoot, { recursive: true, force: true });
}
console.log(
  `[verify-packaged-mac] arch: ${arch} (lipo -archs: ${lipoArch}) + branded DMG layout verified in ${dmgs[0]}`,
);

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
  assertBundledBusVersion(busVersion, packagedVersion);
  // AI apps use the standalone runtime. Check it after signing, with no
  // system Node, Electron flags or developer PATH.
  const launcher = join(dirname(packagedBus), "node");
  const launchEnv = { HOME: tmpBusHome, OA_BUS_HOME: tmpBusHome, PATH: "" };
  const nodeArch = execFileSync(launcher, ["-p", "process.arch"], {
    env: launchEnv,
    encoding: "utf8",
  }).trim();
  if (nodeArch !== arch)
    throw new Error(`Packaged Node runs as ${nodeArch}, expected ${arch}`);
  assertBundledBusVersion(
    execFileSync(launcher, [packagedBus, "--version"], {
      env: launchEnv,
      encoding: "utf8",
    }),
    packagedVersion,
  );
  console.log(
    `[verify-packaged-mac] bundled oa-bus: ${busVersion} (app ${packagedVersion})`,
  );
} finally {
  rmSync(tmpBusHome, { recursive: true, force: true });
}

// 2. Launch packaged Open Artifacts.app while deliberately passing dev/E2E env overrides
//    to prove `app.isPackaged === true` ignores all of them fail-closed.
const testHome = realpathSync(mkdtempSync(join(tmpdir(), "oa-pkg-signin-")));
const app = await electron.launch({
  executablePath: packagedBin,
  args: ["--use-mock-keychain"],
  env: {
    ...process.env,
    HOME: testHome,
    CFFIXED_USER_HOME: testHome,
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

  // Decode the signed bundle's actual Finder icon and compare its full-size
  // pixels with the verified Dock PNG. Compare artwork, not PNG metadata.
  const iconset = join(testHome, "app.iconset");
  execFileSync("/usr/bin/iconutil", [
    "-c",
    "iconset",
    bundleIcon,
    "-o",
    iconset,
  ]);
  const retina = readFileSync(join(iconset, "icon_512x512@2x.png"));
  const matches = await app.evaluate(({ nativeImage }, encoded) => {
    const dock = nativeImage.createFromPath(
      `${process.resourcesPath}/icons/icon.png`,
    );
    const finder = nativeImage.createFromBuffer(Buffer.from(encoded, "base64"));
    return (
      dock.getSize().width === 1024 &&
      dock.getSize().height === 1024 &&
      finder.getSize().width === 1024 &&
      finder.getSize().height === 1024 &&
      dock.toBitmap().equals(finder.toBitmap())
    );
  }, retina.toString("base64"));
  if (!matches) throw new Error("Finder and Dock icon artwork differs");
  console.log(
    "[verify-packaged-mac] PASS: official Dock PNG and matching app and DMG icons",
  );

  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  if (!realpathSync(profile).startsWith(`${testHome}/`)) {
    throw new Error("Packaged smoke test requires an isolated profile");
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

  // 3. Exercise the packaged bridge, real loopback, async safeStorage and
  // Chromium cookie jar. Only the external browser and HTTPS server are fixtures.
  const origin = "https://workspace.example.com";
  const serverPartition = `persist:oa-${createHash("sha256").update(origin).digest("hex").slice(0, 24)}`;
  await chromeWin
    .getByRole("heading", { name: "Welcome to Open Artifacts", exact: true })
    .waitFor();
  await expect(
    chromeWin.getByRole("button", { name: "Create workspace", exact: true }),
  ).toBeVisible();
  await chromeWin.getByRole("button", { name: "Sign in", exact: true }).click();
  await chromeWin.locator("#oa-workspace-address-input").waitFor();
  await app.evaluate(
    ({ session, shell }, { origin, serverPartition }) => {
      const server = session.fromPartition(serverPartition);
      server.protocol.handle("https", async (request) => {
        const cookies = await server.cookies.get({
          url: request.url,
          name: "__Host-oa_session",
        });
        if (
          request.url !== `${origin}/` ||
          !cookies.some(
            (c) =>
              c.httpOnly &&
              c.secure &&
              c.hostOnly &&
              c.value === "test-session",
          )
        ) {
          return new Response("No session", { status: 403 });
        }
        return new Response("<h1>Signed-in workspace</h1>", {
          headers: { "Content-Type": "text/html" },
        });
      });
      const loopbackFetch = globalThis.fetch;
      shell.openExternal = async (url) => {
        const auth = new URL(url);
        const callback = new URL(auth.searchParams.get("redirect_uri"));
        if (auth.origin !== origin || callback.hostname !== "127.0.0.1")
          throw new Error("Unexpected test OAuth URL");
        callback.searchParams.set("state", auth.searchParams.get("state"));
        callback.searchParams.set("code", "package-test-code");
        await loopbackFetch(callback);
      };
      globalThis.fetch = async (url, init) => {
        if (String(url) === `${origin}/api/v1/me`)
          return Response.json({ flags: {} });
        const body = new URLSearchParams(init?.body);
        if (
          String(url) !== `${origin}/auth/desktop/token` ||
          body.get("code") !== "package-test-code" ||
          !body.get("code_verifier")
        ) {
          throw new Error("Unexpected test token request");
        }
        return Response.json(
          { session_token: "package-test-token" },
          {
            headers: {
              "Set-Cookie":
                "__Host-oa_session=test-session; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=3600",
            },
          },
        );
      };
    },
    { origin, serverPartition },
  );
  await chromeWin.evaluate(
    (origin) => window.oaDesktop.auth.startSignIn(origin),
    origin,
  );
  await expect
    .poll(() =>
      app.evaluate(async ({ BrowserWindow }) => {
        const home = BrowserWindow.getAllWindows()[0].contentView.children[0];
        if (!home.getVisible()) return "";
        return home.webContents.executeJavaScript("document.body.innerText");
      }),
    )
    .toBe("Signed-in workspace");
  console.log(
    "[verify-packaged-mac] PASS: HTTPS cookie installed and signed-in Home visible",
  );
} finally {
  await app.close();
  rmSync(testHome, { recursive: true, force: true });
}
