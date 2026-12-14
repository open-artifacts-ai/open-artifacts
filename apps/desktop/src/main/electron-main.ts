import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_SCHEME,
  CHROME_ORIGIN_HOST,
  type ConnectorId,
  contentOriginsFromCsp,
  DEEP_LINK_SCHEME,
  decideNavigation,
  type HardenedWebPreferences,
  normalizeInstanceOrigin,
  PARTITION_LOCAL_PAGES,
  PARTITION_SERVERS,
  verifyContainedPath,
  webPreferencesForZone,
} from "@oa/desktop-core";
import { desktopRelease, REPO_URL } from "@oa/shared";
import { SIGNUP_ORIGIN } from "../signup-origin.ts";
import { applicationMenu } from "./app-menu.ts";
import { createAppProtocolHandler } from "./app-protocol.ts";
import { createBusSupervisor } from "./bus-supervisor.ts";
import {
  type ConnectConnectorResult,
  connectConnector,
  connectorClipboardText,
  detectConnectors,
  disconnectConnector,
  reviewDamage,
  setupEntry,
} from "./connector-executor.ts";
import {
  ConnectorReceipts,
  receiptStatus,
  registeredAttempt,
} from "./connector-receipts.ts";
import { restartConnectorApp } from "./connector-restart.ts";
import {
  computeContentViewBounds,
  createDesktopRuntime,
  type DesktopRuntime,
  type DesktopTrayHost,
  type HostWebContentsViewAdapter,
  type InstanceConfigStore,
} from "./desktop-runtime.ts";
import { desktopSettings } from "./desktop-settings.ts";
import type { EncryptedTokenStore } from "./ipc-router.ts";
import { macTrafficLights, macTrafficLightsCss } from "./mac-traffic-lights.ts";
import {
  type DesktopWebSessionCookie,
  type ExchangeDesktopAuthCodeOptions,
  type ExchangeDesktopAuthCodeResult,
  exchangeDesktopAuthCode,
  handleDeepLinkCallback,
  type LoopbackOAuthSession,
  startLoopbackOAuthSession,
} from "./oauth-loopback.ts";
import { pageCommand, presenterUrl } from "./page-commands.ts";
import { sessionRevocations } from "./session-revocation.ts";
import { startSignupHandoff } from "./signup-handoff.ts";
import type { FrameNavigation } from "./tab-manager.ts";
import { tabSession } from "./tab-session.ts";
import { createTrayWindow, type Rect } from "./tray-window.ts";
import { createWorkspaceBus } from "./workspace-bus.ts";
import { workspaceDocument } from "./workspace-document.ts";

const DEFAULT_HOME_URL = "https://open-artifacts.app/";

export interface ElectronCookieSetDetails {
  url: string;
  name: string;
  value: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
  expirationDate?: number;
}

export interface ElectronCookiesLike {
  get?(filter: {
    url?: string;
    name?: string;
  }): Promise<Array<{ name: string; value: string }>>;
  set(details: ElectronCookieSetDetails): Promise<void>;
  remove(url: string, name: string): Promise<void>;
}

interface PermissionDetails {
  isMainFrame?: boolean;
  requestingUrl?: string;
}
export interface ElectronSessionLike {
  webRequest?: {
    onResponseStarted(
      listener: (details: {
        webContents?: object;
        url: string;
        resourceType: string;
        statusCode: number;
        responseHeaders?: Record<string, string[]>;
      }) => void,
    ): void;
  };
  fetch?(url: string, init: RequestInit): Promise<Response>;
  cookies?: ElectronCookiesLike;
  setPermissionRequestHandler?(
    handler: (
      webContents: unknown,
      permission: string,
      callback: (permissionGranted: boolean) => void,
      details?: PermissionDetails,
    ) => void,
  ): void;
  setPermissionCheckHandler?(
    handler: (
      wc?: unknown,
      permission?: string,
      origin?: string,
      details?: PermissionDetails,
    ) => boolean,
  ): void;
}

// Never inherit Chromium's default grants in a session that embeds untrusted pages.
export function guardContentPermissions(
  session: ElectronSessionLike,
  workspaceOrigin?: (wc: unknown) => string | undefined,
) {
  function allow(
    wc?: unknown,
    permission?: string,
    requesting?: string,
    details?: PermissionDetails,
  ) {
    if (
      !wc ||
      details?.isMainFrame !== true ||
      !requesting ||
      (permission !== "fullscreen" &&
        permission !== "clipboard-sanitized-write")
    )
      return false;
    const origin = workspaceOrigin?.(wc);
    return !!origin && URL.parse(requesting)?.origin === origin;
  }
  session.setPermissionCheckHandler?.(allow);
  session.setPermissionRequestHandler?.((wc, permission, done, details) =>
    done(allow(wc, permission, details?.requestingUrl, details)),
  );
}

export interface ElectronNativeImageLike {
  isEmpty?(): boolean;
  setTemplateImage?(option: boolean): void;
}

