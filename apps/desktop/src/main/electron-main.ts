import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_SCHEME,
  CHROME_ORIGIN_HOST,
  type HardenedWebPreferences,
  webPreferencesForZone,
} from "@oa/desktop-core";
import { createAppProtocolHandler } from "./app-protocol.ts";
import { createBusSupervisor } from "./bus-supervisor.ts";
import { connectConnector, detectConnectors } from "./connector-executor.ts";
import {
  createDesktopRuntime,
  type HostWebContentsViewAdapter,
} from "./desktop-runtime.ts";
import type { EncryptedTokenStore } from "./ipc-router.ts";
import { startLoopbackOAuthSession } from "./oauth-loopback.ts";

const DEFAULT_HOME_URL = "https://open-artifacts.app/";

interface ElectronModuleLike {
  app: {
    whenReady(): Promise<void>;
    getPath(name: "userData" | "home"): string;
    quit(): void;
    exit(code?: number): void;
    on(event: string, listener: (...args: unknown[]) => void): void;
  };
  protocol: {
    registerSchemesAsPrivileged(
      schemes: ReadonlyArray<{
        scheme: string;
        privileges: Record<string, boolean>;
      }>,
    ): void;
    handle(
      scheme: string,
      handler: (request: Request) => Promise<Response> | Response,
    ): void;
  };
  BrowserWindow: new (
    opts: Record<string, unknown>,
  ) => {
    loadURL(url: string): Promise<void>;
    minimize(): void;
    maximize(): void;
    unmaximize(): void;
    isMaximized(): boolean;
    close(): void;
    show(): void;
    focus(): void;
    getContentBounds(): { width: number; height: number };
    on(event: string, listener: (...args: unknown[]) => void): void;
    contentView: {
      addChildView(view: unknown): void;
      removeChildView(view: unknown): void;
    };
    webContents: {
      send(channel: string, payload: unknown): void;
    };
  };
  WebContentsView: new (opts: {
    webPreferences: HardenedWebPreferences;
  }) => {
    setBounds(bounds: {
      x: number;
      y: number;
      width: number;
      height: number;
    }): void;
    setVisible(visible: boolean): void;
    webContents: {
      loadURL(url: string): Promise<void>;
      on(event: string, listener: (...args: unknown[]) => void): void;
      setWindowOpenHandler(
        handler: (details: { url: string; disposition: string }) => {
          action: "deny";
        },
      ): void;
      close?(): void;
    };
  };
  ipcMain: {
    handle(
      channel: string,
      listener: (
        event: {
          senderFrame: { url: string; isMainFrame: boolean } | null | undefined;
        },
        payload: unknown,
      ) => Promise<unknown>,
    ): void;
  };
  dialog: {
    showOpenDialog(opts: {
      properties: readonly string[];
      title?: string;
    }): Promise<{ canceled: boolean; filePaths: readonly string[] }>;
  };
  safeStorage: {
    isEncryptionAvailable(): boolean;
    encryptString(plainText: string): Buffer;
    decryptString(encrypted: Buffer): string;
  };
  shell: {
    openExternal(url: string): Promise<void>;
    showItemInFolder(fullPath: string): void;
  };
}

function createFileTokenStore(tokenDir: string): EncryptedTokenStore {
  mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
  const keyPath = (key: string) =>
    join(tokenDir, `${key.replace(/[^A-Za-z0-9_-]/g, "_")}.bin`);
  return {
    get(key) {
      const p = keyPath(key);
      if (!existsSync(p)) return null;
      return readFileSync(p);
    },
    set(key, value) {
      writeFileSync(keyPath(key), value, { mode: 0o600 });
    },
    delete(key) {
      const p = keyPath(key);
      if (existsSync(p)) unlinkSync(p);
    },
  };
}

/**
 * Thin Electron main-process bootstrap binding real Electron primitives (`BrowserWindow`,
 * `WebContentsView`, `protocol.handle("app")`, `ipcMain`, `dialog`, `safeStorage`, `shell`)
 * into `createDesktopRuntime`.
 */
