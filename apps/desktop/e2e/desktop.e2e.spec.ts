import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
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
import { type AddressInfo, createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import {
  daemonStatus,
  readPipeSecret,
  verifyPipeStatusProof,
  windowsDaemonPipePath,
} from "@oa/bus-ipc";
import {
  DEFAULT_AUTH_TTL_MS,
  originTokenKey,
  partitionForInstanceOrigin,
  resolveConnectorConfigPath,
  type WorkspaceBridge,
} from "@oa/desktop-core";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { stringify as stringifyToml } from "smol-toml";
import { build } from "vite";
import { resolveDesktopVersion } from "../scripts/desktop-version.mjs";
import { ensureElectronBinary } from "../scripts/ensure-electron.mjs";
import {
  assertBundledBusVersion,
  stageBusRuntime,
} from "../scripts/stage-bus.mjs";
import { buildElectronCookieSetDetails } from "../src/main/electron-main.ts";
import type { TabBarSnapshot } from "../src/main/tab-manager.ts";
import { mockDocState } from "./mock-doc.ts";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(E2E_DIR);
const MOCK_FOLDER_ID = "fld_e2e_1";

interface MockServerHandle {
  readonly origin: string;
  readonly revoked: string[];
  readonly feedRequests: (string | null)[];
  readonly server: Server;
  onManualSync(status: 404 | null): void;
  setOffline(): void;
  setLocalSyncFlag(enabled: boolean): void;
  readonly meRequests: Array<{ authHeader: string | undefined }>;
  readonly logoutRequests: Array<{
    cookie: string | undefined;
    xOaRequest: string | undefined;
    origin: string | undefined;
  }>;
  readonly syncRequests: Array<{
    method: string;
    path: string;
    folderId?: string | null;
    authHeader: string | undefined;
  }>;
  waitForMeRequestCount(minCount: number): Promise<void>;
  waitForSyncRequestCount(minCount: number): Promise<void>;
  close(): Promise<void>;
}

async function startMockServer({
  frames,
  secureCookie = false,
  agents = [{ state: "live" }, { state: "away" }],
}: {
  frames?: { content: string; widget: string };
  secureCookie?: boolean;
  agents?: Record<string, unknown>[];
} = {}): Promise<MockServerHandle> {
  const connections = new Map<
    string,
    { client: string; attempt: string; state: string }
  >();
  const revoked: string[] = [];
  const feedRequests: (string | null)[] = [];
  let localSyncEnabled = false;
  const meRequests: Array<{ authHeader: string | undefined }> = [];
  const logoutRequests: Array<{
    cookie: string | undefined;
    xOaRequest: string | undefined;
    origin: string | undefined;
  }> = [];
  const syncRequests: MockServerHandle["syncRequests"] = [];
  // Keep the failure active through background watcher passes. The explicit
  // retry rechecks /me before it starts a pass.
  let nextFailure: 404 | null | undefined;
  let syncFailure: 503 | 404 | null = null;
  const docs = new Map<string, Uint8Array>();
  const folders = new Map<string, { id: string; name: string }>();
  const pages: Array<{
    id: string;
    title: string;
    format: string;
    folderId: string;
  }> = [];
  const meWaiters: Array<{ minCount: number; resolve: () => void }> = [];
  const syncWaiters: Array<{ minCount: number; resolve: () => void }> = [];

  const notifyWaiters = (
    waiters: Array<{ minCount: number; resolve: () => void }>,
    currentCount: number,
  ) => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w && currentCount >= w.minCount) {
        waiters.splice(i, 1);
        w.resolve();
      }
    }
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname === "/api/v1/desktop/enroll-machine") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (req.headers.authorization !== "Bearer tok_e2e_live") {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            body.credential_sha256
              ? {
                  hub: origin,
                  current: true,
                  machine_id: "A".repeat(16),
                  owned:
                    !body.credential_sha256 || !agents.some((a) => a.linked),
                }
              : {
                  bus_machine: {
                    hub: origin,
                    machine_id: "A".repeat(16),
                    label: "Desktop",
                    machine_token: `oa_machine_${"B".repeat(32)}`,
                  },
                },
          ),
        );
      });
      return;
    }
    // This navigation fixture has no MCP endpoint. An actual initialize
    // and tools/list pass is covered by desktop-real/one-click.real.spec.ts.
    if (parsed.pathname === "/mcp" || parsed.pathname === "/skill.md") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (parsed.pathname === "/api/v1/desktop/connections") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (req.headers.authorization !== "Bearer tok_e2e_live") {
          res.writeHead(401);
          res.end();
          return;
        }
        if (body.start)
          connections.set(body.start.client, { ...body.start, state: "added" });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ origin, connections: [...connections.values()] }),
        );
      });
      return;
    }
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
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": secureCookie
            ? "__Host-oa_session=e2e_live_web_cookie; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600"
            : "oa_session=e2e_live_web_cookie; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600",
        });
        res.end(
          JSON.stringify({
            session_token: "tok_e2e_live",
            token_id: "C".repeat(16),
          }),
        );
      });
      return;
    }

    if (
      req.method === "DELETE" &&
      parsed.pathname.startsWith("/api/v1/tokens/") &&
      req.headers.authorization === "Bearer tok_e2e_live"
    ) {
      revoked.push(parsed.pathname);
      res.writeHead(204);
      res.end();
      return;
    }

    if (
      parsed.pathname.endsWith("/thumbnail") &&
      req.headers.authorization === "Bearer tok_e2e_live"
    ) {
      const page = pages.find(
        (page) => parsed.pathname === `/api/v1/artifacts/${page.id}/thumbnail`,
      );
      if (page?.format === "pdf") {
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        );
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": png.length,
        });
        res.end(png);
      } else {
        res.writeHead(200, {
          "Content-Type": "image/svg+xml",
          "Content-Length": 6,
        });
        res.end("<svg/>");
      }
      return;
    }
    const docState = docs.get(parsed.pathname);
    if (docState && req.headers.authorization === "Bearer tok_e2e_live") {
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "X-OA-Doc-Version": "1",
      });
      res.end(docState);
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
      res.end(
        JSON.stringify({
          live: true,
          agents,
        }),
      );
      return;
    }
    if (parsed.pathname === "/api/v1/desktop/feed") {
      if (!req.headers.authorization?.startsWith("Bearer ")) {
        res.writeHead(401);
        res.end();
        return;
      }
      const since = parsed.searchParams.get("since");
      feedRequests.push(since);
      const event = (
        id: string,
        title: string,
        kind: string,
        text: string,
      ) => ({
        id,
        artifact: { id, title },
        actor: { kind: "agent", name: "Design", me: false },
        kind,
        text,
        createdAt: "2026-12-13T04:28:00.000Z",
        href: `/a/${id}?thread=t1`,
      });
      const items =
        since === null
          ? [
              event("board", "Q4 Board Memo", "ask", "Publish the memo?"),
              event(
                "cost",
                "Cloud Cost Forecast",
                "ask",
                "Approve the forecast?",
              ),
            ]
          : since === "first"
            ? [
                event(
                  "reply",
                  "Q4 Board Memo",
                  "reply",
                  "Updated the Q4 pricing table and linked the cohort chart.",
                ),
              ]
            : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          items,
          counts: { asks: 2 },
          cursor: since === null ? "first" : "next",
        }),
      );
      return;
    }
    if (parsed.pathname === "/api/v1/me") {
      if (nextFailure !== undefined) {
        syncFailure = nextFailure;
        nextFailure = undefined;
      }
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
      notifyWaiters(meWaiters, meRequests.length);
      return;
    }

    if (parsed.pathname === "/api/v1/uploads" && req.method === "POST") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          uploadId: "fixture",
          url: new URL("/upload/fixture", origin).href,
        }),
      );
      return;
    }
    if (parsed.pathname === "/upload/fixture" && req.method === "PUT") {
      req.resume();
      res.writeHead(204);
      res.end();
      return;
    }
    if (
      parsed.pathname === "/api/v1/folders" ||
      parsed.pathname === "/api/v1/artifacts"
    ) {
      const path = parsed.pathname;
      const method = req.method ?? "GET";
      const authHeader = req.headers.authorization;
      const reply = (
        status: number,
        body: unknown,
        folderId?: string | null,
      ) => {
        syncRequests.push({ method, path, authHeader, folderId });
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
        notifyWaiters(syncWaiters, syncRequests.length);
      };
      if (syncFailure) {
        reply(syncFailure, { error: "sync failed" });
        return;
      }
      if (method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          let body: Record<string, string>;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            reply(400, { error: "invalid_json" });
            return;
          }
          if (path === "/api/v1/folders") {
            const folder = {
              id: `fld_e2e_${folders.size + 1}`,
              name: body.name,
            };
            folders.set(folder.id, folder);
            reply(201, folder);
            return;
          }
          if (
            body.format === "doc" &&
            body.title === "Untitled" &&
            body.content === "" &&
            !body.folderId
          ) {
            reply(201, { id: "newdoc", version: 1 });
            return;
          }
          const folder = folders.get(body.folderId);
          if (!folder) {
            reply(404, { error: "unknown_folder" }, body.folderId);
            return;
          }
          const id = `art_e2e_${pages.length + 1}`;
          if (body.format === "doc") {
            docs.set(
              `/api/v1/artifacts/${id}/doc/state`,
              mockDocState(body.content),
            );
          }
          const page = {
            id,
            title: body.title,
            format: body.format,
            folderId: folder.id,
          };
          pages.push(page);
          reply(201, { id: page.id, version: 1 }, folder.id);
        });
        return;
      }
      const folderId = parsed.searchParams.get("folderId");
      const folder = folders.get(folderId ?? "");
      if (
        method !== "GET" ||
        path !== "/api/v1/artifacts" ||
        !folder ||
        folderId !== folder.id
      ) {
        reply(404, { error: "unknown_folder" }, folderId);
        return;
      }
      const items = pages
        .filter((page) => page.folderId === folderId)
        .map((page) => ({
          ...page,
          folder,
          access: "owner",
          currentVersion: 1,
          deletedAt: null,
        }));
      reply(200, { items, nextCursor: null }, folderId);
      return;
    }

    if (parsed.pathname === "/a/offline") {
      res.destroy();
      return;
    }
    if (frames && parsed.pathname === "/") {
      // As in shellCsp, the widget is frameable by Chromium but is not
      // the artifact host. Desktop itself must stop it before any request.
      res.writeHead(200, {
        "Content-Type": "text/html",
        "Content-Security-Policy": `connect-src 'self' ${frames.content}; frame-src 'self' ${frames.content} ${frames.widget}`,
      });
      res.end(`<!doctype html>
        <iframe sandbox="allow-scripts" src="${frames.content}/start#oa=test"></iframe>
        <iframe src="${frames.widget}/direct"></iframe>
        <iframe src="${frames.content}/escape"></iframe>`);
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
    revoked,
    feedRequests,
    server,
    onManualSync(status) {
      nextFailure = status;
    },
    setOffline() {
      syncFailure = 503;
    },
    setLocalSyncFlag(enabled: boolean) {
      localSyncEnabled = enabled;
    },
    meRequests,
    logoutRequests,
    syncRequests,
    waitForMeRequestCount(minCount: number) {
      if (meRequests.length >= minCount) return Promise.resolve();
      return new Promise<void>((resolve) => {
        meWaiters.push({ minCount, resolve });
      });
    },
    waitForSyncRequestCount(minCount: number) {
      if (syncRequests.length >= minCount) return Promise.resolve();
      return new Promise<void>((resolve) => {
        syncWaiters.push({ minCount, resolve });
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

const headless = (process.env.OA_DESKTOP_HEADLESS ?? "1") === "1";

async function launchDesktopForTest(opts: {
  homeOrigin: string;
  userDataDir: string;
  /** A throwaway home folder, so connector configs are never the real ones. */
  homeDir?: string;
  withBus?: boolean;
  headless?: boolean;
  onboardingEntry?: string;
  initialLink?: string;
}): Promise<ElectronApplication> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  env.TEST_DESKTOP_ROOT = DESKTOP_ROOT;
  // Node's real bin directory can include developer-installed pi, t3 or agy.
  const bin = join(opts.userDataDir, "test-bin");
  mkdirSync(bin, { recursive: true });
  const node = join(bin, process.platform === "win32" ? "node.exe" : "node");
  if (!existsSync(node)) {
    if (process.platform === "win32") copyFileSync(process.execPath, node);
    else symlinkSync(process.execPath, node);
  }
  env.T3CODE_HOME = join(opts.homeDir ?? join(opts.userDataDir, "home"), ".t3");
  env.PATH = [
    bin,
    ...(process.platform === "win32"
      ? [join(env.SystemRoot ?? "C:\\Windows", "System32")]
      : ["/usr/bin", "/bin"]),
  ].join(delimiter);
  env.OA_DESKTOP_HEADLESS = opts.headless === false ? "0" : "1";
  env.OA_DESKTOP_USER_DATA_DIR = opts.userDataDir;
  env.OA_DESKTOP_HOME_URL = opts.homeOrigin;
  env.OA_DESKTOP_ALLOW_DEV_HTTP = "1";
  env.OA_DESKTOP_DISABLE_SINGLE_INSTANCE = "1";
  env.OA_DESKTOP_SKIP_BUS = opts.withBus ? "0" : "1";
  const homeDir = opts.homeDir ?? join(opts.userDataDir, "home");
  mkdirSync(homeDir, { recursive: true });
  env.OA_DESKTOP_HOME_DIR = homeDir;
  // macOS also detects bundles outside the test home, even without a config.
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

  return test.step("Launch isolated Electron", () =>
    electron.launch({
      executablePath: electronBinaryPath,
      args: [
        opts.onboardingEntry ?? DESKTOP_ROOT,
        ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
        ...(opts.initialLink ? [opts.initialLink] : []),
      ],
      env,
      timeout: 20_000,
    }));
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

async function signInToMock(
  app: ElectronApplication,
  win: Page,
  origin: string,
) {
  await app.evaluate(({ shell }) => {
    shell.openExternal = async (url: string) => {
      await fetch(url, { redirect: "follow" });
    };
  });
  await win.evaluate(async (url) => {
    await window.oaDesktop?.auth.startSignIn(url);
  }, origin);
  await expect(win.locator(".oa-tab-home").first()).toBeVisible();
}

async function openSetup(win: Page, app?: ElectronApplication) {
  await expect(win.locator(".oa-tab-home").first()).toBeVisible();
  // After a renderer reload macOS can still be transferring keyboard focus
  // to the workspace. Use the same command via File > Quick Open there.
  if (app)
    await app.evaluate(({ Menu }) =>
      Menu.getApplicationMenu()?.getMenuItemById("oa-quick-open")?.click(),
    );
  else
    await win.keyboard.press(
      process.platform === "darwin" ? "Meta+k" : "Control+k",
    );
  await win
    .getByRole("option", { name: "1-Click Connect Setup" })
    .first()
    .click();
  await expect(win.locator(".oa-onboard-head")).toBeVisible();
}
function handoff(url: string) {
  return `open-artifacts://open?url=${encodeURIComponent(url)}`;
}

async function deliverLink(
  app: ElectronApplication,
  event: "open-url" | "second-instance",
  url: string,
) {
  await app.evaluate(
    ({ app }, { event, link }) => {
      if (event === "open-url") app.emit(event, {}, link);
      else app.emit(event, {}, ["OpenArtifacts", link], "", {});
    },
    { event, link: handoff(url) },
  );
}

async function visibleWorkspaceUrls(app: ElectronApplication) {
  return app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    // A hidden test window still has a selected workspace view.
    if (process.env.OA_DESKTOP_HEADLESS !== "1" && !win.isVisible()) return [];
    return win.contentView.children.flatMap((view: unknown) => {
      const child = view as {
        getVisible(): boolean;
        webContents: { getURL(): string };
      };
      return child.getVisible() ? [child.webContents.getURL()] : [];
    });
  });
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

function linkNotice(app: ElectronApplication) {
  return app.evaluate(() => (globalThis as { linkNotice?: string }).linkNotice);
}

function serverPartitionFor(origin: string): string {
  return partitionForInstanceOrigin(origin, { allowDevHttp: true });
}

async function routeTestWorkspace(
  app: ElectronApplication,
  origin: string,
  workspace = "https://workspace.test",
) {
  const partition = serverPartitionFor(workspace);
  // The form accepts HTTPS domains only. Route the test workspace to our
  // loopback server without changing the app's address or IPC validation.
  await app.evaluate(
    ({ shell, session }, { origin, workspace, partition }) => {
      const request = globalThis.fetch;
      const local = (url: string) => url.replace(workspace, origin);
      shell.openExternal = async (url: string) => {
        await request(local(url));
      };
      globalThis.fetch = (input, init) =>
        request(typeof input === "string" ? local(input) : input, init);
      session
        .fromPartition(partition)
        .protocol.handle("https", (req: Request) => request(local(req.url)));
    },
    { origin, workspace, partition },
  );
}

test.describe("Open Artifacts Desktop live Electron E2E (#4270 Slice 2b-3)", () => {
  test("#5052 sign-in distinguishes timeout, denial, Cancel and an unreachable workspace, then retries", async () => {
    const mock = await startMockServer({ secureCookie: true });
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-sign-in-retry-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const win = await getChromeWindow(app);
      await app.evaluate(({ shell }, ttl) => {
        const urls: string[] = [];
        (globalThis as { attempts?: string[] }).attempts = urls;
        // Fire only the first loopback deadline, once the browser was opened.
        let expire: (() => void) | undefined;
        globalThis.setTimeout = new Proxy(globalThis.setTimeout, {
          apply(timer, receiver, args) {
            if (args[1] === ttl) {
              globalThis.setTimeout = timer;
              expire = args[0];
            }
            return Reflect.apply(timer, receiver, args);
          },
        });
        shell.openExternal = async (url: string) => {
          urls.push(url);
          if (urls.length === 1) expire?.();
        };
      }, DEFAULT_AUTH_TTL_MS);
      const attempt = async (index: number) => {
        const urls = () =>
          app.evaluate(
            () => (globalThis as { attempts?: string[] }).attempts ?? [],
          );
        await expect.poll(urls).toHaveLength(index + 1);
        const url = new URL((await urls())[index]);
        expect(url.origin).toBe("https://workspace.test");
        const callback = new URL(url.searchParams.get("redirect_uri") ?? "");
        callback.searchParams.set("state", url.searchParams.get("state") ?? "");
        return callback;
      };
      const retry = win.getByRole("button", { name: "Try again" });
      const address = win.getByLabel("Workspace name or website");
      const start = win.getByRole("button", { name: "Continue in browser" });
      await win.getByText("Sign in", { exact: true }).click();
      await address.fill("workspace.test");
      await start.click();
      const first = await attempt(0);
      await expect(win.getByText("Sign-in timed out")).toBeVisible();
      await expect(win.getByText(/Start a new sign-in/)).toBeVisible();
      await retry.click();
      const denied = await attempt(1);
      expect(denied.search).not.toBe(first.search);
      denied.searchParams.set("error", "access_denied");
      expect((await fetch(denied)).status).toBe(400);
      await expect(win.getByText("Connection declined")).toBeVisible();
      await expect(
        win.getByText(/declined the connection in your browser/),
      ).toBeVisible();
      await retry.click();
      await attempt(2);
      await win.getByRole("button", { name: "Cancel" }).click();
      await expect(win.getByText("Sign-in cancelled")).toBeVisible();
      await retry.click();
      await expect(address).toHaveValue("workspace.test");
      await start.click();
      const unavailable = await attempt(3);
      await app.evaluate(() => {
        const request = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
          if (String(input) === "https://workspace.test/auth/desktop/token")
            throw new TypeError("Network request timed out");
          return request(input, init);
        };
      });
      unavailable.searchParams.set("code", "test_code");
      expect((await fetch(unavailable)).status).toBe(200);
      await expect(
        win.getByText(/We couldn’t reach this workspace/),
      ).toBeVisible();
      await expect(address).toHaveValue("workspace.test");
      await routeTestWorkspace(app, mock.origin);
      await retry.click();
      await expect(
        win.getByRole("heading", {
          name: /Connect your AI apps|No desktop AI apps found/,
        }),
      ).toBeVisible();
      expect(await win.evaluate(() => window.oaDesktop?.auth.status())).toEqual(
        {
          signedIn: true,
          instanceOrigin: "https://workspace.test",
        },
      );
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("Create workspace returns via the active deep link directly to AI setup", async () => {
    const mock = await startMockServer({ secureCookie: true });
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-first-run-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const win = await getChromeWindow(app);
      await routeTestWorkspace(
        app,
        mock.origin,
        "https://acme.open-artifacts.app",
      );
      await app.evaluate(({ shell }) => {
        shell.openExternal = async (url: string) => {
          (globalThis as { signup?: string }).signup = url;
        };
      });
      const create = win.getByRole("button", { name: "Create workspace" });
      const palette = () =>
        create.evaluate((button) => {
          const style = getComputedStyle(button);
          return [style.backgroundColor, style.color, style.borderColor];
        });
      for (const colorScheme of ["light", "dark"] as const) {
        await win.emulateMedia({ colorScheme });
        await expect(win.locator(".oa-win")).toHaveAttribute(
          "data-theme",
          colorScheme,
        );
        await win.mouse.move(0, 0);
        const before = await palette();
        await create.hover();
        expect(await palette()).toEqual(before);
      }
      await create.click();
      await expect(win.getByText("Finish setup in your browser")).toBeVisible();
      const launch = () =>
        app.evaluate(() => (globalThis as { signup?: string }).signup);
      await expect
        .poll(launch)
        .toContain("https://signup.open-artifacts.app/#desktop=");
      const first = await launch();
      await win.getByText("Cancel", { exact: true }).click();
      await expect(win.getByText("Setup paused")).toBeVisible();
      await win.getByText("Try again").click();
      await expect.poll(launch).not.toEqual(first);
      const nonce =
        new URL((await launch()) ?? "").hash
          .slice("#desktop=".length)
          .split(".")[0] ?? "";
      const mac = createHmac("sha256", nonce)
        .update("acme")
        .digest("base64url");
      const link = `open-artifacts://auth/callback?code=mock_e2e_auth_code&state=${mac}.acme`;
      await app.evaluate(
        ({ app }, link) =>
          app.emit("second-instance", {}, ["OpenArtifacts", link], "", {}),
        link,
      );
      await expect(
        win.getByText(/Connect your AI apps|No desktop AI apps found/).first(),
      ).toBeVisible();
      expect(await win.evaluate(() => window.oaDesktop?.auth.status())).toEqual(
        {
          signedIn: true,
          instanceOrigin: "https://acme.open-artifacts.app",
        },
      );
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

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

      await expect(win.getByText("Welcome to Open Artifacts")).toBeVisible();
      await win.getByText("Sign in", { exact: true }).click();
      expect(win.url()).toMatch(/^app:\/\/desktop\//);
      const main = await app.browserWindow(win);
      expect(await main.evaluate((w) => w.isVisible())).toBe(!headless);
      if (headless)
        expect(await main.evaluate((w) => w.isFocused())).toBe(false);
      const bounds = await main.evaluate((w) => w.getBounds());
      const area = await app.evaluate(
        ({ screen }, rect) => screen.getDisplayMatching(rect).workArea,
        bounds,
      );
      // The window manager may reserve another pixel at a screen edge.
      expect(bounds.width).toBeLessThanOrEqual(Math.min(1200, area.width));
      expect(bounds.height).toBeLessThanOrEqual(Math.min(820, area.height));
      expect(bounds.width).toBeGreaterThanOrEqual(Math.min(390, area.width));
      expect(bounds.height).toBeGreaterThanOrEqual(Math.min(540, area.height));
      expect(bounds.x).toBeGreaterThanOrEqual(area.x);
      expect(bounds.y).toBeGreaterThanOrEqual(area.y);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(area.x + area.width);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(
        area.y + area.height,
      );

      // Window chrome: the title bar drags the frameless window while its
      // controls stay clickable, and on macOS the real window buttons sit in
      // the title bar with the renderer told not to draw its own.
      const chromeRegions = await win.evaluate(() => {
        const region = (selector: string) => {
          const el = document.querySelector(selector);
          return el
            ? getComputedStyle(el).getPropertyValue("-webkit-app-region")
            : null;
        };
        return {
          titlebar: region(".oa-titlebar"),
          input: region("#oa-workspace-address-input"),
          nativeChrome:
            document.documentElement.getAttribute("data-native-chrome"),
          lightsWidth: getComputedStyle(document.documentElement)
            .getPropertyValue("--oa-native-lights-width")
            .trim(),
        };
      });
      expect(chromeRegions.titlebar).toBe("drag");
      expect(chromeRegions.input).not.toBe("drag");
      if (process.platform === "darwin") {
        expect(chromeRegions.nativeChrome).toBe("mac");
        expect(["52px", "60px"]).toContain(chromeRegions.lightsWidth);
        const buttons = await app.evaluate(({ BrowserWindow }) => {
          const w = BrowserWindow.getAllWindows()[0] as unknown as {
            getWindowButtonPosition(): { x: number; y: number } | null;
          };
          return w.getWindowButtonPosition();
        });
        expect(buttons?.x).toBe(14);
        expect([13, 14]).toContain(buttons?.y);
      } else if (process.platform === "win32") {
        expect(chromeRegions.nativeChrome).toBeNull();
      }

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

  test("a saved token without its web cookie leaves Sign In visible on restart", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-restore-"));
    const launch = () =>
      launchDesktopForTest({ homeOrigin: mock.origin, userDataDir });
    let app: ElectronApplication | null = null;
    try {
      app = await launch();
      await signInToMock(app, await getChromeWindow(app), mock.origin);
      const partition = serverPartitionFor(mock.origin);
      await app.evaluate(
        async ({ session }, { origin, partition }) => {
          const jar = session.fromPartition(partition).cookies;
          await jar.remove(`${origin}/`, "oa_session");
          await jar.flushStore();
        },
        { origin: mock.origin, partition },
      );
      await app.close();
      const registry = JSON.parse(
        readFileSync(join(userDataDir, "instances.json"), "utf8"),
      ) as { activeInstanceId?: string | null };
      expect(registry.activeInstanceId).toBeTruthy();
      expect(
        existsSync(
          join(
            userDataDir,
            "tokens",
            `${originTokenKey(registry.activeInstanceId as string)}.bin`,
          ),
        ),
      ).toBe(true);
      app = await launch();
      const win = await getChromeWindow(app);
      expect(await win.evaluate(() => window.oaDesktop?.auth.status())).toEqual(
        {
          signedIn: false,
          instanceOrigin: mock.origin,
        },
      );
      await expect(win.getByText("Welcome to Open Artifacts")).toBeVisible();
      const home = (instance: ElectronApplication) =>
        instance.evaluate(({ BrowserWindow }) => {
          const child = BrowserWindow.getAllWindows()[0]?.contentView
            .children[0] as unknown as {
            getVisible(): boolean;
            webContents: { getURL(): string };
          };
          if (!child) return { visible: false, url: "" };
          return {
            visible: child.getVisible(),
            url: child.webContents.getURL(),
          };
        });
      expect((await home(app)).visible).toBe(false);
      await signInToMock(app, win, mock.origin);
      const connected = app;
      await expect
        .poll(() => home(connected))
        .toEqual({ visible: true, url: `${mock.origin}/` });

      // The session cookie still exists when the dashboard sends a
      // revoked session back to web login. Show the native Session Expired
      // card for the saved workspace in place of the hidden page.
      await app.evaluate(async ({ BrowserWindow }, origin) => {
        const child = BrowserWindow.getAllWindows()[0]?.contentView
          .children[0] as unknown as {
          webContents: { loadURL(url: string): Promise<void> };
        };
        await child.webContents.loadURL(`${origin}/sign-in?next=%2F`);
      }, mock.origin);
      await expect(
        win.getByRole("heading", { name: "Your session expired" }),
      ).toBeVisible();
      await expect(win.getByText(mock.origin, { exact: true })).toBeVisible();
      await expect(
        win.getByRole("button", { name: "Sign in again" }),
      ).toBeVisible();
      await expect(win.locator("#oa-workspace-address-input")).toHaveCount(0);
      expect(await win.evaluate(() => window.oaDesktop?.auth.status())).toEqual(
        { signedIn: false, instanceOrigin: mock.origin, issue: "expired" },
      );
      expect((await home(connected)).visible).toBe(false);
    } finally {
      if (app) await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("P10 renders only the declared content frame and guards subframe redirects", async () => {
    const listen = async (server: Server) => {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const thirdRequests: string[] = [];
    const third = createServer((req, res) => {
      thirdRequests.push(req.url ?? "");
      res.end("Unexpected frame");
    });
    const widget = await listen(third);
    const contentRequests: string[] = [];
    const host = createServer((req, res) => {
      contentRequests.push(req.url ?? "");
      if (req.url === "/start" || req.url === "/escape") {
        res.writeHead(302, {
          Location: req.url === "/start" ? "/artifact" : `${widget}/redirect`,
        });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<!doctype html><h1>Rendered artifact</h1>");
    });
    const content = await listen(host);
    const mock = await startMockServer({ frames: { content, widget } });
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-content-"));
    let app: ElectronApplication | null = null;
    try {
      app = await launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
      });
      await signInToMock(app, await getChromeWindow(app), mock.origin);
      // Sign-in awaits Home's loadURL, including the child frame loads.
      const rendered = await app.evaluate(async ({ BrowserWindow }, origin) => {
        const child = BrowserWindow.getAllWindows()[0]?.contentView
          .children[0] as {
          webContents: {
            mainFrame: {
              frames: Array<{
                url: string;
                executeJavaScript(code: string): Promise<unknown>;
              }>;
            };
          };
        };
        const frame = child.webContents.mainFrame.frames.find((f) =>
          f.url.startsWith(`${origin}/artifact`),
        );
        return frame?.executeJavaScript(
          "[document.body.innerText, typeof window.oaDesktop]",
        );
      }, content);
      expect(contentRequests.sort()).toEqual([
        "/artifact",
        "/escape",
        "/start",
      ]);
      expect(rendered).toEqual(["Rendered artifact", "undefined"]);
      expect(thirdRequests).toEqual([]);
    } finally {
      if (app) await app.close();
      await mock.close();
      await Promise.all(
        [host, third].map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("#5119 Help and Settings open the running Desktop and helper logs", async () => {
    const mock = await startMockServer();
    const userDataDir = realpathSync(mkdtempSync(join(tmpdir(), "oa-logs-")));
    const logs = join(userDataDir, "home", ".oa-bus", "logs");
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
      withBus: true,
    });
    try {
      const chrome = await getChromeWindow(app);
      const desktop = () => readFileSync(join(logs, "desktop.log"), "utf8");
      expect(desktop()).toContain(`startup version=${resolveDesktopVersion()}`);
      // Intercept only the final handoff to Finder / Explorer.
      const paths = await app.evaluateHandle(({ shell }) => {
        const opened: string[] = [];
        shell.openPath = async (path: string) => {
          opened.push(path);
          return "";
        };
        return opened;
      });
      const opened = async () =>
        (await paths.jsonValue()).map((p) => realpathSync(p));
      const menu = (id: string) =>
        app.evaluate(({ Menu }, id) => {
          const item = Menu.getApplicationMenu()?.getMenuItemById(id);
          if (!item?.enabled) throw new Error(`Unavailable menu item: ${id}`);
          item.click();
        }, id);
      await menu("oa-logs");
      await expect.poll(opened).toEqual([logs]);
      await signInToMock(app, chrome, mock.origin);
      await expect.poll(desktop, { timeout: 15000 }).toContain("bus running");
      expect(readFileSync(join(logs, "desktop-bus.log"), "utf8")).toContain(
        "Helper started.",
      );
      await menu("oa-settings");
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toContain(`${mock.origin}/settings/profile`);
      await chrome.keyboard.press(
        process.platform === "darwin" ? "Meta+k" : "Control+k",
      );
      await chrome
        .getByRole("option", { name: "Desktop Settings" })
        .first()
        .click();
      await chrome.getByRole("button", { name: "Advanced" }).click();
      await chrome.getByRole("button", { name: "Show logs" }).click();
      await expect.poll(opened).toEqual([logs, logs]);
      expect(desktop()).not.toContain(mock.origin);
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("#5052 Folders > Sync a Local Folder opens a window-owned picker from the workspace and Settings", async () => {
    const mock = await startMockServer();
    mock.setLocalSyncFlag(true);
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-menu-folder-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const chrome = await getChromeWindow(app);
      await signInToMock(app, chrome, mock.origin);
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toContain(`${mock.origin}/`);
      const folder = join(userDataDir, "Notes");
      mkdirSync(folder);
      await app.evaluate(({ BrowserWindow, dialog }, dir) => {
        const owner = BrowserWindow.getAllWindows()[0];
        const calls: unknown[] = [];
        (globalThis as { pickers?: unknown[] }).pickers = calls;
        dialog.showOpenDialog = async (...args: unknown[]) => {
          calls.push({ owned: args[0] === owner, options: args.at(-1) });
          return calls.length === 2
            ? { canceled: false, filePaths: [dir] }
            : { canceled: true, filePaths: [] };
        };
      }, folder);
      const menu = (id: string) =>
        app.evaluate(({ Menu }, id) => {
          const item = Menu.getApplicationMenu()?.getMenuItemById(id);
          if (!item?.enabled) throw new Error(`Unavailable menu item: ${id}`);
          item.click();
        }, id);
      const calls = () =>
        app.evaluate(() => (globalThis as { pickers?: unknown[] }).pickers);
      await menu("oa-pick-folder");
      await expect.poll(calls).toHaveLength(1);
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toContain(`${mock.origin}/`);
      await menu("oa-pick-folder");
      await expect(
        chrome.getByRole("heading", { name: "Notes" }),
      ).toBeVisible();
      await chrome.keyboard.press(
        process.platform === "darwin" ? "Meta+k" : "Control+k",
      );
      await chrome
        .getByRole("option", { name: "Desktop Settings" })
        .first()
        .click();
      await expect(chrome.locator(".settings-pane")).toBeVisible();
      await menu("oa-pick-folder");
      await expect.poll(calls).toHaveLength(3);
      await expect(chrome.locator(".settings-pane")).toBeVisible();
      expect(await calls()).toEqual(
        Array(3).fill({
          owned: true,
          options: {
            title: "Choose a folder to sync with Open Artifacts",
            properties: ["openDirectory", "createDirectory"],
          },
        }),
      );
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("B3 routes three folders, opens synced Docs, retries offline edits and reports a missing workspace folder", async () => {
    const mock = await startMockServer();
    mock.setLocalSyncFlag(true);
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-b3-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const win = await getChromeWindow(app);
      await signInToMock(app, win, mock.origin);
      const quick = async (name: string) => {
        await win.keyboard.press(
          process.platform === "darwin" ? "Meta+k" : "Control+k",
        );
        await win.getByRole("option", { name: new RegExp(name) }).click();
      };
      const pick = async (name: string, parent = userDataDir) => {
        const root = join(parent, name);
        mkdirSync(root, { recursive: true });
        await app.evaluate(({ dialog }, dir) => {
          dialog.showOpenDialog = async () => ({
            canceled: false,
            filePaths: [dir],
          });
        }, root);
        await quick("Sync a local folder");
        await expect(
          win.getByRole("heading", { name, exact: true }),
        ).toBeVisible();
        await expect(win.locator(".panel-header .oa-pill")).toHaveText(
          "Synced",
        );
        return root;
      };
      const first = await pick("Board");
      const financeRoot = join(
        userDataDir,
        "AnnualPlanningAndQuarterlyReports".repeat(2),
      );
      const second = await pick("Finance", financeRoot);
      const sales = join(userDataDir, "Sales");
      mkdirSync(sales);
      for (const name of [
        "Quarterly.pdf",
        "Review.md",
        "Index.html",
        "Costs.csv",
        "A.txt",
        "B.txt",
        "C.txt",
        "D.txt",
        "E.txt",
        "F.txt",
      ])
        writeFileSync(join(sales, name), name);
      await pick("Sales");
      await expect(win.locator(".art-card")).toHaveCount(10);
      await expect(
        win.locator(".art-card").filter({ hasText: "Quarterly.pdf" }),
      ).toContainText("PDF");
      await expect(win.locator(".art-card img")).toHaveCount(1);
      await expect(
        win.locator(".art-card[title='Quarterly.pdf'] img"),
      ).toBeVisible();

      for (const width of [390, 1280]) {
        await app.evaluate(
          ({ BrowserWindow }, width) =>
            BrowserWindow.getAllWindows()[0]?.setContentSize(width, 720),
          width,
        );
        await expect.poll(() => win.evaluate(() => innerWidth)).toBe(width);
        await win.keyboard.press(
          process.platform === "darwin" ? "Meta+k" : "Control+k",
        );
        const finance = win.getByRole("option", { name: /Finance/ });
        await expect(finance).toBeVisible();
        const layout = await finance.evaluate((row) => {
          const title = row.querySelector("strong");
          const badge = row.querySelector(".oa-pill");
          const path = title?.nextElementSibling;
          if (!title || !path || !badge)
            throw new Error("Missing folder details");
          const range = document.createRange();
          range.selectNodeContents(path);
          const text = range.getBoundingClientRect();
          return {
            overflow: row.scrollWidth - row.clientWidth,
            belowTitle: text.top >= title.getBoundingClientRect().bottom,
            pathRight: text.right,
            badgeLeft: badge.getBoundingClientRect().left,
            badgeRight: badge.getBoundingClientRect().right,
          };
        });
        expect(layout.overflow).toBe(0);
        expect(layout.belowTitle).toBe(true);
        expect(layout.pathRight).toBeLessThanOrEqual(layout.badgeLeft);
        expect(layout.badgeRight).toBeLessThanOrEqual(width);
        await win.keyboard.press("Escape");

        const body = win.locator(".oa-folder-panel .panel-body");
        await body.evaluate((el) => {
          el.scrollTop = 0;
        });
        const search = win.getByRole("searchbox");
        const searchY = await search.evaluate(
          (el) => el.getBoundingClientRect().y,
        );
        await win.locator(".art-card").last().scrollIntoViewIfNeeded();
        await expect(win.locator(".art-card").last()).toBeInViewport({
          ratio: 1,
        });
        expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        expect(await win.evaluate(() => window.scrollY)).toBe(0);
        expect((await win.locator(".oa-titlebar").boundingBox())?.y).toBe(0);
        expect((await search.boundingBox())?.y).toBe(searchY);
        await expect(
          win.getByRole("button", { name: "Back to workspace" }),
        ).toBeInViewport();
      }
      await pick("Finance", financeRoot);
      await expect(win.getByText("Already synced:")).toBeVisible();
      await win.getByRole("button", { name: "Dismiss" }).click();
      const list = () =>
        win.evaluate(
          async () =>
            (await window.oaDesktop?.folders.list()) as Array<{
              id: string;
              name: string;
              status: string;
              artifacts?: Array<{ artifactId: string; relPath: string }>;
            }>,
        );
      const rows = await list();
      expect(rows).toHaveLength(3);
      await win.evaluate(async (rows) => {
        for (const row of rows) await window.oaDesktop?.folders.pause?.(row.id);
      }, rows);
      await quick("Finance");
      await win.getByRole("button", { name: "Resume sync" }).click();
      await expect
        .poll(async () =>
          (await list())
            .filter((f) => f.status === "synced")
            .map((f) => f.name),
        )
        .toEqual(["Finance"]);
      await win.getByRole("button", { name: "Pause sync" }).click();
      await expect(win.getByText("Sync paused")).toBeVisible();
      const financeId = rows.find((f) => f.name === "Finance")?.id;
      if (!financeId) throw new Error("Missing Finance folder");
      const pdf = rows
        .find((f) => f.name === "Sales")
        ?.artifacts?.find((a) => a.relPath === "Quarterly.pdf");
      if (!pdf) throw new Error("Missing mapped PDF");
      expect(
        await win.evaluate(
          ([id, artifactId]) =>
            window.oaDesktop?.folders.thumbnail?.(id, artifactId),
          [financeId, pdf.artifactId],
        ),
      ).toBeNull();
      expect(
        await win.evaluate(
          (id) => window.oaDesktop?.folders.newDoc?.(id),
          financeId,
        ),
      ).toEqual({ ok: false });
      expect(existsSync(join(second, "Untitled.md"))).toBe(false);
      await win.getByRole("button", { name: "Resume sync" }).click();
      await expect(win.locator(".panel-header .oa-pill")).toHaveText("Synced");
      await win.getByRole("button", { name: "New Doc here" }).click();
      const live = async (path: string) =>
        expect
          .poll(async () => {
            const id = (await list())
              .find((f) => f.id === financeId)
              ?.artifacts?.find((a) => a.relPath === path)?.artifactId;
            return (
              !!id &&
              app
                .context()
                .pages()
                .some((p) => p.url() === `${mock.origin}/a/${id}`)
            );
          })
          .toBe(true);
      await live("Untitled.md");
      expect(existsSync(join(second, "Untitled.md"))).toBe(true);
      expect(existsSync(join(first, "Untitled.md"))).toBe(false);
      await quick("Finance");
      await expect(win.locator(".art-card")).toHaveCount(1);
      await expect(win.locator(".art-card")).toContainText("Yjs Doc");
      await win.getByRole("button", { name: "New Doc here" }).click();
      await live("Untitled 2.md");
      expect(existsSync(join(second, "Untitled 2.md"))).toBe(true);
      await quick("Finance");
      const search = win.getByRole("searchbox");
      await search.fill("TITLED 2");
      await expect(win.locator(".art-card")).toHaveCount(1);
      await search.clear();
      await expect(win.locator(".art-card")).toHaveCount(2);
      await win.locator(".art-card").filter({ hasText: "Untitled.md" }).click();
      await expect(win.locator("[data-oa-webview-slot]")).toBeAttached();
      await quick("Board");
      await expect(win.locator(".art-card")).toHaveCount(0);
      await quick("Finance");
      await win.getByRole("button", { name: "Pause sync" }).click();
      await expect(win.getByText("Sync paused")).toBeVisible();
      mock.setOffline();
      writeFileSync(join(second, "Forecast.md"), "Revenue forecast");
      await win.getByRole("button", { name: "Resume sync" }).click();
      await expect(win.getByText("Could not reach server")).toBeVisible();
      await expect(win.getByText(/1 local edit queued safely/)).toBeVisible();
      mock.onManualSync(null);
      await win.getByRole("button", { name: "Retry now" }).click();
      await expect(win.locator(".art-card")).toHaveCount(3);
      await expect(win.getByText("Could not reach server")).toHaveCount(0);
      mock.onManualSync(404);
      await win.getByRole("button", { name: "Sync now" }).click();
      await expect(
        win.getByText("The workspace folder could not be found."),
      ).toBeVisible();
      await expect(win.getByText("Could not reach server")).toHaveCount(0);
      mock.onManualSync(null);
      await win.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(win.locator(".panel-header .oa-pill")).toHaveText("Synced");
      await win
        .getByRole("button", { name: "Stop syncing...", exact: true })
        .click();
      await win
        .getByRole("dialog")
        .getByRole("button", { name: "Stop syncing" })
        .click();
      await expect
        .poll(async () => (await list()).map((f) => f.name).sort())
        .toEqual(["Board", "Sales"]);
      expect(readFileSync(join(second, "Forecast.md"), "utf8")).toContain(
        "Revenue forecast",
      );
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("P31 limits sidebar updates to metadata and focuses the picked folder", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-sidebar-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const chrome = await getChromeWindow(app);
      await signInToMock(app, chrome, mock.origin);
      const home = app
        .context()
        .pages()
        .find((p) => p.url() === `${mock.origin}/`);
      if (!home) throw new Error("Missing Home view");
      await home.waitForFunction(
        () =>
          (window as unknown as { oaDesktop?: WorkspaceBridge }).oaDesktop
            ?.isDesktop,
      );
      const longName = "Finance".repeat(15);
      for (const name of ["Board", longName]) {
        const path = join(userDataDir, name);
        mkdirSync(path);
        await app.evaluate(({ dialog }, folder) => {
          dialog.showOpenDialog = async () => ({
            canceled: false,
            filePaths: [folder],
          });
        }, path);
        const state = await home.evaluate(async (expected) => {
          const api = (window as unknown as { oaDesktop: WorkspaceBridge })
            .oaDesktop;
          const changed = new Promise<
            Awaited<ReturnType<WorkspaceBridge["getDesktopSidebarState"]>>
          >((resolve) => {
            const off = api.subscribeDesktopSidebarState((next) => {
              if (next.folders.some((folder) => folder.name === expected)) {
                off();
                resolve(next);
              }
            });
          });
          if ((await api.pickAndAddFolder()) !== undefined)
            throw new Error("Unexpected picker result");
          return changed;
        }, name);
        const folder = state.folders.find((f) => f.name === name);
        expect(folder).toEqual({
          id: expect.any(String),
          name,
          syncedCount: 0,
          status: expect.any(String),
        });
      }
      await expect
        .poll(() =>
          home.evaluate(
            async () =>
              (
                await (
                  window as unknown as { oaDesktop: WorkspaceBridge }
                ).oaDesktop.getDesktopSidebarState()
              ).liveAgentCount,
          ),
        )
        .toBe(1);
      const id = await home.evaluate(async () => {
        const api = (window as unknown as { oaDesktop: WorkspaceBridge })
          .oaDesktop;
        const { folders } = await api.getDesktopSidebarState();
        return folders[1].id;
      });
      await chrome.evaluate((id) => window.oaDesktop?.folders.pause?.(id), id);
      await expect(chrome.locator(".oa-titlebar")).toContainText("1 paused");
      await home.evaluate((id) => {
        const api = (window as unknown as { oaDesktop: WorkspaceBridge })
          .oaDesktop;
        return api.openSyncedFolders(id);
      }, id);
      await expect(
        chrome.getByRole("heading", { name: longName }),
      ).toBeVisible();
      await expect(
        chrome.getByText("This synced folder is empty"),
      ).toBeVisible();
      for (const width of [390, 1280]) {
        await app.evaluate(
          ({ BrowserWindow }, width) =>
            BrowserWindow.getAllWindows()[0]?.setContentSize(width, 540),
          width,
        );
        await expect
          .poll(() => chrome.evaluate(() => window.innerWidth))
          .toBe(width);
        await chrome.getByRole("button", { name: "Stop syncing..." }).click();
        const dialog = chrome.getByRole("dialog", {
          name: `Stop syncing "${longName}"?`,
        });
        await expect(dialog).toBeVisible();
        for (const selector of [
          ".oa-folder-panel",
          ".oa-empty-drop",
          ".oa-native-dialog",
          "#oa-unlink-title",
          ".oa-unlink-copy p",
        ]) {
          expect(
            await chrome
              .locator(selector)
              .evaluate((el) => el.scrollWidth <= el.clientWidth),
            selector,
          ).toBe(true);
        }
        await expect(
          dialog.getByRole("button", { name: "Stop syncing" }),
        ).toBeInViewport({ ratio: 1 });
        await dialog.getByRole("button", { name: "Cancel" }).click();
      }
      await chrome.getByRole("button", { name: "Back to workspace" }).click();
      await expect(chrome.locator("[data-oa-webview-slot]")).toBeAttached();
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("P32 restores active workspace tabs, P34 guards close and quit, and sign-out forgets them", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-tabs-"));
    const launch = () =>
      launchDesktopForTest({ homeOrigin: mock.origin, userDataDir });
    let app = await launch();
    try {
      const first = await getChromeWindow(app);
      await signInToMock(app, first, mock.origin);
      const urls = ["one", "two", "three", "four", "five", "six", "seven"].map(
        (id) => `${mock.origin}/a/${id}`,
      );
      for (const url of urls) await deliverLink(app, "open-url", url);
      const target = urls[1] as string;
      await deliverLink(app, "open-url", target);
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([target]);
      await app.evaluate(
        ({ session }, partition) =>
          session.fromPartition(partition).cookies.flushStore(),
        serverPartitionFor(mock.origin),
      );
      await app.close();
      app = await launch();
      const chrome = await getChromeWindow(app);
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([target]);
      const list = () =>
        chrome.evaluate(async () => {
          const snapshot =
            (await window.oaDesktop?.tabs.list()) as TabBarSnapshot;
          return [...snapshot.visibleTabs, ...snapshot.overflowTabs].map(
            (t) => t.url,
          );
        });
      expect(await list()).toEqual(urls);
      const page = app
        .context()
        .pages()
        .find((p) => p.url() === target);
      if (!page) throw Error("Restored page missing");
      const dirty = () =>
        app
          .context()
          .pages()
          .filter((p) => urls.includes(p.url()));
      await expect.poll(() => dirty().length).toBe(urls.length);
      for (const doc of dirty()) {
        await doc.evaluate(() => {
          document.title = "Quarterly operating results ".repeat(6);
          const veto = (event: BeforeUnloadEvent) => event.preventDefault();
          window.addEventListener("beforeunload", veto);
          window.addEventListener(
            "release-veto",
            () => window.removeEventListener("beforeunload", veto),
            { once: true },
          );
        });
      }
      const menu = (action: string) =>
        app.evaluate(
          ({ Menu }, id) =>
            Menu.getApplicationMenu()?.getMenuItemById(id)?.click(),
          `oa-${action}`,
        );
      await menu("quit");
      const guard = chrome.getByRole("dialog");
      await expect(guard).toContainText("before quitting");
      async function checkRows(count: number) {
        const badges = guard.getByText("Unsaved", { exact: true });
        await expect(badges).toHaveCount(count);
        for (const width of [390, 1280]) {
          await app.evaluate(
            ({ BrowserWindow }, width) =>
              BrowserWindow.getAllWindows()[0]?.setContentSize(width, 720),
            width,
          );
          await expect
            .poll(() => chrome.evaluate(() => innerWidth))
            .toBe(width);
          expect(
            await badges.evaluateAll((nodes) =>
              nodes.every((node) => {
                const row = node.parentElement;
                const card = node.closest('[role="dialog"]');
                const title = row?.querySelector("[title]");
                return (
                  !!row &&
                  !!card &&
                  !!title &&
                  title.scrollWidth > title.clientWidth &&
                  row.scrollWidth === row.clientWidth &&
                  card.scrollWidth === card.clientWidth &&
                  node.getBoundingClientRect().right <=
                    row.getBoundingClientRect().right &&
                  row.getBoundingClientRect().right <=
                    card.getBoundingClientRect().right
                );
              }),
            ),
          ).toBe(true);
        }
      }
      await checkRows(7);
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([]);
      await guard.getByText("Cancel").click();
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([target]);
      await menu("close");
      await expect(guard).toContainText("closing this tab");
      await checkRows(1);
      for (const doc of dirty()) {
        if (doc !== page)
          await doc.evaluate(() =>
            window.dispatchEvent(new Event("release-veto")),
          );
      }
      await guard.getByText("Close anyway").click();
      await expect.poll(list).toEqual(urls.filter((url) => url !== target));
      await chrome.evaluate(() => window.oaDesktop?.auth.signOut());
      expect(existsSync(join(userDataDir, "workspace-tabs.json"))).toBe(false);
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("P37 restores a hidden window, reuses exact tabs and rejects unsafe handoffs", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-links-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const chrome = await getChromeWindow(app);
      await signInToMock(app, chrome, mock.origin);
      await app.evaluate(({ BrowserWindow, shell }) => {
        BrowserWindow.getAllWindows()[0].hide();
        const external: string[] = [];
        (globalThis as { externalUrls?: string[] }).externalUrls = external;
        shell.openExternal = async (url: string) => {
          external.push(url);
        };
      });
      const target = `${mock.origin}/a/first?view=1&mode=read#note`;
      await deliverLink(app, "second-instance", target);
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([target]);
      const tabs = () =>
        chrome.evaluate(async () => {
          const snapshot =
            (await window.oaDesktop?.tabs.list()) as TabBarSnapshot;
          return [...snapshot.visibleTabs, ...snapshot.overflowTabs].map(
            ({ id, url }) => ({ id, url }),
          );
        });
      const first = await tabs();
      expect(first.map((tab) => tab.url)).toEqual([target]);
      await deliverLink(app, "open-url", `${mock.origin}/`);
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([`${mock.origin}/`]);
      await deliverLink(app, "open-url", target);
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([target]);
      expect(await tabs()).toEqual(first);
      const other = `${target}2`;
      await deliverLink(app, "second-instance", other);
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([other]);
      const before = await tabs();
      expect(before.map((tab) => tab.url)).toEqual([target, other]);
      for (const url of [
        "https://other.example/a/secret",
        "javascript:alert(1)",
        "data:text/html,test",
        "file:///inbox",
        "http://example.org/inbox",
        `${mock.origin.replace("://", "://user:pass@")}/inbox`,
        `${mock.origin}/api/me`,
        `${mock.origin}/a/%2e%2e/inbox`,
      ]) {
        await captureLinkNotice(app);
        await deliverLink(app, "open-url", url);
        expect(await linkNotice(app)).toContain(
          url.startsWith("https:") ? "another workspace" : "a workspace page",
        );
        expect(await visibleWorkspaceUrls(app)).toEqual([other]);
        expect(await tabs()).toEqual(before);
      }
      expect(
        await app.evaluate(
          () => (globalThis as { externalUrls?: string[] }).externalUrls,
        ),
      ).toEqual([]);
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("P37 holds cold-launch argv until interactive sign-in and lands directly on the requested page", async () => {
    const mock = await startMockServer({ secureCookie: true });
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-link-argv-"));
    const target = "https://workspace.test/inbox?filter=mine#first";
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
      initialLink: handoff(target),
    });
    try {
      const win = await getChromeWindow(app);
      await routeTestWorkspace(app, mock.origin);
      await win.getByText("Sign in", { exact: true }).click();
      await win.getByLabel("Workspace name or website").fill("workspace.test");
      expect(await visibleWorkspaceUrls(app)).toEqual([]);
      await win.getByRole("button", { name: "Continue in browser" }).click();
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([target]);
      await expect(win.locator(".oa-tab-home").first()).toBeVisible();
      await expect(win.locator(".oa-onboard-box")).toHaveCount(0);
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("P37 opens cold-launch argv after restoring an authenticated session", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-link-restore-"));
    const launch = (initialLink?: string) =>
      launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
        initialLink,
      });
    let app = await launch();
    try {
      await signInToMock(app, await getChromeWindow(app), mock.origin);
      await app.evaluate(
        ({ session }, partition) =>
          session.fromPartition(partition).cookies.flushStore(),
        serverPartitionFor(mock.origin),
      );
      await app.close();
      const target = `${mock.origin}/folders/project`;
      app = await launch(handoff(target));
      await getChromeWindow(app);
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([target]);
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("P37 discards a pending link on sign-in to a different workspace", async () => {
    const mock = await startMockServer();
    const other = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-link-origin-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const win = await getChromeWindow(app);
      await expect(win.getByText("Welcome to Open Artifacts")).toBeVisible();
      await captureLinkNotice(app);
      await deliverLink(app, "open-url", `${mock.origin}/settings`);
      expect(await linkNotice(app)).toBe("");
      await signInToMock(app, win, other.origin);
      expect(await linkNotice(app)).toContain("another workspace");
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([`${other.origin}/`]);
      await signInToMock(app, win, mock.origin);
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([`${mock.origin}/`]);
      await expect(win.locator(".oa-tab:visible")).toHaveCount(0);
    } finally {
      await app.close();
      await mock.close();
      await other.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("#5118 numbered shortcuts switch tabs from chrome and the focused workspace", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-tab-keys-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const chrome = await getChromeWindow(app);
      await signInToMock(app, chrome, mock.origin);
      const home = `${mock.origin}/`;
      const other = `${mock.origin}/a/other`;
      const visible = () => visibleWorkspaceUrls(app);
      // Exercise Electron's before-input-event on the intended WebContents.
      const press = (url: string, keyCode: string, extra: string[] = []) =>
        app.evaluate(
          ({ webContents }, { url, keyCode, extra }) => {
            const target = webContents
              .getAllWebContents()
              .find((wc: { getURL(): string }) => wc.getURL() === url);
            if (!target) throw new Error(`Missing view for ${url}`);
            target.focus();
            const primary = process.platform === "darwin" ? "meta" : "control";
            for (const type of ["keyDown", "keyUp"] as const)
              target.sendInputEvent({
                type,
                keyCode,
                modifiers: [primary, ...extra],
              });
          },
          { url, keyCode, extra },
        );
      await chrome.evaluate((url) => window.oaDesktop?.tabs.open(url), other);
      await expect.poll(visible).toEqual([other]);
      await chrome.locator(".oa-tab-home").focus();
      await press(chrome.url(), "1");
      await expect.poll(visible).toEqual([home]);
      await expect(chrome.locator(".oa-tab-home")).toHaveAttribute(
        "aria-current",
        "page",
      );

      const workspace = app
        .context()
        .pages()
        .find((p) => p.url() === home);
      if (!workspace) throw new Error("Missing Home view");
      await workspace.evaluate(() => {
        const editor = document.createElement("textarea");
        document.body.append(editor);
        editor.focus();
        editor.addEventListener("keydown", (event) => {
          if (event.code.startsWith("Digit")) {
            editor.value += event.code.slice(-1);
            event.preventDefault();
          }
        });
      });
      for (const n of "123456") await press(home, n, ["alt"]);
      for (const n of "345") await press(home, n, ["shift"]);
      await expect(workspace.locator("textarea")).toHaveValue("123456345");
      await press(home, "5");
      await expect.poll(visible).toEqual([home]);
      await press(home, "9");
      await expect.poll(visible).toEqual([other]);
      await expect(chrome.locator(".oa-tab.active .oa-tab-lbl")).toHaveText(
        "OA Mock Server /a/other",
      );
      const menu = (id: string) =>
        app.evaluate(({ Menu }, id) => {
          const item = Menu.getApplicationMenu()?.getMenuItemById(id);
          if (!item) throw new Error(`Missing menu item ${id}`);
          item.click();
        }, id);
      await menu("oa-tab-1");
      await expect.poll(visible).toEqual([home]);

      // When closing a tab exposes a failed page, its recovery card lives
      // in chrome. Switching to it again must not focus the destroyed view.
      const open = (path: string) =>
        chrome.evaluate(
          (url) => window.oaDesktop?.tabs.open(url),
          mock.origin + path,
        );
      const recovery = chrome.locator(".oa-titlebar[data-failed-tab]");
      await open("/a/offline");
      await expect(recovery).toBeVisible();
      await open("/a/last");
      await expect.poll(visible).toEqual([`${mock.origin}/a/last`]);
      await menu("oa-close");
      await expect(recovery).toBeVisible();
      await captureLinkNotice(app);
      await menu("oa-tab-9");
      await expect(recovery).toBeVisible();
      expect(await linkNotice(app)).toBe("");
      await press(chrome.url(), "1");
      await expect.poll(visible).toEqual([home]);
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("#5115 Find floats over the live page, steps, clears and resets with its tab", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-find-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const chrome = await getChromeWindow(app);
      await signInToMock(app, chrome, mock.origin);
      const homeUrl = `${mock.origin}/`;
      // Electron can expose a visible view before Playwright has attached
      // to its page. Wait for both, including when a new tab replaces Find.
      const pageAt = async (url: string) => {
        let page: Page | undefined;
        await expect
          .poll(() => {
            page = app
              .context()
              .pages()
              .find((p) => p.url() === url);
            return page?.url();
          })
          .toBe(url);
        if (!page) throw new Error(`Missing view for ${url}`);
        await page.waitForLoadState("domcontentloaded");
        return page;
      };
      const home = await pageAt(homeUrl);
      await home.evaluate(() => {
        document.body.style.margin = "0";
        // Match the viewer's flex layout. A taller fixed-height fixture adds
        // a root scrollbar on short displays and moves the page's right edge.
        document.body.innerHTML = `<div class="oa-viewer" style="height:100vh;display:flex;flex-direction:column">
          <header style="height:84px">Viewer controls</header>
          <div class="oa-vmain" style="flex:1;min-height:0;padding-top:90px">
            <button type="button">Clickable page</button>
            <p style="width:max-content">ridge one, ridge two, ridge three</p>
          </div></div>`;
        document.querySelector("button")?.addEventListener("click", () => {
          document
            .querySelector("button")
            ?.setAttribute("aria-pressed", "true");
        });
      });
      const findUrl = "app://desktop/#find";
      const text = home.locator("p");
      const plain = await text.screenshot();
      const highlighted = async () => !(await text.screenshot()).equals(plain);
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([homeUrl]);
      const press = (target: Page, keyCode: string, shift = false) =>
        app.evaluate(
          ({ webContents }, { url, keyCode, shift }) => {
            const contents = webContents
              .getAllWebContents()
              .find((w: { getURL(): string }) => w.getURL() === url);
            if (!contents) throw new Error("Missing Desktop view");
            contents.focus();
            const mod = process.platform === "darwin" ? "meta" : "control";
            for (const type of ["keyDown", "keyUp"]) {
              if (contents.isDestroyed()) break;
              contents.sendInputEvent({
                type,
                keyCode,
                modifiers:
                  keyCode === "Escape" ? [] : shift ? [mod, "shift"] : [mod],
              });
            }
          },
          { url: target.url(), keyCode, shift },
        );
      const open = async (target: Page) => {
        await press(target, "F");
        await expect
          .poll(() => visibleWorkspaceUrls(app))
          .toEqual([target.url(), findUrl]);
        const bar = await pageAt(findUrl);
        const field = bar.getByRole("textbox", { name: "Find in page" });
        await expect(
          bar.getByRole("search", { name: "Find in page" }),
        ).toBeVisible();
        await expect(field).toBeFocused();
        await expect(chrome.locator(".oa-glass-scrim")).toHaveCount(0);
        return { bar, field, count: bar.locator("output") };
      };
      const selection = (bar: Page) =>
        bar
          .locator("input")
          .evaluate((el: HTMLInputElement) =>
            el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0),
          );
      const { bar, field, count } = await open(home);
      await expect(count).toBeEmpty();
      await expect(
        bar.getByRole("button", { name: "Next match" }),
      ).toBeDisabled();
      expect(
        await bar.evaluate(() => [
          typeof window.oaDesktop,
          typeof window.oaTray,
        ]),
      ).toEqual(["undefined", "undefined"]);
      // In offscreen mode every page reports the parent window's innerWidth.
      // Measure the native view that actually controls hit testing and paint.
      const barBounds = () =>
        app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          const child = win.contentView.children.at(-1);
          const box = child.getBounds();
          return [
            win.getContentBounds().width - box.x - box.width,
            box.y,
            box.width,
            box.height,
          ];
        });
      await expect.poll(barBounds).toEqual([12, 40 + 84 + 12, 378, 44]);
      await field.pressSequentially("ridge");
      await expect(count).toHaveText("1 / 3");
      await expect.poll(highlighted).toBe(true);
      await press(bar, "F");
      await expect.poll(() => selection(bar)).toBe("ridge");
      // The comments panel changes the article width without a window resize.
      const panel = (width: number) =>
        home.locator(".oa-vmain").evaluate((el, width) => {
          el.style.width = `calc(100% - ${width}px)`;
        }, width);
      await panel(320);
      await expect.poll(barBounds).toEqual([332, 40 + 84 + 12, 378, 44]);
      await panel(0);
      await expect.poll(barBounds).toEqual([12, 40 + 84 + 12, 378, 44]);
      await expect.poll(() => selection(bar)).toBe("ridge");
      await field.press("Enter");
      await expect(count).toHaveText("2 / 3");
      await field.press("Shift+Enter");
      await expect(count).toHaveText("1 / 3");
      await press(bar, "G", true);
      await expect(count).toHaveText("3 / 3");
      await press(bar, "G");
      await expect(count).toHaveText("1 / 3");
      await bar.getByRole("button", { name: "Next match" }).click();
      await expect(count).toHaveText("2 / 3");
      await bar.getByRole("button", { name: "Previous match" }).click();
      await expect(count).toHaveText("1 / 3");
      const button = home.getByRole("button", { name: "Clickable page" });
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
      await press(home, "G");
      await expect(count).toHaveText("2 / 3");
      await press(home, "F");
      await expect.poll(() => selection(bar)).toBe("ridge");
      await expect(count).toHaveText("2 / 3");
      await field.fill("glacier");
      await expect(count).toHaveText("0 / 0");
      await expect(
        bar.getByRole("button", { name: "Previous match" }),
      ).toBeDisabled();
      await field.fill("ridge");
      await expect(count).toHaveText("1 / 3");
      await field.clear();
      await expect.poll(highlighted).toBe(false);
      await expect(count).toBeEmpty();
      await expect(field).toBeVisible();
      await field.fill("ridge");
      await expect(count).toHaveText("1 / 3");
      await press(bar, "Escape");
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([homeUrl]);
      await expect.poll(() => bar.isClosed()).toBe(true);
      await expect.poll(highlighted).toBe(false);
      const reopened = await open(home);
      await expect.poll(() => selection(reopened.bar)).toBe("ridge");
      await expect(reopened.count).toHaveText("1 / 3");
      await reopened.bar
        .getByRole("button", { name: "Close Find" })
        .click()
        .catch((error) => {
          // Close destroys this renderer before Playwright can ack the click.
          if (!reopened.bar.isClosed()) throw error;
        });
      await expect.poll(() => reopened.bar.isClosed()).toBe(true);
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([homeUrl]);
      await expect.poll(highlighted).toBe(false);
      const again = await open(home);
      await expect(again.count).toHaveText("1 / 3");
      const otherUrl = `${mock.origin}/a/other`;
      await chrome.evaluate(
        (url) => window.oaDesktop?.tabs.open(url),
        otherUrl,
      );
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([otherUrl]);
      await expect.poll(() => again.bar.isClosed()).toBe(true);
      const other = await pageAt(otherUrl);
      const otherSearch = await open(other);
      await expect(otherSearch.field).toHaveValue("");
      await otherSearch.field.fill("glacier");
      await expect(otherSearch.count).toHaveText("0 / 0");
      await chrome.locator(".oa-tab-home").click();
      await expect.poll(() => visibleWorkspaceUrls(app)).toEqual([homeUrl]);
      await expect.poll(() => otherSearch.bar.isClosed()).toBe(true);
      await expect.poll(highlighted).toBe(false);
      const reset = await open(home);
      await expect(reset.field).toHaveValue("");
      // Fractional display scaling can round a 390 DIP request to 391.
      // Check the 10 DIP insets against the actual native content width.
      const narrowWidth = await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        win.setContentSize(390, 740);
        return win.getContentBounds().width;
      });
      await expect(reset.field).toHaveCSS("font-size", "16px");
      await expect
        .poll(barBounds)
        .toEqual([10, 40 + 84 + 10, narrowWidth - 20, 44]);
      await reset.field.fill(
        "A long query that doesn't occur anywhere in the current page",
      );
      await expect(reset.count).toHaveText("0 / 0");
      await expect
        .poll(() =>
          reset.field.evaluate(
            (field) => field.scrollWidth - field.clientWidth - field.scrollLeft,
          ),
        )
        .toBeLessThanOrEqual(1);
      await reset.field.fill("ridge");
      await expect(reset.count).toHaveText("1 / 3");
      await home.evaluate(() => history.pushState({}, "", "/inbox"));
      await expect
        .poll(() => visibleWorkspaceUrls(app))
        .toEqual([`${mock.origin}/inbox`]);
      await expect.poll(() => reset.bar.isClosed()).toBe(true);
      await expect.poll(highlighted).toBe(false);
      await home.evaluate(() => {
        const viewer = document.querySelector<HTMLElement>(".oa-vmain");
        if (!viewer) throw new Error("Missing viewer");
        viewer.style.padding = "0";
        const frame = document.createElement("iframe");
        frame.className = "oa-vframe";
        frame.dataset.painted = "";
        frame.sandbox.add("allow-scripts");
        frame.style.cssText = "width:100%;height:100%;border:0;display:block";
        frame.srcdoc = `<!doctype html><body style="height:1400px">
          <span style="position:absolute;top:450px;right:80px">otter</span>`;
        viewer.replaceChildren(frame);
      });
      const hit = home.frameLocator(".oa-vframe").locator("span");
      await hit.evaluate((el) =>
        el.ownerDocument.defaultView?.scrollTo(0, 429),
      );
      const hitTop = () => hit.evaluate((el) => el.getBoundingClientRect().top);
      await expect.poll(hitTop).toBeCloseTo(21, 0);
      const navigated = await open(home);
      await expect(navigated.field).toHaveValue("");
      await navigated.field.fill("otter");
      await expect(navigated.count).toHaveText("1 / 1");
      await expect.poll(hitTop).toBeGreaterThanOrEqual(10 + 44);
      await expect(navigated.field).toBeFocused();
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("#4659 Back and Forward follow the active tab and native menu", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-history-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const chrome = await getChromeWindow(app);
      await signInToMock(app, chrome, mock.origin);
      const home = app
        .context()
        .pages()
        .find((p) => p.url() === `${mock.origin}/`);
      if (!home) throw new Error("Missing Home view");
      const back = chrome.getByRole("button", { name: "Back", exact: true });
      const forward = chrome.getByRole("button", {
        name: "Forward",
        exact: true,
      });
      const menu = () =>
        app.evaluate(({ Menu }) =>
          ["oa-back", "oa-forward"].map(
            (id) => Menu.getApplicationMenu()?.getMenuItemById(id)?.enabled,
          ),
        );
      await expect(back).toBeDisabled();
      await expect(forward).toBeDisabled();
      await home.evaluate(() =>
        history.pushState({}, "", "/inbox?q=board&page=2"),
      );
      await expect(back).toBeEnabled();
      await home.evaluate(() => history.pushState({}, "", "/a/memo"));
      await expect(home).toHaveURL(/\/a\/memo$/);
      await back.click();
      await expect(home).toHaveURL(/\/inbox\?q=board&page=2$/);
      await expect(forward).toBeEnabled();
      await expect.poll(menu).toEqual([true, true]);
      await forward.click();
      await expect(home).toHaveURL(/\/a\/memo$/);
      await expect(forward).toBeDisabled();
      await home.evaluate(() => window.open("/a/other", "_blank") && undefined);
      await expect(chrome.locator(".oa-tab.active")).toBeVisible();
      await expect(back).toBeDisabled();
      await expect.poll(menu).toEqual([false, false]);
      await chrome.locator(".oa-tab-home").click();
      await expect.poll(menu).toEqual([true, false]);
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]?.emit(
          "app-command",
          {},
          "browser-backward",
        ),
      );
      await expect(home).toHaveURL(/\/inbox\?q=board&page=2$/);
      await expect.poll(menu).toEqual([true, true]);
      await app.evaluate(({ webContents }) => {
        const target = webContents
          .getAllWebContents()
          .find((w: { getURL(): string }) => w.getURL().includes("/inbox?"));
        if (!target) throw new Error("Missing Inbox");
        target.focus();
        const mac = process.platform === "darwin";
        for (const type of ["keyDown", "keyUp"] as const) {
          target.sendInputEvent({
            type,
            keyCode: mac ? "]" : "Right",
            modifiers: [mac ? "meta" : "alt"],
          });
        }
      });
      await expect(home).toHaveURL(/\/a\/memo$/);
      await expect.poll(menu).toEqual([true, false]);
      if (process.platform === "darwin") {
        // Exercise the trusted wheel path in the macOS Electron job.
        await home.mouse.move(70, 80);
        await home.mouse.wheel(-120, 0);
        await expect(home).toHaveURL(/\/inbox\?q=board&page=2$/);
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0]?.emit("swipe", {}, "right"),
        );
        await expect(home).toHaveURL(/\/a\/memo$/);
      }
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("#5227 OOPIF sandboxed iframe 2-finger wheel swipe navigates Back over private MessageChannel", async () => {
    const runtimeDist = join(
      E2E_DIR,
      "..",
      "..",
      "..",
      "packages",
      "runtime",
      "dist",
    );
    const manifestPath = join(runtimeDist, "runtime.manifest.json");
    if (!existsSync(manifestPath)) {
      throw new Error(
        `Missing built @oa/runtime manifest at ${manifestPath}; run pnpm --filter @oa/runtime build first`,
      );
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
      string,
      { file?: string }
    >;
    const entryFile = manifest["src/index.ts"]?.file;
    if (!entryFile || !/^runtime\.[\w-]+\.js$/.test(entryFile)) {
      throw new Error(`Invalid @oa/runtime entry in ${manifestPath}`);
    }
    const nonce = "AbCdEfGhIjKlMnOpQrStUv";
    const contentServer = createServer((req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
      if (/^\/[\w.-]+\.js$/.test(reqPath)) {
        const assetPath = join(runtimeDist, reqPath.slice(1));
        if (!existsSync(assetPath)) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(readFileSync(assetPath));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html><body style="margin:0;height:100vh;background:#fff;">
  <script type="module" src="/${entryFile}"></script>
  <script type="module">
    const nonce = ${JSON.stringify(nonce)};
    const origParent = window.parent;
    const origDataGet = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data").get;
    window.__portLeaked = false;
    window.__untrustedSeen = false;
    window.__hasInstanceTrapped = [];
    window.__synced = false;
    window.__adversarialRan = false;
    window.__frameWheels = [];
    window.addEventListener("wheel", (e) => window.__frameWheels.push({ t: e.isTrusted, c: e.cancelable, dx: e.deltaX }), true);
    const onLate = (e) => {
      const d = origDataGet.call(e);
      if (d && d.t === "swipe.port") {
        if (e.isTrusted) window.__portLeaked = true;
        else window.__untrustedSeen = true;
      }
      if (d && d.t === "e2e.sync") window.__synced = true;
    };
    window.addEventListener("message", onLate, true);
    window.addEventListener("message", onLate);

    // Adversarial checks: synthetic untrusted swipe.port with decoy port,
    // prototype/global tampering, and duplicate hello (worst case: attacker knows nonce).
    const decoy = new MessageChannel();
    window.dispatchEvent(new MessageEvent("message", {
      source: origParent,
      data: { oa: 1, t: "swipe.port", nonce },
      ports: [decoy.port2],
    }));
    Object.defineProperty(MessageEvent.prototype, "data", {
      configurable: true,
      get: () => ({ spoofed: true }),
    });
    Object.defineProperty(MessageEvent.prototype, "source", {
      configurable: true,
      get: () => null,
    });
    Object.defineProperty(MessageEvent.prototype, "ports", {
      configurable: true,
      get: () => [],
    });
    Object.defineProperty(window, "parent", {
      configurable: true,
      get: () => null,
    });
    Event.prototype.stopImmediatePropagation = () => {
      throw new Error("hijacked stop");
    };
    MessagePort.prototype.close = () => {
      throw new Error("hijacked close");
    };
    Object.defineProperty(MessagePort, Symbol.hasInstance, {
      configurable: true,
      value: () => {
        window.__hasInstanceTrapped.push("MessagePort");
        return false;
      },
    });
    Object.defineProperty(EventTarget, Symbol.hasInstance, {
      configurable: true,
      value: (v) => {
        if (v && typeof v === "object" && Object.getPrototypeOf(v) === MessagePort.prototype) {
          window.__hasInstanceTrapped.push("EventTarget");
        }
        return false;
      },
    });
    window.__adversarialRan = true;
    // Duplicate hello (parent must only transfer swipe.port ONCE).
    origParent.postMessage({ oa: 1, type: "hello", protocol: 1, kind: "html", nonce }, "*");
    origParent.postMessage({ oa: 1, type: "hello", protocol: 1, kind: "html", nonce }, "*");
  </script>
  <div id="art">Sandboxed Artifact</div>
</body></html>`);
    });
    await new Promise<void>((resolve) =>
      contentServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const contentOrigin = `http://127.0.0.1:${(contentServer.address() as AddressInfo).port}`;
    const mock = await startMockServer({
      frames: { content: contentOrigin, widget: "http://127.0.0.1:1" },
    });
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-swipe-oopif-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
      // Real (non-OSR) rendering is required so Chromium's Viz compositor
      // hit-tests and routes cross-origin OOPIF wheel events to the iframe.
      headless: false,
    });
    try {
      const chrome = await getChromeWindow(app);
      await signInToMock(app, chrome, mock.origin);
      const home = app
        .context()
        .pages()
        .find((p) => p.url().startsWith(`${mock.origin}/`));
      if (!home) throw new Error("Missing Home view");

      // Push /inbox then /a/artifact so canGoBack is true.
      await home.evaluate(() => history.pushState({}, "", "/inbox"));
      await home.evaluate(() => history.pushState({}, "", "/a/artifact"));
      await expect(home).toHaveURL(/\/a\/artifact$/);
      const back = chrome.getByRole("button", { name: "Back", exact: true });
      await expect(back).toBeEnabled();

      await home.evaluate(() => {
        for (const el of document.querySelectorAll("iframe")) el.remove();
      });
      await home.evaluate(
        ({ src, nonce: loadNonce }) => {
          const w = window as unknown as {
            __swipePortsSent?: number;
            __wheelSamples?: Array<{ cancelable: boolean; deltaX: number }>;
          };
          w.__swipePortsSent = 0;
          w.__wheelSamples = [];
          const frame = document.createElement("iframe");
          frame.className = "oa-vframe";
          frame.setAttribute("sandbox", "allow-scripts");
          frame.style.cssText =
            "position:fixed;inset:0;width:100vw;height:100vh;border:0;";
          let channel: MessageChannel | null = null;
          window.addEventListener("message", (e) => {
            if (
              e.source !== frame.contentWindow ||
              e.origin !== "null" ||
              e.data?.type !== "hello" ||
              e.data?.nonce !== loadNonce
            )
              return;
            if (channel) return;
            channel = new MessageChannel();
            channel.port1.onmessage = (ev) => {
              const d = ev.data;
              if (d?.oa === 1 && d.type === "swipe.wheel") {
                w.__wheelSamples?.push({
                  cancelable: d.cancelable,
                  deltaX: d.deltaX,
                });
                window.dispatchEvent(
                  new CustomEvent("oa-desktop-frame-wheel", {
                    detail: {
                      deltaX: d.deltaX,
                      deltaY: d.deltaY,
                      timeStamp: ev.timeStamp,
                      cancelable: d.cancelable,
                    },
                  }),
                );
              }
            };
            w.__swipePortsSent = (w.__swipePortsSent ?? 0) + 1;
            frame.contentWindow?.postMessage(
              { oa: 1, t: "swipe.port", nonce: loadNonce },
              "*",
              [channel.port2],
            );
            // FIFO sentinel queued strictly after swipe.port so the iframe
            // proves swipe.port was already processed before wheel starts.
            frame.contentWindow?.postMessage({ oa: 1, t: "e2e.sync" }, "*");
          });
          frame.src = `${src}#oa=${loadNonce}`;
          document.body.append(frame);
        },
        { src: `${contentOrigin}/artifact`, nonce },
      );

      const frameEl = home.locator("iframe.oa-vframe");
      await expect(frameEl).toBeAttached();
      const frame = home.frameLocator("iframe.oa-vframe");
      await expect(frame.locator("#art")).toBeVisible();
      await expect
        .poll(() =>
          frame.locator("#art").evaluate(() => {
            const w = window as unknown as {
              __adversarialRan?: boolean;
              __synced?: boolean;
            };
            return w.__adversarialRan === true && w.__synced === true;
          }),
        )
        .toBe(true);
      expect(
        await frame.locator("#art").evaluate(() => {
          const w = window as unknown as {
            __portLeaked?: boolean;
            __untrustedSeen?: boolean;
          };
          return { leaked: w.__portLeaked, untrustedSeen: w.__untrustedSeen };
        }),
      ).toEqual({ leaked: false, untrustedSeen: true });
      expect(
        await home.evaluate(() => {
          return (window as unknown as { __swipePortsSent?: number })
            .__swipePortsSent;
        }),
      ).toBe(1);

      // Wait for two compositor frames inside the OOPIF so Viz commits the
      // cross-origin hit-test region, then dispatch 3 real wheel frames over
      // the OOPIF running the real built @oa/runtime bundle.
      await frame
        .locator("#art")
        .evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
      const box = await frameEl.boundingBox();
      if (!box) throw new Error("Missing OOPIF bounding box");
      await frame.locator("#art").click();
      await home.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await home.mouse.wheel(-40, 0);
      await home.mouse.wheel(-40, 0);
      await home.mouse.wheel(-40, 0);
      await expect(home).toHaveURL(/\/inbox$/);
      const samples = await home.evaluate(() => {
        const w = window as unknown as {
          __wheelSamples?: Array<{ cancelable: boolean; deltaX: number }>;
          __swipePortsSent?: number;
        };
        return {
          samples: w.__wheelSamples,
          portsSent: w.__swipePortsSent,
        };
      });
      const frameInfo = await frame.locator("#art").evaluate(() => ({
        wheels: (window as unknown as { __frameWheels?: unknown[] })
          .__frameWheels,
        leaked: (window as unknown as { __portLeaked?: boolean }).__portLeaked,
        hasInstanceTrapped: (
          window as unknown as { __hasInstanceTrapped?: string[] }
        ).__hasInstanceTrapped,
      }));
      expect({ ...samples, frameInfo }).toEqual({
        portsSent: 1,
        samples: [
          { cancelable: true, deltaX: -40 },
          { cancelable: true, deltaX: -40 },
          { cancelable: true, deltaX: -40 },
        ],
        frameInfo: {
          wheels: [
            { t: true, c: true, dx: -40 },
            { t: true, c: true, dx: -40 },
            { t: true, c: true, dx: -40 },
          ],
          leaked: false,
          hasInstanceTrapped: [],
        },
      });
    } finally {
      await app.close();
      await mock.close();
      await new Promise<void>((resolve) =>
        contentServer.close(() => resolve()),
      );
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("#4659 compact recovery keeps Home, Artifact and the focused picker visible", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-recovery-tabs-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const chrome = await getChromeWindow(app);
      await signInToMock(app, chrome, mock.origin);
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]?.setContentSize(390, 800),
      );
      await expect
        .poll(() => chrome.evaluate(() => window.innerWidth))
        .toBe(390);
      const open = (path: string) =>
        chrome.evaluate(async (url) => {
          await window.oaDesktop?.tabs.open(url);
        }, mock.origin + path);
      await open("/a/first");
      await open("/a/second");
      const home = chrome.locator(".oa-tab-home");
      await home.click();
      await expect(home.locator(".oa-home-compact")).toHaveText(
        "Open Artifacts",
      );
      await open("/a/offline");
      const bar = chrome.locator(".oa-titlebar[data-failed-tab]");
      const tab = bar.locator(".oa-tab.active");
      const picker = bar.locator(".oa-tab-more");
      await expect(bar.locator(".oa-home-compact")).toHaveText("Home");
      await expect(tab.locator(".oa-tab-lbl")).toHaveText("Artifact");
      await expect(bar.locator(".oa-tab-sep")).toBeHidden();
      await chrome.evaluate(() => document.fonts.ready);
      await home.focus();
      await chrome.keyboard.press("Tab");
      await chrome.keyboard.press("Tab");
      await chrome.keyboard.press("Tab");
      await expect(picker).toBeFocused();
      await expect(picker).toHaveCSS("outline-offset", "-2px");
      await expect(picker.locator(".oa-more-compact")).toHaveText("+2 ▾");
      await tab.hover();
      await expect(tab.locator(".oa-tab-close")).not.toHaveCSS("opacity", "0");
      expect((await tab.boundingBox())?.width).toBeGreaterThanOrEqual(88);
      const widths = await bar
        .locator(".oa-tab-strip,.oa-home-compact,.oa-tab.active .oa-tab-lbl")
        .evaluateAll((els) => els.map((el) => el.scrollWidth - el.clientWidth));
      expect(widths).toEqual([0, 0, 0]);
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("P12 opens real tabs, tracks SPA and background titles, and hands other origins to the browser", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-tabs-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const chrome = await getChromeWindow(app);
      await signInToMock(app, chrome, mock.origin);
      const home = app
        .context()
        .pages()
        .find((p) => p.url() === `${mock.origin}/`);
      if (!home) throw new Error("Missing Home view");
      await home.evaluate(() => {
        document.body.innerHTML =
          '<a href="/a/first">First</a><a href="/a/second">Second</a><a target="_blank" href="/a/third">Third</a>';
      });
      const snapshot = () =>
        chrome.evaluate(
          async () =>
            (await window.oaDesktop?.tabs.list()) as {
              visibleTabs: { url: string; title: string }[];
              overflowTabs: { url: string; title: string }[];
            },
        );
      await home.getByText("First").click({ modifiers: ["ControlOrMeta"] });
      await expect
        .poll(async () => (await snapshot()).visibleTabs[0]?.title)
        .toBe("OA Mock Server /a/first");
      const first = app
        .context()
        .pages()
        .find((p) => p.url().endsWith("/a/first"));
      if (!first) throw new Error("Missing app tab");
      await chrome.locator(".oa-tab-home").click();
      await home.getByText("Second").click({ button: "middle" });
      await expect
        .poll(async () => (await snapshot()).visibleTabs.length)
        .toBe(2);
      await chrome.locator(".oa-tab-home").click();
      await home.getByText("Third").click();
      await expect
        .poll(async () => (await snapshot()).visibleTabs.length)
        .toBe(3);
      await first.evaluate(() => {
        history.pushState({}, "", "/a/changed#section");
        document.title = "Updated in background";
      });
      await expect
        .poll(async () => (await snapshot()).visibleTabs[0])
        .toMatchObject({
          title: "Updated in background",
          url: `${mock.origin}/a/changed#section`,
        });
      for (let n = 4; n <= 6; n++) {
        await home.evaluate((i) => {
          window.open(`/a/${i}`, "_blank");
        }, n);
        await expect
          .poll(async () => {
            const tabs = await snapshot();
            return [...tabs.visibleTabs, ...tabs.overflowTabs][n - 1]?.title;
          })
          .toBe(`OA Mock Server /a/${n}`);
      }
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]?.setContentSize(390, 800),
      );
      await expect(chrome.locator(".oa-tab:visible")).toHaveCount(0);
      await expect(chrome.locator(".oa-more-compact")).toBeVisible();
      await expect(chrome.locator(".oa-more-compact")).toHaveText("+6 ▾");
      await chrome.locator(".oa-tab-more").click();
      const menu = chrome.getByRole("dialog", { name: "Open Tabs (6)" });
      await expect(chrome.locator(".oa-tab-backdrop")).toBeVisible();
      await expect(menu.getByText("Updated in background")).toBeVisible();
      await expect(menu.getByText("OA Mock Server /a/6")).toBeVisible();
      await menu.getByText("Updated in background").click();
      await expect(chrome.locator(".oa-tab.active .oa-tab-lbl")).toHaveText(
        "Updated in background",
      );
      await expect(chrome.locator(".oa-tab-backdrop")).toHaveCount(0);
      await app.evaluate(({ shell }) => {
        shell.openExternal = async (url: string) => {
          Object.assign(globalThis, { externalURL: url });
        };
      });
      await home.evaluate(() => {
        window.open("https://example.org/out");
      });
      await expect
        .poll(() => app.evaluate(() => Reflect.get(globalThis, "externalURL")))
        .toBe("https://example.org/out");
      expect((await snapshot()).overflowTabs).toHaveLength(1);
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("2. enforces two-partition isolation (persist:oa-servers vs persist:oa-local-pages), workspace-only bridge, and blocks off-origin/file:// nav", async () => {
    const mock = await startMockServer();
    const previewServer = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Local Preview</title></head><body><h1>Preview</h1></body></html>",
      );
    });
    await new Promise<void>((resolve) => {
      previewServer.listen(0, "127.0.0.1", () => resolve());
    });
    const previewOrigin = `http://127.0.0.1:${(previewServer.address() as AddressInfo).port}`;

    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-part-"));
    let app: ElectronApplication | null = null;
    try {
      app = await launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
      });
      const win = await getChromeWindow(app);

      // Home is deliberately unloaded until the Chromium session is installed.
      await signInToMock(app, win, mock.origin);

      // Disallowed origin fails closed via IPC validation; allowed origin opens second tab.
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
          .open("https://evil.example.com/phish")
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
      const connected = app;
      await expect
        .poll(async () =>
          Promise.all(
            connected
              .context()
              .pages()
              .filter((p) => p.url().startsWith(`${mock.origin}/`))
              .map((p) =>
                p.evaluate(
                  () =>
                    (
                      window as unknown as {
                        oaDesktop?: { isDesktop: boolean };
                      }
                    ).oaDesktop?.isDesktop,
                ),
              ),
          ),
        )
        .toEqual([true, true]);

      // Inspect real Chromium sessions, both server WebContentsViews, real nav guard interception,
      // and a real WebContentsView in `persist:oa-local-pages`.
      const partitionReport = await app.evaluate(
        async (
          { BrowserWindow, WebContentsView, session, shell },
          { origin, localOrigin, serverPartition },
        ) => {
          // Capture openExternal calls without opening the host OS browser.
          const openedExternal: string[] = [];
          shell.openExternal = async (u: string) => {
            openedExternal.push(u);
          };

          const bw = BrowserWindow.getAllWindows()[0];
          const children = (bw?.contentView.children ?? []) as Array<{
            webContents: {
              session: unknown;
              getURL(): string;
              isLoading(): boolean;
              once(event: string, fn: (...args: unknown[]) => void): void;
              executeJavaScript(code: string): Promise<unknown>;
            };
          }>;
          const serverSession = session.fromPartition(serverPartition);
          const localSession = session.fromPartition("persist:oa-local-pages");

          for (const child of children) {
            if (child.webContents.isLoading()) {
              await new Promise<void>((resolve) => {
                child.webContents.once("did-finish-load", () => resolve());
              });
            }
          }

          const allUseServerSession = children.every(
            (c) => c.webContents.session === serverSession,
          );
          const preloadsInServerViews = await Promise.all(
            children.map((c) =>
              c.webContents.executeJavaScript(
                "Object.keys(window.oaDesktop).sort()",
              ),
            ),
          );

          // Deterministically verify real renderer-initiated off-origin navigation is intercepted
          // by `will-frame-navigate` (which fires before `will-navigate` in Electron) and prevented.
          const homeView = children[0];
          let offOriginPrevented = false;
          if (homeView) {
            const navEventPromise = new Promise<{
              url: string;
              prevented: boolean;
            }>((resolve) => {
              homeView.webContents.once("will-frame-navigate", (details) => {
                const d = details as {
                  url?: string;
                  defaultPrevented?: boolean;
                };
                resolve({
                  url: String(d.url ?? ""),
                  prevented: Boolean(d.defaultPrevented),
                });
              });
            });
            await homeView.webContents.executeJavaScript(
              'window.location.assign("https://evil.example.com/phish")',
            );
            const evResult = await navEventPromise;
            offOriginPrevented =
              evResult.url === "https://evil.example.com/phish" &&
              evResult.prevented;
          }
          const homeUrlAfterNav = homeView?.webContents.getURL() ?? "";

          // Set cookie in server partition and load a real WebContentsView in `persist:oa-local-pages`.
          await serverSession.cookies.set({
            url: `${origin}/`,
            name: "oa_partition_probe",
            value: "server_only_secret",
          });
          await serverSession.cookies.set({
            url: `${localOrigin}/`,
            name: "oa_cross_partition_probe",
            value: "must_not_leak",
          });

          const localView = new WebContentsView({
            webPreferences: {
              partition: "persist:oa-local-pages",
              contextIsolation: true,
              sandbox: true,
              nodeIntegration: false,
            },
          });
          await localView.webContents.loadURL(`${localOrigin}/preview.html`);
          const localViewCookiesJs =
            await localView.webContents.executeJavaScript("document.cookie");
          const localViewPreload =
            await localView.webContents.executeJavaScript(
              "typeof window.oaDesktop",
            );
          localView.webContents.close();

          const serverCookies = await serverSession.cookies.get({});
          const localCookies = await localSession.cookies.get({});

          return {
            childCount: children.length,
            allUseServerSession,
            preloadsInServerViews,
            offOriginPrevented,
            homeUrlAfterNav,
            openedExternal,
            hasServerProbeCookie: serverCookies.some(
              (c: { name: string }) => c.name === "oa_partition_probe",
            ),
            localCookieCount: localCookies.length,
            localViewCookiesJs,
            localViewPreload,
          };
        },
        {
          origin: mock.origin,
          localOrigin: previewOrigin,
          serverPartition: serverPartitionFor(mock.origin),
        },
      );

      expect(partitionReport.childCount).toBe(2);
      expect(partitionReport.allUseServerSession).toBe(true);
      const methods = [
        "getDesktopSidebarState",
        "isDesktop",
        "notificationStatus",
        "openAgentsPanel",
        "openDesktopSettings",
        "openOnboardingConnect",
        "openPresenter",
        "openSyncedFolders",
        "openTab",
        "pickAndAddFolder",
        "reportSettingsSlot",
        "reportThemePreference",
        "subscribeDesktopSidebarState",
        "testNotification",
        "themePreference",
      ];
      expect(partitionReport.preloadsInServerViews).toEqual([methods, methods]);
      expect(partitionReport.offOriginPrevented).toBe(true);
      expect(partitionReport.homeUrlAfterNav).toBe(`${mock.origin}/`);
      expect(partitionReport.openedExternal).toContain(
        "https://evil.example.com/phish",
      );
      expect(partitionReport.hasServerProbeCookie).toBe(true);
      expect(partitionReport.localCookieCount).toBe(0);
      expect(partitionReport.localViewCookiesJs).toBe("");
      expect(partitionReport.localViewPreload).toBe("undefined");
      // Force a cross-origin document into the very same registered view from
      // main, bypassing normal blocked renderer navigation.
      const offOrigin = await app.evaluate(async ({ BrowserWindow }, url) => {
        const child = BrowserWindow.getAllWindows()[0].contentView
          .children[0] as unknown as {
          webContents: {
            loadURL(url: string): Promise<void>;
            executeJavaScript(code: string): Promise<unknown>;
          };
        };
        await child.webContents.loadURL(url);
        return child.webContents.executeJavaScript("typeof window.oaDesktop");
      }, previewOrigin);
      expect(offOrigin).toBe("undefined");
    } finally {
      if (app) await app.close();
      await mock.close();
      await new Promise<void>((resolve) =>
        previewServer.close(() => resolve()),
      );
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
            USERPROFILE: tmpBusHome,
            SystemRoot: process.env.SystemRoot,
            PATH: "",
          },
          encoding: "utf8",
        },
      );
      assertBundledBusVersion(stdout, resolveDesktopVersion());
    } finally {
      rmSync(tmpBusHome, { recursive: true, force: true });
    }
  });

  test("4. verifies live Quonfig desktop.local_sync flag-off fail-closed vs flag-on real sync in Electron", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-flag-"));
    const syncFolderDir = join(userDataDir, "synced-docs");
    mkdirSync(syncFolderDir, { recursive: true });
    writeFileSync(join(syncFolderDir, "note.md"), "# E2E Live Sync\n", "utf8");
    let app: ElectronApplication | null = null;
    try {
      app = await launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
      });
      const win = await getChromeWindow(app);

      // Stub shell.openExternal (completes local OAuth loopback without launching OS browser)
      // and dialog.showOpenDialog (returns our temp sync folder deterministically).
      await app.evaluate(({ shell, dialog }, folderPath) => {
        shell.openExternal = async (url: string) => {
          await fetch(url, { redirect: "follow" });
        };
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [folderPath],
        });
      }, syncFolderDir);

      // Phase A: desktop.local_sync = false -> pick a real folder, sign in, trigger retry,
      // and verify /api/v1/me is queried without creating a folder or syncing artifacts.
      mock.setLocalSyncFlag(false);
      const phaseA = await win.evaluate(async (origin) => {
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
            folders: {
              pickAndAdd: () => Promise<{
                canceled: boolean;
                folder?: { id: string };
              }>;
              retry: (folderId: string) => Promise<unknown>;
            };
          };
        };
        const res = await w.oaDesktop.auth.startSignIn(origin);
        const status = await w.oaDesktop.auth.status();
        const picked = await w.oaDesktop.folders.pickAndAdd();
        if (picked.folder?.id) {
          await w.oaDesktop.folders.retry(picked.folder.id);
        }
        return { res, status, folderId: picked.folder?.id ?? null };
      }, mock.origin);

      expect(phaseA.res).toEqual({ ok: true, instanceOrigin: mock.origin });
      expect(phaseA.status).toEqual({
        signedIn: true,
        instanceOrigin: mock.origin,
      });
      expect(phaseA.folderId).toBeTruthy();

      // Verify POST /auth/desktop/token Set-Cookie was installed into the instance's isolated partition
      // (and never leaked into `persist:oa-local-pages`), and verify Chromium accepts
      // our production `buildElectronCookieSetDetails` host-only `__Host-oa_session` payload.
      const hostPrefixDetails = buildElectronCookieSetDetails(
        "https://artifacts.example.com",
        {
          name: "__Host-oa_session",
          value: "e2e_host_prefix_probe",
          path: "/",
          httpOnly: true,
          secure: true,
          sameSite: "lax",
          maxAgeSeconds: 3600,
        },
      );
      const mockServerPartition = serverPartitionFor(mock.origin);
      const cookieAfterSignIn = await app.evaluate(
        async ({ session }, { details, partition }) => {
          const serverSession = session.fromPartition(partition);
          const serverCookies = await serverSession.cookies.get({
            name: "oa_session",
          });
          const localCookies = await session
            .fromPartition("persist:oa-local-pages")
            .cookies.get({});

          await serverSession.cookies.set(details);
          const hostPrefixStored = await serverSession.cookies.get({
            url: details.url,
            name: details.name,
          });
          await serverSession.cookies.remove(details.url, details.name);
          const hostPrefixAfterRemove = await serverSession.cookies.get({
            url: details.url,
            name: details.name,
          });

          return {
            serverCookies: serverCookies.map(
              (c: {
                name: string;
                value: string;
                path?: string;
                httpOnly?: boolean;
              }) => ({
                name: c.name,
                value: c.value,
                path: c.path,
                httpOnly: c.httpOnly,
              }),
            ),
            localCookieCount: localCookies.length,
            hostPrefixStored: hostPrefixStored.map(
              (c: {
                name: string;
                value: string;
                path?: string;
                httpOnly?: boolean;
                secure?: boolean;
                hostOnly?: boolean;
              }) => ({
                name: c.name,
                value: c.value,
                path: c.path,
                httpOnly: c.httpOnly,
                secure: c.secure,
                hostOnly: c.hostOnly,
              }),
            ),
            hostPrefixAfterRemoveCount: hostPrefixAfterRemove.length,
          };
        },
        { details: hostPrefixDetails, partition: mockServerPartition },
      );
      expect(cookieAfterSignIn.serverCookies).toEqual([
        {
          name: "oa_session",
          value: "e2e_live_web_cookie",
          path: "/",
          httpOnly: true,
        },
      ]);
      expect(cookieAfterSignIn.localCookieCount).toBe(0);
      expect(cookieAfterSignIn.hostPrefixStored).toEqual([
        {
          name: "__Host-oa_session",
          value: "e2e_host_prefix_probe",
          path: "/",
          httpOnly: true,
          secure: true,
          hostOnly: true,
        },
      ]);
      expect(cookieAfterSignIn.hostPrefixAfterRemoveCount).toBe(0);

      // Wait for at least 2 /api/v1/me checks (sign-in + retry) so the runtime has definitely
      // processed the flag=false responses, and confirm zero sync requests fired.
      await mock.waitForMeRequestCount(2);
      expect(mock.meRequests[0]?.authHeader).toBe("Bearer tok_e2e_live");
      expect(mock.syncRequests.length).toBe(0);

      // Phase B: enabling sync provisions a folder before listing and publishing.
      mock.setLocalSyncFlag(true);
      const retry = () =>
        win.evaluate(
          (folderId) => window.oaDesktop?.folders.retry?.(folderId),
          phaseA.folderId as string,
        );
      await retry();
      await mock.waitForSyncRequestCount(3);
      const authHeader = "Bearer tok_e2e_live";
      const listing = {
        method: "GET",
        path: "/api/v1/artifacts",
        folderId: MOCK_FOLDER_ID,
        authHeader,
      };
      expect(mock.syncRequests.slice(0, 3)).toEqual([
        { method: "POST", path: "/api/v1/folders", authHeader },
        listing,
        { ...listing, method: "POST" },
      ]);

      // A second pass must read the published page back in the same folder.
      await retry();
      await mock.waitForSyncRequestCount(4);
      expect(mock.syncRequests[3]).toEqual(listing);
      await expect
        .poll(() => win.evaluate(() => window.oaDesktop?.folders.list()))
        .toMatchObject([
          { id: phaseA.folderId, status: "synced", syncedCount: 1 },
        ]);

      // Phase C: sign out revokes the server session via POST /auth/logout,
      // clears the web session cookie from `persist:oa-servers`, and preserves
      // the saved instanceOrigin on auth.status().
      const statusAfterSignOut = await win.evaluate(async () => {
        const w = window as unknown as {
          oaDesktop: {
            auth: {
              signOut: () => Promise<unknown>;
              status: () => Promise<{
                signedIn: boolean;
                instanceOrigin: string | null;
              }>;
            };
          };
        };
        await w.oaDesktop.auth.signOut();
        return w.oaDesktop.auth.status();
      });
      expect(mock.logoutRequests).toEqual([
        {
          cookie: "oa_session=e2e_live_web_cookie",
          xOaRequest: "1",
          origin: mock.origin,
        },
      ]);
      expect(statusAfterSignOut).toEqual({
        signedIn: false,
        instanceOrigin: mock.origin,
      });
      const cookiesAfterSignOut = await app.evaluate(
        async ({ session }, partition) => {
          return session
            .fromPartition(partition)
            .cookies.get({ name: "oa_session" });
        },
        mockServerPartition,
      );
      expect(cookiesAfterSignOut).toHaveLength(0);
      const diagnostics = readFileSync(
        join(userDataDir, "home", ".oa-bus", "logs", "desktop.log"),
        "utf8",
      );
      expect(diagnostics).toContain("sync synced");
      expect(diagnostics).toContain("sync stopped");
      expect(diagnostics).not.toMatch(
        /tok_e2e_live|mock_e2e_auth_code|e2e_live_web_cookie|note\.md|synced-docs|E2E Live Sync/,
      );
    } finally {
      if (app) await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("P55 opens the last synced Doc after a cold launch offline", async () => {
    const mock = await startMockServer();
    mock.setLocalSyncFlag(true);
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-cache-"));
    const folder = join(userDataDir, "Product Specs");
    mkdirSync(folder);
    const file = join(folder, "Quarterly plan.md");
    const text =
      "This note is only available as a local copy.\n\n".repeat(40) +
      "End of document.\n";
    writeFileSync(file, text);
    const launch = () =>
      launchDesktopForTest({ homeOrigin: mock.origin, userDataDir });
    let app: ElectronApplication | null = null;
    try {
      app = await launch();
      const win = await getChromeWindow(app);
      await signInToMock(app, win, mock.origin);
      await app.evaluate(({ dialog }, dir) => {
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [dir],
        });
      }, folder);
      await win.evaluate(() => window.oaDesktop?.folders.pickAndAdd());
      await expect
        .poll(() => win.evaluate(() => window.oaDesktop?.app.cachedDocs?.()))
        .toEqual([
          {
            artifactId: "art_e2e_1",
            name: "Quarterly plan.md",
            folder: "Product Specs",
          },
        ]);
      // P56 exposes the binding, never the filename, cache body or parent path.
      const workspace = app
        .context()
        .pages()
        .find((p) => p.url() === `${mock.origin}/`);
      if (!workspace) throw new Error("Missing Home view");
      await expect
        .poll(() =>
          workspace.evaluate(async () => {
            const api = (window as unknown as { oaDesktop?: WorkspaceBridge })
              .oaDesktop;
            return (await api?.getDesktopSidebarState())?.folders;
          }),
        )
        .toEqual([
          {
            id: expect.stringMatching(/^fld_[a-z0-9]+$/),
            name: "Product Specs",
            status: "synced",
            syncedCount: 1,
            syncedArtifactIds: ["art_e2e_1"],
            syncExplanation: "Changes sync automatically.",
          },
        ]);
      await app.evaluate(
        ({ session }, partition) =>
          session.fromPartition(partition).cookies.flushStore(),
        serverPartitionFor(mock.origin),
      );
      await app.close();
      app = null;
      await mock.close();
      writeFileSync(file, "Unsynced local edits");
      app = await launch();
      const offline = await getChromeWindow(app);
      const row = offline.getByRole("button", { name: /Quarterly plan/ });
      const home = offline.getByRole("button", {
        name: "Workspace",
        exact: true,
      });
      const reader = offline.getByRole("article", {
        name: "Quarterly plan.md",
      });
      const banner = offline
        .getByRole("status")
        .filter({ hasText: "Read-only" });
      const back = offline.getByRole("button", { name: "Back to Home" });
      for (const width of [1280, 390]) {
        await app.evaluate(({ BrowserWindow }, width) => {
          BrowserWindow.getAllWindows()[0]?.setContentSize(width, 800);
        }, width);
        await expect
          .poll(() => offline.evaluate(() => window.innerWidth))
          .toBe(width);
        await expect(home).toBeVisible();
        await row.focus();
        await row.press("Enter");
        await expect(reader).toBeFocused();
        await expect(home).toBeVisible();
        await expect(reader.locator(".oa-offline-text")).toHaveText(text);
        await expect(offline.locator("[contenteditable=true]")).toHaveCount(0);
        const initialBanner = await banner.boundingBox();
        if (width === 390) {
          expect(initialBanner?.height).toBeLessThanOrEqual(52);
          const labelLines = await back.evaluate((button) => {
            const range = document.createRange();
            range.selectNodeContents(button);
            return range.getClientRects().length;
          });
          expect(labelLines).toBe(1);
        }
        // On macOS the first End can leave the newly focused reader at 0.
        // Retry the key only until scrolling starts, then let it settle.
        await expect
          .poll(async () => {
            const top = await reader.evaluate((node) => node.scrollTop);
            if (top === 0) await offline.keyboard.press("End");
            return top;
          })
          .toBeGreaterThan(0);
        // At 125% display scaling the rounded heights can leave a 1.4px gap.
        await expect
          .poll(() =>
            reader.evaluate((node) =>
              Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop),
            ),
          )
          .toBeLessThanOrEqual(2);
        expect(
          await offline.evaluate(
            () =>
              document.documentElement.scrollHeight === window.innerHeight &&
              window.scrollY === 0,
          ),
        ).toBe(true);
        expect(await banner.boundingBox()).toEqual(initialBanner);
        await expect(home).toBeInViewport();
        await expect(back).toBeInViewport();
        await back.click();
        await expect(row).toBeFocused();
      }
      await expect(
        offline.getByRole("button", { name: "Try again" }),
      ).toBeVisible();
      expect(readFileSync(file, "utf8")).toBe("Unsynced local edits");
    } finally {
      if (app) await app.close();
      if (mock.server.listening) await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("skipped filenames stay beside their safety reasons at 390px", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-skip-"));
    const folder = join(userDataDir, "docs");
    const names = [".env.local", `.env.${"x".repeat(90)}`];
    mkdirSync(folder);
    for (const name of names) writeFileSync(join(folder, name), "");
    let app: ElectronApplication | null = null;
    try {
      app = await launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
      });
      const win = await getChromeWindow(app);
      await signInToMock(app, win, mock.origin);
      await app.evaluate(({ BrowserWindow, dialog }, path) => {
        BrowserWindow.getAllWindows()[0]?.setContentSize(390, 800);
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [path],
        });
      }, folder);
      await expect.poll(() => win.evaluate(() => window.innerWidth)).toBe(390);
      await win.evaluate(() => window.oaDesktop?.folders.pickAndAdd());
      await win.keyboard.press(
        process.platform === "darwin" ? "Meta+k" : "Control+k",
      );
      await win.getByRole("option", { name: /docs/ }).click();
      const reasons = win.getByText(
        "Skipped for safety (contains secrets or system files)",
        { exact: true },
      );
      await expect(reasons).toHaveCount(names.length);
      for (const name of names) {
        const bounds = await win
          .getByText(name, { exact: true })
          .evaluate((file) => {
            const reason = file.nextElementSibling as HTMLElement;
            const left = file.getBoundingClientRect();
            const right = reason.getBoundingClientRect();
            return {
              sameLine: left.top === right.top && left.right < right.left,
              fits:
                right.right <= window.innerWidth &&
                file.scrollWidth <= file.clientWidth &&
                reason.scrollWidth <= reason.clientWidth,
            };
          });
        expect(bounds, name).toEqual({ sameLine: true, fits: true });
      }
    } finally {
      if (app) await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("Continue in browser lands on setup before opening the workspace", async () => {
    const mock = await startMockServer({ secureCookie: true });
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-first-run-"));
    const homeDir = join(userDataDir, "home");
    mkdirSync(join(homeDir, ".cursor"), { recursive: true });
    writeFileSync(join(homeDir, ".cursor", "mcp.json"), "{}\n");
    const broken = join(homeDir, ".claude.json");
    writeFileSync(broken, "{broken");
    let app: ElectronApplication | null = null;
    try {
      app = await launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
        homeDir,
      });
      const win = await getChromeWindow(app);
      await routeTestWorkspace(app, mock.origin);

      const shortcut = process.platform === "darwin" ? "Meta+k" : "Control+k";
      await win.getByText("Sign in", { exact: true }).click();
      await win.getByLabel("Workspace name or website").fill("workspace.test");
      await win.keyboard.press(shortcut);
      await win.getByRole("button", { name: "Continue in browser" }).click();
      await expect(
        win.getByRole("heading", { name: "Connect your AI apps", exact: true }),
      ).toBeVisible();
      await expect(win.locator(".oa-onboard-box")).toHaveCount(1);
      await expect(win.getByRole("button", { name: /Choose/ })).toHaveCount(0);
      await expect(
        win.getByRole("button", { name: "Switch workspace" }),
      ).toBeVisible();
      const disclosure = win.getByRole("button", {
        name: "Show all supported apps",
      });
      await disclosure.press("Enter");
      await expect(disclosure).toHaveCount(0);
      await win.getByRole("button", { name: "Set up Pi" }).click();
      const retryPi = win.getByRole("button", { name: "Re-check Pi" });
      await expect(retryPi).toBeFocused();
      await retryPi.press("Enter");
      await expect(
        win.getByRole("button", { name: "Try again Pi" }),
      ).toBeFocused();
      await win.getByRole("button", { name: "Hide other apps" }).click();
      const repair = win
        .locator("[data-setup-row]", { hasText: "Claude Code" })
        .getByText(/Nothing was changed/);
      await expect(repair).toContainText("Nothing was changed.");
      expect(readFileSync(broken, "utf8")).toBe("{broken");
      writeFileSync(broken, "{}");
      await win.getByRole("button", { name: "Re-check", exact: true }).click();
      await expect(repair).toHaveCount(0);
      await expect(
        win
          .locator("[data-setup-row]", { hasText: "Claude Code" })
          .getByRole("switch"),
      ).toBeVisible();
      await win.getByRole("button", { name: /Open Workspace/ }).click();
      await expect(win.locator(".oa-tab-home").first()).toBeVisible();
      await expect(win.getByRole("dialog", { name: "Quick Open" })).toHaveCount(
        0,
      );
      // Restoring an existing session should go straight to the workspace.
      await win.reload();
      await expect(win.locator(".oa-tab-home").first()).toBeVisible();
    } finally {
      if (app) await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("#4747 Agents drops a reviewed repair when Re-check finds an external fix", async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-redetect-"));
    const homeDir = join(userDataDir, "home");
    const cursor = join(homeDir, ".cursor", "mcp.json");
    mkdirSync(dirname(cursor), { recursive: true });
    writeFileSync(cursor, "{broken");
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
      homeDir,
    });
    try {
      const win = await getChromeWindow(app);
      await signInToMock(app, win, mock.origin);
      const home = app
        .context()
        .pages()
        .find((p) => p.url() === `${mock.origin}/`);
      if (!home) throw new Error("Missing Home");
      await home.evaluate(() =>
        (
          window as unknown as { oaDesktop: WorkspaceBridge }
        ).oaDesktop.openAgentsPanel(),
      );
      const panel = win.locator(".settings-pane");
      const row = panel.locator('[data-setup-row="cursor"]');
      const review = row.getByRole("button", { name: "Back up & fix" });
      const confirm = row
        .getByRole("group")
        .getByRole("button", { name: "Back up & fix" });
      const redetect = panel.getByRole("button", {
        name: "Re-check",
        exact: true,
      });
      await panel
        .getByRole("button", { name: "Show all supported apps" })
        .click();
      if (process.platform === "win32") {
        const row = panel.locator('[data-setup-row="t3code"]');
        await expect(row.getByText("Unavailable on Windows")).toBeVisible();
        await expect(row).toContainText(
          "Run T3 Code and oa-bus together on Linux or macOS.",
        );
        await expect(row.locator("button, [role=alert]")).toHaveCount(0);
      } else {
        await panel.getByRole("button", { name: "Set up T3 Code" }).click();
        mkdirSync(join(homeDir, ".t3"), { recursive: true });
        await panel.getByRole("button", { name: "Re-check T3 Code" }).click();
        const t3 = panel.locator('.oa-app-group [data-setup-row="t3code"]');
        await expect(
          t3.getByRole("button", { name: "Set up T3 Code" }),
        ).toBeFocused();
        await expect(t3.getByRole("switch")).toHaveCount(0);
        await t3.getByRole("button", { name: "Set up T3 Code" }).click();
        await expect(t3).toContainText("Install CLI tools");
        await expect(t3.getByText("Re-check T3 Code")).toHaveCount(0);
        const done = t3.getByRole("button", { name: "Done" });
        await expect(done).toBeFocused();
        await done.press("Enter");
        await expect(
          t3.getByRole("button", { name: "Set up T3 Code" }),
        ).toBeFocused();
      }
      await panel.getByRole("button", { name: "Hide other apps" }).click();
      await review.click();
      await expect(confirm).toBeVisible();

      const fixed = JSON.stringify({
        mcpServers: { local: { command: "local" } },
      });
      writeFileSync(cursor, fixed);
      mkdirSync(join(homeDir, ".codex"));
      await redetect.click();
      await expect(panel.locator('[data-setup-row="codex"]')).toBeVisible();
      await expect(confirm).toHaveCount(0);
      await expect(row.getByRole("switch")).toBeVisible();
      expect(readFileSync(cursor, "utf8")).toBe(fixed);
      expect(readdirSync(dirname(cursor))).toEqual(["mcp.json"]);

      // Later damage requires a new review, even with the original bytes.
      writeFileSync(cursor, "{broken");
      await redetect.click();
      await expect(review).toBeVisible();
      await expect(confirm).toHaveCount(0);
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("#4778 preserves linked developer sessions and never promotes untested legacy entries", async () => {
    test.skip(
      process.platform !== "darwin",
      "Uses a macOS profile and Unix socket",
    );
    const agents = ["codex", "antigravity", "claude-code"].map((kind) => ({
      kind,
      name: kind,
      machine: "CLI",
      state: "live",
    }));
    const mock = await startMockServer({
      agents: agents.map((agent) => ({
        ...agent,
        namespace: "repo",
        machineLabel: "CLI",
        machineId: "A".repeat(16),
        linked: true,
      })),
    });
    const userDataDir = realpathSync(mkdtempSync("/tmp/oa-mix-"));
    const homeDir = join(userDataDir, "home");
    const busHome = join(homeDir, ".oa-bus");
    mkdirSync(busHome, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(busHome, "machine.json"),
      JSON.stringify({
        hub: mock.origin,
        label: "CLI",
        machine_token: `oa_machine_${"B".repeat(32)}`,
      }),
      { mode: 0o600 },
    );
    const daemon = createSocketServer((socket) =>
      socket.once("data", () => {
        socket.end(
          `${JSON.stringify({ v: 1, id: "status", type: "status", pid: process.pid, version: "0.497.0", label: "CLI", machine_id: "", hub: "connected", namespaces: [{ namespace: "repo", agents }], claude_sessions: [{ name: "claude-code", cwd: homeDir, state: "linked" }] })}\n`,
        );
      }),
    );
    daemon.listen(daemonSocketPath(busHome));
    await once(daemon, "listening");
    const direct = { type: "http", url: `${mock.origin}/mcp`, timeout: 10000 };
    const proxy = {
      command: join(busHome, "bin/node"),
      args: [
        join(busHome, "bin/dist/index.js"),
        "mcp-artifacts",
        "--instance",
        mock.origin,
      ],
    };
    const originals = new Map<string, string>();
    for (const id of [
      "codex",
      "antigravity",
      "claude-code",
      "vscode",
    ] as const) {
      const file = resolveConnectorConfigPath(id, "darwin", {
        homeDir,
      }) as string;
      mkdirSync(dirname(file), { recursive: true });
      const data =
        id === "codex"
          ? stringifyToml({ mcp_servers: { "open-artifacts": proxy } })
          : JSON.stringify({
              [id === "vscode" ? "servers" : "mcpServers"]: {
                "open-artifacts": id === "antigravity" ? proxy : direct,
              },
            });
      writeFileSync(file, data);
      originals.set(file, data);
    }
    let app: ElectronApplication | undefined;
    try {
      app = await launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
        homeDir,
        withBus: true,
      });
      const win = await getChromeWindow(app);
      await signInToMock(app, win, mock.origin);
      await openSetup(win);
      expect(await win.getByRole("switch").count()).toBe(4);
      await expect(
        win.locator("[data-setup-row]").getByText("Connected"),
      ).toHaveCount(0);
      for (const [file, original] of originals)
        expect(readFileSync(file, "utf8")).toBe(original);
      const row = win.locator('[data-setup-row="vscode"]');
      await row.getByRole("switch").click();
      await expect(row.getByRole("alert")).toBeVisible();
      const file = resolveConnectorConfigPath("vscode", "darwin", {
        homeDir,
      }) as string;
      const saved = JSON.parse(readFileSync(file, "utf8")).servers[
        "open-artifacts"
      ];
      expect(saved.args.slice(-2)).toEqual(["--instance", mock.origin]);
      expect(saved).not.toHaveProperty("url");
      await expect(row.getByText("Connected")).toHaveCount(0);
    } finally {
      await app?.close();
      daemon.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  // Clean and CLI-owned enrollments run against the real Worker and daemon
  // on all platforms in tests/desktop-real/e2e/real/one-click.real.spec.ts.
  test("A3 signs in with a bundled daemon and keeps failed Cursor setup removable without changing its sibling", async () => {
    const mock = await startMockServer();
    const userDataDir = realpathSync(mkdtempSync(join(tmpdir(), "oa-a3-")));
    const homeDir = join(userDataDir, "home");
    const cursor = join(homeDir, ".cursor", "mcp.json");
    const sibling = { filesystem: { command: "local" } };
    mkdirSync(dirname(cursor), { recursive: true });
    writeFileSync(cursor, JSON.stringify({ mcpServers: sibling }));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
      homeDir,
      withBus: true,
    });
    try {
      const win = await getChromeWindow(app);
      expect(
        realpathSync(await app.evaluate(({ app }) => app.getPath("home"))),
      ).toBe(homeDir);
      const bus = () =>
        win.evaluate(async () => {
          if (!window.oaDesktop) throw new Error("Missing Desktop bridge");
          const status = (await window.oaDesktop.app.status()) as {
            busStatus: { state: string; pid: number };
          };
          return status.busStatus;
        });
      expect((await bus()).state).toBe("stopped");
      await signInToMock(app, win, mock.origin);
      await expect
        .poll(async () => (await bus()).state, { timeout: 15000 })
        .toBe("running");
      const pid = (await bus()).pid;
      const machine = join(homeDir, ".oa-bus", "machine.json");
      expect(existsSync(machine)).toBe(true);
      const home = app
        .context()
        .pages()
        .find((p) => p.url() === `${mock.origin}/`);
      if (!home) throw new Error("Missing Home");
      const count = () =>
        home.evaluate(
          async () =>
            (
              await (
                window as unknown as { oaDesktop: WorkspaceBridge }
              ).oaDesktop.getDesktopSidebarState()
            ).connectedAppCount,
        );
      await home.evaluate(() =>
        (
          window as unknown as { oaDesktop: WorkspaceBridge }
        ).oaDesktop.openAgentsPanel(),
      );
      const panel = win.locator(".settings-pane");
      const clipboard = () =>
        app.evaluate(({ clipboard }) => clipboard.readText());
      await panel
        .getByRole("button", { name: "Copy connection link" })
        .first()
        .click();
      await expect.poll(clipboard).toBe(`${mock.origin}/mcp`);
      await panel.getByRole("button", { name: "Advanced" }).click();
      await panel.getByRole("button", { name: "Copy MCP config" }).click();
      await expect.poll(clipboard).toContain("mcpServers");
      expect(JSON.parse(await clipboard())).toEqual({
        mcpServers: { "open-artifacts": { url: `${mock.origin}/mcp` } },
      });
      await panel.getByRole("button", { name: "AI apps", exact: true }).click();
      const row = win.locator("[data-setup-row]", { hasText: "Cursor" });
      await expect(row.getByText("Off", { exact: true })).toBeVisible();
      await expect.poll(count).toBe(0);
      await row.getByRole("switch").click();
      await expect(row.getByRole("alert")).toBeVisible();
      const saved = JSON.parse(readFileSync(cursor, "utf8")).mcpServers;
      expect(saved).toMatchObject(sibling);
      expect(saved["open-artifacts"].args.slice(-2)).toEqual([
        "--instance",
        mock.origin,
      ]);
      expect(saved["open-artifacts"]).not.toHaveProperty("url");
      await expect.poll(count).toBe(0);
      await row.getByText("Details").click();
      await row.getByText("Remove setup").click();
      await expect(row.getByRole("alert")).toHaveCount(0);
      expect(JSON.parse(readFileSync(cursor, "utf8")).mcpServers).toEqual(
        sibling,
      );
      await expect.poll(count).toBe(0);
      const back = win.getByRole("button", { name: "← Workspace" });
      await expect(back).toHaveCount(1);
      await panel.getByRole("button", { name: "Advanced" }).click();
      for (const width of [1280, 390]) {
        await app.evaluate(
          ({ BrowserWindow }, w) =>
            BrowserWindow.getAllWindows()[0]?.setContentSize(w, 440),
          width,
        );
        await expect.poll(() => win.evaluate(() => innerWidth)).toBe(width);
        await panel
          .getByRole("button", { name: "Install CLI tools" })
          .scrollIntoViewIfNeeded();
        await expect
          .poll(() =>
            panel.evaluate((list) => ({
              scrolled: list.scrollTop > 0,
              windowTop: window.scrollY,
              titlebarTop: document
                .querySelector(".oa-titlebar")
                ?.getBoundingClientRect().top,
              windowOverflow:
                document.documentElement.scrollHeight - innerHeight,
              listOverflow: list.scrollWidth - list.clientWidth,
            })),
          )
          .toEqual({
            scrolled: true,
            windowTop: 0,
            titlebarTop: 0,
            windowOverflow: 0,
            listOverflow: 0,
          });
        await expect(back).toBeInViewport();
      }
      await back.click();
      await expect(win.locator(".settings-pane")).toHaveCount(0);
      await win.evaluate(() => window.oaDesktop?.auth.signOut());
      expect((await bus()).state).toBe("stopped");
      expect(existsSync(machine)).toBe(false);
      expect(mock.revoked).toEqual([`/api/v1/tokens/${"C".repeat(16)}`]);
      await expect
        .poll(() => {
          try {
            process.kill(pid, 0);
            return false;
          } catch {
            return true;
          }
        })
        .toBe(true);
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("#4747 isolates an unavailable helper and protects settings through recovery", async () => {
    test.skip(
      process.platform === "win32",
      "Uses Unix file modes and a macOS config layout",
    );
    const mock = await startMockServer();
    mock.setLocalSyncFlag(true);
    const userDataDir = realpathSync(mkdtempSync(join(tmpdir(), "oa-repair-")));
    const homeDir = join(userDataDir, "home");
    const support = join(homeDir, "Library/Application Support");
    const claude = join(support, "Claude/claude_desktop_config.json");
    const code = join(support, "Code/User/mcp.json");
    const cursor = join(homeDir, ".cursor/mcp.json");
    const original = "{broken";
    for (const file of [claude, code, cursor]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, file === code ? original : "{}");
    }
    // Exercise both rollback probes through a /var-style alias even on Linux.
    const alias = join(userDataDir, "home-alias");
    symlinkSync(homeDir, alias, "dir");
    const repairPath = (file: string) => join(alias, relative(homeDir, file));
    chmodSync(code, 0);
    const outDir = join(userDataDir, "main");
    await build({
      root: DESKTOP_ROOT,
      configFile: false,
      logLevel: "error",
      ssr: { noExternal: true },
      build: {
        outDir,
        ssr: join(E2E_DIR, "onboarding-entry.ts"),
        target: "node22",
        rollupOptions: {
          external: ["electron", /^node:/],
          output: { entryFileNames: "test.mjs", format: "es" },
        },
      },
    });
    // The workspace adapter is bundled beside main, and Vite clears outDir.
    copyFileSync(
      join(DESKTOP_ROOT, "dist/main/workspace.js"),
      join(outDir, "workspace.js"),
    );
    const launch = () =>
      launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
        homeDir,
        withBus: true,
        onboardingEntry: join(outDir, "test.mjs"),
      });
    let app = await launch();
    try {
      const win = await getChromeWindow(app);
      await signInToMock(app, win, mock.origin);
      await openSetup(win);
      const row = (name: string) =>
        win.locator("[data-setup-row]", { hasText: name });
      const helper = row("Claude Desktop");
      const editor = row("VS Code");
      const backups = () =>
        readdirSync(dirname(code)).filter((name) =>
          name.startsWith("mcp.json.oa-backup"),
        );
      await helper.getByRole("switch").click();
      await expect(editor.getByText(/Couldn’t read/)).toBeVisible();
      await expect(editor.getByText("Back up & fix")).toHaveCount(0);
      await expect(row("Cursor").getByRole("switch")).toBeEnabled();
      // Even with the test workspace unreachable for agent messaging,
      // writing the Claude entry doesn't wait for a hub connection.
      await expect(helper.getByRole("alert")).toBeVisible();
      const entry = JSON.parse(readFileSync(claude, "utf8")).mcpServers[
        "open-artifacts"
      ];
      expect(entry.env.OA_DESKTOP_SETUP).toMatch(/^[a-f0-9-]{36}$/);
      await expect(win.getByText("Setup paused")).toHaveCount(0);
      await expect(win.locator(".oa-onboard-head>.oa-pill")).toHaveText(
        "3 AI apps detected",
      );
      chmodSync(code, 0o600);
      await editor.getByRole("button", { name: "Try again" }).click();
      const review = editor.getByRole("button", { name: "Back up & fix" });
      const confirm = editor
        .getByRole("group")
        .getByRole("button", { name: "Back up & fix" });
      const startReview = () => review.click();
      await startReview();
      await expect(editor.getByText("Cancel")).toBeFocused();
      await win.keyboard.press("Escape");
      await expect(review).toBeVisible();
      await startReview();
      await editor.getByText("Cancel").click();
      await expect(review).toBeVisible();
      expect(backups()).toEqual([]);
      expect(readFileSync(code, "utf8")).toBe(original);
      await startReview();
      writeFileSync(code, "{external edit");
      await confirm.click();
      await expect(editor.getByText(/Another app changed/)).toBeVisible();
      expect(readFileSync(code, "utf8")).toBe("{external edit");
      expect(backups()).toEqual([]);
      await win.getByRole("button", { name: "Re-check" }).click();
      await startReview();
      chmodSync(dirname(code), 0o500);
      try {
        await confirm.click();
        await expect(editor.getByText(/Couldn’t save a backup/)).toBeVisible();
        expect(readFileSync(code, "utf8")).toBe("{external edit");
        expect(backups()).toEqual([]);
      } finally {
        chmodSync(dirname(code), 0o700);
      }
      await startReview();
      await app.evaluate((_, file) => {
        process.env.TEST_REPAIR_FILE = file;
        process.env.TEST_READ_FAILURES = "1";
      }, repairPath(code));
      await confirm.click();
      await expect(
        editor.getByText(/original settings were restored/),
      ).toBeVisible();
      expect(readFileSync(code, "utf8")).toBe("{external edit");
      await expect(editor.getByText("Show backup")).toBeVisible();
      const before = backups();
      await startReview();
      await confirm.click();
      await expect(editor.getByText("Show backup")).toBeVisible();
      await expect(editor.getByRole("alert")).toBeVisible();
      expect(before).toEqual(["mcp.json.oa-backup.orig"]);
      expect(backups()).toEqual(before);
      expect(readFileSync(`${code}.oa-backup.orig`, "utf8")).toBe(
        "{external edit",
      );
      expect(
        JSON.parse(readFileSync(code, "utf8")).servers[
          "open-artifacts"
        ].args.slice(-2),
      ).toEqual(["--instance", mock.origin]);
      expect(readFileSync(cursor, "utf8")).toBe("{}");
      await app.close();
      app = await launch();
      const next = await getChromeWindow(app);
      await expect(next.locator(".oa-tab-home").first()).toBeVisible();
      await openSetup(next);
      await expect(next.getByRole("alert")).toHaveCount(2);
      await expect(next.getByText("Connected")).toHaveCount(0);
      writeFileSync(cursor, "{bad");
      await app.evaluate((_, file) => {
        process.env.TEST_REPAIR_FILE = file;
        process.env.TEST_READ_FAILURES = "2";
      }, repairPath(cursor));
      await next.reload();
      await openSetup(next);
      const broken = next.locator("[data-setup-row]", { hasText: "Cursor" });
      await broken.getByRole("button", { name: "Back up & fix" }).click();
      await broken
        .getByRole("group")
        .getByRole("button", { name: "Back up & fix" })
        .click();
      await expect(broken.getByText(/Couldn’t restore/)).toBeVisible();
      await expect(broken.getByText("Show backup")).toBeVisible();
      await expect(broken.getByText(/were restored/)).toHaveCount(0);
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("5. runs 1-Click Connect onboarding in the real window: isolates unavailable enrollment and file errors, and opens the workspace", async () => {
    const mock = await startMockServer();
    mock.setLocalSyncFlag(true);
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-e2e-onboard-"));
    // Every AI app config this test touches lives in this throwaway home.
    const homeDir = realpathSync(mkdtempSync(join(tmpdir(), "oa-e2e-home-")));
    const cursorConfig = join(homeDir, ".cursor", "mcp.json");
    mkdirSync(dirname(cursorConfig), { recursive: true });
    writeFileSync(cursorConfig, "{}\n", "utf8");
    // Simulate a config becoming unwritable between detection and Connect.
    const codexConfig = join(homeDir, ".codex", "config.toml");
    mkdirSync(dirname(codexConfig), { recursive: true });
    let app: ElectronApplication | null = null;
    try {
      app = await launchDesktopForTest({
        homeOrigin: mock.origin,
        userDataDir,
        homeDir,
      });
      const win = await getChromeWindow(app);

      // Stop before any Connect click unless the app really uses the throwaway home.
      const appHome = await app.evaluate(({ app: a }) => a.getPath("home"));
      expect(realpathSync(appHome)).toBe(homeDir);

      await signInToMock(app, win, mock.origin);

      // Open the onboarding from Quick Open, as a signed-in person would.
      const quickOpen = win.getByRole("combobox").first();
      await win.keyboard.press(
        process.platform === "darwin" ? "Meta+k" : "Control+k",
      );
      await expect(quickOpen).toBeVisible();
      await win
        .getByRole("option", { name: "1-Click Connect Setup" })
        .first()
        .click();
      await expect(
        win.getByRole("heading", {
          name: "Connect your AI apps",
        }),
      ).toBeVisible();

      // One real window: the card has no title bar or buttons of its own.
      const shell = await win.evaluate(() => {
        const bar = document.querySelector(".oa-titlebar");
        const dot = document.querySelector(".oa-ml");
        return {
          main: document.querySelector("main")?.className ?? "",
          titlebars: document.querySelectorAll(".oa-titlebar").length,
          oldCard: document.querySelectorAll(".oa-win.onboard").length,
          card: document.querySelector(".oa-solo-card")?.className ?? "",
          region: bar
            ? getComputedStyle(bar).getPropertyValue("-webkit-app-region")
            : "",
          nativeChrome:
            document.documentElement.getAttribute("data-native-chrome"),
          dotVisibility: dot ? getComputedStyle(dot).visibility : "",
        };
      });
      expect(shell.main).toContain("oa-solo-main");
      expect(shell.titlebars).toBe(1);
      expect(shell.oldCard).toBe(0);
      expect(shell.card).toContain("onboard-full");
      expect(shell.region).toBe("drag");
      if (process.platform === "darwin") {
        // macOS draws the real buttons; the page must not draw a second set.
        expect(shell.nativeChrome).toBe("mac");
        expect(shell.dotVisibility).toBe("hidden");
      }

      // This build deliberately has no bus. Never write an unauthenticated
      // fallback, and leave the other switches available.
      const cursorRow = win.locator('[data-setup-row="cursor"]');
      await cursorRow.getByRole("switch").click();
      await expect(cursorRow.getByRole("alert")).toBeVisible();
      expect(readFileSync(cursorConfig, "utf8")).toBe("{}\n");
      const codexRow = win.locator('[data-setup-row="codex"]');
      mkdirSync(codexConfig);
      await expect(codexRow.getByRole("switch")).toBeEnabled();
      await codexRow.getByRole("switch").click();
      await expect(codexRow.getByText(/Couldn’t read/)).toBeVisible();
      await expect(codexRow.getByText("Back up & fix")).toHaveCount(0);
      await codexRow.getByRole("button", { name: "Try again" }).click();
      await expect(codexRow.getByText(/Couldn’t read/)).toBeVisible();
      await expect(win.locator(".oa-onboard-head>.oa-pill")).toHaveText(
        "2 AI apps detected",
      );
      // On to the workspace.
      await win.getByRole("button", { name: /Open Workspace/ }).click();
      await expect(
        win.getByRole("heading", {
          name: "Connect your AI apps",
        }),
      ).toHaveCount(0);
      await expect(win.locator(".oa-tab-home").first()).toBeVisible();
    } finally {
      if (app) await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

// CI runs this against both the NSIS installation and the extracted ZIP.
const packagedExe = process.env.OA_DESKTOP_WIN_EXE;
if (packagedExe) {
  test("Windows packaged .exe launches, serves bundled oa-bus on a named pipe without Node and quits cleanly", async () => {
    const profile = realpathSync(mkdtempSync(join(tmpdir(), "oa-win-")));
    const busHome = join(profile, "oa-bus");
    let app: ElectronApplication | undefined;
    let busPid: number | undefined;
    let helper: ChildProcess | undefined;
    try {
      // The daemon needs a machine record even to serve local IPC. Use only a
      // dummy identity and a loopback endpoint, with no external hub.
      mkdirSync(busHome);
      writeFileSync(
        join(busHome, "machine.json"),
        JSON.stringify({
          hub: "ws://127.0.0.1:1",
          machine_id: "A".repeat(16),
          machine_token: `oa_machine_${"B".repeat(32)}`,
        }),
        { mode: 0o600 },
      );

      // Remove every spelling of Path before passing the environment to cmd.exe.
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !/^(path|electron_run_as_node)$/i.test(key))
          env[key] = value;
      }
      app = await electron.launch({
        executablePath: realpathSync(packagedExe),
        args: [`--user-data-dir=${profile}`],
        env: { ...env, PATH: "", USERPROFILE: profile, HOME: profile },
        timeout: 20_000,
      });
      const runtime = await app.evaluate(({ app }) => ({
        packaged: app.isPackaged,
        arch: process.arch,
        profile: app.getPath("userData"),
        path: process.env.PATH ?? "",
        version: app.getVersion(),
      }));
      expect(realpathSync(runtime.profile)).toBe(profile);
      expect(runtime).toMatchObject({
        packaged: true,
        arch: "x64",
        path: "",
        version: resolveDesktopVersion(),
      });
      const win = await getChromeWindow(app);
      await expect(win.getByText("Welcome to Open Artifacts")).toBeVisible();
      const status = (await win.evaluate(() =>
        window.oaDesktop?.app.status(),
      )) as { busStatus: { pid: number; state: string; restarts: number } };
      expect(status.busStatus).toMatchObject({ state: "stopped", pid: null });
      // Packaged builds refuse loopback HTTP sign-in. Exercise their exact
      // staged binary in isolation here. Signed-in lifecycle runs above.
      const launcher = join(dirname(packagedExe), "resources", "runtime");
      assertBundledBusVersion(
        execFileSync(
          join(launcher, "node.exe"),
          [join(launcher, "oa-bus.mjs"), "--version"],
          {
            encoding: "utf8",
            env: {
              ...env,
              PATH: "",
              USERPROFILE: profile,
              HOME: profile,
              OA_BUS_HOME: busHome,
            },
            windowsHide: true,
          },
        ),
        runtime.version,
      );
      helper = spawn(
        packagedExe,
        [
          join(dirname(packagedExe), "resources", "runtime", "oa-bus.mjs"),
          "daemon",
        ],
        {
          env: {
            PATH: "",
            USERPROFILE: profile,
            HOME: profile,
            OA_BUS_HOME: busHome,
            ELECTRON_RUN_AS_NODE: "1",
            SystemRoot: process.env.SystemRoot,
          },
          stdio: "ignore",
          windowsHide: true,
        },
      );
      busPid = helper.pid;
      expect(busPid).toBeDefined();

      // A file alone doesn't prove the packaged child is listening. Challenge
      // the pipe and match the responder to the packaged executable.
      await expect(async () => {
        const secret = readPipeSecret(busHome);
        if (!secret) throw new Error("Waiting for the bundled named pipe");
        const nonce = randomBytes(16).toString("hex");
        const reply = await daemonStatus({
          path: windowsDaemonPipePath(busHome, secret),
          nonce,
        });
        expect(verifyPipeStatusProof(secret, nonce, reply.proof)).toBe(true);
        expect(reply.pid).toBe(busPid);
        expect(reply.version).toBe(runtime.version);
      }).toPass({ timeout: 15_000 });
    } finally {
      try {
        if (app) {
          const launcher = app.process();
          await app.close();
          expect(launcher.exitCode).toBe(0);
        }
        helper?.kill();
        if (busPid) {
          const pid = busPid;
          await expect
            .poll(
              () => {
                try {
                  process.kill(pid, 0);
                  return false;
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== "ESRCH")
                    throw error;
                  return true;
                }
              },
              { message: `Bundled daemon ${pid} should exit cleanly` },
            )
            .toBe(true);
        }
      } finally {
        rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  });
}

test("A4 Settings keeps the current session on Back, signs out and clears every tab", async () => {
  const mock = await startMockServer();
  const userDataDir = mkdtempSync(join(tmpdir(), "oa-settings-"));
  const app = await launchDesktopForTest({
    homeOrigin: mock.origin,
    userDataDir,
  });
  try {
    const win = await getChromeWindow(app);
    await signInToMock(app, win, mock.origin);
    await win.evaluate(
      (url) => window.oaDesktop?.tabs.open(url),
      `${mock.origin}/a/old`,
    );
    await win.keyboard.press(
      process.platform === "darwin" ? "Meta+k" : "Control+k",
    );
    await win.getByRole("option", { name: "Desktop Settings" }).first().click();
    await win.getByRole("button", { name: "Advanced" }).click();
    await win.getByText("Copy MCP config").click();
    await expect(win.getByText("MCP config copied.")).toBeVisible();
    expect(
      await app.evaluate(({ clipboard }) => clipboard.readText()),
    ).toContain(`${mock.origin}/mcp`);
    await win
      .getByRole("button", { name: "Switch workspace", exact: true })
      .click();
    await win.getByLabel("Workspace address").fill("workspace.test");
    await app.evaluate(({ shell }) => {
      shell.openExternal = async () => {};
    });
    await win.getByRole("button", { name: "Continue in browser" }).click();
    await expect(
      win.getByText("Waiting for sign-in in your browser..."),
    ).toBeVisible();
    await win.getByRole("button", { name: /Back to/ }).click();
    expect(
      await win.evaluate(() => window.oaDesktop?.tabs.list()),
    ).toMatchObject({
      visibleTabs: [{ url: `${mock.origin}/a/old` }],
    });
    await expect(
      win
        .getByRole("region", { name: "Settings" })
        .getByText(new URL(mock.origin).host, { exact: true }),
    ).toBeVisible();
    expect(mock.revoked).toEqual([]);
    await win.getByRole("button", { name: "← Workspace" }).click();
    const main = await app.browserWindow(win);
    await main.evaluate((w) =>
      w.webContents.sendInputEvent({
        type: "keyDown",
        keyCode: ",",
        modifiers: [process.platform === "darwin" ? "meta" : "control"],
      }),
    );
    await expect
      .poll(() => visibleWorkspaceUrls(app))
      .toContain(`${mock.origin}/settings/profile`);
    await win.keyboard.press(
      process.platform === "darwin" ? "Meta+k" : "Control+k",
    );
    await win.getByRole("option", { name: "Desktop Settings" }).first().click();
    await expect(
      win.getByRole("heading", { name: "Settings", exact: true }),
    ).toBeVisible();
    await win.getByRole("button", { name: "Advanced" }).click();
    await win.getByText("Sign out", { exact: true }).click();
    await expect(win.getByText("Welcome to Open Artifacts")).toBeVisible();
    await expect.poll(() => mock.revoked.length).toBe(1);
    expect(
      await win.evaluate(() => window.oaDesktop?.tabs.list()),
    ).toMatchObject({ visibleTabs: [], overflowTabs: [] });
  } finally {
    await app.close();
    await mock.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

type TestAlert = {
  title: string;
  body: string;
  emit(event: string, eventObject: object): unknown;
};
async function openTray(app: ElectronApplication, win: Page) {
  const main = await app.browserWindow(win);
  await main.evaluate((w) =>
    w.webContents.sendInputEvent({
      type: "keyDown",
      keyCode: "M",
      modifiers: [process.platform === "darwin" ? "meta" : "control", "shift"],
    }),
  );
  await expect
    .poll(() => app.windows().some((w) => w.url().endsWith("#tray")))
    .toBe(true);
  const tray = app.windows().find((w) => w.url().endsWith("#tray"));
  if (!tray) throw new Error("Missing tray");
  const popup = await app.browserWindow(tray);
  await expect.poll(() => popup.evaluate((w) => w.isVisible())).toBe(!headless);
  if (headless) {
    // The panel is positioned after the first paint and content measurement.
    await expect(tray.locator(".tray-pop")).toBeVisible();
    await expect
      .poll(async () => {
        const height = await tray.evaluate(() =>
          Math.ceil(document.body.getBoundingClientRect().height),
        );
        return (await popup.evaluate((w) => w.getBounds().height)) === height;
      })
      .toBe(true);
  }
  await tray.evaluate(() => document.fonts.ready.then(() => undefined));
  if (process.platform === "darwin") {
    expect(await popup.evaluate((w) => w.isFocused())).toBe(!headless);
  }
  return tray;
}

// AppKit's first-show blur is intermittent and only occurs on a fresh launch.
const firstOpens = process.platform === "darwin" ? 3 : 1;
for (let run = 1; run <= firstOpens; run++) {
  test(`A4 first tray open from Settings runs Quick Open, then outside focus dismisses the tray (launch ${run})`, async () => {
    const mock = await startMockServer();
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-first-tray-"));
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      await app.evaluate(({ Notification }) => {
        Notification.isSupported = () => false;
      });
      const win = await getChromeWindow(app);
      await signInToMock(app, win, mock.origin);
      await win.keyboard.press(
        process.platform === "darwin" ? "Meta+k" : "Control+k",
      );
      await win
        .getByRole("option", { name: "Desktop Settings" })
        .first()
        .click();
      await expect(
        win.getByRole("heading", { name: "Settings", exact: true }),
      ).toBeVisible();
      const tray = await openTray(app, win);
      const popup = await app.browserWindow(tray);
      // Observe the first 55 frames without a screenshot, click or second toggle.
      // An immediate click can pass before AppKit finishes the key-window change.
      const stayedVisible = await tray.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            let frames = 0;
            const hidden = () => resolve(false);
            if (document.hidden) return hidden();
            document.addEventListener("visibilitychange", hidden, {
              once: true,
            });
            function sample() {
              if (document.hidden) return hidden();
              if (++frames < 55) return requestAnimationFrame(sample);
              document.removeEventListener("visibilitychange", hidden);
              resolve(true);
            }
            requestAnimationFrame(sample);
          }),
      );
      expect(stayedVisible).toBe(true);
      expect(await popup.evaluate((w) => w.isVisible())).toBe(!headless);
      if (process.platform === "darwin") {
        expect(await popup.evaluate((w) => w.isFocused())).toBe(!headless);
      }
      await tray.getByText("Quick Open").click();
      const quick = win.getByRole("dialog", { name: "Quick Open" });
      await expect(quick).toBeVisible();
      await win.keyboard.press("Escape");
      await expect(quick).toBeHidden();

      await openTray(app, win);
      const main = await app.browserWindow(win);
      // Hidden windows cannot receive an OS focus transfer.
      if (headless) await popup.evaluate((w) => w.emit("blur"));
      else await main.evaluate((w) => w.focus());
      await expect.poll(() => popup.evaluate((w) => w.isVisible())).toBe(false);
      await expect(
        tray.evaluate(() => window.oaTray?.request("quick-open")),
      ).rejects.toThrow("Invalid tray action");
      await expect(quick).toBeHidden();
    } finally {
      await app.close();
      await mock.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
}

test("A4 live tray stays alive on close, opens decisions and Docs, routes a native reply and restores", async () => {
  const mock = await startMockServer();
  mock.setLocalSyncFlag(true);
  const userDataDir = mkdtempSync(join(tmpdir(), "oa-tray-"));
  const folder = join(userDataDir, "Q4 Board");
  mkdirSync(folder);
  const app = await launchDesktopForTest({
    homeOrigin: mock.origin,
    userDataDir,
  });
  const launcher = app.process();
  try {
    const win = await getChromeWindow(app);
    await app.evaluate(({ Notification, dialog }, dir) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [dir],
      });
      Notification.isSupported = () => true;
      Notification.prototype.show = function () {
        const host = globalThis as typeof globalThis & { alerts?: TestAlert[] };
        host.alerts ??= [];
        host.alerts.push(this);
      };
    }, folder);
    await signInToMock(app, win, mock.origin);
    await win.evaluate(() => window.oaDesktop?.folders.pickAndAdd());
    await expect.poll(() => mock.feedRequests.length).toBe(1);
    const main = await app.browserWindow(win);
    const visible = () => main.evaluate((w) => w.isVisible());
    const open = () => openTray(app, win);
    const path = () =>
      win.evaluate(async () => {
        const tabs = (await window.oaDesktop?.tabs.list()) as TabBarSnapshot;
        return tabs.visibleTabs.find((t) => t.id === tabs.activeTabId)?.url;
      });
    const tray = await open();
    await expect(tray.getByText("2 items need your answer")).toBeVisible();
    expect(await tray.evaluate(() => typeof window.oaDesktop)).toBe(
      "undefined",
    );
    await expect(tray.getByText(/Q4 Board$/)).toBeVisible();
    await tray.getByText("Pause sync").click();
    await tray.getByText("Resume sync").click();
    await tray.getByText("Cloud Cost Forecast").click();
    await expect.poll(path).toBe(`${mock.origin}/a/cost?thread=t1`);
    await main.evaluate((w) => w.close());
    await expect.poll(visible).toBe(false);
    await expect
      .poll(() =>
        app.evaluate(() =>
          (
            globalThis as typeof globalThis & { alerts?: TestAlert[] }
          ).alerts?.map((n) => [n.title, n.body]),
        ),
      )
      .toEqual([
        [
          "Design replied on Q4 Board Memo",
          "Updated the Q4 pricing table and linked the cohort chart.",
        ],
      ]);
    await app.evaluate(() => {
      (
        globalThis as typeof globalThis & { alerts: TestAlert[] }
      ).alerts[0]?.emit("click", {});
    });
    await expect.poll(visible).toBe(!headless);
    await expect.poll(path).toBe(`${mock.origin}/a/reply?thread=t1`);
    await (await open()).getByText("New Doc").click();
    await expect.poll(path).toBe(`${mock.origin}/a/newdoc`);
    await (await open()).getByText("Agents", { exact: true }).click();
    await expect(win.locator(".settings-pane")).toBeVisible();
    await (await open()).getByText("Settings...").click();
    await expect.poll(path).toBe(`${mock.origin}/settings/profile`);
    await (await open()).getByText("Open Workspace").click();
    await expect(win.locator(".oa-tab-home")).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(mock.feedRequests.slice(0, 3)).toEqual([null, "first", "next"]);
    await main.evaluate((w) =>
      w.webContents.sendInputEvent({
        type: "keyDown",
        keyCode: "W",
        modifiers: [process.platform === "darwin" ? "meta" : "control"],
      }),
    );
    await expect.poll(visible).toBe(false);
    await app.evaluate(({ app }) => {
      app.emit("activate");
    });
    await expect.poll(visible).toBe(!headless);
    const quit = (await open()).getByText("Quit Open Artifacts");
    await Promise.all([app.waitForEvent("close"), quit.click()]);
    expect(launcher.exitCode).toBe(0);
  } finally {
    if (launcher.exitCode === null) await app.close();
    await mock.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

for (const withCursor of [false, true]) {
  test(`A4 switches workspace and drops old views, cookies and tabs (${withCursor ? "Cursor detected" : "default home"})`, async () => {
    const mock = await startMockServer();
    const next = await startMockServer({ secureCookie: true });
    const userDataDir = mkdtempSync(join(tmpdir(), "oa-switch-"));
    if (withCursor) {
      const dir = join(userDataDir, "home", ".cursor");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "mcp.json"), "{}");
    }
    const app = await launchDesktopForTest({
      homeOrigin: mock.origin,
      userDataDir,
    });
    try {
      const win = await getChromeWindow(app);
      await signInToMock(app, win, mock.origin);
      const home = app
        .context()
        .pages()
        .find((p) => p.url() === `${mock.origin}/`);
      if (!home) throw new Error("Missing Home");
      await home.waitForFunction(
        () =>
          (window as unknown as { oaDesktop?: WorkspaceBridge }).oaDesktop
            ?.isDesktop,
      );
      await win.evaluate(
        (url) => window.oaDesktop?.tabs.open(url),
        `${mock.origin}/a/first`,
      );
      await home.evaluate(() =>
        (
          window as unknown as { oaDesktop: WorkspaceBridge }
        ).oaDesktop.openDesktopSettings?.(),
      );
      await routeTestWorkspace(app, next.origin);
      await win.getByRole("button", { name: "Advanced" }).click();
      await win
        .getByRole("button", { name: "Switch workspace", exact: true })
        .click();
      await win.getByLabel("Workspace address").fill("workspace.test");
      await win.getByRole("button", { name: "Continue in browser" }).click();
      // Installed apps can be detected even with an empty test home on macOS.
      const host = win
        .locator(".oa-foot")
        .getByText("workspace.test", { exact: true });
      const manual = win
        .locator("code")
        .filter({ hasText: /^https:\/\/workspace\.test\/mcp$/ });
      await expect(withCursor ? host : host.or(manual)).toBeVisible();
      await expect.poll(() => home.isClosed()).toBe(true);
      expect(
        await win.evaluate(() => window.oaDesktop?.tabs.list()),
      ).toMatchObject({
        homeTab: { url: "https://workspace.test/" },
        visibleTabs: [],
        overflowTabs: [],
      });
      // Multi-instance isolation (#4283): the new workspace partition has zero
      // cookies from the previous workspace, and signing into a second workspace
      // keeps the previous workspace isolated without revoking its token.
      expect(
        await app.evaluate(
          ({ session }, { partition, url }) =>
            session
              .fromPartition(partition)
              .cookies.get({ url, name: "oa_session" }),
          {
            partition: serverPartitionFor("https://workspace.test"),
            url: mock.origin,
          },
        ),
      ).toEqual([]);
      expect(mock.revoked).toEqual([]);
      expect(next.revoked).toEqual([]);
      await expect.poll(() => next.feedRequests.length).toBeGreaterThan(0);
    } finally {
      await app.close();
      await mock.close();
      await next.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
}