export interface ElectronTrayLike {
  getBounds?(): Rect;
  setToolTip(tip: string): void;
  setContextMenu(menu: unknown): void;
  destroy(): void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface ElectronModuleLike {
  screen?: {
    getAllDisplays?(): { workArea: Rect }[];
    getDisplayMatching(rect: Rect): { workArea: Rect };
    getCursorScreenPoint(): { x: number; y: number };
  };
  Notification?: {
    isSupported(): boolean;
    new (
      options: Record<string, unknown>,
    ): {
      on(
        event: string,
        listener: (event: unknown, index: number) => void,
      ): void;
      show(): void;
      close(): void;
    };
  };

  clipboard?: { writeText(text: string): void };
  app: {
    isPackaged?: boolean;
    dock?: {
      hide?(): void;
      setIcon?(image: ElectronNativeImageLike): void;
    };
    isActive?(): boolean;
    requestSingleInstanceLock?(): boolean;
    setAsDefaultProtocolClient?(
      protocol: string,
      path?: string,
      args?: string[],
    ): boolean;
    commandLine?: { appendSwitch(name: string, value: string): void };
    whenReady(): Promise<void>;
    setAppUserModelId?(id: string): void;
    getVersion?(): string;
    getLoginItemSettings?(): { openAtLogin: boolean };
    setLoginItemSettings?(prefs: { openAtLogin: boolean }): void;
    getPath(name: "userData" | "home" | "logs"): string;
    setPath?(name: "userData" | "home", value: string): void;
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
    hide?(): void;
    isVisible?(): boolean;
    isFocused?(): boolean;
    getBounds?(): Rect;
    destroy?(): void;
    setBounds?(rect: Rect): void;
    minimize(): void;
    isMinimized(): boolean;
    restore(): void;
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
      readonly mainFrame?: {
        url: string;
        executeJavaScript(source: string): Promise<unknown>;
      };
      send(channel: string, payload: unknown): void;
      on?(event: string, listener: (...args: unknown[]) => void): void;
      insertCSS?(css: string): Promise<unknown>;
      setWindowOpenHandler?(
        handler: (details: {
          url: string;
          disposition?: string;
          frameName?: string;
        }) =>
          | { action: "deny" }
          | { action: "allow"; createWindow: CreateSettingsWindow },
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
      readonly mainFrame: {
        url: string;
        origin: string;
        frames?: readonly {
          url: string;
          executeJavaScript(source: string): Promise<unknown>;
        }[];
        send(channel: string): void;
      };
      navigationHistory?: HostWebContentsViewAdapter["navigationHistory"];
      executeJavaScript?(
        source: string,
        userGesture?: boolean,
      ): Promise<unknown>;
      reload?(): void;
      setZoomLevel?(level: number): void;
      getZoomLevel?(): number;
      findInPage?(query: string): void;
      stopFindInPage?(action: string): void;
      insertCSS?(css: string, options: { cssOrigin: "user" }): Promise<string>;
      removeInsertedCSS?(key: string): Promise<void>;
      printToPDF?(options: {
        printBackground: boolean;
        pageSize?: { width: number; height: number };
        margins?: { top: number; left: number; right: number; bottom: number };
      }): Promise<Buffer>;
      capturePage?(): Promise<{ toDataURL(): string }>;
      isDestroyed(): boolean;
      loadURL(url: string): Promise<void>;
      on(event: string, listener: (...args: unknown[]) => void): void;
      setWindowOpenHandler(
        handler: (details: {
          url: string;
          disposition: string;
          features?: string;
          postBody?: unknown;
        }) => {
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
          senderFrame:
            | { url: string; isMainFrame?: boolean; parent?: unknown }
            | null
            | undefined;
        },
        payload: unknown,
      ) => Promise<unknown>,
    ): void;
  };
  dialog: {
    showSaveDialog?(opts: {
      title: string;
      defaultPath: string;
      filters: { name: string; extensions: string[] }[];
    }): Promise<{ canceled: boolean; filePath?: string }>;
    showMessageBox(opts: {
      type: "info";
      message: string;
      detail: string;
      buttons: string[];
    }): Promise<unknown>;
    showOpenDialog(opts: {
      properties: readonly string[];
      title?: string;
    }): Promise<{ canceled: boolean; filePaths: readonly string[] }>;
  };
  safeStorage: {
    isAsyncEncryptionAvailable(): Promise<boolean>;
    encryptStringAsync(plainText: string): Promise<Buffer>;
    decryptStringAsync(
      encrypted: Buffer,
    ): Promise<{ result: string; shouldReEncrypt: boolean }>;
  };
  shell: {
    openExternal(url: string): Promise<void>;
    openPath?(path: string): Promise<string>;
    showItemInFolder(fullPath: string): void;
  };
  session?: {
    fromPartition(partition: string): ElectronSessionLike;
  };
  Tray?: new (image: unknown) => ElectronTrayLike;
  Menu?: {
    setApplicationMenu?(menu: unknown): void;
    getApplicationMenu?(): {
      getMenuItemById(id: string): { enabled: boolean } | null;
    } | null;
    buildFromTemplate(
      template: ReadonlyArray<Record<string, unknown>>,
    ): unknown;
  };
  nativeImage?: {
    createFromPath(path: string): ElectronNativeImageLike;
    createEmpty?(): ElectronNativeImageLike;
  };
}

export interface BootElectronDesktopOptions {
  readonly exchangeAuthCode?: (
    opts: ExchangeDesktopAuthCodeOptions,
  ) => Promise<ExchangeDesktopAuthCodeResult>;
  readonly startLoopbackOAuthSession?: typeof startLoopbackOAuthSession;
  readonly restartConnectorApp?: typeof restartConnectorApp;
  readonly fetchFn?: typeof fetch;
  readonly rendererDistDir?: string;
  readonly preloadEntryPath?: string;
  readonly resourcesDir?: string;
  readonly platform?: NodeJS.Platform;
  /** macOS version for the native window button geometry. Defaults to the running system's. */
  readonly macSystemVersion?: string;
  readonly createBusSupervisorFn?: typeof createBusSupervisor;
  readonly createWorkspaceBusFn?: typeof createWorkspaceBus;
}

const LOGOUT_TIMEOUT_MS = 3_000;
const SESSION_COOKIE_NAMES = ["__Host-oa_session", "oa_session"] as const;

/**
 * Builds Electron `cookies.set` details for an interactive web session cookie,
 * omitting `domain` so Chromium stores a host-only cookie (mandatory for `__Host-`).
 */
export function buildElectronCookieSetDetails(
  instanceOrigin: string,
  cookie: DesktopWebSessionCookie,
  nowMs: number = Date.now(),
): ElectronCookieSetDetails {
  const targetUrl = `${instanceOrigin.replace(/\/$/, "")}/`;
  const expirationDate =
    cookie.maxAgeSeconds !== undefined
      ? Math.floor(nowMs / 1000) + cookie.maxAgeSeconds
      : undefined;
  return {
    url: targetUrl,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    ...(expirationDate !== undefined ? { expirationDate } : {}),
  };
}

/**
 * Installs an interactive web session cookie into the given Electron cookie jar.
 */
export async function installWebSessionCookie(
  cookies: ElectronCookiesLike,
  instanceOrigin: string,
  cookie: DesktopWebSessionCookie,
): Promise<void> {
  await cookies.set(buildElectronCookieSetDetails(instanceOrigin, cookie));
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
  opts: { allowDevHttp?: boolean } = {},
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
        return normalizeInstanceOrigin(parsed.instanceOrigin, {
          allowDevHttp: opts.allowDevHttp,
        });
      } catch {
        return null;
      }
    },
    setInstanceOrigin(origin: string) {
      const normalized = normalizeInstanceOrigin(origin, {
        allowDevHttp: opts.allowDevHttp,
      });
      writeFileSync(
        configPath,
        JSON.stringify({ instanceOrigin: normalized }),
        { mode: 0o600 },
      );
    },
  };
}

function isAllowedChromeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "signup.open-artifacts.app" &&
      parsed.port === "" &&
      (parsed.pathname === "" || parsed.pathname === "/") &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

/**
 * Attaches fail-closed navigation, redirect, popup, and OS permission guards onto
 * the privileged `app://desktop` chrome BrowserWindow.
 *
 * Always denies in-app popups; only the exact `https://signup.open-artifacts.app`
 * link is handed off to the OS browser via `openExternal`.
 */
type CreateSettingsWindow = (
  options: ConstructorParameters<ElectronModuleLike["WebContentsView"]>[0],
) => InstanceType<ElectronModuleLike["WebContentsView"]>["webContents"];

export function setupChromeWindowGuards(
  webContents: InstanceType<ElectronModuleLike["BrowserWindow"]>["webContents"],
  opts: {
    openExternal?: (url: string) => void;
    createSettingsWindow?: CreateSettingsWindow;
  } = {},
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
  webContents.setWindowOpenHandler?.((details) => {
    if (
      opts.createSettingsWindow &&
      details.url === "about:blank" &&
      details.frameName === "oa-native-settings" &&
      webContents.mainFrame?.url === `${APP_SCHEME}//${CHROME_ORIGIN_HOST}/`
    )
      return { action: "allow", createWindow: opts.createSettingsWindow };
    if (isAllowedChromeExternalUrl(details.url)) {
      opts.openExternal?.(SIGNUP_ORIGIN);
    }
    return { action: "deny" };
  });
  webContents.session?.setPermissionRequestHandler?.(
    (_wc, _permission, callback) => {
      callback(false);
    },
  );
  webContents.session?.setPermissionCheckHandler?.(() => false);
}

