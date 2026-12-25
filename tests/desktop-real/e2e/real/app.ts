/// <reference types="node" />
// The dev app under test (#4270 P02): real Electron, the built renderer and
// main process, in a throwaway profile and a throwaway home folder.
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
} from "@playwright/test";
import { ensureElectronBinary } from "../../../../apps/desktop/scripts/ensure-electron.mjs";
import type { Variant } from "./matrix.ts";
import { approveDesktopSignIn, type BrowserLeg } from "./session.ts";
import type { Target } from "./target.ts";
import { realTimeout } from "./timeouts.ts";

const DESKTOP_ROOT = fileURLToPath(
  new URL("../../../../apps/desktop/", import.meta.url),
);

export interface Desktop {
  readonly app: ElectronApplication;
  /** The app's own window chrome (app://desktop). */
  readonly chrome: Page;
  /** Every URL the app handed to the OS browser, in order. */
  externalUrls(): Promise<string[]>;
  /** Every file the workspace view has downloaded so far, in order. */
  downloads(): Promise<Download[]>;
  close(): Promise<void>;
}

export interface Download {
  readonly filename: string;
  readonly mime: string;
  /** "completed" once the bytes are on disk. */
  readonly state: string;
  readonly path: string;
}

interface WalkGlobals {
  __oaWalkExternal?: string[];
  __oaWalkDownloads?: Download[];
}

