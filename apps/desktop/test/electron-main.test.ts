import { createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { partitionForInstanceOrigin } from "@oa/desktop-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logBus } from "../src/main/desktop-logs.ts";
import * as updaterModule from "../src/main/desktop-updater.ts";
import {
  bootElectronDesktop,
  type ElectronCookieSetDetails,
  type ElectronModuleLike,
  type ElectronSessionLike,
  guardContentPermissions,
  registerDesktopSchemes,
  setupChromeWindowGuards,
  windowsFileArgument,
} from "../src/main/electron-main.ts";
import { startLoopbackOAuthSession } from "../src/main/oauth-loopback.ts";

describe("Electron main-process bootstrap security, single-instance lock & deep links", {
  timeout: process.platform === "win32" ? 20_000 : 10_000,
}, () => {
  it("only permits the named blank settings view from the trusted chrome entry", () => {
    const setWindowOpenHandler = vi.fn();
    const mainFrame = { url: "app://desktop/", executeJavaScript: vi.fn() };
    const createSettingsWindow = vi.fn();
    setupChromeWindowGuards(
      { mainFrame, send: vi.fn(), setWindowOpenHandler },
      { createSettingsWindow },
    );
    const open = setWindowOpenHandler.mock.calls[0]?.[0];
    const request = { frameName: "oa-native-settings", url: "about:blank" };
    expect(open(request)).toEqual({
      action: "allow",
      createWindow: createSettingsWindow,
    });
    expect(open({ ...request, frameName: "_blank" })).toEqual({
      action: "deny",
    });
    expect(open({ ...request, url: "https://team.example" })).toEqual({
      action: "deny",
    });
    mainFrame.url = "https://team.example/";
    expect(open(request)).toEqual({ action: "deny" });
  });
  const tempDirs: string[] = [];
  const activeCleanups: Array<() => void> = [];

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  };

  afterEach(() => {
    // Always run registered will-quit listeners first so SQLite sync stores
    // (local-sync.sqlite) and loopback servers close before temp dir removal,
    // even if a test fails or times out before its own finally block runs.
    while (activeCleanups.length > 0) {
      const cleanup = activeCleanups.pop();
      try {
        cleanup?.();
      } catch {
        // Best-effort teardown; individual test assertions already ran.
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      }
    }
  });

  function makeMockElectron(
    opts: { singleInstanceLock?: boolean; isPackaged?: boolean } = {},
  ) {
    const userData = mkdtempSync(join(tmpdir(), "oa-em-userdata-"));
    const home = mkdtempSync(join(tmpdir(), "oa-em-home-"));
    tempDirs.push(userData, home);

    const appListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    activeCleanups.push(() => {
      for (const fn of appListeners.get("will-quit") ?? []) fn();
    });
    const winListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const webContentsListeners = new Map<
      string,
      Array<(...args: unknown[]) => void>
    >();
    const ipcHandlers = new Map<
      string,
      (
        event: {
          sender?: unknown;
          senderFrame: { url: string; isMainFrame: boolean } | null | undefined;
        },
        payload: unknown,
      ) => Promise<unknown>
    >();
    const registeredSchemes: unknown[] = [];
    let chromeWindowOpenHandler:
      | ((details: { url: string }) => { action: "deny" })
      | null = null;
    let permissionRequestHandler:
      | ((
          wc: unknown,
          permission: string,
          cb: (allowed: boolean) => void,
        ) => void)
      | null = null;
    let permissionCheckHandler: (() => boolean) | null = null;
    let windowCreated = 0;
    const windowOptions: Array<Record<string, unknown>> = [];
    const insertCSS = vi.fn(async (_css: string) => "css-key");
    const quit = vi.fn();
    const focus = vi.fn();
    const isMinimized = vi.fn(() => false);
    const restore = vi.fn();
    const show = vi.fn();
    const webContentsObj = {
      send: vi.fn(),
      insertCSS,
      on(event: string, fn: (...args: unknown[]) => void) {
        const list = webContentsListeners.get(event) ?? [];
        list.push(fn);
        webContentsListeners.set(event, list);
      },
      setWindowOpenHandler(
        fn: (details: { url: string }) => { action: "deny" },
      ) {
        chromeWindowOpenHandler = fn;
      },
      session: {
        setPermissionRequestHandler(
          fn: (
            wc: unknown,
            permission: string,
            cb: (allowed: boolean) => void,
          ) => void,
        ) {
          permissionRequestHandler = fn;
        },
        setPermissionCheckHandler(fn: () => boolean) {
          permissionCheckHandler = fn;
        },
      },
    };

    const electron: ElectronModuleLike = {
      app: {
        isPackaged: opts.isPackaged,
        requestSingleInstanceLock: vi.fn(() => opts.singleInstanceLock ?? true),
        whenReady: vi.fn(async () => {}),
        getPath: (name) => (name === "userData" ? userData : home),
        quit,
        exit: vi.fn(),
        on(event, listener) {
          const list = appListeners.get(event) ?? [];
          list.push(listener);
          appListeners.set(event, list);
        },
      },
      protocol: {
        registerSchemesAsPrivileged(schemes) {
          registeredSchemes.push(...schemes);
        },
        handle: vi.fn(),
      },
      BrowserWindow: class MockBrowserWindow {
        contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
        webContents = webContentsObj;
        constructor(options: Record<string, unknown>) {
          windowCreated += 1;
          windowOptions.push(options);
        }
        loadURL = vi.fn(async () => {});
        minimize = vi.fn();
        isMinimized = isMinimized;
        restore = restore;
        maximize = vi.fn();
        unmaximize = vi.fn();
        isMaximized = vi.fn(() => false);
        close = vi.fn();
        show = show;
        focus = focus;
        getContentBounds = () => ({ width: 1200, height: 820 });
        on(event: string, fn: (...args: unknown[]) => void) {
          const list = winListeners.get(event) ?? [];
          list.push(fn);
          winListeners.set(event, list);
        }
      },
      WebContentsView: class MockWebContentsView {
        webContents = {
          mainFrame: { url: "", origin: "", send: vi.fn() },
          isDestroyed: () => false,
          loadURL: vi.fn(async () => {}),
          on: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          close: vi.fn(),
        };
        setBounds = vi.fn();
        setVisible = vi.fn();
      },
      ipcMain: {
        handle(channel, listener) {
          ipcHandlers.set(channel, listener);
        },
      },
      dialog: {
        showMessageBox: vi.fn(async () => ({})),
        showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      },
      safeStorage: {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (plain) =>
          Buffer.from(`enc:${plain}`, "utf8"),
        decryptStringAsync: async (buf) => ({
          result: buf.toString("utf8").replace(/^enc:/, ""),
          shouldReEncrypt: false,
        }),
      },
      shell: {
        openExternal: vi.fn(async () => {}),
        showItemInFolder: vi.fn(),
      },
    };

    return {
      electron,
      appListeners,
      winListeners,
      webContentsListeners,
      ipcHandlers,
      registeredSchemes,
      webContentsObj,
      quit,
      focus,
      isMinimized,
      restore,
      show,
      getWindowCreated: () => windowCreated,
      windowOptions,
      insertCSS,
      getChromeWindowOpenHandler: () => chromeWindowOpenHandler,
      getPermissionRequestHandler: () => permissionRequestHandler,
      getPermissionCheckHandler: () => permissionCheckHandler,
    };
  }

  it("registers app:// privileged scheme synchronously and exits early if single-instance lock is denied", async () => {
    const mock = makeMockElectron({ singleInstanceLock: false });
    registerDesktopSchemes(mock.electron.protocol);
    expect(mock.registeredSchemes).toEqual([
      expect.objectContaining({ scheme: "app" }),
    ]);

    const result = await bootElectronDesktop(mock.electron);
    expect(result).toBeNull();
    expect(mock.quit).toHaveBeenCalledTimes(1);
    expect(mock.getWindowCreated()).toBe(0);
  });

  it.each([
    [
      { x: 0, y: 0, width: 1024, height: 768 },
      { x: 0, y: 0, width: 1024, height: 768 },
    ],
    [
      { x: 0, y: 0, width: 1440, height: 900 },
      { x: 120, y: 40, width: 1200, height: 820 },
    ],
    [
      { x: -1351, y: 24, width: 1351, height: 701 },
      { x: -1276, y: 24, width: 1200, height: 701 },
    ],
    [
      { x: 1920, y: -492, width: 360, height: 480 },
      { x: 1920, y: -492, width: 360, height: 480 },
    ],
  ])(
    "fits the first window inside the primary work area %o",
    async (workArea, expected) => {
      const mock = makeMockElectron();
      const primary = { workArea };
      const other = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
      mock.electron.screen = {
        getPrimaryDisplay: () => primary,
        getAllDisplays: () => [other, primary],
        getDisplayMatching: () => other,
        getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      };
      const booted = await bootElectronDesktop(mock.electron);
      try {
        expect(mock.windowOptions[0]).toMatchObject({
          ...expected,
          minWidth: Math.min(390, workArea.width),
          minHeight: Math.min(540, workArea.height),
        });
      } finally {
        booted?.runtime.stop();
      }
    },
  );

  it("applies the saved Appearance before the window exists and pushes OS changes to the chrome (#5703)", async () => {
    const mock = makeMockElectron();
    writeFileSync(
      join(mock.electron.app.getPath("userData"), "theme-preference"),
      "dark",
    );
    const updated: Array<() => void> = [];
    let osDark = false;
    const nativeTheme = {
      themeSource: "system" as "system" | "light" | "dark",
      get shouldUseDarkColors() {
        return nativeTheme.themeSource === "system"
          ? osDark
          : nativeTheme.themeSource === "dark";
      },
      on: (_event: "updated", fn: () => void) => updated.push(fn),
    };
    mock.electron.nativeTheme = nativeTheme;
    const booted = await bootElectronDesktop(mock.electron);
    try {
      // Set before the chrome window is created, so its first paint matches.
      expect(nativeTheme.themeSource).toBe("dark");
      mock.webContentsObj.send.mockClear();
      // A saved explicit choice ignores the OS.
      osDark = true;
      for (const fn of updated) fn();
      expect(mock.webContentsObj.send).toHaveBeenCalledWith(
        "app:state-changed",
        { theme: "dark" },
      );
    } finally {
      booted?.runtime.stop();
    }
  });

  it("starts on the OS theme when no Appearance was ever reported (#5703)", async () => {
    const mock = makeMockElectron();
    const nativeTheme = {
      themeSource: "dark" as "system" | "light" | "dark",
      shouldUseDarkColors: false,
      on: () => {},
    };
    mock.electron.nativeTheme = nativeTheme;
    const booted = await bootElectronDesktop(mock.electron);
    try {
      expect(nativeTheme.themeSource).toBe("system");
    } finally {
      booted?.runtime.stop();
    }
  });

  it("preserves Windows Open With files in packaged and development launches", () => {
    const exe = "C:\\Program Files\\Open Artifacts\\Open Artifacts.exe";
    const file = "D:\\My Notes\\Board.md";
    const entry = "C:\\src\\desktop";
    expect(windowsFileArgument([exe, file], true)).toBe(file);
    expect(windowsFileArgument([exe, "--flag", entry, file], false)).toBe(file);
    expect(
      windowsFileArgument(
        [exe, "--require", "C:\\loader.js", ".", file],
        false,
      ),
    ).toBe(file);
    expect(windowsFileArgument([exe, "--flag", entry], false)).toBeUndefined();
  });

  function bootWithLogin(
    mock: ReturnType<typeof makeMockElectron>,
    platform: NodeJS.Platform,
    enrollment?: () => Promise<{ name?: string }>,
    fetchFn: typeof fetch = async () => Response.json({ flags: {} }),
  ) {
    mock.electron.session = {
      fromPartition: () => ({
        cookies: {
          set: vi.fn(async () => {}),
          remove: vi.fn(async () => {}),
        },
      }),
    };
    mock.electron.shell.openExternal = async (url) => {
      const params = new URL(url).searchParams;
      const callback = new URL(params.get("redirect_uri") ?? "");
      callback.searchParams.set("code", "test_code");
      callback.searchParams.set("state", params.get("state") ?? "");
      const res = await fetch(callback);
      await res.body?.cancel();
    };
    const resourcesDir = join(
      mock.electron.app.getPath("userData"),
      "resources",
    );
    mkdirSync(join(resourcesDir, "runtime"), { recursive: true });
    for (const name of [
      "oa-bus.mjs",
      platform === "win32" ? "node.exe" : "node",
    ])
      writeFileSync(join(resourcesDir, "runtime", name), "test fixture");
    return bootElectronDesktop(mock.electron, {
      platform,
      resourcesDir,
      createWorkspaceBusFn: enrollment
        ? (_home, supervisor) => ({
            start: () => {},
            stop: () => {},
            ensureEnrollment: enrollment,
            getStatus: () => supervisor.getStatus(),
          })
        : undefined,
      fetchFn,
      exchangeAuthCode: async ({ instanceOrigin }) => ({
        instanceOrigin,
        sessionToken: "test",
        webSessionCookie: {
          name: "__Host-oa_session",
          value: "test",
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "lax",
        },
      }),
    });
  }

  it("writes only the HTTP category to desktop.log after a failed sign-in poll", async () => {
    const mock = makeMockElectron();
    const openPath = vi.fn(async (_dir: string) => "");
    mock.electron.shell.openPath = openPath;
    const booted = await bootWithLogin(
      mock,
      "darwin",
      undefined,
      async (input) =>
        String(input).includes("/desktop/feed")
          ? new Response("private response", { status: 403 })
          : Response.json({ flags: {} }),
    );
    if (!booted) throw Error("Boot failed");
    try {
      const sender = {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/", isMainFrame: true },
      };
      await mock.ipcHandlers.get("auth:start-sign-in")?.(sender, {
        instanceOrigin: "https://team.example",
      });
      await mock.ipcHandlers.get("app:settings")?.(sender, { action: "logs" });
      const logs = join(mock.electron.app.getPath("home"), ".oa-bus", "logs");
      expect(openPath).toHaveBeenCalledExactlyOnceWith(logs);
      const log = readFileSync(join(logs, "desktop.log"), "utf8");
      expect(log).toContain("startup version=");
      expect(log).toMatch(/^[0-9T:.Z-]+ notifications http-403$/m);
      expect(log).not.toMatch(
        /team\.example|private response|Bearer|desktop\/feed/,
      );
    } finally {
      booted.runtime.stop();
    }
  });

  it.each(["darwin", "win32"] as const)(
    "starts the feed on %s sign-in and opens the clicked thread",
    async (platform) => {
      const mock = makeMockElectron();
      mock.electron.app.setAppUserModelId = vi.fn();
      const toast = new EventEmitter();
      const shown = once(toast, "shown");
      mock.electron.Notification = class extends EventEmitter {
        static isSupported() {
          return true;
        }
        show() {
          toast.once("click", () => this.emit("click"));
          toast.once("failed", () =>
            this.emit("failed", {}, "private OS error"),
          );
          toast.emit("shown");
        }
        close() {}
      };
      const calls: unknown[] = [];
      const origin = "https://team.example";
      const booted = await bootWithLogin(
        mock,
        platform,
        undefined,
        async (input, init) => {
          if (!String(input).includes("/desktop/feed"))
            return Response.json({ flags: {} });
          calls.push([input, init?.headers]);
          const first = calls.length === 1;
          return Response.json({
            cursor: first ? "one" : "two",
            counts: { asks: 0 },
            items: first
              ? []
              : [
                  {
                    id: "abc",
                    kind: "mention",
                    actor: { kind: "agent", name: "Design", me: false },
                    artifact: { id: "page", title: "Memo" },
                    text: "Hi",
                    href: "/a/page?thread=123",
                    createdAt: "2026-12-14T00:00:00Z",
                  },
                ],
          });
        },
      );
      if (!booted) throw Error("Boot failed");
      try {
        if (platform === "win32")
          expect(mock.electron.app.setAppUserModelId).toHaveBeenCalledWith(
            "com.openartifacts.desktop",
          );
        await mock.ipcHandlers.get("auth:start-sign-in")?.(
          {
            sender: mock.webContentsObj,
            senderFrame: { url: "app://desktop/", isMainFrame: true },
          },
          { instanceOrigin: origin },
        );
        expect(calls).toEqual([
          [`${origin}/api/v1/desktop/feed`, { Authorization: "Bearer test" }],
        ]);
        booted.runtime.pollFeed();
        await shown;
        expect(calls[1]).toEqual([
          `${origin}/api/v1/desktop/feed?since=one`,
          { Authorization: "Bearer test" },
        ]);
        mock.show.mockClear();
        mock.focus.mockClear();
        toast.emit("click");
        expect(mock.show).toHaveBeenCalledOnce();
        expect(mock.focus).toHaveBeenCalledOnce();
        const tabs = booted.runtime.tabManager.getTabBarSnapshot();
        expect(
          tabs.visibleTabs.find((t) => t.id === tabs.activeTabId)?.url,
        ).toBe(`${origin}/a/page?thread=123`);
        toast.emit("failed");
        const log = readFileSync(
          join(
            mock.electron.app.getPath("home"),
            ".oa-bus",
            "logs",
            "desktop.log",
          ),
          "utf8",
        );
        expect(log).toMatch(/^[0-9T:.Z-]+ notifications show-failed$/m);
        expect(log).not.toMatch(
          /private OS error|team\.example|thread=123|Memo/,
        );
        const next = "https://next.example";
        await mock.ipcHandlers.get("auth:start-sign-in")?.(
          {
            sender: mock.webContentsObj,
            senderFrame: { url: "app://desktop/", isMainFrame: true },
          },
          { instanceOrigin: next },
        );
        expect(calls[2]).toEqual([
          `${next}/api/v1/desktop/feed`,
          { Authorization: "Bearer test" },
        ]);
      } finally {
        booted.runtime.stop();
      }
    },
  );

  it.each([
    ["timeout", "timeout"],
    ["access_denied", "denied"],
    ["declined", "denied"],
    ["server_error", null],
  ])(
    "reports the loopback outcome for %s across IPC",
    async (outcome, reason) => {
      const mock = makeMockElectron();
      let expire!: () => void;
      mock.electron.shell.openExternal = async (url) => {
        if (outcome === "timeout") return expire();
        const params = new URL(url).searchParams;
        const callback = new URL(params.get("redirect_uri") ?? "");
        callback.searchParams.set("state", params.get("state") ?? "");
        callback.searchParams.set("error", outcome);
        const res = await fetch(callback);
        await res.body?.cancel();
      };
      const exchangeAuthCode = vi.fn();
      const booted = await bootElectronDesktop(mock.electron, {
        exchangeAuthCode,
        startLoopbackOAuthSession: (options) =>
          startLoopbackOAuthSession({
            ...options,
            scheduleTimer(fn) {
              expire = fn;
            },
          }),
      });
      try {
        const result = mock.ipcHandlers.get("auth:start-sign-in")?.(
          {
            sender: mock.webContentsObj,
            senderFrame: { url: "app://desktop/", isMainFrame: true },
          },
          { instanceOrigin: "https://team.example" },
        );
        if (reason)
          await expect(result).resolves.toEqual({ ok: false, reason });
        else await expect(result).rejects.toThrow("Sign-in failed");
        expect(exchangeAuthCode).not.toHaveBeenCalled();
      } finally {
        booted?.runtime.stop();
      }
    },
  );

  it("attaches a single native picker to the main window and releases it after cancel or failure", async () => {
    const mock = makeMockElectron();
    const dismissed = { canceled: true, filePaths: [] };
    let dismiss!: () => void;
    const open = vi
      .fn<ElectronModuleLike["dialog"]["showOpenDialog"]>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            dismiss = () => resolve(dismissed);
          }),
      )
      .mockRejectedValueOnce(new Error("Native chooser failed"))
      .mockResolvedValue(dismissed);
    mock.electron.dialog.showOpenDialog = open;
    const booted = await bootWithLogin(mock, "darwin");
    const sender = {
      sender: mock.webContentsObj,
      senderFrame: { url: "app://desktop/", isMainFrame: true },
    };
    const pick = () =>
      mock.ipcHandlers.get("folders:pick-and-add")?.(sender, {});
    try {
      await mock.ipcHandlers.get("auth:start-sign-in")?.(sender, {
        instanceOrigin: "https://team.example",
      });
      const first = pick();
      await expect(pick()).resolves.toEqual({ canceled: true });
      expect(open).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ webContents: mock.webContentsObj }),
        {
          title: "Choose a folder to sync with Open Artifacts",
          properties: ["openDirectory", "createDirectory"],
        },
      );
      dismiss();
      await expect(first).resolves.toEqual({ canceled: true });
      await expect(pick()).rejects.toThrow("Native chooser failed");
      expect(mock.electron.dialog.showMessageBox).toHaveBeenCalledOnce();
      await expect(pick()).resolves.toEqual({ canceled: true });
      expect(open).toHaveBeenCalledTimes(3);
    } finally {
      booted?.runtime.stop();
    }
  });

  it.each([
    ["enroll-machine", "enroll this computer"],
    ["connections", "verify this app"],
  ])(
    "separates %s timeouts from file errors without exposing credentials",
    async (endpoint, step) => {
      const mock = makeMockElectron();
      const origin = "https://team.example";
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const deadlines: number[] = [];
      const storageError = Object.assign(new Error("private file name"), {
        code: "ENOSPC",
      });
      const enrollment = vi.fn(async () => ({}));
      const booted = await bootWithLogin(
        mock,
        process.platform === "win32" ? "win32" : "darwin",
        endpoint === "connections" ? enrollment : undefined,
        async (input, init) => {
          if (String(input) !== `${origin}/api/v1/desktop/${endpoint}`)
            return Response.json({ flags: {} });
          const index = timeout.mock.results.findIndex(
            (r) => r.value === init?.signal,
          );
          deadlines.push(timeout.mock.calls[index]?.[0] ?? -1);
          throw new DOMException("private request body", "TimeoutError");
        },
      );
      if (!booted) throw new Error("Missing runtime");
      const sender = {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/", isMainFrame: true },
      };
      const connect = () =>
        mock.ipcHandlers.get("connectors:connect")?.(sender, {
          connectorId: "cursor",
        });
      try {
        await mock.ipcHandlers.get("auth:start-sign-in")?.(sender, {
          instanceOrigin: origin,
        });
        expect(await connect()).toMatchObject({
          ok: false,
          error: `The workspace took too long to ${step}. Check your connection and retry.`,
        });
        expect(deadlines.at(-1)).toBe(15_000);
        if (endpoint === "connections") {
          await expect(booted.runtime.connectionQuery(origin)).rejects.toThrow(
            step,
          );
          expect(deadlines.at(-1)).toBe(5000);
          enrollment.mockRejectedValueOnce(storageError);
          expect(await connect()).toMatchObject({
            ok: false,
            error: "Free some disk space for the Desktop launcher and retry.",
          });
        }
      } finally {
        timeout.mockRestore();
        booted.runtime.stop();
      }
    },
  );

  it.each([
    ["darwin", "macos", true],
    ["win32", "windows", true],
    ["linux", "linux", false],
  ] as const)(
    "opens the private folder receiving both logs on %s",
    async (platform, os, packaged) => {
      const mock = makeMockElectron();
      const { app, shell } = mock.electron;
      app.getVersion = () => "1.2.3";
      app.isPackaged = packaged;
      const busHome = join(app.getPath("home"), ".oa-bus");
      const logs = join(busHome, "logs");
      const openPath = vi.fn(async (_dir: string) => "");
      shell.openPath = openPath;
      const booted = await bootWithLogin(mock, platform, async () => ({}));
      const sender = {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/", isMainFrame: true },
      };
      const show = () =>
        mock.ipcHandlers.get("app:settings")?.(sender, { action: "logs" });
      try {
        expect(readdirSync(logs)).toEqual(["desktop.log"]);
        expect(readFileSync(join(logs, "desktop.log"), "utf8")).toContain(
          `startup version=1.2.3 os=${os} arch=${process.arch} mode=${packaged ? "packaged" : "development"}`,
        );
        await mock.ipcHandlers.get("auth:start-sign-in")?.(sender, {
          instanceOrigin: "https://team.example",
        });
        logBus(busHome, "helper diagnostic\n");
        await show();
        expect(openPath).toHaveBeenCalledExactlyOnceWith(logs);
        expect(readdirSync(logs).sort()).toEqual([
          "desktop-bus.log",
          "desktop.log",
        ]);
        expect(readFileSync(join(logs, "desktop.log"), "utf8")).not.toMatch(
          /team\.example|test_code/,
        );

        // Re-check the folder on every click, including after replacement.
        rmSync(logs, { recursive: true });
        await show();
        expect(readFileSync(join(logs, "desktop.log"), "utf8")).toContain(
          "logs requested",
        );
        rmSync(logs, { recursive: true });
        symlinkSync(app.getPath("userData"), logs, "junction");
        await expect(show()).rejects.toThrow(
          "Unable to complete desktop settings action",
        );
        expect(openPath).toHaveBeenCalledTimes(2);
      } finally {
        booted?.runtime.stop();
      }
    },
  );

  it.each(["false", "throw"])(
    "quits if install returns %s after guard confirmation",
    async (mode) => {
      const mock = makeMockElectron();
      const updates = updaterModule.desktopUpdater(undefined, () => {});
      updates.state = () => ({
        automatic: true,
        status: "ready",
        version: "2.0.0",
      });
      updates.install = vi.fn(() => {
        if (mode === "throw") throw new Error("gone");
        return false;
      });
      const factory = vi
        .spyOn(updaterModule, "desktopUpdater")
        .mockReturnValueOnce(updates);
      try {
        const booted = await bootElectronDesktop(mock.electron);
        const sender = {
          sender: mock.webContentsObj,
          senderFrame: { url: "app://desktop/", isMainFrame: true },
        };
        const manager = booted?.runtime.tabManager;
        if (!manager) throw new Error("missing tabs");
        const tab = manager.openTab(
          "https://open-artifacts.app/a/dirty",
          "Unsaved",
        );
        manager.markTabDirty(tab.id, true);
        await expect(
          mock.ipcHandlers.get("app:restart-to-update")?.(sender, {}),
        ).resolves.toMatchObject({ blockedByDirtyTabs: true });
        expect(updates.install).not.toHaveBeenCalled();
        await mock.ipcHandlers.get("app:quit-decision")?.(sender, {
          decision: "quit-anyway",
        });
        expect(updates.install).toHaveBeenCalledOnce();
        expect(mock.quit).toHaveBeenCalledOnce();
      } finally {
        factory.mockRestore();
      }
    },
  );
  it("does not start an updater that initializes after will-quit", async () => {
    const mock = makeMockElectron();
    type Native = Awaited<ReturnType<typeof updaterModule.signedUpdater>>;
    let resolve!: (native: Native) => void;
    const pending = new Promise<Native>((done) => {
      resolve = done;
    });
    const signed = vi
      .spyOn(updaterModule, "signedUpdater")
      .mockReturnValueOnce(pending);
    const factory = vi.spyOn(updaterModule, "desktopUpdater");
    try {
      await bootElectronDesktop(mock.electron);
      for (const listener of mock.appListeners.get("will-quit") ?? [])
        listener();
      resolve({} as Native);
      await pending;
      expect(factory).toHaveBeenCalledOnce();
    } finally {
      factory.mockRestore();
      signed.mockRestore();
    }
  });
  it("ignores progress after chrome destruction", async () => {
    const mock = makeMockElectron();
    const native = Object.assign(new EventEmitter(), { setFeedURL: vi.fn() });
    const signed = vi
      .spyOn(updaterModule, "signedUpdater")
      .mockResolvedValueOnce(
        native as unknown as Awaited<
          ReturnType<typeof updaterModule.signedUpdater>
        >,
      );
    try {
      await bootElectronDesktop(mock.electron);
      Object.assign(mock.webContentsObj, { isDestroyed: () => true });
      mock.webContentsObj.send.mockClear();
      native.emit("error", new Error("late failure"));
      expect(mock.webContentsObj.send).not.toHaveBeenCalled();
    } finally {
      signed.mockRestore();
    }
  });

  it("never logs raw startup metadata or failed update responses", async () => {
    const mock = makeMockElectron();
    mock.electron.app.getVersion = () => "1.2.3\nCookie: private-session";
    const request = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(
        new Error(
          "private-file-contents ?code=secret Authorization: Bearer private-token",
        ),
      );
    const booted = await bootElectronDesktop(mock.electron);
    try {
      const sender = {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/", isMainFrame: true },
      };
      await expect(
        mock.ipcHandlers.get("app:check-updates")?.(sender, {}),
      ).resolves.toEqual({ status: "unavailable" });
      const path = join(
        mock.electron.app.getPath("home"),
        ".oa-bus",
        "logs",
        "desktop.log",
      );
      const text = readFileSync(path, "utf8");
      expect(text).toContain("startup version=unknown");
      expect(text).toContain("update unavailable");
      expect(text).not.toMatch(/private|cookie|secret|authorization/i);
    } finally {
      request.mockRestore();
      booted?.runtime.stop();
    }
  });

  it("accepts a tray preference already applied on disk", async () => {
    const mock = makeMockElectron();
    mock.electron.Tray = class MockTray {
      setToolTip = vi.fn();
      setContextMenu = vi.fn();
      destroy = vi.fn();
    };
    mock.electron.Menu = { buildFromTemplate: vi.fn() };
    mock.electron.nativeImage = {
      createFromPath: vi.fn(() => ({ isEmpty: () => false })),
    };
    const booted = await bootWithLogin(mock, process.platform);
    const sender = {
      sender: mock.webContentsObj,
      senderFrame: { url: "app://desktop/", isMainFrame: true },
    };
    const toggle = () =>
      mock.ipcHandlers.get("app:settings")?.(sender, { action: "tray" });
    try {
      await mock.ipcHandlers.get("auth:start-sign-in")?.(sender, {
        instanceOrigin: "https://team.example",
      });
      const file = join(mock.electron.app.getPath("userData"), "quit-on-close");
      writeFileSync(file, "");
      expect(await toggle()).toMatchObject({ tray: false });
      rmSync(file);
      expect(await toggle()).toMatchObject({ tray: true });
    } finally {
      booted?.runtime.stop();
    }
  });

  it("forwards settings-scope redesign state and section through the real Electron pageCommand adapter (#6175)", async () => {
    const mock = makeMockElectron();
    const View = mock.electron.WebContentsView;
    let dashboardRedesign = true;
    const executedScripts: string[] = [];
    mock.electron.WebContentsView = class extends View {
      constructor(opts: ConstructorParameters<typeof View>[0]) {
        super(opts);
        this.webContents.loadURL = vi.fn(async (url: string) => {
          this.webContents.mainFrame.url = url;
          this.webContents.mainFrame.origin = new URL(url).origin;
        });
        this.webContents.executeJavaScript = vi.fn(async (script: string) => {
          executedScripts.push(script);
          if (script.includes("oa-settings")) {
            return { ok: true, redesign: dashboardRedesign };
          }
          return true;
        });
      }
    };
    const booted = await bootWithLogin(mock, process.platform);
    const sender = {
      sender: mock.webContentsObj,
      senderFrame: { url: "app://desktop/", isMainFrame: true },
    };
    try {
      await mock.ipcHandlers.get("auth:start-sign-in")?.(sender, {
        instanceOrigin: "https://team.example",
      });

      const redesignRes = await mock.ipcHandlers.get("app:settings")?.(sender, {
        action: "desktop",
        section: "app-updates",
      });
      expect(redesignRes).toEqual({ ok: true, redesign: true });
      expect(
        executedScripts.some((s) => s.includes('"desktop:app-updates"')),
      ).toBe(true);

      dashboardRedesign = false;
      const legacyRes = await mock.ipcHandlers.get("app:settings")?.(sender, {
        action: "desktop",
        section: "apps",
      });
      expect(legacyRes).toBe(true);
    } finally {
      booted?.runtime.stop();
    }
  });

  it("copies non-secret desktop diagnostics via main-process app:settings IPC without renderer clipboard permission (#6175)", async () => {
    const mock = makeMockElectron();
    const writeText = vi.fn();
    mock.electron.clipboard = { writeText };
    const booted = await bootWithLogin(mock, process.platform);
    const sender = {
      sender: mock.webContentsObj,
      senderFrame: { url: "app://desktop/", isMainFrame: true },
    };
    try {
      await mock.ipcHandlers.get("auth:start-sign-in")?.(sender, {
        instanceOrigin: "https://team.example",
      });

      const prefs = await mock.ipcHandlers.get("app:settings")?.(sender, {
        action: "diagnostics",
      });
      expect(prefs).toMatchObject({ packaged: expect.any(Boolean) });
      expect(writeText).toHaveBeenCalledTimes(1);
      const copied = String(writeText.mock.calls[0]?.[0] ?? "");
      expect(copied).toContain("App: Open Artifacts Desktop");
      expect(copied).toContain("Helper status:");
      expect(copied).toContain("CLI path:");
      expect(copied).toContain("Workspace: team.example");

      writeText.mockImplementationOnce(() => {
        throw new Error("Clipboard unavailable");
      });
      await expect(
        mock.ipcHandlers.get("app:settings")?.(sender, {
          action: "diagnostics",
        }),
      ).rejects.toThrow("Unable to complete desktop settings action");

      // Async clipboard write rejections must be awaited and propagated cleanly.
      writeText.mockRejectedValueOnce(
        new Error("Async clipboard write failed"),
      );
      await expect(
        mock.ipcHandlers.get("app:settings")?.(sender, {
          action: "diagnostics",
        }),
      ).rejects.toThrow("Unable to complete desktop settings action");
    } finally {
      booted?.runtime.stop();
    }
  });

  it.each([{ hosted: true }, { hosted: false }])(
    "reports one-click setup only to a hosted signed-in workspace ($hosted)",
    async ({ hosted }) => {
      const mock = makeMockElectron();
      const origin = "https://team.example";
      const platform = process.platform === "win32" ? "win32" : "darwin";
      const sent: RequestInit[] = [];
      const gates: string[] = [];
      let release!: () => void;
      const slow = new Promise<void>((resolve) => {
        release = resolve;
      });
      const booted = await bootWithLogin(
        mock,
        platform,
        async () => {
          throw new Error("sensitive path and workspace");
        },
        async (input, init) => {
          const url = String(input);
          if (url === `${origin}/api/v1/me`) {
            gates.push(url);
            return Response.json({
              instance: { hosted },
              flags: {
                "desktop.local_sync": false,
              },
            });
          }
          if (url === `${origin}/api/v1/onboarding/events`) {
            sent.push(init ?? {});
            if (sent.length === 1) await slow;
            throw new Error("offline");
          }
          return Response.json({});
        },
      );
      if (!booted) throw new Error("Missing runtime");
      const sender = {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/", isMainFrame: true },
      };
      const invoke = (name: string, body: object) =>
        mock.ipcHandlers.get(name)?.(sender, body);
      try {
        await invoke("auth:start-sign-in", { instanceOrigin: origin });
        await invoke("connectors:recover", {
          connectorId: "cursor",
          action: "cancel",
        });
        for (let n = 0; n < 2; n++)
          expect(
            await invoke("connectors:connect", { connectorId: "cursor" }),
          ).toMatchObject({ ok: false });
        const diagnostics = readFileSync(
          join(
            mock.electron.app.getPath("home"),
            ".oa-bus",
            "logs",
            "desktop.log",
          ),
          "utf8",
        );
        expect(diagnostics.match(/connector error bus_register/g)).toHaveLength(
          2,
        );
        expect(diagnostics).not.toMatch(
          /sensitive path|team\.example|test_code/,
        );
        expect(gates).toHaveLength(1);
        if (!hosted) {
          expect(sent).toHaveLength(0);
          return;
        }
        await vi.waitFor(() => expect(sent).toHaveLength(5), {
          timeout: 5_000,
        });
        for (const init of sent)
          expect(init).toMatchObject({
            method: "POST",
            redirect: "error",
            headers: {
              Authorization: "Bearer test",
              "Content-Type": "application/json",
            },
          });
        const props = {
          client: "cursor",
          os: platform === "win32" ? "windows" : "macos",
        };
        expect(sent.map((init) => JSON.parse(String(init.body)))).toEqual([
          {
            event: "onboarding_step_viewed",
            stage: "connect_apps",
            surface: "desktop",
          },
          ...[false, true].flatMap((retried) => [
            { event: "onboarding_connector_attempted", ...props, retried },
            {
              event: "onboarding_connector_failed",
              ...props,
              retried,
              failure_stage: "bus_register",
            },
          ]),
        ]);
      } finally {
        release();
        booted.runtime.stop();
      }
    },
  );

  it("serializes connect and disconnect per app and rejects a stale session", async () => {
    const mock = makeMockElectron();
    let finish!: () => void;
    const pendingEnrollment = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const enrollment = vi.fn(async () => {
      await pendingEnrollment;
      return {};
    });
    const booted = await bootWithLogin(
      mock,
      process.platform === "win32" ? "win32" : "darwin",
      enrollment,
    );
    if (!booted) throw new Error("Missing runtime");
    const invoke = (channel: string, payload: unknown) => {
      const handler = mock.ipcHandlers.get(channel);
      if (!handler) throw new Error(channel);
      return handler(
        {
          sender: mock.webContentsObj,
          senderFrame: { url: "app://desktop/", isMainFrame: true },
        },
        payload,
      );
    };
    try {
      await invoke("auth:start-sign-in", {
        instanceOrigin: "https://team.example",
      });
      const query = vi
        .spyOn(booted.runtime, "connectionQuery")
        .mockResolvedValue(undefined);
      const cursor = { connectorId: "cursor" };
      const disconnect = () => invoke("connectors:disconnect", cursor);
      const changed = { ok: false, error: "changed" };
      const connecting = invoke("connectors:connect", cursor);
      expect(enrollment).toHaveBeenCalled();
      expect(await disconnect()).toMatchObject(changed);
      finish();
      await connecting;
      expect(query).toHaveBeenCalled();
      const removal = disconnect();
      const duplicate = disconnect();
      const competing = invoke("connectors:connect", cursor);
      expect(await duplicate).toMatchObject(changed);
      expect(await competing).toMatchObject(changed);
      expect(await removal).toMatchObject({ ok: true });
      const session = vi.spyOn(booted.runtime, "connectorSession");
      session.mockReturnValueOnce(null);
      expect(await disconnect()).toMatchObject(changed);
      const pending = disconnect();
      session.mockReturnValue(null);
      expect(await pending).toMatchObject(changed);
      session.mockRestore();
      expect(await disconnect()).toMatchObject({ ok: true });
    } finally {
      booted.runtime.stop();
    }
  });

  it.each(["open-url", "second-instance"])(
    "Windows launch switches never turn the app entry into a pending file before %s",
    async (event) => {
      const mock = makeMockElectron();
      const argv = [
        "C:\\Electron\\electron.exe",
        "--inspect=0",
        "--remote-debugging-port=0",
        "D:\\checkout\\apps\\desktop",
      ];
      const saved = process.argv;
      process.argv = argv;
      try {
        const booted = await bootWithLogin(mock, "win32");
        try {
          const link = `open-artifacts://open?url=${encodeURIComponent("https://first.example.com/settings")}`;
          for (const fn of mock.appListeners.get(event) ?? [])
            fn({}, event === "open-url" ? link : [...argv, link]);
          const notices = vi.mocked(mock.electron.dialog.showMessageBox);
          expect(notices).not.toHaveBeenCalled();
          await mock.ipcHandlers.get("auth:start-sign-in")?.(
            {
              sender: mock.webContentsObj,
              senderFrame: { url: "app://desktop/", isMainFrame: true },
            },
            { instanceOrigin: "https://other.example.com" },
          );
          expect(notices.mock.calls.map(([options]) => options.detail)).toEqual(
            [expect.stringContaining("another workspace")],
          );
        } finally {
          booted?.runtime.stop();
        }
      } finally {
        process.argv = saved;
      }
    },
  );

  it("buffers macOS open-url before ready and restores a minimized window", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    mock.isMinimized.mockReturnValue(true);
    const boot = bootElectronDesktop(mock.electron);
    for (const fn of mock.appListeners.get("open-url") ?? []) {
      fn({}, "open-artifacts://open?url=javascript%3Aalert(1)");
    }
    expect(mock.electron.dialog.showMessageBox).not.toHaveBeenCalled();
    const booted = await boot;
    try {
      expect(mock.restore).toHaveBeenCalledOnce();
      expect(mock.focus).toHaveBeenCalledOnce();
      expect(mock.electron.dialog.showMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({ message: "This link couldn’t be opened." }),
      );
      expect(mock.electron.shell.openExternal).not.toHaveBeenCalled();
    } finally {
      booted?.runtime.stop();
    }
  });

  it("enforces chrome window nav/popup/permission guards, sender pinning, second-instance focus, open-url preventDefault, and idempotent before-quit/will-quit stop", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const exchangeAuthCode = vi.fn(async ({ instanceOrigin }) => ({
      sessionToken: "tok_exchanged_real",
      instanceOrigin,
    }));

    const booted = await bootElectronDesktop(mock.electron, {
      exchangeAuthCode,
    });
    expect(booted).not.toBeNull();

    // Chrome window denies external navigation, popups, and OS permission requests.
    const preventNav = vi.fn();
    for (const fn of mock.webContentsListeners.get("will-navigate") ?? []) {
      fn({ preventDefault: preventNav }, "https://evil.example.com/phish");
    }
    expect(preventNav).toHaveBeenCalledTimes(1);
    expect(
      mock.getChromeWindowOpenHandler()?.({ url: "https://evil.example.com" }),
    ).toEqual({ action: "deny" });

    const permCallback = vi.fn();
    mock.getPermissionRequestHandler()?.(null, "media", permCallback);
    expect(permCallback).toHaveBeenCalledWith(false);
    expect(mock.getPermissionCheckHandler()?.()).toBe(false);

    // IPC rejects mismatched event.sender even when senderFrame.url claims app://desktop.
    await expect(
      mock.ipcHandlers.get("app:status")?.(
        {
          sender: { forged: true },
          senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
        },
        {},
      ),
    ).rejects.toThrow();

    // Unsolicited auth callbacks never steal window focus; plain second-instance focuses cleanly.
    for (const fn of mock.appListeners.get("second-instance") ?? []) {
      fn({}, ["OpenArtifacts", "open-artifacts://auth/callback?code=abc"]);
    }
    expect(mock.focus).not.toHaveBeenCalled();

    const preventOpenUrl = vi.fn();
    for (const fn of mock.appListeners.get("open-url") ?? []) {
      fn(
        { preventDefault: preventOpenUrl },
        "open-artifacts://auth/callback?code=abc",
      );
    }
    expect(preventOpenUrl).toHaveBeenCalledTimes(1);
    expect(mock.focus).not.toHaveBeenCalled();

    for (const fn of mock.appListeners.get("second-instance") ?? []) {
      fn({}, ["OpenArtifacts"]);
    }
    expect(mock.focus).toHaveBeenCalledTimes(1);

    // before-quit (clean) routes through handleCloseAttempt and will-quit stops idempotently.
    const preventCleanQuit = vi.fn();
    for (const fn of mock.appListeners.get("before-quit") ?? []) {
      fn({ preventDefault: preventCleanQuit });
    }
    await flushMicrotasks();
    expect(preventCleanQuit).toHaveBeenCalledTimes(1);
    expect(mock.quit).toHaveBeenCalledTimes(1);

    const preventRuntimeCleanQuit = vi.fn();
    for (const fn of mock.appListeners.get("before-quit") ?? []) {
      fn({ preventDefault: preventRuntimeCleanQuit });
    }
    expect(preventRuntimeCleanQuit).not.toHaveBeenCalled();

    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
  });

  it("installs fail-closed checks and requests on both content sessions", async () => {
    const { electron } = makeMockElectron();
    const sessions = new Map<string, ReturnType<typeof capture>>();
    function capture() {
      const check =
        vi.fn<NonNullable<ElectronSessionLike["setPermissionCheckHandler"]>>();
      const request =
        vi.fn<
          NonNullable<ElectronSessionLike["setPermissionRequestHandler"]>
        >();
      return {
        setPermissionCheckHandler: check,
        setPermissionRequestHandler: request,
      };
    }
    electron.session = {
      fromPartition(id) {
        const session = sessions.get(id) ?? capture();
        sessions.set(id, session);
        return session;
      },
    };
    const booted = await bootElectronDesktop(electron);
    const workspace = {};
    const origin = "https://workspace.example";
    const details = { isMainFrame: true, requestingUrl: `${origin}/a/page` };
    function verify(
      session: ReturnType<typeof capture>,
      wc: object,
      permission: string,
      main: boolean,
      allowed: boolean,
    ) {
      const check = session.setPermissionCheckHandler.mock.calls[0]?.[0];
      const request = session.setPermissionRequestHandler.mock.calls[0]?.[0];
      const info = { ...details, isMainFrame: main };
      expect(check?.(wc, permission, origin, info)).toBe(allowed);
      const done = vi.fn();
      request?.(wc, permission, done, info);
      expect(done).toHaveBeenCalledExactlyOnceWith(allowed);
    }
    try {
      for (const id of ["persist:oa-servers", "persist:oa-local-pages"]) {
        const session = sessions.get(id);
        if (!session) throw Error(id);
        for (const permission of [
          "media",
          "geolocation",
          "clipboard-read",
          "notifications",
          "window-management",
          "fullscreen",
          "clipboard-sanitized-write",
        ]) {
          verify(session, workspace, permission, true, false);
          verify(session, workspace, permission, false, false);
        }
      }
      const trusted = capture();
      guardContentPermissions(trusted, (wc) =>
        wc === workspace ? origin : undefined,
      );
      for (const permission of ["fullscreen", "clipboard-sanitized-write"]) {
        verify(trusted, workspace, permission, true, true);
        verify(trusted, workspace, permission, false, false);
        verify(trusted, {}, permission, true, false);
        const check = trusted.setPermissionCheckHandler.mock.calls[0]?.[0];
        expect(check?.(workspace, permission, origin)).toBe(false);
        expect(
          check?.(workspace, permission, "https://other.example", details),
        ).toBe(false);
      }
      verify(trusted, workspace, "media", true, false);
    } finally {
      booted?.runtime.stop();
    }
  });
  it.each(["darwin", "win32", "linux"] as const)(
    "routes only plain numbered tab shortcuts from chrome and workspace on %s",
    async (platform) => {
      const { electron, webContentsListeners } = makeMockElectron();
      const workspace: Array<(...args: unknown[]) => void> = [];
      const View = electron.WebContentsView;
      electron.WebContentsView = class extends View {
        constructor(opts: ConstructorParameters<typeof View>[0]) {
          super(opts);
          this.webContents.on = (name, fn) => {
            if (name === "before-input-event") workspace.push(fn);
          };
        }
      };
      const booted = await bootElectronDesktop(electron, { platform });
      if (!booted) throw Error("Desktop did not boot");
      const { runtime } = booted;
      try {
        runtime.tabManager.openTab("https://open-artifacts.app/a/page");
        const command = vi.spyOn(runtime, "command").mockResolvedValue();
        const mac = platform === "darwin";
        const chrome = webContentsListeners.get("before-input-event") ?? [];
        for (const handlers of [chrome, workspace]) {
          const press = (key: string, extra = {}) => {
            command.mockClear();
            const event = { preventDefault: vi.fn() };
            const input = {
              type: "keyDown",
              key,
              code: `Digit${key}`,
              meta: mac,
              control: !mac,
              ...extra,
            };
            for (const handle of handlers) handle(event, input);
            return event.preventDefault;
          };
          for (const n of "123456789") {
            expect(press(n)).toHaveBeenCalledOnce();
            expect(command).toHaveBeenCalledExactlyOnceWith(`tab-${n}`);
            for (const extra of [{ alt: true }, { shift: true }]) {
              expect(press(n, extra)).not.toHaveBeenCalled();
              expect(command).not.toHaveBeenCalled();
            }
          }
          // A number-row key can produce a symbol on a non-US layout.
          expect(press("1", { key: "&" })).toHaveBeenCalledOnce();
          expect(command).toHaveBeenCalledExactlyOnceWith("tab-1");
          for (const extra of [
            { meta: false, control: false },
            { meta: !mac, control: mac },
            { meta: true, control: true },
            { isComposing: true },
            { type: "keyUp" },
          ]) {
            expect(press("2", extra)).not.toHaveBeenCalled();
            expect(command).not.toHaveBeenCalled();
          }
          expect(press("0")).not.toHaveBeenCalled();
          expect(command).not.toHaveBeenCalled();
          expect(press("2", { isAutoRepeat: true })).toHaveBeenCalledOnce();
          expect(command).not.toHaveBeenCalled();
        }
      } finally {
        runtime.stop();
      }
    },
  );

  it.each([
    ["darwin", "meta", "metaKey"],
    ["win32", "control", "ctrlKey"],
    ["linux", "control", "ctrlKey"],
  ] as const)(
    "routes %s workspace Cmd/Ctrl+K once and falls back only for an unclaimed key in the same focused view",
    async (platform, inputModifier, eventModifier) => {
      const { electron } = makeMockElectron();
      const View = electron.WebContentsView;
      const dispatch = vi.fn(async (_script: string) => false);
      const focused = vi.fn(() => true);
      let press: (repeat?: boolean, ignored?: Record<string, boolean>) => void =
        () => {
          throw Error("No workspace");
        };
      electron.WebContentsView = class extends View {
        constructor(opts: ConstructorParameters<typeof View>[0]) {
          super(opts);
          const handlers: ((...args: unknown[]) => void)[] = [];
          this.webContents.on = (name, fn) => {
            if (name === "before-input-event") handlers.push(fn);
          };
          this.webContents.mainFrame.executeJavaScript = dispatch;
          this.webContents.isFocused = focused;
          press = (isAutoRepeat = false, ignored) => {
            const event = { preventDefault: vi.fn() };
            for (const handle of handlers)
              handle(event, {
                type: "keyDown",
                key: "k",
                [inputModifier]: true,
                ...ignored,
                isAutoRepeat,
              });
            expect(event.preventDefault).toHaveBeenCalledTimes(ignored ? 0 : 1);
          };
        }
      };
      const booted = await bootElectronDesktop(electron, { platform });
      if (!booted) throw Error("Desktop did not boot");
      const { runtime } = booted;
      try {
        runtime.tabManager.openTab(
          "https://open-artifacts.app/settings/profile",
        );
        const valid = vi.spyOn(runtime, "isWorkspace").mockReturnValue(true);
        const run = vi.spyOn(runtime, "handleTrayAction").mockResolvedValue();
        press(false, {
          meta: platform !== "darwin",
          control: platform === "darwin",
        });
        press(false, { meta: true, control: true });
        press(false, { alt: true });
        press(false, { shift: true });
        press(false, { isComposing: true });
        press(true);
        expect(dispatch).not.toHaveBeenCalled();
        press();
        await flushMicrotasks();
        expect(dispatch).toHaveBeenCalledOnce();
        expect(dispatch.mock.calls[0]?.[0]).toContain(`${eventModifier}: true`);
        expect(run).not.toHaveBeenCalled();
        dispatch.mockResolvedValue(true);
        press();
        await flushMicrotasks();
        expect(run).toHaveBeenCalledExactlyOnceWith("quick-open");
        run.mockClear();
        press();
        focused.mockReturnValue(false);
        await flushMicrotasks();
        focused.mockReturnValue(true);
        dispatch.mockRejectedValueOnce(new Error("Navigated"));
        press();
        await flushMicrotasks();
        press();
        valid.mockReturnValue(false);
        await flushMicrotasks();
        expect(run).not.toHaveBeenCalled();
      } finally {
        runtime.stop();
      }
    },
  );

  it("only adopts a successful main-frame CSP on a matching document commit", async () => {
    const { electron } = makeMockElectron();
    const onResponseStarted = vi.fn();
    electron.session = {
      fromPartition: () => ({ webRequest: { onResponseStarted } }),
    };
    const events = new Map<string, (...args: unknown[]) => void>();
    const View = electron.WebContentsView;
    let webContents: object | undefined;
    electron.WebContentsView = class extends View {
      constructor(opts: ConstructorParameters<typeof View>[0]) {
        super(opts);
        webContents = this.webContents;
        this.webContents.on = (name, fn) => events.set(name, fn);
      }
    };
    const booted = await bootElectronDesktop(electron);
    try {
      const url = "https://open-artifacts.app/a/example";
      booted?.runtime.tabManager.openTab(url);
      const response = onResponseStarted.mock.calls[0][0];
      const details = {
        url,
        webContents,
        resourceType: "mainFrame",
        statusCode: 200,
        responseHeaders: {
          "Content-Security-Policy": ["frame-src 'self' https://media.test"],
        },
      };
      const blocked = () => {
        const preventDefault = vi.fn();
        events.get("will-frame-navigate")?.({
          preventDefault,
          url: "https://media.test/page",
          isMainFrame: false,
        });
        return preventDefault.mock.calls.length > 0;
      };
      for (const change of [
        { webContents: {} },
        { resourceType: "subFrame" },
        { statusCode: 302 },
        { url: `${url}/other` },
        {
          responseHeaders: {
            "Content-Security-Policy-Report-Only": [
              "frame-src https://media.test",
            ],
          },
        },
      ]) {
        response({ ...details, ...change });
        events.get("did-navigate")?.({}, url);
        expect(blocked()).toBe(true);
      }
      response(details);
      expect(blocked()).toBe(true);
      events.get("did-navigate")?.({}, `${url}#section`);
      expect(blocked()).toBe(false);
      events.get("did-navigate")?.({}, url);
      expect(blocked()).toBe(true);
    } finally {
      booted?.runtime.stop();
    }
  });

  it("blocks external before-quit (Cmd+Q / Dock Quit) via Quit Guard when tabs are dirty and allows runtime-approved quit", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const booted = await bootElectronDesktop(mock.electron);
    expect(booted).not.toBeNull();
    if (!booted) return;

    const dirtyTab = booted.runtime.tabManager.openTab(
      "https://open-artifacts.app/a/draft-1",
      "Unsaved Draft",
    );
    booted.runtime.tabManager.markTabDirty(dirtyTab.id, true);

    // External Cmd+Q / Dock Quit fires before-quit before windows close.
    const preventFirstQuit = vi.fn();
    for (const fn of mock.appListeners.get("before-quit") ?? []) {
      fn({ preventDefault: preventFirstQuit });
    }
    await flushMicrotasks();

    expect(preventFirstQuit).toHaveBeenCalledTimes(1);
    expect(mock.quit).not.toHaveBeenCalled();
    expect(mock.webContentsObj.send).toHaveBeenCalledWith("app:quit-guard", {
      dirtyTabs: [expect.objectContaining({ id: dirtyTab.id, dirty: true })],
    });

    // Runtime & SQLite remain alive until user confirms quit.
    const folders = await mock.ipcHandlers.get("folders:list")?.(
      {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
      },
      {},
    );
    expect(Array.isArray(folders)).toBe(true);

    // User chooses "quit-anyway" in Quit Guard -> runtime initiates app.quit().
    await mock.ipcHandlers.get("app:quit-decision")?.(
      {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
      },
      { decision: "quit-anyway" },
    );
    expect(mock.quit).toHaveBeenCalledTimes(1);

    // Subsequent runtime-initiated before-quit proceeds without preventDefault().
    const preventApprovedQuit = vi.fn();
    for (const fn of mock.appListeners.get("before-quit") ?? []) {
      fn({ preventDefault: preventApprovedQuit });
    }
    expect(preventApprovedQuit).not.toHaveBeenCalled();
    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
  });

  it.each([
    ["darwin", "15.6.1", true, false],
    ["darwin", "26.1.0", true, false],
    ["darwin", "26.1.0", false, false],
    ["darwin", "26.1.0", true, true],
    ["win32", undefined, true, false],
    ["linux", undefined, true, false],
  ] as const)(
    "sets the full-color Dock icon on macOS only (%s %s, packaged=%s, empty=%s)",
    async (platform, macSystemVersion, isPackaged, empty) => {
      const mock = makeMockElectron();
      const setIcon = vi.fn(() => expect(mock.windowOptions).toHaveLength(0));
      mock.electron.app.dock = { setIcon };
      mock.electron.app.isPackaged = isPackaged;
      const image = { isEmpty: () => empty, setTemplateImage: vi.fn() };
      const createFromPath = vi.fn(() => image);
      mock.electron.nativeImage = { createFromPath };
      const resourcesDir = join(
        tmpdir(),
        "Open Artifacts.app",
        "Contents",
        "Resources",
      );

      const booted = await bootElectronDesktop(mock.electron, {
        platform,
        macSystemVersion,
        resourcesDir,
      });
      expect(booted).not.toBeNull();
      if (platform === "darwin") {
        expect(createFromPath).toHaveBeenCalledWith(
          isPackaged
            ? join(resourcesDir, "icons", "icon.png")
            : join(import.meta.dirname, "../packaging/icons/icon.png"),
        );
      } else {
        expect(createFromPath).not.toHaveBeenCalled();
      }
      if (platform === "darwin" && !empty) {
        expect(setIcon).toHaveBeenCalledExactlyOnceWith(image);
        expect(setIcon).toHaveBeenCalledAfter(
          vi.mocked(mock.electron.app.whenReady),
        );
        expect(image.setTemplateImage).not.toHaveBeenCalled();
      } else {
        expect(setIcon).not.toHaveBeenCalled();
      }
      for (const fn of mock.appListeners.get("will-quit") ?? []) fn();
    },
  );

  it("wires native OS Tray, Menu, template icon, and destroys tray on will-quit", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const trayMenus: Array<ReadonlyArray<Record<string, unknown>>> = [];
    const setToolTip = vi.fn();
    const destroyTray = vi.fn();
    const setTemplateImage = vi.fn();
    const createFromPath = vi.fn(() => ({
      isEmpty: () => false,
      setTemplateImage,
    }));

    mock.electron.Tray = class MockTray {
      setToolTip = setToolTip;
      setContextMenu = vi.fn();
      destroy = destroyTray;
    };
    mock.electron.Menu = {
      buildFromTemplate(template) {
        trayMenus.push(template);
        return { template };
      },
    };
    mock.electron.nativeImage = {
      createFromPath,
      createEmpty: vi.fn(() => ({ isEmpty: () => true })),
    };

    const resourcesDir = mkdtempSync(join(tmpdir(), "oa-em-res-"));
    tempDirs.push(resourcesDir);
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(resourcesDir, "icons"), { recursive: true });
    writeFileSync(
      join(resourcesDir, "icons", "tray-iconTemplate.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
    writeFileSync(
      join(resourcesDir, "icons", "tray-icon.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );

    const booted = await bootElectronDesktop(mock.electron, {
      resourcesDir,
      platform: "darwin",
    });
    expect(booted).not.toBeNull();
    expect(setToolTip).toHaveBeenCalledWith("Open Artifacts");
    expect(createFromPath).toHaveBeenCalledWith(
      join(resourcesDir, "icons", "tray-iconTemplate.png"),
    );
    expect(setTemplateImage).toHaveBeenCalledWith(true);
    expect(trayMenus.length).toBeGreaterThanOrEqual(1);

    // Clicking "open-workspace" in the native menu focuses the main window.
    const latestMenu = trayMenus[trayMenus.length - 1] ?? [];
    const openWsItem = latestMenu.find((item) => item.label === "Sign in") as
      | { click?: () => void }
      | undefined;
    expect(typeof openWsItem?.click).toBe("function");
    openWsItem?.click?.();
    expect(mock.focus).toHaveBeenCalledTimes(1);

    // will-quit destroys the native tray cleanly.
    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
    expect(destroyTray).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["darwin", "1"],
    ["linux", "1"],
    ["darwin", "0"],
  ] as const)(
    "respects dev headless mode on %s (OA_DESKTOP_HEADLESS=%s)",
    async (platform, flag) => {
      const mock = makeMockElectron();
      const hide = vi.fn(() => expect(mock.getWindowCreated()).toBe(0));
      mock.electron.app.dock = { hide };
      vi.stubEnv("OA_DESKTOP_HEADLESS", flag);
      try {
        await bootElectronDesktop(mock.electron, { platform });
        expect(hide).toHaveBeenCalledTimes(
          platform === "darwin" && flag === "1" ? 1 : 0,
        );
        mock.isMinimized.mockReturnValue(true);
        for (const fn of mock.appListeners.get("second-instance") ?? [])
          fn({}, ["OpenArtifacts"]);
        for (const fn of mock.appListeners.get("activate") ?? []) fn();
        if (flag === "1") {
          expect(mock.windowOptions[0]).toMatchObject({
            show: false,
            paintWhenInitiallyHidden: true,
            focusable: false,
            webPreferences: { offscreen: true, backgroundThrottling: false },
          });
          expect(mock.restore).not.toHaveBeenCalled();
          expect(mock.show).not.toHaveBeenCalled();
          expect(mock.focus).not.toHaveBeenCalled();
        } else {
          expect(mock.windowOptions[0]).not.toHaveProperty("show");
          expect(mock.show).toHaveBeenCalledTimes(2);
          expect(mock.focus).toHaveBeenCalledTimes(2);
        }
      } finally {
        vi.unstubAllEnvs();
        for (const fn of mock.appListeners.get("will-quit") ?? []) fn();
      }
    },
  );

  it.each(["darwin", "win32"] as const)(
    "enforces HTTPS and ignores dev env overrides when packaged on %s",
    async (platform) => {
      const mock = makeMockElectron({ singleInstanceLock: true });
      mock.electron.app.isPackaged = true;
      const hide = vi.fn();
      mock.electron.app.dock = { hide };
      const setPath = vi.fn();
      mock.electron.app.setPath = setPath;
      const setAsDefaultProtocolClient = vi.fn(() => true);
      mock.electron.app.setAsDefaultProtocolClient = setAsDefaultProtocolClient;

      const prevEnv = {
        OA_DESKTOP_HEADLESS: process.env.OA_DESKTOP_HEADLESS,
        OA_DESKTOP_ALLOW_DEV_HTTP: process.env.OA_DESKTOP_ALLOW_DEV_HTTP,
        OA_DESKTOP_USER_DATA_DIR: process.env.OA_DESKTOP_USER_DATA_DIR,
        OA_DESKTOP_HOME_DIR: process.env.OA_DESKTOP_HOME_DIR,
        OA_DESKTOP_HOME_URL: process.env.OA_DESKTOP_HOME_URL,
        OA_DESKTOP_DISABLE_SINGLE_INSTANCE:
          process.env.OA_DESKTOP_DISABLE_SINGLE_INSTANCE,
        OA_DESKTOP_LOCAL_PREVIEW_ORIGIN:
          process.env.OA_DESKTOP_LOCAL_PREVIEW_ORIGIN,
      };

      try {
        process.env.OA_DESKTOP_HEADLESS = "1";
        process.env.OA_DESKTOP_ALLOW_DEV_HTTP = "1";
        process.env.OA_DESKTOP_USER_DATA_DIR = "/tmp/should-be-ignored";
        process.env.OA_DESKTOP_HOME_DIR = "/tmp/should-be-ignored";
        process.env.OA_DESKTOP_HOME_URL = "https://attacker.example.com/";
        process.env.OA_DESKTOP_DISABLE_SINGLE_INSTANCE = "1";
        process.env.OA_DESKTOP_LOCAL_PREVIEW_ORIGIN = "http://127.0.0.1:4199";

        const booted = await bootElectronDesktop(mock.electron, { platform });
        expect(booted).not.toBeNull();
        if (!booted) return;

        expect(hide).not.toHaveBeenCalled();
        expect(mock.windowOptions[0]?.webPreferences).not.toHaveProperty(
          "offscreen",
        );
        for (const key of ["show", "paintWhenInitiallyHidden", "focusable"])
          expect(mock.windowOptions[0]).not.toHaveProperty(key);

        // A Windows Vitest worker path in argv can already focus the window at boot.
        mock.show.mockClear();
        mock.focus.mockClear();
        for (const fn of mock.appListeners.get("activate") ?? []) fn();
        expect(mock.show).toHaveBeenCalledOnce();
        expect(mock.focus).toHaveBeenCalledOnce();

        // Neither userData nor the Windows home directory may be overridden.
        expect(setPath).not.toHaveBeenCalled();
        // Protocol client registered when packaged.
        expect(setAsDefaultProtocolClient).toHaveBeenCalledWith(
          "open-artifacts",
        );
        // OA_DESKTOP_HOME_URL (even https://) is ignored when packaged -> stays on default HTTPS origin.
        expect(booted.runtime.tabManager.getTabBarSnapshot().homeTab.url).toBe(
          "https://open-artifacts.app/",
        );
        // Attacker origin from env was NOT added to allowedInstanceOrigins.
        expect(() =>
          booted.runtime.tabManager.openTab("https://attacker.example.com/a/1"),
        ).toThrow();
        // Opening http://127.0.0.1 tab is rejected when packaged.
        expect(() =>
          booted.runtime.tabManager.openTab("http://127.0.0.1:4100/a/1"),
        ).toThrow();
      } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        for (const fn of mock.appListeners.get("will-quit") ?? []) fn();
      }
    },
  );

  it("prepares the bundled foreground daemon but waits for sign-in", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const resourcesDir = mkdtempSync(join(tmpdir(), "oa-em-bus-"));
    tempDirs.push(resourcesDir);
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(resourcesDir, "runtime"), { recursive: true });
    writeFileSync(
      join(resourcesDir, "runtime", "oa-bus.mjs"),
      "export {};\n",
      "utf8",
    );

    const receivedSpecs: Array<{
      resourcesDir: string;
      entryRelPath?: string;
      args?: readonly string[];
    }> = [];
    const fakeSupervisor = {
      start: vi.fn(),
      stop: vi.fn(),
      getStatus: () => ({
        state: "running" as const,
        pid: 4242,
        restarts: 0,
        lastExitCode: null,
        lastError: null,
      }),
    };

    const booted = await bootElectronDesktop(mock.electron, {
      resourcesDir,
      createBusSupervisorFn: (opts) => {
        receivedSpecs.push({
          resourcesDir: opts.resourcesDir,
          entryRelPath: opts.entryRelPath,
          args: opts.args,
        });
        return fakeSupervisor;
      },
    });
    expect(booted).not.toBeNull();
    expect(receivedSpecs).toEqual([
      {
        resourcesDir,
        entryRelPath: "runtime/oa-bus.mjs",
        args: ["daemon"],
      },
    ]);
    expect(fakeSupervisor.start).not.toHaveBeenCalled();

    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
    expect(fakeSupervisor.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    "missing",
    "wrong",
    "denied",
    "unreachable",
    "transient",
    "expired",
    "valid",
  ] as const)(
    "restores Home only with a web session and readable desktop token (%s)",
    async (state) => {
      const mock = makeMockElectron();
      mock.electron.app.isPackaged = true;
      const dir = mock.electron.app.getPath("userData");
      const instanceOrigin = "https://artifacts.example.com";
      mkdirSync(join(dir, "tokens"));
      writeFileSync(join(dir, "tokens/session_token.bin"), "enc:old");
      writeFileSync(
        join(dir, "instance-origin.json"),
        JSON.stringify({ instanceOrigin }),
      );
      const events = new Map<string, (...args: unknown[]) => void>();
      let offline = state === "unreachable";
      const load = vi.fn(async (_url: string) => {
        if (state === "expired")
          events.get("did-navigate")?.(
            {},
            `${instanceOrigin}/sign-in?next=%2F`,
          );
        if (offline) throw new Error("net::ERR_CONNECTION_REFUSED");
      });
      const visible = vi.fn();
      const View = mock.electron.WebContentsView;
      mock.electron.WebContentsView = class extends View {
        constructor(opts: ConstructorParameters<typeof View>[0]) {
          super(opts);
          this.webContents.loadURL = load;
          this.webContents.on = (name, fn) => {
            events.set(name, fn);
          };
          this.setVisible = visible;
        }
      };
      const get = vi.fn(async () =>
        state === "missing"
          ? []
          : [
              {
                name: state === "wrong" ? "oa_session" : "__Host-oa_session",
                value: "test",
              },
            ],
      );
      if (state === "transient")
        get.mockRejectedValueOnce(new Error("jar busy"));
      const expectedPartition = partitionForInstanceOrigin(instanceOrigin);
      mock.electron.session = {
        fromPartition: (partition) => {
          if (partition === "persist:oa-local-pages") return {};
          expect([expectedPartition, "persist:oa-servers"]).toContain(
            partition,
          );
          return {
            cookies: {
              get,
              set: vi.fn(async () => {}),
              remove: vi.fn(async () => {}),
            },
          };
        },
      };
      let denied = state === "denied";
      const decrypt = vi.fn(async () => {
        if (denied) throw new Error("denied");
        return { result: "old", shouldReEncrypt: false };
      });
      mock.electron.safeStorage.decryptStringAsync = decrypt;
      const fetchFn = vi.fn(async () => new Response("{}"));
      const booted = await bootElectronDesktop(mock.electron, { fetchFn });
      try {
        const status = () =>
          mock.ipcHandlers.get("auth:status")?.(
            {
              sender: mock.webContentsObj,
              senderFrame: { url: "app://desktop/", isMainFrame: true },
            },
            {},
          );
        if (state === "transient") {
          // Startup or the first status call sees the temporary cookie-store error.
          await status();
          await expect(status()).resolves.toEqual({
            signedIn: true,
            instanceOrigin,
          });
          expect(get).toHaveBeenCalledTimes(2);
          expect(decrypt).toHaveBeenCalledTimes(2);
          return;
        }
        const results = await Promise.all([status(), status()]);
        for (const result of results)
          expect(result).toEqual({
            signedIn: state === "valid",
            ...(state === "unreachable"
              ? {
                  loadError: {
                    url: `${instanceOrigin}/`,
                    code: "ERR_CONNECTION_REFUSED",
                  },
                }
              : {}),
            ...(state === "unreachable" || state === "expired"
              ? { issue: state }
              : state === "denied"
                ? { issue: "keychain_unavailable" }
                : {}),
            instanceOrigin,
          });
        expect(get).toHaveBeenCalledWith(
          expect.objectContaining({ url: `${instanceOrigin}/` }),
        );
        expect(decrypt).toHaveBeenCalledTimes(
          state === "missing" || state === "wrong"
            ? 0
            : state === "valid" || state === "unreachable"
              ? 2
              : 1,
        );
        expect(load.mock.calls).toEqual(
          state === "valid" || state === "unreachable" || state === "expired"
            ? [[`${instanceOrigin}/`]]
            : [],
        );
        expect(visible).not.toHaveBeenCalledWith(true);
        expect(fetchFn).toHaveBeenCalledTimes(
          state === "valid" || state === "unreachable" ? 3 : 0,
        );
        if (state === "denied") {
          expect(
            await mock.ipcHandlers.get("auth:retry")?.(
              {
                sender: mock.webContentsObj,
                senderFrame: { url: "app://desktop/", isMainFrame: true },
              },
              {},
            ),
          ).toEqual({ ok: false, needsRelaunch: true });
          denied = false;
          expect(
            await mock.ipcHandlers.get("auth:retry")?.(
              {
                sender: mock.webContentsObj,
                senderFrame: { url: "app://desktop/", isMainFrame: true },
              },
              {},
            ),
          ).toEqual({ ok: true });
          expect(await status()).toEqual({ signedIn: true, instanceOrigin });
          expect(mock.webContentsObj.send).toHaveBeenCalledWith(
            "app:state-changed",
            {},
          );
        }
        if (state === "unreachable") {
          offline = false;
          await mock.ipcHandlers.get("tabs:retry")?.(
            {
              sender: mock.webContentsObj,
              senderFrame: { url: "app://desktop/", isMainFrame: true },
            },
            { tabId: "tab_home" },
          );
          expect(await status()).toEqual({ signedIn: true, instanceOrigin });
          expect(load).toHaveBeenCalledTimes(2);
          expect(decrypt).toHaveBeenCalledTimes(2);
        }
        if (state === "valid") {
          events.get("did-fail-load")?.(
            {},
            -7,
            "ERR_TIMED_OUT",
            instanceOrigin,
            false,
          );
          events.get("did-fail-load")?.(
            {},
            -3,
            "ERR_ABORTED",
            instanceOrigin,
            true,
          );
          expect(await status()).toEqual({ signedIn: true, instanceOrigin });
          events.get("render-process-gone")?.({}, { reason: "crashed" });
          expect(await status()).toMatchObject({
            issue: "unreachable",
            loadError: { code: "RENDER_PROCESS_GONE" },
          });
          events.get("did-navigate")?.({}, `${instanceOrigin}/auth/login`);
          expect(await status()).toEqual({
            signedIn: false,
            instanceOrigin,
            issue: "expired",
          });
        }
      } finally {
        booted?.runtime.stop();
      }
    },
  );

  it("installs webSessionCookie into persist:oa-servers BEFORE navigating home, revokes server session on sign-out, preserves saved origin on auth:status, and fails closed on keychain or cookie errors", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const callOrder: string[] = [];
    const setCookies: Array<{
      partition: string;
      details: ElectronCookieSetDetails;
    }> = [];
    const removedCookies: Array<{
      partition: string;
      url: string;
      name: string;
    }> = [];
    const logoutCalls: Array<{
      url: string;
      method: string | undefined;
      headers: Record<string, string>;
    }> = [];
    const storedCookiesByUrl = new Map<
      string,
      Array<{ name: string; value: string }>
    >();

    const OrigView = mock.electron.WebContentsView;
    mock.electron.WebContentsView = class TrackingWebContentsView extends (
      OrigView
    ) {
      constructor(opts: ConstructorParameters<typeof OrigView>[0]) {
        super(opts);
        this.webContents.loadURL = vi.fn(async (url: string) => {
          callOrder.push(`loadURL:${url}`);
        });
      }
    };

    let shouldFailCookieSet = false;
    mock.electron.session = {
      fromPartition: (partition: string) => ({
        cookies: {
          get: vi.fn(async (filter: { url?: string }) => {
            return filter.url ? (storedCookiesByUrl.get(filter.url) ?? []) : [];
          }),
          set: vi.fn(async (details: ElectronCookieSetDetails) => {
            if (shouldFailCookieSet) {
              throw new Error("chromium_cookie_store_error");
            }
            callOrder.push(`cookie.set:${partition}:${details.name}`);
            setCookies.push({ partition, details });
            const list = storedCookiesByUrl.get(details.url) ?? [];
            list.push({ name: details.name, value: details.value });
            storedCookiesByUrl.set(details.url, list);
          }),
          remove: vi.fn(async (url: string, name: string) => {
            callOrder.push(`cookie.remove:${partition}:${name}`);
            removedCookies.push({ partition, url, name });
            const list = (storedCookiesByUrl.get(url) ?? []).filter(
              (c) => c.name !== name,
            );
            storedCookiesByUrl.set(url, list);
          }),
        },
      }),
    };

    const mockFetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/desktop/feed"))
          return new Response(null, { status: 404 });
        if (url.endsWith("/api/v1/me")) return Response.json({ flags: {} });
        if (url.endsWith("/api/v1/desktop/enroll-machine")) {
          expect(init?.headers).toMatchObject({
            Authorization: "Bearer pat_cookie_test",
          });
          return Response.json({ error: "bus_off" }, { status: 409 });
        }
        callOrder.push(`fetch:${url}`);
        logoutCalls.push({
          url,
          method: init?.method,
          headers: (init?.headers ?? {}) as Record<string, string>,
        });
        return new Response(null, { status: 204 });
      },
    ) as unknown as typeof fetch;

    mock.electron.shell.openExternal = vi.fn(async (authorizeUrl: string) => {
      const parsed = new URL(authorizeUrl);
      const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
      const state = parsed.searchParams.get("state") ?? "";
      await fetch(
        `${redirectUri}?code=test_cookie_code&state=${encodeURIComponent(state)}`,
      );
    });

    const exchangeAuthCode = vi.fn<
      NonNullable<
        import("../src/main/electron-main.ts").BootElectronDesktopOptions["exchangeAuthCode"]
      >
    >(async ({ instanceOrigin }) => ({
      sessionToken: "pat_cookie_test",
      instanceOrigin,
      webSessionCookie: {
        name: "__Host-oa_session" as const,
        value: "signed.cookie.payload",
        path: "/" as const,
        httpOnly: true as const,
        secure: true,
        sameSite: "lax" as const,
        maxAgeSeconds: 3600,
      },
    }));

    const booted = await bootElectronDesktop(mock.electron, {
      exchangeAuthCode,
      fetchFn: mockFetch,
    });
    expect(booted).not.toBeNull();
    callOrder.length = 0;

    // A PAT alone cannot authenticate Chromium. Do not commit this login.
    exchangeAuthCode.mockResolvedValueOnce({
      sessionToken: "token_only",
      instanceOrigin: "https://artifacts.example.com",
    });
    await expect(
      mock.ipcHandlers.get("auth:start-sign-in")?.(
        {
          sender: mock.webContentsObj,
          senderFrame: { url: "app://desktop/", isMainFrame: true },
        },
        { instanceOrigin: "https://artifacts.example.com" },
      ),
    ).rejects.toThrow(/missing workspace session cookie/);
    expect(callOrder).toEqual([]);

    // 1. Keychain unavailable fails closed BEFORE installing webSessionCookie.
    mock.electron.safeStorage.isAsyncEncryptionAvailable = async () => false;
    await expect(
      mock.ipcHandlers.get("auth:start-sign-in")?.(
        {
          sender: mock.webContentsObj,
          senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
        },
        { instanceOrigin: "https://artifacts.example.com" },
      ),
    ).rejects.toThrow(/keychain/i);
    expect(setCookies).toHaveLength(0);
    mock.electron.safeStorage.isAsyncEncryptionAvailable = async () => true;

    // 2. cookies.set failure leaves auth state cleanly signed out and never navigates home.
    shouldFailCookieSet = true;
    await expect(
      mock.ipcHandlers.get("auth:start-sign-in")?.(
        {
          sender: mock.webContentsObj,
          senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
        },
        { instanceOrigin: "https://artifacts.example.com" },
      ),
    ).rejects.toThrow(/chromium_cookie_store_error/);
    expect(
      await mock.ipcHandlers.get("auth:status")?.(
        {
          sender: mock.webContentsObj,
          senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
        },
        {},
      ),
    ).toEqual({ signedIn: false, instanceOrigin: null });
    expect(callOrder.some((c) => c.startsWith("loadURL:"))).toBe(false);
    shouldFailCookieSet = false;

    // 3. Happy path: installs cookie into the instance's isolated partition BEFORE navigating home.
    await mock.ipcHandlers.get("auth:start-sign-in")?.(
      {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
      },
      { instanceOrigin: "https://artifacts.example.com" },
    );

    const artifactsPartition = partitionForInstanceOrigin(
      "https://artifacts.example.com",
    );
    const defaultPartition = partitionForInstanceOrigin(
      "https://open-artifacts.app",
    );
    expect(setCookies).toHaveLength(1);
    expect(setCookies[0]?.partition).toBe(artifactsPartition);
    expect(setCookies[0]?.details).toEqual(
      expect.objectContaining({
        url: "https://artifacts.example.com/",
        name: "__Host-oa_session",
        value: "signed.cookie.payload",
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "lax",
      }),
    );
    expect("domain" in (setCookies[0]?.details ?? {})).toBe(false);
    expect(typeof setCookies[0]?.details.expirationDate).toBe("number");

    const setIdx = callOrder.indexOf(
      `cookie.set:${artifactsPartition}:__Host-oa_session`,
    );
    const loadIdx = callOrder.indexOf("loadURL:https://artifacts.example.com/");
    expect(setIdx).toBeGreaterThanOrEqual(0);
    expect(loadIdx).toBeGreaterThan(setIdx);

    // Switching from default origin clears stale cookies on the previous unauthenticated origin.
    expect(removedCookies).toEqual([
      {
        partition: defaultPartition,
        url: "https://open-artifacts.app/",
        name: "__Host-oa_session",
      },
      {
        partition: defaultPartition,
        url: "https://open-artifacts.app/",
        name: "oa_session",
      },
    ]);
    removedCookies.length = 0;
    callOrder.length = 0;

    // 4. Sign-out revokes server session via POST /auth/logout BEFORE removing local cookies,
    // and auth:status preserves the saved instanceOrigin while signedIn=false.
    await mock.ipcHandlers.get("auth:sign-out")?.(
      {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
      },
      {},
    );
    expect(logoutCalls).toEqual([
      {
        url: "https://artifacts.example.com/auth/logout",
        method: "POST",
        headers: {
          Cookie: "__Host-oa_session=signed.cookie.payload",
          Origin: "https://artifacts.example.com",
          "Sec-Fetch-Site": "same-origin",
          "X-OA-Request": "1",
        },
      },
    ]);
    expect(
      callOrder.indexOf("fetch:https://artifacts.example.com/auth/logout"),
    ).toBeLessThan(
      callOrder.indexOf(
        `cookie.remove:${artifactsPartition}:__Host-oa_session`,
      ),
    );
    expect(removedCookies).toEqual([
      {
        partition: artifactsPartition,
        url: "https://artifacts.example.com/",
        name: "__Host-oa_session",
      },
      {
        partition: artifactsPartition,
        url: "https://artifacts.example.com/",
        name: "oa_session",
      },
    ]);
    expect(
      await mock.ipcHandlers.get("auth:status")?.(
        {
          sender: mock.webContentsObj,
          senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
        },
        {},
      ),
    ).toEqual({
      signedIn: false,
      instanceOrigin: "https://artifacts.example.com",
    });

    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
  });

  it("allows only exact https://signup.open-artifacts.app to open externally from chrome window while denying popups, and supersedes prior in-flight loopback OAuth sessions", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const openedUrls: string[] = [];
    let firstAuthUrlResolve!: () => void;
    let secondAuthUrlResolve!: () => void;
    const firstAuthUrlOpened = new Promise<void>((resolve) => {
      firstAuthUrlResolve = resolve;
    });
    const secondAuthUrlOpened = new Promise<void>((resolve) => {
      secondAuthUrlResolve = resolve;
    });
    let authOpenCount = 0;

    mock.electron.shell.openExternal = vi.fn(async (url: string) => {
      openedUrls.push(url);
      if (url.includes("/auth/desktop/authorize")) {
        authOpenCount += 1;
        if (authOpenCount === 1) firstAuthUrlResolve();
        if (authOpenCount === 2) secondAuthUrlResolve();
      }
    });

    mock.electron.session = {
      fromPartition: () => ({
        cookies: { set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
      }),
    };
    const exchangeAuthCode = vi.fn(async ({ instanceOrigin }) => ({
      webSessionCookie: {
        name: "__Host-oa_session",
        value: "test",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
      } as const,
      sessionToken: "tok_second_attempt",
      instanceOrigin,
    }));

    const booted = await bootElectronDesktop(mock.electron, {
      exchangeAuthCode,
      fetchFn: async () => Response.json({ flags: {} }),
    });
    expect(booted).not.toBeNull();

    const winOpen = mock.getChromeWindowOpenHandler();
    expect(winOpen).not.toBeNull();

    // Exact signup URL opens externally and still returns { action: "deny" }.
    expect(winOpen?.({ url: "https://signup.open-artifacts.app" })).toEqual({
      action: "deny",
    });
    expect(winOpen?.({ url: "https://signup.open-artifacts.app/" })).toEqual({
      action: "deny",
    });
    expect(openedUrls).toEqual([
      "https://signup.open-artifacts.app",
      "https://signup.open-artifacts.app",
    ]);

    // Non-matching schemes, paths, queries, fragments, ports, credentials, or hosts are denied silently.
    openedUrls.length = 0;
    for (const blockedUrl of [
      "http://signup.open-artifacts.app",
      "https://signup.open-artifacts.app/phish",
      "https://signup.open-artifacts.app/?next=https://evil.example",
      "https://signup.open-artifacts.app/#frag",
      "https://signup.open-artifacts.app:8443/",
      "https://user@signup.open-artifacts.app/",
      "https://evil.open-artifacts.app",
      "javascript:alert(1)",
    ]) {
      expect(winOpen?.({ url: blockedUrl })).toEqual({ action: "deny" });
    }
    expect(openedUrls).toEqual([]);

    // Start first sign-in attempt, then immediately start a second attempt (e.g. Cancel + retry or Reopen browser).
    const ipcEvent = {
      sender: mock.webContentsObj,
      senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
    };
    const startSignIn = mock.ipcHandlers.get("auth:start-sign-in");
    expect(startSignIn).toBeDefined();

    const firstPromise = startSignIn?.(ipcEvent, {
      instanceOrigin: "https://acme.open-artifacts.app",
    });
    await firstAuthUrlOpened;

    const secondPromise = startSignIn?.(ipcEvent, {
      instanceOrigin: "https://artifacts.example.com",
    });
    await secondAuthUrlOpened;

    // First attempt was cancelled cleanly when superseded by the second attempt.
    await expect(firstPromise).resolves.toEqual({
      ok: false,
      reason: "cancelled",
    });

    // Complete the second attempt's loopback callback and verify it succeeds cleanly.
    const secondAuthUrl = new URL(openedUrls[openedUrls.length - 1] ?? "");
    const redirectUri = new URL(
      secondAuthUrl.searchParams.get("redirect_uri") ?? "",
    );
    const state = secondAuthUrl.searchParams.get("state") ?? "";
    redirectUri.searchParams.set("code", "code_second_ok");
    redirectUri.searchParams.set("state", state);
    const cbRes = await fetch(redirectUri.href);
    expect(cbRes.status).toBe(200);

    await expect(secondPromise).resolves.toEqual({
      ok: true,
      instanceOrigin: "https://artifacts.example.com",
    });
    expect(exchangeAuthCode).toHaveBeenCalledTimes(1);
    expect(exchangeAuthCode).toHaveBeenCalledWith(
      expect.objectContaining({
        instanceOrigin: "https://artifacts.example.com",
        code: "code_second_ok",
      }),
    );

    // auth:cancel-sign-in immediately tears down an active loopback OAuth session.
    const thirdAuthOpened = new Promise<void>((resolve) => {
      const prevOpen = mock.electron.shell.openExternal;
      mock.electron.shell.openExternal = vi.fn(async (url: string) => {
        await prevOpen(url);
        if (url.includes("/auth/desktop/authorize")) resolve();
      });
    });
    const thirdPromise = startSignIn?.(ipcEvent, {
      instanceOrigin: "https://acme.open-artifacts.app",
    });
    await thirdAuthOpened;
    await expect(
      mock.ipcHandlers.get("auth:cancel-sign-in")?.(ipcEvent, {}),
    ).resolves.toEqual({ ok: true });
    await expect(thirdPromise).resolves.toEqual({
      ok: false,
      reason: "cancelled",
    });

    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
  });
  it("never opens the browser for a sign-in cancelled while its loopback server is binding, and never returns a token for one cancelled during the token exchange", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const openedAuthUrls: string[] = [];
    const gates: {
      releaseBind?: () => void;
      bindStarted?: () => void;
      releaseExchange?: () => void;
      exchangeStarted?: () => void;
      authUrlOpened?: () => void;
    } = {};
    mock.electron.shell.openExternal = vi.fn(async (url: string) => {
      if (url.includes("/auth/desktop/authorize")) {
        openedAuthUrls.push(url);
        gates.authUrlOpened?.();
      }
    });

    // Hold the loopback bind until the test releases it.
    let holdBind = true;
    const cancelledSessions: Array<() => Promise<void>> = [];
    const slowLoopback: typeof startLoopbackOAuthSession = async (o) => {
      if (holdBind) {
        await new Promise<void>((resolve) => {
          gates.releaseBind = resolve;
          gates.bindStarted?.();
        });
      }
      const session = await startLoopbackOAuthSession(o);
      const cancel = vi.fn(() => session.cancel());
      cancelledSessions.push(cancel);
      return { ...session, cancel };
    };

    // Hold the token exchange until the test releases it.
    const exchangeAuthCode = vi.fn(
      async ({ instanceOrigin }: { instanceOrigin: string }) => {
        await new Promise<void>((resolve) => {
          gates.releaseExchange = resolve;
          gates.exchangeStarted?.();
        });
        return { sessionToken: "tok_cancelled_late", instanceOrigin };
      },
    );

    const booted = await bootElectronDesktop(mock.electron, {
      exchangeAuthCode,
      startLoopbackOAuthSession: slowLoopback,
    });
    expect(booted).not.toBeNull();

    const ipcEvent = {
      sender: mock.webContentsObj,
      senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
    };
    const invoke = (channel: string, payload: unknown) => {
      const handler = mock.ipcHandlers.get(channel);
      if (!handler) throw new Error(`no handler for ${channel}`);
      return handler(ipcEvent, payload);
    };

    // 1. Cancel arrives while the loopback server is still binding.
    const binding = new Promise<void>((resolve) => {
      gates.bindStarted = resolve;
    });
    const early = invoke("auth:start-sign-in", {
      instanceOrigin: "https://acme.open-artifacts.app",
    });
    const earlyCancelled = expect(early).resolves.toEqual({
      ok: false,
      reason: "cancelled",
    });
    await binding;
    await expect(invoke("auth:cancel-sign-in", {})).resolves.toEqual({
      ok: true,
    });
    gates.releaseBind?.();
    await earlyCancelled;
    expect(openedAuthUrls).toEqual([]);
    expect(cancelledSessions).toHaveLength(1);
    expect(cancelledSessions[0]).toHaveBeenCalled();

    // 2. Cancel arrives after the browser callback, while the token exchange is in flight.
    holdBind = false;
    const opened = new Promise<void>((resolve) => {
      gates.authUrlOpened = resolve;
    });
    const exchanging = new Promise<void>((resolve) => {
      gates.exchangeStarted = resolve;
    });
    const late = invoke("auth:start-sign-in", {
      instanceOrigin: "https://acme.open-artifacts.app",
    });
    const lateCancelled = expect(late).resolves.toEqual({
      ok: false,
      reason: "cancelled",
    });
    await opened;
    const authUrl = new URL(openedAuthUrls[0] ?? "");
    const redirectUri = new URL(authUrl.searchParams.get("redirect_uri") ?? "");
    redirectUri.searchParams.set("code", "code_late_cancel");
    redirectUri.searchParams.set(
      "state",
      authUrl.searchParams.get("state") ?? "",
    );
    expect((await fetch(redirectUri.href)).status).toBe(200);
    await exchanging;
    await invoke("auth:cancel-sign-in", {});
    gates.releaseExchange?.();
    await lateCancelled;
    expect(exchangeAuthCode).toHaveBeenCalledTimes(1);
    expect(await invoke("auth:status", {})).toEqual({
      signedIn: false,
      instanceOrigin: null,
    });

    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
  });

  it("places the real macOS window buttons in the 40px title bar and tells the renderer how much room they take, and leaves other platforms alone", async () => {
    const boot = async (
      platform: NodeJS.Platform,
      macSystemVersion?: string,
    ) => {
      const mock = makeMockElectron({ singleInstanceLock: true });
      const booted = await bootElectronDesktop(mock.electron, {
        platform,
        macSystemVersion,
      });
      expect(booted).not.toBeNull();
      for (const fn of mock.webContentsListeners.get("dom-ready") ?? []) fn();
      for (const fn of mock.appListeners.get("will-quit") ?? []) fn();
      return mock;
    };

    // macOS 26 draws 14pt buttons 9pt apart: centered at y 13, 60px wide.
    const tahoe = await boot("darwin", "26.1.0");
    expect(tahoe.windowOptions[0]).toMatchObject({
      frame: false,
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 14, y: 13 },
    });
    expect(tahoe.insertCSS).toHaveBeenCalledWith(
      ":root{--oa-native-lights-width:60px}",
    );

    // Earlier releases draw 12pt buttons 8pt apart: centered at y 14, 52px wide.
    const sequoia = await boot("darwin", "15.6.1");
    expect(sequoia.windowOptions[0]).toMatchObject({
      trafficLightPosition: { x: 14, y: 14 },
    });
    expect(sequoia.insertCSS).toHaveBeenCalledWith(
      ":root{--oa-native-lights-width:52px}",
    );

    const windows = await boot("win32");
    expect(windows.windowOptions[0]).toMatchObject({
      frame: false,
      titleBarStyle: "hidden",
    });
    expect(windows.windowOptions[0]).not.toHaveProperty("trafficLightPosition");
    expect(windows.insertCSS).not.toHaveBeenCalled();
  });

  it("reuses the active signup URL and state nonce on auth:reopen-browser and returns the provisioned workspace origin on post-signup exchange failure", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const openedUrls: string[] = [];
    let firstOpenedResolve!: () => void;
    const firstOpened = new Promise<void>((resolve) => {
      firstOpenedResolve = resolve;
    });

    mock.electron.shell.openExternal = vi.fn(async (url: string) => {
      openedUrls.push(url);
      if (openedUrls.length === 1) firstOpenedResolve();
    });
    mock.electron.session = {
      fromPartition: () => ({
        cookies: { set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
      }),
    };
    const exchangeAuthCode = vi.fn(async ({ instanceOrigin }) => ({
      webSessionCookie: {
        name: "__Host-oa_session",
        value: "test",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
      } as const,
      sessionToken: "tok_signup_ok",
      instanceOrigin,
    }));

    const booted = await bootElectronDesktop(mock.electron, {
      exchangeAuthCode,
      fetchFn: async () => Response.json({ flags: {} }),
    });
    expect(booted).not.toBeNull();

    const ipcEvent = {
      sender: mock.webContentsObj,
      senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
    };
    const startSignIn = mock.ipcHandlers.get("auth:start-sign-in");
    const reopenBrowser = mock.ipcHandlers.get("auth:reopen-browser");
    expect(startSignIn).toBeDefined();
    expect(reopenBrowser).toBeDefined();

    const signupPromise = startSignIn?.(ipcEvent, {
      instanceOrigin: "https://signup.open-artifacts.app",
    });
    await firstOpened;
    const initialUrl = openedUrls[0] ?? "";
    expect(initialUrl).toMatch(
      /^https:\/\/signup\.open-artifacts\.app\/#desktop=[\w-]{32}\.[\w-]{43}$/,
    );

    // Reopening the browser reuses the exact same URL and state nonce.
    await expect(reopenBrowser?.(ipcEvent, {})).resolves.toEqual({ ok: true });
    expect(openedUrls).toEqual([initialUrl, initialUrl]);

    // Completing from the first browser tab still succeeds.
    const nonce =
      new URL(initialUrl).hash.slice("#desktop=".length).split(".")[0] ?? "";
    const mac = createHmac("sha256", nonce).update("acme").digest("base64url");
    const callbackUrl = `open-artifacts://auth/callback?code=signup_ok&state=${mac}.acme`;
    for (const listener of mock.appListeners.get("open-url") ?? []) {
      listener({ preventDefault() {} }, callbackUrl);
    }

    await expect(signupPromise).resolves.toEqual({
      ok: true,
      instanceOrigin: "https://acme.open-artifacts.app",
    });
    expect(exchangeAuthCode).toHaveBeenCalledTimes(1);

    // When token exchange fails after signup callback, return structured error + known origin.
    openedUrls.length = 0;
    let secondOpenedResolve!: () => void;
    const secondOpened = new Promise<void>((resolve) => {
      secondOpenedResolve = resolve;
    });
    mock.electron.shell.openExternal = vi.fn(async (url: string) => {
      openedUrls.push(url);
      if (openedUrls.length === 1) secondOpenedResolve();
    });
    exchangeAuthCode.mockRejectedValueOnce(
      new Error("Desktop PKCE token exchange failed (500)"),
    );
    const failedSignup = startSignIn?.(ipcEvent, {
      instanceOrigin: "https://signup.open-artifacts.app",
    });
    await secondOpened;
    const secondNonce =
      new URL(openedUrls[0] ?? "").hash
        .slice("#desktop=".length)
        .split(".")[0] ?? "";
    const secondMac = createHmac("sha256", secondNonce)
      .update("beta")
      .digest("base64url");
    for (const listener of mock.appListeners.get("open-url") ?? []) {
      listener(
        { preventDefault() {} },
        `open-artifacts://auth/callback?code=signup_fail&state=${secondMac}.beta`,
      );
    }
    await expect(failedSignup).resolves.toEqual({
      ok: false,
      reason: "error",
      instanceOrigin: "https://beta.open-artifacts.app",
    });

    // With no active session, auth:reopen-browser returns { ok: false }.
    await expect(reopenBrowser?.(ipcEvent, {})).resolves.toEqual({ ok: false });

    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
  });

  it("switches signup popup allowlist, auth:status signupOrigin, and signup handoff strictly to staging when OA_DESKTOP_ENV=staging (even packaged), while rejecting prod and arbitrary hosts", async () => {
    const mock = makeMockElectron({
      singleInstanceLock: true,
      isPackaged: true,
    });
    const openedUrls: string[] = [];
    let firstOpenedResolve!: () => void;
    const firstOpened = new Promise<void>((resolve) => {
      firstOpenedResolve = resolve;
    });

    mock.electron.shell.openExternal = vi.fn(async (url: string) => {
      openedUrls.push(url);
      if (url.includes("/#desktop=")) firstOpenedResolve();
    });
    mock.electron.session = {
      fromPartition: () => ({
        cookies: { set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
      }),
    };
    const exchangeAuthCode = vi.fn(async ({ instanceOrigin }) => ({
      webSessionCookie: {
        name: "__Host-oa_session",
        value: "staging-session",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
      } as const,
      sessionToken: "tok_staging_signup",
      instanceOrigin,
    }));

    const booted = await bootElectronDesktop(mock.electron, {
      env: { OA_DESKTOP_ENV: "staging" },
      exchangeAuthCode,
      fetchFn: async () => Response.json({ flags: {} }),
    });
    expect(booted).not.toBeNull();

    const winOpen = mock.getChromeWindowOpenHandler();
    expect(winOpen).not.toBeNull();

    // Staging signup URL opens externally and still returns { action: "deny" }.
    expect(
      winOpen?.({ url: "https://signup.open-artifacts-staging.app" }),
    ).toEqual({ action: "deny" });
    expect(
      winOpen?.({ url: "https://signup.open-artifacts-staging.app/" }),
    ).toEqual({ action: "deny" });
    expect(openedUrls).toEqual([
      "https://signup.open-artifacts-staging.app",
      "https://signup.open-artifacts-staging.app",
    ]);

    // Production signup URL and non-exact/arbitrary hosts are strictly rejected in staging mode.
    openedUrls.length = 0;
    for (const blockedUrl of [
      "https://signup.open-artifacts.app",
      "https://signup.open-artifacts.app/",
      "http://signup.open-artifacts-staging.app",
      "https://signup.open-artifacts-staging.app/phish",
      "https://signup.open-artifacts-staging.app/?next=https://evil.example",
      "https://signup.open-artifacts-staging.app/#frag",
      "https://signup.open-artifacts-staging.app:8443/",
      "https://user@signup.open-artifacts-staging.app/",
      "https://signup.open-artifacts-staging.app.evil.example",
      "https://evil.open-artifacts-staging.app",
    ]) {
      expect(winOpen?.({ url: blockedUrl })).toEqual({ action: "deny" });
    }
    expect(openedUrls).toEqual([]);

    const ipcEvent = {
      sender: mock.webContentsObj,
      senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
    };
    const authStatus = mock.ipcHandlers.get("auth:status");
    const startSignIn = mock.ipcHandlers.get("auth:start-sign-in");
    expect(authStatus).toBeDefined();
    expect(startSignIn).toBeDefined();

    // auth:status propagates the staging signupOrigin and hostedBaseDomain to the isolated renderer.
    await expect(authStatus?.(ipcEvent, {})).resolves.toMatchObject({
      signedIn: false,
      signupOrigin: "https://signup.open-artifacts-staging.app",
      hostedBaseDomain: "open-artifacts-staging.app",
    });

    // Attempting production signup while in staging mode fails closed.
    await expect(
      startSignIn?.(ipcEvent, {
        instanceOrigin: "https://signup.open-artifacts.app",
      }),
    ).resolves.toEqual({ ok: false, reason: "error" });
    expect(openedUrls).toEqual([]);

    // Staging signup opens signup.open-artifacts-staging.app and resolves to <slug>.open-artifacts-staging.app.
    const signupPromise = startSignIn?.(ipcEvent, {
      instanceOrigin: "https://signup.open-artifacts-staging.app",
    });
    await firstOpened;
    const initialUrl = openedUrls[0] ?? "";
    expect(initialUrl).toMatch(
      /^https:\/\/signup\.open-artifacts-staging\.app\/#desktop=[\w-]{32}\.[\w-]{43}$/,
    );
    const nonce =
      new URL(initialUrl).hash.slice("#desktop=".length).split(".")[0] ?? "";
    const mac = createHmac("sha256", nonce)
      .update("qa-desktop")
      .digest("base64url");
    for (const listener of mock.appListeners.get("open-url") ?? []) {
      listener(
        { preventDefault() {} },
        `open-artifacts://auth/callback?code=stage_ok&state=${mac}.qa-desktop`,
      );
    }
    await expect(signupPromise).resolves.toEqual({
      ok: true,
      instanceOrigin: "https://qa-desktop.open-artifacts-staging.app",
    });

    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
  });

  it("rejects staging signup origin in production mode (invalid or unset OA_DESKTOP_ENV)", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const openedUrls: string[] = [];
    mock.electron.shell.openExternal = vi.fn(async (url: string) => {
      openedUrls.push(url);
    });

    const booted = await bootElectronDesktop(mock.electron, {
      env: { OA_DESKTOP_ENV: "https://evil.example" },
      fetchFn: async () => Response.json({ flags: {} }),
    });
    expect(booted).not.toBeNull();

    const winOpen = mock.getChromeWindowOpenHandler();
    expect(
      winOpen?.({ url: "https://signup.open-artifacts-staging.app" }),
    ).toEqual({ action: "deny" });
    expect(openedUrls).toEqual([]);

    const ipcEvent = {
      sender: mock.webContentsObj,
      senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
    };
    const authStatus = await mock.ipcHandlers.get("auth:status")?.(
      ipcEvent,
      {},
    );
    expect(authStatus).not.toHaveProperty("signupOrigin");
    expect(authStatus).not.toHaveProperty("hostedBaseDomain");

    const startSignIn = mock.ipcHandlers.get("auth:start-sign-in");
    await expect(
      startSignIn?.(ipcEvent, {
        instanceOrigin: "https://signup.open-artifacts-staging.app",
      }),
    ).resolves.toEqual({ ok: false, reason: "error" });
    expect(openedUrls).toEqual([]);

    for (const fn of mock.appListeners.get("will-quit") ?? []) {
      fn();
    }
  });

  it.each(["darwin", "win32"] as const)(
    "focuses and restores Desktop cleanly on %s for open-artifacts://focus, loopback sign-in, and signup handoff without disturbing workspace (#6091)",
    async (platform) => {
      const mock = makeMockElectron({ singleInstanceLock: true });
      const appFocus = vi.fn();
      const moveTop = vi.fn();
      mock.electron.app.focus = appFocus;
      const BaseWindow = mock.electron.BrowserWindow;
      mock.electron.BrowserWindow = class FocusTrackingWindow extends (
        BaseWindow
      ) {
        moveTop = moveTop;
      };
      mock.electron.session = {
        fromPartition: () => ({
          cookies: {
            set: vi.fn(async () => {}),
            remove: vi.fn(async () => {}),
          },
        }),
      };
      const openedUrls: string[] = [];
      let loopbackOpenedResolve!: () => void;
      const loopbackOpened = new Promise<void>((resolve) => {
        loopbackOpenedResolve = resolve;
      });
      mock.electron.shell.openExternal = vi.fn(async (url: string) => {
        openedUrls.push(url);
        if (url.includes("/auth/desktop/authorize")) loopbackOpenedResolve();
      });
      const exchangeAuthCode = vi.fn(async ({ instanceOrigin }) => ({
        webSessionCookie: {
          name: "__Host-oa_session" as const,
          value: "focus-session",
          path: "/" as const,
          secure: true,
          httpOnly: true as const,
          sameSite: "lax" as const,
        },
        sessionToken: "tok_focus_6091",
        instanceOrigin,
      }));

      const booted = await bootElectronDesktop(mock.electron, {
        platform,
        exchangeAuthCode,
        fetchFn: async () => Response.json({ flags: {} }),
      });
      expect(booted).not.toBeNull();

      const ipcEvent = {
        sender: mock.webContentsObj,
        senderFrame: { url: "app://desktop/index.html", isMainFrame: true },
      };
      const startSignIn = mock.ipcHandlers.get("auth:start-sign-in");
      expect(startSignIn).toBeDefined();

      // 1. Existing workspace loopback sign-in: completion page redirects to open-artifacts://focus
      //    and Desktop also focuses cleanly when callback arrives.
      mock.isMinimized.mockReturnValue(true);
      const signInPromise = startSignIn?.(ipcEvent, {
        instanceOrigin: "https://team.example.com",
      });
      await loopbackOpened;
      const authorizeUrl = new URL(openedUrls[0] ?? "");
      const redirectUri = authorizeUrl.searchParams.get("redirect_uri") ?? "";
      const state = authorizeUrl.searchParams.get("state") ?? "";
      const callbackRes = await fetch(
        `${redirectUri}?code=loopback_ok&state=${encodeURIComponent(state)}`,
      );
      expect(callbackRes.status).toBe(200);
      const callbackHtml = await callbackRes.text();
      expect(callbackHtml).toContain(
        'href="open-artifacts://focus">Open Open Artifacts</a>',
      );
      expect(callbackHtml).toContain(
        'window.location.replace("open-artifacts://focus")',
      );

      await expect(signInPromise).resolves.toEqual({
        ok: true,
        instanceOrigin: "https://team.example.com",
      });
      expect(mock.restore).toHaveBeenCalled();
      expect(mock.show).toHaveBeenCalled();
      expect(mock.focus).toHaveBeenCalled();
      if (platform === "darwin") {
        expect(appFocus).toHaveBeenCalledWith({ steal: true });
        expect(moveTop).not.toHaveBeenCalled();
      } else {
        expect(appFocus).toHaveBeenCalledWith();
        expect(moveTop).toHaveBeenCalled();
      }

      // 2. Subsequent open-artifacts://focus deep link (e.g. from the browser redirect or fallback button)
      //    is idempotent, restores/focuses cleanly, and never opens an error dialog or changes tabs.
      const tabsBefore = booted?.runtime.tabManager
        .listTabs()
        .map((t) => t.url);
      mock.restore.mockClear();
      mock.show.mockClear();
      mock.focus.mockClear();
      appFocus.mockClear();
      moveTop.mockClear();

      if (platform === "darwin") {
        for (const fn of mock.appListeners.get("open-url") ?? []) {
          fn({ preventDefault() {} }, "open-artifacts://focus");
        }
      } else {
        for (const fn of mock.appListeners.get("second-instance") ?? []) {
          fn({}, ["OpenArtifacts.exe", "open-artifacts://focus"]);
        }
      }

      expect(mock.restore).toHaveBeenCalledOnce();
      expect(mock.show).toHaveBeenCalledOnce();
      expect(mock.focus).toHaveBeenCalledOnce();
      if (platform === "darwin") {
        expect(appFocus).toHaveBeenCalledWith({ steal: true });
      } else {
        expect(appFocus).toHaveBeenCalledWith();
        expect(moveTop).toHaveBeenCalledOnce();
      }
      expect(mock.electron.dialog.showMessageBox).not.toHaveBeenCalled();
      expect(booted?.runtime.tabManager.listTabs().map((t) => t.url)).toEqual(
        tabsBefore,
      );

      // 3. New-workspace signup handoff: wrong-state callback does NOT focus; validated callback
      //    restores and focuses cleanly on both platforms.
      let signupOpenedResolve!: () => void;
      const signupOpened = new Promise<void>((resolve) => {
        signupOpenedResolve = resolve;
      });
      mock.electron.shell.openExternal = vi.fn(async (url: string) => {
        openedUrls.push(url);
        if (url.includes("/#desktop=")) signupOpenedResolve();
      });
      mock.restore.mockClear();
      mock.show.mockClear();
      mock.focus.mockClear();
      appFocus.mockClear();
      moveTop.mockClear();
      const signupPromise = startSignIn?.(ipcEvent, {
        instanceOrigin: "https://signup.open-artifacts.app",
      });
      await signupOpened;

      // Forged/wrong-state signup callback must NOT raise focus or settle the active signup.
      const forgedSignupCallback =
        "open-artifacts://auth/callback?code=evil&state=forged.newteam";
      if (platform === "darwin") {
        for (const fn of mock.appListeners.get("open-url") ?? []) {
          fn({ preventDefault() {} }, forgedSignupCallback);
        }
      } else {
        for (const fn of mock.appListeners.get("second-instance") ?? []) {
          fn({}, ["OpenArtifacts.exe", forgedSignupCallback]);
        }
      }
      expect(mock.focus).not.toHaveBeenCalled();
      expect(appFocus).not.toHaveBeenCalled();

      const signupUrl = openedUrls[openedUrls.length - 1] ?? "";
      const nonce =
        new URL(signupUrl).hash.slice("#desktop=".length).split(".")[0] ?? "";
      const mac = createHmac("sha256", nonce)
        .update("newteam")
        .digest("base64url");
      const signupCallback = `open-artifacts://auth/callback?code=signup_focus_ok&state=${mac}.newteam`;
      if (platform === "darwin") {
        for (const fn of mock.appListeners.get("open-url") ?? []) {
          fn({ preventDefault() {} }, signupCallback);
        }
      } else {
        for (const fn of mock.appListeners.get("second-instance") ?? []) {
          fn({}, ["OpenArtifacts.exe", signupCallback]);
        }
      }
      await expect(signupPromise).resolves.toEqual({
        ok: true,
        instanceOrigin: "https://newteam.open-artifacts.app",
      });
      expect(mock.restore).toHaveBeenCalled();
      expect(mock.show).toHaveBeenCalled();
      expect(mock.focus).toHaveBeenCalled();
      if (platform === "darwin") {
        expect(appFocus).toHaveBeenCalledWith({ steal: true });
      } else {
        expect(appFocus).toHaveBeenCalledWith();
        expect(moveTop).toHaveBeenCalled();
      }

      // 4. Unsolicited auth callbacks (no active sign-in) and malformed focus URLs NEVER raise focus.
      mock.restore.mockClear();
      mock.show.mockClear();
      mock.focus.mockClear();
      appFocus.mockClear();
      moveTop.mockClear();
      for (const rejectedUrl of [
        "open-artifacts://auth/callback?code=unsolicited&state=xyz",
        " open-artifacts://focus ",
        "open-artifacts://fo\tcus",
        "open-artifacts://focus extra",
        "open-artifacts://focus\textra",
        "open-artifacts://focus\n",
        "open-artifacts://focus/",
        "open-artifacts://focus///",
        "open-artifacts://focus/extra/..",
        "open-artifacts://focus?token=leaked",
        "open-artifacts://focus#frag",
        "open-artifacts://focus:443",
        "open-artifacts://user@focus",
      ]) {
        for (const fn of mock.appListeners.get("open-url") ?? []) {
          fn({ preventDefault() {} }, rejectedUrl);
        }
        for (const fn of mock.appListeners.get("second-instance") ?? []) {
          fn({}, ["OpenArtifacts.exe", rejectedUrl]);
        }
      }
      expect(mock.restore).not.toHaveBeenCalled();
      expect(mock.show).not.toHaveBeenCalled();
      expect(mock.focus).not.toHaveBeenCalled();
      expect(appFocus).not.toHaveBeenCalled();
      expect(moveTop).not.toHaveBeenCalled();
      expect(mock.electron.dialog.showMessageBox).not.toHaveBeenCalled();

      // 5. Validated signup refusal (access_denied with authentic HMAC state) rejects cleanly.
      let deniedOpenedResolve!: () => void;
      const deniedOpened = new Promise<void>((resolve) => {
        deniedOpenedResolve = resolve;
      });
      mock.electron.shell.openExternal = vi.fn(async (url: string) => {
        openedUrls.push(url);
        if (url.includes("/#desktop=")) deniedOpenedResolve();
      });
      const deniedSignup = startSignIn?.(ipcEvent, {
        instanceOrigin: "https://signup.open-artifacts.app",
      });
      await deniedOpened;
      const deniedUrl = openedUrls[openedUrls.length - 1] ?? "";
      const deniedNonce =
        new URL(deniedUrl).hash.slice("#desktop=".length).split(".")[0] ?? "";
      const deniedMac = createHmac("sha256", deniedNonce)
        .update("declinedteam")
        .digest("base64url");
      const deniedCallback = `open-artifacts://auth/callback?error=access_denied&state=${deniedMac}.declinedteam`;
      if (platform === "darwin") {
        for (const fn of mock.appListeners.get("open-url") ?? []) {
          fn({ preventDefault() {} }, deniedCallback);
        }
      } else {
        for (const fn of mock.appListeners.get("second-instance") ?? []) {
          fn({}, ["OpenArtifacts.exe", deniedCallback]);
        }
      }
      await expect(deniedSignup).resolves.toEqual({
        ok: false,
        reason: "denied",
      });

      for (const fn of mock.appListeners.get("will-quit") ?? []) {
        fn();
      }
    },
  );

  it("buffers cold-start open-artifacts://focus delivered before app.whenReady() without error notices (#6091)", async () => {
    const mock = makeMockElectron({ singleInstanceLock: true });
    const appFocus = vi.fn();
    mock.electron.app.focus = appFocus;
    mock.isMinimized.mockReturnValue(true);

    const boot = bootElectronDesktop(mock.electron, { platform: "darwin" });
    for (const fn of mock.appListeners.get("open-url") ?? []) {
      fn({ preventDefault() {} }, "open-artifacts://focus");
    }
    const booted = await boot;
    try {
      expect(mock.restore).toHaveBeenCalledOnce();
      expect(mock.show).toHaveBeenCalledOnce();
      expect(mock.focus).toHaveBeenCalledOnce();
      expect(appFocus).toHaveBeenCalledWith({ steal: true });
      expect(mock.electron.dialog.showMessageBox).not.toHaveBeenCalled();
    } finally {
      booted?.runtime.stop();
    }
  });
});