// Electron may put switches before the unpackaged app entry. It is the
// first positional argument, not necessarily argv[1]. A packaged executable
// has no entry argument, so its first positional path is already a file.
export function windowsFileArgument(
  argv: readonly unknown[],
  packaged: boolean,
) {
  let skipEntry = !packaged;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== "string") continue;
    if (arg === "-r" || arg === "--require") {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (skipEntry) {
      skipEntry = false;
      continue;
    }
    if (/^[a-z]:[\\/]/i.test(arg)) return arg;
  }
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
    Tray,
    Menu,
    nativeImage,
  } = electron;

  const platform = opts.platform ?? process.platform;
  const isPackaged = app.isPackaged === true;
  // Packaged builds hard-enforce HTTPS-only and ignore all dev/E2E env overrides.
  const allowDevHttp =
    !isPackaged && process.env.OA_DESKTOP_ALLOW_DEV_HTTP === "1";
  const disableSingleInstance =
    !isPackaged && process.env.OA_DESKTOP_DISABLE_SINGLE_INSTANCE === "1";
  const headless = !isPackaged && process.env.OA_DESKTOP_HEADLESS === "1";
  const skipBus = !isPackaged && process.env.OA_DESKTOP_SKIP_BUS === "1";
  const localPreviewOrigin =
    !isPackaged && process.env.OA_DESKTOP_LOCAL_PREVIEW_ORIGIN
      ? process.env.OA_DESKTOP_LOCAL_PREVIEW_ORIGIN
      : undefined;

  if (!isPackaged && process.env.OA_DESKTOP_USER_DATA_DIR) {
    app.setPath?.("userData", process.env.OA_DESKTOP_USER_DATA_DIR);
    // Windows resolves the profile through the OS even when USERPROFILE is
    // overridden. Keep connector writes in the isolated dev profile too.
    if (platform === "win32" && process.env.OA_DESKTOP_HOME_DIR) {
      app.setPath?.("home", process.env.OA_DESKTOP_HOME_DIR);
    }
  }

  if (
    !disableSingleInstance &&
    typeof app.requestSingleInstanceLock === "function" &&
    !app.requestSingleInstanceLock()
  ) {
    app.quit();
    return null;
  }

  let activeDeepLinkHandler: ((deepLinkUrl: string) => void) | null = null;
  let startupLink: string | undefined;
  let startupFile: string | undefined;
  let receiveFile: ((path: string) => void) | undefined;
  function routeFile(path: string) {
    if (receiveFile) receiveFile(path);
    else startupFile = path;
  }
  app.on("open-file", (event, path) => {
    (event as { preventDefault(): void }).preventDefault();
    if (typeof path === "string") routeFile(path);
  });
  const argvFile = (argv: unknown[]) =>
    platform === "win32" ? windowsFileArgument(argv, isPackaged) : undefined;
  let receiveLink: ((url: string) => void) | undefined;
  let focusWindow: (() => void) | undefined;
  const isProtocolLink = (arg: unknown): arg is string =>
    typeof arg === "string" &&
    arg.toLowerCase().startsWith(`${DEEP_LINK_SCHEME}//`);
  const routeDeepLink = (url: string): void => {
    if (/^open-artifacts:\/\/auth\/callback(?:[?#]|$)/i.test(url)) {
      // OAuth callbacks belong only to the current sign-in attempt.
      focusWindow?.();
      activeDeepLinkHandler?.(url);
    } else if (receiveLink) {
      receiveLink(url);
    } else {
      startupLink = url;
    }
  };

  // macOS may deliver open-url before ready. Windows and Linux pass the
  // protocol URL in argv both at launch and when another instance starts.
  app.on("open-url", (event, url) => {
    (event as { preventDefault?: () => void })?.preventDefault?.();
    if (isProtocolLink(url)) routeDeepLink(url);
  });
  app.on("second-instance", (_event, argv) => {
    const link = Array.isArray(argv) && argv.find(isProtocolLink);
    if (link) routeDeepLink(link);
    else {
      const file = Array.isArray(argv) && argvFile(argv);
      if (file) routeFile(file);
      else focusWindow?.();
    }
  });
  const file = argvFile(process.argv);
  if (file) routeFile(file);
  const initialLink = process.argv.find(isProtocolLink);
  if (initialLink) routeDeepLink(initialLink);

  if (platform === "win32")
    app.setAppUserModelId?.("com.openartifacts.desktop");
  // Let Chromium arbitrate trackpad history at the scroll edge, after the
  // content (including embedded canvases) has had a chance to consume the pan.
  if (platform === "darwin")
    app.commandLine?.appendSwitch("overscroll-history-navigation", "1");
  if (headless && platform === "darwin") app.dock?.hide?.();
  await app.whenReady();

  if (isPackaged) {
    app.setAsDefaultProtocolClient?.(DEEP_LINK_SCHEME.replace(/:$/, ""));
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const devResourcesDir = join(here, "../../resources");
  const processResourcesPath = (
    process as NodeJS.Process & { resourcesPath?: string }
  ).resourcesPath;
  const resourcesDir =
    opts.resourcesDir ??
    (isPackaged
      ? (processResourcesPath ?? "")
      : existsSync(devResourcesDir)
        ? devResourcesDir
        : (processResourcesPath ?? devResourcesDir));

  // The Dock can retain the previous installation's icon. Use the full-color
  // image before showing the first window, independently of the template tray.
  if (platform === "darwin" && app.dock && nativeImage) {
    const path = isPackaged
      ? join(resourcesDir, "icons", "icon.png")
      : join(here, "../../packaging/icons/icon.png");
    const image = nativeImage.createFromPath(path);
    if (!image.isEmpty?.()) app.dock.setIcon?.(image);
  }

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

  const macLights =
    platform === "darwin"
      ? macTrafficLights(
          opts.macSystemVersion ??
            (
              process as { getSystemVersion?: () => string }
            ).getSystemVersion?.(),
        )
      : null;

  // Hidden native windows don't reliably composite frames for Playwright
  // screenshots or PDF output. Render each surface offscreen in tests.
  const testRendering = headless
    ? { offscreen: true, backgroundThrottling: false }
    : {};
  const hiddenWindow = headless
    ? { show: false, paintWhenInitiallyHidden: true, focusable: false }
    : {};
  const mainWindow = new BrowserWindow({
    ...hiddenWindow,
    width: 1200,
    height: 820,
    minWidth: 390,
    minHeight: 540,
    frame: false,
    autoHideMenuBar: true,
    titleBarStyle: platform === "darwin" ? "hiddenInset" : "hidden",
    ...(macLights ? { trafficLightPosition: macLights.position } : {}),
    webPreferences: {
      ...webPreferencesForZone("chrome", { preloadPath: preloadEntryPath }),
      ...testRendering,
    },
  });

  focusWindow = () => {
    if (headless) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  };
  app.on("activate", focusWindow);
  let showingNotice = false;

  // The trusted chrome renderer owns the portal and all IPC. The authenticated
  // workspace can reserve blank space but never gets the portal's WindowProxy.
  type View = InstanceType<typeof WebContentsView>;
  let panel: View | undefined;
  let slot: { owner: unknown; rect: Rect } | undefined;
  let visibleContents: View["webContents"] | undefined;
  function placeSettings() {
    if (!panel) return;
    if (
      !visibleContents ||
      !slot ||
      visibleContents !== slot.owner ||
      !slot.rect.height ||
      !runtimeRef?.isWorkspace(visibleContents)
    ) {
      panel.setVisible(false);
      return;
    }
    const bounds = computeContentViewBounds(mainWindow.getContentBounds());
    const zoom = 1.2 ** (visibleContents.getZoomLevel?.() ?? 0);
    const { x, y, width, height } = slot.rect;
    const left = Math.round(x * zoom),
      top = Math.round(y * zoom);
    const w = Math.min(bounds.width - left, Math.round(width * zoom)),
      h = Math.min(bounds.height - top, Math.round(height * zoom));
    if (w <= 0 || h <= 0 || y < 80) {
      panel.setVisible(false);
      return;
    }
    panel.setBounds({ x: left, y: bounds.y + top, width: w, height: h });
    panel.setVisible(true);
  }
  function clearSlot(owner: unknown) {
    if (!slot || slot.owner !== owner) return;
    slot = undefined;
    panel?.setVisible(false);
    if (panel)
      mainWindow.webContents.send("app:state-changed", {
        settingsClosed: true,
      });
  }
  function closePanel() {
    const old = panel;
    panel = undefined;
    slot = undefined;
    if (old && !old.webContents.isDestroyed()) old.webContents.close?.();
  }
  mainWindow.webContents.on?.("did-start-loading", closePanel);
  mainWindow.on("closed", closePanel);
  setupChromeWindowGuards(mainWindow.webContents, {
    createSettingsWindow(options) {
      const child = new WebContentsView(options);
      child.setVisible(false);
      const wc = child.webContents;
      wc.setWindowOpenHandler(() => ({ action: "deny" }));
      for (const event of [
        "will-navigate",
        "will-redirect",
        "will-frame-navigate",
      ])
        wc.on(event, (e) => (e as { preventDefault(): void }).preventDefault());
      wc.on("before-input-event", shortcut);
      wc.on("destroyed", () => {
        if (panel === child) panel = undefined;
      });
      mainWindow.contentView.addChildView(child);
      panel = child;
      placeSettings();
      return wc;
    },
    openExternal: (url) => {
      void shell.openExternal(url);
    },
  });

  if (macLights) {
    const lightsCss = macTrafficLightsCss(macLights);
    mainWindow.webContents.on?.("dom-ready", () => {
      void mainWindow.webContents.insertCSS?.(lightsCss)?.catch(() => {});
    });
  }

  const busEntryRelPath = "runtime/oa-bus.mjs";

  const buildBusSupervisor = opts.createBusSupervisorFn ?? createBusSupervisor;
  const busHome = join(homeDir, ".oa-bus");
  const busSupervisor = !skipBus
    ? (opts.createWorkspaceBusFn ?? createWorkspaceBus)(
        busHome,
        buildBusSupervisor({
          execPath: process.execPath,
          resourcesDir,
          entryRelPath: busEntryRelPath,
          busHome,
          args: ["daemon"],
        }),
      )
    : undefined;

  let resolvedHomeUrl = DEFAULT_HOME_URL;
  const rawHomeOverride = !isPackaged
    ? process.env.OA_DESKTOP_HOME_URL
    : undefined;
  if (rawHomeOverride) {
    try {
      const normalized = normalizeInstanceOrigin(rawHomeOverride, {
        allowDevHttp,
      });
      resolvedHomeUrl = `${normalized}/`;
    } catch {
      // Fail closed to default HTTPS home URL if override is invalid.
    }
  }
  const initialAllowedOrigins = [
    ...new Set([
      new URL(DEFAULT_HOME_URL).origin,
      new URL(resolvedHomeUrl).origin,
    ]),
  ];

  let runtimeRef: DesktopRuntime | null = null;

  // A frameless window can deliver keys directly to its focused child view
  // without dispatching an application menu accelerator.
  function onHistoryKey(event: unknown, raw: unknown) {
    const input = raw as {
      type: string;
      code: string;
      alt: boolean;
      meta: boolean;
      shift: boolean;
      control: boolean;
      isComposing: boolean;
    };
    if (
      input.type !== "keyDown" ||
      input.isComposing ||
      input.shift ||
      input.control
    )
      return;
    const mac = platform === "darwin";
    if (mac ? !input.meta || input.alt : !input.alt || input.meta) return;
    const back = input.code === (mac ? "BracketLeft" : "ArrowLeft");
    if (!back && input.code !== (mac ? "BracketRight" : "ArrowRight")) return;
    if (runtimeRef?.navigateHistory(back ? "back" : "forward"))
      (event as { preventDefault(): void }).preventDefault();
  }
  mainWindow.webContents.on?.("before-input-event", onHistoryKey);
  let tray: ElectronTrayLike | null = null;
  const trayPreference = join(userDataDir, "quit-on-close");
  let keepRunning = !existsSync(trayPreference);
  let trayDestroyed = false;
  let trayHost: DesktopTrayHost | undefined;
  let popover: ReturnType<typeof createTrayWindow> | undefined;
  function shortcut(event: unknown, input: unknown) {
    const key = input as {
      type: string;
      control: boolean;
      meta: boolean;
      shift: boolean;
      alt: boolean;
      key: string;
      isAutoRepeat: boolean;
    };
    if (
      key.type !== "keyDown" ||
      key.alt ||
      !(platform === "darwin" ? key.meta : key.control)
    )
      return;
    const name = key.key.toLowerCase();
    const action = key.shift
      ? name === "m"
        ? "tray"
        : name === "i"
          ? "import"
          : name === "s"
            ? "pick-folder"
            : undefined
      : (
          {
            ",": "settings",
            w: "close",
            k: "quick-open",
            q: platform === "darwin" ? "quit" : undefined,
            t: "new-tab",
            n: "new-doc",
            f: "find",
          } as Record<string, string | undefined>
        )[name];
    if (!action) return;
    (event as { preventDefault(): void }).preventDefault();
    if (!key.isAutoRepeat) runCommand(action);
  }
  function runCommand(action: string) {
    const host = runtimeRef;
    if (!host) return;
    if (action === "tray") {
      popover?.toggle();
      return;
    }
    if (action === "back" || action === "forward") {
      host.navigateHistory(action);
      return;
    }
    if (action === "close") {
      const snapshot = host.tabManager.getTabBarSnapshot();
      if (snapshot.activeTabId === snapshot.homeTab.id) {
        mainWindow.hide?.();
        return;
      }
      void host.closeTab(snapshot.activeTabId).then((closed) => {
        if (closed && !host.tabManager.getTabBarSnapshot().visibleTabs.length)
          mainWindow.hide?.();
      });
      return;
    }
    if (action === "issue") {
      void shell.openExternal(`${REPO_URL}/issues/new`);
      return;
    }
    if (action === "logs") {
      void desktopSettings(
        electron,
        platform,
        homeDir,
        join(resourcesDir, busEntryRelPath),
      )("logs").catch(() => notice("Could not open logs."));
      return;
    }
    if (action === "updates") {
      void checkUpdates().catch(() =>
        notice("Unable to check for updates. Please try again later."),
      );
      return;
    }
    const result = [
      "settings",
      "new-doc",
      "quick-open",
      "toggle-pause",
      "quit",
    ].includes(action)
      ? host.handleTrayAction(action)
      : host.command(action);
    void result.catch(() => notice("Unable to complete this action."));
  }
  mainWindow.webContents.on?.("before-input-event", shortcut);

  if (Tray && Menu && nativeImage) {
    const iconName =
      platform === "darwin" ? "tray-iconTemplate.png" : "tray-icon.png";
    const iconPath = resourcesDir ? join(resourcesDir, "icons", iconName) : "";
    const image =
      iconPath && existsSync(iconPath)
        ? nativeImage.createFromPath(iconPath)
        : (nativeImage.createEmpty?.() ?? nativeImage.createFromPath(iconPath));
    if (platform === "darwin") {
      image.setTemplateImage?.(true);
    }
    tray = new Tray(image);
    tray.setToolTip("Open Artifacts");
    popover = createTrayWindow(
      electron,
      tray,
      join(here, "../preload/tray.cjs"),
      platform === "darwin",
      setupChromeWindowGuards,
      async (id) => {
        await runtimeRef?.handleTrayAction(id);
      },
      () => runtimeRef?.pollFeed(),
      headless,
    );
    trayHost = {
      updateMenu: (items, state) => {
        if (!tray || trayDestroyed) return;
        popover?.update({
          ...state,
          folders: state.folders.map((folder) => {
            const path = relative(homeDir, folder.displayName);
            return path.startsWith("..") || isAbsolute(path)
              ? folder
              : { ...folder, displayName: `~/${path.split(sep).join("/")}` };
          }),
        });
        // macOS context menus intercept left clicks. Use the native menu
        // only as a fallback on Linux tray hosts without click events.
        if (platform !== "linux" && tray.on) return;
        const template = items.map((item) => {
          if (item.type === "separator") {
            return { type: "separator" as const };
          }
          const entry: Record<string, unknown> = {
            type: "normal",
            label: item.label ?? "",
            enabled: item.enabled !== false,
          };
          if (item.sublabel) entry.sublabel = item.sublabel;
          if (item.accelerator) entry.accelerator = item.accelerator;
          if (item.enabled !== false) {
            entry.click = () => {
              void runtimeRef?.handleTrayAction(item.id).catch(() => {});
            };
          }
          return entry;
        });
        tray.setContextMenu(Menu.buildFromTemplate(template));
      },
    };
  }

  const exchangeAuthCode = opts.exchangeAuthCode ?? exchangeDesktopAuthCode;
  const startLoopbackSession =
    opts.startLoopbackOAuthSession ?? startLoopbackOAuthSession;
  const fetchImpl = opts.fetchFn ?? fetch;
  const revocations = sessionRevocations(
    join(userDataDir, "pending-revocations"),
    safeStorage,
    fetchImpl,
    allowDevHttp,
  );
  void revocations.retry().catch(() => {});
  const instanceConfigStore = createFileInstanceConfigStore(
    join(userDataDir, "instance-origin.json"),
    { allowDevHttp },
  );
  function forChrome<T extends { configPath: string | null }>(item: T) {
    if (!item.configPath) return item;
    const path = relative(homeDir, item.configPath);
    return {
      ...item,
      configPath:
        path.startsWith("..") || isAbsolute(path)
          ? basename(item.configPath)
          : `~/${path.split(sep).join("/")}`,
    };
  }
  function desktopProxy(origin: string) {
    try {
      const entry = verifyContainedPath(resourcesDir, busEntryRelPath, {
        platform,
        realpath: realpathSync.native,
      });
      return {
        command: process.execPath,
        args: [entry, "mcp", "open-artifacts", "--instance", origin],
        env: { ELECTRON_RUN_AS_NODE: "1", OA_BUS_HOME: busHome },
      };
    } catch {
      return;
    }
  }
  let rosterCache:
    | { session: number; origin: string; roster: unknown; at: number }
    | undefined;
  async function readAgentCount(origin: string) {
    const session = runtimeRef?.connectorSession();
    const response = await electron.session
      ?.fromPartition(PARTITION_SERVERS)
      .fetch?.(new URL("/api/v1/bus/agents", origin).href, {
        credentials: "include",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      })
      .catch(() => undefined);
    const roster = response?.ok
      ? ((await response.json().catch(() => null)) as {
          live?: boolean;
          agents?: { state: string }[];
        } | null)
      : null;
    if (session != null && session === runtimeRef?.connectorSession()) {
      rosterCache = { session, origin, roster, at: Date.now() };
      // A reconnect or a change of apps need not change the agent count.
      mainWindow.webContents.send("app:state-changed", {});
    }
    return roster?.live && Array.isArray(roster.agents)
      ? roster.agents.filter((agent) => agent.state === "live").length
      : 0;
  }
  function connectorOptions() {
    const origin = instanceConfigStore.getInstanceOrigin();
    if (!origin) throw new Error("Sign in to configure your apps");
    return {
      platform,
      env: { homeDir, appData: process.env.APPDATA },
      mcpUrl: `${origin}/mcp`,
      desktopEntry: desktopProxy(origin),
      primaryOrigin: busSupervisor?.primaryOrigin?.(),
      liveClients:
        rosterCache?.origin === origin &&
        rosterCache.session === runtimeRef?.connectorSession() &&
        Date.now() - rosterCache.at < 45000
          ? busSupervisor?.liveClients?.(origin, rosterCache.roster)
          : undefined,
      applicationsDir: isPackaged
        ? undefined
        : process.env.OA_DESKTOP_APPLICATIONS_DIR,
    };
  }
  const receipts = new ConnectorReceipts(() =>
    mainWindow.webContents.send("app:state-changed", {}),
  );
  mainWindow.webContents.on?.("dom-ready", () => receipts.reset());
  const reviews = new Map<ConnectorId, { session: number; digest: string }>();
  const backups = new Map<ConnectorId, { session: number; path: string }>();
  const configuring = new Set<ConnectorId>();
  const connectorFailure = (
    id: ConnectorId,
    error: string,
  ): ConnectConnectorResult => ({
    ok: false,
    id,
    status: "failed",
    configPath: null,
    error,
    manualSnippet: "",
  });
  async function ensureHelper(
    origin: string,
    session: number,
    progress: (phase: string) => void,
  ) {
    const ready = () =>
      busSupervisor?.getStatus().state === "running" &&
      busSupervisor.getStatus().hubConnected;
    if (ready()) return true;
    progress("starting");
    const state = busSupervisor?.getStatus().state;
    if (state === "error" || state === "stopped") busSupervisor?.start(origin);
    const deadline = Date.now() + 6000;
    while (
      runtimeRef?.connectorSession() === session &&
      Date.now() < deadline
    ) {
      if (ready()) {
        progress("retrying");
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return false;
  }
  let quitting = false;
  let activeSignInSession: Pick<LoopbackOAuthSession, "cancel"> | null = null;
  // Bumped by every sign-in start, cancel and quit, so an attempt that was
  // cancelled before its loopback server finished binding never opens the
  // browser, and one cancelled during the token exchange never returns a token.
  let signInRunSeq = 0;

  // Electron has one listener per session event. Keep only the pending
  // main document for each view and grant nothing until it commits.
  const pendingPolicies = new WeakMap<object, { url: string; csp: string }>();
  const servers = electron.session?.fromPartition(PARTITION_SERVERS);
  if (servers)
    guardContentPermissions(servers, (wc) => {
      const contents = wc as InstanceType<
        ElectronModuleLike["WebContentsView"]
      >["webContents"];
      return runtimeRef?.isWorkspace(contents)
        ? contents.mainFrame.origin
        : undefined;
    });
  const localPages = electron.session?.fromPartition(PARTITION_LOCAL_PAGES);
  if (localPages) guardContentPermissions(localPages);
  servers?.webRequest?.onResponseStarted(
    ({ webContents, resourceType, statusCode, url, responseHeaders }) => {
      if (!webContents || resourceType !== "mainFrame") return;
      pendingPolicies.delete(webContents);
      if (statusCode < 200 || statusCode >= 300) return;
      const policies = Object.entries(responseHeaders ?? {})
        .filter(([name]) => name.toLowerCase() === "content-security-policy")
        .flatMap(([, values]) => values);
      if (policies.length === 1) {
        pendingPolicies.set(webContents, {
          url: url.split("#")[0],
          csp: policies[0],
        });
      }
    },
  );

  const sourcePath = join(here, "workspace.js");
  const source = existsSync(sourcePath) ? readFileSync(sourcePath, "utf8") : "";
  const notice = (message: string) => {
    void dialog
      .showMessageBox({ type: "info", message, detail: "", buttons: ["OK"] })
      .catch(() => {});
  };
  // Use the same complete, stable promotion as the download page. This
  // command checks availability only and never downloads or executes code.
  async function checkUpdates() {
    const release = await desktopRelease();
    const version = app.getVersion?.();
    if (!release || !version) {
      notice(
        "No stable release information is available. Please try again later.",
      );
      return { status: "unavailable" };
    }
    const choice = await dialog.showMessageBox({
      type: "info",
      message:
        release.version === version
          ? "Open Artifacts is up to date"
          : "Open Artifacts Desktop",
      detail: `Installed ${version} · Latest stable ${release.version}`,
      buttons: ["OK", "Release Notes"],
    });
    if (
      choice &&
      typeof choice === "object" &&
      "response" in choice &&
      choice.response === 1
    )
      await shell.openExternal(release.notes);
    return { status: "checked", version: release.version };
  }
  const runtime = createDesktopRuntime({
    homeUrl: resolvedHomeUrl,
    tabSession: tabSession(join(userDataDir, "workspace-tabs.json")),
    homeDir,
    notice,
    readAgentCount,
    allowedInstanceOrigins: initialAllowedOrigins,
    allowDevHttp,
    localPreviewOrigin,
    platform,
    syncDbPath: join(userDataDir, "local-sync.sqlite"),
    fetchFn: opts.fetchFn,
    ipcMain,
    expectedSender: mainWindow.webContents,
    instanceConfigStore,
    windowHost: {
      settingsSlot(sender, rect) {
        if (!rect) return clearSlot(sender);
        slot = { owner: sender, rect };
        placeSettings();
      },
      updateHistory: (back, forward) => {
        const menu = Menu?.getApplicationMenu?.();
        const previous = menu?.getMenuItemById("oa-back");
        const next = menu?.getMenuItemById("oa-forward");
        if (previous) previous.enabled = back;
        if (next) next.enabled = forward;
      },
      minimize: () => mainWindow.minimize(),
      maximize: () => {
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        else mainWindow.maximize();
      },
      close: () => mainWindow.close(),
      focus: focusWindow,
      showLinkNotice: (reason) => {
        if (showingNotice) return;
        showingNotice = true;
        void dialog
          .showMessageBox({
            type: "info",
            message: "This link couldn’t be opened.",
            detail:
              reason === "mismatch"
                ? "This link belongs to another workspace. Sign in to that workspace and try the link again."
                : "Open a link to a workspace page, or ask the sender for a new link.",
            buttons: ["OK"],
          })
          .catch(() => {})
          .finally(() => {
            showingNotice = false;
          });
      },
      getContentBounds: () => mainWindow.getContentBounds(),
      sendToChrome: (channel, payload) => {
        mainWindow.webContents.send(channel, payload);
      },
    },
    createView: (prefs): HostWebContentsViewAdapter => {
      const view = new WebContentsView({
        webPreferences: { ...prefs, ...testRendering },
      });
      view.webContents.on("before-input-event", shortcut);
      view.webContents.on("before-input-event", onHistoryKey);
      const wc = view.webContents;
      const valid = () => !!runtimeRef?.isWorkspace(wc);
      const document = workspaceDocument(
        wc,
        source,
        platform === "darwin",
        valid,
      );
      let presenter: InstanceType<typeof BrowserWindow> | undefined;
      let presenterTarget = "";
      const invalidate = () => {
        clearSlot(wc);
        document.reset();
        presenter?.destroy?.();
        presenter = undefined;
      };
      wc.on("did-navigate", invalidate);
      wc.on("did-navigate-in-page", (_, next, main) => {
        if (main && presenter && !presenterUrl(String(next), presenterTarget))
          presenter.destroy?.();
      });
      // Only the active workspace's main-frame bridge can create this window.
      // No renderer receives an opener or a WindowProxy.
      async function openPresenter(url: string) {
        if (!valid() || !presenterUrl(wc.mainFrame.url, url)) throw new Error();
        const win = new BrowserWindow({
          show: false,
          ...hiddenWindow,
          title: "Presenter",
          width: 1100,
          height: 760,
          minWidth: 390,
          minHeight: 540,
          autoHideMenuBar: true,
          webPreferences: {
            ...webPreferencesForZone("server"),
            ...testRendering,
          },
        });
        presenter?.destroy?.();
        presenter = win;
        presenterTarget = url;
        win.on("closed", () => {
          if (presenter === win) presenter = undefined;
        });
        win.webContents.setWindowOpenHandler?.(() => ({ action: "deny" }));
        const origin = new URL(url).origin;
        let content: string[] = [];
        win.webContents.on?.("did-navigate", (_, committed) => {
          const policy = pendingPolicies.get(win.webContents);
          pendingPolicies.delete(win.webContents);
          content =
            committed === url && policy?.url === url.split("#")[0]
              ? contentOriginsFromCsp(policy.csp, { allowDevHttp })
              : [];
        });
        function guard(event: unknown, isRedirect: boolean) {
          const nav = event as FrameNavigation;
          if (nav.isMainFrame) {
            nav.preventDefault();
            return;
          }
          if (
            !valid() ||
            decideNavigation({
              sourceZone: "server",
              targetUrl: nav.url,
              allowedInstanceOrigins: [origin],
              allowedContentOrigins: content,
              allowDevHttp,
              isMainFrame: false,
              isRedirect,
            }).action !== "allow"
          )
            nav.preventDefault();
        }
        win.webContents.on?.("will-redirect", (event) => guard(event, true));
        win.webContents.on?.("will-frame-navigate", (event) =>
          guard(event, false),
        );
        win.webContents.on?.("will-navigate", (event) =>
          (event as FrameNavigation).preventDefault(),
        );
        try {
          await win.loadURL(url);
          const frame = win.webContents.mainFrame;
          const active = () =>
            presenter === win &&
            valid() &&
            presenterUrl(wc.mainFrame.url, url) &&
            win.webContents.mainFrame === frame &&
            frame?.url === url;
          if (!frame || !active()) throw new Error();
          // Listen in the committed console document only. Neither a navigation
          // nor a DOM event dispatched inside a preview frame can control it.
          async function controls() {
            while (active()) {
              const command = await frame?.executeJavaScript(
                'new Promise(resolve=>window.addEventListener("oa-presenter-command", e=>resolve(e.detail), {once:true}))',
              );
              if (!active()) return;
              if (command === "swap") {
                const displays = electron.screen?.getAllDisplays?.() ?? [];
                const here = mainWindow.getBounds?.(),
                  there = win.getBounds?.();
                if (displays.length < 2 || !here || !there) {
                  notice("Connect a second display to swap screens.");
                  continue;
                }
                const current =
                  electron.screen?.getDisplayMatching(here).workArea;
                const other = displays.find(
                  (d) =>
                    d.workArea.x !== current?.x || d.workArea.y !== current?.y,
                );
                if (current && other) {
                  mainWindow.setBounds?.(other.workArea);
                  win.setBounds?.(current);
                }
              }
              if (command === "end") {
                void wc
                  .executeJavaScript?.(
                    'window.dispatchEvent(new Event("oa-end-presenter"))',
                  )
                  .catch(() => {});
                win.destroy?.();
                return;
              }
            }
          }
          void controls().catch(() => {
            if (presenter === win) win.destroy?.();
          });
          if (!headless) {
            win.show();
            win.focus();
          }
        } catch (error) {
          if (presenter === win) win.destroy?.();
          throw error;
        }
      }
      view.setVisible(false);
      mainWindow.contentView.addChildView(view);
      return {
        invalidate,
        openPresenter,
        notifyWorkspace: document.notify,
        command: (action, query) =>
          pageCommand(wc, dialog, valid, action, query),
        // A non-destructive probe keeps other tabs alive if one Doc vetoes
        // close. Dispatch in the top document only, never in artifact frames.
        blocksClose: wc.executeJavaScript
          ? async (waitForSave) => {
              if (wc.isDestroyed()) return false;
              const blocked =
                '!window.dispatchEvent(new Event("beforeunload",{cancelable:true}))';
              return (
                (await wc.executeJavaScript?.(
                  waitForSave
                    ? `(()=>{
                const blocked=()=>${blocked};
                if(!blocked())return false;
                return new Promise(resolve=>{
                  const signal=AbortSignal.timeout(3000);
                  signal.addEventListener("abort",()=>resolve(true),{once:true});
                  window.addEventListener("oa-doc-unblocked",()=>resolve(blocked()),{once:true,signal});
                });
              })()`
                    : blocked,
                )) !== false
              );
            }
          : undefined,
        onBlocked: (handler) => wc.on("will-prevent-unload", handler),
        workspaceContents:
          prefs.partition === PARTITION_SERVERS ? view.webContents : undefined,
        captureBackdrop: async () =>
          (await view.webContents.capturePage?.())?.toDataURL(),
        onReady: (handler) => view.webContents.on("dom-ready", handler),
        onTitle: (handler) =>
          view.webContents.on("page-title-updated", (_event, title) =>
            handler(String(title)),
          ),
        navigationHistory: view.webContents.navigationHistory,
        loadURL: (url) => view.webContents.loadURL(url),
        onLoadFailure: (handler) => {
          view.webContents.on(
            "did-fail-load",
            (_event, code, description, _url, mainFrame) => {
              if (mainFrame && code !== -3) handler(String(description));
            },
          );
          view.webContents.on("render-process-gone", () =>
            handler("RENDER_PROCESS_GONE"),
          );
        },
        onNavigation: (handler) => {
          view.webContents.on("did-navigate", (_event, url) => {
            const pending = pendingPolicies.get(view.webContents);
            pendingPolicies.delete(view.webContents);
            const committed = String(url);
            handler(
              committed,
              pending?.url === committed.split("#")[0] ? pending.csp : "",
            );
          });
          view.webContents.on(
            "did-navigate-in-page",
            (_event, url, mainFrame) => {
              if (mainFrame) handler(String(url), null);
            },
          );
        },
        onWillNavigate: (handler) => {
          view.webContents.on("will-navigate", (e, url) =>
            handler(e as { preventDefault: () => void }, String(url)),
          );
        },
        onWillRedirect: (handler) => {
          view.webContents.on("will-redirect", (details) =>
            handler(details as FrameNavigation),
          );
        },
        onWillFrameNavigate: (handler) => {
          view.webContents.on("will-frame-navigate", (details) =>
            handler(details as FrameNavigation),
          );
        },
        setWindowOpenHandler: (handler) => {
          view.webContents.setWindowOpenHandler((details) => {
            const path = URL.parse(details.url)?.pathname;
            if (path?.endsWith("/presenter") || path?.startsWith("/__desktop/"))
              return { action: "deny" };
            return handler(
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
            );
          });
        },
        setBounds: (bounds) => view.setBounds(bounds),
        setVisible: (visible) => {
          view.setVisible(visible);
          if (visible) visibleContents = wc;
          else if (visibleContents === wc) visibleContents = undefined;
          placeSettings();
        },
        destroy: () => {
          invalidate();
          mainWindow.contentView.removeChildView(view);
          view.webContents.close?.();
        },
      };
    },
    dialog,
    // Use Electron 45's asynchronous provider throughout. Synchronous
    // OSCrypt can block the main thread on a separate Keychain request.
    safeStorage: {
      isEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
      encryptString: (plain) => safeStorage.encryptStringAsync(plain),
      decryptString: async (cipher) =>
        (await safeStorage.decryptStringAsync(cipher)).result,
    },
    tokenStore: createFileTokenStore(join(userDataDir, "tokens")),
    shell: {
      openExternal: (url) => {
        void shell.openExternal(url);
      },
      showItemInFolder: (fullPath) => shell.showItemInFolder(fullPath),
    },
    appHost: {
      checkUpdates,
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
    trayHost,
    settings: desktopSettings(
      electron,
      platform,
      homeDir,
      join(resourcesDir, busEntryRelPath),
      (toggle) => {
        if (!tray) return null;
        if (toggle) {
          try {
            if (keepRunning)
              writeFileSync(trayPreference, "", { flag: "wx", mode: 0o600 });
            else unlinkSync(trayPreference);
          } catch (error) {
            // Another writer may already have applied this preference.
            if (
              (error as NodeJS.ErrnoException).code !==
              (keepRunning ? "EEXIST" : "ENOENT")
            )
              throw error;
          }
          keepRunning = !keepRunning;
        }
        return keepRunning;
      },
    ),
    notify: ({ title, body, open, snooze }) => {
      const Native = electron.Notification;
      if (!Native?.isSupported()) return;
      try {
        const toast = new Native({
          title,
          body,
          actions: [
            { type: "button", text: "Open tab" },
            { type: "button", text: "Snooze 1h" },
          ],
        });
        toast.on("click", open);
        toast.on("action", (_, index) => {
          if (index === 0) open();
          else if (index === 1) snooze();
        });
        toast.show();
        return () => toast.close();
      } catch {
        return;
      }
    },
    busSupervisor,
    revokeSession: revocations.revoke,
    signInRunner: async (origin) => {
      const runSeq = ++signInRunSeq;
      if (activeSignInSession) {
        const previous = activeSignInSession;
        activeSignInSession = null;
        await previous.cancel().catch(() => {});
      }
      if (runSeq !== signInRunSeq) throw new Error("Sign-in failed: cancelled");
      if (origin === SIGNUP_ORIGIN) {
        const signup = startSignupHandoff();
        activeSignInSession = signup;
        activeDeepLinkHandler = signup.receive;
        try {
          const [callback] = await Promise.all([
            signup.result,
            shell.openExternal(signup.url),
          ]);
          return await exchangeAuthCode({
            ...callback,
            enrollMachine: busSupervisor?.shouldEnroll?.(),
          });
        } finally {
          if (activeSignInSession === signup) {
            activeSignInSession = null;
            activeDeepLinkHandler = null;
          }
          await signup.cancel();
        }
      }
      const session = await startLoopbackSession({
        instanceOrigin: origin,
        allowDevHttp,
      });
      if (runSeq !== signInRunSeq) {
        await session.cancel().catch(() => {});
        throw new Error("Sign-in failed: cancelled");
      }
      activeSignInSession = session;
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
        // Return even a late exchange to the runtime. Its generation check
        // revokes credentials issued while the user was cancelling.
        return await exchangeAuthCode({
          instanceOrigin: origin,
          allowDevHttp,
          enrollMachine: busSupervisor?.shouldEnroll?.(),
          code: outcome.code,
          codeVerifier: outcome.codeVerifier,
          redirectUri: session.redirectUri,
        });
      } finally {
        if (activeSignInSession === session) {
          activeSignInSession = null;
          activeDeepLinkHandler = null;
        }
        await session.cancel();
      }
    },
    cancelSignIn: async () => {
      signInRunSeq += 1;
      if (activeSignInSession) {
        const pending = activeSignInSession;
        activeSignInSession = null;
        activeDeepLinkHandler = null;
        await pending.cancel().catch(() => {});
      }
    },
    hasWebSession: async (origin) => {
      const cookies =
        electron.session?.fromPartition(PARTITION_SERVERS).cookies;
      const name = origin.startsWith("https:")
        ? "__Host-oa_session"
        : "oa_session";
      const stored = await cookies?.get?.({ url: `${origin}/`, name });
      return (
        stored?.some((c) => c.name === name && c.value.length > 0) ?? false
      );
    },
    onInstallSessionCookie: async (origin, cookie) => {
      const cookies =
        electron.session?.fromPartition(PARTITION_SERVERS)?.cookies;
      if (!cookies) throw new Error("Workspace cookie storage is unavailable");
      await installWebSessionCookie(cookies, origin, cookie);
    },
    onClearSessionCookies: async (origin) => {
      const cookies =
        electron.session?.fromPartition(PARTITION_SERVERS)?.cookies;
      if (!cookies) return;
      const normalizedOrigin = origin.replace(/\/$/, "");
      const targetUrl = `${normalizedOrigin}/`;
      // Best-effort server-side session revocation before clearing the local cookie.
      try {
        const existing = (await cookies.get?.({ url: targetUrl })) ?? [];
        const sessionCookies = existing.filter((c) =>
          (SESSION_COOKIE_NAMES as readonly string[]).includes(c.name),
        );
        if (sessionCookies.length > 0) {
          const cookieHeader = sessionCookies
            .map((c) => `${c.name}=${c.value}`)
            .join("; ");
          const controller = new AbortController();
          const timer = setTimeout(
            () => controller.abort("logout_timeout"),
            LOGOUT_TIMEOUT_MS,
          );
          try {
            await fetchImpl(`${normalizedOrigin}/auth/logout`, {
              method: "POST",
              redirect: "error",
              headers: {
                Cookie: cookieHeader,
                Origin: normalizedOrigin,
                "Sec-Fetch-Site": "same-origin",
                "X-OA-Request": "1",
              },
              signal: controller.signal,
            });
          } finally {
            clearTimeout(timer);
          }
        }
      } catch {
        // Offline / unreachable workspace: still clear local Chromium cookies below.
      }
      for (const name of SESSION_COOKIE_NAMES) {
        await cookies.remove(targetUrl, name).catch(() => {});
      }
    },
    detectConnectorsFn: async (refresh) => {
      if (refresh) receipts.reset();
      const options = connectorOptions();
      const session = runtimeRef?.connectorSession();
      if (!runtimeRef || session == null) return [];
      const detected = detectConnectors(options);
      for (const item of detected) {
        if (item.status !== "config_error") reviews.delete(item.id);
      }
      return receipts
        .apply(runtimeRef, new URL(options.mcpUrl).origin, detected)
        .map((item) =>
          forChrome({
            ...item,
            backup: backups.get(item.id)?.session === session,
          }),
        );
    },
    copyConnectorFn: (origin, id) => {
      if (!electron.clipboard) throw new Error("Copy unavailable");
      electron.clipboard.writeText(
        connectorClipboardText(
          `${origin}/mcp`,
          id,
          id === "claude-desktop" ? desktopProxy(origin) : undefined,
        ),
      );
    },
    disconnectConnectorFn: async (id) => {
      const session = runtimeRef?.connectorSession();
      if (!runtimeRef || session == null || configuring.has(id))
        return connectorFailure(id, "changed");
      configuring.add(id);
      try {
        const options = connectorOptions();
        const result = await disconnectConnector(id, options, options);
        if (runtimeRef.connectorSession() !== session)
          return connectorFailure(id, "changed");
        if (result.ok) {
          reviews.delete(id);
          backups.delete(id);
          receipts.reset();
        }
        return forChrome(result);
      } finally {
        configuring.delete(id);
      }
    },
    connectConnectorFn: async (id, action) => {
      const options = connectorOptions();
      const origin = new URL(options.mcpUrl).origin;
      const session = runtimeRef?.connectorSession();
      const fail = (error: string) => connectorFailure(id, error);
      const progress = (phase: string) =>
        mainWindow.webContents.send("app:state-changed", {
          connector: id,
          phase,
        });
      if (!runtimeRef || session == null || configuring.has(id))
        return fail("changed");
      const review = reviews.get(id);
      reviews.delete(id);
      if (action === "review") {
        const digest = reviewDamage(id, options);
        if (!digest) return fail("changed");
        reviews.set(id, { session, digest });
        return fail("confirm");
      }
      if (action === "cancel") return fail("cancel");
      if (action === "show-backup") {
        const backup = backups.get(id);
        if (backup?.session === session) shell.showItemInFolder(backup.path);
        return fail("shown");
      }
      const item = detectConnectors(options).find((r) => r.id === id);
      if (item?.status === "connected") return fail("checked");
      if (
        !action &&
        item?.status !== "installed" &&
        item?.status !== "not_installed"
      )
        return fail("checked");
      if (action === "check") {
        if (
          (item?.attempt && !receipts.missing(origin, id, item.attempt)) ||
          !["settings_added", "restart_needed"].includes(item?.status ?? "")
        ) {
          receipts.reset();
          return fail("checked");
        }
        // Upgrade legacy entries or retry an unregistered setup after an offline write.
      }
      if (
        action === "repair" &&
        (!review ||
          review.session !== session ||
          review.digest !== reviewDamage(id, options))
      )
        return fail("changed");
      configuring.add(id);
      try {
        if (
          id === "claude-desktop" &&
          (!(await ensureHelper(origin, session, progress)) ||
            !options.desktopEntry)
        )
          return fail("stopped");
        if (runtimeRef.connectorSession() !== session) return fail("changed");
        const attempt = randomUUID();
        const entry = setupEntry(
          id,
          item,
          options,
          busSupervisor?.enrolledByDesktop?.(origin) === true,
          attempt,
        );
        const registration = await runtimeRef
          .connectionQuery(origin, { client: id, attempt })
          .catch(() => undefined);
        if (!registeredAttempt(registration, origin, id, attempt))
          return fail("unavailable");
        if (runtimeRef.connectorSession() !== session) return fail("changed");
        receipts.reset();
        if (!review) backups.delete(id);
        return forChrome(
          await connectConnector(id, {
            ...options,
            entry,
            onlyIfAbsent: !action,
            upgrade:
              action === "check"
                ? { options, attempt, previous: item?.attempt }
                : undefined,
            repair:
              action === "repair" && review
                ? {
                    digest: review.digest,
                    onBackup: (path) => {
                      backups.set(id, { session, path });
                      progress("repairing");
                    },
                  }
                : undefined,
            verifyHandshake: async (client) => {
              const reply = await runtimeRef?.connectionQuery(origin);
              return receiptStatus(reply, origin, client, attempt) ===
                "connected"
                ? { ok: true }
                : { ok: false, error: "Pending" };
            },
          }),
        );
      } finally {
        configuring.delete(id);
      }
    },
    restartConnectorAppFn: async (id) => {
      const result = await (opts.restartConnectorApp ?? restartConnectorApp)(
        id,
      );
      receipts.reset();
      return result;
    },
  });

  runtimeRef = runtime;
  const mac = platform === "darwin";
  Menu?.setApplicationMenu?.(
    Menu.buildFromTemplate(applicationMenu(mac, runCommand)),
  );
  mainWindow.on("app-command", (_, command) => {
    if (command === "browser-backward") runtime.navigateHistory("back");
    if (command === "browser-forward") runtime.navigateHistory("forward");
  });
  if (mac)
    mainWindow.on("swipe", (_, direction) => {
      if (direction === "left") runtime.navigateHistory("back");
      if (direction === "right") runtime.navigateHistory("forward");
    });

  mainWindow.on("resize", () => runtime.handleWindowResize());
  mainWindow.on("close", (e) => {
    if (quitting) return;
    (e as { preventDefault: () => void }).preventDefault();
    if (tray && keepRunning) mainWindow.hide?.();
    else void runtime.handleCloseAttempt();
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
    receipts.reset();
    signInRunSeq += 1;
    if (activeSignInSession) {
      const pending = activeSignInSession;
      activeSignInSession = null;
      void pending.cancel().catch(() => {});
    }
    if (tray && !trayDestroyed) {
      trayDestroyed = true;
      tray.destroy();
    }
    runtime.stop();
  });

  await mainWindow.loadURL(`${APP_SCHEME}//${CHROME_ORIGIN_HOST}/`);
  receiveFile = runtime.openFile;
  if (startupFile) {
    receiveFile(startupFile);
    startupFile = undefined;
  }
  receiveLink = runtime.handleWorkspaceLink;
  if (startupLink) {
    receiveLink(startupLink);
    startupLink = undefined;
  }
  runtime.start();
  return { runtime };
}