export async function launchDesktop(
  target: Target,
  options: { connectors?: boolean } = {},
): Promise<Desktop> {
  const electronInfo = await ensureElectronBinary();
  if (electronInfo.skipped || !existsSync(electronInfo.binaryPath))
    throw new Error(
      `Electron binary not available at ${electronInfo.binaryPath}`,
    );
  const userDataDir = mkdtempSync(join(tmpdir(), "oa-real-profile-"));
  // Every AI app config and every path under "home" lives here, never in the
  // real home folder of whoever runs the walk.
  // The macOS runner's long TMPDIR puts daemon.sock outside the test home
  // via the Unix socket fallback. Keep the connector walk's IPC local.
  const homeBase =
    options.connectors && process.platform === "darwin" ? "/tmp" : tmpdir();
  const homeDir = realpathSync(mkdtempSync(join(homeBase, "oa-real-home-")));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (typeof v === "string") env[k] = v;
  env.OA_DESKTOP_HEADLESS = "1";
  env.OA_DESKTOP_USER_DATA_DIR = userDataDir;
  env.OA_DESKTOP_HOME_URL = target.origin;
  env.OA_DESKTOP_DISABLE_SINGLE_INSTANCE = "1";
  if (options.connectors) {
    if (target.kind !== "local")
      throw new Error("Run the connector walk on a disposable workspace.");
    delete env.OA_DESKTOP_SKIP_BUS;
    // The daemon may probe installed CLIs (for instance opencode --version).
    // Keep probes in the test profile, ahead of the staged launcher and OS tools.
    env.PATH = [
      join(homeDir, ".local", "bin"),
      join(homeDir, ".opencode", "bin"),
      dirname(process.execPath),
      ...(process.platform === "win32"
        ? [join(env.SystemRoot ?? "C:\\Windows", "System32")]
        : ["/usr/bin", "/bin"]),
    ].join(delimiter);
    env.OA_DESKTOP_APPLICATIONS_DIR = join(homeDir, "Applications");
    env.OA_BUS_HOME = join(homeDir, ".oa-bus");
    env.XDG_CONFIG_HOME = join(homeDir, ".config");
    env.XDG_DATA_HOME = join(homeDir, ".local", "share");
  } else env.OA_DESKTOP_SKIP_BUS = "1";
  env.OA_DESKTOP_HOME_DIR = homeDir;
  env.HOME = homeDir;
  env.CFFIXED_USER_HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.APPDATA = join(homeDir, "AppData", "Roaming");
  // Plain http only for the loopback server; a staging install is https.
  if (target.kind === "local") env.OA_DESKTOP_ALLOW_DEV_HTTP = "1";
  else delete env.OA_DESKTOP_ALLOW_DEV_HTTP;

  const app = await electron.launch({
    executablePath: electronInfo.binaryPath,
    // Avoid quoting a trailing backslash in the Windows command line.
    args:
      process.platform === "darwin"
        ? [DESKTOP_ROOT, "--use-mock-keychain"]
        : [resolve(DESKTOP_ROOT)],
    env,
    // Playwright pins every page to a light colour scheme unless told not to.
    // With no pin, the app's theme is what the OS (here nativeTheme) says.
    colorScheme: null,
  });
  const cleanup = () => {
    rmSync(userDataDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  };
  try {
    // Electron creates its own context outside Playwright's browser fixtures.
    // This covers the chrome, workspace, imported tabs and Presenter windows.
    if (process.platform === "win32") {
      app.context().setDefaultTimeout(realTimeout());
      app.context().setDefaultNavigationTimeout(realTimeout());
    }
    const appHome = await app.evaluate(({ app: a }) => a.getPath("home"));
    expect(realpathSync(appHome)).toBe(homeDir);
    // The OS browser never opens: the walk plays it (session.ts), and every
    // hand-off is recorded so a cell can tell "left the app" from "did nothing".
    await app.evaluate(({ shell }) => {
      const g = globalThis as unknown as { __oaWalkExternal?: string[] };
      g.__oaWalkExternal = [];
      shell.openExternal = async (url: string) => {
        g.__oaWalkExternal?.push(url);
      };
    });
    // The app has no download handler of its own, so Electron would open a
    // native Save dialog. The walk names the file instead, inside the
    // throwaway profile, and records how the download ended.
    await app.evaluate(async ({ app, BrowserWindow, session }, dir) => {
      // Playwright can attach to the main process before Electron has
      // initialized its session store, especially on macOS.
      await app.whenReady();
      const g = globalThis as unknown as {
        __oaWalkDownloads?: Array<Record<string, string>>;
      };
      const seen: Array<Record<string, string>> = [];
      g.__oaWalkDownloads = seen;
      const attached = new WeakSet<object>();
      const attachDownload = (
        targetSession: ReturnType<typeof session.fromPartition>,
      ) => {
        if (!targetSession || attached.has(targetSession)) return;
        attached.add(targetSession);
        targetSession.on(
          "will-download",
          (
            _event: unknown,
            item: {
              setSavePath(path: string): void;
              getFilename(): string;
              getMimeType(): string;
              once(
                event: "done",
                handler: (event: unknown, state: string) => void,
              ): void;
            },
          ) => {
            const path = `${dir}/download-${seen.length}`;
            item.setSavePath(path);
            const entry = {
              filename: item.getFilename(),
              mime: item.getMimeType(),
              state: "progressing",
              path,
            };
            seen.push(entry);
            item.once("done", (_e, state) => {
              entry.state = state;
            });
          },
        );
      };
      // Attach to legacy shared partition, any existing views, and every
      // per-instance isolated partition (`persist:oa-<hash>`) created later.
      attachDownload(session.fromPartition("persist:oa-servers"));
      for (const win of BrowserWindow.getAllWindows()) {
        for (const child of win.contentView.children as Array<{
          webContents?: {
            session?: ReturnType<typeof session.fromPartition>;
          };
        }>) {
          if (child.webContents?.session) {
            attachDownload(child.webContents.session);
          }
        }
      }
      app.on(
        "session-created",
        (created: ReturnType<typeof session.fromPartition>) => {
          attachDownload(created);
        },
      );
    }, userDataDir);
    let chrome: Page | undefined;
    await expect
      .poll(() => {
        chrome = app
          .windows()
          .find((w) => w.url().startsWith("app://desktop/"));
        return Boolean(chrome);
      })
      .toBe(true);
    const page = chrome as Page;
    await page.waitForLoadState("domcontentloaded");
    return {
      app,
      chrome: page,
      externalUrls: () =>
        app.evaluate(
          () => (globalThis as unknown as WalkGlobals).__oaWalkExternal ?? [],
        ),
      downloads: () =>
        app.evaluate(
          () => (globalThis as unknown as WalkGlobals).__oaWalkDownloads ?? [],
        ),
      close: async () => {
        await app.close();
        cleanup();
      },
    };
  } catch (e) {
    await app.close().catch(() => {});
    cleanup();
    throw e;
  }
}

interface DesktopBridge {
  oaDesktop: {
    auth: {
      startSignIn(origin: string): Promise<{ ok: boolean }>;
      status(): Promise<{ signedIn: boolean; instanceOrigin: string }>;
    };
  };
}

/**
 * Signs the app in to the target workspace. On https the real address field
 * and "Continue in browser" button start it; the field refuses plain http, so
 * the loopback server is started through the same bridge call the button makes.
 */
export async function signIn(
  desktop: Desktop,
  target: Target,
  leg: BrowserLeg,
): Promise<{ startedBy: "button" | "bridge" }> {
  const { chrome } = desktop;
  let startedBy: "button" | "bridge";
  let pending: Promise<unknown> = Promise.resolve();
  if (target.kind === "staging") {
    await chrome
      .locator("#oa-workspace-address-input")
      .fill(new URL(target.origin).hostname);
    await chrome.getByRole("button", { name: "Continue in browser" }).click();
    startedBy = "button";
  } else {
    pending = chrome.evaluate(
      (origin) =>
        (window as unknown as DesktopBridge).oaDesktop.auth.startSignIn(origin),
      target.origin,
    );
    startedBy = "bridge";
  }
  let authorizeUrl = "";
  await expect
    .poll(async () => {
      authorizeUrl =
        (await desktop.externalUrls()).find((u) =>
          u.startsWith(`${target.origin}/auth/desktop/authorize`),
        ) ?? "";
      return authorizeUrl;
    })
    .not.toBe("");
  await approveDesktopSignIn(leg, target, authorizeUrl);
  await pending;
  await expect
    .poll(() =>
      chrome.evaluate(() =>
        (window as unknown as DesktopBridge).oaDesktop.auth.status(),
      ),
    )
    .toEqual({ signedIn: true, instanceOrigin: target.origin });
  return { startedBy };
}

/** The Playwright page of the workspace view (a WebContentsView, not a window). */
export async function workspaceView(
  desktop: Desktop,
  target: Target,
): Promise<Page> {
  let view: Page | undefined;
  await expect
    .poll(() => {
      view = desktop.app
        .context()
        .pages()
        .find((w) => w.url().startsWith(`${target.origin}/`));
      return Boolean(view);
    })
    .toBe(true);
  return view as Page;
}

/**
 * Fails unless `view` is the real dashboard, served by the workspace under
 * test: the markers its built index.html carries, a mounted React root, and
 * the title every dashboard route sets. The stand-in pages the other desktop
 * suites load have none of these (see the stand-in test in the spec).
 */
export async function assertRealDashboard(
  view: Page,
  target: Target,
  opts: { timeout?: number } = {},
): Promise<void> {
  expect(new URL(view.url()).origin).toBe(target.origin);
  await expect(
    view.locator(
      'meta[name="apple-mobile-web-app-title"][content="Artifacts"]',
    ),
  ).toHaveCount(1, opts);
  await expect(
    view.locator('link[rel="manifest"][href="/manifest.webmanifest"]'),
  ).toHaveCount(1, opts);
  await expect(view.locator("#root > *").first()).toBeAttached(opts);
  await expect(view).toHaveTitle(/Open Artifacts$/, opts);
}

/** Sizes the window and sets the theme the way the OS setting would. */
export async function applyVariant(
  desktop: Desktop,
  view: Page,
  variant: Variant,
): Promise<void> {
  await desktop.app.evaluate(
    ({ BrowserWindow, nativeTheme }, v) => {
      nativeTheme.themeSource = v.theme;
      BrowserWindow.getAllWindows()[0]?.setContentSize(v.width, v.height);
    },
    { theme: variant.theme, width: variant.width, height: variant.height },
  );
  const dark = variant.theme === "dark";
  const read = (page: Page) =>
    page.evaluate(() => ({
      width: window.innerWidth,
      dark: window.matchMedia("(prefers-color-scheme: dark)").matches,
    }));
  // Both the app's own chrome and the workspace page follow.
  await expect
    .poll(() => read(desktop.chrome))
    .toEqual({ width: variant.width, dark });
  await expect.poll(() => read(view)).toEqual({ width: variant.width, dark });
}

/** The bytes of a finished download. */
export const downloadBytes = (d: Download): Buffer => readFileSync(d.path);

/**
 * Runs `copy` (a click that copies) and waits for `expected` on the system
 * clipboard, then puts back the text that was there before: the walk may run
 * on a machine someone is using.
 */
export async function expectCopied(
  desktop: Desktop,
  copy: () => Promise<void>,
  expected: string,
): Promise<void> {
  const read = () =>
    desktop.app.evaluate(({ clipboard }) => clipboard.readText());
  const before = await read();
  try {
    await copy();
    await expect.poll(read).toBe(expected);
  } finally {
    await desktop.app.evaluate(
      ({ clipboard }, text) => clipboard.writeText(text),
      before,
    );
  }
}
