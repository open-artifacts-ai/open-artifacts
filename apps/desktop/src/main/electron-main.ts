import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_SCHEME,
  CHROME_ORIGIN_HOST,
  contentOriginsFromCsp,
  createQuickCaptureShortcutController,
  DEEP_LINK_SCHEME,
  decideNavigation,
  decideWindowOpen,
  type GlobalShortcutLike,
  type HardenedWebPreferences,
  isDesktopFocusAttempt,
  isDesktopFocusLink,
  isServerPartition,
  normalizeInstanceOrigin,
  PARTITION_LOCAL_PAGES,
  PARTITION_SERVERS,
  partitionForInstanceOrigin,
  readClipboardCapture,
  type WindowOpenDisposition,
  webPreferencesForZone,
} from "@oa/desktop-core";
import { desktopRelease, REPO_URL } from "@oa/shared";
import { parseLiveAgentsRoster } from "../live-agents.ts";
import { SWIPE_HARDWARE_GATE_MS } from "../preload/swipe-nav.ts";
import { SignInError } from "../sign-in.ts";
import {
  type DesktopSignupTarget,
  getDesktopSignupTarget,
  isAllowedSignupExternalUrl,
  isAnySignupOrigin,
} from "../signup-origin.ts";
import { applicationMenu } from "./app-menu.ts";
import { createAppProtocolHandler } from "./app-protocol.ts";
import { buildInPageArtifactJumpScript } from "./artifact-tab-match.ts";
import { desktopProxyEntry } from "./bus-launcher.ts";
import { createBusSupervisor } from "./bus-supervisor.ts";
import { createConnectorEngine } from "./connector-engine.ts";
import {
  connectorClipboardText,
  detectConnectors,
} from "./connector-executor.ts";
import { restartConnectorApp } from "./connector-restart.ts";
import type { FeedFailure } from "./desktop-feed.ts";
import { logDesktop } from "./desktop-logs.ts";
import { createDesktopMemory } from "./desktop-memory.ts";
import {
  computeContentViewBounds,
  createDesktopRuntime,
  type DesktopRuntime,
  type DesktopTrayHost,
  type HostWebContentsViewAdapter,
  type InstanceConfigStore,
} from "./desktop-runtime.ts";
import { desktopSettings, desktopVersion } from "./desktop-settings.ts";
import { desktopUpdater, signedUpdater } from "./desktop-updater.ts";
import { createFindBar } from "./find-bar.ts";
import { guidedApps } from "./guided-apps.ts";
import { createFileInstanceRegistryStore } from "./instance-registry.ts";
import type { EncryptedTokenStore } from "./ipc-router.ts";
import { macTrafficLights, macTrafficLightsCss } from "./mac-traffic-lights.ts";
import { type NativeFailure, notifyNative } from "./native-notification.ts";
import {
  type DesktopWebSessionCookie,
  type ExchangeDesktopAuthCodeOptions,
  type ExchangeDesktopAuthCodeResult,
  exchangeDesktopAuthCode,
  handleDeepLinkCallback,
  startLoopbackOAuthSession,
} from "./oauth-loopback.ts";
import { pageCommand, presenterUrl } from "./page-commands.ts";
import { sessionRevocations } from "./session-revocation.ts";
import { startSignupHandoff } from "./signup-handoff.ts";
import type { FrameNavigation } from "./tab-manager.ts";
import { tabSession } from "./tab-session.ts";
import {
  createThemeController,
  type NativeThemeLike,
  type ResolvedTheme,
} from "./theme-preference.ts";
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
  clearStorageData?(opts?: {
    storages?: string[];
    origin?: string;
  }): Promise<void>;
  clearCache?(): Promise<void>;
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
  autoUpdater?: Parameters<typeof desktopUpdater>[2];
  screen?: {
    getPrimaryDisplay(): { workArea: Rect };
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

  clipboard?: {
    writeText(text: string): void | Promise<void>;
    readText?(): string;
    readImage?(): { isEmpty(): boolean; toDataURL(): string };
  };
  globalShortcut?: GlobalShortcutLike;
  nativeTheme?: NativeThemeLike;
  app: {
    isPackaged?: boolean;
    dock?: {
      hide?(): void;
      setIcon?(image: ElectronNativeImageLike): void;
    };
    isActive?(): boolean;
    focus?(options?: { steal?: boolean }): void;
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
    moveTop?(): void;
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
      isDestroyed?(): boolean;
      focus?(): void;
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
    setBackgroundColor?(color: string): void;
    webContents: {
      readonly mainFrame: {
        url: string;
        origin: string;
        executeJavaScript?(source: string): Promise<unknown>;
        frames?: readonly {
          url: string;
          executeJavaScript(source: string): Promise<unknown>;
        }[];
        send(channel: string): void;
      };
      focus?(): void;
      isFocused?(): boolean;
      navigationHistory?: HostWebContentsViewAdapter["navigationHistory"];
      executeJavaScript?(
        source: string,
        userGesture?: boolean,
      ): Promise<unknown>;
      reload?(): void;
      setZoomLevel?(level: number): void;
      getZoomLevel?(): number;
      send?(channel: string, payload: unknown): void;
      readonly focusedFrame?: {
        url: string;
        executeJavaScript(source: string): Promise<unknown>;
      } | null;
      findInPage?(
        query: string,
        options: { forward: boolean; findNext: boolean },
      ): number;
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
      type: "info" | "question";
      message: string;
      detail: string;
      buttons: string[];
      defaultId?: number;
      cancelId?: number;
    }): Promise<unknown>;
    showOpenDialog(
      parent: InstanceType<ElectronModuleLike["BrowserWindow"]>,
      opts: { properties: readonly string[]; title?: string },
    ): Promise<{ canceled: boolean; filePaths: readonly string[] }>;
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
  /** Optional process environment override for testing `OA_DESKTOP_ENV`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function initialWindowBounds(area?: Rect) {
  const width = area ? Math.min(1200, area.width) : 1200;
  const height = area ? Math.min(820, area.height) : 820;
  return {
    width,
    height,
    minWidth: Math.min(390, width),
    minHeight: Math.min(540, height),
    ...(area && {
      x: area.x + Math.floor((area.width - width) / 2),
      y: area.y + Math.floor((area.height - height) / 2),
    }),
  };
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

/**
 * Resolves the isolated Electron session for a specific canonical instance origin (#4283).
 */
export function partitionSessionForOrigin(
  electron: Pick<ElectronModuleLike, "session">,
  origin: string,
  opts: { allowDevHttp?: boolean } = {},
): {
  partition: `persist:oa-${string}`;
  session: ElectronSessionLike | undefined;
} {
  const partition = partitionForInstanceOrigin(origin, opts);
  return {
    partition,
    session: electron.session?.fromPartition(partition),
  };
}

/**
 * Clears cookies, caches, localStorage, and IndexedDB (`y-indexeddb` drafts) strictly
 * for a single instance's isolated partition (#4283). Never affects other instances.
 */
export async function clearInstancePartitionData(
  electron: Pick<ElectronModuleLike, "session">,
  origin: string,
  opts: { allowDevHttp?: boolean } = {},
): Promise<`persist:oa-${string}`> {
  const { partition, session } = partitionSessionForOrigin(
    electron,
    origin,
    opts,
  );
  if (session?.clearStorageData) {
    // Omit `storages` filter so Chromium clears ALL site storage including OPFS,
    // cookies, localStorage, IndexedDB (`y-indexeddb`), CacheStorage, and Service Workers.
    await session.clearStorageData();
  }
  if (session?.clearCache) {
    await session.clearCache();
  }
  return partition;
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
    clearInstanceOrigin() {
      if (existsSync(configPath)) unlinkSync(configPath);
    },
  };
}

