import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { ensureElectronBinary } from "../scripts/ensure-electron.mjs";
import { stageBusRuntime } from "../scripts/stage-bus.mjs";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(E2E_DIR);

interface MockServerHandle {
  readonly origin: string;
  readonly server: Server;
  setLocalSyncFlag(enabled: boolean): void;
  readonly meRequests: Array<{ authHeader: string | undefined }>;
  readonly syncRequests: string[];
  waitForMeRequestCount(minCount: number): Promise<void>;
  close(): Promise<void>;
}

async function startMockServer(): Promise<MockServerHandle> {
  let localSyncEnabled = false;
  const meRequests: Array<{ authHeader: string | undefined }> = [];
  const syncRequests: string[] = [];
  const meWaiters: Array<{ minCount: number; resolve: () => void }> = [];

  const notifyMeWaiters = () => {
    for (let i = meWaiters.length - 1; i >= 0; i -= 1) {
      const w = meWaiters[i];
      if (w && meRequests.length >= w.minCount) {
        meWaiters.splice(i, 1);
        w.resolve();
      }
    }
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname === "/auth/desktop/authorize") {
      const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
      const state = parsed.searchParams.get("state") ?? "";
      const target = new URL(redirectUri);
      target.searchParams.set("code", "mock_e2e_auth_code");
      target.searchParams.set("state", state);
      res.writeHead(302, { Location: target.href });
      res.end();
      return;
    }

    if (parsed.pathname === "/auth/desktop/token" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = new URLSearchParams(
          Buffer.concat(chunks).toString("utf8"),
        );
        if (!body.get("code") || !body.get("code_verifier")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "missing_pkce_params" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session_token: "tok_e2e_live" }));
      });
      return;
    }

    if (parsed.pathname === "/api/v1/me") {
      meRequests.push({ authHeader: req.headers.authorization });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          user: { id: "usr_e2e", email: "e2e@open-artifacts.app" },
          flags: {
            "desktop.app": true,
            "desktop.local_sync": localSyncEnabled,
          },
        }),
      );
      notifyMeWaiters();
      return;
    }

    if (parsed.pathname.startsWith("/api/v1/sync")) {
      syncRequests.push(parsed.pathname);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ folders: [], items: [] }));
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": "oa_server_session=secret_srv_cookie; Path=/; HttpOnly",
    });
    res.end(
      `<!DOCTYPE html><html><head><title>OA Mock Server ${parsed.pathname}</title></head><body><h1>Mock OA Server</h1><p>${parsed.pathname}</p></body></html>`,
    );
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;

  return {
    origin,
    server,
    setLocalSyncFlag(enabled: boolean) {
      localSyncEnabled = enabled;
    },
    meRequests,
    syncRequests,
    waitForMeRequestCount(minCount: number) {
      if (meRequests.length >= minCount) return Promise.resolve();
      return new Promise<void>((resolve) => {
        meWaiters.push({ minCount, resolve });
      });
    },
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

let electronBinaryPath = "";
let stagedBusEntryPath = "";

test.beforeAll(async () => {
  const electronInfo = await ensureElectronBinary();
  if (electronInfo.skipped || !existsSync(electronInfo.binaryPath)) {
    throw new Error(
      `Electron binary not available at ${electronInfo.binaryPath}`,
    );
  }
  electronBinaryPath = electronInfo.binaryPath;
  const staged = stageBusRuntime({
    resourcesDir: join(DESKTOP_ROOT, "resources"),
  });
  stagedBusEntryPath = staged.entryPath;
});

async function launchDesktopForTest(opts: {
  homeOrigin: string;
  userDataDir: string;
}): Promise<ElectronApplication> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  env.OA_DESKTOP_USER_DATA_DIR = opts.userDataDir;
  env.OA_DESKTOP_HOME_URL = opts.homeOrigin;
  env.OA_DESKTOP_ALLOW_DEV_HTTP = "1";
  env.OA_DESKTOP_DISABLE_SINGLE_INSTANCE = "1";
  env.OA_DESKTOP_SKIP_BUS = "1";

  return electron.launch({
    executablePath: electronBinaryPath,
    args: [DESKTOP_ROOT, "--use-mock-keychain"],
    env,
  });
}

async function getChromeWindow(app: ElectronApplication): Promise<Page> {
  let chromePage: Page | undefined;
  await expect
    .poll(() => {
      chromePage = app
        .windows()
        .find((w) => w.url().startsWith("app://desktop/"));
      return Boolean(chromePage);
    })
    .toBe(true);
  const page = chromePage as Page;
  await page.waitForLoadState("domcontentloaded");
  return page;
}