export async function bootElectronDesktop(): Promise<void> {
  const electronModName = "electron";
  const electron = (await import(electronModName)) as ElectronModuleLike;
  const {
    app,
    protocol,
    BrowserWindow,
    WebContentsView,
    ipcMain,
    dialog,
    safeStorage,
    shell,
  } = electron;

  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME.replace(/:$/, ""),
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
      },
    },
  ]);

  await app.whenReady();

  const here = dirname(fileURLToPath(import.meta.url));
  const rendererDistDir = join(here, "../renderer");
  const preloadEntryPath = join(here, "../preload/entry.cjs");
  const userDataDir = app.getPath("userData");
  const homeDir = app.getPath("home");

  protocol.handle(
    APP_SCHEME.replace(/:$/, ""),
    createAppProtocolHandler({ distDir: rendererDistDir }),
  );

  const mainWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 390,
    minHeight: 540,
    frame: false,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    webPreferences: webPreferencesForZone("chrome", {
      preloadPath: preloadEntryPath,
    }),
  });

  const resourcesDir =
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ??
    join(here, "../../resources");
  const busEntry = join(resourcesDir, "runtime", "oa-bus.cjs");
  const busSupervisor = existsSync(busEntry)
    ? createBusSupervisor({
        execPath: process.execPath,
        resourcesDir,
        busHome: join(userDataDir, "oa-bus"),
      })
    : undefined;

  let quitting = false;
  const runtime = createDesktopRuntime({
    homeUrl: DEFAULT_HOME_URL,
    allowedInstanceOrigins: [new URL(DEFAULT_HOME_URL).origin],
    syncDbPath: join(userDataDir, "local-sync.sqlite"),
    ipcMain,
    windowHost: {
      minimize: () => mainWindow.minimize(),
      maximize: () => {
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        else mainWindow.maximize();
      },
      close: () => mainWindow.close(),
      focus: () => {
        mainWindow.show();
        mainWindow.focus();
      },
      getContentBounds: () => mainWindow.getContentBounds(),
      sendToChrome: (channel, payload) => {
        mainWindow.webContents.send(channel, payload);
      },
    },
    createView: (prefs): HostWebContentsViewAdapter => {
      const view = new WebContentsView({ webPreferences: prefs });
      mainWindow.contentView.addChildView(view);
      return {
        loadURL: (url) => {
          void view.webContents.loadURL(url);
        },
        onWillNavigate: (handler) => {
          view.webContents.on("will-navigate", (e, url) =>
            handler(e as { preventDefault: () => void }, String(url)),
          );
        },
        onWillRedirect: (handler) => {
          view.webContents.on("will-redirect", (e, url) =>
            handler(e as { preventDefault: () => void }, String(url)),
          );
        },
        onWillFrameNavigate: (handler) => {
          view.webContents.on("will-frame-navigate", (details) =>
            handler(
              details as {
                preventDefault: () => void;
                url: string;
                isMainFrame: boolean;
              },
            ),
          );
        },
        setWindowOpenHandler: (handler) => {
          view.webContents.setWindowOpenHandler((details) =>
            handler(
              details as {
                url: string;
                disposition:
                  | "default"
                  | "foreground-tab"
                  | "background-tab"
                  | "new-window"
                  | "save-to-disk"
                  | "other";
              },
            ),
          );
        },
        setBounds: (bounds) => view.setBounds(bounds),
        setVisible: (visible) => view.setVisible(visible),
        destroy: () => {
          mainWindow.contentView.removeChildView(view);
          view.webContents.close?.();
        },
      };
    },
    dialog,
    safeStorage,
    tokenStore: createFileTokenStore(join(userDataDir, "tokens")),
    shell: {
      openExternal: (url) => {
        void shell.openExternal(url);
      },
      showItemInFolder: (fullPath) => shell.showItemInFolder(fullPath),
    },
    appHost: {
      quitNow: () => {
        quitting = true;
        app.quit();
      },
      restartToUpdate: async () => {
        quitting = true;
        app.quit();
        return { ok: true };
      },
    },
    busSupervisor,
    signInRunner: async (origin) => {
      const session = await startLoopbackOAuthSession({
        instanceOrigin: origin,
      });
      void shell.openExternal(session.authorizeUrl);
      const outcome = await session.waitForCallback();
      if (!outcome.ok) {
        throw new Error(`Sign-in failed: ${outcome.reason}`);
      }
      return {
        sessionToken: outcome.code,
        instanceOrigin: origin,
      };
    },
    detectConnectorsFn: async () =>
      detectConnectors({
        env: {
          homeDir,
          appData: process.env.APPDATA,
        },
      }),
    connectConnectorFn: async (id) =>
      connectConnector(id, {
        env: {
          homeDir,
          appData: process.env.APPDATA,
        },
        entry: { url: `${DEFAULT_HOME_URL.replace(/\/$/, "")}/mcp` },
        verifyHandshake: async () => ({ ok: true }),
      }),
  });

  mainWindow.on("resize", () => runtime.handleWindowResize());
  mainWindow.on("close", (e) => {
    if (quitting) return;
    (e as { preventDefault: () => void }).preventDefault();
    void runtime.handleCloseAttempt();
  });

  await mainWindow.loadURL(`${APP_SCHEME}//${CHROME_ORIGIN_HOST}/`);
  runtime.start();
}

const isDirectEntry =
  typeof process !== "undefined" &&
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectEntry) {
  void bootElectronDesktop();
}
