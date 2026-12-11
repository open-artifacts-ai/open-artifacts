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
  DEEP_LINK_SCHEME,
  decideNavigation,
  type HardenedWebPreferences,
  normalizeInstanceOrigin,
  webPreferencesForZone,
} from "@oa/desktop-core";
import { createAppProtocolHandler } from "./app-protocol.ts";
import { createBusSupervisor } from "./bus-supervisor.ts";
import { connectConnector, detectConnectors } from "./connector-executor.ts";
import {
  createDesktopRuntime,
  type DesktopRuntime,
  type HostWebContentsViewAdapter,
  type InstanceConfigStore,
} from "./desktop-runtime.ts";
import type { EncryptedTokenStore } from "./ipc-router.ts";
import {
  type ExchangeDesktopAuthCodeOptions,
  type ExchangeDesktopAuthCodeResult,
  exchangeDesktopAuthCode,
  handleDeepLinkCallback,
  startLoopbackOAuthSession,
} from "./oauth-loopback.ts";

const DEFAULT_HOME_URL = "https://open-artifacts.app/";

export interface ElectronSessionLike {
  setPermissionRequestHandler?(
    handler: (
      webContents: unknown,
      permission: string,
      callback: (permissionGranted: boolean) => void,
    ) => void,
  ): void;
  setPermissionCheckHandler?(handler: () => boolean): void;
}