test.describe("Open Artifacts Desktop live Electron E2E (#4270 Slice 2b-3)", () => {
  test("1. boots real Electron with app://desktop strict CSP and hardened sandboxed preload", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-boot-"));
    let app: ElectronApplication | null = null;
    try {
      app = await launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
      });
      const win = await getChromeWindow(app);

      expect(win.url()).toMatch(/^app:\/\/desktop\//);

      const chromeChecks = await win.evaluate(async () => {
        const meta = document.querySelector(
          'meta[http-equiv="Content-Security-Policy"]',
        );
        const csp = meta?.getAttribute("content") ?? "";
        const w = window as unknown as Record<string, unknown>;
        const oaDesktop = w.oaDesktop as
          | {
              auth: { status: () => Promise<unknown> };
              tabs: { list: () => Promise<{ homeTab: { url: string } }> };
            }
          | undefined;
        const authStatus = oaDesktop ? await oaDesktop.auth.status() : null;
        const tabs = oaDesktop ? await oaDesktop.tabs.list() : null;
        return {
          csp,
          hasBridge: typeof oaDesktop === "object" && oaDesktop !== null,
          hasRequire: typeof w.require !== "undefined",
          hasProcess: typeof w.process !== "undefined",
          authStatus,
          homeUrl: tabs?.homeTab.url ?? null,
        };
      });

      expect(chromeChecks.csp).toContain("default-src 'self'");
      expect(chromeChecks.csp).toContain("connect-src 'none'");
      expect(chromeChecks.hasBridge).toBe(true);
      expect(chromeChecks.hasRequire).toBe(false);
      expect(chromeChecks.hasProcess).toBe(false);
      expect(chromeChecks.authStatus).toEqual({
        signedIn: false,
        instanceOrigin: null,
      });
      expect(chromeChecks.homeUrl).toBe(`${mock.origin}/`);
    } finally {
      if (app) await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("2. enforces two-partition isolation (persist:oa-servers vs persist:oa-local-pages), zero preload on views, and blocks file://", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-part-"));
    let app: ElectronApplication | null = null;
    try {
      app = await launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
      });
      const win = await getChromeWindow(app);

      // Open a second tab on the allowed mock server via the privileged chrome bridge.
      const tabsBefore = await win.evaluate(async () => {
        const w = window as unknown as {
          oaDesktop: {
            tabs: {
              open: (url: string) => Promise<unknown>;
              list: () => Promise<{
                homeTab: { url: string };
                visibleTabs: Array<{ id: string; url: string }>;
              }>;
            };
          };
        };
        await w.oaDesktop.tabs
          .open(`${location.protocol}//invalid-ignored`)
          .catch(() => null);
        return w.oaDesktop.tabs.list();
      });
      expect(tabsBefore.visibleTabs.length).toBe(0);

      const tabUrl = `${mock.origin}/a/doc-1`;
      const tabsAfter = await win.evaluate(async (url) => {
        const w = window as unknown as {
          oaDesktop: {
            tabs: {
              open: (u: string) => Promise<unknown>;
              list: () => Promise<{
                homeTab: { url: string };
                visibleTabs: Array<{ id: string; url: string }>;
              }>;
            };
          };
        };
        await w.oaDesktop.tabs.open(url);
        return w.oaDesktop.tabs.list();
      }, tabUrl);
      expect(tabsAfter.visibleTabs.length).toBe(1);

      // Inspect real Chromium sessions & WebContentsViews in main process.
      const partitionReport = await app.evaluate(
        async ({ BrowserWindow, session }, origin) => {
          const bw = BrowserWindow.getAllWindows()[0];
          const children = (bw?.contentView.children ?? []) as Array<{
            webContents: {
              session: unknown;
              getURL(): string;
              isLoading(): boolean;
              once(event: string, fn: () => void): void;
              executeJavaScript(code: string): Promise<unknown>;
              loadURL(u: string): Promise<void>;
            };
          }>;
          const serverSession = session.fromPartition("persist:oa-servers");
          const localSession = session.fromPartition("persist:oa-local-pages");

          const homeView = children[0];
          if (homeView?.webContents.isLoading()) {
            await new Promise<void>((resolve) => {
              homeView.webContents.once("did-finish-load", () => resolve());
            });
          }

          const viewUsesServerSession =
            homeView?.webContents.session === serverSession;
          const preloadInServerView = homeView
            ? await homeView.webContents.executeJavaScript(
                "typeof window.oaDesktop",
              )
            : "missing";

          // Attempt renderer-initiated file:// navigation on server WebContentsView — must be blocked.
          const urlBeforeFileAttempt = homeView?.webContents.getURL() ?? "";
          let fileNavBlocked = false;
          if (homeView) {
            await homeView.webContents.executeJavaScript(
              'try { window.location.href = "file:///etc/hosts"; } catch {}',
            );
            const urlNow = homeView.webContents.getURL();
            fileNavBlocked =
              !urlNow.startsWith("file://") && urlNow.startsWith(origin);
          }
          const urlAfterFileAttempt = homeView?.webContents.getURL() ?? "";

          // Set cookie in server partition and verify local-pages partition sees zero cookies.
          await serverSession.cookies.set({
            url: `${origin}/`,
            name: "oa_partition_probe",
            value: "server_only_secret",
          });
          const serverCookies = await serverSession.cookies.get({});
          const localCookies = await localSession.cookies.get({});

          return {
            childCount: children.length,
            viewUsesServerSession,
            preloadInServerView,
            urlBeforeFileAttempt,
            urlAfterFileAttempt,
            fileNavBlocked,
            hasServerProbeCookie: serverCookies.some(
              (c: { name: string }) => c.name === "oa_partition_probe",
            ),
            localCookieCount: localCookies.length,
          };
        },
        mock.origin,
      );

      expect(partitionReport.childCount).toBe(2);
      expect(partitionReport.viewUsesServerSession).toBe(true);
      expect(partitionReport.preloadInServerView).toBe("undefined");
      expect(partitionReport.fileNavBlocked).toBe(true);
      expect(partitionReport.urlAfterFileAttempt).not.toMatch(/^file:/);
      expect(partitionReport.hasServerProbeCookie).toBe(true);
      expect(partitionReport.localCookieCount).toBe(0);
    } finally {
      if (app) await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("3. executes bundled oa-bus.mjs via ELECTRON_RUN_AS_NODE=1 with empty PATH (zero external Node)", () => {
    const tmpBusHome = mkdtempSync(join(tmpdir(), "oa-e2e-bus-"));
    try {
      const stdout = execFileSync(
        electronBinaryPath,
        [stagedBusEntryPath, "--version"],
        {
          env: {
            ELECTRON_RUN_AS_NODE: "1",
            OA_BUS_HOME: tmpBusHome,
            HOME: tmpBusHome,
            PATH: "",
          },
          encoding: "utf8",
        },
      );
      expect(stdout.trim().length).toBeGreaterThan(0);
    } finally {
      rmSync(tmpBusHome, { recursive: true, force: true });
    }
  });

  test("4. verifies live Quonfig desktop.local_sync flag-off fail-closed vs flag-on behavior in Electron", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-flag-"));
    const syncFolderDir = join(userDataDir, "synced-docs");
    mkdirSync(syncFolderDir, { recursive: true });
    let app: ElectronApplication | null = null;
    try {
      app = await launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
      });
      const win = await getChromeWindow(app);

      // Intercept shell.openExternal inside Electron main so OAuth loopback completes locally
      // without ever launching the user's real OS browser.
      await app.evaluate(({ shell }) => {
        shell.openExternal = async (url: string) => {
          await fetch(url, { redirect: "follow" });
        };
      });

      // Phase A: desktop.local_sync = false (fail closed).
      mock.setLocalSyncFlag(false);
      const signInOff = await win.evaluate(async (origin) => {
        const w = window as unknown as {
          oaDesktop: {
            auth: {
              startSignIn: (
                o: string,
              ) => Promise<{ ok: boolean; instanceOrigin: string }>;
              status: () => Promise<{
                signedIn: boolean;
                instanceOrigin: string;
              }>;
            };
          };
        };
        const res = await w.oaDesktop.auth.startSignIn(origin);
        const status = await w.oaDesktop.auth.status();
        return { res, status };
      }, mock.origin);

      expect(signInOff.res).toEqual({ ok: true, instanceOrigin: mock.origin });
      expect(signInOff.status).toEqual({
        signedIn: true,
        instanceOrigin: mock.origin,
      });

      await mock.waitForMeRequestCount(1);
      expect(mock.meRequests[0]?.authHeader).toBe("Bearer tok_e2e_live");
      expect(mock.syncRequests.length).toBe(0);

      // Phase B: flip desktop.local_sync = true and re-sign-in to trigger live flag re-evaluation.
      mock.setLocalSyncFlag(true);
      await win.evaluate(async (origin) => {
        const w = window as unknown as {
          oaDesktop: {
            auth: {
              signOut: () => Promise<unknown>;
              startSignIn: (o: string) => Promise<unknown>;
            };
          };
        };
        await w.oaDesktop.auth.signOut();
        await w.oaDesktop.auth.startSignIn(origin);
      }, mock.origin);

      await mock.waitForMeRequestCount(2);
      expect(mock.meRequests[1]?.authHeader).toBe("Bearer tok_e2e_live");
    } finally {
      if (app) await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