/**
 * Attaches fail-closed navigation, redirect, popup, and OS permission guards onto
 * the privileged `app://desktop` chrome BrowserWindow.
 *
 * Always denies in-app popups; only the exact allowlisted signup origin for the
 * active environment (`https://signup.open-artifacts.app` in production, or
 * `https://signup.open-artifacts-staging.app` when `OA_DESKTOP_ENV=staging`)
 * is handed off to the OS browser via `openExternal`.
 */
type CreateSettingsWindow = (
  options: ConstructorParameters<ElectronModuleLike["WebContentsView"]>[0],
) => InstanceType<ElectronModuleLike["WebContentsView"]>["webContents"];

export function setupChromeWindowGuards(
  webContents: InstanceType<ElectronModuleLike["BrowserWindow"]>["webContents"],
  opts: {
    openExternal?: (url: string) => void;
    createSettingsWindow?: CreateSettingsWindow;
    signupTarget?: DesktopSignupTarget;
  } = {},
): void {
  const signupTarget = opts.signupTarget ?? getDesktopSignupTarget();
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
    if (isAllowedSignupExternalUrl(details.url, signupTarget)) {
      opts.openExternal?.(signupTarget.signupOrigin);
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
  // Strictly allowlisted two-environment switch (`production` default, or
  // explicit `OA_DESKTOP_ENV=staging` opt-in for QA on packaged builds).
  const signupTarget = getDesktopSignupTarget(opts.env);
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
  let focusPending = false;
  const requestFocus = (): void => {
    if (focusWindow) focusWindow();
    else focusPending = true;
  };
  const isProtocolLink = (arg: string): boolean =>
    arg.toLowerCase().startsWith(`${DEEP_LINK_SCHEME}//`);
  const isProtocolAttempt = (arg: unknown): arg is string => {
    if (typeof arg !== "string") return false;
    if (isProtocolLink(arg)) return true;
    // Detect leading/embedded whitespace or control-char-smuggled custom-scheme args
    // so second-instance never mistakes a malformed protocol launch for a plain relaunch.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: detects protocol smuggling with whitespace/control chars
    const compact = arg.replace(/[\s\u0000-\u001f\u007f]+/g, "");
    return isProtocolLink(compact);
  };
  const routeDeepLink = (url: string): void => {
    if (isDesktopFocusLink(url)) {
      // Parameterless focus/return link from browser sign-in completion.
      requestFocus();
    } else if (isDesktopFocusAttempt(url)) {
      // Malformed/parameterized/whitespace-padded focus link: fail closed without raising focus.
      return;
    } else if (!isProtocolLink(url)) {
      // Leading whitespace or control-char-smuggled protocol link: fail closed without raising focus.
      return;
    } else if (/^open-artifacts:\/\/auth\/callback(?:[?#]|$)/i.test(url)) {
      // OAuth callbacks belong only to the current sign-in attempt; window focus
      // is gated strictly on validated auth outcomes inside signInRunner.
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
    if (isProtocolAttempt(url)) routeDeepLink(url);
  });
  app.on("second-instance", (_event, argv) => {
    const link = Array.isArray(argv) && argv.find(isProtocolAttempt);
    if (link) routeDeepLink(link);
    else {
      const file = Array.isArray(argv) && argvFile(argv);
      if (file) routeFile(file);
      else focusWindow?.();
    }
  });
  const file = argvFile(process.argv);
  if (file) routeFile(file);
  const initialLink = process.argv.find(isProtocolAttempt);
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
  const busHome = join(homeDir, ".oa-bus");
  logDesktop(busHome, {
    version: desktopVersion(app),
    platform,
    packaged: isPackaged,
  });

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
  // Applied before any window exists so every surface starts on the saved
  // Appearance. The sink is set once the window and settings panel exist.
  let themeSink:
    | ((state: {
        preference: import("@oa/desktop-core").ThemePreference;
        theme: ResolvedTheme;
      }) => void)
    | undefined;
  const themeController = createThemeController({
    nativeTheme: electron.nativeTheme,
    file: join(userDataDir, "theme-preference"),
    onChange: (state) => themeSink?.(state),
  });
  const mainWindow = new BrowserWindow({
    ...hiddenWindow,
    ...initialWindowBounds(electron.screen?.getPrimaryDisplay().workArea),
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
    if (platform === "darwin") {
      app.focus?.({ steal: true });
    } else {
      app.focus?.();
      mainWindow.moveTop?.();
    }
    mainWindow.focus();
  };
  app.on("activate", focusWindow);
  if (focusPending) {
    focusPending = false;
    focusWindow();
  }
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
  // Matches --oa-bg so the panel never flashes the wrong canvas.
  const panelBackground = (theme: ResolvedTheme) =>
    theme === "dark" ? "#131518" : "#eef0f3";
  const workspaceDocs = new Set<ReturnType<typeof workspaceDocument>>();
  let lastPushedThemePreference:
    | import("@oa/desktop-core").ThemePreference
    | undefined;
  themeSink = ({ preference, theme }) => {
    panel?.setBackgroundColor?.(panelBackground(theme));
    if (!mainWindow.webContents.isDestroyed?.()) {
      mainWindow.webContents.send("app:state-changed", { theme });
      if (preference !== lastPushedThemePreference) {
        lastPushedThemePreference = preference;
        mainWindow.webContents.send("app:state-changed", {
          themePreference: preference,
        });
      }
    }
    for (const doc of workspaceDocs) doc.setTheme(preference);
  };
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
      child.setBackgroundColor?.(panelBackground(themeController.theme()));
      child.setVisible(false);
      const wc = child.webContents;
      wc.setWindowOpenHandler(() => ({ action: "deny" }));
      for (const event of [
        "will-navigate",
        "will-redirect",
        "will-frame-navigate",
      ])
        wc.on(event, (e) => (e as { preventDefault(): void }).preventDefault());
      wc.on("before-input-event", (event, input) => shortcut(event, input));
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
    signupTarget,
  });

  if (macLights) {
    const lightsCss = macTrafficLightsCss(macLights);
    mainWindow.webContents.on?.("dom-ready", () => {
      void mainWindow.webContents.insertCSS?.(lightsCss)?.catch(() => {});
    });
  }

  const busEntryRelPath = "runtime/oa-bus.mjs";

  const buildBusSupervisor = opts.createBusSupervisorFn ?? createBusSupervisor;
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
  let lastWheelCommit: { direction: "back" | "forward"; at: number } | null =
    null;
  let lastHardwareCmdArrow: {
    direction: "back" | "forward";
    at: number;
  } | null = null;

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
  type ViewContents = InstanceType<
    ElectronModuleLike["WebContentsView"]
  >["webContents"];
  const find = createFindBar(
    electron,
    mainWindow,
    join(here, "../preload/find.cjs"),
    (owner) => visibleContents === owner && !!runtimeRef?.isWorkspace(owner),
    (event, input) => {
      shortcut(event, input);
      onHistoryKey(event, input);
    },
    testRendering,
  );
  function shortcut(event: unknown, input: unknown, workspace?: ViewContents) {
    const key = input as {
      type: string;
      control: boolean;
      meta: boolean;
      shift: boolean;
      alt: boolean;
      key: string;
      code: string;
      isComposing: boolean;
      isAutoRepeat: boolean;
    };
    if (key.type !== "keyDown" || key.alt || key.isComposing) return;
    const mod = platform === "darwin" ? key.meta : key.control;
    const name = key.key.toLowerCase();
    if (
      (name === "escape" && !key.meta && !key.control && find.dismiss()) ||
      (mod && name === "g" && find.step(!key.shift))
    ) {
      (event as { preventDefault(): void }).preventDefault();
      return;
    }
    if (!mod || (key.control && key.meta && name === "f")) return;
    let action = key.shift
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
    if (!key.shift && !(key.meta && key.control)) {
      // On layouts such as AZERTY the unshifted number row produces symbols.
      const digit = key.code?.startsWith("Digit") ? key.code.slice(5) : name;
      if (/^[1-9]$/.test(digit)) action = `tab-${digit}`;
    }
    if (!action) return;
    if (
      action === "quick-open" &&
      (key.isComposing || (key.control && key.meta))
    )
      return;
    (event as { preventDefault(): void }).preventDefault();
    if (key.isAutoRepeat) return;
    if (workspace && action === "quick-open") {
      void workspaceQuickOpen(workspace);
      return;
    }
    runCommand(action);
  }

  async function workspaceQuickOpen(workspace: ViewContents) {
    if (!runtimeRef?.isWorkspace(workspace)) {
      runCommand("quick-open");
      return;
    }
    // Consume the native key once. Neither AppKit nor offscreen WebContentsView
    // reliably runs the menu accelerator for an unhandled Cmd/Ctrl+K. Let the
    // focused dashboard control (Doc Insert Link) and then the palette claim it
    // via preventDefault. Never inject into an artifact frame or grant a script
    // user activation.
    const frame = workspace.mainFrame;
    const modifier = platform === "darwin" ? "metaKey" : "ctrlKey";
    const unhandled = await frame
      .executeJavaScript?.(
        `(document.activeElement ?? document).dispatchEvent(new KeyboardEvent("keydown", {
        key: "k", code: "KeyK", ${modifier}: true, bubbles: true, cancelable: true, composed: true
      }))`,
      )
      .catch(() => false); // Navigation destroyed the document.
    if (
      unhandled === true &&
      runtimeRef.isWorkspace(workspace) &&
      workspace.mainFrame === frame &&
      (headless || workspace.isFocused?.())
    )
      runCommand("quick-open");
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
      void settings("logs").catch(() => notice("Could not open logs."));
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
  mainWindow.webContents.on?.("before-input-event", (event, input) =>
    shortcut(event, input),
  );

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
  // Resolve the current workspace transport at request time, including on
  // the first sign-in after the new workspace returns via a deep link.
  const fetchImpl: typeof fetch =
    opts.fetchFn ?? ((input, init) => fetch(input, init));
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
  const connectorEnv = {
    homeDir,
    appData: process.env.APPDATA,
    localAppData: process.env.LOCALAPPDATA,
    path: process.env.PATH,
  };
  const instanceRegistryStore = createFileInstanceRegistryStore({
    registryPath: join(userDataDir, "instances.json"),
    legacyConfigPath: join(userDataDir, "instance-origin.json"),
    allowDevHttp,
    readLegacyConnectedConnectors: () => {
      const legacyOrigin = instanceConfigStore.getInstanceOrigin();
      if (!legacyOrigin) return [];
      const desktopEntry = desktopProxyEntry(busHome, legacyOrigin, platform);
      return detectConnectors({
        env: connectorEnv,
        platform,
        desktopEntry,
        mcpUrl: `${legacyOrigin}/mcp`,
        applicationsDir: isPackaged
          ? undefined
          : process.env.OA_DESKTOP_APPLICATIONS_DIR,
      })
        .filter(
          (row) =>
            row.status === "connected" ||
            row.status === "settings_added" ||
            row.desktopManaged === true,
        )
        .map((row) => row.id);
    },
  });
  const initialRegistryState = instanceRegistryStore.load();
  const legacyMigratedOrigin =
    instanceRegistryStore.didMigrateLegacy?.() === true
      ? (initialRegistryState.instances[0]?.origin ?? null)
      : null;
  const sessionForOrigin = (origin: string): ElectronSessionLike | undefined =>
    partitionSessionForOrigin(electron, origin, { allowDevHttp }).session;
  const secondaryWindows = new Map<
    string,
    Set<InstanceType<typeof BrowserWindow>>
  >();
  const closeSecondaryWindowsForInstance = (instanceId: string) => {
    const set = secondaryWindows.get(instanceId);
    if (!set) return;
    secondaryWindows.delete(instanceId);
    for (const win of set) {
      win.destroy?.();
    }
  };
  const clearSessionCookiesForOrigin = async (
    origin: string,
    partition?: `persist:oa-${string}`,
  ) => {
    const normalizedOrigin = origin.replace(/\/$/, "");
    const targetUrl = `${normalizedOrigin}/`;
    const targetSession = partition
      ? electron.session?.fromPartition(partition)
      : sessionForOrigin(normalizedOrigin);
    const cookies = targetSession?.cookies;
    if (cookies) {
      // Best-effort server-side session revocation before clearing local cookies.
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
    }
    // Also clean any residual legacy cookies from the shared partition if this
    // origin was migrated from a pre-multi-instance release.
    if (legacyMigratedOrigin === normalizedOrigin) {
      const legacyCookies =
        electron.session?.fromPartition(PARTITION_SERVERS)?.cookies;
      if (legacyCookies && legacyCookies !== cookies) {
        for (const name of SESSION_COOKIE_NAMES) {
          await legacyCookies.remove(targetUrl, name).catch(() => {});
        }
      }
    }
  };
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
  async function readLiveAgents(origin: string) {
    const response = await sessionForOrigin(origin)
      ?.fetch?.(new URL("/api/v1/bus/agents", origin).href, {
        credentials: "include",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      })
      .catch(() => undefined);
    const roster = response?.ok
      ? await response.json().catch(() => null)
      : null;
    return parseLiveAgentsRoster(roster);
  }
  const memory = createDesktopMemory(
    busHome,
    (url) => shell.openExternal(url),
    fetchImpl,
  );
  const connectors = createConnectorEngine({
    ensureMemory: memory.ensure,
    env: connectorEnv,
    platform,
    resources: resourcesDir,
    bus: busSupervisor,
    origin: () =>
      instanceRegistryStore.getInstanceOrigin() ??
      instanceConfigStore.getInstanceOrigin(),
    runtime: () => runtimeRef,
    applicationsDir: isPackaged
      ? undefined
      : process.env.OA_DESKTOP_APPLICATIONS_DIR,
    showBackup: (path) => shell.showItemInFolder(path),
    copyPrompt: (text) => {
      if (!electron.clipboard) throw new Error("Copy unavailable");
      electron.clipboard.writeText(text);
    },
    change: () => mainWindow.webContents.send("app:state-changed", {}),
  });
  mainWindow.webContents.on?.("dom-ready", () => connectors.reset());
  let quitting = false;
  let activeSignInSession: {
    origin: string;
    reopenUrl: string | null;
    cancel: () => Promise<void>;
  } | null = null;
  // Bumped by every sign-in start, cancel and quit, so an attempt that was
  // cancelled before its loopback server finished binding never opens the
  // browser, and one cancelled during the token exchange never returns a token.
  let signInRunSeq = 0;

  // Electron has one listener per session event. Keep only the pending
  // main document for each view and grant nothing until it commits.
  const pendingPolicies = new WeakMap<object, { url: string; csp: string }>();
  const guardedServerSessions = new WeakSet<ElectronSessionLike>();
  const ensureServerSessionGuarded = (
    targetSession: ElectronSessionLike | undefined,
  ): void => {
    if (!targetSession || guardedServerSessions.has(targetSession)) return;
    guardedServerSessions.add(targetSession);
    guardContentPermissions(targetSession, (wc) => {
      const contents = wc as InstanceType<
        ElectronModuleLike["WebContentsView"]
      >["webContents"];
      return runtimeRef?.isWorkspace(contents)
        ? contents.mainFrame.origin
        : undefined;
    });
    targetSession.webRequest?.onResponseStarted(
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
  };
  const servers = electron.session?.fromPartition(PARTITION_SERVERS);
  ensureServerSessionGuarded(servers);
  const localPages = electron.session?.fromPartition(PARTITION_LOCAL_PAGES);
  if (localPages) guardContentPermissions(localPages);

  const sourcePath = join(here, "workspace.js");
  const source = existsSync(sourcePath) ? readFileSync(sourcePath, "utf8") : "";
  const notice = (message: string) => {
    void dialog
      .showMessageBox({ type: "info", message, detail: "", buttons: ["OK"] })
      .catch(() => {});
  };
  // Keep the manual release dialog available while checking signing eligibility.
  let updates = desktopUpdater(undefined, () => {});
  const canSendUpdates = () =>
    !quitting && !mainWindow.webContents.isDestroyed?.();
  function sendUpdate() {
    if (canSendUpdates())
      mainWindow.webContents.send("app:state-changed", {
        update: updates.state(),
      });
  }
  const initialized = signedUpdater(isPackaged, platform, resourcesDir).then(
    (native) => {
      if (!native || !canSendUpdates()) return;
      updates = desktopUpdater(
        native,
        sendUpdate,
        platform === "darwin" ? electron.autoUpdater : undefined,
      );
    },
  );
  async function checkUpdates() {
    await initialized;
    if (updates.state().automatic) {
      await updates.check();
      const state = updates.state();
      if (state.status === "up-to-date") notice("Open Artifacts is up to date");
      if (state.status === "error")
        notice("Unable to update. Please try again later.");
      return state;
    }
    return showUpdates().catch((error) => {
      logDesktop(busHome, "update failed");
      throw error;
    });
  }
  async function showUpdates() {
    const release = await desktopRelease();
    const version = app.getVersion?.();
    if (!release || !version) {
      logDesktop(busHome, "update unavailable");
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
      buttons: ["OK", "Downloads and Release Notes"],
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
  const settings = desktopSettings(
    electron,
    platform,
    homeDir,
    join(resourcesDir, busEntryRelPath),
    busHome,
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
    {
      get: () => themeController.preference(),
      set: (next) => themeController.setStrict(next),
    },
  );
  let pickerOpen = false;
  // Only fixed categories and numeric HTTP statuses can enter this log.
  const lastFailure = new Map<string, number>();
  function reportNotificationFailure(category: FeedFailure | NativeFailure) {
    const now = Date.now();
    const last = lastFailure.get(category);
    if (last !== undefined && now - last < 300000) return;
    lastFailure.set(category, now);
    logDesktop(busHome, `notifications ${category}`);
  }
  const runtime = createDesktopRuntime({
    homeUrl: resolvedHomeUrl,
    signupTarget,
    onSyncStatus: (status) => logDesktop(busHome, `sync ${status}`),
    tabSession: tabSession(join(userDataDir, "workspace-tabs.json")),
    homeDir,
    notice,
    readLiveAgents,
    allowedInstanceOrigins: initialAllowedOrigins,
    allowDevHttp,
    localPreviewOrigin,
    platform,
    syncDbPath: join(userDataDir, "local-sync.sqlite"),
    fetchFn: opts.fetchFn,
    ipcMain,
    expectedSender: mainWindow.webContents,
    instanceConfigStore,
    instanceRegistryStore,
    onClearInstancePartitionData: async (origin) => {
      await clearInstancePartitionData(electron, origin, { allowDevHttp });
      const normalizedOrigin = origin.replace(/\/$/, "");
      if (legacyMigratedOrigin === normalizedOrigin) {
        await electron.session
          ?.fromPartition(PARTITION_SERVERS)
          ?.clearStorageData?.({ origin: normalizedOrigin })
          .catch(() => {});
      }
    },
    onClearInstanceCookies: async (origin, partition) => {
      await clearSessionCookiesForOrigin(origin, partition);
    },
    onOpenInstanceWindow: async (instance, partition) => {
      ensureServerSessionGuarded(electron.session?.fromPartition(partition));
      const host = new URL(instance.origin).host;
      const win = new BrowserWindow({
        ...hiddenWindow,
        ...initialWindowBounds(electron.screen?.getPrimaryDisplay().workArea),
        title: `${instance.label} (${host})`,
        autoHideMenuBar: true,
        webPreferences: {
          ...webPreferencesForZone("server", {
            instanceOrigin: instance.origin,
            allowDevHttp,
          }),
          ...testRendering,
        },
      });
      let contentOrigins: string[] = [];
      win.webContents.on?.("did-navigate", (_, committed) => {
        const policy = pendingPolicies.get(win.webContents);
        pendingPolicies.delete(win.webContents);
        const committedUrl = String(committed ?? "");
        contentOrigins =
          committedUrl &&
          policy?.url === committedUrl.split("#")[0] &&
          URL.parse(committedUrl)?.origin === instance.origin
            ? contentOriginsFromCsp(policy.csp, { allowDevHttp })
            : [];
      });
      const guardSecondary = (event: unknown, isRedirect: boolean) => {
        const nav = event as FrameNavigation;
        const decision = decideNavigation({
          sourceZone: "server",
          targetUrl: nav.url,
          allowedInstanceOrigins: [instance.origin],
          allowedContentOrigins: contentOrigins,
          allowDevHttp,
          isMainFrame: nav.isMainFrame,
          isRedirect,
        });
        if (decision.action === "allow") return;
        nav.preventDefault();
        if (decision.action === "open-external") {
          void shell.openExternal(decision.url);
        }
      };
      win.webContents.on?.("will-navigate", (event, url) =>
        guardSecondary(
          {
            preventDefault: () =>
              (event as { preventDefault(): void }).preventDefault(),
            url: String(url),
            isMainFrame: true,
          },
          false,
        ),
      );
      win.webContents.on?.("will-redirect", (event) =>
        guardSecondary(event, true),
      );
      win.webContents.on?.("will-frame-navigate", (event) =>
        guardSecondary(event, false),
      );
      win.webContents.setWindowOpenHandler?.((details) => {
        const decision = decideWindowOpen({
          targetUrl: details.url,
          allowDevHttp,
          disposition: details.disposition as WindowOpenDisposition | undefined,
        });
        if (decision.action === "open-external") {
          void shell.openExternal(decision.url);
        }
        return { action: "deny" };
      });
      const bucket =
        secondaryWindows.get(instance.instanceId) ??
        new Set<InstanceType<typeof BrowserWindow>>();
      bucket.add(win);
      secondaryWindows.set(instance.instanceId, bucket);
      win.on("closed", () => {
        const set = secondaryWindows.get(instance.instanceId);
        set?.delete(win);
        if (set && set.size === 0) {
          secondaryWindows.delete(instance.instanceId);
        }
      });
      try {
        await win.loadURL(`${instance.origin}/`);
        if (!headless) {
          win.show();
          win.focus();
        }
        return { ok: true };
      } catch (error) {
        bucket.delete(win);
        if (bucket.size === 0) secondaryWindows.delete(instance.instanceId);
        win.destroy?.();
        throw error;
      }
    },
    onCloseInstanceWindows: (instanceId) => {
      closeSecondaryWindowsForInstance(instanceId);
    },
    onApplyConnectorGrants: async (
      connectorId,
      targetInstances,
      allInstances,
    ) => {
      const grantedIds = new Set(targetInstances.map((i) => i.instanceId));
      const grantedOrigins = targetInstances
        .filter((i) => i.status === "connected")
        .map((i) => i.origin);
      const revokedOrigins = allInstances
        .filter((i) => !grantedIds.has(i.instanceId))
        .map((i) => i.origin);
      return connectors.syncGrants(connectorId, grantedOrigins, revokedOrigins);
    },
    windowHost: {
      setTheme: (preference) => themeController.set(preference),
      settingsSlot(sender, rect) {
        if (!rect) return clearSlot(sender);
        slot = { owner: sender, rect };
        placeSettings();
      },
      onWheelHistoryCommit: (direction) => {
        lastWheelCommit = { direction, at: Date.now() };
      },
      canAcceptIframeKey: (direction) => {
        const now = Date.now();
        if (
          lastHardwareCmdArrow &&
          lastHardwareCmdArrow.direction === direction &&
          now - lastHardwareCmdArrow.at <= SWIPE_HARDWARE_GATE_MS
        ) {
          lastHardwareCmdArrow = null;
          return true;
        }
        return false;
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
      // Hiding a focused child can leave the window without a keyboard
      // target. A failed tab renders its recovery card in chrome instead.
      focusActiveTab: () =>
        (visibleContents ?? mainWindow.webContents).focus?.(),
      showLinkNotice: (reason) => {
        if (showingNotice) return;
        showingNotice = true;
        const message =
          reason === "handoff_blocked"
            ? "Already signed in to another workspace."
            : reason === "handoff_failed"
              ? "Couldn’t finish signing in from your browser."
              : "This link couldn’t be opened.";
        const detail =
          reason === "mismatch"
            ? "This link belongs to another workspace. Sign in to that workspace and try the link again."
            : reason === "handoff_blocked"
              ? "Sign out or switch workspaces in Open Artifacts Desktop before connecting a different workspace."
              : reason === "handoff_failed"
                ? "The link may have expired. Click Open in Desktop again or sign in directly in Desktop."
                : "Open a link to a workspace page, or ask the sender for a new link.";
        void dialog
          .showMessageBox({
            type: "info",
            message,
            detail,
            buttons: ["OK"],
          })
          .catch(() => {})
          .finally(() => {
            showingNotice = false;
          });
      },
      confirmHandoffOrigin: async (origin) => {
        const result = await dialog.showMessageBox({
          type: "question",
          message: `Sign in to ${origin}?`,
          detail: `Open Artifacts Desktop was asked to sign in to ${origin} and connect this computer. Only continue if you clicked Open in Desktop from your own workspace.`,
          buttons: ["Cancel", "Sign in"],
          defaultId: 0,
          cancelId: 0,
        });
        return (
          typeof result === "object" &&
          result !== null &&
          "response" in result &&
          (result as { response?: unknown }).response === 1
        );
      },
      getContentBounds: () => mainWindow.getContentBounds(),
      sendToChrome: (channel, payload) => {
        mainWindow.webContents.send(channel, payload);
      },
    },
    createView: (prefs): HostWebContentsViewAdapter => {
      if (prefs.partition && isServerPartition(prefs.partition)) {
        ensureServerSessionGuarded(
          electron.session?.fromPartition(prefs.partition),
        );
      }
      const view = new WebContentsView({
        webPreferences: { ...prefs, ...testRendering },
      });
      view.webContents.on("before-input-event", (event, input) =>
        shortcut(event, input, view.webContents),
      );
      view.webContents.on("before-input-event", onHistoryKey);
      const wc = view.webContents;
      const valid = () => !!runtimeRef?.isWorkspace(wc);
      find.watch(wc);
      let historyState = { canGoBack: false, canGoForward: false };
      const document = workspaceDocument(
        wc,
        source,
        platform === "darwin",
        valid,
        () => historyState,
        () => themeController.preference(),
      );
      workspaceDocs.add(document);
      wc.on("destroyed", () => {
        workspaceDocs.delete(document);
      });
      const setHistoryState = (canGoBack: boolean, canGoForward: boolean) => {
        historyState = {
          canGoBack: canGoBack === true,
          canGoForward: canGoForward === true,
        };
        document.setHistory(historyState);
      };
      const cancelSwipe = () => {
        document.cancelSwipe();
      };
      const cancelUncommittedSwipe = () => {
        document.cancelUncommittedSwipe();
      };
      // Record real OS macOS Cmd+Arrow keyDown timestamps so untrusted
      // artifact iframes cannot trigger navigation via forged swipe.key posts.
      wc.on("before-input-event", (_event, raw) => {
        if (platform !== "darwin") return;
        const input = raw as {
          type?: string;
          key?: string;
          meta?: boolean;
          shift?: boolean;
          alt?: boolean;
          control?: boolean;
          isComposing?: boolean;
        };
        if (
          input?.type !== "keyDown" ||
          input.isComposing ||
          !input.meta ||
          input.shift ||
          input.alt ||
          input.control
        )
          return;
        const direction =
          input.key === "ArrowLeft"
            ? "back"
            : input.key === "ArrowRight"
              ? "forward"
              : null;
        if (!direction) return;
        lastHardwareCmdArrow = { direction, at: Date.now() };
      });
      wc.on("blur", cancelSwipe);
      let presenter: InstanceType<typeof BrowserWindow> | undefined;
      let presenterTarget = "";
      const invalidate = () => {
        cancelSwipe();
        find.reset(wc);
        clearSlot(wc);
        document.reset();
        presenter?.destroy?.();
        presenter = undefined;
      };
      wc.on("did-navigate", invalidate);
      wc.on("did-navigate-in-page", (_, next, main) => {
        if (main) {
          // Keep committed exit animations & momentum-tail preventDefault() alive
          // across SPA back/forward navigations; only cancel uncommitted pulls.
          cancelUncommittedSwipe();
          find.reset(wc);
        }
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
            ...webPreferencesForZone("server", {
              instanceOrigin: new URL(url).origin,
              allowDevHttp,
            }),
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
        setHistoryState,
        cancelSwipe,
        notifyWorkspace: document.notify,
        ensureWorkspaceReady: document.ensureReady,
        command: async (action, query) => {
          if (action === "find") {
            find.open(wc);
            return undefined;
          }
          const result = await pageCommand(wc, dialog, valid, action, query);
          if (action === "in" || action === "out" || action === "reset")
            find.resize();
          return result;
        },
        navigateInPage: wc.executeJavaScript
          ? async (targetUrl) => {
              if (!valid() || wc.isDestroyed()) return false;
              const script = buildInPageArtifactJumpScript(
                wc.mainFrame.url,
                targetUrl,
              );
              if (!script) return false;
              try {
                return (await wc.executeJavaScript?.(script)) === true;
              } catch {
                return false;
              }
            }
          : undefined,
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
        workspaceContents: isServerPartition(prefs.partition)
          ? view.webContents
          : undefined,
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
          if (!visible) {
            cancelSwipe();
            find.reset(wc);
          }
          view.setVisible(visible);
          if (visible) visibleContents = wc;
          else if (visibleContents === wc) visibleContents = undefined;
          placeSettings();
        },
        destroy: () => {
          if (visibleContents === wc) visibleContents = undefined;
          invalidate();
          mainWindow.contentView.removeChildView(view);
          view.webContents.close?.();
        },
      };
    },
    // Keep one chooser attached to Desktop even with a focused workspace
    // WebContentsView. On macOS the parent makes this a window sheet.
    dialog: {
      async showOpenDialog(options) {
        if (pickerOpen) return { canceled: true, filePaths: [] };
        pickerOpen = true;
        try {
          return await dialog.showOpenDialog(mainWindow, options);
        } catch (error) {
          notice("Unable to complete this action.");
          throw error;
        } finally {
          pickerOpen = false;
        }
      },
    },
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
      updateState: () => updates.state(),
      quitNow: () => {
        quitting = true;
        app.quit();
      },
      restartToUpdate: async () => {
        quitting = true;
        // The workspace is already torn down. Exit even if native staging
        // fails asynchronously or the download disappeared during shutdown.
        try {
          if (updates.install(() => app.quit())) return { ok: true };
        } catch {
          logDesktop(busHome, "update failed");
        }
        app.quit();
        return { ok: false };
      },
    },
    trayHost,
    readClipboardCapture: () =>
      electron.clipboard ? readClipboardCapture(electron.clipboard) : null,
    settings,
    reportFeedFailure: reportNotificationFailure,
    notification(test) {
      try {
        if (!electron.Notification?.isSupported()) {
          reportNotificationFailure("unsupported");
          return "unavailable";
        }
      } catch {
        reportNotificationFailure("unsupported");
        return "unavailable";
      }
      // Electron can confirm support, but cannot confirm OS permission or delivery.
      if (!test) return "unknown";
      return notifyNative(
        electron.Notification,
        false,
        {
          title: "Open Artifacts",
          body: "This is a test notification.",
          open: () => mainWindow.focus(),
          snooze: () => {},
        },
        reportNotificationFailure,
      )
        ? "requested"
        : "failed";
    },
    notify: (alert) =>
      notifyNative(
        electron.Notification,
        platform === "darwin" && isPackaged,
        alert,
        reportNotificationFailure,
      ),
    busSupervisor,
    revokeSession: async (origin, tokenId, token) => {
      await Promise.all([
        revocations.revoke(origin, tokenId, token),
        memory.forget(origin, tokenId).catch(() => {}),
      ]);
    },
    signInRunner: async (origin) => {
      const runSeq = ++signInRunSeq;
      if (activeSignInSession) {
        const previous = activeSignInSession;
        activeSignInSession = null;
        await previous.cancel().catch(() => {});
      }
      if (runSeq !== signInRunSeq) throw new SignInError("cancelled");
      if (origin === signupTarget.signupOrigin) {
        const signup = startSignupHandoff({ target: signupTarget });
        const activeSession = {
          origin,
          reopenUrl: signup.url as string | null,
          cancel: signup.cancel,
        };
        activeSignInSession = activeSession;
        activeDeepLinkHandler = signup.receive;
        try {
          const [callback] = await Promise.all([
            signup.result,
            shell.openExternal(signup.url),
          ]);
          activeSession.reopenUrl = null;
          focusWindow?.();
          try {
            return await exchangeAuthCode({
              ...callback,
              seedMemory: memory.seed,
              fetchFn: fetchImpl,
            });
          } catch (error) {
            if (error instanceof SignInError) throw error;
            throw new SignInError("error", callback.instanceOrigin);
          }
        } finally {
          if (activeSignInSession === activeSession) {
            activeSignInSession = null;
            activeDeepLinkHandler = null;
          }
          await signup.cancel();
        }
      }
      if (isAnySignupOrigin(origin)) {
        throw new SignInError("error");
      }
      const session = await startLoopbackSession({
        instanceOrigin: origin,
        allowDevHttp,
      });
      if (runSeq !== signInRunSeq) {
        await session.cancel().catch(() => {});
        throw new SignInError("cancelled");
      }
      const authorize = new URL(session.authorizeUrl);
      authorize.searchParams.set("memory", "1");
      const activeSession = {
        origin,
        reopenUrl: authorize.href as string | null,
        cancel: session.cancel,
      };
      activeSignInSession = activeSession;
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
        void shell.openExternal(authorize.href);
        const outcome = await Promise.race([
          session.waitForCallback(),
          deepLinkPromise,
        ]);
        activeSession.reopenUrl = null;
        if (!outcome.ok) {
          const { reason } = outcome;
          if (
            reason === "timeout" ||
            reason === "cancelled" ||
            reason === "expired"
          )
            throw new SignInError(reason);
          if (
            reason === "denied" &&
            (outcome.error === "access_denied" || outcome.error === "declined")
          )
            throw new SignInError("denied");
          throw new Error(`Sign-in failed: ${outcome.reason}`);
        }
        focusWindow?.();
        // Return even a late exchange to the runtime. Its generation check
        // revokes credentials issued while the user was cancelling.
        return await exchangeAuthCode({
          instanceOrigin: origin,
          allowDevHttp,
          code: outcome.code,
          codeVerifier: outcome.codeVerifier,
          redirectUri: session.redirectUri,
          seedMemory: memory.seed,
          fetchFn: fetchImpl,
        });
      } finally {
        if (activeSignInSession === activeSession) {
          activeSignInSession = null;
          activeDeepLinkHandler = null;
        }
        await session.cancel();
      }
    },
    reopenSignIn: async () => {
      if (!activeSignInSession) return false;
      if (activeSignInSession.reopenUrl) {
        await shell.openExternal(activeSignInSession.reopenUrl);
      }
      return true;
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
      const normalizedOrigin = origin.replace(/\/$/, "");
      const targetUrl = `${normalizedOrigin}/`;
      const name = normalizedOrigin.startsWith("https:")
        ? "__Host-oa_session"
        : "oa_session";
      const targetSession = sessionForOrigin(normalizedOrigin);
      const stored = await targetSession?.cookies?.get?.({
        url: targetUrl,
        name,
      });
      if (stored?.some((c) => c.name === name && c.value.length > 0)) {
        return true;
      }
      // One-time upgrade migration: if the user's legacy session cookie lives
      // in PARTITION_SERVERS, copy it to this instance's isolated partition
      // and clear the legacy copy so future sign-out/removal wipes cleanly.
      if (legacyMigratedOrigin === normalizedOrigin) {
        const legacyCookies =
          electron.session?.fromPartition(PARTITION_SERVERS)?.cookies;
        const legacyStored = await legacyCookies?.get?.({
          url: targetUrl,
          name,
        });
        const match = legacyStored?.find(
          (c) => c.name === name && c.value.length > 0,
        );
        if (match && targetSession?.cookies) {
          await installWebSessionCookie(
            targetSession.cookies,
            normalizedOrigin,
            {
              name,
              value: match.value,
              path: "/",
              httpOnly: true,
              secure: normalizedOrigin.startsWith("https:"),
              sameSite: "lax",
            },
          );
          await legacyCookies?.remove(targetUrl, name).catch(() => {});
          return true;
        }
      }
      return false;
    },
    onInstallSessionCookie: async (origin, cookie) => {
      const cookies = sessionForOrigin(origin)?.cookies;
      if (!cookies) throw new Error("Workspace cookie storage is unavailable");
      await installWebSessionCookie(cookies, origin, cookie);
    },
    onClearSessionCookies: async (origin) => {
      await clearSessionCookiesForOrigin(origin);
    },
    guidedApps: () =>
      guidedApps(homeDir, process.env, platform, {
        applicationsDir: isPackaged
          ? undefined
          : process.env.OA_DESKTOP_APPLICATIONS_DIR,
        ...(platform === "linux" &&
        !isPackaged &&
        process.env.OA_DESKTOP_APPLICATIONS_DIR
          ? { linuxPackageExe: null }
          : {}),
      }),
    detectConnectorsFn: async (refresh) =>
      connectors.list(refresh).map(forChrome),
    copyConnectorFn: (origin, id) => {
      if (!electron.clipboard) throw new Error("Copy unavailable");
      electron.clipboard.writeText(
        connectorClipboardText(
          `${origin}/mcp`,
          id,
          desktopProxyEntry(busHome, origin, platform),
        ),
      );
    },
    disconnectConnectorFn: async (id) =>
      forChrome(await connectors.disconnect(id)),
    connectConnectorFn: async (id, action) =>
      forChrome(await connectors.connect(id, action)),
    restartConnectorAppFn: async (id) => {
      const result = await (opts.restartConnectorApp ?? restartConnectorApp)(
        id,
        { platform },
      );
      if (!result.ok) logDesktop(busHome, "connector error restart");
      connectors.reset();
      return result;
    },
  });

  runtimeRef = runtime;
  const quickCaptureShortcut = createQuickCaptureShortcutController(
    electron.globalShortcut,
    () => {
      void runtimeRef?.openQuickCapture().catch(() => {});
    },
    {
      enabled: !headless,
      onError: (reason) => {
        logDesktop(busHome, `quick-capture shortcut ${reason}`);
      },
    },
  );
  quickCaptureShortcut.register();
  const mac = platform === "darwin";
  Menu?.setApplicationMenu?.(
    Menu.buildFromTemplate(applicationMenu(mac, runCommand)),
  );
  mainWindow.on("app-command", (_, command) => {
    if (command === "browser-backward") runtime.navigateHistory("back");
    if (command === "browser-forward") runtime.navigateHistory("forward");
  });
  mainWindow.on("blur", () => {
    runtime.cancelSwipe?.();
  });
  if (mac)
    mainWindow.on("swipe", (_, direction) => {
      const target =
        direction === "left"
          ? "back"
          : direction === "right"
            ? "forward"
            : null;
      if (!target) return;
      if (
        lastWheelCommit &&
        lastWheelCommit.direction === target &&
        Date.now() - lastWheelCommit.at < 350
      )
        return;
      runtime.cancelSwipe?.();
      runtime.navigateHistory(target);
    });

  mainWindow.on("resize", () => {
    runtime.handleWindowResize();
    find.resize();
  });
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
  let stopUpdates: (() => void) | undefined;
  app.on("will-quit", () => {
    quitting = true;
    quickCaptureShortcut.dispose();
    stopUpdates?.();
    connectors.reset();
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
    for (const id of [...secondaryWindows.keys()]) {
      closeSecondaryWindowsForInstance(id);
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
  void initialized.then(() => {
    if (!canSendUpdates() || !updates.state().automatic) return;
    sendUpdate();
    stopUpdates = updates.start();
  });
  return { runtime };
}