export interface ElectronModuleLike {
  app: {
    requestSingleInstanceLock?(): boolean;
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
      on?(event: string, listener: (...args: unknown[]) => void): void;
      setWindowOpenHandler?(
        handler: (details: { url: string; disposition?: string }) => {
          action: "deny";
        },
      ): void;
      session?: ElectronSessionLike;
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
          sender?: unknown;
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

export interface BootElectronDesktopOptions {
  readonly exchangeAuthCode?: (
    opts: ExchangeDesktopAuthCodeOptions,
  ) => Promise<ExchangeDesktopAuthCodeResult>;
  readonly rendererDistDir?: string;
  readonly preloadEntryPath?: string;
}

/**
 * Registers the privileged `app://` scheme synchronously before Electron `app.whenReady()`.
 */
export function registerDesktopSchemes(
  protocol: ElectronModuleLike["protocol"],
): void {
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
}

export function createFileTokenStore(tokenDir: string): EncryptedTokenStore {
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

export function createFileInstanceConfigStore(
  configPath: string,
): InstanceConfigStore {
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  return {
    getInstanceOrigin() {
      if (!existsSync(configPath)) return null;
      try {
        const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
          instanceOrigin?: unknown;
        };
        if (typeof parsed.instanceOrigin !== "string") return null;
        return normalizeInstanceOrigin(parsed.instanceOrigin);
      } catch {
        return null;
      }
    },
    setInstanceOrigin(origin: string) {
      const normalized = normalizeInstanceOrigin(origin);
      writeFileSync(
        configPath,
        JSON.stringify({ instanceOrigin: normalized }),
        { mode: 0o600 },
      );
    },
  };
}

/**
 * Attaches fail-closed navigation, redirect, popup, and OS permission guards onto
 * the privileged `app://desktop` chrome BrowserWindow.
 */
export function setupChromeWindowGuards(
  webContents: InstanceType<ElectronModuleLike["BrowserWindow"]>["webContents"],
): void {
  const guardNav = (e: unknown, rawUrl: unknown) => {
    const decision = decideNavigation({
      sourceZone: "chrome",
      targetUrl: String(rawUrl),
      allowedInstanceOrigins: [],
      isMainFrame: true,
    });
    if (decision.action !== "allow") {
      (e as { preventDefault: () => void }).preventDefault();
    }
  };

  webContents.on?.("will-navigate", guardNav);
  webContents.on?.("will-redirect", guardNav);
  webContents.setWindowOpenHandler?.(() => ({ action: "deny" }));
  webContents.session?.setPermissionRequestHandler?.(
    (_wc, _permission, callback) => {
      callback(false);
    },
  );
  webContents.session?.setPermissionCheckHandler?.(() => false);
}

/**
 * Electron main-process bootstrap binding real Electron primitives (`BrowserWindow`,
 * `WebContentsView`, `protocol.handle("app")`, `ipcMain`, `dialog`, `safeStorage`, `shell`,
 * single-instance lock, and `open-url`/`second-instance` deep links) into `createDesktopRuntime`.
 *
 * Call `registerDesktopSchemes(electron.protocol)` synchronously at top-level before invoking this.
 */
export async function bootElectronDesktop(
  electron: ElectronModuleLike,
  opts: BootElectronDesktopOptions = {},
): Promise<{ runtime: DesktopRuntime } | null> {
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

  if (
    typeof app.requestSingleInstanceLock === "function" &&
    !app.requestSingleInstanceLock()
  ) {
    app.quit();
    return null;
  }

  let activeDeepLinkHandler: ((deepLinkUrl: string) => void) | null = null;
  const routeDeepLink = (url: string): void => {
    if (!url.startsWith(`${DEEP_LINK_SCHEME}//`)) return;
    activeDeepLinkHandler?.(url);
  };

  app.on("open-url", (event, url) => {
    (event as { preventDefault?: () => void })?.preventDefault?.();
    if (typeof url === "string") routeDeepLink(url);
  });

  await app.whenReady();

  const here = dirname(fileURLToPath(import.meta.url));
  const rendererDistDir = opts.rendererDistDir ?? join(here, "../renderer");
  const preloadEntryPath =
    opts.preloadEntryPath ?? join(here, "../preload/entry.cjs");
  const userDataDir = app.getPath("userData");
  const homeDir = app.getPath("home");

  if (existsSync(rendererDistDir)) {
    protocol.handle(
      APP_SCHEME.replace(/:$/, ""),
      createAppProtocolHandler({ distDir: rendererDistDir }),
    );
  }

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

  setupChromeWindowGuards(mainWindow.webContents);

  app.on("second-instance", (_event, argv) => {
    mainWindow.show();
    mainWindow.focus();
    if (Array.isArray(argv)) {
      for (const arg of argv) {
        if (
          typeof arg === "string" &&
          arg.startsWith(`${DEEP_LINK_SCHEME}//`)
        ) {
          routeDeepLink(arg);
          break;
        }
      }
    }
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

  const exchangeAuthCode = opts.exchangeAuthCode ?? exchangeDesktopAuthCode;
  const instanceConfigStore = createFileInstanceConfigStore(
    join(userDataDir, "instance-origin.json"),
  );
  let quitting = false;

  const runtime = createDesktopRuntime({
    homeUrl: DEFAULT_HOME_URL,
    allowedInstanceOrigins: [new URL(DEFAULT_HOME_URL).origin],
    syncDbPath: join(userDataDir, "local-sync.sqlite"),
    ipcMain,
    expectedSender: mainWindow.webContents,
    instanceConfigStore,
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
      let resolveDeepLink:
        | ((value: ReturnType<typeof handleDeepLinkCallback>) => void)
        | null = null;
      const deepLinkPromise = new Promise<
        ReturnType<typeof handleDeepLinkCallback>
      >((resolve) => {
        resolveDeepLink = resolve;
      });
      activeDeepLinkHandler = (deepLinkUrl) => {
        const res = handleDeepLinkCallback(session.handoff, deepLinkUrl);
        if (res.ok) {
          resolveDeepLink?.(res);
          void session.cancel();
        }
      };
      try {
        void shell.openExternal(session.authorizeUrl);
        const outcome = await Promise.race([
          session.waitForCallback(),
          deepLinkPromise,
        ]);
        if (!outcome.ok) {
          throw new Error(`Sign-in failed: ${outcome.reason}`);
        }
        return await exchangeAuthCode({
          instanceOrigin: origin,
          code: outcome.code,
          codeVerifier: outcome.codeVerifier,
          redirectUri: session.redirectUri,
        });
      } finally {
        activeDeepLinkHandler = null;
        await session.cancel();
      }
    },
    detectConnectorsFn: async () =>
      detectConnectors({
        env: {
          homeDir,
          appData: process.env.APPDATA,
        },
      }),
    connectConnectorFn: async (id) => {
      const origin =
        instanceConfigStore.getInstanceOrigin() ??
        DEFAULT_HOME_URL.replace(/\/$/, "");
      return connectConnector(id, {
        env: {
          homeDir,
          appData: process.env.APPDATA,
        },
        entry: { url: `${origin}/mcp` },
        verifyHandshake: async () => ({ ok: true }),
      });
    },
  });

  mainWindow.on("resize", () => runtime.handleWindowResize());
  mainWindow.on("close", (e) => {
    if (quitting) return;
    (e as { preventDefault: () => void }).preventDefault();
    void runtime.handleCloseAttempt();
  });
  app.on("before-quit", (e) => {
    if (quitting) {
      runtime.stop();
      return;
    }
    (e as { preventDefault?: () => void } | undefined)?.preventDefault?.();
    void runtime.handleCloseAttempt();
  });
  app.on("will-quit", () => {
    runtime.stop();
  });

  await mainWindow.loadURL(`${APP_SCHEME}//${CHROME_ORIGIN_HOST}/`);
  runtime.start();
  return { runtime };
}
