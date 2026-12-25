import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  originTokenKey,
  partitionForInstanceOrigin,
  type WorkspaceBridge,
} from "@oa/desktop-core";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { ensureElectronBinary } from "../scripts/ensure-electron.mjs";
import type { TabBarSnapshot } from "../src/main/tab-manager.ts";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(E2E_DIR);

interface MultiInstanceMockServer {
  readonly origin: string;
  readonly host: string;
  readonly cookieValue: string;
  readonly sessionToken: string;
  readonly tokenId: string;
  readonly revoked: string[];
  readonly logoutRequests: Array<{
    cookie: string | undefined;
    xOaRequest: string | undefined;
    origin: string | undefined;
  }>;
  close(): Promise<void>;
}

async function startInstanceMockServer(opts: {
  name: string;
  cookieValue: string;
  sessionToken: string;
  tokenId: string;
  agents: Array<{ state: string; name?: string }>;
  localSyncEnabled?: boolean;
}): Promise<MultiInstanceMockServer> {
  const revoked: string[] = [];
  const logoutRequests: MultiInstanceMockServer["logoutRequests"] = [];

  const server: Server = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");

      if (parsed.pathname === "/auth/desktop/authorize") {
        const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
        const state = parsed.searchParams.get("state") ?? "";
        const target = new URL(redirectUri);
        target.searchParams.set("code", `code_${opts.name}`);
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
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Set-Cookie": `oa_session=${opts.cookieValue}; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600`,
          });
          res.end(
            JSON.stringify({
              session_token: opts.sessionToken,
              token_id: opts.tokenId,
            }),
          );
        });
        return;
      }

      if (
        req.method === "DELETE" &&
        parsed.pathname.startsWith("/api/v1/tokens/") &&
        req.headers.authorization === `Bearer ${opts.sessionToken}`
      ) {
        revoked.push(parsed.pathname);
        res.writeHead(204);
        res.end();
        return;
      }

      if (parsed.pathname === "/auth/logout" && req.method === "POST") {
        logoutRequests.push({
          cookie: req.headers.cookie,
          xOaRequest:
            typeof req.headers["x-oa-request"] === "string"
              ? req.headers["x-oa-request"]
              : undefined,
          origin: req.headers.origin,
        });
        res.writeHead(204, { "Cache-Control": "no-store" });
        res.end();
        return;
      }

      if (parsed.pathname === "/api/v1/bus/agents") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ live: true, agents: opts.agents }));
        return;
      }

      if (parsed.pathname === "/api/v1/desktop/feed") {
        if (req.headers.authorization !== `Bearer ${opts.sessionToken}`) {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            items: [],
            counts: { asks: 0 },
            cursor: "next",
          }),
        );
        return;
      }

      if (parsed.pathname === "/api/v1/me") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            user: { id: `usr_${opts.name}`, email: `${opts.name}@example.com` },
            flags: {
              "desktop.app": true,
              "desktop.local_sync": opts.localSyncEnabled === true,
            },
          }),
        );
        return;
      }

      if (parsed.pathname === "/api/v1/folders" && req.method === "POST") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: `fld_${opts.name}_1`, name: "Synced" }));
        return;
      }

      if (parsed.pathname === "/api/v1/artifacts" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ items: [], nextCursor: null }));
        return;
      }

      const pageSlug =
        parsed.pathname === "/"
          ? "Home"
          : parsed.pathname.replace(/^\/a\//, "").replace(/^\//, "");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!DOCTYPE html><html><head><title>${opts.name}: ${pageSlug}</title></head><body><h1 data-instance="${opts.name}">${opts.name}</h1><p>${parsed.pathname}</p></body></html>`,
      );
    },
  );

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;

  return {
    origin,
    host: `127.0.0.1:${addr.port}`,
    cookieValue: opts.cookieValue,
    sessionToken: opts.sessionToken,
    tokenId: opts.tokenId,
    revoked,
    logoutRequests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

let electronBinaryPath = "";

test.beforeAll(async () => {
  const electronInfo = await ensureElectronBinary();
  if (electronInfo.skipped || !existsSync(electronInfo.binaryPath)) {
    throw new Error(
      `Electron binary not available at ${electronInfo.binaryPath}`,
    );
  }
  electronBinaryPath = electronInfo.binaryPath;
});

async function launchDesktop(opts: {
  homeOrigin: string;
  userDataDir: string;
  homeDir?: string;
}): Promise<ElectronApplication> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  const bin = join(opts.userDataDir, "test-bin");
  mkdirSync(bin, { recursive: true });
  const node = join(bin, process.platform === "win32" ? "node.exe" : "node");
  if (!existsSync(node)) {
    if (process.platform === "win32") copyFileSync(process.execPath, node);
    else symlinkSync(process.execPath, node);
  }
  const homeDir = opts.homeDir ?? join(opts.userDataDir, "home");
  mkdirSync(homeDir, { recursive: true });
  env.PATH = [
    bin,
    ...(process.platform === "win32"
      ? [join(env.SystemRoot ?? "C:\\Windows", "System32")]
      : ["/usr/bin", "/bin"]),
  ].join(delimiter);
  env.OA_DESKTOP_HEADLESS = "1";
  env.OA_DESKTOP_USER_DATA_DIR = opts.userDataDir;
  env.OA_DESKTOP_HOME_URL = opts.homeOrigin;
  env.OA_DESKTOP_ALLOW_DEV_HTTP = "1";
  env.OA_DESKTOP_DISABLE_SINGLE_INSTANCE = "1";
  env.OA_DESKTOP_SKIP_BUS = "1";
  env.OA_DESKTOP_HOME_DIR = homeDir;
  env.OA_DESKTOP_APPLICATIONS_DIR = join(opts.userDataDir, "Applications");
  mkdirSync(env.OA_DESKTOP_APPLICATIONS_DIR, { recursive: true });
  env.OA_BUS_HOME = join(homeDir, ".oa-bus");
  env.XDG_CONFIG_HOME = join(homeDir, ".config");
  env.XDG_DATA_HOME = join(homeDir, ".local", "share");
  env.HOME = homeDir;
  env.CFFIXED_USER_HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.APPDATA = join(homeDir, "AppData", "Roaming");
  env.LOCALAPPDATA = join(homeDir, "AppData", "Local");

  return electron.launch({
    executablePath: electronBinaryPath,
    args: [
      DESKTOP_ROOT,
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
    ],
    env,
    timeout: 20_000,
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

async function interceptExternalOAuth(app: ElectronApplication) {
  await app.evaluate(({ shell }) => {
    const external: string[] = [];
    (globalThis as { nonAuthExternalUrls?: string[] }).nonAuthExternalUrls =
      external;
    shell.openExternal = async (url: string) => {
      if (url.includes("/auth/desktop/authorize")) {
        await fetch(url, { redirect: "follow" });
        return;
      }
      external.push(url);
    };
  });
}

async function signInViaBridge(
  app: ElectronApplication,
  chrome: Page,
  origin: string,
) {
  await interceptExternalOAuth(app);
  await chrome.evaluate(async (url) => {
    await window.oaDesktop?.auth.startSignIn(url);
  }, origin);
  await expect(chrome.locator(".oa-tab-home").first()).toBeVisible();
}

function partitionFor(origin: string): string {
  return partitionForInstanceOrigin(origin, { allowDevHttp: true });
}

function tokenFilePath(userDataDir: string, instanceId: string): string {
  const key = originTokenKey(instanceId).replace(/[^A-Za-z0-9_-]/g, "_");
  return join(userDataDir, "tokens", `${key}.bin`);
}

async function visibleWorkspaceUrls(
  app: ElectronApplication,
): Promise<string[]> {
  return app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(
      (w: { webContents: { getURL(): string } }) =>
        w.webContents.getURL().startsWith("app://desktop/"),
    );
    if (!win) return [];
    return win.contentView.children.flatMap((view: unknown) => {
      const child = view as {
        getVisible(): boolean;
        webContents: { getURL(): string };
      };
      return child.getVisible() ? [child.webContents.getURL()] : [];
    });
  });
}

async function findWorkspacePage(
  app: ElectronApplication,
  expectedUrl: string,
): Promise<Page> {
  let found: Page | undefined;
  await expect
    .poll(() => {
      found = app
        .context()
        .pages()
        .find((p) => !p.isClosed() && p.url() === expectedUrl);
      return Boolean(found);
    })
    .toBe(true);
  const page = found as Page;
  await page.waitForFunction(
    () =>
      (window as unknown as { oaDesktop?: WorkspaceBridge }).oaDesktop
        ?.isDesktop === true,
  );
  return page;
}

async function deliverDeepLink(
  app: ElectronApplication,
  event: "open-url" | "second-instance",
  targetUrl: string,
) {
  const link = `open-artifacts://open?url=${encodeURIComponent(targetUrl)}`;
  await app.evaluate(
    ({ app }, { event, link }) => {
      if (event === "open-url") app.emit(event, {}, link);
      else app.emit(event, {}, ["OpenArtifacts", link], "", {});
    },
    { event, link },
  );
}

async function captureLinkNotice(app: ElectronApplication) {
  await app.evaluate(({ dialog }) => {
    const state = globalThis as { linkNotice?: string };
    state.linkNotice = "";
    dialog.showMessageBox = async (...args: unknown[]) => {
      const { detail, message } = args.at(-1) as {
        detail: string;
        message: string;
      };
      state.linkNotice = detail || message;
      return { response: 0, checkboxChecked: false };
    };
  });
}

function readLinkNotice(app: ElectronApplication) {
  return app.evaluate(
    () => (globalThis as { linkNotice?: string }).linkNotice ?? "",
  );
}

async function getPartitionCookies(
  app: ElectronApplication,
  partition: string,
): Promise<Array<{ name: string; value: string }>> {
  return app.evaluate(
    ({ session }, part) => session.fromPartition(part).cookies.get({}),
    partition,
  );
}

async function writeTenantStorage(
  page: Page,
  marker: string,
  dbValue: string,
): Promise<void> {
  await page.evaluate(
    async ({ marker, dbValue }) => {
      localStorage.setItem("oa_tenant_marker", marker);
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("oa-yjs-cache", 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains("drafts")) {
            req.result.createObjectStore("drafts");
          }
        };
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("drafts", "readwrite");
          tx.objectStore("drafts").put(dbValue, "draft-1");
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        };
      });
    },
    { marker, dbValue },
  );
}

async function readTenantStorage(
  page: Page,
): Promise<{ localMarker: string | null; idbDraft: string | null }> {
  return page.evaluate(async () => {
    const localMarker = localStorage.getItem("oa_tenant_marker");
    const idbDraft = await new Promise<string | null>((resolve, reject) => {
      const req = indexedDB.open("oa-yjs-cache", 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("drafts")) {
          req.result.createObjectStore("drafts");
        }
      };
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("drafts", "readonly");
        const getReq = tx.objectStore("drafts").get("draft-1");
        getReq.onsuccess = () => {
          const val = typeof getReq.result === "string" ? getReq.result : null;
          db.close();
          resolve(val);
        };
        getReq.onerror = () => {
          db.close();
          reject(getReq.error);
        };
      };
    });
    return { localMarker, idbDraft };
  });
}

test.describe("Open Artifacts Desktop multi-instance E2E (#4283)", () => {
  test("adds a second instance with isolated persist:oa-<id> partitions, switches active instances with isolated tabs/theme/badges, routes deep links, and removes secondary cleanly", async () => {
    const primary = await startInstanceMockServer({
      name: "Primary",
      cookieValue: "session_primary_cookie",
      sessionToken: "tok_primary_live",
      tokenId: "A".repeat(16),
      agents: [
        { state: "live", name: "Alpha" },
        { state: "live", name: "Beta" },
      ],
      localSyncEnabled: false,
    });
    const secondary = await startInstanceMockServer({
      name: "Secondary",
      cookieValue: "session_secondary_cookie",
      sessionToken: "tok_secondary_live",
      tokenId: "B".repeat(16),
      agents: [{ state: "live", name: "Gamma" }],
      localSyncEnabled: false,
    });
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-multi-inst-"));
    const primaryFolderDir = join(userDataDir, "primary-docs");
    const secondaryFolderDir = join(userDataDir, "secondary-docs");
    mkdirSync(primaryFolderDir, { recursive: true });
    mkdirSync(secondaryFolderDir, { recursive: true });
    writeFileSync(join(primaryFolderDir, "keep-me.md"), "# Primary local\n");
    writeFileSync(
      join(secondaryFolderDir, "untouched.md"),
      "# Secondary local\n",
    );

    const partitionA = partitionFor(primary.origin);
    const partitionB = partitionFor(secondary.origin);
    expect(partitionA).toMatch(/^persist:oa-[0-9a-f]{24}$/);
    expect(partitionB).toMatch(/^persist:oa-[0-9a-f]{24}$/);
    expect(partitionA).not.toBe(partitionB);

    let app = await launchDesktop({
      homeOrigin: primary.origin,
      userDataDir,
    });

    try {
      const chrome = await getChromeWindow(app);

      // 1. Sign into primary instance and plant tenant-specific cookies, storage, and open tab.
      await signInViaBridge(app, chrome, primary.origin);
      const primaryHome = await findWorkspacePage(app, `${primary.origin}/`);
      await writeTenantStorage(
        primaryHome,
        "primary-only",
        "primary-yjs-draft",
      );

      // Open an artifact tab on primary so we can verify per-instance tab isolation.
      const primaryDocUrl = `${primary.origin}/a/alpha-doc`;
      await chrome.evaluate(
        (url) => window.oaDesktop?.tabs.open(url),
        primaryDocUrl,
      );
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([primaryDocUrl]);
      await expect(chrome.locator(".oa-tab-lbl")).toHaveText([
        "Primary: alpha-doc",
      ]);

      // Verify primary's live agent count hydrated cleanly.
      await expect
        .poll(() =>
          chrome.evaluate(async () => {
            const st = (await window.oaDesktop?.app.status()) as {
              liveAgentCount?: number;
            };
            return st?.liveAgentCount;
          }),
        )
        .toBe(2);

      // 2. Add secondary instance via real Titlebar switcher -> Add instance dialog.
      const switchTrigger = chrome.locator("#oa-instance-switch");
      await expect(switchTrigger).toBeVisible();
      await expect(switchTrigger).toHaveAttribute("title", primary.host);
      await switchTrigger.click();
      await expect(
        chrome.getByRole("dialog", { name: "Switch instance" }),
      ).toBeVisible();
      await chrome.getByRole("button", { name: "Add instance" }).click();

      const addDialog = chrome.getByRole("dialog", { name: "Add instance" });
      await expect(addDialog).toBeVisible();
      await addDialog.getByLabel("Instance address").fill(secondary.origin);
      await addDialog.getByRole("button", { name: "Continue" }).click();

      // Secondary becomes active after OAuth finishes, without disturbing primary!
      await expect(switchTrigger).toHaveAttribute("title", secondary.host);
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([`${secondary.origin}/`]);

      // Verify zero revocation / logout on primary!
      expect(primary.revoked).toEqual([]);
      expect(primary.logoutRequests).toEqual([]);

      // Verify strict cookie & partition isolation across persist:oa-<hashA> and persist:oa-<hashB>.
      const cookiesA = await getPartitionCookies(app, partitionA);
      const cookiesB = await getPartitionCookies(app, partitionB);
      expect(
        cookiesA.map((c) => ({ name: c.name, value: c.value })),
      ).toContainEqual({ name: "oa_session", value: primary.cookieValue });
      expect(cookiesA.some((c) => c.value === secondary.cookieValue)).toBe(
        false,
      );
      expect(
        cookiesB.map((c) => ({ name: c.name, value: c.value })),
      ).toContainEqual({ name: "oa_session", value: secondary.cookieValue });
      expect(cookiesB.some((c) => c.value === primary.cookieValue)).toBe(false);

      // Verify secondary view has zero access to primary's localStorage / IndexedDB, then write its own.
      const secondaryHome = await findWorkspacePage(
        app,
        `${secondary.origin}/`,
      );
      expect(await readTenantStorage(secondaryHome)).toEqual({
        localMarker: null,
        idbDraft: null,
      });
      await writeTenantStorage(
        secondaryHome,
        "secondary-only",
        "secondary-yjs-draft",
      );

      // Verify both scoped keychain token files exist on disk.
      const instanceList = (await chrome.evaluate(() =>
        window.oaDesktop?.instances?.list(),
      )) as {
        activeInstanceId: string;
        instances: Array<{
          instanceId: string;
          origin: string;
          host: string;
          status: string;
        }>;
      };
      const primaryInst = instanceList.instances.find(
        (i) => i.origin === primary.origin,
      );
      const secondaryInst = instanceList.instances.find(
        (i) => i.origin === secondary.origin,
      );
      if (!primaryInst || !secondaryInst) {
        throw new Error("Expected both primary and secondary in registry");
      }
      expect(primaryInst.status).toBe("connected");
      expect(secondaryInst.status).toBe("connected");
      expect(instanceList.activeInstanceId).toBe(secondaryInst.instanceId);
      expect(
        existsSync(tokenFilePath(userDataDir, primaryInst.instanceId)),
      ).toBe(true);
      expect(
        existsSync(tokenFilePath(userDataDir, secondaryInst.instanceId)),
      ).toBe(true);

      // 3. Open a secondary-only tab, test theme sync + badge/live-agent sync across switches.
      const secondaryDocUrl = `${secondary.origin}/a/beta-doc`;
      await chrome.evaluate(
        (url) => window.oaDesktop?.tabs.open(url),
        secondaryDocUrl,
      );
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([secondaryDocUrl]);
      await expect(chrome.locator(".oa-tab-lbl")).toHaveText([
        "Secondary: beta-doc",
      ]);

      // Live agent count synced to secondary (1 live agent).
      await expect
        .poll(() =>
          chrome.evaluate(async () => {
            const st = (await window.oaDesktop?.app.status()) as {
              liveAgentCount?: number;
            };
            return st?.liveAgentCount;
          }),
        )
        .toBe(1);
      await expect
        .poll(() =>
          secondaryHome.evaluate(async () => {
            const state = await (
              window as unknown as { oaDesktop: WorkspaceBridge }
            ).oaDesktop.getDesktopSidebarState();
            return state.liveAgentCount;
          }),
        )
        .toBe(1);

      // Sync theme to dark from secondary workspace -> Chrome and newly switched primary view must stay in sync.
      await secondaryHome.evaluate(() =>
        (
          window as unknown as { oaDesktop: WorkspaceBridge }
        ).oaDesktop.reportThemePreference?.("dark"),
      );
      await expect(chrome.locator("html")).toHaveAttribute(
        "data-theme",
        "dark",
      );

      // Bind & pause a synced folder strictly on primary to verify per-instance titlebar sync badge!
      await app.evaluate(({ dialog }, pickedPath) => {
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [pickedPath],
        });
      }, primaryFolderDir);
      const addedPrimaryFolder = (await chrome.evaluate(
        (instId) => window.oaDesktop?.instances?.pickAndAddFolder(instId),
        primaryInst.instanceId,
      )) as { ok: boolean; folder?: { folderId: string } };
      expect(addedPrimaryFolder.ok).toBe(true);
      const primaryFolderId = addedPrimaryFolder.folder?.folderId;
      if (!primaryFolderId) throw new Error("Expected primary folderId");
      await chrome.evaluate(
        ({ instId, fid }) =>
          window.oaDesktop?.instances?.pauseFolder(instId, fid),
        { instId: primaryInst.instanceId, fid: primaryFolderId },
      );

      // Secondary has 0 paused folders -> no paused badge while secondary is active.
      await expect(
        chrome.locator(".oa-titlebar .oa-pill", { hasText: "paused" }),
      ).toHaveCount(0);

      // Switch to primary via Titlebar switcher popover.
      await switchTrigger.click();
      const switcherPop = chrome.getByRole("dialog", {
        name: "Switch instance",
      });
      await expect(switcherPop).toBeVisible();
      await expect(
        switcherPop.locator(
          `[data-instance-host="${secondary.host}"] .oa-inst-pick`,
        ),
      ).toHaveAttribute("aria-current", "true");
      await switcherPop
        .locator(`[data-instance-host="${primary.host}"] .oa-inst-pick`)
        .click();

      // Verify titlebar switcher state, isolated restored tabs, active workspace view, theme sync, and badges!
      await expect(switchTrigger).toHaveAttribute("title", primary.host);
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([primaryDocUrl]);
      await expect(chrome.locator(".oa-tab-lbl")).toHaveText([
        "Primary: alpha-doc",
      ]);

      // Primary's paused folder badge + 2 live agents are now reflected in Chrome.
      await expect(
        chrome.locator(".oa-titlebar .oa-pill", { hasText: "1 paused" }),
      ).toBeVisible();
      await expect
        .poll(() =>
          chrome.evaluate(async () => {
            const st = (await window.oaDesktop?.app.status()) as {
              liveAgentCount?: number;
            };
            return st?.liveAgentCount;
          }),
        )
        .toBe(2);

      // Primary's freshly mounted view kept its isolated tenant storage AND received the synced dark theme!
      const restoredPrimaryDoc = await findWorkspacePage(app, primaryDocUrl);
      expect(await readTenantStorage(restoredPrimaryDoc)).toEqual({
        localMarker: "primary-only",
        idbDraft: "primary-yjs-draft",
      });
      expect(
        await restoredPrimaryDoc.evaluate(
          () =>
            (window as unknown as { oaDesktop: WorkspaceBridge }).oaDesktop
              .themePreference,
        ),
      ).toBe("dark");
      await expect(chrome.locator("html")).toHaveAttribute(
        "data-theme",
        "dark",
      );

      // Flip theme back to light from primary and confirm secondary inherits it on switch.
      await restoredPrimaryDoc.evaluate(() =>
        (
          window as unknown as { oaDesktop: WorkspaceBridge }
        ).oaDesktop.reportThemePreference?.("light"),
      );
      await expect(chrome.locator("html")).toHaveAttribute(
        "data-theme",
        "light",
      );

      // 4. Open secondary in a dedicated window via switcher without disturbing primary's active state/tabs!
      await switchTrigger.click();
      await chrome
        .getByRole("button", {
          name: `Open ${secondary.host} in new window`,
        })
        .click();
      await expect
        .poll(() =>
          app.evaluate(
            ({ BrowserWindow }, secOrigin) =>
              BrowserWindow.getAllWindows().some(
                (w: { webContents: { getURL(): string } }) =>
                  w.webContents.getURL().startsWith(secOrigin),
              ),
            secondary.origin,
          ),
        )
        .toBe(true);
      // Primary stays active in main window!
      await expect(switchTrigger).toHaveAttribute("title", primary.host);
      expect(await visibleWorkspaceUrls(app)).toEqual([primaryDocUrl]);

      // 5. Deep-link routing (`open-artifacts://open?url=...`):
      //    - Matching configured connected secondary switches cleanly & opens target tab.
      //    - Re-delivering reuses the exact tab (no duplicate).
      //    - Delivering primary URL switches back to primary and reuses saved alpha-doc tab.
      //    - Unknown origin & unsafe links are rejected safely with link notice.
      await captureLinkNotice(app);
      const deepLinkSecondaryUrl = `${secondary.origin}/a/deep-linked-doc`;
      await deliverDeepLink(app, "open-url", deepLinkSecondaryUrl);

      await expect(switchTrigger).toHaveAttribute("title", secondary.host);
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([deepLinkSecondaryUrl]);
      expect(await readLinkNotice(app)).toBe("");

      // Secondary's newly mounted view inherited light theme AND kept its own saved beta-doc tab alongside deep-linked-doc.
      const deepLinkedPage = await findWorkspacePage(app, deepLinkSecondaryUrl);
      expect(
        await deepLinkedPage.evaluate(
          () =>
            (window as unknown as { oaDesktop: WorkspaceBridge }).oaDesktop
              .themePreference,
        ),
      ).toBe("light");
      expect(await readTenantStorage(deepLinkedPage)).toEqual({
        localMarker: "secondary-only",
        idbDraft: "secondary-yjs-draft",
      });
      await expect(chrome.locator(".oa-tab-lbl")).toHaveText([
        "Secondary: beta-doc",
        "Secondary: deep-linked-doc",
      ]);

      // Delivering the same deep link reuses the exact tab rather than opening a duplicate.
      await deliverDeepLink(app, "second-instance", deepLinkSecondaryUrl);
      await expect
        .poll(() =>
          chrome.evaluate(async () => {
            const snap =
              (await window.oaDesktop?.tabs.list()) as TabBarSnapshot;
            return snap.visibleTabs.map((t) => t.url);
          }),
        )
        .toEqual([secondaryDocUrl, deepLinkSecondaryUrl]);

      // Delivering a primary deep link via second-instance routes back to primary and reuses alpha-doc.
      await deliverDeepLink(app, "second-instance", primaryDocUrl);
      await expect(switchTrigger).toHaveAttribute("title", primary.host);
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([primaryDocUrl]);
      expect(await readLinkNotice(app)).toBe("");
      await expect(chrome.locator(".oa-tab-lbl")).toHaveText([
        "Primary: alpha-doc",
      ]);

      // Unknown origin & unsafe deep links are rejected cleanly without switching or opening external URLs.
      for (const badUrl of [
        "https://untrusted.example.com/a/secret",
        "http://127.0.0.1:1/a/unknown-port",
        "javascript:alert(1)",
        `${primary.origin}/a/%2e%2e/api/me`,
      ]) {
        await captureLinkNotice(app);
        await deliverDeepLink(app, "open-url", badUrl);
        const expectedNotice =
          badUrl.startsWith("https:") || badUrl.startsWith("http://127.0.0.1:1")
            ? "another workspace"
            : "a workspace page";
        await expect.poll(() => readLinkNotice(app)).toContain(expectedNotice);
        await expect(switchTrigger).toHaveAttribute("title", primary.host);
        expect(await visibleWorkspaceUrls(app)).toEqual([primaryDocUrl]);
      }
      expect(
        await app.evaluate(
          () =>
            (globalThis as { nonAuthExternalUrls?: string[] })
              .nonAuthExternalUrls ?? [],
        ),
      ).toEqual([]);

      // Attach a synced folder binding to secondary so we also verify removal unlinks it without deleting disk files.
      await app.evaluate(({ dialog }, pickedPath) => {
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [pickedPath],
        });
      }, secondaryFolderDir);
      const addedSecondaryFolder = (await chrome.evaluate(
        (instId) => window.oaDesktop?.instances?.pickAndAddFolder(instId),
        secondaryInst.instanceId,
      )) as { ok: boolean };
      expect(addedSecondaryFolder.ok).toBe(true);

      // 6. Switch to secondary, then remove secondary via Settings -> Instances -> Manage -> Remove... -> Remove instance.
      //    Verify ONLY secondary's partition, cookies, storage, windows, token, and registry entry are wiped,
      //    while primary stays signed in with all cookies, storage, token, and tabs intact!
      await switchTrigger.click();
      await chrome
        .getByRole("dialog", { name: "Switch instance" })
        .locator(`[data-instance-host="${secondary.host}"] .oa-inst-pick`)
        .click();
      await expect(switchTrigger).toHaveAttribute("title", secondary.host);
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([deepLinkSecondaryUrl]);

      await switchTrigger.click();
      await chrome.getByRole("button", { name: "Manage instances" }).click();
      const secondaryRow = chrome
        .locator(".oa-inst-row")
        .filter({ hasText: secondary.host });
      await expect(secondaryRow).toBeVisible();
      await secondaryRow.getByRole("button", { name: "Manage" }).click();

      const manageDialog = chrome.getByRole("dialog", {
        name: secondary.host,
      });
      await expect(manageDialog).toBeVisible();
      await manageDialog.getByRole("button", { name: "Remove…" }).click();

      const removeDialog = chrome.getByRole("dialog", {
        name: `Remove ${secondary.host}?`,
      });
      await expect(removeDialog).toBeVisible();
      await removeDialog
        .getByRole("button", { name: "Remove instance" })
        .click();

      // Secondary disappears from UI & active instance automatically falls back to primary.
      await expect(removeDialog).toHaveCount(0);
      await expect(switchTrigger).toHaveAttribute("title", primary.host);
      await expect(
        chrome.locator(".oa-inst-row").filter({ hasText: secondary.host }),
      ).toHaveCount(0);
      await expect(
        chrome.locator(".oa-inst-row").filter({ hasText: primary.host }),
      ).toBeVisible();

      // Secondary's dedicated BrowserWindow was closed on removal.
      await expect
        .poll(() =>
          app.evaluate(
            ({ BrowserWindow }, secOrigin) =>
              BrowserWindow.getAllWindows().some(
                (w: { webContents: { getURL(): string } }) =>
                  w.webContents.getURL().startsWith(secOrigin),
              ),
            secondary.origin,
          ),
        )
        .toBe(false);

      // Secondary's remote session was logged out & revoked; primary was NEVER touched!
      expect(secondary.logoutRequests.length).toBeGreaterThanOrEqual(1);
      expect(secondary.revoked).toContain(
        `/api/v1/tokens/${secondary.tokenId}`,
      );
      expect(primary.logoutRequests).toEqual([]);
      expect(primary.revoked).toEqual([]);

      // Secondary's partition cookies and token file are completely wiped.
      expect(await getPartitionCookies(app, partitionB)).toEqual([]);
      expect(
        existsSync(tokenFilePath(userDataDir, secondaryInst.instanceId)),
      ).toBe(false);

      // Secondary's local files on disk stayed intact!
      expect(existsSync(join(secondaryFolderDir, "untouched.md"))).toBe(true);

      // Verify secondary's localStorage and IndexedDB in partitionB are also completely wiped!
      const wipedSecondaryStorage = await app.evaluate(
        async ({ BrowserWindow }, { url, partition }) => {
          const probe = new BrowserWindow({
            show: false,
            webPreferences: {
              partition,
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
              offscreen: true,
            },
          });
          try {
            await probe.loadURL(url);
            return await probe.webContents.executeJavaScript(`(async () => {
              const localMarker = localStorage.getItem("oa_tenant_marker");
              const idbDraft = await new Promise((resolve, reject) => {
                const req = indexedDB.open("oa-yjs-cache", 1);
                req.onupgradeneeded = () => {
                  if (!req.result.objectStoreNames.contains("drafts")) {
                    req.result.createObjectStore("drafts");
                  }
                };
                req.onerror = () => reject(req.error);
                req.onsuccess = () => {
                  const db = req.result;
                  const tx = db.transaction("drafts", "readonly");
                  const getReq = tx.objectStore("drafts").get("draft-1");
                  getReq.onsuccess = () => {
                    const val = typeof getReq.result === "string" ? getReq.result : null;
                    db.close();
                    resolve(val);
                  };
                  getReq.onerror = () => {
                    db.close();
                    reject(getReq.error);
                  };
                };
              });
              return { localMarker, idbDraft };
            })()`);
          } finally {
            probe.destroy();
          }
        },
        { url: `${secondary.origin}/`, partition: partitionB },
      );
      expect(wipedSecondaryStorage).toEqual({
        localMarker: null,
        idbDraft: null,
      });

      // Primary's cookies, token file, localStorage, IndexedDB, and tabs remain 100% intact!
      const remainingCookiesA = await getPartitionCookies(app, partitionA);
      expect(
        remainingCookiesA.map((c) => ({ name: c.name, value: c.value })),
      ).toContainEqual({ name: "oa_session", value: primary.cookieValue });
      expect(
        existsSync(tokenFilePath(userDataDir, primaryInst.instanceId)),
      ).toBe(true);

      // Return to workspace and confirm primary's view and storage are live and intact.
      await chrome.locator(".oa-tab-home").first().click();
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([`${primary.origin}/`]);
      const primaryAfterRemove = await findWorkspacePage(
        app,
        `${primary.origin}/`,
      );
      expect(await readTenantStorage(primaryAfterRemove)).toEqual({
        localMarker: "primary-only",
        idbDraft: "primary-yjs-draft",
      });
      await expect(chrome.locator(".oa-tab-lbl")).toHaveText([
        "Primary: alpha-doc",
      ]);

      // Verify instances.json on disk only contains primary.
      const savedRegistry = JSON.parse(
        readFileSync(join(userDataDir, "instances.json"), "utf8"),
      ) as {
        activeInstanceId: string;
        instances: Array<{ instanceId: string; origin: string }>;
      };
      expect(savedRegistry.activeInstanceId).toBe(primaryInst.instanceId);
      expect(savedRegistry.instances.map((i) => i.origin)).toEqual([
        primary.origin,
      ]);

      // Deep-link targeting the removed secondary origin must now be rejected safely!
      await captureLinkNotice(app);
      await deliverDeepLink(app, "open-url", `${secondary.origin}/a/removed`);
      await expect
        .poll(() => readLinkNotice(app))
        .toContain("another workspace");
      await expect(switchTrigger).toHaveAttribute("title", primary.host);

      // 7. Cold restart Electron with the same userDataDir: primary restores signed in automatically, secondary stays gone!
      await app.evaluate(
        ({ session }, part) => session.fromPartition(part).cookies.flushStore(),
        partitionA,
      );
      await app.close();

      app = await launchDesktop({
        homeOrigin: primary.origin,
        userDataDir,
      });
      const restartedChrome = await getChromeWindow(app);
      await expect(
        restartedChrome.locator("#oa-instance-switch"),
      ).toBeVisible();
      await expect(
        restartedChrome.locator("#oa-instance-switch"),
      ).toHaveAttribute("title", primary.host);
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([`${primary.origin}/`]);
      const restartedPrimary = await findWorkspacePage(
        app,
        `${primary.origin}/`,
      );
      expect(await readTenantStorage(restartedPrimary)).toEqual({
        localMarker: "primary-only",
        idbDraft: "primary-yjs-draft",
      });
      const restartedList = (await restartedChrome.evaluate(() =>
        window.oaDesktop?.instances?.list(),
      )) as { instances: Array<{ origin: string }> };
      expect(restartedList.instances.map((i) => i.origin)).toEqual([
        primary.origin,
      ]);
    } finally {
      await app.close().catch(() => {});
      await primary.close();
      await secondary.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("rejects duplicate instance additions, isolates secondary sign-out & paused deep links, reconnects cleanly, and returns to Sign In when the last instance is removed", async () => {
    const primary = await startInstanceMockServer({
      name: "Primary",
      cookieValue: "session_primary_2",
      sessionToken: "tok_primary_2",
      tokenId: "C".repeat(16),
      agents: [{ state: "live", name: "One" }],
    });
    const secondary = await startInstanceMockServer({
      name: "Secondary",
      cookieValue: "session_secondary_2",
      sessionToken: "tok_secondary_2",
      tokenId: "D".repeat(16),
      agents: [{ state: "live", name: "Two" }],
    });
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-multi-signout-"));
    const partitionA = partitionFor(primary.origin);
    const partitionB = partitionFor(secondary.origin);
    const app = await launchDesktop({
      homeOrigin: primary.origin,
      userDataDir,
    });

    try {
      const chrome = await getChromeWindow(app);
      await signInViaBridge(app, chrome, primary.origin);

      // Add secondary through the switcher UI.
      const switchTrigger = chrome.locator("#oa-instance-switch");
      await switchTrigger.click();
      await chrome.getByRole("button", { name: "Add instance" }).click();
      const addDialog = chrome.getByRole("dialog", { name: "Add instance" });
      await addDialog.getByLabel("Instance address").fill(secondary.origin);
      await addDialog.getByRole("button", { name: "Continue" }).click();
      await expect(switchTrigger).toHaveAttribute("title", secondary.host);

      // Attempting to add a duplicate origin shows validation error and keeps 2 instances.
      await switchTrigger.click();
      await chrome.getByRole("button", { name: "Add instance" }).click();
      await expect(addDialog).toBeVisible();
      await addDialog.getByLabel("Instance address").fill(secondary.origin);
      await addDialog.getByRole("button", { name: "Continue" }).click();
      await expect(addDialog.getByRole("alert")).toContainText("Already added");
      await addDialog.getByRole("button", { name: "Cancel" }).click();
      await expect(addDialog).toHaveCount(0);

      // Sign out ONLY secondary via Settings -> Instances -> Manage -> Sign out...
      await switchTrigger.click();
      await chrome.getByRole("button", { name: "Manage instances" }).click();
      const secondaryRow = chrome
        .locator(".oa-inst-row")
        .filter({ hasText: secondary.host });
      await secondaryRow.getByRole("button", { name: "Manage" }).click();
      const manageDialog = chrome.getByRole("dialog", { name: secondary.host });
      await manageDialog.getByRole("button", { name: "Sign out…" }).click();
      const signOutDialog = chrome.getByRole("dialog", {
        name: `Sign out of ${secondary.host}?`,
      });
      await signOutDialog.getByRole("button", { name: "Sign out" }).click();
      await expect(signOutDialog).toHaveCount(0);

      // Active instance falls back to primary; secondary is paused (Offline) with cleared cookies; primary untouched.
      await expect(switchTrigger).toHaveAttribute("title", primary.host);
      await expect(secondaryRow).toContainText("Offline");
      expect(await getPartitionCookies(app, partitionB)).toEqual([]);
      expect(
        (await getPartitionCookies(app, partitionA)).map((c) => c.value),
      ).toContain(primary.cookieValue);
      expect(primary.revoked).toEqual([]);
      expect(secondary.revoked).toContain(
        `/api/v1/tokens/${secondary.tokenId}`,
      );

      // Deep-link targeting paused secondary must fail closed without switching away from primary.
      await captureLinkNotice(app);
      await deliverDeepLink(app, "open-url", `${secondary.origin}/a/paused`);
      await expect
        .poll(() => readLinkNotice(app))
        .toContain("another workspace");
      await expect(switchTrigger).toHaveAttribute("title", primary.host);

      // Reconnect paused secondary without disturbing primary.
      await secondaryRow.getByRole("button", { name: "Reconnect" }).click();
      await expect(switchTrigger).toHaveAttribute("title", secondary.host);
      await expect(secondaryRow).toContainText("Connected");
      expect(
        (await getPartitionCookies(app, partitionA)).map((c) => c.value),
      ).toContain(primary.cookieValue);
      expect(
        (await getPartitionCookies(app, partitionB)).map((c) => c.value),
      ).toContain(secondary.cookieValue);

      // Remove secondary, then remove primary (the last instance) -> returns cleanly to Sign In!
      for (const host of [secondary.host, primary.host]) {
        const row = chrome.locator(".oa-inst-row").filter({ hasText: host });
        await row.getByRole("button", { name: "Manage" }).click();
        const dlg = chrome.getByRole("dialog", { name: host });
        await dlg.getByRole("button", { name: "Remove…" }).click();
        const rmDlg = chrome.getByRole("dialog", { name: `Remove ${host}?` });
        await rmDlg.getByRole("button", { name: "Remove instance" }).click();
        await expect(rmDlg).toHaveCount(0);
      }

      await expect(chrome.getByText("Welcome to Open Artifacts")).toBeVisible();
      expect(await getPartitionCookies(app, partitionA)).toEqual([]);
      expect(await getPartitionCookies(app, partitionB)).toEqual([]);
      const finalRegistry = JSON.parse(
        readFileSync(join(userDataDir, "instances.json"), "utf8"),
      ) as { activeInstanceId: string | null; instances: unknown[] };
      expect(finalRegistry.activeInstanceId).toBeNull();
      expect(finalRegistry.instances).toEqual([]);
    } finally {
      await app.close().catch(() => {});
      await primary.close();
      await secondary.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
